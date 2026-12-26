// Codex's own dialogs, read from its screen for the terminal view
// (terminal.ts): an approval (a command, edits, network access, permissions,
// an MCP server's request), request_user_input's questions, and its other
// lists (Implement this plan?, an MCP form's Allow/Cancel, Submit with
// unanswered questions?). Shapes as Codex 0.171 draws them
// (codex-rs/tui/src/bottom_pane approval_overlay.rs, request_user_input/,
// mcp_server_elicitation.rs, and their snapshot tests).
//
// Each is a title, what it asks about, numbered rows the cursor (`›`) moves
// over with ↑/↓, and a footer of keys. An approval's rows show their
// shortcut in brackets ("Yes, proceed (y)", "No, and tell Codex what to do
// differently (esc)"): its answer is that key. Other rows: the moves from the
// cursor's row, then Enter.

export type CodexRow = {
  n: number | null;
  label: string;
  description?: string;
  /** The key that picks it at once (an approval's `(y)`). */
  key?: string;
  selected: boolean;
  /** A row that takes typed text (Type your answer). */
  input?: boolean;
  /** Its index in `stops`. */
  stop: number;
};

export type CodexPrompt =
  | { kind: "approval"; title: string; body: string; rows: CodexRow[]; stops: CodexRow[] }
  | {
      kind: "question"; progress: string | null; question: string;
      /** The options; `other`: None of the above; `freeform`: the answer field when there are no options. */
      rows: CodexRow[]; other: CodexRow | null; freeform: CodexRow | null; stops: CodexRow[];
    }
  | { kind: "choice"; title: string; body: string; rows: CodexRow[]; stops: CodexRow[] };

const ROW_RE = /^(\s*)(›\s*)?(\d+)\.\s+(.*)$/;
const FREEFORM_RE = /^(\s*)(›\s*)?(Type your answer.*)$/;
const FOOTER_RE = /(?:Press enter to confirm or esc to cancel|enter to submit answer|esc to interrupt|enter (?:select|continue|confirm)\s*·\s*esc (?:back|quit|skip)|enter to submit\s*\|\s*esc to cancel|enter to confirm)/i;
const TITLE_RE = /^\s*(Would you like to .+\?|Do you want to .+\?|Approve .+\?|Allow Codex to .+\?|Do you trust .+\?|Folder access|Trust this folder\?|Hooks need review|Enable full access\??|.+ needs your approval\.|Question \d+\/\d+.*|Implement this plan\?|Field \d+\/\d+|Submit with unanswered questions\?)\s*$/;
const WRAPPED_TITLE_LEAD_RE = /^\s*(?:Would you like to|Do you want to|Approve |Allow Codex to|Do you trust)\b/i;
const SHORTCUT_RE = /\s+\(([a-z0-9]|esc|enter|tab|ctrl\+[a-z]|alt\+[a-z]|shift\+[a-z])\)$/i;
const QUESTION_RE = /^\s*(Question \d+\/\d+.*)$/;
const OTHER_RE = /^None of the above$/i;
const APPROVAL_TITLE_RE = /^(?:Would you like|Do you want|Approve |Allow Codex|Do you trust|Folder access|Trust this folder\?|Hooks need review|Enable full access|.+ needs your approval\.)/i;

const blank = (l: string) => !l.trim();
const indent = (l: string) => /^\s*/.exec(l)![0].length;

/**
 * Keep the conversation between Codex's optional left Command Center and right file preview.
 * Both use a full-height `│`. Identify the left pane by its focus shortcut before looking for
 * the preview divider, otherwise we can discard the composer and keep just the agent list.
 */
export function stripCodexSidebar(screen: string): string {
  let raw = screen.replace(/\r/g, "").split("\n");
  while (raw.length && blank(raw.at(-1)!)) raw.pop();
  const left = /^\s*(?:\^x|ctrl\+x)\s+a\s+focus (?:Agent )?Command Center\s*│/i.exec(raw.at(-1) ?? "");
  if (left) {
    const col = left[0].length - 1;
    // A lone line quoting the shortcut is not enough to identify a pane.
    if (!raw.slice(-4, -1).some((line) => line[col] === "│")) return screen;
    raw = raw.map((line) => {
      // A wide character in a session title can shift the separator's string index.
      const at = line[col] === "│" ? col : line.indexOf("│");
      return at < 0 ? line : line.slice(at + 1).replace(/^ /, "");
    });
    screen = raw.join("\n");
  }

  // The right-hand preview can still be open alongside the Command Center.
  const sample = raw.slice(-30);
  if (sample.length < 6) return screen;
  const counts = new Map<number, number>();
  for (const l of sample) {
    for (let c = l.indexOf("│", 20); c >= 0; c = l.indexOf("│", c + 1)) {
      counts.set(c, (counts.get(c) ?? 0) + 1);
    }
  }
  let bestCol = -1;
  let bestCount = 0;
  for (const [col, n] of counts) {
    if (n > bestCount || (n === bestCount && col > bestCol)) {
      bestCol = col;
      bestCount = n;
    }
  }
  if (bestCol < 20 || bestCount < Math.max(6, Math.ceil(sample.length * 0.5))) return screen;
  if (sample.slice(-4).filter((l) => l[bestCol] === "│").length < 2) return screen;
  return raw.map((l) => {
    if (l[bestCol] === "│") return l.slice(0, bestCol);
    // Wide CJK/emoji chars can shift the JS string index of `│` slightly left of `bestCol`.
    const near = l.lastIndexOf("│", bestCol + 2);
    if (near >= Math.max(20, bestCol - 12) && near < bestCol && (near === 0 || l[near - 1] === " ")) return l.slice(0, near);
    return l;
  }).join("\n");
}

function screenLines(screen: string): string[] {
  const lines = stripCodexSidebar(screen).replace(/\r/g, "").split("\n").map((l) => l.replace(/\s+$/, ""));
  while (lines.length && blank(lines.at(-1)!)) lines.pop();
  return lines;
}

/** "Option 1           First choice." → label and description (two spaces or more between them). */
function columns(text: string): { label: string; description?: string } {
  const m = /^(.+?)\s{2,}(\S.*)$/.exec(text);
  return m ? { label: m[1]!.trim(), description: m[2]!.trim() } : { label: text.trim() };
}

/** The dialog on Codex's screen, or null when none is (or the screen shows one this doesn't know). */
export function readCodexPrompt(screen: string): CodexPrompt | null {
  const lines = screenLines(screen);
  let f = -1;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 8); i--) if (FOOTER_RE.test(lines[i]!)) {
    f = i;
    break;
  }
  if (f < 0) return null;
  if (lines.slice(f + 1).some((l) => COMPOSER_RE.test(l.trimStart()))) return null;
  let t = -1;
  let titleEnd = -1;
  let title = "";
  for (let i = f - 1; i >= Math.max(0, f - 80); i--) {
    if (TITLE_RE.test(lines[i]!)) {
      t = i;
      titleEnd = i;
      title = lines[i]!.trim();
      break;
    }
    // Narrow panes can wrap an approval question across 2–3 lines before the blank line/body.
    if (WRAPPED_TITLE_LEAD_RE.test(lines[i]!) && !ROW_RE.test(lines[i]!)) {
      let joined = lines[i]!.trim();
      for (let j = i + 1; j < Math.min(f, i + 3); j++) {
        const next = lines[j]!.trim();
        if (!next || ROW_RE.test(lines[j]!) || /^[$•●-]/.test(next)) break;
        joined = `${joined} ${next}`;
        if (TITLE_RE.test(joined)) {
          t = i;
          titleEnd = j;
          title = joined;
          break;
        }
      }
      if (t >= 0) break;
    }
  }
  if (t < 0) return null;

  // Rows (a long one wraps onto lines indented under its text), and what comes before them.
  const rows: CodexRow[] = [];
  const before: string[] = [];
  let last: { row: CodexRow; at: number } | null = null;
  for (let i = titleEnd + 1; i < f; i++) {
    const l = lines[i]!;
    const m = ROW_RE.exec(l);
    const ff = !m ? FREEFORM_RE.exec(l) : null;
    if (m || ff) {
      const text = (m ? m[4]! : ff![3]!).trim();
      const at = l.indexOf(text);
      const row: CodexRow = { n: m ? Number(m[3]) : null, label: text, selected: Boolean(m ? m[2] : ff![2]), stop: rows.length };
      if (ff) row.input = true;
      rows.push(row);
      last = { row, at };
      continue;
    }
    if (blank(l)) {
      last = null;
      continue;
    }
    if (last && indent(l) >= last.at - 1 && rows.length) {
      last.row.label = `${last.row.label} ${l.trim()}`;
      continue;
    }
    if (!rows.length) before.push(l.trim());
  }
  if (!rows.length) return null;
  const approval = APPROVAL_TITLE_RE.test(title);
  for (const r of rows) {
    // An approval's rows end in their shortcut; other lists' rows are a label and a description.
    const k = approval ? SHORTCUT_RE.exec(r.label) : null;
    if (k) {
      r.key = k[1]!.toLowerCase();
      r.label = r.label.slice(0, k.index).trim();
    } else if (r.n !== null) Object.assign(r, columns(r.label));
  }
  const body = before.join("\n").trim();

  if (QUESTION_RE.test(title)) {
    const options = rows.filter((r) => !r.input);
    const other = options.find((r) => OTHER_RE.test(r.label)) ?? null;
    const freeform = rows.find((r) => r.input) ?? null;
    return { kind: "question", progress: title, question: body, rows: options.filter((r) => r !== other), other, freeform, stops: rows };
  }
  if (approval) return { kind: "approval", title, body, rows, stops: rows };
  return { kind: "choice", title, body, rows, stops: rows };
}

/** What a card stands for: the same dialog keeps its card while the cursor moves. */
export function codexPromptKey(p: CodexPrompt): string {
  const head = p.kind === "question" ? `${p.progress}\n${p.question}` : `${p.title}\n${p.body}`;
  return `${p.kind}\n${head}\n${p.stops.map((r) => r.label).join("\n")}`;
}

/** ↑/↓ from the cursor's row to `to`. */
export function codexMovesTo(p: CodexPrompt, to: CodexRow): string[] {
  const at = p.stops.find((r) => r.selected)?.stop ?? 0;
  const n = to.stop - at;
  return Array.from({ length: Math.abs(n) }, () => (n > 0 ? "down" : "up"));
}

// A screen open over the prompt ends in one of these key hints (the model and reasoning pickers'
// "enter select · esc back", the questions' "enter to submit answer", an approval's "Press enter to
// confirm", the /hooks overlay's "t trust all · enter review · esc close" / "enter details · esc close",
// an open async question's "enter submit ... ctrl+] skip"); a running turn's "esc to interrupt"
// isn't one: the prompt is still there.
const OPEN_QUEUE_HINT_RE = /\b(?:(?:enter|return)\s+submit\b.*\b(?:ctrl\+\]|skip|main prompt)\b|alt\+↓\s+main prompt)\b/i;
const OPEN_HINT_RE = /\b(?:esc back|(?:^|·\s+)esc close|esc to (?:cancel|go back|close|dismiss|exit)|esc cancels\.|enter (?:select|default)|enter (?:confirm|continue|review|details)\s*·\s*esc (?:back|close|quit|skip)|enter\/esc continue\s*·|enter to (?:confirm|select|submit|resume|continue)|press enter|(?:enter|return)\s+submit\b.*\b(?:ctrl\+\]|skip|main prompt)\b|alt\+↓\s+main prompt)\b/i;
const HOOKS_OVERLAY_FOOTER_RE = /\b(?:t trust all\s*·\s*enter review|enter details)\s*·\s*esc close\b|\bt trust\s*·\s*esc back\b/i;
const OVERLAY_LINE_RE = /^(?:(?:reverse|forward)-i-search:|Browsing(?:\s+transcript)?\s*·)/i;
// The composer's line: `› ` or `» ` (Ultra reasoning effort) and what's typed/placeholder, never a list's `› 3. High`.
const COMPOSER_RE = /^[›»](?:\s|$)(?!\s*\d+\.\s)/;

/** Whether Codex's interactive `/hooks` manager or per-event hook detail screen is currently open. */
export function codexHooksOverlayOpen(screen: string): boolean {
  const tail = screenLines(screen).slice(-6);
  const f = tail.findLastIndex((l) => HOOKS_OVERLAY_FOOTER_RE.test(l));
  return f >= 0 && !tail.slice(f + 1).some((l) => COMPOSER_RE.test(l.trimStart()));
}

/** Whether Codex shows its prompt with nothing over it (no picker, list, pager or dialog): its composer near the bottom. */
export function codexAtPrompt(screen: string): boolean {
  if (readCodexPrompt(screen) || codexHooksOverlayOpen(screen)) return false;
  const tail = screenLines(screen).slice(-14);
  const composer = tail.findLastIndex((l) => COMPOSER_RE.test(l.trimStart()));
  if (composer < 0) return false;
  // Overlay/picker footers render below the cursor row (or replace the composer);
  // prose in the transcript above the composer ("1. Press Esc to close Wrap Up.") is not an overlay.
  if (tail.slice(composer + 1).some((l) => OPEN_HINT_RE.test(l) || OVERLAY_LINE_RE.test(l.trim()))) return false;
  // An expanded queued async-question card can sit directly above the main prompt (`alt+↓ main prompt`).
  if (tail.slice(0, composer).some((l) => OPEN_QUEUE_HINT_RE.test(l))) return false;
  return true;
}

const QUEUED_HEADER_RE = /^(?:•\s*)?Queued follow-up inputs$/i;
const QUEUED_QUESTION_RE = /^\?\s*\d+\s+questions?\b/i;

/**
 * Whether the screen shows Codex's collapsed non-blocking async-question queue (`• Queued follow-up inputs` /
 * `? 1 question` / `shift+← to answer` or `alt+↑ to answer`) directly above an open composer (`›` / `»`),
 * with no blocking dialog or open question overlay.
 */
export function codexQueuedCollapsed(screen: string): boolean {
  if (!codexAtPrompt(screen)) return false;
  const nonEmpty = screenLines(screen).map((l) => l.trim()).filter(Boolean);
  let header = -1;
  for (let i = nonEmpty.length - 1; i >= Math.max(0, nonEmpty.length - 16); i--) {
    if (QUEUED_HEADER_RE.test(nonEmpty[i]!)) {
      header = i;
      break;
    }
  }
  if (header < 0) return false;
  const below = nonEmpty.slice(header + 1);
  const qAt = below.findIndex((l) => QUEUED_QUESTION_RE.test(l));
  if (qAt < 0 || qAt > 6) return false;
  if (!/\bto answer$/i.test(below[qAt + 1] ?? "")) return false;
  return below.slice(qAt + 2).some((l) => COMPOSER_RE.test(l));
}

const WORKING_LINE_RE = /^[•◦∙⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s+(.+?)\s*\(([^()]*?esc to interrupt)\)(?:\s*[·•]\s*(.*))?$/i;
const BACKGROUND_RE = /^(\d+)\s+background terminals? running\b/i;
const LIVE_TOOL_RE = /^▸\s+(?:(\d+\s+tool calls?)\s+·\s+)?(Running\s+.+|Calling\s+.+|Waiting for\s+.+)$/i;
const ELAPSED_IN_PAREN_RE = /^((?:\d+h\s*)?(?:\d+m\s*)?\d+(?:\.\d+)?s)\s*[•·-]/i;
const DETAIL_LINE_RE = /^└\s+(.+)$/;
const SHELL_WRAP_RE = /^(?:\/\S*\/)?(?:ba|z|fi|da)?sh\s+-l?c\s+(['"])([\s\S]*)\1\s*$/;

function cleanWorkingDetail(raw: string): string | null {
  const s = raw.trim();
  if (!s || /^Tip:/i.test(s)) return null;
  const m = SHELL_WRAP_RE.exec(s);
  const body = (m ? m[2]! : s).replace(/\s+/g, " ").trim();
  if (!body) return null;
  return body.length > 96 ? `${body.slice(0, 95).trimEnd()}…` : body;
}

/**
 * Codex's live working status line above the composer (e.g. `• Designing preview schema (5m 00s • esc to interrupt)`
 * or `• Reviewing approval request (1m 17s • esc to interrupt)` with a non-Tip `└ ...` detail line), formatted
 * with trailing ` · <elapsed>` so Chat's activity stem/log deduplicates ticking updates smoothly.
 */
export function readCodexWorkingStatus(screen: string): string | null {
  return readCodexActivity(screen).text;
}

/** The spinner and the /ps counter share a line, or wrap above the composer.
 * Keep the current tool alongside the progress headline. Finished groups
 * ("Ran …", "Explored …") are already in the timeline from the rollout. */
export function readCodexActivity(screen: string): { text: string | null; shells: number; tip?: string } {
  const lines = screenLines(screen);
  let end = lines.length;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 14); i--) {
    if (COMPOSER_RE.test(lines[i]!.trimStart())) {
      end = i;
      break;
    }
  }
  // Only the live footer below the composer can put a run to sleep.
  const sleeping = lines.slice(end + 1, end + 5).some((l) => /(?:^|\s)∞ Sleeping\s*$/.test(l))
    && readCodexStatusBar(screen)?.effort === "persistent";
  const start = Math.max(0, end - 18);
  let shells = 0;
  for (let i = end - 1; i >= start; i--) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    const counter = BACKGROUND_RE.exec(trimmed.replace(/^[·•]\s*/, ""));
    // A sentence in the transcript can start with this count too. Require
    // the actual footer hint or a continuation directly below the spinner.
    if (!shells && counter && (/\/ps\b/.test(trimmed) || WORKING_LINE_RE.test(lines[i - 1]?.trim() ?? ""))) shells = Number(counter[1]);
    const m = WORKING_LINE_RE.exec(trimmed);
    if (!m) continue;
    if (m[3]) shells = Number(BACKGROUND_RE.exec(m[3])?.[1] ?? shells);
    if (sleeping) return { text: "∞ Sleeping", shells };
    let headline = m[1]!.replace(/\s+/g, " ").trim();
    if (!headline) continue;
    const elapsed = ELAPSED_IN_PAREN_RE.exec(m[2]!.trim())?.[1]?.replace(/\s+/g, " ").trim() ?? null;
    let detail: string | null = null;
    let tip: string | undefined;
    for (let j = i + 1; j < Math.min(end, i + 4); j++) {
      const dm = DETAIL_LINE_RE.exec(lines[j]!.trim());
      if (!dm) break;
      const hint = /^Tip:\s*(.+)$/i.exec(dm[1]!);
      if (hint) tip = hint[1]!.trim();
      else detail ??= cleanWorkingDetail(dm[1]!);
    }
    if (!detail) {
      // Short transcripts leave many rows of blank space above the spinner.
      for (let j = i - 1; j >= 0; j--) {
        const line = lines[j]!.trim();
        if (!line) continue;
        const tool = LIVE_TOOL_RE.exec(line);
        const action = tool && cleanWorkingDetail(tool[2]!);
        if (action && tool) {
          const parts = /^Working(?:…|\.{3})?$/i.test(headline) ? [] : [headline];
          if (tool[1]) parts.push(tool[1]);
          if (!headline.includes(action)) parts.push(action);
          headline = parts.join(" · ");
        }
        break;
      }
    }
    const base = detail ? `${headline}: ${detail}` : headline;
    return { text: elapsed ? `${base} · ${elapsed}` : base, shells, ...(tip ? { tip } : {}) };
  }
  return { text: sleeping ? "∞ Sleeping" : null, shells };
}

const EFFORT_WORDS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent", "default"]);

/**
 * The model label and reasoning effort shown in Codex's footer below the composer
 * (e.g. `GPT-6-Astra xhigh fast · ~/code/inapse-spaces · Explore Astra animation ideas`), or null.
 */
export function readCodexStatusBar(screen: string): { modelLabel: string; effort: string | null; tier: "Fast" | "Flex" | null } | null {
  const lines = screenLines(screen);
  let composer = -1;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 12); i--) {
    if (COMPOSER_RE.test(lines[i]!.trimStart())) {
      composer = i;
      break;
    }
  }
  if (composer < 0) return null;
  for (let i = composer + 1; i < Math.min(lines.length, composer + 5); i++) {
    const line = lines[i]!.trim();
    if (!line || /^\?|^←\s+for agents/i.test(line)) continue;
    const head = line.split(/\s+·\s+/)[0]?.trim() ?? "";
    if (!head || /\bfor shortcuts\b|\bfor agents\b/i.test(head)) continue;
    const tokens = head.split(/\s+/);
    if (tokens.length < 2) continue;
    // Strip optional trailing service-tier tag (`fast`, `flex`).
    let end = tokens.length;
    const tag = tokens[end - 1]!.toLowerCase();
    const tier = tag === "fast" ? "Fast" : tag === "flex" ? "Flex" : null;
    if (tier) end--;
    let effort: string | null = null;
    if (end >= 2 && EFFORT_WORDS.has(tokens[end - 1]!.toLowerCase())) {
      const e = tokens[end - 1]!.toLowerCase();
      effort = e === "default" ? null : e;
      end--;
    }
    const modelLabel = tokens.slice(0, end).join(" ").trim();
    if (!modelLabel || !/[a-z0-9]/i.test(modelLabel) || end === tokens.length) continue;
    return { modelLabel, effort, tier };
  }
  return null;
}
