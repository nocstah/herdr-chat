// Assistant text → render blocks (protocol.md "Block"): CommonMark fenced code
// (``` and ~~~, info strings, fences inside list items) split out of the prose,
// and lines of nothing but pictures (v3.11) when the caller finds their files.
// Pure; highlighting, mermaid rendering and the picture files are render.ts's.
import type { ImageSize } from "./imagesize.ts";

export type RawBlock =
  | { type: "markdown"; text: string }
  | { type: "code"; lang: string | null; code: string; open: boolean }
  | { type: "mermaid"; source: string; open: boolean }
  | { type: "image"; alt: string; src: string; path: string; size: ImageSize | null };

/** A picture's file as the mod can draw it, from the destination the answer wrote; null keeps the line as written. */
export type PictureOf = (src: string) => { path: string; size: ImageSize | null } | null;

// `![words](destination "title")`: a destination in <…>, or without spaces (one level of
// parentheses), the title optional, backslash escapes in both.
const PICTURE = /!\[((?:[^\]\\\n]|\\.)*)\]\([ \t]*(<[^<>\n]*>|(?:[^\s()\\<]|\\.|\((?:[^\s()\\]|\\.)*\))+)(?:[ \t]+(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\((?:[^()\\]|\\.)*\)))?[ \t]*\)/y;
const PICTURE_GLOBAL = /!\[((?:[^\]\\\n]|\\.)*)\]\([ \t]*(<[^<>\n]*>|(?:[^\s()\\<]|\\.|\((?:[^\s()\\]|\\.)*\))+)(?:[ \t]+(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\((?:[^()\\]|\\.)*\)))?[ \t]*\)/g;
const LINK_IMAGE_RE = /(?<!!)\[((?:[^\]\\\n]|\\.)*)\]\([ \t]*(<[^<>\n]*>|(?:[^\s()\\<]|\\.|\((?:[^\s()\\]|\\.)*\))+)(?:[ \t]+(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\((?:[^()\\]|\\.)*\)))?[ \t]*\)/g;
const FILE_URI_IMAGE_RE = /file:\/\/[^\s"'`<>()[\],;]{1,500}\.(?:png|jpe?g|gif|webp|svg)(?=[\s"'`<>()[\],;]|$)/gi;
const QUOTED_IMAGE_RE = /(["'`])([^"'`\r\n]{1,400}\.(?:png|jpe?g|gif|webp|svg))\1/gi;
const BARE_IMAGE_RE = /(?:^|[\s([{:=>,])((?:~\/|\/|\.\.?\/|[^\s"'`<>()[\]{}:;,!?/]+\/)?[^\s"'`<>()[\]{}:;,!?/][^\s"'`<>()[\]{}:;,!?]{0,300}\.(?:png|jpe?g|gif|webp|svg))(?=[\s)\]}:,;!?]|$)/gi;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg)$/i;
const IMAGE_EXT_ANY_RE = /\.(?:png|jpe?g|gif|webp|svg)(?=[^A-Za-z0-9]|$)/i;
const SKIP_SCHEME_RE = /^(?:https?|data|blob|mailto|team-asset|javascript):/i;
const MAX_INLINE_REF_IMAGES = 16;
const unescape = (s: string) => s.replace(/\\([!-/:-@[-`{-~])/g, "$1");

function linePrefixLabel(line: string, matchIndex: number): string {
  const before = line
    .slice(0, matchIndex)
    .replace(/^\s*(?:[-*+]|\d{1,9}[.)])\s+/, "")
    .replace(/[*_~`]/g, "")
    .replace(/[:\s—–-]+$/, "")
    .trim();
  if (!before || before.length > 72) return "";
  return before;
}

/**
 * Extract local image references embedded in a prose or list line (e.g.
 * `- Before: \`/tmp/.../before.png\``, `Before: /tmp/.../before.png`, `[shot](out/a.png)`,
 * or `Here: ![shot](out/a.png)`), skipping web/data URLs.
 */
export function extractLineImageRefs(line: string): { alt: string; src: string }[] {
  if (!IMAGE_EXT_ANY_RE.test(line) && !line.includes("![")) return [];
  const hits: { index: number; alt: string; src: string }[] = [];
  const seenSrc = new Set<string>();
  const push = (index: number, rawSrc: string, explicitAlt?: string) => {
    let src = rawSrc.trim().replace(/^<|>$/g, "").replace(/\\+$/, "");
    if (!src || src.startsWith("//") || SKIP_SCHEME_RE.test(src)) return;
    if (src.includes("://") && !/^file:\/\//i.test(src)) return;
    if (!IMAGE_EXT_RE.test(src)) return;
    if (seenSrc.has(src)) return;
    seenSrc.add(src);
    const alt = (explicitAlt && explicitAlt.trim()) || linePrefixLabel(line, index) || src.split("/").pop() || "";
    hits.push({ index, alt, src });
  };

  for (const m of line.matchAll(PICTURE_GLOBAL)) {
    const dest = m[2]!;
    push(m.index ?? 0, dest.startsWith("<") ? dest.slice(1, -1) : unescape(dest), unescape(m[1]!));
  }
  for (const m of line.matchAll(LINK_IMAGE_RE)) {
    const dest = m[2]!;
    push(m.index ?? 0, dest.startsWith("<") ? dest.slice(1, -1) : unescape(dest), unescape(m[1]!));
  }
  for (const m of line.matchAll(FILE_URI_IMAGE_RE)) {
    push(m.index ?? 0, m[0]!);
  }
  for (const m of line.matchAll(QUOTED_IMAGE_RE)) {
    push(m.index ?? 0, m[2]!);
  }
  for (const m of line.matchAll(BARE_IMAGE_RE)) {
    const tok = m[1]!;
    const idx = m.index ?? 0;
    const prefix = line.slice(Math.max(0, idx - 12), idx + (m[0]!.length - tok.length));
    if (/:\/\/\S*$/.test(prefix)) continue;
    push(idx, tok);
  }

  hits.sort((a, b) => a.index - b.index);
  return hits.map(({ alt, src }) => ({ alt, src }));
}

/**
 * The pictures of a line that holds nothing else (`agentctl show --inline` prints one a line),
 * in order, each with its words and destination; null for any other line.
 */
export function pictureLine(line: string): { alt: string; src: string }[] | null {
  const s = line.trim();
  if (!s.startsWith("![")) return null;
  const out: { alt: string; src: string }[] = [];
  let i = 0;
  while (i < s.length) {
    PICTURE.lastIndex = i;
    const m = PICTURE.exec(s);
    if (!m) return null;
    const dest = m[2]!;
    out.push({ alt: unescape(m[1]!), src: dest.startsWith("<") ? dest.slice(1, -1) : unescape(dest) });
    i = PICTURE.lastIndex;
    while (s[i] === " " || s[i] === "\t") i++;
  }
  return out;
}

const OPEN_RE = /^([ \t]*)(`{3,}|~{3,})(.*)$/;
const LIST_RE = /^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+|$)/;
const COLON_CONTAINER_OPEN_RE = /^ {0,3}(:{3,})[ \t]*(note|tip|important|warning|caution|insight|steps|tabs|tab|details|columns|column|cards|card|stats|tree)(?:[ \t]+.*)?$/i;
const COLON_ANY_OPEN_RE = /^ {0,3}(:{3,})[ \t]*[a-z][a-z0-9_-]*(?:[ \t]+.*)?$/i;
const COLON_CLOSE_RE = /^ {0,3}(:{3,})[ \t]*$/;

/** Scans ahead to find the matching closing `:::` index for an omp container, or -1 if unclosed. */
function findColonContainerClose(lines: string[], startIdx: number, outerLen: number): number {
  const stack = [outerLen];
  let innerFence: { char: string; len: number } | null = null;
  for (let i = startIdx + 1; i < lines.length; i++) {
    const l = lines[i]!;
    if (innerFence) {
      const close = /^([ \t]*)(`+|~+)[ \t]*$/.exec(l);
      if (close && close[2]![0] === innerFence.char && close[2]!.length >= innerFence.len) innerFence = null;
      continue;
    }
    const fm = OPEN_RE.exec(l);
    if (fm && !(fm[2]![0] === "`" && fm[3]!.includes("`"))) {
      innerFence = { char: fm[2]![0]!, len: fm[2]!.length };
      continue;
    }
    const cm = COLON_CLOSE_RE.exec(l);
    if (cm) {
      const len = cm[1]!.length;
      if (stack.length > 1) {
        if (len >= stack[0]! && len > stack[stack.length - 1]!) return i;
        if (len >= stack[stack.length - 1]!) stack.pop();
        continue;
      }
      if (len >= stack[0]!) return i;
      continue;
    }
    const nested = COLON_ANY_OPEN_RE.exec(l);
    if (nested) stack.push(nested[1]!.length);
  }
  return -1;
}

function width(ws: string): number {
  let n = 0;
  for (const c of ws) n += c === "\t" ? 4 - (n % 4) : 1;
  return n;
}

/** Removes up to `n` columns of leading whitespace. */
function dedent(line: string, n: number): string {
  let col = 0;
  let i = 0;
  while (i < line.length && col < n && (line[i] === " " || line[i] === "\t")) {
    col += line[i] === "\t" ? 4 - (col % 4) : 1;
    i++;
  }
  return line.slice(i);
}

function langOf(info: string): string | null {
  const w = info.trim().split(/\s+/)[0] ?? "";
  const lang = w.replace(/^\{\.?/, "").replace(/[{}].*$/, "");
  return lang ? lang : null;
}

/**
 * Splits markdown into prose and fenced blocks, in order. A fence that isn't
 * closed by the end of `text` is `open` while `streaming` (afterwards it
 * runs to the end, as in CommonMark). With `picture`, a line of nothing but
 * pictures whose files it all finds is an image block per picture; the last
 * line of a streaming answer waits (it can still grow).
 */
export function splitBlocks(
  text: string,
  streaming: boolean,
  picture?: PictureOf,
  opts?: { inlineRefs?: boolean },
): RawBlock[] {
  const out: RawBlock[] = [];
  let md: string[] = [];
  let fence: { char: string; len: number; indent: number; lang: string | null; lines: string[] } | null = null;
  // List context: the content column of the current list item, so an indented fence inside it counts.
  let listCol = -1;
  let inlineRefCount = 0;
  const allowInlineRefs = Boolean(opts?.inlineRefs);

  const flushMd = () => {
    while (md.length && !md[0]!.trim()) md.shift();
    while (md.length && !md[md.length - 1]!.trim()) md.pop();
    if (md.length) out.push({ type: "markdown", text: md.join("\n") });
    md = [];
  };
  const emitFence = (open: boolean) => {
    const f = fence!;
    const code = f.lines.join("\n");
    if (f.lang?.toLowerCase() === "mermaid") out.push({ type: "mermaid", source: code, open });
    else out.push({ type: "code", lang: f.lang, code, open });
    fence = null;
  };

  const lines = text.split(/\r?\n/);
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n]!;
    if (fence) {
      const f: { char: string; len: number; indent: number } = fence;
      const close = /^([ \t]*)(`+|~+)[ \t]*$/.exec(line);
      if (close && close[2]![0] === f.char && close[2]!.length >= f.len && width(close[1]!) <= f.indent + 3) {
        emitFence(false);
        continue;
      }
      fence.lines.push(dedent(line, f.indent));
      continue;
    }
    // Keep omp colon-fenced callouts & steps intact inside one markdown block so embedded
    // code fences never shatter the card or leave an orphan closing `:::` underneath.
    const cmOpen = COLON_CONTAINER_OPEN_RE.exec(line);
    if (cmOpen) {
      const closeIdx = findColonContainerClose(lines, n, cmOpen[1]!.length);
      if (closeIdx >= 0) {
        for (let j = n; j <= closeIdx; j++) md.push(lines[j]!);
        n = closeIdx;
        listCol = -1;
        continue;
      }
      if (streaming) {
        for (let j = n; j < lines.length; j++) md.push(lines[j]!);
        break;
      }
    }
    const m = OPEN_RE.exec(line);
    if (m) {
      const indent = width(m[1]!);
      const marker = m[2]!;
      const info = m[3]!;
      const valid = !(marker[0] === "`" && info.includes("`"));
      const placed = indent <= 3 || (listCol >= 0 && indent >= listCol && indent <= listCol + 3);
      if (valid && placed) {
        flushMd();
        fence = { char: marker[0]!, len: marker.length, indent, lang: langOf(info), lines: [] };
        continue;
      }
    }
    const lineIndent = width(/^[ \t]*/.exec(line)![0]);
    const placed = lineIndent <= 3 || (listCol >= 0 && lineIndent >= listCol && lineIndent <= listCol + 3);
    const canResolveLine = Boolean(picture && placed && !(streaming && n === lines.length - 1));
    if (canResolveLine && line.includes("![")) {
      const refs = pictureLine(line);
      const files = refs?.map((r) => picture!(r.src));
      if (refs && files?.every(Boolean)) {
        flushMd();
        refs.forEach((r, k) => out.push({ type: "image", alt: r.alt, src: r.src, ...files[k]! }));
        continue;
      }
    }
    md.push(line);
    const li = LIST_RE.exec(line);
    if (li) listCol = width(li[1]!) + li[2]!.length + Math.max(1, width(li[3]!));
    else if (line.trim() && lineIndent === 0) listCol = -1;

    // Prose/bullet lines mentioning existing local image paths (e.g. `- Before: `/tmp/.../a.png``):
    // keep the labeled prose line intact and render the verified image(s) immediately underneath.
    if (allowInlineRefs && canResolveLine && inlineRefCount < MAX_INLINE_REF_IMAGES) {
      const refs = extractLineImageRefs(line);
      if (refs.length) {
        const resolved: { alt: string; src: string; path: string; size: ImageSize | null }[] = [];
        const seenPaths = new Set<string>();
        for (const r of refs) {
          if (inlineRefCount + resolved.length >= MAX_INLINE_REF_IMAGES) break;
          const file = picture!(r.src);
          if (!file || seenPaths.has(file.path)) continue;
          seenPaths.add(file.path);
          resolved.push({ alt: r.alt, src: r.src, ...file });
        }
        if (resolved.length) {
          flushMd();
          for (const img of resolved) {
            out.push({ type: "image", ...img });
            inlineRefCount++;
          }
        }
      }
    }
  }
  if (fence) emitFence(streaming);
  flushMd();
  return out;
}
