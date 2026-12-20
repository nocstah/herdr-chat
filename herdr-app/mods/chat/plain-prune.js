// Clean is also the streaming, offline and pending view for both AI styles.
import { checkEvidence, isDecision } from "./plain-policy.js";

export const REPLY_STYLES = [
  { value: "full", label: "Full", detail: "Original answer and work history" },
  { value: "clean", label: "Clean", detail: "Original wording, fewer logs · no AI" },
  { value: "plain", label: "Plain", detail: "Everyday language with explanations" },
  { value: "simple", label: "Simple", detail: "Main result, risks and decisions" },
];
export function usesRewrite(style) { return style === "plain" || style === "simple"; }
export function styleLabel(style) { return REPLY_STYLES.find(r => r.value === style)?.label ?? "Full"; }
export function styleOptions(override, fallback) {
  return [...REPLY_STYLES.map(r => ({ ...r, current: r.value === override })),
    { value: "default", label: "Use default", detail: styleLabel(fallback), current: override == null }];
}

export const REPLY_STYLE_SHARED = "herdr-chat.reply-style";
export const DEFAULT_REPLY_STYLE = "full";

/** @param {unknown} v @returns {"full" | "clean" | "plain" | "simple"} */
export function normalizeReplyStyle(v) {
  return v === "plain" || v === "clean" || v === "simple" ? v : "full";
}

const FENCE_OPEN_RE = /^([ \t]*)(`{3,}|~{3,})([^\n]*)$/;
const HEADING_RE = /^ {0,3}(#{1,6})\s+(.*?)\s*$/;
// A technical section's heading: the whole title (a numbering, an emoji or a closing colon aside), so
// "Testing the new flow yourself", "Check this before you merge" or "Implementation plan" stay. A bare
// "Implementation" is often the answer itself (how something would be built), so it stays too.
const FOLD_SECTION_RE = /^(?:verification|tests?|testing|tests?\s+run|test\s+results?|checks?(?:\s+run)?|files?\s+(?:changed|modified|touched|updated)|technical\s+details?|implementation\s+(?:details|notes)|commands?\s+run|changes?\s+by\s+file|diff|build\s+output)$/i;
const VERIF_SECTION_RE = /^(?:verification|tests?|testing|tests?\s+run|test\s+results?|checks?(?:\s+run)?)$/i;
// Words for the person that end a folded section even under it (a deeper heading or a bold line of its own).
const FOR_YOU_RE = /^(?:next\s+steps?|what(?:'s|\s+is)?\s+(?:next|left)|what\s+you\s+(?:need\s+to\s+do|can\s+do|should\s+do)|to\s+do|action\s+(?:needed|required|items?)|try\s+it(?:\s+yourself|\s+out)?|how\s+to\s+(?:try|use|test)\s+it|before\s+you\s+\w+.*|summary|tl;?dr|heads\s+up|notes?(?:\s+for\s+you)?|caveats?|known\s+issues|open\s+questions?|questions?\s+for\s+you|follow[\s-]?ups?|remaining\s+work)$/i;
const CODE_HIDDEN = "*(Code snippet hidden — click Show full to view)*";
const BOLD_LINE_RE = /^[ \t]*(?:\*\*|__)(.+?)(?:\*\*|__)[ \t]*:?[ \t]*$/;
const RULE_RE = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const LIST_ITEM_RE = /^[ \t]*(?:[-*+]|\d+[.)])\s+\S/;

/** A heading's or bold line's title as FOLD_SECTION_RE / FOR_YOU_RE read it. */
function sectionTitle(raw) {
  return String(raw ?? "").replace(/[*_`]/g, "").replace(/^[^\p{L}]+/u, "").replace(/[\s:.]+$/, "").trim();
}
// Keep links to deliverables, previews and commands intact, including path arguments.
function keepLine(line) {
  return isDecision(line) || /`!\s|https?:\/\/|!\[|^\s*!\s|^\s*\||^\s*\d+[.)]\s/i.test(line) ||
    (/\]\(/.test(line) && !/\]\(file:\/\/[^)]+\.(?:js|jsx|ts|tsx|py|go|rs|css)(?:#[^)]+)?\)/i.test(line));
}
const IMAGE_MD_RE = /!\[([^\]]*)\]\(([^)\n]+)\)/g;
const STANDALONE_IMAGE_RE = /^[ \t]*!\[([^\]]*)\]\(([^)\n]+)\)[ \t]*$/;

/** True when a fenced code block contains `! <command>` runnable lines. */
function isBangCode(body) {
  const lines = String(body ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  return lines.some((l) => /^!\s+[^\s=!]/.test(l));
}

function isClosingFence(line, char, len) {
  const tr = line.trim();
  if (tr.length < len) return false;
  for (let k = 0; k < tr.length; k++) {
    if (tr[k] !== char) return false;
  }
  return true;
}

/** Strips file:// links and raw relative code file paths from one prose line without damaging web links. */
export function scrubInlineTech(line) {
  const raw = String(line ?? "");
  if (!raw.includes("/") || isDecision(raw) || /(?:^|\s)!\s|\b(?:open|download|save|read|copy|run|use|attached)\b|\/[\w.-]+\.(?:pdf|md|json|csv|txt|zip|xlsx?|docx?|pptx?|html|svg|png|jpe?g|webp|mp4|webm|mov)\b/i.test(raw) || /`!\s|!\[|\]\((?!file:\/\/)|\]\(file:\/\/[^)]+\.(?!js\b|jsx\b|ts\b|tsx\b|py\b|go\b|rs\b|css\b)/i.test(raw)) return raw;
  // Exclude URL spans from path cleanup, including file-like paths within a web URL.
  if (/https?:\/\/\S+\/\S+\.[a-z0-9]/i.test(raw)) return raw;
  let s = raw
    // Parenthetical file:// links: `([foo.js](file:///...#L10-L20))`
    .replace(/\s*\(\s*\[[^\]]*\]\(file:\/\/[^)]+\)(?:\s*[,;]\s*\[[^\]]*\]\(file:\/\/[^)]+\))*\s*\)/gi, "")
    // `in [foo.js](file:///...)` / `see [foo.js](file:///...)`
    .replace(/\b(?:in|at|from|see)\s+\[[^\]]*\]\(file:\/\/[^)]+\)/gi, "")
    // Standalone `[foo.js](file:///...)` -> keep non-filename label if human, else drop
    .replace(/\[([^\]]*)\]\(file:\/\/[^)]+\)/gi, (_m, label) => {
      const clean = String(label ?? "").trim();
      return /^[\w.@+-]+\.[A-Za-z][A-Za-z0-9]{0,9}(?::\d+(?:[:-]\d+)?)?$/.test(clean) ? "" : clean;
    })
    // Parenthetical relative paths like `(integrations/ovis/policy.ts:10-40)`
    .replace(/\s*\(\s*(?:in\s+|see\s+)?`?(?:~\/|\.{1,2}\/|\/)?(?:[\w.@+-]+\/)+[\w.@+-]+\.[A-Za-z][A-Za-z0-9]{0,9}(?::\d+(?:[:-]\d+)?)?`?\s*\)/g, "")
    // `in src/foo/bar.ts:10`
    .replace(/\b(?:in|at|from|see)\s+`?(?:~\/|\.{1,2}\/|\/)?(?:[\w.@+-]+\/)+[\w.@+-]+\.[A-Za-z][A-Za-z0-9]{0,9}(?::\d+(?:[:-]\d+)?)?`?/g, "")
    // Stray bare relative paths with slashes and code extension
    .replace(/(?<![\w/.:~@-])`?(?:~\/|\.{1,2}\/|\/)?(?:[\w.@+-]+\/)+[\w.@+-]+\.[A-Za-z][A-Za-z0-9]{0,9}(?::\d+(?:[:-]\d+)?)?`?(?![\w/])/g, "");

  // Tidy punctuation/spacing artifacts only if we actually modified the line
  if (s !== line) {
    s = s
      .replace(/\s+([,.;:!?])/g, "$1")
      .replace(/\(\s*\)/g, "")
      .replace(/:\s*([,.;])/, "$1")
      .replace(/([ \t]){2,}/g, " ")
      .replace(/^([ \t]*[-*+]\s+)[,.;:]+\s*/, "$1")
      .trimEnd();
  }
  return s;
}

/**
 * Deterministic Tier 1 pruning of raw assistant Markdown:
 * - Folds technical sections (Verification, Tests, Files changed, Technical details) while
 *   extracting any runnable `!` command blocks, images, or Mermaid diagrams inside them;
 * - Collapses non-`!` / non-Mermaid fenced code blocks;
 * - Scrubs `file://` links and raw file paths from prose.
 *
 * A reply whose words would all fold away (only technical sections) keeps them: it is pruned
 * again folding only its checks, so a reply is never just "Show full".
 *
 * @param {string} rawText
 * @param {Array<any> | null} [hostBlocks]
 * @param {{ foldTechnical?: boolean }} [opts] false: fold only Verification/Tests/Checks sections
 * @returns {{ text: string, blocks: Array<any>, verified: string | null, hasIssues: boolean, changed: boolean }}
 */
export function pruneMarkdown(rawText, hostBlocks = null, opts = {}) {
  const foldTechnical = opts?.foldTechnical !== false;
  const raw = String(rawText ?? "").replace(/\r\n?/g, "\n");
  if (!raw.trim()) return { text: "", blocks: [{ type: "markdown", text: "" }], verified: null, hasIssues: false, changed: false };

  // Rebuilding extended or nested fences as triple backticks can make code
  // appear outside its original block when copied. Preserve them verbatim.
  if (/^[ \t]*(?:`{4,}|~{3,})/m.test(raw)) {
    const evidence = checkEvidence(raw);
    return { text: raw, blocks: hostBlocks?.length ? hostBlocks : [{ type: "markdown", text: raw }],
      verified: evidence.label, hasIssues: evidence.hasIssues, changed: false };
  }

  const mermaidBySource = new Map();
  const imageBySrc = new Map();
  if (Array.isArray(hostBlocks)) {
    for (const b of hostBlocks) {
      if (b?.type === "mermaid" && typeof b.source === "string") {
        mermaidBySource.set(b.source.trim(), b);
      } else if (b?.type === "image" && typeof b.src === "string") {
        imageBySrc.set(b.src.trim(), b);
      }
    }
  }

  const lines = raw.split("\n");
  /** @type {Array<any>} */
  const blocks = [];
  let mdBuf = [];
  let changed = false;
  const evidence = checkEvidence(raw);
  const verified = evidence.label;
  const hasIssues = evidence.hasIssues;

  const flushMd = () => {
    const joined = mdBuf.join("\n").replace(/\n{3,}/g, "\n\n").trim();
    mdBuf = [];
    if (joined) blocks.push({ type: "markdown", text: joined });
  };

  const pushMermaid = (source, open) => {
    flushMd();
    const existing = !open ? mermaidBySource.get(source.trim()) : null;
    blocks.push(existing ?? { type: "mermaid", source, open });
  };

  const pushImageOrMd = (alt, src, rawMatch) => {
    const existing = imageBySrc.get(src.trim());
    if (existing) {
      flushMd();
      blocks.push(existing);
    } else {
      mdBuf.push(rawMatch);
    }
  };

  let i = 0;
  let foldLevel = 0;
  let foldIsVerif = false;
  /** Prose a technical (not checks) section folded away. */
  let foldedProse = false;
  let foldLines = [];

  const finishFold = (beforeDecision = false) => {
    if (!foldLevel) return;
    // Never collapse uncertainty, a decision or instructions into a generic success.
    // Keep the entire section if removing lines could change a command's context.
    const body = foldLines.join("\n");
    const keepSection = (foldIsVerif && (hasIssues || !verified)) ||
      (beforeDecision && foldLines.some(ln => LIST_ITEM_RE.test(ln) && checkEvidence(ln).status !== "passed")) ||
      (!foldIsVerif && checkEvidence(body).hasIssues) ||
      foldLines.some(ln => keepLine(ln) && !STANDALONE_IMAGE_RE.test(ln)) ||
      (foldIsVerif && /^(?:[ \t]*[-*]\s+)?[^`\n]*\b(?:skipped|blocked|unverified)\b/im.test(body));
    // Extract any preserved images, Mermaid diagrams, or `!` blocks from the folded section
    let fChar = "";
    let fLen = 0;
    let fLang = "";
    let fCode = [];
    for (const ln of foldLines) {
      if (fChar) {
        if (isClosingFence(ln, fChar, fLen)) {
          const inner = fCode.join("\n");
          if (isBangCode(inner) || (keepSection && fLang.toLowerCase() !== "mermaid")) {
            flushMd();
            blocks.push({ type: "code", lang: fLang || null, code: inner, open: false });
          } else if (fLang.toLowerCase() === "mermaid") {
            pushMermaid(inner, false);
          }
          fChar = ""; fLen = 0; fLang = ""; fCode = [];
        } else {
          fCode.push(ln);
        }
        continue;
      }
      const fo = FENCE_OPEN_RE.exec(ln);
      if (fo) {
        fChar = fo[2][0];
        fLen = fo[2].length;
        fLang = (fo[3] ?? "").trim().split(/\s+/)[0] ?? "";
        fCode = [];
        continue;
      }
      if (keepSection && !STANDALONE_IMAGE_RE.test(ln)) { mdBuf.push(ln); continue; }
      for (const m of ln.matchAll(IMAGE_MD_RE)) pushImageOrMd(m[1], m[2], m[0]);
      if (!foldIsVerif && /\p{L}{3}/u.test(ln)) foldedProse = true;
    }
    if (fChar && keepSection) {
      flushMd();
      blocks.push({ type: "code", lang: fLang || null, code: fCode.join("\n"), open: true });
    }
    foldLevel = 0;
    foldIsVerif = false;
    foldLines = [];
  };

  // Inside a folded section: its open fence (whose lines are code, not prose), and whether a list or
  // code block has gone by (prose after it, for the person, ends the section: see foldEndsAt).
  let foldFence = null;
  let foldSawList = false;
  /** Whether `line` (outside any fence) begins words for the person after the section's list or code. */
  const foldEndsAt = (line, prevBlank) => {
    if (RULE_RE.test(line) || isDecision(line)) return true;
    const bold = BOLD_LINE_RE.exec(line);
    if (bold) return FOR_YOU_RE.test(sectionTitle(bold[1]));
    if (!foldSawList || !prevBlank || !line.trim()) return false;
    if (/^[ \t]/.test(line) || LIST_ITEM_RE.test(line) || /^[|>]/.test(line.trim()) || line.includes("`")) return false;
    return scrubInlineTech(line) === line && !/\bhttps?:\/\//.test(line);
  };

  const report = lines.some(ln => /^#{1,6}\s+(?:what (?:has )?changed|changes?|implementation notes|technical details|diff|build output)\b/i.test(ln));
  while (i < lines.length) {
    const line = lines[i];

    // Check heading boundary
    const hm = foldFence ? null : HEADING_RE.exec(line);
    if (hm) {
      const level = hm[1].length;
      const title = sectionTitle(hm[2]);
      if (foldLevel && (level <= foldLevel || FOR_YOU_RE.test(title))) finishFold();
      if (!foldLevel && FOLD_SECTION_RE.test(title) && (foldTechnical || VERIF_SECTION_RE.test(title))) {
        foldLevel = level;
        foldIsVerif = VERIF_SECTION_RE.test(title);
        foldLines = [];
        foldFence = null;
        foldSawList = false;
        changed = true;
        i++;
        continue;
      }
    }

    if (foldLevel && !foldFence && foldEndsAt(line, i > 0 && !lines[i - 1].trim())) finishFold(isDecision(line));

    if (foldLevel) {
      const fo = FENCE_OPEN_RE.exec(line);
      if (foldFence) {
        if (isClosingFence(line, foldFence.char, foldFence.len)) foldFence = null;
      } else if (fo) {
        foldFence = { char: fo[2][0], len: fo[2].length };
        foldSawList = true;
      } else if (LIST_ITEM_RE.test(line)) {
        foldSawList = true;
      }
      foldLines.push(line);
      i++;
      continue;
    }

    // Handle fenced code blocks outside folded sections
    const fo = FENCE_OPEN_RE.exec(line);
    if (fo) {
      const fChar = fo[2][0];
      const fLen = fo[2].length;
      const fLang = (fo[3] ?? "").trim().split(/\s+/)[0] ?? "";
      const codeLines = [];
      let closed = false;
      i++;
      while (i < lines.length) {
        const ln = lines[i];
        if (isClosingFence(ln, fChar, fLen)) {
          closed = true;
          i++;
          break;
        }
        codeLines.push(ln);
        i++;
      }
      const body = codeLines.join("\n");
      // Outside a change report, code may itself be the requested answer.
      if (isBangCode(body) || (!report && fLang.toLowerCase() !== "mermaid")) {
        flushMd();
        blocks.push({ type: "code", lang: fLang || null, code: body, open: !closed });
      } else if (fLang.toLowerCase() === "mermaid") {
        pushMermaid(body, !closed);
      } else {
        changed = true;
        // Hide technical code snippets quietly (always available via Show full)
        if (codeLines.length > 0) mdBuf.push(CODE_HIDDEN);
      }
      continue;
    }

    // Preserve host-rendered standalone images
    const imgMatch = STANDALONE_IMAGE_RE.exec(line);
    if (imgMatch && imageBySrc.has(imgMatch[2].trim())) {
      pushImageOrMd(imgMatch[1], imgMatch[2], imgMatch[0]);
      i++;
      continue;
    }

    const cleaned = scrubInlineTech(line);
    if (cleaned !== line) changed = true;
    // Skip empty bullet left behind after scrubbing a pure file-path bullet
    if (/^[ \t]*[-*+]\s*$/.test(cleaned) && !/^[ \t]*[-*+]\s*$/.test(line)) {
      i++;
      continue;
    }
    mdBuf.push(cleaned);
    i++;
  }

  finishFold();
  flushMd();

  // Every word folded away with a technical section: keep them (paths and code still pruned).
  const prose = blocks.some((b) => b.type === "markdown" && b.text.split(CODE_HIDDEN).join("").replace(/[^\p{L}\p{N}]/gu, "").length > 0);
  if (!prose && foldedProse && foldTechnical) return pruneMarkdown(raw, hostBlocks, { foldTechnical: false });

  // If cleanup would hide the entire answer (including a code-only reply), leave it intact.
  const original = !blocks.length || (blocks.length === 1 && blocks[0].text === CODE_HIDDEN);
  const finalBlocks = original
    ? hostBlocks?.length ? hostBlocks : [{ type: "markdown", text: raw.trim() }]
    : blocks;
  const plainText = original ? raw.trim() : finalBlocks
    .map((b) => {
      if (b.type === "code") return `\`\`\`${b.lang ?? ""}\n${b.code}\n\`\`\``;
      if (b.type === "mermaid") return `\`\`\`mermaid\n${b.source}\n\`\`\``;
      if (b.type === "image") return `![${b.alt ?? ""}](${b.src ?? ""})`;
      return b.text;
    })
    .join("\n\n")
    .trim();

  return { text: plainText, blocks: finalBlocks, verified, hasIssues, changed: changed && plainText !== raw.trim() };
}

const PLAIN_DISPLAY_CACHE = new WeakMap();

/**
 * Resolves what to render for an assistant item given Plain mode and per-message `Show full` state.
 * @param {any} it assistant item
 * @param {{ style?: string, plainMode?: boolean, showRaw?: boolean }} [opts]
 */
export function plainDisplayOf(it, opts = {}) {
  const style = opts.style ?? (opts.plainMode ? "plain" : "full");
  const plainMode = style !== "full";
  const showRaw = Boolean(opts.showRaw);
  const canCache = Boolean(it && typeof it === "object");
  const p = it?.plain;
  if (canCache) {
    const hit = PLAIN_DISPLAY_CACHE.get(it);
    if (
      hit &&
      hit.style === style &&
      hit.showRaw === showRaw &&
      hit.text === it.text &&
      hit.blocks === it.blocks &&
      hit.streaming === it.streaming && hit.stopReason === it.stopReason && hit.error === it.error &&
      hit.plain === p &&
      hit.plainState === p?.state &&
      hit.plainText === p?.text && hit.simpleText === p?.simpleText && hit.simpleBlocks === p?.simpleBlocks &&
      hit.plainBlocks === p?.blocks &&
      hit.plainVerified === p?.verified &&
      hit.plainHasIssues === p?.hasIssues &&
      hit.plainModel === p?.model
    ) {
      return hit.out;
    }
  }
  const store = (out) => {
    if (canCache) {
      PLAIN_DISPLAY_CACHE.set(it, {
        style,
        showRaw,
        text: it.text,
        blocks: it.blocks,
        streaming: it.streaming, stopReason: it.stopReason, error: it.error,
        plain: p,
        plainState: p?.state,
        plainText: p?.text, simpleText: p?.simpleText, simpleBlocks: p?.simpleBlocks,
        plainBlocks: p?.blocks,
        plainVerified: p?.verified,
        plainHasIssues: p?.hasIssues,
        plainModel: p?.model,
        out,
      });
    }
    return out;
  };

  const rawText = String(it?.text ?? "");
  const rawBlocks = it?.blocks?.length ? it.blocks : [{ type: "markdown", text: rawText }];

  // An interrupted reply can have partial text. Never summarize it or show a success badge.
  const interrupted = Boolean(it?.error) || ["aborted", "length", "error"].includes(it?.stopReason);
  if (!plainMode || showRaw || !rawText.trim() || p?.literal || interrupted) {
    return store({
      mode: "full",
      blocks: rawBlocks,
      text: rawText,
      status: null,
      verified: null,
      hasIssues: false,
      model: null,
      canToggle: plainMode && showRaw && Boolean(rawText.trim()),
      keyPrefix: "",
    });
  }

  if (usesRewrite(style) && !it.streaming && p?.state === "ready" && p.text?.trim() && (p.text.trim() !== rawText.trim() || (p.simpleText && p.simpleText !== p.text))) {
    const simple = style === "simple" && p.simpleText && p.simpleText !== p.text;
    const text = simple ? p.simpleText : p.text;
    const blocks = simple ? p.simpleBlocks : p.blocks;
    const evidence = checkEvidence(rawText);
    const verified = evidence.label;
    return store({
      mode: "plain", blocks: blocks?.length ? blocks : [{ type: "markdown", text }], text, status: "ready",
      verified, hasIssues: evidence.hasIssues, model: p.model ?? null,
      canToggle: true, keyPrefix: simple ? "simple:" : "plain:",
    });
  }

  // While streaming, waiting for the Recap model (`pending`), or offline (`fallback`):
  // apply instant Tier 1 deterministic pruning so the user never sees a wall of jargon.
  const pruned = pruneMarkdown(rawText, it?.blocks ?? null);
  const status = it?.streaming || !usesRewrite(style) ? null : (p?.state ?? null);
  return store({
    mode: "plain",
    blocks: pruned.blocks,
    text: pruned.text,
    status,
    verified: pruned.verified,
    hasIssues: pruned.hasIssues,
    model: null,
    canToggle: pruned.changed || status === "pending",
    keyPrefix: "pruned:",
  });
}

/** Whole-message copy and quote include the verification pill shown beside the prose. */
export function displayedText(display) {
  return display.verified && !display.text.includes(display.verified)
    ? display.text + "\n\n" + display.verified : display.text;
}
