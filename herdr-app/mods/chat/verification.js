// Collapsible Verification sections for assistant messages in Chat view
// (no toolkit imports: tests/host/verification.test.ts runs it directly in Node).
//
// Splits and groups `it.blocks` so any `### Verification` / `## Tests` / `**Verification**`
// section (including code cards, images, or Mermaid diagrams inside it) renders behind a
// clickable arrow: collapsed by default when checks pass, auto-expanded when any check
// failed, errored, was skipped, or could not run.

import { checkEvidence, isDecision } from "./plain-policy.js";

const FENCE_OPEN_RE = /^([ \t]*)(`{3,}|~{3,})([^\n]*)$/;
const HEADING_RE = /^ {0,3}(#{1,6})\s+(.*?)\s*$/;
const BOLD_LINE_RE = /^[ \t]*(?:\*\*|__)(.+?)(?:\*\*|__)[ \t]*:?[ \t]*$/;
const RULE_RE = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;

const VERIF_SECTION_RE = /^(?:verification|tests?|testing|tests?\s+run|test\s+results?|checks?(?:\s+run)?)$/i;
const FOR_YOU_RE = /^(?:next\s+steps?|what(?:'s|\s+is)?\s+(?:next|left)|what\s+you\s+(?:need\s+to\s+do|can\s+do|should\s+do)|to\s+do|action\s+(?:needed|required|items?)|try\s+it(?:\s+yourself|\s+out)?|how\s+to\s+(?:try|use|test)\s+it|before\s+you\s+\w+.*|summary|tl;?dr|heads\s+up|notes?(?:\s+for\s+you)?|caveats?|known\s+issues|open\s+questions?|questions?\s+for\s+you|follow[\s-]?ups?|remaining\s+work)$/i;

const VERIF_ISSUE_RE = /(?<!\b0\s)(?<!\bno\s)(?<!\bzero\s)(?:\b[1-9]\d*\s+(?:fail(?:ed|ing|ures?)?|errors?|skipped)\b|\b(?:fail(?:ed|ures?)?|errors?|skipped)\s*:\s*[1-9]\d*\b|\b(?:tests?|checks?|suites?|build|typecheck|lint|verification|command)\s+(?:failed|failing|errored|skipped|blocked)\b|\bexited\s+with\s+(?:code\s+)?[1-9]\d*\b|\bexit\s+(?:code\s+)?[1-9]\d*\b|\bcould\s+not\s+(?:run|verify|complete|execute|connect)\b|\bcouldn['’]t\s+(?:run|verify|complete|execute|connect)\b|\bunable\s+to\s+(?:run|verify|complete)\b|\bnot\s+(?:run|verified|tested|checked)\b|\b(?:was|were)\s+skipped\b|\bskipped\s+(?:because|due|as)\b|\bunverified\b|\bverification\s+failed\b|\bECONNREFUSED\b|❌|✗|✘)/i;
const LINE_FAIL_RE = /^[ \t]*(?:FAIL|ERROR)\b(?!\s*:?\s*0\b)/m;

/** Normalizes a heading or bold section label for matching. @param {string} raw */
export function normalizeSectionTitle(raw) {
  return String(raw ?? "")
    .replace(/\s+#+\s*$/, "")
    .replace(/[*_`]/g, "")
    .replace(/^[^\p{L}]+/u, "")
    .replace(/[\s:.]+$/, "")
    .trim();
}

/** Clean display label for a Verification heading. @param {string} raw */
function displaySectionTitle(raw) {
  return String(raw ?? "")
    .replace(/\s+#+\s*$/, "")
    .replace(/[*_`]/g, "")
    .replace(/[\s:]+$/, "")
    .trim() || "Verification";
}

/** True when a Verification section reports a failed, skipped, or unrun check. @param {string} text */
export function verificationHasIssues(text) {
  const s = String(text ?? "");
  return VERIF_ISSUE_RE.test(s) || LINE_FAIL_RE.test(s);
}

const VERIF_CACHE = new WeakMap();

/** True when `trimmed` is a closing fence of at least `len` repeats of `char`. */
function isClosingFence(trimmed, char, len) {
  if (trimmed.length < len) return false;
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] !== char) return false;
  }
  return true;
}

/** Counts top-level bullet/numbered items in a markdown string. @param {string} body */
function countItems(body) {
  let count = 0;
  /** @type {{ char: string, len: number } | null} */
  let fence = null;
  for (const line of String(body ?? "").split("\n")) {
    const trimmed = line.trim();
    if (fence) {
      if (isClosingFence(trimmed, fence.char, fence.len)) {
        fence = null;
      }
      continue;
    }
    const fo = FENCE_OPEN_RE.exec(line);
    if (fo) {
      fence = { char: fo[2][0], len: fo[2].length };
      continue;
    }
    if (/^[ \t]{0,3}(?:[-*+]|\d+[.)])\s+\S/.test(line)) count += 1;
  }
  return count;
}

/** Plain text of a block for issue detection and Find matching. @param {any} b */
function blockText(b) {
  if (!b) return "";
  if (b.type === "markdown") return String(b.text ?? "");
  if (b.type === "code") return String(b.code ?? "");
  if (b.type === "mermaid") return String(b.source ?? "");
  if (b.type === "image") return String(b.alt ?? "");
  return "";
}

/**
 * Groups an assistant message's rich blocks into normal blocks and collapsible Verification sections.
 * Untouched messages (with no Verification heading) preserve their exact block indices as `keySuffix`.
 *
 * @param {Array<any>} list
 * @returns {Array<
 *   | { kind: "block", block: any, keySuffix: string, origIndex: number, split?: boolean }
 *   | { kind: "verification", index: number, title: string, level: number, blocks: Array<{ block: any, keySuffix: string, origIndex: number }>, hasIssues: boolean, itemCount: number, searchText: string }
 * >}
 */
export function groupVerificationBlocks(list, simplified = false) {
  // Clean and the two summaries already classify checks. Never hide a retained
  // question, command or unknown result behind a second verification fold.
  if (!Array.isArray(list) || !list.length) return [];
  if (simplified) return list.map((block, i) => ({ kind: "block", block, keySuffix: String(i), origIndex: i }));
  const lastIdx = list.length - 1;
  const firstB = list[0];
  const lastB = list[lastIdx];
  const hit = VERIF_CACHE.get(list);
  if (hit && hit.len === list.length && hit.first === firstB && hit.last === lastB && hit.firstText === firstB?.text && hit.lastText === lastB?.text) {
    return hit.out;
  }

  /** @type {Array<any>} */
  const out = [];
  let verifIndex = 0;
  /** @type {{ title: string, rawHeading: string, rawOrigIndex: number, level: number, bold: boolean, blocks: Array<{ block: any, keySuffix: string, origIndex: number }> } | null} */
  let active = null;

  const pushVerif = () => {
    if (!active) return;
    if (!active.blocks.length) {
      // Empty Verification heading (e.g. just started streaming): keep literal heading visible.
      out.push({
        kind: "block",
        block: { type: "markdown", text: active.rawHeading },
        keySuffix: `${active.rawOrigIndex}:empty`,
        origIndex: active.rawOrigIndex,
        split: true,
      });
      active = null;
      return;
    }
    const combined = active.blocks.map((x) => blockText(x.block)).join("\n");
    const status = checkEvidence("## Verification\n" + combined);
    const itemCount = active.blocks.reduce((sum, x) => sum + (x.block.type === "markdown" ? countItems(x.block.text) : 0), 0);
    out.push({
      kind: "verification",
      index: verifIndex++,
      title: active.title,
      level: active.level,
      blocks: active.blocks,
      hasIssues: verificationHasIssues(combined) || status.hasIssues,
      confirmed: status.status === "passed",
      keepOpen: !status.label || active.blocks.some(x => x.block.type === "image" || /^\s*!\s/m.test(blockText(x.block))),
      itemCount,
      searchText: `${active.title}\n${combined}`,
    });
    active = null;
  };

  for (let origIndex = 0; origIndex < list.length; origIndex += 1) {
    const b = list[origIndex];
    if (!b) continue;

    if (b.type !== "markdown") {
      if (active) active.blocks.push({ block: b, keySuffix: String(origIndex), origIndex });
      else out.push({ kind: "block", block: b, keySuffix: String(origIndex), origIndex });
      continue;
    }

    const raw = String(b.text ?? "").replace(/\r\n?/g, "\n");
    const lines = raw.split("\n");
    let partSeq = 0;
    /** @type {string[]} */
    let buf = [];
    /** @type {{ char: string, len: number } | null} */
    let fence = null;
    let blockSplit = false;
    const startedInVerif = Boolean(active);

    const flushBuf = (intoVerif) => {
      const text = buf.join("\n").replace(/^\n+|\n+$/g, "");
      buf = [];
      if (!text) return;
      const split = blockSplit || partSeq > 0 || startedInVerif !== intoVerif;
      const keySuffix = split ? `${origIndex}:p${partSeq++}` : String(origIndex);
      const entry = { block: { type: "markdown", text }, keySuffix, origIndex };
      if (intoVerif && active) active.blocks.push(entry);
      else out.push({ kind: "block", ...entry, ...(split ? { split: true } : {}) });
    };

    for (let li = 0; li < lines.length; li += 1) {
      const line = lines[li];
      const trimmed = line.trim();

      if (fence) {
        buf.push(line);
        if (isClosingFence(trimmed, fence.char, fence.len)) {
          fence = null;
        }
        continue;
      }

      const fo = FENCE_OPEN_RE.exec(line);
      if (fo) {
        fence = { char: fo[2][0], len: fo[2].length };
        buf.push(line);
        continue;
      }

      const hm = HEADING_RE.exec(line);
      if (hm) {
        const level = hm[1].length;
        const norm = normalizeSectionTitle(hm[2]);
        if (active && (active.bold || level <= active.level || FOR_YOU_RE.test(norm))) {
          blockSplit = true;
          flushBuf(true);
          pushVerif();
        }
        if (!active && VERIF_SECTION_RE.test(norm)) {
          blockSplit = true;
          flushBuf(false);
          active = {
            title: displaySectionTitle(hm[2]),
            rawHeading: line,
            rawOrigIndex: origIndex,
            level,
            bold: false,
            blocks: [],
          };
          continue;
        }
      }

      if (active && (RULE_RE.test(line) || isDecision(line))) {
        blockSplit = true;
        flushBuf(true);
        pushVerif();
        buf.push(line);
        continue;
      }

      const bm = BOLD_LINE_RE.exec(line);
      if (bm) {
        const norm = normalizeSectionTitle(bm[1]);
        if (active && (active.bold || FOR_YOU_RE.test(norm))) {
          blockSplit = true;
          flushBuf(true);
          pushVerif();
        }
        if (!active && VERIF_SECTION_RE.test(norm)) {
          blockSplit = true;
          flushBuf(false);
          active = {
            title: displaySectionTitle(bm[1]),
            rawHeading: line,
            rawOrigIndex: origIndex,
            level: 3,
            bold: true,
            blocks: [],
          };
          continue;
        }
      }

      buf.push(line);
    }

    // Fast path: untouched markdown block outside any Verification section keeps exact raw block & key
    if (!blockSplit && !active && !startedInVerif) {
      out.push({ kind: "block", block: b, keySuffix: String(origIndex), origIndex });
    } else {
      flushBuf(Boolean(active));
    }
  }

  pushVerif();
  VERIF_CACHE.set(list, { len: list.length, first: firstB, last: lastB, firstText: firstB?.text, lastText: lastB?.text, out });
  return out;
}

/**
 * Whether a collapsible Verification section should render open.
 * - Auto-opens when Find matches text inside the section.
 * - Otherwise defaults to `section.hasIssues`, flipped by `expanded.has(toggleKey)`.
 *
 * @param {{ hasIssues: boolean, searchText?: string }} section
 * @param {Set<string> | null | undefined} expanded
 * @param {string} toggleKey
 * @param {string | null | undefined} [findQuery]
 */
export function verificationOpen(section, expanded, toggleKey, findQuery = null) {
  const q = typeof findQuery === "string" ? findQuery.trim() : "";
  if (q && String(section?.searchText ?? "").toLowerCase().includes(q.toLowerCase())) return true;
  return Boolean(section?.hasIssues || section?.keepOpen) !== Boolean(expanded?.has(toggleKey));
}
