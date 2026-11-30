// Tier 1 deterministic plain-language pruning for Chat view (no toolkit imports:
// tests/host/plain-prune.test.ts runs it directly in Node).
//
// Used in two places:
// 1. Immediately while streaming or while OmaRelay's Recap engine rewrites a reply;
// 2. As an offline/no-model fallback when OmaRelay or a Recap model isn't running.
//
// Preserves runnable `! <command>` blocks, Mermaid diagrams, images, web links, and
// verification failure warnings verbatim while hiding file:// links, raw paths,
// technical boilerplate sections ("Verification", "Files changed", "Tests"), and
// non-actionable code snippets.

export const REPLY_STYLE_SHARED = "herdr-chat.reply-style";
export const DEFAULT_REPLY_STYLE = "full";

/** @param {unknown} v @returns {"full" | "plain"} */
export function normalizeReplyStyle(v) {
  return v === "plain" ? "plain" : "full";
}

const FENCE_OPEN_RE = /^([ \t]*)(`{3,}|~{3,})([^\n]*)$/;
const HEADING_RE = /^ {0,3}(#{1,6})\s+(.*?)\s*$/;
const FOLD_SECTION_RE = /^(?:verification|tests?|testing|test\s+results?|checks?(?:\s+run)?|files?\s+(?:changed|modified|touched|updated)|technical\s+details?|implementation(?:\s+details|\s+notes)?|commands?\s+run|changes?\s+by\s+file|diff|build\s+output)\b/i;
const VERIF_SECTION_RE = /^(?:verification|tests?|testing|test\s+results?|checks?(?:\s+run)?)\b/i;
const FAILURE_SIGNAL_RE = /(?<!\b0\s)(?<!\bno\s)(?:\b[1-9]\d*\s+failed\b|\btests?\s+failed\b|\bbuild\s+failed\b|\btypecheck\s+failed\b|\bcheck(?:s)?\s+failed\b|\bexited\s+with\s+(?:code\s+)?[1-9]\d*\b|\bexit\s+(?:code\s+)?[1-9]\d*\b|\bcould\s+not\s+(?:run|verify|complete)\b|\bunable\s+to\s+(?:run|verify)\b|\bnot\s+verified\b|\bverification\s+failed\b|\bECONNREFUSED\b)/i;
const IMAGE_MD_RE = /!\[([^\]]*)\]\(([^)\n]+)\)/g;
const STANDALONE_IMAGE_RE = /^[ \t]*!\[([^\]]*)\]\(([^)\n]+)\)[ \t]*$/;

/** True when a fenced code block's non-blank lines are all `! <command>` runnable lines. */
function isBangCode(body) {
  const lines = String(body ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  return lines.length > 0 && lines.every((l) => /^!\s*[^\s=!]/.test(l));
}

/** Strips file:// links and raw relative code file paths from one prose line without damaging web links. */
export function scrubInlineTech(line) {
  let s = String(line ?? "")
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
 * @param {string} rawText
 * @param {Array<any> | null} [hostBlocks]
 * @returns {{ text: string, blocks: Array<any>, verified: string | null, hasIssues: boolean, changed: boolean }}
 */
export function pruneMarkdown(rawText, hostBlocks = null) {
  const raw = String(rawText ?? "").replace(/\r\n?/g, "\n");
  if (!raw.trim()) return { text: "", blocks: [{ type: "markdown", text: "" }], verified: null, hasIssues: false, changed: false };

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
  let verified = null;
  let hasIssues = false;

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
  let foldLines = [];

  const finishFold = () => {
    if (!foldLevel) return;
    const body = foldLines.join("\n");
    if (foldIsVerif) {
      if (FAILURE_SIGNAL_RE.test(body)) {
        hasIssues = true;
        verified = "Some checks failed — click Show full for details.";
      } else if (!hasIssues && !verified && body.trim()) {
        verified = "Checked and working.";
      }
    }
    // Extract any preserved images, Mermaid diagrams, or `!` blocks from the folded section
    let fChar = "";
    let fLen = 0;
    let fLang = "";
    let fCode = [];
    for (const ln of foldLines) {
      if (fChar) {
        const tr = ln.trim();
        if (tr.startsWith(fChar.repeat(fLen)) && tr.slice(fLen).replace(new RegExp(`^\\${fChar}*`), "").trim() === "") {
          const inner = fCode.join("\n");
          if (isBangCode(inner)) {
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
      for (const m of ln.matchAll(IMAGE_MD_RE)) pushImageOrMd(m[1], m[2], m[0]);
    }
    foldLevel = 0;
    foldIsVerif = false;
    foldLines = [];
  };

  while (i < lines.length) {
    const line = lines[i];

    // Check heading boundary
    const hm = HEADING_RE.exec(line);
    if (hm) {
      const level = hm[1].length;
      const title = hm[2].replace(/[*_`]/g, "").trim();
      if (foldLevel && level <= foldLevel) finishFold();
      if (!foldLevel && FOLD_SECTION_RE.test(title)) {
        foldLevel = level;
        foldIsVerif = VERIF_SECTION_RE.test(title);
        foldLines = [];
        changed = true;
        i++;
        continue;
      }
    }

    if (foldLevel) {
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
        const tr = ln.trim();
        if (tr.startsWith(fChar.repeat(fLen)) && tr.slice(fLen).replace(new RegExp(`^\\${fChar}*`), "").trim() === "") {
          closed = true;
          i++;
          break;
        }
        codeLines.push(ln);
        i++;
      }
      const body = codeLines.join("\n");
      if (isBangCode(body)) {
        flushMd();
        blocks.push({ type: "code", lang: fLang || null, code: body, open: !closed });
      } else if (fLang.toLowerCase() === "mermaid") {
        pushMermaid(body, !closed);
      } else {
        changed = true;
        // Hide technical code snippets quietly (always available via Show full)
        if (codeLines.length > 0) mdBuf.push("*(Code snippet hidden — click Show full to view)*");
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

  // Also check top-level failure signals if no explicit Verification section ran
  if (!verified && FAILURE_SIGNAL_RE.test(raw)) {
    hasIssues = true;
  }

  const finalBlocks = blocks.length
    ? blocks
    : [{ type: "markdown", text: verified ? "Updates applied." : raw.trim() }];
  const plainText = finalBlocks
    .map((b) => {
      if (b.type === "code") return `\`\`\`${b.lang ?? ""}\n${b.code}\n\`\`\``;
      if (b.type === "mermaid") return `\`\`\`mermaid\n${b.source}\n\`\`\``;
      if (b.type === "image") return `![${b.alt ?? ""}](${b.src ?? ""})`;
      return b.text;
    })
    .join("\n\n")
    .trim();

  return { text: plainText, blocks: finalBlocks, verified, hasIssues, changed: changed || Boolean(verified) };
}

/**
 * Resolves what to render for an assistant item given Plain mode and per-message `Show full` state.
 * @param {any} it assistant item
 * @param {{ plainMode?: boolean, showRaw?: boolean }} [opts]
 */
export function plainDisplayOf(it, opts = {}) {
  const plainMode = Boolean(opts.plainMode);
  const showRaw = Boolean(opts.showRaw);
  const rawText = String(it?.text ?? "");
  const rawBlocks = it?.blocks?.length ? it.blocks : [{ type: "markdown", text: rawText }];

  if (!plainMode || showRaw) {
    return {
      mode: "full",
      blocks: rawBlocks,
      text: rawText,
      status: null,
      verified: null,
      hasIssues: false,
      model: null,
      canToggle: plainMode && showRaw,
      keyPrefix: "",
    };
  }

  const p = it?.plain;
  if (p?.state === "ready" && typeof p.text === "string" && p.text.trim()) {
    const blocks = p.blocks?.length ? p.blocks : [{ type: "markdown", text: p.text }];
    const differs = p.text.trim() !== rawText.trim() || Boolean(p.verified);
    return {
      mode: "plain",
      blocks,
      text: p.text,
      status: "ready",
      verified: typeof p.verified === "string" ? p.verified : null,
      hasIssues: Boolean(p.hasIssues),
      model: typeof p.model === "string" ? p.model : null,
      canToggle: differs,
      keyPrefix: "plain:",
    };
  }

  // While streaming, waiting for the Recap model (`pending`), or offline (`fallback`):
  // apply instant Tier 1 deterministic pruning so the user never sees a wall of jargon.
  const pruned = pruneMarkdown(rawText, it?.blocks ?? null);
  const status = it?.streaming ? null : (p?.state ?? null);
  return {
    mode: "plain",
    blocks: pruned.blocks,
    text: pruned.text,
    status,
    verified: pruned.verified,
    hasIssues: pruned.hasIssues,
    model: null,
    canToggle: pruned.changed || status === "pending",
    keyPrefix: "pruned:",
  };
}
