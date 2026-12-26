// Oh My Pi (`omp`) TUI screen reader (fallback alongside JSONL & herdr-chat-omp.ts).
//
// Real omp TUI bottom chrome looks like:
//   ⎋ Reading chrome.js footer model/usage/cost/billing rendering          💬 OMP: Build chat view for OMP
//  ⡆ 46s > ◒ Gemini 4 Neon > 📁 ~/code/inapse-spaces > ⑂ main *132 ?26 > $6.48 ▶───40%───┃───1M─◀ ⚙️ 2
// ╰─
//
// On narrower terminals the status bar and context-meter progress bar wrap onto
// separate lines:
//   2s > ◐ Gemini 4 Neon > 📁 ~/code/inapse-spaces > ⑂ main *131 ?26 > $6.14
//   ▶───39%───
//   ───|───1M───
//
// `readOmpWorkingStatus` strictly ignores status-bar chrome, box-drawing/progress-bar
// lines, and elapsed-only timer ticks so they never pollute `activity_text` or Ctrl+O,
// while `readOmpFooter` extracts model name, effort, cost, context %, context window,
// active background job count, modes, and TPS from omp's real footer.
import { stripAnsi } from "../../ansi.ts";

export interface OmpFooterInfo {
  model: string | null;
  thinking: string | null;
  modes: string[];
  tps: number | null;
  cost: number | null;
  contextPercent: number | null;
  contextWindow: number | null;
  activeJobs: number | null;
  title: string | null;
}

export type OmpScreenPrompt =
  | { kind: "confirm"; title: string; message?: string; selected: number }
  | { kind: "select"; title: string; options: string[]; selected: number }
  | { kind: "input"; title: string; message?: string };

export interface OmpCommandReport {
  title: string;
  body: string;
  scrollable: boolean;
}

export interface OmpCommandFeedback {
  level: "info" | "warning" | "error";
  text: string;
}

const RULE_RE = /^[\s─━═╌╍┄┅┈┉╭╮╰╯┌┐└┘┬┴┼├┤│┃]+$/;
const BRAILLE_SPINNER_RE = /^\s*([⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷⣿⡆⠇⠋⠙⠸⢰⣠⣄])\s+(.+)$/;
const ACTIVITY_ESC_RE = /^\s*⎋\s+(.+)$/;
const PROMPT_PREFIX_RE = /^\s*(?:[›❯>│┃]\s*|π\s*>\s*)(.*)$/;
const THINKING_WORD_RE = /\b(auto|off|minimal|low|medium|high|xhigh|max|persistent)\b/i;
const TPS_RE = /\b(\d+(?:\.\d+)?)\s*(?:tok\/s|t\/s)\b/i;
const COST_RE = /\$(\d+(?:\.\d+)?)/;
const CONTEXT_PCT_RE = /[▶▸─━═\-|┃]\s*(\d{1,3})%\s*[─━═\-|┃◀◂]/;
const CONTEXT_WIN_RE = /[─━═\-|┃]\s*(\d+(?:\.\d+)?)\s*([kKmM])\s*[─━═\-◀◂]/;
const JOBS_RE = /⚙(?:️|\ufe0f)?\s*(\d+)/;
const MODE_PILLS = ["PLAN", "FAST", "SLOW", "ADVISOR", "GOAL", "LOOP", "PREWALK", "EXTENDED"];

const MOON_EFFORT: Record<string, string> = {
  "○": "off",
  "◔": "low",
  "◑": "medium",
  "◐": "high",
  "◒": "high",
  "◓": "high",
  "●": "xhigh",
};

/** Elapsed-only timer text such as `2s`, `46s`, `1m 12s`, `Working… 5s`, `0:14`. */
const ELAPSED_ONLY_RE = /^(?:[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷⡆⠇◐◓◑◒○◔●✦]\s*)?(?:(?:working|thinking|running|waiting)[….:\s·-]*)?(?:\d+\s*[hms](?:\s+\d+\s*[ms])?|\d+:\d{2})(?:\s*[….])?$/i;

/** Progress bar / context-meter line (e.g. `▶───39%───`, `───|───1M───`, `▶───40%───┃───1M─◀`). */
const PROGRESS_BAR_RE = /^[▶▸►•·|\s─━═╌╍┄┅┈┉┃│█▓▒░\-◀◂◄⚙\ufe0f]*(?:\d+(?:\.\d+)?(?:%|[kKmM])?[▶▸►•·|\s─━═╌╍┄┅┈┉┃│█▓▒░\-◀◂◄⚙\ufe0f]*)+$/;

/** Powerline status-bar segment markers unique to omp's bottom status bar. */
const STATUS_BAR_MARKERS_RE = /(?:^|\s)(?:\d+\s*[hms]\s*>\s*|[○◔◑◐◒◓●]\s+[^>\n]+\s*>\s*|📁\s|~\/[^\s]+\s*>\s*|⑂\s|⎇\s|>\s*\$\d+\.\d+)/;

/** Key-hint / composer chrome lines that should never appear as working activity. */
const KEY_HINT_RE = /(?:Alt\+[↑↓]|Ctrl\+[A-Z]|Shift\+Tab|Esc to cancel|\? for shortcuts|Passed to the agent|↳\s*aside|⇥\s*minimize)/i;

function cleanLines(screen: string): string[] {
  return stripAnsi(screen).replace(/\r\n?/g, "\n").split("\n").map((l) => l.trimEnd());
}

function parseWindowTokens(numStr: string, unit: string): number | null {
  const n = Number(numStr);
  if (!Number.isFinite(n) || n <= 0) return null;
  const u = unit.toLowerCase();
  if (u === "m") return n === 1 ? 1_048_576 : Math.round(n * 1_000_000);
  if (u === "k") return Math.round(n * 1_000);
  return Math.round(n);
}

/**
 * True when a screen line is omp TUI chrome (status bar, context-meter progress bar,
 * box-drawing rule, composer hint, or elapsed-only timer tick) and must NEVER be
 * surfaced as `activity_text` or pushed into the Activity drawer (Ctrl+O).
 */
export function isOmpChromeLine(rawLine: string): boolean {
  const line = stripAnsi(rawLine).trim();
  if (!line) return true;
  if (RULE_RE.test(line)) return true;
  if (ELAPSED_ONLY_RE.test(line)) return true;
  if (KEY_HINT_RE.test(line)) return true;
  // Pure or predominantly box-drawing / context-meter progress bar lines
  if (/[─━═]{2,}/.test(line) && (PROGRESS_BAR_RE.test(line) || /[▶▸◀◂┃|]/.test(line))) return true;
  if (PROGRESS_BAR_RE.test(line) && /[─━═▶▸◀◂┃█▓▒░]/.test(line)) return true;
  // Powerline status bar (`2s > ◐ Gemini 4 Neon > 📁 ~/... > ⑂ main > $6.14 ...`)
  if (STATUS_BAR_MARKERS_RE.test(line)) return true;
  if (line.includes(" > ") && (COST_RE.test(line) || line.includes("📁") || line.includes("⑂") || /[▶▸]─/.test(line))) return true;
  // Box frame / aside gutter chrome
  if (/^[╭╰│┃▎]/.test(line)) return true;
  return false;
}

/** Reads model display name, effort, cost, context %, context window, modes, active jobs, and TPS from omp's footer. */
export function readOmpFooter(screen: string): OmpFooterInfo {
  const lines = cleanLines(screen);
  const tail = lines.slice(-10).filter((l) => l.trim());
  let model: string | null = null;
  let thinking: string | null = null;
  let tps: number | null = null;
  let cost: number | null = null;
  let contextPercent: number | null = null;
  let contextWindow: number | null = null;
  let activeJobs: number | null = null;
  let title: string | null = null;
  const modes: string[] = [];

  for (const line of tail) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    // Session title often sits on the right side of the `⎋ ...` line (`💬 <title>`)
    const titleM = /💬\s+(.+?)\s*$/.exec(trimmed);
    if (titleM && !title) title = titleM[1]!.trim();
    if (ACTIVITY_ESC_RE.test(trimmed)) continue;

    // Context percent & context window (single-line or wrapped multi-line progress bar)
    const pctM = CONTEXT_PCT_RE.exec(trimmed);
    if (pctM) {
      const pct = Number(pctM[1]);
      if (Number.isFinite(pct) && pct >= 0 && pct <= 100) contextPercent = pct;
    }
    const winM = CONTEXT_WIN_RE.exec(trimmed);
    if (winM) {
      const w = parseWindowTokens(winM[1]!, winM[2]!);
      if (w) contextWindow = w;
    }

    const jobsM = JOBS_RE.exec(trimmed);
    if (jobsM) activeJobs = Number(jobsM[1]);

    const tpsM = TPS_RE.exec(trimmed);
    if (tpsM) tps = Number(tpsM[1]);

    for (const pill of MODE_PILLS) {
      if (new RegExp(`\\b${pill}\\b`).test(trimmed) && !modes.includes(pill)) modes.push(pill);
    }

    // Powerline status bar line (`⡆ 46s > ◒ Gemini 4 Neon > 📁 ~/... > ⑂ main > $6.48 ...`)
    const isStatusBar = trimmed.includes(" > ") || STATUS_BAR_MARKERS_RE.test(trimmed);
    if (isStatusBar) {
      // Strip trailing progress bar & job count before splitting ` > ` segments
      const barCut = trimmed.search(/[▶▸]─/);
      const leftPart = (barCut >= 0 ? trimmed.slice(0, barCut) : trimmed).trim();
      const segs = leftPart.split(/\s+>\s+/).map((s) => s.trim()).filter(Boolean);

      for (const seg of segs) {
        if (COST_RE.test(seg)) {
          const cm = COST_RE.exec(seg);
          if (cm) cost = Number(cm[1]);
          continue;
        }
        if (seg.startsWith("📁") || seg.startsWith("⑂") || seg.startsWith("⎇") || seg.startsWith("~/") || seg.startsWith("/")) {
          continue;
        }
        if (ELAPSED_ONLY_RE.test(seg)) continue;

        // Moon effort glyph + Model display name (e.g. `◒ Gemini 4 Neon` or `◐ Gemini 4 Neon`)
        const moonM = /^([○◔◑◐◒◓●])\s+(.+)$/.exec(seg);
        if (moonM) {
          if (Object.hasOwn(MOON_EFFORT, moonM[1]!)) {
            thinking = MOON_EFFORT[moonM[1]!]!;
          }
          const mName = moonM[2]!.trim();
          if (mName) model = mName;
          continue;
        }

        // Plain `provider/model-id` segment
        const slashM = /^([a-z0-9._-]+\/[a-z0-9._-]+)$/i.exec(seg);
        if (slashM && !model) {
          model = slashM[1]!;
          continue;
        }

        const thinkM = THINKING_WORD_RE.exec(seg);
        if (thinkM && seg.length <= 16 && !thinking) {
          thinking = thinkM[1]!.toLowerCase();
        }
      }
      continue;
    }

    // Non-powerline fallback footer (`google/gemini-4-neon · high · PLAN · 92.4 tok/s`)
    if (trimmed.includes("·") && !RULE_RE.test(trimmed) && !PROGRESS_BAR_RE.test(trimmed)) {
      const modelM = /(?:^|\s)([a-z0-9._-]+\/[a-z0-9._-]+)(?:\s|$)/i.exec(trimmed);
      if (modelM && !model) model = modelM[1]!;
      const thinkM = THINKING_WORD_RE.exec(trimmed);
      if (thinkM && !thinking) thinking = thinkM[1]!.toLowerCase();
      if (cost === null) {
        const cm = COST_RE.exec(trimmed);
        if (cm) cost = Number(cm[1]);
      }
    }
  }

  return { model, thinking, modes, tps, cost, contextPercent, contextWindow, activeJobs, title };
}

/**
 * Extracts the active live working activity text when omp is working (e.g. the left side
 * of omp's `⎋ Reading chrome.js …` line, or a genuine non-chrome spinner line above the footer).
 * Strictly ignores omp status-bar lines, progress bars, box-drawing chrome, and elapsed-only ticks.
 */
export function readOmpWorkingStatus(screen: string): string | null {
  const lines = cleanLines(screen);
  const start = Math.max(0, lines.length - 18);

  // 1. Prefer omp's explicit `⎋ <intent/activity>` status line above the powerline footer
  for (let i = lines.length - 1; i >= start; i--) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const escM = ACTIVITY_ESC_RE.exec(trimmed);
    if (!escM) continue;
    // Strip right-aligned session title (`   💬 ...` or `   <4+ spaces><title>`)
    let body = escM[1]!.replace(/\s{2,}💬[\s\S]*$/, "").replace(/\s{4,}\S[\s\S]*$/, "").trim();
    if (!body || isOmpChromeLine(body) || ELAPSED_ONLY_RE.test(body)) continue;
    return body;
  }

  // 2. Fallback: genuine braille spinner line above status bar (never matching status bar / progress bar / timer ticks)
  for (let i = lines.length - 1; i >= start; i--) {
    const trimmed = lines[i]!.trim();
    if (!trimmed || isOmpChromeLine(trimmed)) continue;
    const m = BRAILLE_SPINNER_RE.exec(trimmed);
    if (!m) continue;
    const body = m[2]!.trim();
    if (!body || isOmpChromeLine(body) || ELAPSED_ONLY_RE.test(body)) continue;
    return body;
  }

  return null;
}

/** True when omp's composer prompt is visible at the bottom of the screen (no full-screen picker). */
export function ompAtPrompt(screen: string): boolean {
  const lines = cleanLines(screen);
  const tail = lines.slice(-12);
  let hasBorder = false;
  let hasPromptHint = false;
  for (const l of tail) {
    if (RULE_RE.test(l) && l.trim().length >= 2) hasBorder = true;
    if (PROMPT_PREFIX_RE.test(l) || /shift\+tab|ctrl\+p|\/help|Esc to cancel/i.test(l)) hasPromptHint = true;
  }
  return hasBorder || hasPromptHint;
}

/** Reads any unsent text currently sitting in omp's composer input box. */
export function ompComposerDraft(screen: string): string {
  const lines = cleanLines(screen);
  const bottom = lines.slice(-14);
  const rules: number[] = [];
  for (let i = 0; i < bottom.length; i++) {
    if (RULE_RE.test(bottom[i]!) && bottom[i]!.trim().length >= 8) rules.push(i);
  }
  if (rules.length < 2) return "";
  const top = rules[rules.length - 2]!;
  const bot = rules[rules.length - 1]!;
  const inside = bottom
    .slice(top + 1, bot)
    .map((l) => {
      if (isOmpChromeLine(l)) return "";
      const m = PROMPT_PREFIX_RE.exec(l);
      return (m ? m[1]! : l).trim();
    })
    .filter((l) => l && !/^(?:Message|Ask|Type a message|Send a message|↵|Ctrl\+)/i.test(l));
  return inside.join("\n").trim();
}

/** True when omp appears to be displaying an interactive overlay picker (resume/tree/model). */
export function ompHasOverlay(screen: string): boolean {
  const lines = cleanLines(screen);
  const text = lines.slice(-24).join("\n");
  return /\b(?:Select (?:session|model|preset)|Session Tree|Resume session|Search models|Model presets)\b/i.test(text);
}

/** Fallback TUI prompt parser for non-HTML extension confirm/select/input dialogs. */
export function readOmpPrompt(screen: string): OmpScreenPrompt | null {
  const lines = cleanLines(screen);
  const tail = lines.slice(-24).filter((l) => l.trim() && !isOmpChromeLine(l));
  if (!tail.length) return null;

  const optLines: { idx: number; label: string; selected: boolean }[] = [];
  for (let i = 0; i < tail.length; i++) {
    const l = tail[i]!;
    const selM = /^\s*([▸❯>→])\s+(.+)$/.exec(l);
    if (selM) {
      optLines.push({ idx: i, label: selM[2]!.trim(), selected: true });
      continue;
    }
    const plainM = /^\s{2,}(?:\d+[.)]\s+)?(\S.+)$/.exec(l);
    if (plainM && optLines.length > 0 && i - optLines[optLines.length - 1]!.idx <= 2) {
      optLines.push({ idx: i, label: plainM[1]!.trim(), selected: false });
    }
  }
  if (optLines.length >= 2) {
    const firstIdx = optLines[0]!.idx;
    const title = firstIdx > 0 ? tail[firstIdx - 1]!.trim() : "omp asks";
    const selected = Math.max(0, optLines.findIndex((o) => o.selected));
    return { kind: "select", title, options: optLines.map((o) => o.label), selected };
  }

  for (let i = tail.length - 1; i >= Math.max(0, tail.length - 8); i--) {
    const l = tail[i]!;
    if (/\[(y\/n|yes\/no)\]/i.test(l) || /\(y\/n\)/i.test(l)) {
      return { kind: "confirm", title: l.trim(), selected: 0 };
    }
  }

  return null;
}

/** Stable dedup key for a screen prompt. */
export function ompPromptKey(p: OmpScreenPrompt): string {
  if (p.kind === "select") return `select:${p.title}:${p.options.join("|")}`;
  return `${p.kind}:${p.title}`;
}

const REPORT_BOTTOM_RE = /^\s*([╰└┗])[─━]{4,}[╯┘┛]\s*$/;
const REPORT_TOP_RE = /^\s*([╭┌┏])[─━]+\s*(.+?)\s*[─━]+[╮┐┓]\s*$/;
const REPORT_ROW_RE = /^\s*[│┃](.*)[│┃]\s*$/;
const REPORT_CLOSE_HINT_RE = /^(?:(PgUp\/PgDn\s+scroll)\s*[·•]\s*)?(?:Esc|Escape|Ctrl\+[A-Z]|[^\s]+)\s+to\s+close$/i;
const CORNER_PAIR: Record<string, string> = { "╰": "╭", "└": "┌", "┗": "┏" };

/**
 * Extracts an open `omp.report` command report box from omp's TUI screen
 * (e.g. `/advisor status`, `/jobs`, `/secrets list`, `/schedule list`).
 * Matches omp's framed box (`╭─ Title ───╮` … `Esc to close` … `╰───╯`).
 */
export function readOmpCommandReport(screen: string): OmpCommandReport | null {
  const lines = cleanLines(screen);
  for (let bot = lines.length - 1; bot >= 2; bot--) {
    const botM = REPORT_BOTTOM_RE.exec(lines[bot]!);
    if (!botM) continue;
    const wantTop = CORNER_PAIR[botM[1]!];
    const interior: string[] = [];
    let top = -1;
    let title = "";
    for (let i = bot - 1; i >= 0; i--) {
      const topM = REPORT_TOP_RE.exec(lines[i]!);
      if (topM && topM[1] === wantTop && /[A-Za-z0-9]/.test(topM[2]!)) {
        top = i;
        title = topM[2]!.trim();
        break;
      }
      const rowM = REPORT_ROW_RE.exec(lines[i]!);
      if (!rowM) break;
      interior.unshift(rowM[1]!);
    }
    if (top < 0 || !title || interior.length < 2) continue;

    // Trim trailing blank rows inside the box and require omp's close-hint footer.
    let end = interior.length - 1;
    while (end >= 0 && !interior[end]!.trim()) end--;
    if (end < 0) continue;
    const hintLine = interior[end]!.trim();
    const hintM = REPORT_CLOSE_HINT_RE.exec(hintLine);
    if (!hintM) continue;
    const scrollable = Boolean(hintM[1]);

    const bodyRows = interior.slice(0, end).map((raw) => {
      // Strip leading 1-space padding from `Xi` (`│ <content> │`) and trailing padding / scrollbar.
      let row = raw.startsWith(" ") ? raw.slice(1) : raw;
      if (row.endsWith(" ")) row = row.slice(0, -1);
      if (scrollable) row = row.replace(/[█│]\s*$/, "");
      return row.trimEnd();
    });

    let first = 0;
    while (first < bodyRows.length && !bodyRows[first]!.trim()) first++;
    let last = bodyRows.length - 1;
    while (last >= first && !bodyRows[last]!.trim()) last--;
    if (first > last) continue;

    return {
      title,
      body: bodyRows.slice(first, last + 1).join("\n"),
      scrollable,
    };
  }
  return null;
}

const SECTION_HEAD_RE = /^[A-Z][A-Za-z0-9 /()-]{1,32}$/;
const KV_LINE_RE = /^([A-Za-z][A-Za-z0-9 /_-]{0,24}):\s+(.+)$/;

/** Formats plain-text `omp.report` body into clean Markdown preserving line breaks, headings, and key-value rows. */
export function formatOmpReportMarkdown(body: string): string {
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (!trimmed) {
      out.push("");
      continue;
    }
    const nextTrimmed = lines[i + 1]?.trim() ?? "";
    const prevTrimmed = lines[i - 1]?.trim() ?? "";
    let formatted = raw;
    if (SECTION_HEAD_RE.test(trimmed) && !prevTrimmed && Boolean(nextTrimmed)) {
      formatted = `**${trimmed}**`;
    } else {
      const kv = KV_LINE_RE.exec(trimmed);
      if (kv) {
        const indent = raw.slice(0, raw.length - raw.trimStart().length);
        formatted = `${indent}**${kv[1]}:** ${kv[2]}`;
      }
    }
    // Preserve consecutive non-blank lines as hard line breaks inside the same paragraph.
    out.push(nextTrimmed ? `${formatted}  ` : formatted);
  }
  return out.join("\n").trim();
}

const COMPOSER_BOT_RE = /^\s*(?:[╰└┗][─━]{2,}|[─━═]{8,})/;
const COMPOSER_TOP_RE = /^\s*(?:[╭┌┏][─━]{2,}|[─━═]{8,})/;
const EMPTY_PROMPT_LINE_RE = /^\s*(?:[›❯>│┃]|π\s*>)\s*$/;

/** Slices omp's TUI screen to the transcript lines above the bottom composer and footer chrome. */
function extractOmpTranscriptTail(screen: string, command?: string): string[] {
  const lines = cleanLines(screen);
  let cut = lines.length;

  const stripBottom = (includeRules: boolean) => {
    while (cut > 0) {
      const trimmed = lines[cut - 1]!.trim();
      if (!trimmed || ACTIVITY_ESC_RE.test(trimmed) || EMPTY_PROMPT_LINE_RE.test(trimmed)) {
        cut--;
        continue;
      }
      if (!includeRules && COMPOSER_BOT_RE.test(trimmed)) break;
      if (isOmpChromeLine(trimmed)) {
        cut--;
        continue;
      }
      break;
    }
  };

  // Strip footer/status-bar chrome first while stopping at a composer box's bottom border.
  stripBottom(false);

  // If a composer box sits directly above the status bar (`╭──╮ … ╰──╯` or `─── … ───`), skip it wholesale.
  if (cut > 0 && COMPOSER_BOT_RE.test(lines[cut - 1]!)) {
    const botIdx = cut - 1;
    let matchedTop = -1;
    for (let i = botIdx - 1; i >= Math.max(0, botIdx - 8); i--) {
      if (COMPOSER_TOP_RE.test(lines[i]!)) {
        matchedTop = i;
        break;
      }
    }
    cut = matchedTop >= 0 ? matchedTop : botIdx;
    stripBottom(true);
  }

  const cmdNorm = command?.trim() ?? "";
  const out: string[] = [];
  for (let i = Math.max(0, cut - 50); i < cut; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    if (ACTIVITY_ESC_RE.test(trimmed) || isOmpChromeLine(trimmed) || EMPTY_PROMPT_LINE_RE.test(trimmed)) continue;
    if (cmdNorm && (trimmed === cmdNorm || trimmed === `> ${cmdNorm}` || trimmed === `› ${cmdNorm}`)) continue;
    out.push(trimmed);
  }
  return out.slice(-40);
}

function classifyFeedbackLevel(text: string): OmpCommandFeedback["level"] {
  if (/^(?:✗|✘|✖|error:\s+|failed\s+to\b)/i.test(text)) return "error";
  if (
    /^(?:⚠|warning:\s+|watchdog\.yml:)/i.test(text) ||
    /\b(?:no model is assigned|unavailable|not active for this session|is disabled\.?\s+enable it|unknown\s+\/|usage:\s+\/)/i.test(text)
  ) {
    return "warning";
  }
  return "info";
}

/**
 * Extracts newly printed TUI status / warning / error feedback lines produced by an
 * in-place slash command (e.g. `/advisor`, `/fast`, `/slow`, `/extended-context`, `/copy`)
 * by aligning the transcript tail above the composer/footer before and after the command.
 */
export function readOmpCommandFeedback(
  beforeScreen: string | null,
  afterScreen: string,
  command?: string,
): OmpCommandFeedback | null {
  const after = extractOmpTranscriptTail(afterScreen, command);
  if (!after.length) return null;

  let added: string[] = [];
  if (!beforeScreen) {
    if (after.length <= 6) added = after;
  } else {
    const before = extractOmpTranscriptTail(beforeScreen, command);
    if (!before.length) {
      if (after.length <= 6) added = after;
    } else if (before.length === after.length && before.every((l, i) => after[i] === l)) {
      return null;
    } else if (after.length > before.length && before.every((l, i) => after[i] === l)) {
      added = after.slice(before.length);
    } else {
      // Screen scrolled up by `shift` lines: find smallest shift where remaining `before` is a prefix of `after`.
      const minOverlap = Math.min(2, before.length);
      for (let shift = 1; shift <= before.length - minOverlap; shift++) {
        const rem = before.length - shift;
        if (rem > after.length) continue;
        let match = true;
        for (let i = 0; i < rem; i++) {
          if (before[shift + i] !== after[i]) {
            match = false;
            break;
          }
        }
        if (match) {
          added = after.slice(rem);
          break;
        }
      }
    }
  }

  if (!added.length || added.length > 10) return null;
  const text = added.join("\n").trim();
  if (!text) return null;
  return { level: classifyFeedbackLevel(text), text };
}
