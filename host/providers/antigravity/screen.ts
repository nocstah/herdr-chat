// Antigravity CLI's TUI screen reader for the terminal view (terminal.ts):
// - status bar: execution mode (`default`, `accept-edits`, `auto`, `plan`),
//   model display name and effort level;
// - idle prompt detection (`agyAtPrompt`): for returning to the chat view once
//   an interactive TUI overlay (/resume, /config, /permissions, /model…) closes;
// - blocking dialogs (`readAgyPrompt`): workspace trust confirmation, numbered
//   tool/edit/create permission prompts, and `ask_question` prompts.

export type AgyMode = "default" | "accept-edits" | "auto" | "plan";

export type AgyStatusBar = {
  mode: AgyMode;
  modelName: string | null;
  effort: string | null;
};

export type AgyRow = {
  n: number | null;
  label: string;
  description?: string;
  /** Shortcut key if shown in parentheses or numbered row (e.g. "1", "2"). */
  key?: string;
  selected: boolean;
  checked?: boolean;
  input?: boolean;
  stop: number;
};

export type AgyPrompt =
  | { kind: "permission"; title: string; body: string; rows: AgyRow[]; stops: AgyRow[] }
  | { kind: "question"; progress: string | null; question: string; rows: AgyRow[]; other: AgyRow | null; submit: AgyRow | null; multi: boolean; stops: AgyRow[] }
  | { kind: "confirm"; title: string; body: string; rows: AgyRow[]; stops: AgyRow[] }
  | {
      kind: "worker_approval";
      worker: string;
      toolName: string;
      target: string;
      approveKey: string;
      manageKey: string | null;
      title: string;
      body: string;
      rows: AgyRow[];
      stops: AgyRow[];
    };

export type AgyPermissionDetail = {
  /** Shell command extracted from a command permission prompt, or null for non-command approvals. */
  command: string | null;
  /** Human explanation ("Reason: …"), cleanly separated from the command. */
  reason: string | null;
  /** Original body text (fallback for non-command prompts such as diffs or trust dialogs). */
  body: string;
};

export type AgyQuotaWarning = {
  id: string;
  title: string;
  message: string;
  errorId: string | null;
  links?: Array<{ label: string; url: string }>;
};

export type AgyFeedbackSurvey = {
  question: string;
  skipKey: string;
};

export type AgyArtifactReviewScreen = {
  /** `banner`: normal prompt with `N artifact · /artifact to review`; `panel`: open `/artifact` view; `detail`: open artifact reader. */
  surface: "banner" | "panel" | "detail";
  /** Pending count read from screen (`1 artifact · /artifact to review` or `Action required (N left)`), or null when unspecified. */
  pendingCount: number | null;
  /** Artifact filenames visible on screen (when in `/artifact` panel or detail), if any. */
  names: string[];
};

export type AgyScreenStep = {
  text: string;
  status: "pending" | "in_progress" | "completed" | "skipped" | "failed";
};

export type AgyScreenTask = {
  /** HH:MM:SS clock timestamp shown in `[07:52:01]`. */
  clock: string;
  /** Command or description shown in the task box. */
  title: string;
  state: "running" | "done" | "failed" | "stopped";
};

export type AgyScreenBackground = {
  /** True when Antigravity's main composer layout is visible (not a dialog or slash overlay). */
  atMainScreen: boolean;
  /** Count from the status bar (`N task(s) · /tasks`), or null when absent. */
  statusTaskCount: number | null;
  /** Live rows parsed from the background-tasks box below the composer. */
  tasks: AgyScreenTask[];
};

export type AgyScreenSwarmAgent = {
  /** Parsed swarm worker name (e.g. "verifier") for `Swarm Worker (<name>)`, else raw label. */
  name: string;
  /** True when formatted as a Swarm Worker (`Swarm Worker (<name>)`), false for generic subagents. */
  swarmWorker: boolean;
  /** Full raw label inside `Agent(...)`. */
  label: string;
  status: "working" | "waiting" | "blocked";
  /** Live thinking, tool, waiting, or blocked summary without the trailing elapsed duration. */
  activity: string;
  /** Trailing elapsed timer shown on screen (e.g. "43m49s"), or null. */
  elapsed: string | null;
};

export type AgyScreenSwarm = {
  title: string | null;
  done: boolean;
  /** Latest board snippet from the `Swarm(...)` footer row, or null when done/empty. */
  summary: string | null;
  posts: number | null;
  agents: AgyScreenSwarmAgent[];
};

type AgyComposerLayout = {
  topRule: number;
  bottomRule: number;
  lastRule: number;
  box: string[];
  taskBox: string[];
  swarmBox: string[];
  below: string[];
};

const SOLID_RE = /^\s*─{8,}\s*$/;
const ANSI_ESCAPE_RE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-9;?]*[ -/]*[@-~])/g;
const COMPOSER_RE = /^>\s*(?:$|Auto mode:|Plan mode:|Accept-edits mode:|Type a message|Ask anything|[^\d])/i;
const COMPOSER_PLACEHOLDER_RE = /^(?:$|Auto mode:|Plan mode:|Accept-edits mode:|Type a message\b|Ask anything\b)/i;
const STATUS_LEFT_RE = /^(?:\?\s+for shortcuts|esc to cancel|Press up to edit queued messages)\b/i;
const STATUS_MODE_RE = /^(auto|plan|accept-edits)$/i;
const STATUS_EFFORT_RE = /^(minimal|low|medium|high|xhigh|max)$/i;
const STATUS_TRAILING_RE = /^(?:\/\s*(?:tasks|artifact(?:\s+to\s+review)?|swarm|agents)|\d+\s+(?:tasks?(?:\(s\))?|artifacts?|(?:sub)?agents?(?:\(s\))?))$/i;
const STATUS_TASK_COUNT_RE = /(?:^|[·•]\s*)(\d+)\s+tasks?(?:\(s\))?(?:\s*[·•]\s*\/tasks)?\b/i;
const STATUS_SUBAGENT_COUNT_RE = /(?:^|[·•]\s*)(\d+)\s+subagents?(?:\(s\))?(?:\s*[·•]\s*\/agents)?\b/i;
const BG_TASK_LOOSE_RE = /^\s{1,6}[●○◐◓◑◒✓✔✗✕✖⊘]\s+\[\d{2}:\d{2}:\d{2}\]\s+\S/;
const BG_TASK_LINE_RE = /^\s{1,6}([●○◐◓◑◒✓✔✗✕✖⊘])\s+\[(\d{2}:\d{2}:\d{2})\]\s+(.+?)\s+(running|done|finished|failed|canceled|cancelled|stopped)\s*$/i;
const SWARM_FOOTER_RE = /^\s{1,6}[●○◐◓◑◒✓✔✗✕✖⊘]\s+Swarm\(/;
const AGENT_FOOTER_RE = /^\s{1,6}[●○◐◓◑◒✓✔✗✕✖⊘]\s+Agent\(/;
const STEP_PREFIX_RE = /^\d+\/\d+\s+steps?\s*[·•]\s*/i;
const STEP_TREE_FIRST_RE = /^\s{1,6}[⎿└╰]\s+([✓✔●◐◓◑◒○◌✗✕✖⊘–—-])\s+(\S.*)$/;
const STEP_TREE_ITEM_RE = /^\s{2,10}([✓✔●◐◓◑◒○◌✗✕✖⊘–—-])\s+(\S.*)$/;

// Overlays opened by slash commands (/model, /effort, /config, /permissions, /resume, /help…).
const OVERLAY_HINT_RE = /(?:Keyboard:.*\besc\b|enter\s+Select\s+esc\b|\besc\s+Go\s+Back\b|\besc\s+to\s+(?:go\s+back|close)\b)/i;

// Dialog footers when `agy` is blocked waiting for a confirmation or answer.
const DIALOG_FOOTER_RE = /(?:↑\/↓\s*Navigate\s*·\s*enter\s*Confirm|enter\s*(?:to\s*)?(?:confirm|select|submit)|esc\s*(?:to\s*)?(?:cancel|deny|reject|skip)|tab\s*(?:to\s*)?(?:add\s*(?:notes|feedback|instructions)|reject)|space\s*(?:to\s*)?toggle|press\s+1|f\s+to\s+view\s+full\s+diff)/i;
const NUMBERED_ROW_RE = /^(\s*)([>›❯▸]\s*)?(\d+)\.\s+(.*)$/;
const PLAIN_CURSOR_RE = /^(\s*)([>›❯▸])\s+(.+)$/;
const BOX_RE = /^\[([ ✔✓xX])\]\s+(.*)$/;
const SUBMIT_RE = /^\s*([>›❯▸]\s*)?Submit\s*$/i;
const OTHER_RE = /^(?:Other(?:\b|\s*\(|:|$)|Type (?:your answer|something)|Write-in(?:\b|\.{3}|…))/i;
const QUESTION_HEADER_RE = /^(?:Question\s+\d+\/\d+.*|.*(?:\?|:))$/i;

const blank = (l: string) => !l.trim();
const indent = (l: string) => /^\s*/.exec(l)![0].length;

function screenLines(screen: string): string[] {
  const lines = screen.replace(/\r/g, "").split("\n").map((l) => l.replace(/\s+$/, ""));
  while (lines.length && blank(lines.at(-1)!)) lines.pop();
  return lines;
}

/** Split `"Option A   Description text"` on two or more spaces. */
function columns(text: string): { label: string; description?: string } {
  const m = /^(.+?)\s{2,}(\S.*)$/.exec(text);
  return m ? { label: m[1]!.trim(), description: m[2]!.trim() } : { label: text.trim() };
}

/**
 * Parse Antigravity CLI's bottom status line, e.g.:
 *   `? for shortcuts                                 auto · Gemini 4 Neon · xhigh`
 *   `esc to cancel                                   accept-edits · Gemini 4 Neon · high`
 *   `esc to cancel        auto · Gemini 4 Neon · xhigh · 1 task(s) · /tasks`
 *   `? for shortcuts                                        Gemini 4 Neon · xhigh`
 */
export function readAgyStatusBar(screen: string): AgyStatusBar | null {
  const lines = screenLines(screen);
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 3); i--) {
    const raw = lines[i]!;
    if (SOLID_RE.test(raw) || OVERLAY_HINT_RE.test(raw)) continue;
    // Right segment sits after 2+ spaces (or is the whole trimmed line when left side is empty).
    const parts = raw.trim().split(/\s{2,}/);
    const right = parts.at(-1)?.trim() ?? "";
    if (!right || (!right.includes("·") && !STATUS_LEFT_RE.test(parts[0] ?? ""))) continue;
    // Ignore status lines where the right part is clearly a hint rather than a model/mode line.
    if (STATUS_LEFT_RE.test(right) || /Navigate|Confirm|shortcuts/i.test(right)) continue;
    const segs = right.split(/\s*·\s*/).map((s) => s.trim()).filter(Boolean);
    while (segs.length > 1 && STATUS_TRAILING_RE.test(segs.at(-1)!)) segs.pop();
    if (!segs.length || STATUS_TRAILING_RE.test(segs[0]!)) continue;
    let mode: AgyMode = "default";
    if (segs.length >= 2 && STATUS_MODE_RE.test(segs[0]!)) {
      mode = segs.shift()!.toLowerCase() as AgyMode;
    }
    let effort: string | null = null;
    if (segs.length >= 2 && STATUS_EFFORT_RE.test(segs.at(-1)!)) {
      effort = segs.pop()!.toLowerCase();
    }
    const modelName = segs.join(" · ").trim() || null;
    if (!modelName || STATUS_MODE_RE.test(modelName)) continue;
    return { mode, modelName, effort };
  }
  return null;
}

/**
 * Locate Antigravity's bottom composer box (`──── / > ... / ────`), accounting for
 * optional stacked footer boxes drawn directly beneath the composer above the status bar:
 * - background tasks (`● [HH:MM:SS] ... running`),
 * - live `/swarm` status (`● Swarm(...) ...`) and subagent/worker rows (`● Agent(...) ...`).
 */
function findAgyComposer(
  lines: string[],
  opts: { ruleRe?: RegExp; maxBelow?: number; maxScanTail?: number } = {},
): AgyComposerLayout | null {
  const ruleRe = opts.ruleRe ?? SOLID_RE;
  const maxBelow = opts.maxBelow ?? 2;
  const maxScanTail = opts.maxScanTail ?? 6;
  let lastRule = -1;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - maxScanTail); i--) {
    if (ruleRe.test(lines[i]!)) {
      lastRule = i;
      break;
    }
  }
  if (lastRule < 1) return null;
  const below = lines.slice(lastRule + 1).filter((l) => !blank(l));
  if (below.length > maxBelow) return null;
  if (below.some((l) => OVERLAY_HINT_RE.test(l))) return null;

  let curBottom = lastRule;
  const taskBox: string[] = [];
  const swarmBox: string[] = [];
  for (let stack = 0; stack < 3; stack++) {
    let prevRule = -1;
    for (let i = curBottom - 1; i >= Math.max(0, curBottom - 26); i--) {
      if (ruleRe.test(lines[i]!)) {
        prevRule = i;
        break;
      }
    }
    if (prevRule < 0) {
      return {
        topRule: -1,
        bottomRule: curBottom,
        lastRule,
        box: lines.slice(Math.max(0, curBottom - 4), curBottom),
        taskBox,
        swarmBox,
        below,
      };
    }
    const candBox = lines.slice(prevRule + 1, curBottom);
    const isComposer = candBox.some((l) => COMPOSER_RE.test(l) || /^!(?:\s|$)/.test(l));
    const hasTask = candBox.some((l) => BG_TASK_LOOSE_RE.test(l));
    const hasSwarm = candBox.some((l) => SWARM_FOOTER_RE.test(l) || AGENT_FOOTER_RE.test(l));
    if (!isComposer && (hasTask || hasSwarm)) {
      let hasAbove = false;
      for (let i = prevRule - 1; i >= Math.max(0, prevRule - 26); i--) {
        if (ruleRe.test(lines[i]!)) {
          hasAbove = true;
          break;
        }
      }
      if (hasAbove) {
        if (hasTask) taskBox.unshift(...candBox);
        if (hasSwarm) swarmBox.unshift(...candBox);
        curBottom = prevRule;
        continue;
      }
    }
    return { topRule: prevRule, bottomRule: curBottom, lastRule, box: candBox, taskBox, swarmBox, below };
  }
  return {
    topRule: -1,
    bottomRule: curBottom,
    lastRule,
    box: lines.slice(Math.max(0, curBottom - 4), curBottom),
    taskBox,
    swarmBox,
    below,
  };
}

/** Find an indented Antigravity `update_steps` checklist tree ending at `scanEnd` (`  ⎿  ✓ ...` / `  └ ✓ ...`). */
function findStepsTreeRange(lines: string[], scanEnd: number): { start: number; end: number } | null {
  if (scanEnd < 0) return null;
  let foundLead = -1;
  const minIdx = Math.max(0, scanEnd - 40);
  for (let i = scanEnd; i >= minIdx; i--) {
    const raw = lines[i]!;
    if (STEP_TREE_FIRST_RE.test(raw)) {
      foundLead = i;
      break;
    }
    if (STEP_TREE_ITEM_RE.test(raw)) continue;
    if (!blank(raw) && !SOLID_RE.test(raw) && !SPINNER_LINE_RE.test(raw) && !TIP_START_RE.test(raw) && indent(raw) >= 4) {
      continue;
    }
    break;
  }
  return foundLead >= 0 ? { start: foundLead, end: scanEnd } : null;
}

function stepGlyphStatus(glyph: string): AgyScreenStep["status"] {
  if (glyph === "✓" || glyph === "✔") return "completed";
  if (glyph === "●" || glyph === "◐" || glyph === "◓" || glyph === "◑" || glyph === "◒") return "in_progress";
  if (glyph === "✗" || glyph === "✕" || glyph === "✖") return "failed";
  if (glyph === "⊘" || glyph === "–" || glyph === "—" || glyph === "-") return "skipped";
  return "pending";
}

function parseStepsTree(lines: string[], range: { start: number; end: number }): AgyScreenStep[] {
  const out: AgyScreenStep[] = [];
  for (let i = range.start; i <= range.end; i++) {
    const raw = lines[i]!;
    const m = i === range.start ? STEP_TREE_FIRST_RE.exec(raw) : STEP_TREE_ITEM_RE.exec(raw);
    if (m) {
      out.push({ status: stepGlyphStatus(m[1]!), text: m[2]!.trim() });
    } else if (out.length && !blank(raw)) {
      const prev = out[out.length - 1]!;
      prev.text = joinWrapped([prev.text, raw]);
    }
  }
  return out;
}

/** Strip a trailing status bar line (if present) so dialog scanning looks at the dialog itself. */
function stripStatusBar(lines: string[]): string[] {
  if (!lines.length) return lines;
  const last = lines.at(-1)!;
  if (readAgyStatusBar(last)) return lines.slice(0, -1);
  return lines;
}

/** Parse numbered dialog rows (1..N in order), returning them and their start/end line indices. */
function parseNumberedDialog(lines: string[]): { rows: AgyRow[]; first: number; last: number; footer: number } | null {
  // Scan from bottom up for either a dialog footer or the last numbered row.
  let footer = lines.length;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 6); i--) {
    if (DIALOG_FOOTER_RE.test(lines[i]!)) {
      footer = i;
      break;
    }
  }
  let end = -1;
  for (let i = footer - 1; i >= Math.max(0, footer - 50); i--) {
    if (NUMBERED_ROW_RE.test(lines[i]!)) {
      end = i;
      break;
    }
  }
  if (end < 0) return null;

  // Walk upwards from row N to row 1, checking strictly sequential numbering.
  const at: number[] = [];
  let want = Number(NUMBERED_ROW_RE.exec(lines[end]!)![3]);
  if (want < 2) return null;
  for (let i = end; i >= Math.max(0, end - 60) && want >= 1; i--) {
    const m = NUMBERED_ROW_RE.exec(lines[i]!);
    if (!m) continue;
    if (Number(m[3]) !== want) return null;
    at.unshift(i);
    want--;
  }
  if (want !== 0) return null;

  // Require either a cursor marker (`>` / `›` / `❯`) on one of the rows OR a recognized dialog footer
  // so an ordinary numbered markdown list in assistant output is never mistaken for a prompt.
  const hasCursor = at.some((idx) => Boolean(NUMBERED_ROW_RE.exec(lines[idx]!)![2]));
  if (!hasCursor && footer === lines.length) return null;

  const rows: AgyRow[] = [];
  for (let k = 0; k < at.length; k++) {
    const i = at[k]!;
    const m = NUMBERED_ROW_RE.exec(lines[i]!)!;
    const col = m[1]!.length + (m[2]?.length ?? 0) + m[3]!.length + 2;
    let text = m[4]!.trim();
    const notes: string[] = [];
    const next = at[k + 1] ?? footer;
    let submit: AgyRow | null = null;
    for (let j = i + 1; j < next; j++) {
      const l = lines[j]!;
      if (SUBMIT_RE.test(l)) {
        submit = { n: null, label: "Submit", selected: Boolean(SUBMIT_RE.exec(l)![1]), stop: 0 };
        break;
      }
      if (blank(l) || SOLID_RE.test(l) || DIALOG_FOOTER_RE.test(l)) break;
      if (indent(l) < col - 2) break;
      notes.push(l.trim());
    }
    const box = BOX_RE.exec(text);
    const checked = box ? box[1] !== " " : undefined;
    if (box) text = box[2]!.trim();
    else text = text.replace(/^✓\s+/, "").trim();
    const split = columns(text);
    const desc = [split.description, ...notes].filter(Boolean).join(" ");
    rows.push({
      n: Number(m[3]),
      label: split.label,
      ...(desc ? { description: desc } : {}),
      key: m[3]!,
      selected: Boolean(m[2]),
      ...(checked !== undefined ? { checked } : {}),
      stop: rows.length,
    });
    if (submit) rows.push({ ...submit, stop: rows.length });
  }
  return { rows, first: at[0]!, last: end, footer };
}

/** Parse an unnumbered cursor confirm dialog (e.g. Workspace trust: `> Yes, I trust this folder` / `  No, exit`). */
function parseConfirmDialog(lines: string[]): AgyPrompt | null {
  let footer = -1;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 5); i--) {
    if (DIALOG_FOOTER_RE.test(lines[i]!)) {
      footer = i;
      break;
    }
  }
  if (footer < 0) return null;

  // Find the contiguous block of choice rows right above the footer, one of which has a cursor `>`.
  let cur = -1;
  for (let i = footer - 1; i >= Math.max(0, footer - 15); i--) {
    if (PLAIN_CURSOR_RE.test(lines[i]!)) {
      cur = i;
      break;
    }
  }
  if (cur < 0) return null;
  const curMatch = PLAIN_CURSOR_RE.exec(lines[cur]!)!;
  const textCol = curMatch[1]!.length + 2; // column where the option text starts after `> `

  // Collect options around `cur` at matching text indent (no blank/rule boundaries).
  let first = cur;
  while (first > 0) {
    const prev = lines[first - 1]!;
    if (blank(prev) || SOLID_RE.test(prev)) break;
    if (PLAIN_CURSOR_RE.test(prev) || (indent(prev) === textCol && prev.trim().length <= 80 && !/[?:]$/.test(prev.trim()))) first--;
    else break;
  }
  let last = cur;
  while (last + 1 < footer) {
    const next = lines[last + 1]!;
    if (blank(next) || SOLID_RE.test(next)) break;
    if (PLAIN_CURSOR_RE.test(next) || (indent(next) === textCol && next.trim().length <= 80)) last++;
    else break;
  }

  const rows: AgyRow[] = [];
  for (let i = first; i <= last; i++) {
    const l = lines[i]!;
    const m = PLAIN_CURSOR_RE.exec(l);
    rows.push({ n: null, label: (m ? m[3]! : l).trim(), selected: Boolean(m), stop: rows.length });
  }
  if (rows.length < 2) return null;

  // Gather title & body lines above `first` back to top or horizontal rule.
  let top = first - 1;
  while (top >= 0 && !SOLID_RE.test(lines[top]!)) top--;
  const above = lines.slice(top + 1, first).map((l) => l.trim()).filter(Boolean);
  const qIdx = above.findIndex((l) => /\?$/.test(l));
  const title = qIdx >= 0 ? above[qIdx]! : above[0] ?? "Antigravity needs confirmation";
  const body = above.filter((_, idx) => idx !== (qIdx >= 0 ? qIdx : 0)).join("\n");
  return { kind: "confirm", title, body, rows, stops: rows };
}

/**
 * The interactive blocking dialog currently shown on Antigravity's screen,
 * or null when none is shown (or the screen shows an unrecognized overlay).
 */
export function readAgyPrompt(screen: string): AgyPrompt | null {
  const lines = stripStatusBar(screenLines(screen));
  if (!lines.length) return null;
  // Don't treat the slash-command pickers (/model, /effort, /config) as blocking asks.
  if (lines.slice(-6).some((l) => OVERLAY_HINT_RE.test(l))) return null;

  const num = parseNumberedDialog(lines);
  if (num) {
    // Gather lines above row 1 up to a horizontal rule (or at most 40 lines).
    let top = num.first - 1;
    const minTop = Math.max(-1, num.first - 40);
    while (top > minTop && !SOLID_RE.test(lines[top]!)) top--;
    const above = lines.slice(top + 1, num.first);
    while (above.length && blank(above[0]!)) above.shift();
    while (above.length && blank(above.at(-1)!)) above.pop();

    const submit = num.rows.find((r) => r.n === null && r.label === "Submit") ?? null;
    const optRows = num.rows.filter((r) => r !== submit);
    const multi = optRows.some((r) => r.checked !== undefined);
    const other = optRows.find((r) => OTHER_RE.test(r.label)) ?? null;
    if (other) other.input = true;

    const looksApproval = optRows.some((r) => /^(?:Yes|Allow|Approve|Run|Accept)\b/i.test(r.label))
      && optRows.some((r) => /^(?:No|Deny|Reject|Cancel)\b/i.test(r.label));

    if (!looksApproval && (multi || other || above.some((l) => /^Question\s+\d+\/\d+/i.test(l.trim())))) {
      const progressIdx = above.findIndex((l) => /^Question\s+\d+\/\d+/i.test(l.trim()));
      let progress: string | null = null;
      let question: string;
      if (progressIdx >= 0) {
        const m = /^(Question\s+\d+\/\d+)(?:\s*:\s*(.*))?$/i.exec(above[progressIdx]!.trim())!;
        progress = m[1]!;
        const inlineText = m[2]?.trim() ?? "";
        const after = above.slice(progressIdx + 1).map((l) => l.trim()).filter(Boolean);
        if (inlineText) {
          question = [inlineText, ...after].join(" ");
        } else {
          const before = above.slice(0, progressIdx).map((l) => l.trim()).filter((l) => l && !/^Question$/i.test(l));
          question = after.join(" ") || before.at(-1) || "Antigravity has a question";
        }
      } else {
        const qLines = above.map((l) => l.trim()).filter((l) => l && !/^Question$/i.test(l));
        question = qLines.at(-1) ?? "Antigravity has a question";
      }
      return {
        kind: "question",
        progress,
        question,
        rows: optRows.filter((r) => r !== other),
        other,
        submit,
        multi,
        stops: num.rows,
      };
    }

    // Permission / approval dialog: last question line above rows is the title; everything before it is the body.
    let qIdx = -1;
    for (let i = above.length - 1; i >= 0; i--) {
      if (QUESTION_HEADER_RE.test(above[i]!.trim())) {
        qIdx = i;
        break;
      }
    }
    const title = qIdx >= 0 ? above[qIdx]!.trim() : above.at(-1)?.trim() || "Antigravity needs approval";
    const bodyLines = qIdx >= 0 ? above.slice(0, qIdx) : above.slice(0, -1);
    const body = bodyLines.join("\n").trim();
    return { kind: "permission", title, body, rows: optRows, stops: num.rows };
  }

  return parseConfirmDialog(lines) ?? parseWorkerApproval(screenLines(String(screen ?? "").replace(ANSI_ESCAPE_RE, "")));
}

/**
 * Parse Antigravity CLI's inline subagent / swarm-worker approval callout right above the composer:
 *   ` ┃ worker needs approval for Bash`
 *   ` ┃ ────────────────────────────────────`
 *   ` ┃ ● Bash(.tools/bun/bun test ...)`
 *   ` ┃ ctrl+k approve · alt+j manage`
 */
function parseWorkerApproval(fullLines: string[]): Extract<AgyPrompt, { kind: "worker_approval" }> | null {
  if (fullLines.length < 4) return null;
  const comp = findAgyComposer(fullLines, { maxBelow: 2, maxScanTail: 8 });
  if (!comp || comp.topRule < 2) return null;
  if (!comp.box.some((l) => COMPOSER_RE.test(l) || /^!(?:\s|$)/.test(l))) return null;

  let end = comp.topRule - 1;
  while (end >= 0 && blank(fullLines[end]!)) end--;
  if (end < 1 || !/^\s*[┃│](?:\s|$)/.test(fullLines[end]!)) return null;

  const boxLines: string[] = [];
  for (let i = end; i >= Math.max(0, end - 28); i--) {
    const raw = fullLines[i]!;
    if (!/^\s*[┃│](?:\s|$)/.test(raw)) break;
    boxLines.unshift(raw.replace(/^\s*[┃│]\s?/, "").trimEnd());
  }
  while (boxLines.length && blank(boxLines[0]!)) boxLines.shift();
  while (boxLines.length && blank(boxLines.at(-1)!)) boxLines.pop();
  if (boxLines.length < 2) return null;

  const headerMatch = /^(.+?)\s+needs\s+approval(?:\s+for\s+(.+?))?\s*$/i.exec(boxLines[0]!.trim());
  if (!headerMatch) return null;
  const subject = headerMatch[1]!.trim();
  const headerTool = headerMatch[2]?.trim() || null;

  // Footer hint line(s) at the bottom of the callout (`ctrl+k approve · alt+j manage`).
  let hintIdx = -1;
  for (let i = boxLines.length - 1; i >= Math.max(1, boxLines.length - 3); i--) {
    if (/\bapprove\b/i.test(boxLines[i]!)) {
      hintIdx = i;
      break;
    }
  }
  if (hintIdx < 1) return null;
  const hintLine = boxLines.slice(hintIdx).map((l) => l.trim()).join(" ");
  const approveMatch = /([^\s·•]+)\s+approve\b/i.exec(hintLine);
  if (!approveMatch?.[1]) return null;
  const approveKey = normalizeHcKey(approveMatch[1]) ?? "ctrl+k";
  const manageMatch = /([^\s·•]+)\s+manage\b/i.exec(hintLine);
  const manageKey = manageMatch?.[1] ? normalizeHcKey(manageMatch[1]) : null;

  const inner = boxLines
    .slice(1, hintIdx)
    .filter((l) => !blank(l) && !/^\s*[─━═]{6,}\s*$/.test(l));

  let toolName = headerTool || "tool";
  let target = "";
  const body = inner.join("\n").trim();
  if (inner.length > 0) {
    const first = inner[0]!.trim();
    const callMatch = /^[●○▸•]\s*([A-Za-z_][A-Za-z0-9_.-]*)\(([\s\S]*)$/.exec(first);
    if (callMatch) {
      toolName = callMatch[1]!;
      const restLines = [callMatch[2]!, ...inner.slice(1)];
      let combined = /^(?:bash|run_command|shell)$/i.test(toolName)
        ? unwrapCommand(restLines.join("\n"))
        : joinWrapped(restLines);
      if (combined.endsWith(")")) combined = combined.slice(0, -1).trim();
      target = combined;
    } else {
      target = joinWrapped(inner);
    }
  }

  // Match the generic "worker" subject against the exact blocked Swarm Worker row below the composer.
  let worker = subject;
  const genericSubject = /^(?:a\s+)?(?:worker|subagent|agent)$/i.test(subject);
  if (genericSubject && comp.swarmBox.length > 0) {
    const swarm = parseSwarmFooterLines(comp.swarmBox);
    const blockedAgents = swarm?.agents.filter((a) => a.status === "blocked") ?? [];
    const exactTool = blockedAgents.find((a) => a.activity.toLowerCase().includes(toolName.toLowerCase()));
    const chosen = exactTool ?? blockedAgents[0];
    if (chosen) worker = chosen.name;
  }

  const title = !genericSubject || worker !== subject
    ? `@${worker.replace(/^@/, "")} needs approval for ${toolName}`
    : `${subject} needs approval for ${toolName}`;

  const rows: AgyRow[] = [
    { n: 1, label: `Approve (${approveKey})`, key: approveKey, selected: true, stop: 0 },
    ...(manageKey ? [{ n: 2, label: `Manage in terminal (${manageKey})`, key: manageKey, selected: false, stop: 1 }] : []),
  ];

  return {
    kind: "worker_approval",
    worker,
    toolName,
    target,
    approveKey,
    manageKey,
    title,
    body,
    rows,
    stops: rows,
  };
}

/** Stable identity of a dialog: stays the same as the cursor moves between choices. */
export function agyPromptKey(p: AgyPrompt): string {
  if (p.kind === "worker_approval") {
    return `worker_approval\n${p.worker}\n${p.toolName}\n${p.target}`;
  }
  const head = p.kind === "question" ? `${p.progress ?? ""}\n${p.question}` : `${p.title}\n${p.body}`;
  return `${p.kind}\n${head}\n${p.stops.map((r) => r.label).join("\n")}`;
}

/** Join terminal-wrapped prose paragraphs cleanly while keeping paragraph breaks. */
function unwrapProse(text: string): string {
  return text
    .trim()
    .split(/\n\s*\n/)
    .map((para) => {
      let out = "";
      for (const raw of para.split("\n")) {
        const part = raw.trim();
        if (!part) continue;
        if (!out) out = part;
        else if (/[A-Za-z0-9]-$/.test(out) && /^[A-Za-z0-9]/.test(part)) out += part;
        else out += ` ${part}`;
      }
      return out;
    })
    .filter(Boolean)
    .join("\n\n");
}

/** Join terminal-wrapped single-command text without corrupting mid-path wraps like `/omarelay\n/scripts`. */
function unwrapCommand(text: string): string {
  const rawLines = text.replace(/\r/g, "").split("\n");
  while (rawLines.length && blank(rawLines[0]!)) rawLines.shift();
  while (rawLines.length && blank(rawLines.at(-1)!)) rawLines.pop();
  if (rawLines.length <= 1) return (rawLines[0] ?? "").trim();
  // Preserve intentional multi-line scripts (blank lines inside, or varying inner indentation).
  const firstIndent = indent(rawLines[0]!);
  const hasStructure = rawLines.some((l, i) => blank(l) || (i > 0 && indent(l) > firstIndent + 1));
  if (hasStructure) {
    const minIndent = Math.min(...rawLines.filter((l) => !blank(l)).map(indent));
    return rawLines.map((l) => (blank(l) ? "" : l.slice(minIndent))).join("\n").trim();
  }
  let out = "";
  for (const raw of rawLines) {
    const part = raw.trim();
    if (!part) continue;
    if (!out) {
      out = part;
    } else if (out.endsWith("\\")) {
      out += `\n${part}`;
    } else if (
      (part.startsWith("/") && /[A-Za-z0-9._~-]$/.test(out))
      || (out.endsWith("/") && /^[A-Za-z0-9._~-]/.test(part))
      || (/[A-Za-z0-9._]-$/.test(out) && /^[A-Za-z0-9]/.test(part))
    ) {
      out += part;
    } else {
      out += ` ${part}`;
    }
  }
  return out;
}

const REQ_PERM_RE = /(?:^|\s)Requesting permission for:\s*/i;
const REASON_PREFIX_RE = /^Reason:\s*/i;
const CMD_LINE_RE = /(?:^|\n)\s*(?:Command:\s*|\$\s+)/i;

/**
 * Split an Antigravity permission prompt body into its structured `command` and
 * `reason` when asking to run a command (e.g. `Reason: … Requesting permission
 * for: <cmd>`), so the chat card can show the command in a dedicated monospace
 * block separate from the explanation.
 */
export function parseAgyPermissionBody(title: string, body: string): AgyPermissionDetail {
  const trimmed = body.trim();
  if (!trimmed) return { command: null, reason: null, body: "" };

  const req = REQ_PERM_RE.exec(trimmed);
  if (req) {
    const before = trimmed.slice(0, req.index).trim();
    const after = trimmed.slice(req.index + req[0].length).trim();
    if (after) {
      const reason = before ? unwrapProse(before.replace(REASON_PREFIX_RE, "")) || null : null;
      return { command: unwrapCommand(after), reason, body: trimmed };
    }
  }

  if (/\bcommand\b/i.test(title) && !/^\s*[+-]\s/m.test(trimmed)) {
    if (REASON_PREFIX_RE.test(trimmed)) {
      const cmdMatch = CMD_LINE_RE.exec(trimmed);
      if (cmdMatch && cmdMatch.index > 0) {
        const reason = unwrapProse(trimmed.slice(0, cmdMatch.index).replace(REASON_PREFIX_RE, "")) || null;
        const cmd = unwrapCommand(trimmed.slice(cmdMatch.index + cmdMatch[0].length));
        if (cmd) return { command: cmd, reason, body: trimmed };
      }
      const paras = trimmed.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
      if (paras.length >= 2) {
        const reason = unwrapProse(paras.slice(0, -1).join("\n\n").replace(REASON_PREFIX_RE, "")) || null;
        const cmd = unwrapCommand(paras.at(-1)!.replace(/^(?:Command:\s*|\$\s+)/i, ""));
        if (cmd) return { command: cmd, reason, body: trimmed };
      }
    } else {
      const cmd = unwrapCommand(trimmed.replace(/^(?:Command:\s*|\$\s+)/i, ""));
      if (cmd) return { command: cmd, reason: null, body: trimmed };
    }
  }

  return { command: null, reason: null, body: trimmed };
}

/** ↑/↓ arrow key presses from the currently selected row to `to`. */
export function agyMovesTo(p: AgyPrompt, to: AgyRow): string[] {
  const at = p.stops.find((r) => r.selected)?.stop ?? 0;
  const n = to.stop - at;
  return Array.from({ length: Math.abs(n) }, () => (n > 0 ? "down" : "up"));
}

/**
 * Whether `agy` is at its main prompt with no overlay/picker/dialog open over it.
 * In `agy`, the composer sits between two `────` rules right above the single
 * bottom status line; when an overlay (/model, /effort, /config, /permissions,
 * /resume…) is open, the overlay's rows and `Keyboard: … esc Go Back` appear
 * BELOW the bottom rule.
 */
export function agyAtPrompt(screen: string): boolean {
  const plain = String(screen ?? "").replace(ANSI_ESCAPE_RE, "");
  if (readAgyPrompt(plain)) return false;
  const lines = screenLines(plain);
  if (lines.length < 3) return false;
  const comp = findAgyComposer(lines, { maxBelow: 1, maxScanTail: 12 });
  if (!comp) return false;
  return comp.box.some((l) => COMPOSER_RE.test(l));
}

/**
 * Whether Antigravity's main composer is idle at the `>` prompt (`? for shortcuts`
 * on the status bar, no active spinner, no `esc to cancel`, no blocking dialog, survey,
 * or slash overlay). Used to detect when OSC 7501 stays `working` only because a
 * background subagent or background task is still running.
 */
export function agyAtIdlePrompt(screen: string): boolean {
  const plain = String(screen ?? "").replace(ANSI_ESCAPE_RE, "");
  if (readAgyPrompt(plain)) return false;
  if (readAgyFeedbackSurvey(plain)) return false;
  if (readAgyWorkingStatus(plain) !== null) return false;
  const lines = screenLines(plain);
  if (lines.length < 3) return false;
  const tail = lines.slice(-3);
  if (tail.some((l) => /\besc to cancel\b/i.test(l))) return false;
  if (!tail.some((l) => IDLE_STATUS_RE.test(l))) return false;
  const comp = findAgyComposer(lines, { maxBelow: 2, maxScanTail: 12 });
  if (!comp) return false;
  return comp.box.some((l) => COMPOSER_RE.test(l));
}

/**
 * Reads the running subagent count from Antigravity's bottom status line
 * (e.g. `1 subagent · /agents` or `2 subagent(s)`), or null when absent or not on main screen.
 */
export function readAgySubagentCount(screen: string): number | null {
  const plain = String(screen ?? "").replace(ANSI_ESCAPE_RE, "");
  if (readAgyPrompt(plain)) return null;
  const lines = screenLines(plain);
  if (lines.length < 3) return null;
  const comp = findAgyComposer(lines, { maxBelow: 2, maxScanTail: 12 });
  if (!comp || !comp.box.some((l) => COMPOSER_RE.test(l) || /^!(?:\s|$)/.test(l))) return null;
  for (const l of comp.below) {
    const m = STATUS_SUBAGENT_COUNT_RE.exec(l);
    if (m?.[1]) {
      const n = Number.parseInt(m[1], 10);
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}

/** Whether an interactive slash-command menu/overlay (`/config`, `/permissions`, `/diff`, `/resume`, `/help`…) is open. */
export function agyHasOverlay(screen: string): boolean {
  const plain = String(screen ?? "").replace(ANSI_ESCAPE_RE, "");
  if (readAgyPrompt(plain) || agyAtPrompt(plain)) return false;
  const lines = screenLines(plain);
  if (!lines.length) return false;
  return lines.slice(-4).some((l) => OVERLAY_HINT_RE.test(l));
}

/**
 * What Antigravity's composer holds: its lines between the rules (`>` taken off the first), "" when it's empty
 * or shows its placeholder, null when it isn't shown (a dialog, a menu, the /rewind list).
 */
export function agyComposerDraft(screen: string): string | null {
  const plain = String(screen ?? "").replace(ANSI_ESCAPE_RE, "");
  if (readAgyPrompt(plain)) return null;
  const lines = screenLines(plain);
  if (lines.length < 3) return null;
  const comp = findAgyComposer(lines, { maxBelow: 2, maxScanTail: 12 });
  if (!comp || comp.topRule < 0) return null;
  const box = comp.box.filter((l) => !blank(l));
  if (!box.length) return "";
  if (!/^\s*>/.test(box[0]!)) return null;
  const first = box[0]!.replace(/^\s*>\s?/, "").trim();
  if (box.length === 1 && COMPOSER_PLACEHOLDER_RE.test(first)) return "";
  return [first, ...box.slice(1).map((l) => l.trim())].join("\n").trim();
}

/**
 * Antigravity's /rewind list (CLI 1.5.27), from its title to its key hint: the person's messages, oldest first,
 * each on one line (cut at the width with "..."), its age under it, then "(current)"; `>` marks the cursor.
 * The row under the cursor, its line in the list, and the list's lines; null when it isn't shown.
 */
export function readAgyRewindList(screen: string): { selected: string; at: number; drawn: string } | null {
  const lines = screenLines(String(screen ?? "").replace(ANSI_ESCAPE_RE, ""));
  let title = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^\s*Rewind Conversation\s*$/i.test(lines[i]!)) {
      title = i;
      break;
    }
  }
  if (title < 0) return null;
  const hint = lines.findIndex((l, i) => i > title && /Keyboard:.*\benter\s+Select\b.*\besc\s+Cancel\b/i.test(l));
  if (hint < 0) return null;
  const block = lines.slice(title + 1, hint);
  const at = block.findIndex((l) => /^\s*>\s+\S/.test(l));
  if (at < 0) return null;
  return { selected: block[at]!.replace(/^\s*>\s+/, "").trim(), at, drawn: block.join("\n") };
}

/**
 * Whether Antigravity's idle `> ...` composer box currently holds unsubmitted draft text
 * (optionally matching the prefix of `snippet`), rather than an empty prompt or placeholder.
 */
export function agyComposerHasDraft(screen: string, snippet?: string): boolean {
  const plain = String(screen ?? "").replace(ANSI_ESCAPE_RE, "");
  if (readAgyPrompt(plain)) return false;
  const lines = screenLines(plain);
  if (lines.length < 3) return false;
  const comp = findAgyComposer(lines, { maxBelow: 2, maxScanTail: 12 });
  if (!comp || comp.topRule < 0) return false;
  if (comp.below.some((l) => /^esc to cancel\b/i.test(l.trim()))) return false;
  const boxLines = comp.box.filter((l) => !blank(l));
  if (!boxLines.length) return false;
  const first = boxLines[0]!.trim();
  if (!first.startsWith(">")) return false;
  const firstRest = first.replace(/^>\s*/, "").trim();
  if (boxLines.length === 1 && COMPOSER_PLACEHOLDER_RE.test(firstRest)) return false;
  const draftText = [firstRest, ...boxLines.slice(1).map((l) => l.trim())].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
  if (!draftText) return false;
  if (snippet !== undefined) {
    const firstLine = snippet.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";
    const probe = firstLine.replace(/\s+/g, " ").trim().slice(0, 28);
    if (probe.length >= 3) return draftText.startsWith(probe) || draftText.includes(probe);
  }
  return true;
}

/**
 * Whether `agy` is currently in `!` bash/shell mode: its composer chevron switched
 * from `>` to `!` between the horizontal rules and/or the status line below the
 * composer shows `activated bash mode`.
 */
export function agyInShellMode(screen: string): boolean {
  if (readAgyPrompt(screen)) return false;
  const lines = screenLines(screen);
  if (lines.length < 3) return false;
  const comp = findAgyComposer(lines, { maxBelow: 2, maxScanTail: 12 });
  if (!comp) return false;
  const first = comp.box.find((l) => !blank(l));
  if (first && /^!(?:\s|$)/.test(first)) return true;
  if (first && /^>/.test(first)) return false;
  return comp.below.some((l) => /\bactivated\s+bash\s+mode\b/i.test(l));
}

const QUOTA_SIGNAL_RE = /\b(?:individual\s+quota|quota\s+(?:reached|exceeded|exhausted|limit)|out\s+of\s+(?:quota|credits)|insufficient\s+(?:quota|credits)|credits?\s+(?:exhausted|depleted|reached)|usage\s+limit(?:\s+(?:reached|exceeded))?|hit\s+your\s+(?:limit|quota|usage\s+limit)|reached\s+(?:your|the)\s+(?:daily|weekly|hourly|monthly|plan|usage|rate|message|request)?\s*(?:quota|limit)|rate\s+limit(?:\s+(?:reached|exceeded))?|too\s+many\s+requests|upgrade\s+your\s+(?:subscription|plan)\s+to\s+increase\s+your\s+limits?)\b/i;
const QUOTA_EXCLUDE_RE = /\b(?:context\s+(?:window|length)\s+(?:limit|reached|exceeded)|token\s+limit\s+(?:reached|exceeded)|max(?:imum)?\s+(?:output\s+)?tokens?\s+(?:limit|reached|exceeded)|rate[- ]limit\s+retry|retrying\s+in)\b/i;
const QUOTA_TITLE_RE = /\b(?:rate\s+limit|too\s+many\s+requests)\b/i;
const FATAL_ERROR_SIGNAL_RE = /\b(?:verification\s+required|verify\s+your\s+account|authentication\s+(?:required|failed|error)|unauthenticated|sign[- ]?in\s+required|permission[_\s]denied)\b/i;
const ERROR_ID_RE = /^Error\s+ID:\s*(\S*)\s*$/i;
const ERROR_ID_CONT_RE = /^[A-Za-z0-9._:-]+$/;
const NEWER_TURN_RE = /^(?:[>›❯]\s+\S|[●•✦◆]\s+\S)/;
const FEEDBACK_QUESTION_RE = /^\s*How(?:['’]s|\s+is)\s+the\s+CLI\s+experience\s+so\s+far\?/i;
const FEEDBACK_HELP_CONTINUATION_RE = /^\s*Help\s+us\s+improve:\s*$/i;
const FEEDBACK_CHOICES_RE = /^\s*\[1\]\s*Good\b.*\[0\]\s*Skip\s*$/i;
const FEEDBACK_START_CHOICE_RE = /^\s*\[1\]\s*Good\b/i;
const FEEDBACK_SKIP_CHOICE_RE = /^(?:\s*\[\d\]\s*(?:Good|Fine|Bad)\b\s*)*\s*\[0\]\s*Skip\s*$/i;

function findFeedbackSurveyRange(lines: string[], maxScanTail = 10): { start: number; end: number; question: string } | null {
  const minIdx = Math.max(0, lines.length - maxScanTail);
  for (let i = lines.length - 1; i >= minIdx; i--) {
    let choiceStart = -1;
    if (FEEDBACK_CHOICES_RE.test(lines[i]!)) {
      choiceStart = i;
    } else if (FEEDBACK_SKIP_CHOICE_RE.test(lines[i]!)) {
      for (let k = i - 1; k >= Math.max(0, i - 2); k--) {
        if (blank(lines[k]!)) continue;
        if (FEEDBACK_START_CHOICE_RE.test(lines[k]!)) {
          choiceStart = k;
        }
        break;
      }
    }
    if (choiceStart < 0) continue;
    let start = choiceStart;
    for (let j = choiceStart - 1; j >= Math.max(0, choiceStart - 4); j--) {
      if (blank(lines[j]!)) continue;
      if (FEEDBACK_HELP_CONTINUATION_RE.test(lines[j]!)) continue;
      if (FEEDBACK_QUESTION_RE.test(lines[j]!)) {
        start = j;
        break;
      }
      break;
    }
    const question = FEEDBACK_QUESTION_RE.test(lines[start]!)
      ? lines[start]!.trim()
      : "How's the CLI experience so far?";
    return { start, end: i, question };
  }
  return null;
}

/**
 * Detect Antigravity CLI's inline feedback survey bar (`How's the CLI experience so far? Help us improve:` /
 * `[1] Good  [2] Fine  [3] Bad  [0] Skip`), which temporarily replaces the `──── / > / ────` composer box.
 */
export function readAgyFeedbackSurvey(screen: string): AgyFeedbackSurvey | null {
  const plain = String(screen ?? "").replace(ANSI_ESCAPE_RE, "");
  if (readAgyPrompt(plain)) return null;
  const lines = screenLines(plain);
  if (lines.length < 2) return null;
  const tail = lines.slice(-3);
  if (tail.some((l) => /^esc to cancel\b/i.test(l.trim()) || OVERLAY_HINT_RE.test(l))) return null;
  const hit = findFeedbackSurveyRange(lines, 8);
  if (!hit) return null;
  return { question: hit.question, skipKey: "0" };
}

/**
 * Return the last transcript content line index above Antigravity's idle bottom chrome:
 * either the `──── / > ... / ────` composer box or the inline CLI feedback survey bar.
 */
function findIdleContentEnd(lines: string[]): number {
  const comp = findAgyComposer(lines, { maxBelow: 2, maxScanTail: 5 });
  if (comp && comp.topRule >= 1 && comp.below.length > 0) {
    if (comp.below.some((l) => /^esc to cancel\b/i.test(l.trim()))) return -1;
    if (!comp.below.some((l) => STATUS_LEFT_RE.test(l.trim()) || Boolean(readAgyStatusBar(l)))) return -1;
    if (!comp.box.some((l) => COMPOSER_RE.test(l))) return -1;
    const surveyAbove = findFeedbackSurveyRange(lines.slice(0, comp.topRule), 6);
    return surveyAbove ? surveyAbove.start - 1 : comp.topRule - 1;
  }

  // Fallback when Antigravity's inline CLI feedback survey replaces the composer box above the status bar.
  const survey = findFeedbackSurveyRange(lines, 8);
  if (!survey) return -1;
  const below = lines.slice(survey.end + 1).filter((l) => !blank(l));
  if (below.length > 2) return -1;
  if (below.some((l) => /^esc to cancel\b/i.test(l.trim()) || OVERLAY_HINT_RE.test(l))) return -1;
  if (below.length > 0 && !below.some((l) => STATUS_LEFT_RE.test(l.trim()) || Boolean(readAgyStatusBar(l)))) return -1;
  return survey.start - 1;
}

function stableId(key: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0xcbf29ce4;
  for (let i = 0; i < key.length; i++) {
    const c = key.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x01000193) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

function joinWrapped(lines: string[]): string {
  let out = "";
  for (const raw of lines) {
    const part = raw.trim();
    if (!part) continue;
    if (!out) out = part;
    else if (out.endsWith("-") && /^[A-Za-z0-9]/.test(part)) out += part;
    else out += ` ${part}`;
  }
  return out;
}

/**
 * Reads an active quota/usage-limit or fatal CLI error warning printed directly above Antigravity's
 * idle composer or inline feedback survey bar (e.g. `⚠ Individual quota reached...` or
 * `⚠ Verification Required` followed by `Error ID: …`). Antigravity prints these on the terminal
 * screen without writing an error step to `transcript.jsonl`.
 */
export function readAgyQuotaWarning(screen: string): AgyQuotaWarning | null {
  const plain = String(screen ?? "").replace(ANSI_ESCAPE_RE, "");
  if (readAgyPrompt(plain)) return null;
  const lines = screenLines(plain);
  if (lines.length < 3) return null;

  let end = findIdleContentEnd(lines);
  while (end >= 0 && blank(lines[end]!)) end--;
  if (end < 0) return null;

  let start = -1;
  const minLine = Math.max(0, end - 16);
  for (let i = end; i >= minLine; i--) {
    const raw = lines[i]!;
    if (SOLID_RE.test(raw)) break;
    if (/^⚠\ufe0f?\s+\S/u.test(raw)) {
      start = i;
      break;
    }
    if (NEWER_TURN_RE.test(raw)) return null;
  }
  if (start < 0) return null;

  // Guard against matching a `⚠` line embedded directly inside normal assistant prose.
  if (start > 0) {
    const above = lines[start - 1]!.trim();
    if (above !== "" && !SOLID_RE.test(above) && !/^[>›❯●○•✦◆▸▾▶▼…│┃└╰├⎿]/.test(above)) return null;
  }

  const block = lines.slice(start, end + 1);
  let errorId: string | null = null;
  const bodyLines: string[] = [];
  for (let i = 0; i < block.length; i++) {
    const raw = block[i]!;
    const trimmed = raw.trim();
    if (!trimmed) {
      if (errorId !== null) break;
      continue;
    }
    const errMatch = ERROR_ID_RE.exec(trimmed);
    if (errMatch) {
      let idVal = errMatch[1] ?? "";
      while (i + 1 < block.length) {
        const cont = block[i + 1]!.trim();
        if (!cont || !ERROR_ID_CONT_RE.test(cont) || /^Error$/i.test(cont)) break;
        idVal += cont;
        i++;
      }
      errorId = idVal.trim() || null;
      continue;
    }
    if (errorId !== null) return null; // newer output below Error ID -> warning is stale
    bodyLines.push(i === 0 ? trimmed.replace(/^⚠\ufe0f?\s+/u, "") : trimmed);
  }

  const rawMessage = joinWrapped(bodyLines);
  if (!rawMessage || QUOTA_EXCLUDE_RE.test(rawMessage)) return null;
  const isQuota = QUOTA_SIGNAL_RE.test(rawMessage);
  const isFatalError = errorId !== null || FATAL_ERROR_SIGNAL_RE.test(rawMessage);
  if (!isQuota && !isFatalError) return null;

  let title: string;
  let message = rawMessage;
  if (isQuota) {
    title = QUOTA_TITLE_RE.test(rawMessage) && !/\bquota\b/i.test(rawMessage) ? "Usage limit reached" : "Quota reached";
  } else if (/^Verification\s+Required$/i.test(rawMessage)) {
    title = "Verification Required";
    message = "Verify your account in Antigravity's terminal or browser to continue.";
  } else if (rawMessage.length <= 52 && !/[.!?].+\S/.test(rawMessage)) {
    title = rawMessage;
  } else if (/\bverify\s+your\s+account|verification\s+required\b/i.test(rawMessage)) {
    title = "Verification Required";
  } else if (/\bauthentication|unauthenticated|sign[- ]?in\b/i.test(rawMessage)) {
    title = "Authentication required";
  } else if (/\bpermission[_\s]denied\b/i.test(rawMessage)) {
    title = "Permission denied";
  } else {
    title = "Antigravity error";
  }
  const key = errorId ? `agy:err:${errorId}` : `agy:msg:${rawMessage.toLowerCase().replace(/\s+/g, " ")}`;
  return { id: `agy-quota-${stableId(key)}`, title, message, errorId };
}

export const readAgyScreenWarning = readAgyQuotaWarning;

const SPINNER_LINE_RE = /^\s{0,2}[\u2801-\u28FF]{1,2}\s+(\S.*)$/u;
const IDLE_STATUS_RE = /^\s*\?\s+for shortcuts\b/i;
const TIP_START_RE = /^\s*(?:[│┃└╰├⎿]\s*)?Tip:\s/i;
const CALLOUT_LINE_RE = /^\s*(?:[│┃└╰├⎿](?:\s|$)|esc to dismiss\s*$)/i;
const WORK_BLOCK_START_RE = /^\s*(?:[●•✦◆▸▾▶▼⚠✓✗✕?]|>\s|[›❯]\s)/;
const INTERRUPT_START_RE = /^\s{0,4}(?:[⎿└╰■▪⚠✗✕]\ufe0f?\s+)?(Interrupted(?:\s*[·•—:-]\s*.*)?)$/i;
const INTERRUPT_VALID_RE = /^Interrupted(?:\s*[·•—:-]\s*(?:What should\b|Esc\b|by user\b)|(?:\s+by user)?\s*$)/i;
const INTERRUPT_ABOVE_OK_RE = /^(?:[●○•✦◆▸▾▶▼…│┃└╰├⎿─━═]|$)/;

/**
 * Reads an active interruption line printed directly above Antigravity's idle composer
 * (e.g. `Interrupted · What should Antigravity CLI do instead?`), which Antigravity writes
 * to the terminal screen without writing a record to `transcript.jsonl`.
 * Returns null while working, in a blocking dialog or overlay, or when the text appears
 * inside a user prompt (`> ...`) or normal assistant prose.
 */
export function readAgyInterrupted(screen: string): string | null {
  const plain = String(screen ?? "").replace(ANSI_ESCAPE_RE, "");
  if (readAgyPrompt(plain)) return null;
  const lines = screenLines(plain);
  if (lines.length < 3) return null;

  let end = findIdleContentEnd(lines);
  while (end >= 0) {
    const raw = lines[end]!;
    if (blank(raw) || TIP_START_RE.test(raw) || /^esc to dismiss\s*$/i.test(raw.trim())) {
      end--;
      continue;
    }
    if (/^\s*[│┃]\s*$/.test(raw)) {
      end--;
      continue;
    }
    break;
  }
  if (end < 0) return null;

  // Walk upward at most 6 lines across a possibly-wrapped interruption banner.
  let start = -1;
  const minLine = Math.max(0, end - 6);
  for (let i = end; i >= minLine; i--) {
    const raw = lines[i]!;
    if (SOLID_RE.test(raw) || SPINNER_LINE_RE.test(raw)) return null;
    if (/^\s*[>›❯]\s/.test(raw)) return null;
    if (INTERRUPT_START_RE.test(raw)) {
      start = i;
      break;
    }
    if (blank(raw) || NEWER_TURN_RE.test(raw)) return null;
  }
  if (start < 0) return null;

  // Guard against matching a line embedded inside normal user/assistant prose.
  if (start > 0) {
    const above = lines[start - 1]!.trim();
    if (!INTERRUPT_ABOVE_OK_RE.test(above)) return null;
  }

  const first = INTERRUPT_START_RE.exec(lines[start]!)![1]!;
  const message = joinWrapped([first, ...lines.slice(start + 1, end + 1)]).replace(/\s+/g, " ").trim();
  if (!message || !INTERRUPT_VALID_RE.test(message)) return null;
  return message;
}

/** Internal scan of the active braille spinner block and optional trailing `update_steps` tree. */
function scanAgyWorkingBlock(screen: string): { status: string; steps: AgyScreenStep[] } | null {
  if (readAgyPrompt(screen)) return null;
  const lines = screenLines(screen);
  if (!lines.length) return null;
  if (lines.slice(-6).some((l) => OVERLAY_HINT_RE.test(l))) return null;
  if (lines.slice(-3).some((l) => IDLE_STATUS_RE.test(l))) return null;

  // Locate the bottom of the live transcript area (above the composer box if drawn, else above the status bar).
  let scanEnd = lines.length - 1;
  const comp = findAgyComposer(lines, { maxBelow: 2, maxScanTail: 6 });
  if (comp) {
    if (comp.below.some((l) => IDLE_STATUS_RE.test(l))) return null;
    const isComposerFooter = !comp.below.some((l) => SPINNER_LINE_RE.test(l))
      && (comp.below.length === 0 || comp.below.some((l) => STATUS_LEFT_RE.test(l.trim()) || Boolean(readAgyStatusBar(l))));
    if (isComposerFooter && comp.topRule >= 0 && !comp.box.some((l) => SPINNER_LINE_RE.test(l))) {
      scanEnd = comp.topRule - 1;
    }
  }
  if (scanEnd === lines.length - 1) {
    while (scanEnd >= 0) {
      const raw = lines[scanEnd]!;
      const trimmed = raw.trim();
      if (blank(raw) || STATUS_LEFT_RE.test(trimmed) || Boolean(readAgyStatusBar(raw))) {
        scanEnd--;
        continue;
      }
      break;
    }
  }

  // Skip trailing blank lines, callout/tip lines (`│ Tip: …`, `┃ …`), wrapped `Tip:` blocks,
  // and any indented `update_steps` checklist tree right above the composer.
  let steps: AgyScreenStep[] = [];
  while (scanEnd >= 0) {
    const raw = lines[scanEnd]!;
    if (blank(raw) || TIP_START_RE.test(raw) || (!STEP_TREE_FIRST_RE.test(raw) && CALLOUT_LINE_RE.test(raw))) {
      scanEnd--;
      continue;
    }
    let tipAt = -1;
    for (let j = scanEnd - 1; j >= Math.max(0, scanEnd - 4); j--) {
      const prev = lines[j]!;
      if (TIP_START_RE.test(prev)) {
        tipAt = j;
        break;
      }
      if (blank(prev) || SOLID_RE.test(prev) || SPINNER_LINE_RE.test(prev) || WORK_BLOCK_START_RE.test(prev)) break;
    }
    if (tipAt >= 0) {
      scanEnd = tipAt - 1;
      continue;
    }
    const tree = findStepsTreeRange(lines, scanEnd);
    if (tree) {
      steps = parseStepsTree(lines, tree);
      scanEnd = tree.start - 1;
      continue;
    }
    break;
  }
  if (scanEnd < 0) return null;

  // The bottommost active block must start with a braille spinner line (possibly wrapped across a few lines).
  let start = -1;
  for (let i = scanEnd; i >= Math.max(0, scanEnd - 6); i--) {
    const raw = lines[i]!;
    if (SPINNER_LINE_RE.test(raw)) {
      start = i;
      break;
    }
    if (blank(raw) || SOLID_RE.test(raw) || CALLOUT_LINE_RE.test(raw) || TIP_START_RE.test(raw) || WORK_BLOCK_START_RE.test(raw)) {
      return null;
    }
  }
  if (start < 0) return null;

  const first = SPINNER_LINE_RE.exec(lines[start]!)![1]!;
  const status = joinWrapped([first, ...lines.slice(start + 1, scanEnd + 1)]).replace(/\s+/g, " ").trim();
  return status ? { status, steps } : null;
}

/**
 * Reads Antigravity CLI's live updating working/thinking status line (prefixed by
 * a braille spinner, e.g. `⣿ 3/5 steps · The \`usage.test.ts\` file seems crucial… 13s`
 * or `⠋ Thinking…`) sitting directly above the optional steps checklist, `│ Tip:` line,
 * and composer. Returns null when idle, blocked on a dialog, in a slash overlay, or when
 * no active spinner sits at the bottom of the transcript area.
 */
export function readAgyWorkingStatus(screen: string): string | null {
  return scanAgyWorkingBlock(screen)?.status ?? null;
}

/**
 * Reads Antigravity CLI's live `update_steps` checklist tree rendered under the active
 * spinner (`  ⎿  ✓ ... / ● ... / ○ ...`), or null when none is shown on screen.
 */
export function readAgyScreenSteps(screen: string): AgyScreenStep[] | null {
  const block = scanAgyWorkingBlock(screen);
  return block && block.steps.length ? block.steps : null;
}

/** Extract balanced `Prefix(<inside>) <rest>` from a footer row such as `● Swarm(...) ...` or `● Agent(...) ...`. */
function extractFooterCall(line: string, kind: "Swarm" | "Agent"): { inside: string; rest: string } | null {
  const m = new RegExp(`^\\s{1,6}[●○◐◓◑◒✓✔✗✕✖⊘]\\s+${kind}\\(`).exec(line);
  if (!m) return null;
  let depth = 1;
  let i = m[0].length;
  for (; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) break;
    }
  }
  if (depth !== 0) return null;
  return {
    inside: line.slice(m[0].length, i).trim(),
    rest: line.slice(i + 1).trim(),
  };
}

const SWARM_HINT_SUFFIX_RE = /(?:\s*[·•]\s*(?:alt\+s(?:\s+board)?|alt\+x(?:\s+dismiss)?|ctrl\+\S+[^\n·•]*))+\s*$/i;
const SWARM_POSTS_SUFFIX_RE = /(?:^|\s*[·•]\s*)(\d+)\s+posts?\s*$/i;
const AGENT_ELAPSED_SUFFIX_RE = /(?:\s*[·•]\s*)((?:\d+h\s*)?(?:\d+m\s*)?\d+(?:\.\d+)?s)\s*$/i;
const SWARM_WORKER_LABEL_RE = /Swarm Worker\s*\(([^()]+)\)/i;

function parseSwarmFooterLines(swarmBox: string[]): AgyScreenSwarm | null {
  const grouped: string[] = [];
  for (const raw of swarmBox) {
    if (blank(raw)) continue;
    if (SWARM_FOOTER_RE.test(raw) || AGENT_FOOTER_RE.test(raw) || BG_TASK_LOOSE_RE.test(raw)) {
      grouped.push(raw);
    } else if (grouped.length > 0) {
      grouped[grouped.length - 1] = `${grouped[grouped.length - 1]} ${raw.trim()}`;
    }
  }

  let title: string | null = null;
  let done = false;
  let summary: string | null = null;
  let posts: number | null = null;
  let sawSwarm = false;
  const agents: AgyScreenSwarmAgent[] = [];

  for (const row of grouped) {
    if (BG_TASK_LOOSE_RE.test(row)) continue;
    const sw = extractFooterCall(row, "Swarm");
    if (sw) {
      sawSwarm = true;
      title = sw.inside || null;
      let rest = sw.rest.replace(SWARM_HINT_SUFFIX_RE, "").trim();
      const postsMatch = SWARM_POSTS_SUFFIX_RE.exec(rest);
      if (postsMatch?.[1]) {
        const n = Number.parseInt(postsMatch[1], 10);
        if (Number.isFinite(n)) posts = n;
        rest = rest.slice(0, postsMatch.index).trim();
      }
      if (/^Done$/i.test(rest)) {
        done = true;
        summary = null;
      } else {
        done = false;
        summary = rest || null;
      }
      continue;
    }

    const ag = extractFooterCall(row, "Agent");
    if (ag) {
      const label = ag.inside;
      const wm = SWARM_WORKER_LABEL_RE.exec(label);
      const swarmWorker = Boolean(wm?.[1]);
      const name = swarmWorker ? wm![1]!.trim().toLowerCase() : label;
      let rest = ag.rest;
      let elapsed: string | null = null;
      const elMatch = AGENT_ELAPSED_SUFFIX_RE.exec(rest);
      if (elMatch?.[1]) {
        elapsed = elMatch[1].replace(/\s+/g, "").trim();
        rest = rest.slice(0, elMatch.index).trim();
      }
      const activity = rest.replace(/\s+/g, " ").trim();
      const status: AgyScreenSwarmAgent["status"] = /^Blocked(?:\s*[·•:]|$)/i.test(activity)
        ? "blocked"
        : /^Waiting\b/i.test(activity)
          ? "waiting"
          : "working";
      agents.push({ name, swarmWorker, label, status, activity, elapsed });
    }
  }

  if (!sawSwarm && agents.length === 0) return null;
  return { title, done, summary, posts, agents };
}

/**
 * Reads Antigravity CLI's live `/swarm` and subagent footer rows drawn beneath the composer
 * (`● Swarm(<title>) ... · N posts` and `● Agent(worker: Swarm Worker (<name>)) <live thinking/status> · 43m49s`).
 * Works on both active (`esc to cancel`) and idle (`? for shortcuts`) screens, including while a
 * worker approval callout (`┃ worker needs approval ...`) sits above the composer.
 */
export function readAgyScreenSwarm(screen: string): AgyScreenSwarm | null {
  const plain = String(screen ?? "").replace(ANSI_ESCAPE_RE, "");
  const lines = screenLines(plain);
  if (lines.length < 3) return null;
  if (lines.slice(-6).some((l) => OVERLAY_HINT_RE.test(l))) return null;
  const comp = findAgyComposer(lines, { maxBelow: 2, maxScanTail: 8 });
  if (!comp || comp.swarmBox.length === 0) return null;
  if (!comp.box.some((l) => COMPOSER_RE.test(l) || /^!(?:\s|$)/.test(l))) return null;
  return parseSwarmFooterLines(comp.swarmBox);
}

/**
 * Reads Antigravity CLI's background tasks box drawn beneath the composer
 * (`  ● [07:52:01] <cmd> running`) and any `N task(s) · /tasks` suffix on the status bar.
 */
export function readAgyBackgroundTasks(screen: string): AgyScreenBackground {
  if (readAgyPrompt(screen)) return { atMainScreen: false, statusTaskCount: null, tasks: [] };
  const lines = screenLines(screen);
  if (lines.length < 3) return { atMainScreen: false, statusTaskCount: null, tasks: [] };
  const comp = findAgyComposer(lines, { maxBelow: 2, maxScanTail: 6 });
  if (!comp || !comp.box.some((l) => COMPOSER_RE.test(l) || /^!(?:\s|$)/.test(l))) {
    return { atMainScreen: false, statusTaskCount: null, tasks: [] };
  }
  let statusTaskCount: number | null = null;
  for (const l of comp.below) {
    const m = STATUS_TASK_COUNT_RE.exec(l);
    if (m?.[1]) {
      const n = Number.parseInt(m[1], 10);
      if (Number.isFinite(n)) statusTaskCount = n;
    }
  }
  const tasks: AgyScreenTask[] = [];
  const grouped: string[] = [];
  for (const raw of comp.taskBox) {
    if (blank(raw)) continue;
    if (BG_TASK_LOOSE_RE.test(raw)) grouped.push(raw);
    else if (SWARM_FOOTER_RE.test(raw) || AGENT_FOOTER_RE.test(raw)) continue;
    else if (grouped.length > 0) grouped[grouped.length - 1] = `${grouped[grouped.length - 1]} ${raw.trim()}`;
  }
  for (const row of grouped) {
    const m = BG_TASK_LINE_RE.exec(row);
    if (!m) continue;
    const rawState = m[4]!.toLowerCase();
    const state: AgyScreenTask["state"] = rawState === "running" ? "running"
      : rawState === "failed" ? "failed"
        : rawState === "canceled" || rawState === "cancelled" || rawState === "stopped" ? "stopped"
          : "done";
    const title = m[3]!.replace(/\s+/g, " ").trim();
    if (!title) continue;
    tasks.push({ clock: m[2]!, title, state });
  }
  return { atMainScreen: true, statusTaskCount, tasks };
}

const RUNNING_CMD_HEADER_RE = /^\s*[○●◐◓◑◒⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s+(?:Running\s+\((.+)\)|Running\s+command:\s*(.+)|\$\s+(.+))$/i;
const RUNNING_CMD_LINE_RE = /^\s*(?:[│┃⎿└]\s*)?\$\s+(\S.*)$/;

/**
 * Fallback when `transcript.jsonl` hasn't flushed a `run_command` tool call yet
 * (or during `!cmd` shell execution): inspects the lines immediately above the
 * active `Running command...` spinner for an in-progress command header.
 */
export function readAgyRunningCommand(screen: string): string | null {
  const lines = screenLines(screen);
  if (!lines.length) return null;
  let spinnerIdx = -1;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 36); i--) {
    const m = SPINNER_LINE_RE.exec(lines[i]!);
    if (m && /^Running command\b/i.test(m[1]!.trim().replace(STEP_PREFIX_RE, ""))) {
      spinnerIdx = i;
      break;
    }
  }
  if (spinnerIdx <= 0) return null;
  for (let i = spinnerIdx - 1; i >= Math.max(0, spinnerIdx - 6); i--) {
    const raw = lines[i]!;
    if (blank(raw) || SOLID_RE.test(raw)) break;
    // Completed previous tool lines (`● Ran (...)`) belong to an earlier step, not the active command.
    if (/^\s*●\s+Ran\b/i.test(raw)) break;
    const hdr = RUNNING_CMD_HEADER_RE.exec(raw);
    if (hdr) {
      const cmd = (hdr[1] ?? hdr[2] ?? hdr[3] ?? "").replace(/\s*\(ctrl\+o to expand\)\s*$/i, "").trim();
      if (cmd) return cmd;
    }
    const sh = RUNNING_CMD_LINE_RE.exec(raw);
    if (sh?.[1]) return sh[1].trim();
  }
  return null;
}

const VALID_HC_KEY_RE = /^(?:(?:ctrl|alt|shift)\+)*(?:[a-z0-9]|enter|tab|esc|space|up|down|left|right|f(?:[1-9]|1[0-2]))$/;

/** Normalize a key chord shown on a TUI screen (e.g. `alt+m`, `⌥m`, `Ctrl+M`, `opt+m`) into an `hc keys` name. */
function normalizeHcKey(raw: string): string | null {
  let s = raw.trim().toLowerCase();
  if (!s) return null;
  s = s
    .replace(/⌥\s*/g, "alt+")
    .replace(/⌃\s*/g, "ctrl+")
    .replace(/⇧\s*/g, "shift+")
    .replace(/\b(?:opt|option|meta)\s*\+/g, "alt+")
    .replace(/\bcontrol\s*\+/g, "ctrl+")
    .replace(/\s*\+\s*/g, "+")
    .replace(/(?:^|\+)return$/g, (m) => m.replace("return", "enter"))
    .replace(/↩/g, "enter")
    .replace(/(?:^|\+)escape$/g, (m) => m.replace("escape", "esc"));
  return VALID_HC_KEY_RE.test(s) ? s : null;
}

/**
 * Read Antigravity CLI's queued-message immediate-send key from its screen hint, e.g.:
 *   `(alt+m to send immediately)` or `(ctrl+m to send immediately)` or `(⌥m to send immediately)`.
 * Returns the normalized `hc keys` name (e.g. `"alt+m"`), or null when no hint is shown.
 */
export function readAgySendNowKey(screen: string): string | null {
  const lines = screenLines(screen);
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 20); i--) {
    const m = /\(([^()\n]{1,32}?)\s+to\s+send\s+immediately\)/i.exec(lines[i]!);
    if (!m) continue;
    const key = normalizeHcKey(m[1]!);
    if (key) return key;
  }
  return null;
}

const CHROME_RULE_RE = /^\s*[─━═]{8,}\s*$/;
const CHROME_FOOTER_RE = /^\s*(?:\?\s+for shortcuts\b|esc to cancel\b|ctrl\+c\s+to\s+(?:cancel|interrupt)\b|activated bash mode\b|shift\+tab\b|press up to edit queued messages\b|(?:auto|plan|accept-edits)\s*·|bypass permissions\b|\d+%\s+context\s+left\b|[›❯>!]\s*$)/i;
const SHELL_RUNNING_HINT_RE = /\b(?:esc to cancel|ctrl\+c\s+to\s+(?:cancel|interrupt)|running\s+command)\b/i;
const SHELL_MAX_OUTPUT_CHARS = 32_768;
const SHELL_OUTPUT_HEAD_CHARS = 8_192;
const SHELL_OUTPUT_TAIL_CHARS = SHELL_MAX_OUTPUT_CHARS - SHELL_OUTPUT_HEAD_CHARS;

const normWs = (text: string) => text.replace(/\s+/g, " ").trim();

function capAgyShellOutput(text: string): string {
  if (text.length <= SHELL_MAX_OUTPUT_CHARS) return text;
  return `${text.slice(0, SHELL_OUTPUT_HEAD_CHARS).trimEnd()}\n… trimmed …\n${text.slice(-SHELL_OUTPUT_TAIL_CHARS).trimStart()}`;
}

const ARTIFACT_BANNER_RE = /(?:^|\s)(\d+)\s+artifacts?\s*[·•]\s*\/artifact\s+to\s+review\b/i;
const ARTIFACT_CTRL_R_RE = /\bPress\s+ctrl\+r\s+to\s+review\s+pending\s+artifacts\b/i;
const ARTIFACT_ACTION_LEFT_RE = /\bAction\s+required\s*\((\d+)\s+left\)/i;
const ARTIFACT_ACTION_HDR_RE = /^\s*Action\s+required\b/i;
const ARTIFACT_PANEL_HINTS_RE = /\b(?:Approve\s+all|Reject\s+all|Submit\b.*\bDismiss|Dismiss\b.*\bSubmit)\b/i;
const ARTIFACT_PANEL_ACTIONS_RE = /\bopen\b.*\bapprove\b.*\breject\b/i;
const ARTIFACT_DETAIL_HINTS_RE = /\b(?:send\s*\+\s*close|discard\s*\+\s*close|Open\s+in\s+Editor)\b/i;
const ARTIFACT_FILENAME_RE = /\b([A-Za-z0-9._-]+\.(?:md|markdown|txt))\b/g;

function extractScreenArtifactNames(lines: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const l of lines) {
    for (const m of l.matchAll(ARTIFACT_FILENAME_RE)) {
      const name = m[1]!;
      if (!seen.has(name)) {
        seen.add(name);
        out.push(name);
      }
    }
  }
  return out;
}

/**
 * Detect Antigravity CLI's artifact review states on the live terminal screen:
 * 1. Open `/artifact` review panel (`Action required (N left)` / `open · approve · reject` / `Submit · Dismiss`);
 * 2. Open `ArtifactDetailModel` reader (`send + close` / `discard + close` / `Open in Editor`);
 * 3. Main-screen pending-artifact banner (`N artifact(s) · /artifact to review` / `Press ctrl+r to review pending artifacts.`)
 *    near the bottom chrome so assistant prose mentioning `/artifact` never false-triggers.
 */
export function readAgyArtifactReview(screen: string): AgyArtifactReviewScreen | null {
  const plain = String(screen ?? "").replace(ANSI_ESCAPE_RE, "");
  const lines = screenLines(plain);
  if (!lines.length) return null;

  const head = lines.slice(0, 12);
  const tail = lines.slice(-14);

  // 1. Open `/artifact` panel (`ArtifactViewModel.View`).
  const hasActionLeft = lines.map((l) => ARTIFACT_ACTION_LEFT_RE.exec(l)).find(Boolean) ?? null;
  const hasActionHeader = head.some((l) => ARTIFACT_ACTION_HDR_RE.test(l));
  const hasPanelHints = tail.some((l) => ARTIFACT_PANEL_HINTS_RE.test(l));
  const hasPanelActions = lines.some((l) => ARTIFACT_PANEL_ACTIONS_RE.test(l));
  if (hasActionLeft || (hasActionHeader && (hasPanelHints || hasPanelActions)) || (hasPanelActions && hasPanelHints)) {
    const pendingCount = hasActionLeft ? Number.parseInt(hasActionLeft[1]!, 10) : null;
    return {
      surface: "panel",
      pendingCount: pendingCount !== null && Number.isFinite(pendingCount) ? pendingCount : null,
      names: extractScreenArtifactNames(lines),
    };
  }

  // 2. Open artifact detail reader (`ArtifactDetailModel`).
  if (!agyAtPrompt(plain) && tail.some((l) => ARTIFACT_DETAIL_HINTS_RE.test(l))) {
    return {
      surface: "detail",
      pendingCount: null,
      names: extractScreenArtifactNames(head),
    };
  }

  // 3. Main-screen status line (`1 artifact · /artifact to review`) near the composer.
  // Only scan lines near the bottom chrome (composer + lines right above/below it) so prose in scrollback is ignored.
  const bottom = lines.slice(-14);
  for (let i = bottom.length - 1; i >= 0; i--) {
    const raw = bottom[i]!;
    // Skip lines that look like a user-typed prompt line (`> ...`) or tool output (`│ ...`).
    if (/^\s*[>›❯│]/.test(raw)) continue;
    const m = ARTIFACT_BANNER_RE.exec(raw);
    if (m) {
      const n = Number.parseInt(m[1]!, 10);
      return {
        surface: "banner",
        pendingCount: Number.isFinite(n) && n > 0 ? n : 1,
        names: [],
      };
    }
    if (ARTIFACT_CTRL_R_RE.test(raw)) {
      return { surface: "banner", pendingCount: null, names: [] };
    }
  }
  return null;
}

/**
 * Strip ANSI escape sequences, Antigravity's bottom composer/status bar, and any
 * trailing `Tip:` callout or active spinner line, returning only transcript/output lines.
 */
export function stripAgyTerminalChrome(screen: string): string[] {
  const lines = String(screen ?? "").replace(ANSI_ESCAPE_RE, "").replace(/\r\n?/g, "\n").split("\n").map((l) => l.replace(/\s+$/, ""));
  while (lines.length > 0 && !lines[lines.length - 1]!.trim()) lines.pop();
  if (lines.length === 0) return [];

  const comp = findAgyComposer(lines, { ruleRe: CHROME_RULE_RE, maxBelow: 4, maxScanTail: 18 });
  let cut = lines.length;
  if (comp) {
    const looksLikeFooter = comp.below.length === 0
      || comp.below.every((l) => CHROME_FOOTER_RE.test(l) || Boolean(readAgyStatusBar(l)) || /\s{6,}\S/.test(l) || /\b(?:low|medium|high|xhigh|max)\s*$/i.test(l));
    if (looksLikeFooter) {
      cut = comp.topRule >= 0 ? comp.topRule : comp.bottomRule;
    }
  } else {
    const survey = findFeedbackSurveyRange(lines, 8);
    if (survey) cut = survey.start;
  }

  const body = lines.slice(0, cut);
  while (body.length > 0) {
    const last = body[body.length - 1]!;
    if (!last.trim() || CHROME_FOOTER_RE.test(last) || SPINNER_LINE_RE.test(last) || TIP_START_RE.test(last) || /^esc to dismiss\s*$/i.test(last.trim())) {
      body.pop();
      continue;
    }
    const tree = findStepsTreeRange(body, body.length - 1);
    if (tree && tree.start > 0 && SPINNER_LINE_RE.test(body[tree.start - 1]!)) {
      body.length = tree.start;
      continue;
    }
    // Wrapped continuation of a trailing `Tip:` callout right above the composer.
    let tipAt = -1;
    for (let j = body.length - 2; j >= Math.max(0, body.length - 5); j--) {
      const prev = body[j]!;
      if (TIP_START_RE.test(prev)) {
        tipAt = j;
        break;
      }
      if (!prev.trim() || CHROME_RULE_RE.test(prev) || SPINNER_LINE_RE.test(prev) || WORK_BLOCK_START_RE.test(prev)) break;
    }
    if (tipAt >= 0) {
      body.length = tipAt;
      continue;
    }
    break;
  }
  while (body.length > 0 && !body[0]!.trim()) body.shift();
  return body;
}

/** Whether the live Antigravity terminal screen still shows an active `!` shell execution. */
export function screenShowsAgyShellRunning(screen: string): boolean {
  const plain = String(screen ?? "").replace(ANSI_ESCAPE_RE, "").replace(/\r\n?/g, "\n");
  if (agyInShellMode(plain)) return true;
  if (readAgyWorkingStatus(plain) !== null) return true;
  const tail = plain.split("\n").map((l) => l.trim()).filter(Boolean).slice(-6);
  return tail.some((line) => SHELL_RUNNING_HINT_RE.test(line));
}

/** Extract an explicit exit code printed by a shell runner, or null when none is shown. */
export function parseAgyShellExitCode(output: string): number | null {
  if (!output) return null;
  const tail = output.split("\n").slice(-10).join("\n");
  const match = /^\[exit\s+(\d+)\]/m.exec(tail)
    ?? /\b(?:command\s+exited\s+with\s+code|process\s+exited\s+with\s+code|exited\s+with\s+(?:exit\s+)?(?:code|status)|exit\s+(?:code|status))\s*[:=]?\s*(\d+)\b/i.exec(tail)
    ?? /[✗✖×]\s*[^\n]*?\bexit\s+(?:code\s+)?(\d+)\b/i.exec(tail);
  if (!match) return null;
  const parsed = Number.parseInt(match[1]!, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function stripLeadingCommandEcho(lines: string[], command: string): string[] {
  const out = [...lines];
  while (out.length > 0 && !out[0]!.trim()) out.shift();
  if (out.length === 0) return out;
  const target = normWs(command);
  if (!target) return out;
  const first = out[0]!.trim();
  const promptPrefix = /^(?:[●▸]\s*)?[!$❯›●▸]\s*/;
  if (!promptPrefix.test(first)) return out;
  const firstBody = normWs(
    first
      .replace(promptPrefix, "")
      .replace(/^Ran\s+\((.+)\)(?:\s*\(ctrl\+o to expand\))?$/i, "$1")
      .replace(/^!\s*/, ""),
  );
  if (!firstBody) return out;
  if (firstBody === target) {
    out.shift();
  } else if (target.startsWith(firstBody) && firstBody.length >= Math.min(12, target.length)) {
    let combined = firstBody;
    let consumed = 1;
    while (consumed < out.length && combined.length < target.length) {
      const piece = normWs(out[consumed]!.replace(/^[│┃\s]+/, ""));
      if (!piece) break;
      const joined = normWs(`${combined} ${piece}`);
      const compact = `${combined}${piece}`;
      if (target.startsWith(joined)) {
        combined = joined;
        consumed += 1;
      } else if (target.startsWith(compact)) {
        combined = compact;
        consumed += 1;
      } else {
        break;
      }
    }
    if (combined === target || (combined.length >= 24 && target.startsWith(combined))) out.splice(0, consumed);
  }
  while (out.length > 0 && !out[0]!.trim()) out.shift();
  return out;
}

/**
 * Extract the newly printed CLI output of a `!` bash-mode command by diffing
 * the post-run Antigravity terminal screen against the pre-run baseline (both
 * stripped of TUI chrome), falling back to locating the echoed command when
 * long output scrolls past the baseline.
 */
export function extractAgyShellOutput(
  beforeScreen: string | null,
  afterScreen: string,
  command: string,
): { output: string; exitCode: number | null; running: boolean } {
  const running = screenShowsAgyShellRunning(afterScreen);
  const afterLines = stripAgyTerminalChrome(afterScreen);
  const beforeLines = beforeScreen ? stripAgyTerminalChrome(beforeScreen) : [];
  let delta: string[] | null = null;
  if (beforeLines.length > 0 && afterLines.length > 0) {
    const maxK = Math.min(beforeLines.length, 12);
    for (let k = maxK; k >= 1; k--) {
      if (k === 1 && beforeLines[beforeLines.length - 1]!.trim().length < 6) continue;
      const suffix = beforeLines.slice(beforeLines.length - k);
      let found = -1;
      for (let i = afterLines.length - k; i >= 0; i--) {
        let ok = true;
        for (let j = 0; j < k; j++) {
          if (afterLines[i + j] !== suffix[j]) {
            ok = false;
            break;
          }
        }
        if (ok) {
          found = i;
          break;
        }
      }
      if (found >= 0) {
        delta = afterLines.slice(found + k);
        break;
      }
    }
  }
  if (delta === null && afterLines.length > 0) {
    const target = normWs(command);
    const probe = target.slice(0, Math.min(28, target.length));
    let echoIdx = -1;
    if (probe.length >= 4) {
      for (let i = afterLines.length - 1; i >= 0; i--) {
        const trimmed = afterLines[i]!.trim();
        if (/^(?:[●▸]\s*)?[!$❯›●▸│]\s*/.test(trimmed) && normWs(trimmed.replace(/^(?:[●▸]\s*)?[!$❯›●▸│]\s*/, "")).startsWith(probe)) {
          echoIdx = i;
          break;
        }
      }
    }
    if (echoIdx >= 0) {
      delta = stripLeadingCommandEcho(afterLines.slice(echoIdx), command);
    } else if (afterLines.join("\n") !== beforeLines.join("\n")) {
      delta = afterLines;
    } else {
      delta = [];
    }
  }
  const cleaned = stripLeadingCommandEcho(delta ?? [], command);
  while (cleaned.length > 0 && !cleaned[cleaned.length - 1]!.trim()) cleaned.pop();
  const output = capAgyShellOutput(cleaned.join("\n"));
  return { output, exitCode: parseAgyShellExitCode(output), running };
}
