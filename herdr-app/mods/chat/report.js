// Readable formatting, severity detection, and clean block/word-boundary folding
// for inter-agent `hc send` reports (`<hc from="...">...</hc>`).
//
// Zero toolkit imports and zero regex lookbehinds so it runs identically in
// GPUI QuickJS and Node unit tests.

const CACHE_MAX = 128;
const CACHE_MAX_LEN = 32_768;
const FORMAT_CACHE = new Map();

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const COLON_OPEN_RE = /^ {0,3}(:{3,})[ \t]*([A-Za-z][A-Za-z0-9_-]*)(?:[ \t]+(.*?))?[ \t]*$/;
const COLON_CLOSE_RE = /^ {0,3}(:{3,})[ \t]*$/;
const HEADING_RE = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const QUOTE_RE = /^ {0,3}>/;
const LIST_RE = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+/;
const HR_RE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/;

const ABBREVIATIONS = new Set([
  "e.g", "i.e", "vs", "etc", "incl", "approx", "fig", "no", "ref",
  "dept", "est", "dr", "mr", "mrs", "ms", "st", "jr", "sr", "cf",
  "viz", "al", "vol", "rev", "ver", "min", "max",
]);

const SEVERITY_LEAD_RE = /^(CRITICAL|BLOCKER|HIGH|MEDIUM|LOW|P[0-3])(?=$|[\s:—–,.;-])/i;
const SEVERITY_CAPS_RE = /^(CRITICAL|BLOCKER|HIGH|MEDIUM|LOW|P[0-3])(?=$|[\s:—–,.;-])/;
const SEVERITY_COLON_RE = /^(Critical|Blocker|High|Medium|Low)(?=:)/;

const FILE_REF_RE = /(?:[A-Za-z0-9_./-]+\.[A-Za-z]{1,6}:\d+|(?:^|[\s(]):\d+(?:[-–]\d+)?\b|[A-Za-z0-9_-]+\/[A-Za-z0-9_./-]+\.[A-Za-z]{1,6})/;
const FILE_REF_GLOBAL_RE = /(?:[A-Za-z0-9_./-]+\.[A-Za-z]{1,6}:\d+|(?:^|[\s(]):\d+(?:[-–]\d+)?\b|[A-Za-z0-9_-]+\/[A-Za-z0-9_./-]+\.[A-Za-z]{1,6})/g;

const NEW_TOPIC_START_RE = /^(?:(?:[A-Za-z0-9_./-]+\.[A-Za-z]{1,6}|[a-z0-9_-]+\/[A-Za-z0-9_./-]+|[a-z][a-z0-9-]{2,}):\d+|:\d+|--[a-z][a-z0-9-]*\b|[a-z]+_[a-z0-9_]+\b|[a-z]+[A-Z][A-Za-z0-9]*\b|(?:CRITICAL|BLOCKER|HIGH|MEDIUM|LOW|P[0-3])\b)/;

const CONTINUATION_START_RE = /^(?:For\b|It\b|Its\b|This\b|That\b|These\b|Those\b|They\b|Their\b|Also\b|However\b|Otherwise\b|Still\b|Instead\b|Then\b|Here\b|Yet\b|So\b|Require\b|Keep\b|Use only\b|Use\b|Review actual\b|Guard\b|Preflight\b|Test\b|Recheck\b|Limit\b|Set false\b|Scope\b|Treat\b|Preserve\b|Stream-copy\b|Cache\b|Only delete\b|Reject\b|Validate\b|Bound\b|Add a\b|Distinguish\b|Check types\b|Check\b|Enforce\b|Never claim\b|Avoid\b)/;

const SIGNOFF_RE = /^(?:More findings to follow|Full report to follow|Review complete|Finishing\b|Checking remaining\b|Reviewing\b|Still\b|No configs changed|No edits\b|Waiting\b|Please reply\b|Please avoid\b|I['’]ll continue\b|I will continue\b|Next:)/i;

const REPORT_HEADLINE_RE = /^(?:(?:CRITICAL|BLOCKER|HIGH|MEDIUM|LOW|P[0-3])\b|(?:Initial|Final|Early|Phase\s+\d|Read-only|Audit|Review|Confirmed\b|High\b|Medium\b|Critical\b|Image lifecycle\b|Jarvis take:|Coordination\b))/;

function lruSet(map, key, val) {
  map.delete(key);
  map.set(key, val);
  if (map.size > CACHE_MAX) map.delete(map.keys().next().value);
}

/**
 * Restores accidental literal `\n` escapes in single-line `hc send` messages
 * (e.g. bash single-quoted `'a;\nb'`), skipping backtick spans, `\\n`, and paths like `C:\new`.
 * @param {string} text
 * @returns {string}
 */
export function unescapeLiteralNewlines(text) {
  const s = String(text ?? "");
  if (!s || s.includes("\n") || !s.includes("\\n")) return s;
  let ticks = 0;
  let hasIntent = false;
  const positions = [];
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "`") {
      let run = 1;
      while (i + run < s.length && s[i + run] === "`") run++;
      if (ticks === 0) ticks = run;
      else if (ticks === run) ticks = 0;
      i += run - 1;
      continue;
    }
    if (ticks !== 0) continue;
    if (ch === "\\" && s[i + 1] === "n") {
      const prev = i > 0 ? s[i - 1] : "";
      // Skip escaped `\\n` and Windows drive paths like `C:\new`.
      if (prev === "\\") { i++; continue; }
      const next = i + 2 < s.length ? s[i + 2] : "";
      if (prev === ":" && i >= 2 && /[A-Za-z]/.test(s[i - 2]) && /[a-z]/.test(next)) {
        i++;
        continue;
      }
      const rest = s.slice(i + 2);
      const isDouble = rest.startsWith("\\n");
      const nextIsBlock = /^(?:#{1,6}[ \t]|[-*+][ \t]|\d{1,9}[.)][ \t]|>[ \t])/.test(rest);
      const prevIsPunct = /[.;:!?)\]]/.test(prev) && Boolean(next) && /[A-Za-z0-9#\-*+([\s]/.test(next);
      if (isDouble || nextIsBlock || prevIsPunct) hasIntent = true;
      positions.push(i);
      i++;
    }
  }
  if (!hasIntent || !positions.length) return s;
  let out = "";
  let at = 0;
  for (const pos of positions) {
    out += s.slice(at, pos) + "\n";
    at = pos + 2;
  }
  return out + s.slice(at);
}

/**
 * Code-aware sentence splitter that preserves file extensions (`SKILL.md:19`),
 * version numbers (`6.3`, `1.5`), property chains (`Changes.link`), parenthesized
 * citations (`(a.ts:1; b.ts:2)`), backticks, and common abbreviations (`e.g.`).
 * @param {string} text
 * @returns {string[]}
 */
export function splitSentences(text) {
  const s = String(text ?? "").trim();
  if (!s) return [];
  const out = [];
  let start = 0;
  let ticks = 0;
  let parens = 0;
  let brackets = 0;
  let smartQuotes = 0;

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "`") {
      let run = 1;
      while (i + run < s.length && s[i + run] === "`") run++;
      if (ticks === 0) ticks = run;
      else if (ticks === run) ticks = 0;
      i += run - 1;
      continue;
    }
    if (ticks !== 0) continue;
    if (ch === "(") { parens++; continue; }
    if (ch === ")") { if (parens > 0) parens--; continue; }
    if (ch === "[") { brackets++; continue; }
    if (ch === "]") { if (brackets > 0) brackets--; continue; }
    if (ch === "\u201c") { smartQuotes++; continue; }
    if (ch === "\u201d") { if (smartQuotes > 0) smartQuotes--; continue; }
    if (parens > 0 || brackets > 0 || smartQuotes > 0) continue;

    if (ch !== "." && ch !== "!" && ch !== "?") continue;
    // Skip ellipses (`...`) or punctuation not followed by whitespace + content.
    if (ch === "." && ((i > 0 && s[i - 1] === ".") || s[i + 1] === ".")) continue;
    let j = i + 1;
    // Allow closing quote immediately after sentence punctuation (`foo." Bar`).
    while (j < s.length && (s[j] === '"' || s[j] === "'" || s[j] === "\u201d" || s[j] === ")")) j++;
    if (j >= s.length || (s[j] !== " " && s[j] !== "\t")) continue;
    let nextStart = j;
    while (nextStart < s.length && (s[nextStart] === " " || s[nextStart] === "\t")) nextStart++;
    if (nextStart >= s.length) continue;

    if (ch === ".") {
      const prevChar = i > 0 ? s[i - 1] : "";
      if (!/[A-Za-z0-9)\]":'\u201d`]/.test(prevChar)) continue;
      const before = s.slice(start, i);
      // Do not split after a bare ordinal marker at the start of a sentence (`1. Foo`).
      if (/^\d{1,3}$/.test(before.trim())) continue;
      // Extract trailing dotted word (handles `e.g`, `i.e`, `vs`, `etc`, `U.S`).
      const tail = /([A-Za-z]+(?:\.[A-Za-z]+)*)$/.exec(before)?.[1] ?? "";
      if (tail) {
        const lower = tail.toLowerCase();
        if (ABBREVIATIONS.has(lower)) continue;
        // Single-letter initial like `A.` or `U.S.`
        if (tail.length === 1 || /^[A-Za-z](?:\.[A-Za-z])+$/.test(tail)) continue;
      }
    }

    const piece = s.slice(start, j).trim();
    if (piece) out.push(piece);
    start = nextStart;
    i = nextStart - 1;
  }

  const tail = s.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

/**
 * Lookbehind-free inline sequential item parser for:
 * - `(1) ... (2) ...`
 * - `1) ... 2) ...`
 * - `01 PASS ... 02 HOLD ...`
 * @param {string} para
 * @returns {{ intro: string, items: Array<{ marker: string, body: string }>, kind: string } | null}
 */
function extractInlineNumbered(para) {
  const scan = (re, kind) => {
    const matches = [];
    let m;
    while ((m = re.exec(para)) !== null) {
      const leadLen = m[1].length;
      const pos = m.index + leadLen;
      const before = para.slice(0, pos);
      const ticks = (before.match(/`/g) ?? []).length;
      if (ticks % 2 === 1) continue;
      let depth = 0;
      for (let k = 0; k < before.length; k++) {
        if (before[k] === "(") depth++;
        else if (before[k] === ")" && depth > 0) depth--;
      }
      if (depth > 0) continue;
      const num = parseInt(m[2], 10);
      if (!Number.isFinite(num)) continue;
      matches.push({ index: pos, end: m.index + m[0].length, num, raw: m[2] });
    }
    if (matches.length < 2) return null;
    const firstOne = matches.findIndex((x) => x.num === 1);
    if (firstOne < 0) return null;
    const seq = [matches[firstOne]];
    for (let i = firstOne + 1; i < matches.length; i++) {
      if (matches[i].num === seq[seq.length - 1].num + 1) seq.push(matches[i]);
    }
    if (seq.length < 2) return null;
    const intro = para.slice(0, seq[0].index).trim();
    const items = seq.map((cur, idx) => {
      const end = idx + 1 < seq.length ? seq[idx + 1].index : para.length;
      return { marker: kind === "zero" ? cur.raw : `${cur.num}.`, body: para.slice(cur.end, end).trim() };
    }).filter((x) => x.body);
    if (items.length < 2) return null;
    return { intro, items, kind };
  };

  return (
    scan(/(^|[\s.;:])(0[1-9]|[1-9]\d)[ \t]+(?=(?:PASS|FAIL|HOLD|SKIP|WARN|OK|BLOCKED|TODO|DONE)\b)/g, "zero")
    || scan(/(^|[\s.;:])\((\d{1,2})\)[ \t]+/g, "paren")
    || scan(/(^|[\s.;:])(\d{1,2})\)[ \t]+/g, "rparen")
  );
}

/**
 * Formats a short lead label (`HIGH Android:`, `CRITICAL docs safety:`, `Jarvis take:`)
 * with bold emphasis without altering the underlying text words.
 * @param {string} sentence
 * @returns {string}
 */
function emphasizeLead(sentence) {
  const s = sentence.trim();
  if (!s || s.startsWith("**") || s.startsWith("#")) return s;
  // 1. Severity-led label before `: ` (allows `Claude/Codex` without file extensions; avoids eating `file:40-41`).
  if (SEVERITY_LEAD_RE.test(s)) {
    const sevColon = /^((?:CRITICAL|BLOCKER|HIGH|MEDIUM|LOW|P[0-3])[^`\n]{0,55}:)[ \t]+(.+)$/i.exec(s);
    if (sevColon && !FILE_REF_RE.test(sevColon[1]) && !/:\d/.test(sevColon[1])) {
      return `**${sevColon[1]}** ${sevColon[2]}`;
    }
    // Severity + short topic immediately followed by a file/ref (`HIGH key risk missions:40–41...`)
    const sevTopic = /^((?:CRITICAL|BLOCKER|HIGH|MEDIUM|LOW|P[0-3])(?:[ \t]+[A-Za-z][A-Za-z0-9 _&-]{0,28})?)[ \t]+((?:[A-Za-z0-9_./-]+:\d+|[a-z0-9_-]+\/[A-Za-z0-9_./-]+)[\s\S]+)$/.exec(s);
    if (sevTopic) {
      return `**${sevTopic[1]}** ${sevTopic[2]}`;
    }
  }
  // 2. Short `Label:` prefix (<= 55 chars, not a URL or file path).
  const colon = /^([^:`\n]{3,55}:)[ \t]+(.+)$/.exec(s);
  if (colon) {
    const label = colon[1];
    if (!/https?:$/i.test(label) && !FILE_REF_RE.test(label) && !/\.[a-z]{1,5}/i.test(label)) {
      return `**${label}** ${colon[2]}`;
    }
  }
  // 3. Short standalone headline without file refs (`HIGH privacy & permissions.`, `Image lifecycle High.`).
  if (s.length <= 95 && !FILE_REF_RE.test(s) && REPORT_HEADLINE_RE.test(s)) {
    return `**${s}**`;
  }
  // 4. `Intro — SEVERITY/topic` prefix up to the em-dash if short.
  const dash = /^([^—\n]{4,45})[ \t]+—[ \t]+(.+)$/.exec(s);
  if (dash && REPORT_HEADLINE_RE.test(dash[1])) {
    return `**${dash[1]}** — ${dash[2]}`;
  }
  return s;
}

/**
 * Groups sentences of a technical finding section into clean bullet points,
 * keeping tightly related follow-up sentences attached to their finding.
 * @param {string[]} sentences
 * @returns {string[]}
 */
function groupFindingBullets(sentences) {
  const bullets = [];
  for (const s of sentences) {
    if (!bullets.length) {
      bullets.push({ text: s, count: 1 });
      continue;
    }
    const prev = bullets[bullets.length - 1];
    const combinedLen = prev.text.length + 1 + s.length;
    const startsNewTopic = NEW_TOPIC_START_RE.test(s);
    const isContinuation = !startsNewTopic && (
      (CONTINUATION_START_RE.test(s) && prev.count < 2 && combinedLen <= 340)
      || (s.length <= 45 && prev.count < 2 && combinedLen <= 300)
    );
    if (isContinuation) {
      prev.text += " " + s;
      prev.count += 1;
    } else {
      bullets.push({ text: s, count: 1 });
    }
  }
  return bullets.map((b) => b.text);
}

/**
 * Formats one section (lead + detail sentences) of a technical report.
 * @param {string[]} sentences
 * @returns {string}
 */
function formatFindingsSection(sentences) {
  if (sentences.length <= 2) {
    const [first, ...rest] = sentences;
    return [emphasizeLead(first), ...rest].join(" ");
  }
  let lead = null;
  let body = sentences.slice();
  let signoff = null;

  if (body.length >= 3 && SIGNOFF_RE.test(body[body.length - 1]) && body[body.length - 1].length <= 100) {
    signoff = body.pop();
  }

  // Pull the first sentence out as a headline/lead paragraph when it introduces the section.
  if (body.length >= 3 && (REPORT_HEADLINE_RE.test(body[0]) || /^[^:`\n]{3,45}:[ \t]+/.test(body[0]))) {
    lead = emphasizeLead(body.shift());
  }

  const bullets = groupFindingBullets(body);
  const parts = [];
  if (lead) parts.push(lead);
  if (bullets.length >= 2) {
    parts.push(bullets.map((b) => `- ${b}`).join("\n"));
  } else if (bullets.length === 1) {
    parts.push(bullets[0]);
  }
  if (signoff) parts.push(signoff);
  return parts.join("\n\n");
}

/**
 * Formats a long narrative/conversational paragraph into readable 2-3 sentence paragraphs.
 * @param {string[]} sentences
 * @returns {string}
 */
function formatNarrativeParagraphs(sentences) {
  if (sentences.length <= 3) return sentences.join(" ");
  const paras = [];
  let cur = [];
  let curLen = 0;
  for (let i = 0; i < sentences.length; i++) {
    const s = sentences[i];
    const remaining = sentences.length - 1 - i;
    if (cur.length >= 2 && (curLen + s.length > 310 || cur.length >= 3) && remaining >= 1) {
      paras.push(cur.join(" "));
      cur = [s];
      curLen = s.length;
    } else {
      cur.push(s);
      curLen += (curLen ? 1 : 0) + s.length;
    }
  }
  if (cur.length) paras.push(cur.join(" "));
  return paras.join("\n\n");
}

/**
 * Detects whether a long flat paragraph is a technical/findings report (bullets + lead)
 * rather than narrative prose (clean paragraph breaks).
 * @param {string} para
 * @param {string[]} sentences
 * @returns {boolean}
 */
function isFindingsParagraph(para, sentences) {
  if (SEVERITY_CAPS_RE.test(para)) return true;
  const fileRefs = (para.match(FILE_REF_GLOBAL_RE) ?? []).length;
  if (fileRefs >= 2) return true;
  if (/\b(?:CRITICAL|BLOCKER|HIGH|MEDIUM|LOW)\b/.test(para) && (fileRefs >= 1 || /:\s/.test(para))) return true;
  let labeled = 0;
  for (const s of sentences) {
    if (/^[A-Za-z][A-Za-z0-9 _/-]{1,36}:[ \t]+/.test(s) && !/^https?:/i.test(s)) labeled++;
  }
  if (labeled >= 2) return true;
  if (REPORT_HEADLINE_RE.test(para) && sentences.length >= 4) return true;
  return false;
}

/**
 * Formats one plain-prose paragraph if it is a dense wall of text; returns short/normal
 * paragraphs unchanged.
 * @param {string} para
 * @returns {string}
 */
function formatDenseParagraph(para) {
  const trimmed = para.trim();
  if (trimmed.length < 60) return para;

  // 1. Inline numbered checklist / items (`01 PASS ... 02 PASS ...`, `(1) ... (2) ...`, `1) ... 2) ...`)
  const inlineNum = extractInlineNumbered(trimmed);
  if (inlineNum) {
    const lines = inlineNum.items.map((it) => (inlineNum.kind === "zero" ? `- **${it.marker}** ${it.body}` : `${it.marker} ${it.body}`));
    return inlineNum.intro ? `${emphasizeLead(inlineNum.intro)}\n\n${lines.join("\n")}` : lines.join("\n");
  }

  if (trimmed.length < 180) return para;

  const sentences = splitSentences(trimmed);
  if (sentences.length < 3) return para;

  // 2. Multi-severity sections packed into one line (`CRITICAL ... HIGH ... MEDIUM ...`)
  const sections = [];
  for (const s of sentences) {
    const startsSev = SEVERITY_CAPS_RE.test(s) || SEVERITY_COLON_RE.test(s);
    if (startsSev && sections.length > 0) {
      sections.push([s]);
    } else if (!sections.length) {
      sections.push([s]);
    } else {
      sections[sections.length - 1].push(s);
    }
  }
  if (sections.length >= 2) {
    return sections.map((sec) => formatFindingsSection(sec)).join("\n\n");
  }

  // 3. Single dense paragraph: reflow findings reports (>= 280 chars & >= 4 sentences, or >= 340 chars)
  // and long narrative walls (>= 380 chars & >= 4 sentences).
  if (trimmed.length < 280) return para;
  if (isFindingsParagraph(trimmed, sentences) && (trimmed.length >= 340 || sentences.length >= 4)) {
    return formatFindingsSection(sentences);
  }
  if (trimmed.length >= 380 && sentences.length >= 4) {
    return formatNarrativeParagraphs(sentences);
  }
  return para;
}

/**
 * Normalizes and structures dense inter-agent `hc send` report text into readable
 * Markdown while preserving already-formatted Markdown blocks (headings, lists, tables,
 * code fences, blockquotes, colon blocks) untouched.
 * @param {string} rawText
 * @returns {{ text: string, changed: boolean }}
 */
export function formatReportText(rawText) {
  const raw = String(rawText ?? "");
  if (!raw.trim()) return { text: raw, changed: false };
  if (raw.length <= CACHE_MAX_LEN) {
    const hit = FORMAT_CACHE.get(raw);
    if (hit) {
      FORMAT_CACHE.delete(raw);
      FORMAT_CACHE.set(raw, hit);
      return hit;
    }
  }

  const rawNorm = raw.replace(/\r\n?/g, "\n");
  const normalized = unescapeLiteralNewlines(rawNorm);
  const lines = normalized.split("\n");
  const out = [];
  let proseBuf = [];
  let fence = null;
  let colonDepth = 0;

  const flushProse = () => {
    if (!proseBuf.length) return;
    // Preserve intentional multi-line prose when every line is reasonable; only reflow
    // individual ultra-long lines or a single dense line.
    if (proseBuf.length === 1) {
      out.push(formatDenseParagraph(proseBuf[0]));
    } else {
      const processed = proseBuf.map((l) => {
        const t = l.trim();
        if (t.length >= 340) return formatDenseParagraph(l);
        if (t.length >= 60 && extractInlineNumbered(t)) return formatDenseParagraph(l);
        return l;
      });
      // Insert a blank line before an expanded list/checklist that follows a plain label line (`P0 checklist`).
      const joined = [];
      for (let k = 0; k < processed.length; k++) {
        const cur = processed[k];
        if (k > 0 && cur.includes("\n") && !processed[k - 1].includes("\n") && processed[k - 1].trim()) {
          joined.push("");
        }
        joined.push(cur);
      }
      out.push(joined.join("\n"));
    }
    proseBuf = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Inside fenced code block
    if (fence) {
      out.push(line);
      const fm = FENCE_RE.exec(line);
      if (fm && fm[1][0] === fence[0] && fm[1].length >= fence.length && !fm[2].trim()) fence = null;
      continue;
    }
    // Inside OMP colon-fenced block (`:::tabs`, `:::steps`, etc.)
    if (colonDepth > 0) {
      out.push(line);
      if (COLON_OPEN_RE.test(line)) colonDepth++;
      else if (COLON_CLOSE_RE.test(line)) colonDepth--;
      continue;
    }

    const fm = FENCE_RE.exec(line);
    if (fm && !(fm[1][0] === "`" && fm[2].includes("`"))) {
      flushProse();
      fence = fm[1];
      out.push(line);
      continue;
    }
    if (COLON_OPEN_RE.test(line)) {
      flushProse();
      colonDepth = 1;
      out.push(line);
      continue;
    }
    if (!line.trim()) {
      flushProse();
      out.push(line);
      continue;
    }
    // Preserve existing Markdown block structures verbatim.
    const isTable = line.includes("|") && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1]);
    if (
      HEADING_RE.test(line)
      || QUOTE_RE.test(line)
      || LIST_RE.test(line)
      || HR_RE.test(line)
      || /^(?: {4}|\t)/.test(line)
      || isTable
      || (out.length > 0 && out[out.length - 1].includes("|") && line.includes("|"))
    ) {
      flushProse();
      out.push(line);
      continue;
    }
    proseBuf.push(line);
  }
  flushProse();

  const text = out.join("\n");
  const res = { text, changed: text !== rawNorm };
  if (raw.length <= CACHE_MAX_LEN) lruSet(FORMAT_CACHE, raw, res);
  return res;
}

/**
 * Returns the leading severity level of a report (`"critical" | "high" | null`)
 * for subtle card accent styling.
 * @param {string} text
 * @returns {"critical" | "high" | null}
 */
export function reportSeverity(text) {
  const s = String(text ?? "").trimStart();
  const m = /^(?:\*\*)?(CRITICAL|BLOCKER|HIGH|P0|P1)\b/.exec(s);
  if (m) {
    const tag = m[1];
    if (tag === "CRITICAL" || tag === "BLOCKER" || tag === "P0") return "critical";
    if (tag === "HIGH" || tag === "P1") return "high";
  }
  // Also catch `Initial read-only review — CRITICAL/HIGH ...` in the opening clause.
  const lead = /^[^.\n]{0,60}[—–-]\s*(CRITICAL|BLOCKER|HIGH|P0|P1)\b/.exec(s);
  if (lead) {
    const tag = lead[1];
    if (tag === "CRITICAL" || tag === "BLOCKER" || tag === "P0") return "critical";
    if (tag === "HIGH" || tag === "P1") return "high";
  }
  return null;
}

/**
 * Trims a single long line at a clean word boundary (never inside a word or markdown link).
 * @param {string} line
 * @param {number} limit
 * @returns {string}
 */
function snapWordBoundary(line, limit) {
  if (line.length <= limit) return line;
  let cut = limit;
  // Back up out of an incomplete Markdown link `[...](...)` if needed.
  const slice = line.slice(0, cut);
  const openBracket = slice.lastIndexOf("[");
  const closeParen = slice.lastIndexOf(")");
  if (openBracket >= 0 && openBracket > closeParen && openBracket > limit * 0.4) {
    cut = openBracket;
  }
  const space = line.lastIndexOf(" ", cut);
  if (space >= Math.floor(limit * 0.55)) cut = space;
  return line.slice(0, cut).replace(/[,;:\s-]+$/, "");
}

/**
 * Folds a formatted report cleanly at block/line/word boundaries (never chopping mid-word
 * or leaving unclosed code fences) and computes an honest header badge + expand label.
 *
 * @param {string} displayText
 * @param {{ maxLines?: number, maxChars?: number }} [opts]
 * @returns {{ long: boolean, preview: string, badge: string, moreLabel: string }}
 */
export function foldReport(displayText, { maxLines = 10, maxChars = 900 } = {}) {
  const text = String(displayText ?? "");
  const lines = text.split("\n");
  const nonEmptyLines = lines.filter((l) => l.trim().length > 0);

  let totalBullets = 0;
  let fence = null;
  for (const l of lines) {
    const fm = FENCE_RE.exec(l);
    if (fence) {
      if (fm && fm[1][0] === fence[0] && fm[1].length >= fence.length && !fm[2].trim()) fence = null;
      continue;
    }
    if (fm && !(fm[1][0] === "`" && fm[2].includes("`"))) { fence = fm[1]; continue; }
    if (LIST_RE.test(l)) totalBullets++;
  }

  // Only fold when genuinely long enough that hiding the tail is worthwhile.
  if (nonEmptyLines.length <= maxLines + 1 && text.length <= maxChars + 220) {
    return { long: false, preview: text, badge: "", moreLabel: "Show all" };
  }

  const kept = [];
  let keptNonEmpty = 0;
  let keptChars = 0;
  let keptBullets = 0;
  let openFence = null;
  let truncated = false;

  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const trimmed = l.trim();
    const isList = !openFence && LIST_RE.test(l);
    const nextNonEmpty = keptNonEmpty + (trimmed ? 1 : 0);
    const nextChars = keptChars + (kept.length ? 1 : 0) + l.length;

    if (keptNonEmpty > 0 && (nextNonEmpty > maxLines || (nextChars > maxChars && keptChars >= 420))) {
      truncated = true;
      break;
    }
    if (keptNonEmpty === 0 && l.length > maxChars) {
      kept.push(snapWordBoundary(l, maxChars));
      keptNonEmpty = 1;
      keptChars = kept[0].length;
      truncated = true;
      break;
    }

    const fm = FENCE_RE.exec(l);
    if (openFence) {
      if (fm && fm[1][0] === openFence[0] && fm[1].length >= openFence.length && !fm[2].trim()) openFence = null;
    } else if (fm && !(fm[1][0] === "`" && fm[2].includes("`"))) {
      openFence = fm[1];
    }

    kept.push(l);
    if (trimmed) keptNonEmpty++;
    if (isList) keptBullets++;
    keptChars = nextChars;
  }

  if (!truncated) {
    return { long: false, preview: text, badge: "", moreLabel: "Show all" };
  }

  while (kept.length && !kept[kept.length - 1].trim()) kept.pop();
  const hiddenChars = text.length - kept.join("\n").length;
  const hiddenLines = nonEmptyLines.length - keptNonEmpty;
  if (hiddenChars < 120 && hiddenLines <= 1) {
    return { long: false, preview: text, badge: "", moreLabel: "Show all" };
  }

  if (openFence) kept.push(openFence);
  const preview = `${kept.join("\n").trimEnd()}\n\n…`;

  const hiddenBullets = totalBullets - keptBullets;
  let badge;
  let moreLabel;
  if (totalBullets >= 3 && hiddenBullets >= 1) {
    badge = `${totalBullets} points`;
    moreLabel = `Show all · ${hiddenBullets} more ${hiddenBullets === 1 ? "point" : "points"}`;
  } else if (nonEmptyLines.length >= 4 && hiddenLines >= 2) {
    badge = `${nonEmptyLines.length} lines`;
    moreLabel = `Show all · ${hiddenLines} more ${hiddenLines === 1 ? "line" : "lines"}`;
  } else {
    badge = text.length >= 1000 ? `${(text.length / 1000).toFixed(1)}k chars` : `${text.length} chars`;
    moreLabel = "Show all";
  }

  return { long: true, preview, badge, moreLabel };
}
