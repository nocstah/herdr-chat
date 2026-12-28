// Clean plain-text formatter for copying Markdown messages to chat apps
// (Telegram, WhatsApp, Signal, SMS, email) where raw Markdown headings,
// mismatched bold/italic delimiters, pipe tables, and file:// URLs paste poorly.
//
// Zero toolkit imports and zero regex lookbehinds so it runs identically in
// GPUI QuickJS, Node tests, and all browsers in O(n) time.

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*?)|[ \t]*)$/;
const SETEXT_RE = /^ {0,3}(?:={2,}|-{2,})[ \t]*$/;
const HR_RE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const QUOTE_RE = /^ {0,3}> ?(.*)$/;
const CALLOUT_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*$/i;
const LIST_ITEM_RE = /^([ \t]*)([-*+]|(\d{1,9})([.)]))[ \t]+(.*)$/;
const TASK_RE = /^\[([ xX])\][ \t]+(.*)$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/;
const REF_DEF_RE = /^ {0,3}\[([^\]]+)\]:[ \t]*<?([^\s>]+)>?(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^)]*\)))?[ \t]*$/;
const BR_TAG_RE = /^<br\s*\/?>/i;
const INLINE_HTML_TAG_RE = /^<\/?(?:b|strong|i|em|code|s|del|u|mark|sub|sup)(?:\s[^>]*)?>/i;
const AUTOLINK_RE = /^<((?:https?:\/\/|mailto:)[^\s<>]+|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})>/i;
const BARE_URL_RE = /^https?:\/\/[^\s<>()]+(?:\([^\s<>()]*\)[^\s<>()]*)*/i;
const ESCAPABLE = "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~";

const CALLOUT_LABELS = {
  note: "Note",
  tip: "Tip",
  important: "Important",
  warning: "Warning",
  caution: "Caution",
};

const ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: "\"",
  apos: "'",
  nbsp: " ",
};

function normalizeRefKey(label) {
  return label.trim().replace(/\s+/g, " ").toLowerCase();
}

function isWordChar(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (code >= 48 && code <= 57) // 0-9
    || (code >= 65 && code <= 90) // A-Z
    || (code >= 97 && code <= 122) // a-z
    || code === 95; // _
}

function isSpace(ch) {
  return !ch || ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

function indentWidth(ws) {
  let w = 0;
  for (let i = 0; i < ws.length; i++) w += ws[i] === "\t" ? 2 : 1;
  return w;
}

function isClosingFence(line, fenceChar, fenceLen) {
  let i = 0;
  while (i < line.length && i < 3 && line[i] === " ") i++;
  let run = 0;
  while (i + run < line.length && line[i + run] === fenceChar) run++;
  if (run < fenceLen) return false;
  for (let j = i + run; j < line.length; j++) {
    if (line[j] !== " " && line[j] !== "\t") return false;
  }
  return true;
}

function matchFenceOpen(line) {
  const m = FENCE_OPEN_RE.exec(line);
  if (!m) return null;
  const marker = m[1];
  const info = m[2];
  // CommonMark: backtick fence info strings cannot contain backticks (prevents misreading ```code``` as a fence).
  if (marker[0] === "`" && info.includes("`")) return null;
  return { char: marker[0], len: marker.length, info: info.trim() };
}

function parseTableRow(line) {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells = [];
  let cur = "";
  let ticks = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "\\" && i + 1 < s.length && s[i + 1] === "|" && ticks === 0) {
      cur += "|";
      i++;
      continue;
    }
    if (ch === "`") {
      let run = 1;
      while (i + run < s.length && s[i + run] === "`") run++;
      if (ticks === 0) ticks = run;
      else if (ticks === run) ticks = 0;
      cur += s.slice(i, i + run);
      i += run - 1;
      continue;
    }
    if (ch === "|" && ticks === 0) {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function isTableStart(lines, i) {
  if (i + 1 >= lines.length) return false;
  const head = lines[i];
  const sep = lines[i + 1];
  if (!head.includes("|") || (!sep.includes("|") && !/^:?-{3,}:?$/.test(sep.trim()))) return false;
  if (!TABLE_SEP_RE.test(sep)) return false;
  const hCells = parseTableRow(head);
  const sCells = parseTableRow(sep);
  return hCells.length >= 2 && hCells.length === sCells.length;
}

function decodeEntities(text) {
  if (!text.includes("&")) return text;
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (whole, body) => {
    const lower = body.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(ENTITIES, lower)) return ENTITIES[lower];
    if (lower.startsWith("#x")) {
      const cp = parseInt(lower.slice(2), 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : whole;
    }
    if (lower.startsWith("#")) {
      const cp = parseInt(lower.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : whole;
    }
    return whole;
  });
}

function sameUrlLabel(label, url) {
  const norm = (s) => s.trim().replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(/\/+$/, "").toLowerCase();
  return norm(label) === norm(url);
}

function formatLink(label, dest, isImage) {
  const cleanDest = dest.trim();
  const cleanLabel = label.trim();
  if (/^mailto:/i.test(cleanDest)) {
    const addr = cleanDest.slice(7).split("?")[0].trim();
    if (!addr) return cleanLabel;
    if (!cleanLabel || cleanLabel.toLowerCase() === addr.toLowerCase() || cleanLabel.toLowerCase() === cleanDest.toLowerCase()) {
      return addr;
    }
    return `${cleanLabel} (${addr})`;
  }
  if (/^https?:\/\//i.test(cleanDest)) {
    if (!cleanLabel || sameUrlLabel(cleanLabel, cleanDest)) return cleanDest;
    return `${cleanLabel} (${cleanDest})`;
  }
  // Local files (file://, /path, relative paths), anchors, and custom URI schemes:
  // keep only the readable label so local paths never leak into Telegram/WhatsApp.
  if (isImage) return cleanLabel;
  return cleanLabel;
}

/** Strips paired delimiter runs (`***`, `**`, `~~`, `*`, `___`, `__`, `_`) in linear O(n) time without lookbehinds. */
function stripDelimiter(text, delim, requireWordBoundary) {
  if (!text.includes(delim)) return text;
  const dlen = delim.length;
  const singleChar = dlen === 1 ? delim : "";
  let out = "";
  let i = 0;
  let noMoreCloser = false;

  const isPartOfLongerRun = (pos) => {
    if (!singleChar) return false;
    return (pos > 0 && text[pos - 1] === singleChar) || (pos + 1 < text.length && text[pos + 1] === singleChar);
  };

  while (i < text.length) {
    if (noMoreCloser) {
      out += text.slice(i);
      break;
    }
    const at = text.indexOf(delim, i);
    if (at === -1) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, at);

    const prev = at > 0 ? text[at - 1] : "";
    const next = at + dlen < text.length ? text[at + dlen] : "";
    const validOpen = !isSpace(next)
      && !isPartOfLongerRun(at)
      && (!requireWordBoundary || !isWordChar(prev));

    if (!validOpen) {
      out += delim;
      i = at + dlen;
      continue;
    }

    let search = at + dlen + 1;
    let found = -1;
    while (search < text.length) {
      const close = text.indexOf(delim, search);
      if (close === -1) break;
      const beforeClose = text[close - 1];
      const afterClose = close + dlen < text.length ? text[close + dlen] : "";
      const validClose = !isSpace(beforeClose)
        && !isPartOfLongerRun(close)
        && (!requireWordBoundary || !isWordChar(afterClose));
      if (validClose) {
        found = close;
        break;
      }
      search = close + 1;
    }

    if (found === -1) {
      // No valid closer exists anywhere to the right of `at`, so no later opener can close either.
      noMoreCloser = true;
      out += delim;
      i = at + dlen;
      continue;
    }

    out += text.slice(at + dlen, found);
    i = found + dlen;
  }
  return out;
}

/** Finds matching `]` for `[` at `open`, respecting inline backticks, escapes, and nested brackets. */
function findCloseBracket(text, open) {
  let depth = 0;
  let i = open + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let run = 1;
      while (i + run < text.length && text[i + run] === "`") run++;
      let j = i + run;
      let closed = -1;
      while (j < text.length) {
        if (text[j] === "`") {
          let r = 1;
          while (j + r < text.length && text[j + r] === "`") r++;
          if (r === run) { closed = j + r; break; }
          j += r;
          continue;
        }
        j++;
      }
      i = closed !== -1 ? closed : i + run;
      continue;
    }
    if (ch === "[") {
      depth++;
      i++;
      continue;
    }
    if (ch === "]") {
      if (depth === 0) return i;
      depth--;
      i++;
      continue;
    }
    i++;
  }
  return -1;
}

/** Parses `(...)` inline link destination starting at `openParen`, balancing nested parentheses. */
function parseInlineDestination(text, openParen) {
  let i = openParen + 1;
  while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
  if (i >= text.length) return null;

  let dest = "";
  if (text[i] === "<") {
    const endAngle = text.indexOf(">", i + 1);
    if (endAngle === -1 || text.slice(i + 1, endAngle).includes("\n")) return null;
    dest = text.slice(i + 1, endAngle);
    i = endAngle + 1;
  } else {
    let depth = 0;
    const start = i;
    while (i < text.length) {
      const ch = text[i];
      if (ch === "\\" && i + 1 < text.length) { i += 2; continue; }
      if (ch === "(") { depth++; i++; continue; }
      if (ch === ")") {
        if (depth === 0) break;
        depth--;
        i++;
        continue;
      }
      if (ch === " " || ch === "\t" || ch === "\n") break;
      i++;
    }
    dest = text.slice(start, i);
  }

  // Optional whitespace and title ("...", '...', or (...)) before closing `)`.
  while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
  if (i < text.length && (text[i] === "\"" || text[i] === "'" || text[i] === "(")) {
    const closeQuote = text[i] === "(" ? ")" : text[i];
    i++;
    while (i < text.length && text[i] !== closeQuote) {
      if (text[i] === "\\" && i + 1 < text.length) i += 2;
      else i++;
    }
    if (i >= text.length) return null;
    i++;
    while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
  }
  if (i >= text.length || text[i] !== ")") return null;
  return { dest, end: i + 1 };
}

function makeSentinel(text) {
  let s = "\uE000";
  while (text.includes(s)) s += "\uE001";
  return s;
}

/** Cleans inline Markdown in O(n) time while preserving code contents, URLs, and snake_case identifiers. */
function cleanInline(text, refs, { singleLine = false } = {}) {
  if (!text) return "";
  const sentinel = makeSentinel(text);
  const tokens = [];
  const hold = (val) => {
    const id = tokens.length;
    tokens.push(val);
    return `${sentinel}${id}${sentinel}`;
  };

  let buf = "";
  let i = 0;
  let noMoreCloseBracket = false;
  let noMoreBacktickClose = false;

  while (i < text.length) {
    const ch = text[i];

    // Inline code span (`...`)
    if (ch === "`") {
      let run = 1;
      while (i + run < text.length && text[i + run] === "`") run++;
      if (!noMoreBacktickClose) {
        let j = i + run;
        let matchAt = -1;
        let sawAnyBacktick = false;
        while (j < text.length) {
          if (text[j] === "`") {
            sawAnyBacktick = true;
            let r = 1;
            while (j + r < text.length && text[j + r] === "`") r++;
            if (r === run) { matchAt = j; break; }
            j += r;
            continue;
          }
          j++;
        }
        if (!sawAnyBacktick) noMoreBacktickClose = true;
        if (matchAt !== -1) {
          let code = text.slice(i + run, matchAt);
          if (code.length >= 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim().length > 0) {
            code = code.slice(1, -1);
          }
          buf += hold(code);
          i = matchAt + run;
          continue;
        }
      }
      buf += text.slice(i, i + run);
      i += run;
      continue;
    }

    // Backslash escape of ASCII punctuation
    if (ch === "\\" && i + 1 < text.length && ESCAPABLE.includes(text[i + 1])) {
      buf += hold(text[i + 1]);
      i += 2;
      continue;
    }

    // HTML <br>, autolinks, and inline formatting tags
    if (ch === "<") {
      const rest = text.slice(i);
      const br = BR_TAG_RE.exec(rest);
      if (br) {
        buf += singleLine ? hold(" / ") : hold("\n");
        i += br[0].length;
        continue;
      }
      const auto = AUTOLINK_RE.exec(rest);
      if (auto) {
        const raw = auto[1];
        buf += hold(/^mailto:/i.test(raw) ? raw.slice(7) : raw);
        i += auto[0].length;
        continue;
      }
      const tag = INLINE_HTML_TAG_RE.exec(rest);
      if (tag) {
        i += tag[0].length;
        continue;
      }
    }

    // Protect bare http(s) URLs so underscores/asterisks inside URLs are never stripped
    if ((ch === "h" || ch === "H") && (i === 0 || !isWordChar(text[i - 1]))) {
      const urlMatch = BARE_URL_RE.exec(text.slice(i));
      if (urlMatch) {
        let url = urlMatch[0];
        while (url.length > 0 && /[.,;:!?]$/.test(url)) url = url.slice(0, -1);
        buf += hold(url);
        i += url.length;
        continue;
      }
    }

    // Images ![alt](dest) and links [label](dest) / [label][ref]
    if ((ch === "!" && text[i + 1] === "[") || ch === "[") {
      const isImage = ch === "!";
      const open = isImage ? i + 1 : i;
      if (!noMoreCloseBracket) {
        const close = findCloseBracket(text, open);
        if (close === -1) {
          if (text.indexOf("]", open + 1) === -1) noMoreCloseBracket = true;
        } else {
          const rawLabel = text.slice(open + 1, close);
          // Inline destination: [label](dest)
          if (text[close + 1] === "(") {
            const parsed = parseInlineDestination(text, close + 1);
            if (parsed) {
              const cleanedLabel = cleanInline(rawLabel, refs, { singleLine });
              buf += hold(formatLink(cleanedLabel, parsed.dest, isImage));
              i = parsed.end;
              continue;
            }
          }
          // Reference link: [label][ref] or [label][]
          if (refs.size > 0 && text[close + 1] === "[") {
            const closeRef = text.indexOf("]", close + 2);
            if (closeRef !== -1 && !text.slice(close + 2, closeRef).includes("\n")) {
              const refText = text.slice(close + 2, closeRef) || rawLabel;
              const dest = refs.get(normalizeRefKey(refText));
              if (dest !== undefined) {
                const cleanedLabel = cleanInline(rawLabel, refs, { singleLine });
                buf += hold(formatLink(cleanedLabel, dest, isImage));
                i = closeRef + 1;
                continue;
              }
            }
          }
          // Shortcut reference link: [label]
          if (refs.size > 0 && text[close + 1] !== "(" && text[close + 1] !== "[") {
            const dest = refs.get(normalizeRefKey(rawLabel));
            if (dest !== undefined) {
              const cleanedLabel = cleanInline(rawLabel, refs, { singleLine });
              buf += hold(formatLink(cleanedLabel, dest, isImage));
              i = close + 1;
              continue;
            }
          }
        }
      }
    }

    buf += ch;
    i++;
  }

  // Strip Markdown emphasis markers (longest first) without lookbehinds
  buf = stripDelimiter(buf, "***", false);
  buf = stripDelimiter(buf, "___", true);
  buf = stripDelimiter(buf, "**", false);
  buf = stripDelimiter(buf, "__", true);
  buf = stripDelimiter(buf, "~~", false);
  buf = stripDelimiter(buf, "*", false);
  buf = stripDelimiter(buf, "_", true);
  buf = decodeEntities(buf);

  if (tokens.length === 0) return buf;
  let restored = "";
  let pos = 0;
  while (pos < buf.length) {
    const start = buf.indexOf(sentinel, pos);
    if (start === -1) {
      restored += buf.slice(pos);
      break;
    }
    restored += buf.slice(pos, start);
    const end = buf.indexOf(sentinel, start + sentinel.length);
    if (end === -1) {
      restored += buf.slice(start);
      break;
    }
    const id = Number(buf.slice(start + sentinel.length, end));
    restored += tokens[id] ?? "";
    pos = end + sentinel.length;
  }
  return restored;
}

function collectRefs(lines) {
  const refs = new Map();
  const kept = [];
  let fence = null;
  for (const line of lines) {
    if (fence) {
      kept.push(line);
      if (isClosingFence(line, fence.char, fence.len)) fence = null;
      continue;
    }
    const open = matchFenceOpen(line);
    if (open) {
      fence = open;
      kept.push(line);
      continue;
    }
    const rm = REF_DEF_RE.exec(line);
    if (rm) {
      const url = rm[2];
      if (/^(?:https?:\/\/|mailto:|file:\/\/|\/|\.{1,2}\/|#)/i.test(url)) {
        refs.set(normalizeRefKey(rm[1]), url);
        continue;
      }
    }
    kept.push(line);
  }
  return { refs, lines: kept };
}

function formatTable(headers, rows, refs) {
  const cleanHeaders = headers.map((h) => cleanInline(h, refs, { singleLine: true }).trim());
  const out = [];
  for (const row of rows) {
    const cells = row.map((cell) => cleanInline(cell, refs, { singleLine: true }).trim());
    if (cells.every((c) => !c)) continue;
    if (cleanHeaders.length === 2) {
      const [c0, c1] = cells;
      if (c0 && c1) out.push(c0.endsWith(":") ? `• ${c0} ${c1}` : `• ${c0}: ${c1}`);
      else out.push(`• ${c0 || c1}`);
      continue;
    }
    const lead = cells[0];
    const details = [];
    const startIdx = lead ? 1 : 0;
    for (let j = startIdx; j < cells.length; j++) {
      if (!cells[j]) continue;
      const h = cleanHeaders[j];
      details.push(h ? `${h}: ${cells[j]}` : cells[j]);
    }
    if (lead && details.length > 0) out.push(`• ${lead} — ${details.join(" · ")}`);
    else if (lead) out.push(`• ${lead}`);
    else if (details.length > 0) out.push(`• ${details.join(" · ")}`);
  }
  if (out.length === 0) {
    const nonEmptyHeaders = cleanHeaders.filter(Boolean);
    if (nonEmptyHeaders.length > 0) out.push(nonEmptyHeaders.join(" · "));
  }
  return out.join("\n");
}

function matchAnyIndentFenceOpen(line) {
  const m = /^([ \t]*)(`{3,}|~{3,})(.*)$/.exec(line);
  if (!m) return null;
  const marker = m[2];
  const info = m[3];
  if (marker[0] === "`" && info.includes("`")) return null;
  return { indent: indentWidth(m[1]), char: marker[0], len: marker.length };
}

function isAnyIndentClosingFence(line, fenceChar, fenceLen) {
  const trimmed = line.trim();
  if (trimmed.length < fenceLen) return false;
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] !== fenceChar) return false;
  }
  return true;
}

function dedentBy(line, spaces) {
  let i = 0;
  let removed = 0;
  while (i < line.length && removed < spaces) {
    if (line[i] === " ") { removed += 1; i += 1; }
    else if (line[i] === "\t") { removed += 2; i += 1; }
    else break;
  }
  return line.slice(i);
}

function formatList(rawLines, refs) {
  const items = [];
  const indentLevels = [];
  let fence = null;
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (fence) {
      if (isAnyIndentClosingFence(line, fence.char, fence.len)) {
        fence = null;
        continue;
      }
      if (items.length > 0) {
        items[items.length - 1].parts.push({ raw: true, text: dedentBy(line, fence.indent).replace(/[ \t]+$/, "") });
      }
      continue;
    }
    if (!line.trim()) continue;
    const nestedFence = items.length > 0 ? matchAnyIndentFenceOpen(line) : null;
    if (nestedFence) {
      fence = nestedFence;
      continue;
    }
    const m = LIST_ITEM_RE.exec(line);
    if (m) {
      const indent = indentWidth(m[1]);
      const ordered = Boolean(m[3]);
      const num = m[3] ?? "";
      let body = m[5];
      let checked = null;
      if (!ordered) {
        const tm = TASK_RE.exec(body);
        if (tm) {
          checked = tm[1].toLowerCase() === "x";
          body = tm[2];
        }
      }
      while (indentLevels.length > 0 && indent < indentLevels[indentLevels.length - 1]) indentLevels.pop();
      if (indentLevels.length === 0 || indent > indentLevels[indentLevels.length - 1]) indentLevels.push(indent);
      const depth = indentLevels.length - 1;
      items.push({ depth, ordered, num, checked, parts: [{ raw: false, text: body }] });
    } else if (items.length > 0) {
      items[items.length - 1].parts.push({ raw: false, text: line.trim() });
    }
  }
  return items.map((it) => {
    const pad = "  ".repeat(it.depth);
    let prefix;
    if (it.checked === true) prefix = `${pad}✓ `;
    else if (it.checked === false) prefix = `${pad}○ `;
    else if (it.ordered) prefix = `${pad}${it.num}. `;
    else if (it.depth === 0) prefix = "• ";
    else prefix = `${pad}- `;
    const rendered = [];
    for (const part of it.parts) {
      const text = part.raw ? part.text : cleanInline(part.text, refs).trimEnd();
      for (const sub of text.split("\n")) rendered.push(sub);
    }
    while (rendered.length > 1 && !rendered[rendered.length - 1].trim()) rendered.pop();
    const contPad = `${pad}  `;
    return rendered.map((l, idx) => (idx === 0 ? `${prefix}${l}` : l ? `${contPad}${l}` : "")).join("\n");
  }).join("\n");
}

function formatBlocks(lines, refs) {
  const blocks = [];
  let para = [];
  let blankBefore = false;

  const flushPara = () => {
    while (para.length > 0 && !para[0].trim()) para.shift();
    while (para.length > 0 && !para[para.length - 1].trim()) para.pop();
    if (para.length > 0) {
      const text = para.map((l) => cleanInline(l.replace(/[ \t]+$/, ""), refs).trimEnd()).join("\n");
      if (text.trim()) blocks.push({ kind: "paragraph", text, blankBefore });
    }
    para = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Blank line
    if (!line.trim()) {
      flushPara();
      blankBefore = true;
      continue;
    }

    // Setext heading underline directly after paragraph lines
    if (para.length > 0 && SETEXT_RE.test(line)) {
      const text = para.map((l) => cleanInline(l.trim(), refs)).join(" ").trim();
      para = [];
      if (text) blocks.push({ kind: "heading", text, blankBefore });
      blankBefore = false;
      continue;
    }

    // Fenced code block (preserves body verbatim without fence lines or language tags)
    const fence = matchFenceOpen(line);
    if (fence) {
      const hadBlank = para.length === 0 ? blankBefore : false;
      flushPara();
      const body = [];
      i++;
      while (i < lines.length) {
        if (isClosingFence(lines[i], fence.char, fence.len)) break;
        body.push(lines[i]);
        i++;
      }
      while (body.length > 0 && !body[0].trim()) body.shift();
      while (body.length > 0 && !body[body.length - 1].trim()) body.pop();
      if (body.length > 0) {
        blocks.push({ kind: "code", text: body.map((l) => l.replace(/[ \t]+$/, "")).join("\n"), blankBefore: hadBlank });
      }
      blankBefore = false;
      continue;
    }

    // ATX heading
    const hm = HEADING_RE.exec(line);
    if (hm) {
      flushPara();
      const raw = (hm[2] ?? "").replace(/[ \t]+#+[ \t]*$/, "").trim();
      const text = cleanInline(raw, refs).trim();
      if (text) blocks.push({ kind: "heading", text, blankBefore: true });
      blankBefore = false;
      continue;
    }

    // OMP colon-fenced structured blocks (`:::note`, `:::steps`, `::::tabs`, `:::columns`, `:::cards`, `:::details`, `:::stats`, `:::tree`)
    const colonOpen = /^ {0,3}(:{3,})[ \t]*(note|tip|important|warning|caution|insight|steps|tabs|tab|details|columns|column|cards|card|stats|tree)(?:[ \t]+(.*?))?[ \t]*$/i.exec(line);
    if (colonOpen) {
      flushPara();
      const outerLen = colonOpen[1].length;
      const kind = colonOpen[2].toLowerCase();
      const title = (colonOpen[3] ?? "").trim();
      const stack = [outerLen];
      const inner = [];
      let inFence = null;
      i++;
      while (i < lines.length) {
        const l = lines[i];
        if (inFence) {
          inner.push(l);
          if (isClosingFence(l, inFence.char, inFence.len)) inFence = null;
          i++;
          continue;
        }
        const fm = matchFenceOpen(l);
        if (fm) { inFence = fm; inner.push(l); i++; continue; }
        const cm = /^ {0,3}(:{3,})[ \t]*$/.exec(l);
        if (cm) {
          const len = cm[1].length;
          if (stack.length > 1) {
            if (len >= stack[0] && len > stack[stack.length - 1]) break;
            if (len >= stack[stack.length - 1]) stack.pop();
            inner.push(l);
            i++;
            continue;
          }
          if (len >= stack[0]) break;
        } else {
          const nm = /^ {0,3}(:{3,})[ \t]*[a-z][a-z0-9_-]*(?:[ \t]+.*)?$/i.exec(l);
          if (nm) stack.push(nm[1].length);
        }
        inner.push(l);
        i++;
      }
      const body = formatBlocks(inner, refs);
      if (kind === "steps" || kind === "tabs" || kind === "tab" || kind === "columns" || kind === "column" || kind === "cards" || kind === "card" || kind === "details" || kind === "stats" || kind === "tree") {
        const text = title ? (body ? `${title}\n${body}` : title) : body;
        if (text) blocks.push({ kind: "callout", text, blankBefore });
      } else {
        const label = CALLOUT_LABELS[kind] ?? (kind.charAt(0).toUpperCase() + kind.slice(1));
        const head = title ? `${label} — ${title}` : label;
        const text = body ? `${head}: ${body}` : head;
        blocks.push({ kind: "callout", text, blankBefore });
      }
      blankBefore = false;
      continue;
    }

    // Horizontal rule at block boundary
    if (para.length === 0 && HR_RE.test(line)) {
      blocks.push({ kind: "hr", text: "", blankBefore: true });
      blankBefore = true;
      continue;
    }

    // Blockquote / GitHub alert callout
    if (para.length === 0 && QUOTE_RE.test(line)) {
      const stripped = [];
      while (i < lines.length && QUOTE_RE.test(lines[i])) {
        stripped.push(QUOTE_RE.exec(lines[i])[1]);
        i++;
      }
      i--;
      const firstNonBlank = stripped.findIndex((l) => l.trim().length > 0);
      const cm = firstNonBlank >= 0 ? CALLOUT_RE.exec(stripped[firstNonBlank].trim()) : null;
      if (cm) {
        const label = CALLOUT_LABELS[cm[1].toLowerCase()] ?? "Note";
        const body = formatBlocks(stripped.slice(firstNonBlank + 1), refs);
        const text = body ? `${label}: ${body}` : label;
        blocks.push({ kind: "callout", text, blankBefore });
      } else {
        const body = formatBlocks(stripped, refs);
        if (body) {
          const quoted = body.split("\n").map((l) => (l.trim() ? `> ${l}` : "")).join("\n");
          blocks.push({ kind: "blockquote", text: quoted, blankBefore });
        }
      }
      blankBefore = false;
      continue;
    }

    // GFM pipe table
    if (para.length === 0 && isTableStart(lines, i)) {
      const headers = parseTableRow(lines[i]);
      const rows = [];
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")
        && !HEADING_RE.test(lines[i]) && !QUOTE_RE.test(lines[i]) && !matchFenceOpen(lines[i])) {
        const cells = parseTableRow(lines[i]);
        while (cells.length < headers.length) cells.push("");
        rows.push(cells.slice(0, headers.length));
        i++;
      }
      i--;
      const text = formatTable(headers, rows, refs);
      if (text) blocks.push({ kind: "table", text, blankBefore });
      blankBefore = false;
      continue;
    }

    // List block (unordered, ordered, task list)
    if (LIST_ITEM_RE.test(line)) {
      const hadBlank = para.length === 0 ? blankBefore : false;
      flushPara();
      const firstM = LIST_ITEM_RE.exec(line);
      const firstIndent = indentWidth(firstM[1]);
      const firstOrdered = Boolean(firstM[3]);
      const switchesListKind = (candidate) => {
        const lm = LIST_ITEM_RE.exec(candidate);
        return Boolean(lm && indentWidth(lm[1]) <= firstIndent && Boolean(lm[3]) !== firstOrdered);
      };
      const raw = [];
      let j = i;
      let listFence = null;
      while (j < lines.length) {
        const l = lines[j];
        if (listFence) {
          raw.push(l);
          if (isAnyIndentClosingFence(l, listFence.char, listFence.len)) listFence = null;
          j++;
          continue;
        }
        if (!l.trim()) {
          let k = j + 1;
          while (k < lines.length && !lines[k].trim()) k++;
          if (k < lines.length && !switchesListKind(lines[k]) && (LIST_ITEM_RE.test(lines[k]) || /^[ \t]+/.test(lines[k]))) {
            raw.push(l);
            j++;
            continue;
          }
          break;
        }
        if (!switchesListKind(l) && LIST_ITEM_RE.test(l)) {
          raw.push(l);
          j++;
          continue;
        }
        if (/^[ \t]+/.test(l)) {
          const nf = matchAnyIndentFenceOpen(l);
          if (nf) {
            listFence = nf;
            raw.push(l);
            j++;
            continue;
          }
          if (!HEADING_RE.test(l) && !QUOTE_RE.test(l) && !TABLE_SEP_RE.test(l)) {
            raw.push(l);
            j++;
            continue;
          }
        }
        break;
      }
      i = j - 1;
      const text = formatList(raw, refs);
      if (text) blocks.push({ kind: "list", text, blankBefore: hadBlank });
      blankBefore = false;
      continue;
    }

    para.push(line);
  }
  flushPara();

  // Join visible blocks with clean vertical rhythm:
  // headings stay paired with their body (\n), sections breathe (\n\n).
  const out = [];
  let prev = null;
  let hadHr = false;
  for (const b of blocks) {
    if (b.kind === "hr") {
      hadHr = true;
      continue;
    }
    if (prev !== null) {
      let sep = "\n\n";
      if (!hadHr && prev.kind === "heading" && b.kind !== "heading") sep = "\n";
      else if (!hadHr && prev.kind === "paragraph" && !b.blankBefore) sep = "\n";
      out.push(sep);
    }
    out.push(b.text);
    prev = b;
    hadHr = false;
  }
  return out.join("");
}

/**
 * Converts Markdown into clean plain text ready to paste into Telegram, WhatsApp,
 * Signal, SMS, or email: strips headings, bold/italic/strikethrough syntax, code
 * fences, and local file:// URLs; preserves web URLs as `label (url)`; converts
 * lists to `•` / `✓` / `○` and pipe tables to readable bullet rows.
 * @param {string | null | undefined} markdown
 * @returns {string}
 */
export function formatForChat(markdown) {
  if (!markdown) return "";
  const normalized = String(markdown).replace(/\r\n?/g, "\n");
  const { refs, lines } = collectRefs(normalized.split("\n"));
  return formatBlocks(lines, refs).replace(/\n{3,}/g, "\n\n").trim();
}
