// Pi's TUI screen reader for the terminal view (terminal.ts):
// - Footer state (`readPiFooter`): context %, context window, provider, model id, and
//   thinking level from Pi's bottom status bar, e.g.:
//     `0.0%/128k (auto)                                  (demo) demo-1 • medium`
//     `12.4%/1.0M (auto)                                 qwen4-35b-a3b • high`
// - Extension / built-in dialogs (`readPiPrompt`): `ctx.ui.confirm`, `ctx.ui.select`,
//   and `ctx.ui.input` frames drawn between horizontal rules (`────…`) while Pi reports
//   status `blocked` (OSC 7501).
// - Prompt readiness (`piAtPrompt`): whether Pi shows its editor without an overlay or
//   picker open, used by `waitForPrompt` after a TUI slash command (`/resume`, `/tree`, …).
import { parseTokenCount } from "./models.ts";

export type PiFooterInfo = {
  provider: string | null;
  modelId: string | null;
  thinking: string | null;
  percent: number | null;
  contextWindow: number | null;
};

export type PiSelectRow = {
  label: string;
  selected: boolean;
  stop: number;
};

export type PiPrompt =
  | { kind: "confirm"; title: string; message: string; rows: PiSelectRow[] }
  | { kind: "select"; title: string; message: string; rows: PiSelectRow[] }
  | { kind: "input"; title: string; prefill: string };

const RULE_RE = /^[─━═]{12,}$/;
// Editor borders may carry a right-aligned folder/branch label (e.g. Omarchy's `──── ~/proj ─`).
const EDITOR_RULE_RE = /^[─━═]{3,}(?:\s.*\s[─━═]+)?$/;
const SELECT_FOOTER_RE = /↑↓\s*navigate\s+enter\s+(?:select|confirm)\s+escape\/ctrl\+c\s+cancel/i;
const INPUT_FOOTER_RE = /enter\s+submit\s+escape\/ctrl\+c\s+cancel/i;
const OPEN_OVERLAY_RE = /(?:↑↓\s*navigate|enter\s+to\s+select|enter\s+select|enter\s+submit|escape\/ctrl\+c\s+cancel|esc(?:ape)?\s+to\s+(?:cancel|close|exit|dismiss|go back)|ctrl\+s\s+to\s+set\s+as\s+default)/i;

// Context percentage + window on the left of Pi's footer: `0.0%/128k` or `15.2%/1.0M`.
const CTX_RE = /(\d+(?:\.\d+)?)%\/(\d+(?:\.\d+)?[kKmM]?)/;
// Model & optional provider & thinking on the right of Pi's footer:
// `(inapse-local) qwen4-35b-a3b • high` or `qwen4-35b-a3b • medium` or `(demo) demo-1`
const RIGHT_WITH_THINKING_RE = /(?:^|\s{2,})(?:\(([^()\s]+)\)\s+)?([^\s•()]+)\s+•\s+(off|minimal|low|medium|high|xhigh|max)\s*$/i;
const RIGHT_NO_THINKING_RE = /\s{2,}(?:\(([^()\s]+)\)\s+)?([a-zA-Z0-9][a-zA-Z0-9._:@/-]*)\s*$/;

function screenLines(screen: string): string[] {
  const lines = screen.replace(/\r/g, "").split("\n").map((l) => l.replace(/\s+$/, ""));
  while (lines.length && !lines.at(-1)!.trim()) lines.pop();
  return lines;
}

/** Extracts model, provider, thinking level, and context window from Pi's bottom status line. */
export function readPiFooter(screen: string): PiFooterInfo | null {
  const lines = screenLines(screen);
  const tail = lines.slice(-6);
  for (let i = tail.length - 1; i >= 0; i--) {
    const l = tail[i]!;
    const ctx = CTX_RE.exec(l);
    const rt = RIGHT_WITH_THINKING_RE.exec(l);
    const rn = !rt && ctx ? RIGHT_NO_THINKING_RE.exec(l) : null;
    if (!ctx && !rt) continue;
    const provider = rt?.[1] ?? rn?.[1] ?? null;
    const modelId = rt?.[2] ?? rn?.[2] ?? null;
    const thinking = rt?.[3]?.toLowerCase() ?? null;
    const percent = ctx ? Math.round(Number(ctx[1])) : null;
    const contextWindow = ctx ? parseTokenCount(ctx[2]) : null;
    if (modelId || contextWindow !== null) {
      return {
        provider,
        modelId,
        thinking,
        percent: percent !== null && Number.isFinite(percent) ? percent : null,
        contextWindow,
      };
    }
  }
  return null;
}

/**
 * Reads an active Pi extension/built-in dialog (`confirm`, `select`, `input`) from the
 * terminal screen, or null when no known dialog is shown.
 */
export function readPiPrompt(screen: string): PiPrompt | null {
  const lines = screenLines(screen);
  if (!lines.length) return null;

  // Locate the dialog footer near the bottom of the screen.
  let footerIdx = -1;
  let mode: "select" | "input" | null = null;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 12); i--) {
    const trimmed = lines[i]!.trim();
    if (SELECT_FOOTER_RE.test(trimmed)) {
      footerIdx = i;
      mode = "select";
      break;
    }
    if (INPUT_FOOTER_RE.test(trimmed)) {
      footerIdx = i;
      mode = "input";
      break;
    }
  }
  if (footerIdx < 0 || !mode) return null;

  // Walk upward to the opening horizontal rule framing the dialog box.
  let topRule = -1;
  for (let i = footerIdx - 1; i >= Math.max(0, footerIdx - 60); i--) {
    if (RULE_RE.test(lines[i]!.trim())) {
      topRule = i;
      break;
    }
  }
  const bodyLines = lines.slice(topRule >= 0 ? topRule + 1 : Math.max(0, footerIdx - 25), footerIdx);

  if (mode === "input") {
    let inputIdx = -1;
    for (let i = bodyLines.length - 1; i >= 0; i--) {
      if (/^\s*>\s*/.test(bodyLines[i]!)) {
        inputIdx = i;
        break;
      }
    }
    if (inputIdx < 0) return null;
    const title = bodyLines.slice(0, inputIdx).map((l) => l.trim()).filter(Boolean).join("\n").trim();
    if (!title) return null;
    const prefill = bodyLines[inputIdx]!.replace(/^\s*>\s*/, "").trim();
    return { kind: "input", title, prefill };
  }

  // Select / confirm: find the selected row (`→ <label>`) and contiguous option rows.
  let selectedIdx = -1;
  for (let i = 0; i < bodyLines.length; i++) {
    if (/^\s*→\s+\S/.test(bodyLines[i]!)) {
      selectedIdx = i;
      break;
    }
  }
  if (selectedIdx < 0) return null;

  const arrowIndent = /^(\s*)→/.exec(bodyLines[selectedIdx]!)![1]!.length;
  // Option rows are adjacent indented lines starting at/around the selected row (each unselected
  // row has two leading spaces in place of `→ `).
  let firstRow = selectedIdx;
  while (firstRow > 0) {
    const prev = bodyLines[firstRow - 1]!;
    if (!prev.trim()) break;
    const prevIndent = /^(\s*)/.exec(prev)![1]!.length;
    if (prevIndent >= arrowIndent + 2) firstRow--;
    else break;
  }
  let lastRow = selectedIdx;
  while (lastRow + 1 < bodyLines.length) {
    const next = bodyLines[lastRow + 1]!;
    if (!next.trim()) break;
    const nextIndent = /^(\s*)/.exec(next)![1]!.length;
    if (/^\s*→\s+\S/.test(next) || nextIndent >= arrowIndent + 2) lastRow++;
    else break;
  }

  const rows: PiSelectRow[] = [];
  for (let i = firstRow; i <= lastRow; i++) {
    const l = bodyLines[i]!;
    const sel = /^\s*→\s+/.test(l);
    const label = l.replace(/^\s*(?:→\s+)?/, "").trim();
    if (label) rows.push({ label, selected: sel, stop: rows.length });
  }
  if (!rows.length) return null;

  const headerLines = bodyLines.slice(0, firstRow).map((l) => l.trim()).filter(Boolean);
  const title = headerLines[0] ?? "Pi asks";
  const message = headerLines.slice(1).join("\n").trim();

  const isConfirm = rows.length === 2
    && /^yes$/i.test(rows[0]!.label)
    && /^no$/i.test(rows[1]!.label);
  return { kind: isConfirm ? "confirm" : "select", title, message, rows };
}

/** Stable key for a Pi dialog so cursor movement keeps the same Chat card open. */
export function piPromptKey(p: PiPrompt): string {
  if (p.kind === "input") return `input\n${p.title}`;
  return `${p.kind}\n${p.title}\n${p.message}\n${p.rows.map((r) => r.label).join("\n")}`;
}

/** Arrow-key moves from the currently selected row to `targetStop`. */
export function piMovesTo(rows: PiSelectRow[], targetStop: number): string[] {
  const cur = rows.find((r) => r.selected)?.stop ?? 0;
  const delta = targetStop - cur;
  return Array.from({ length: Math.abs(delta) }, () => (delta > 0 ? "down" : "up"));
}

/**
 * Whether Pi's TUI is back at its main prompt with no dialog, picker, or modal open.
 * Checks for no active overlay hints and a visible Pi editor border + footer near the bottom.
 */
export function piAtPrompt(screen: string): boolean {
  if (readPiPrompt(screen)) return false;
  const tail = screenLines(screen).slice(-14);
  if (tail.some((l) => OPEN_OVERLAY_RE.test(l))) return false;
  const rules = tail.filter((l) => EDITOR_RULE_RE.test(l.trim())).length;
  return rules >= 2 && Boolean(readPiFooter(screen));
}

/**
 * What Pi's editor holds: its lines between the last two rules at the bottom (the upper one may carry the folder,
 * `──── /proj ─`), "" when it's empty, null when Pi shows a dialog or picker or no editor.
 */
export function piEditorText(screen: string): string | null {
  if (readPiPrompt(screen)) return null;
  const lines = screenLines(screen);
  if (lines.slice(-14).some((l) => OPEN_OVERLAY_RE.test(l))) return null;
  const bottom = lines.findLastIndex((l, i) => i >= lines.length - 6 && EDITOR_RULE_RE.test(l.trim()));
  if (bottom < 1) return null;
  const top = lines.findLastIndex((l, i) => i < bottom && EDITOR_RULE_RE.test(l.trim()));
  if (top < 0) return null;
  return lines.slice(top + 1, bottom).map((l) => l.trim()).join("\n").trim();
}
