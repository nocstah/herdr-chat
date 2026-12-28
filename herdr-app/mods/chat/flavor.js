// Terminal-inspired color flavor for chat prose, markdown structure and work rows
// (no toolkit imports: tests/host/flavor.test.ts runs it directly in Node).
//
// Adopts Antigravity CLI's Glamour/terminal color hierarchy onto the active Herdr
// theme's ANSI palette so headings, inline code, lists, blockquotes, GitHub callouts,
// tables, horizontal rules, thinking blocks and tool calls read with crisp color
// flavor on both dark and light themes.

/** "#rrggbb" + alpha (0..1) → "#rrggbbaa". Scales existing alpha if present. */
function withAlpha(color, a) {
  if (typeof color !== "string" || !/^#[0-9a-fA-F]{6}/.test(color)) return color;
  const base = color.length >= 9 ? parseInt(color.slice(7, 9), 16) / 255 : 1;
  return color.slice(0, 7) + Math.round(Math.max(0, Math.min(1, a * base)) * 255).toString(16).padStart(2, "0");
}

/** True when a "#rrggbb" background is dark (luminance < 128). Defaults to true. */
export function isDarkBg(color) {
  if (typeof color !== "string" || !/^#[0-9a-fA-F]{6}/.test(color)) return true;
  const r = parseInt(color.slice(1, 3), 16);
  const g = parseInt(color.slice(3, 5), 16);
  const b = parseInt(color.slice(5, 7), 16);
  return 0.299 * r + 0.587 * g + 0.114 * b < 128;
}

/**
 * A theme's own prose colours, optional names in its Herdr theme's `colors` (Herdr hands every name there on to
 * theme()). A theme whose identity is ink on paper sets them so headings, lists and tables stop taking the
 * terminal's blue, magenta and yellow (2026-12-10, Inapse Signal Delta). A name left out keeps the ANSI colour;
 * terminals, diffs, tool rows, callouts and modes always keep theirs.
 *   prose_heading     H1 and H2, table heads (and the H1 rule, faded)
 *   prose_subheading  H3 to H5
 *   prose_mark        bullets, numerals, quote bars, rules, code blocks' borders and language tags
 *   prose_code        inline code pills' background (#rrggbbaa)
 *   prose_table       table heads' background
 *   prose_thinking    the thinking label and its rail
 */
export const PROSE_KEYS = ["prose_heading", "prose_subheading", "prose_mark", "prose_code", "prose_table", "prose_thinking"];

/** Compact theme fingerprint so retained CodeView markdown blocks refresh on theme changes. */
export function themeSig(t) {
  if (!t) return "";
  return [t.background, t.foreground, t.accent, t.ansi1, t.ansi2, t.ansi3, t.ansi4, t.ansi5, t.ansi6,
    ...PROSE_KEYS.map((k) => t[k] ?? "")].join("|");
}

const PALETTE_CACHE = new Map();
const PALETTE_CACHE_MAX = 8;

/** Semantic chat colors derived from Herdr's active theme palette. */
export function flavorPalette(t) {
  const th = t ?? {};
  const cacheKey = `${th.background ?? ""}|${th.foreground ?? ""}|${th.muted ?? ""}|${th.border ?? ""}|${th.accent ?? ""}|${th.working ?? ""}|${th.blocked ?? ""}|${th.ansi1 ?? ""}|${th.ansi2 ?? ""}|${th.ansi3 ?? ""}|${th.ansi4 ?? ""}|${th.ansi5 ?? ""}|${th.ansi6 ?? ""}|${th.prose_heading ?? ""}|${th.prose_subheading ?? ""}|${th.prose_mark ?? ""}|${th.prose_code ?? ""}|${th.prose_table ?? ""}|${th.prose_thinking ?? ""}`;
  const cached = PALETTE_CACHE.get(cacheKey);
  if (cached) return cached;
  const dark = isDarkBg(th.background);
  const red = th.ansi1 ?? th.blocked ?? th.foreground;
  const green = th.ansi2 ?? th.accent ?? th.foreground;
  const yellow = th.ansi3 ?? th.working ?? th.accent ?? th.foreground;
  const blue = th.ansi4 ?? th.accent ?? th.foreground;
  const magenta = th.ansi5 ?? th.accent ?? th.foreground;
  const cyan = th.ansi6 ?? th.ansi4 ?? th.accent ?? th.foreground;
  const accent = th.accent ?? blue;

  const own = (k) => (typeof th[k] === "string" && /^#[0-9a-fA-F]{6}/.test(th[k]) ? th[k] : null);
  const proseHeading = own("prose_heading");
  const proseSub = own("prose_subheading");
  const proseMark = own("prose_mark");
  const proseThinking = own("prose_thinking");

  const h1 = proseHeading ?? blue;
  const h2 = proseHeading ?? (dark ? cyan : blue);
  const h3 = proseSub ?? magenta;
  const h4 = proseSub ?? (dark ? yellow : magenta);
  const h5 = proseSub ?? (dark ? green : blue);
  const h6 = th.muted ?? th.foreground;

  const quoteBar = proseMark ?? (dark ? cyan : blue);
  const codeBase = yellow ?? cyan ?? accent;
  const rule = proseMark ?? blue;
  const thinking = proseThinking ?? magenta;

  const palette = {
    dark,
    heading(level) {
      if (level <= 1) return h1;
      if (level === 2) return h2;
      if (level === 3) return h3;
      if (level === 4) return h4;
      if (level === 5) return h5;
      return h6;
    },
    h1Rule: withAlpha(h1, dark ? 0.30 : 0.24),
    codeBg: own("prose_code") ?? withAlpha(codeBase, dark ? 0.26 : 0.14),
    quoteBar,
    quoteBg: withAlpha(quoteBar, dark ? 0.08 : 0.06),
    bullet: proseMark ?? (dark ? cyan : blue),
    bulletSub: proseMark ?? (dark ? blue : magenta),
    bulletDeep: proseMark ?? magenta,
    ordered: proseMark ?? blue,
    check: green,
    hr: withAlpha(rule, dark ? 0.32 : 0.25),
    tableHead: proseHeading ?? blue,
    tableHeadBg: own("prose_table") ?? withAlpha(blue, dark ? 0.12 : 0.09),
    tableStripe: withAlpha(th.foreground ?? "#888888", dark ? 0.03 : 0.025),
    langTag: proseMark ?? (dark ? cyan : blue),
    codeBorder: withAlpha(rule, dark ? 0.26 : 0.22),
    thinking,
    thinkingDone: withAlpha(thinking, dark ? 0.82 : 0.85),
    thinkingRail: withAlpha(thinking, dark ? 0.45 : 0.35),
    userBorder: withAlpha(accent, dark ? 0.26 : 0.22),
    branch: withAlpha(magenta, dark ? 0.88 : 0.9),
    lineRange: withAlpha(dark ? cyan : blue, 0.85),
    callout(kind) {
      const make = (color, label, icon, bgA, borderA) => ({
        color,
        bg: withAlpha(color, bgA),
        border: withAlpha(color, borderA),
        badgeBg: withAlpha(color, dark ? 0.16 : 0.12),
        label,
        icon,
      });
      switch (kind) {
        case "tip": return make(green, "Tip", "sparkles", dark ? 0.085 : 0.065, dark ? 0.28 : 0.22);
        case "important": return make(magenta, "Important", "shield", dark ? 0.09 : 0.07, dark ? 0.30 : 0.24);
        case "warning": return make(yellow, "Warning", "alert", dark ? 0.095 : 0.075, dark ? 0.30 : 0.25);
        case "caution": return make(red, "Caution", "ban", dark ? 0.095 : 0.075, dark ? 0.32 : 0.25);
        case "insight": return make(dark ? cyan : blue, "Insight", "eye", dark ? 0.09 : 0.07, dark ? 0.28 : 0.22);
        default: return make(blue, "Note", "info", dark ? 0.085 : 0.065, dark ? 0.28 : 0.22);
      }
    },
    advisor(severity) {
      const amber = th.blocked ?? yellow;
      const make = (color, label, icon, bgA, borderA, headA, badgeA) => ({
        color,
        bg: withAlpha(color, bgA),
        border: withAlpha(color, borderA),
        headerBg: withAlpha(color, headA),
        headerLine: withAlpha(color, dark ? 0.22 : 0.16),
        badgeBg: withAlpha(color, badgeA),
        badgeBorder: withAlpha(color, dark ? 0.42 : 0.32),
        rail: color,
        label,
        icon,
      });
      switch (severity) {
        case "blocker":
          return make(red, "Blocker", "ban", dark ? 0.105 : 0.075, dark ? 0.38 : 0.30, dark ? 0.10 : 0.065, dark ? 0.20 : 0.14);
        case "concern":
          return make(amber, "Concern", "alert", dark ? 0.09 : 0.07, dark ? 0.34 : 0.27, dark ? 0.09 : 0.06, dark ? 0.18 : 0.14);
        case "nit":
          return make(dark ? cyan : blue, "Nit", "sparkles", dark ? 0.08 : 0.06, dark ? 0.28 : 0.22, dark ? 0.08 : 0.05, dark ? 0.16 : 0.12);
        default:
          return make(blue, "Note", "info", dark ? 0.08 : 0.06, dark ? 0.28 : 0.22, dark ? 0.08 : 0.05, dark ? 0.16 : 0.12);
      }
    },
    steps: {
      done: green,
      doneBg: withAlpha(green, dark ? 0.16 : 0.12),
      doneBorder: withAlpha(green, dark ? 0.38 : 0.30),
      fail: red,
      failBg: withAlpha(red, dark ? 0.16 : 0.12),
      failBorder: withAlpha(red, dark ? 0.40 : 0.32),
      pending: th.dim ?? th.muted ?? "#888888",
      pendingBg: withAlpha(th.muted ?? "#888888", dark ? 0.12 : 0.09),
      pendingBorder: withAlpha(th.muted ?? "#888888", dark ? 0.28 : 0.22),
      rail: withAlpha(th.foreground ?? "#888888", dark ? 0.16 : 0.14),
      headerBg: withAlpha(th.foreground ?? "#888888", dark ? 0.04 : 0.03),
    },
    blocks: {
      headerBg: withAlpha(th.foreground ?? "#888888", dark ? 0.04 : 0.03),
      tabActiveBg: withAlpha(accent, dark ? 0.18 : 0.13),
      tabActiveBorder: withAlpha(accent, dark ? 0.45 : 0.34),
      tabActiveFg: accent,
      statValue: proseHeading ?? accent,
      statDeltaFg: dark ? cyan : blue,
      statDeltaBg: withAlpha(dark ? cyan : blue, dark ? 0.16 : 0.11),
      treeDir: proseHeading ?? (dark ? cyan : blue),
      treeGuide: withAlpha(th.muted ?? "#888888", dark ? 0.62 : 0.52),
    },
    tool(type) {
      switch (type) {
        case "bash":
        case "script": return yellow;
        case "read": return blue;
        case "edit":
        case "agent": return magenta;
        case "write": return green;
        case "search":
        case "web":
        case "wait": return dark ? cyan : blue;
        default: return blue;
      }
    },
    // Every provider's modes (the claude, codex and antigravity adapters), by what the agent may do on its own: plan
    // magenta, read only cyan (blue on light), ask first yellow, accept edits blue, auto green (Codex's Auto-review is
    // Auto with a reviewer: green too), no sandbox or approvals red. Manual and a Codex configuration of your own
    // ("custom") stay uncolored.
    mode(id) {
      switch (id) {
        case "auto":
        case "auto-review": return green;
        case "plan": return magenta;
        case "acceptEdits":
        case "accept-edits": return blue;
        case "bypassPermissions":
        case "full": return red;
        case "dontAsk":
        case "untrusted": return yellow;
        case "read-only": return dark ? cyan : blue;
        default: return null;
      }
    },
  };
  if (PALETTE_CACHE.size >= PALETTE_CACHE_MAX) PALETTE_CACHE.delete(PALETTE_CACHE.keys().next().value);
  PALETTE_CACHE.set(cacheKey, palette);
  return palette;
}

// Inline decoration: wraps standalone single-line backtick spans in `<mark color="…">`
// so gpui-base's TextView draws inline code with a warm tinted pill instead of flat gray,
// while copying as clean plain text (`SelectionFormat::Plain`). Skips code fences,
// 4-space indented code, links/images, autolinks, and existing `<mark>` elements.
const FENCE_RE = /^\s*(`{3,}|~{3,})/;
const INLINE_TOKEN_RE = /<mark\b[^>]*>[\s\S]*?<\/mark>|!?\[[^\]]*\]\([^)]*\)|<[^>\s]+>|(`+)(?!`)(.+?)(?<!`)\1(?!`)/g;

/**
 * @param {string} text markdown (after linkPaths when links are active)
 * @param {string | null | undefined} bgColor `#rrggbb` or `#rrggbbaa`
 * @returns {string}
 */
export function decorateInlineCode(text, bgColor) {
  if (!text || typeof bgColor !== "string" || !/^#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?$/.test(bgColor)) return text;
  let fence = null;
  return text.split("\n").map((line) => {
    const f = FENCE_RE.exec(line);
    if (fence) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length && !line.trim().slice(f[1].length).trim()) fence = null;
      return line;
    }
    if (f) { fence = f[1]; return line; }
    if (/^( {4}|\t)/.test(line)) return line;
    if (!line.includes("`")) return line;
    return line.replace(INLINE_TOKEN_RE, (whole, ticks, body) => {
      if (!ticks || !body || !body.trim()) return whole;
      return `<mark color="${bgColor}">${whole}</mark>`;
    });
  }).join("\n");
}

const INLINE_CODE_CACHE = new Map();
const MD_CHUNKS_CACHE = new Map();
const INLINE_SPANS_CACHE = new Map();
const PARSE_CACHE_MAX = 256;
const PARSE_CACHE_MAX_LEN = 32_768;

function lruGet(map, key) {
  const v = map.get(key);
  if (v !== undefined) {
    map.delete(key);
    map.set(key, v);
  }
  return v;
}

function lruSet(map, key, val, max = PARSE_CACHE_MAX) {
  map.delete(key);
  map.set(key, val);
  if (map.size > max) map.delete(map.keys().next().value);
}

/**
 * UTF-16 `{ start, end }` offsets of standalone single-line inline code spans in Markdown,
 * for Herdr 0.1.18+'s `TextView.highlight_range()` (replaces `<mark>` HTML injection so
 * `.raw_html(false)` can stay on and `selection.range` maps cleanly to Markdown source).
 * @param {string} text
 * @returns {Array<{ start: number, end: number }>}
 */
export function inlineCodeRanges(text) {
  if (!text || !text.includes("`")) return [];
  if (text.length <= PARSE_CACHE_MAX_LEN) {
    const hit = lruGet(INLINE_CODE_CACHE, text);
    if (hit !== undefined) return hit;
  }
  const ranges = [];
  let fence = null;
  let offset = 0;
  for (const line of text.split("\n")) {
    const f = FENCE_RE.exec(line);
    if (fence) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length && !line.trim().slice(f[1].length).trim()) fence = null;
      offset += line.length + 1;
      continue;
    }
    if (f) {
      fence = f[1];
      offset += line.length + 1;
      continue;
    }
    if (!/^( {4}|\t)/.test(line) && line.includes("`")) {
      INLINE_TOKEN_RE.lastIndex = 0;
      let m;
      while ((m = INLINE_TOKEN_RE.exec(line)) !== null) {
        if (m[1] && m[2] && m[2].trim()) {
          ranges.push({ start: offset + m.index, end: offset + m.index + m[0].length });
        }
      }
    }
    offset += line.length + 1;
  }
  if (text.length <= PARSE_CACHE_MAX_LEN) lruSet(INLINE_CODE_CACHE, text, ranges);
  return ranges;
}

/**
 * Case-insensitive UTF-16 `{ start, end }` ranges of `query` in `text` for `TextView.highlight_range()`.
 * @param {string} text
 * @param {string | null | undefined} query
 * @param {number} [limit]
 * @returns {Array<{ start: number, end: number }>}
 */
export function findMatchRanges(text, query, limit = 80) {
  const q = String(query ?? "").trim().toLowerCase();
  if (!q || !text) return [];
  const hay = text.toLowerCase();
  const out = [];
  for (let at = hay.indexOf(q); at >= 0 && out.length < limit; at = hay.indexOf(q, at + q.length)) {
    out.push({ start: at, end: at + q.length });
  }
  return out;
}

// Structured markdown chunker: splits markdown blocks into typed chunks (headings,
// horizontal rules, GitHub callouts, blockquotes, GFM pipe tables, clean lists, and
// prose) so rich.js can apply Antigravity-style color flavor while preserving spacing
// and native TextView selection. Reference-style link definitions stay one chunk.
const HEADING_RE = /^ {0,3}(#{1,6})(?:\s+(.*?)|$)/;
const HR_RE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const QUOTE_RE = /^ {0,3}> ?(.*)$/;
const CALLOUT_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION|INSIGHT)\]\s*$/i;
const COLON_OPEN_RE = /^ {0,3}(:{3,})[ \t]*(note|tip|important|warning|caution|insight|steps|tabs|tab|details|columns|column|cards|card|stats|tree)(?:[ \t]+(.*?))?[ \t]*$/i;
const COLON_ANY_OPEN_RE = /^ {0,3}(:{3,})[ \t]*[a-z][a-z0-9_-]*(?:[ \t]+.*)?$/i;
const COLON_CLOSE_RE = /^ {0,3}(:{3,})[ \t]*$/;
const TOP_FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const STEP_ITEM_RE = /^[ \t]*(?:[-*+][ \t]+)?(?:(✓|✔|✅|\[[xX]\])|(✗|✘|❌|\[!\])|(○|◯|◌|\[[ \t]\]))[ \t]+(.*)$/;
const LIST_ITEM_RE = /^( *)([-*+]|(\d{1,9})([.)]))[ \t]+(.*)$/;
const TASK_RE = /^\[([ xX])\][ \t]+(.*)$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/;
const REFDEF_RE = /^ {0,3}\[[^\]]+\]:\s/m;

/** Parses `:::steps` body lines (`- ✓ ...`, `- ✗ ...`, `- ○ ...`, or bare prefixed lines) into typed steps. */
export function parseStepsBlock(bodyLines) {
  const items = [];
  for (let i = 0; i < bodyLines.length; i++) {
    const line = bodyLines[i];
    if (!line.trim()) continue;
    const m = STEP_ITEM_RE.exec(line);
    if (m) {
      const status = m[1] ? "done" : m[2] ? "fail" : "pending";
      items.push({ status, text: m[4].trim() });
    } else if (items.length && /^[ \t]+/.test(line)) {
      const prev = items[items.length - 1];
      const blankBefore = i > 0 && !bodyLines[i - 1].trim();
      prev.text += (blankBefore ? "\n\n" : "\n") + line.trim();
    } else {
      return null;
    }
  }
  return items;
}

const STAT_NUM_RE = /^~?\s*([-+]?\d+(?:,\d{3})*(?:\.\d+)?)(.*)$/;
const STAT_ARROW_RE = /\s(?:→|->)\s/;

function computeStatDelta(before, after, label) {
  if (/%/.test(label)) return null;
  const mb = STAT_NUM_RE.exec(before.trim());
  const ma = STAT_NUM_RE.exec(after.trim());
  if (!mb || !ma) return null;
  const unitB = mb[2].trim();
  const unitA = ma[2].trim();
  if (unitB && unitA && unitB !== unitA) return null;
  const vb = Number(mb[1].replace(/,/g, ""));
  const va = Number(ma[1].replace(/,/g, ""));
  if (!Number.isFinite(vb) || !Number.isFinite(va) || vb === 0) return null;
  const pct = Math.round(((va - vb) / vb) * 100);
  if (!pct) return null;
  return `${pct < 0 ? "−" : "+"}${Math.abs(pct)}%`;
}

/** Parses `:::stats` body lines (`- value · label` or `- before → after · label`) into metric tiles. */
export function parseStatsBlock(bodyLines) {
  const rawItems = [];
  for (let i = 0; i < bodyLines.length; i++) {
    const line = bodyLines[i];
    if (!line.trim()) continue;
    const bm = /^[ \t]*[-*+][ \t]+(.*)$/.exec(line);
    if (bm) {
      rawItems.push(bm[1].trim());
    } else if (rawItems.length && /^[ \t]+/.test(line)) {
      rawItems[rawItems.length - 1] += " " + line.trim();
    } else {
      rawItems.push(line.trim());
    }
  }
  if (!rawItems.length) return null;
  return rawItems.map((entry) => {
    const clean = entry.replace(/\s+/g, " ").trim();
    const sep = clean.lastIndexOf(" · ");
    const metric = sep < 0 ? clean : clean.slice(0, sep).trim();
    const label = sep < 0 ? "" : clean.slice(sep + 3).trim();
    const arrow = STAT_ARROW_RE.exec(metric);
    if (arrow) {
      const before = metric.slice(0, arrow.index).trim();
      const after = metric.slice(arrow.index + arrow[0].length).trim();
      const delta = computeStatDelta(before, after, label);
      return { before, value: after, delta, label };
    }
    return { before: null, value: metric, delta: null, label };
  });
}

function looksLikeDir(text) {
  const s = String(text ?? "").trim();
  if (!s) return false;
  const unquoted = s.replace(/^`([^`]+)`/, "$1").trim();
  if (unquoted.endsWith("/")) return true;
  return /^[^\s`]+\/(?:\s|$)/.test(unquoted);
}

/** Parses `:::tree` nested list lines into flattened display nodes with `├──`/`└──`/`│` connectors. */
export function parseTreeBlock(bodyLines) {
  const roots = [];
  const stack = []; // Array<{ indent: number, node: { text: string, children: any[] } }>
  for (let i = 0; i < bodyLines.length; i++) {
    const raw = bodyLines[i];
    if (!raw.trim()) continue;
    const expanded = raw.replace(/\t/g, "  ");
    const m = /^( *)(?:[-*+][ \t]+)?(.*)$/.exec(expanded);
    if (!m) continue;
    const indent = m[1].length;
    const text = m[2].trim();
    if (!text) continue;
    const node = { text, children: [] };
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    if (stack.length) stack[stack.length - 1].node.children.push(node);
    else roots.push(node);
    stack.push({ indent, node });
  }
  if (!roots.length) return null;
  const rows = [];
  const walk = (list, prefix) => {
    for (let i = 0; i < list.length; i++) {
      const n = list[i];
      const isLast = i === list.length - 1;
      const isDir = n.children.length > 0 || looksLikeDir(n.text);
      rows.push({
        prefix: `${prefix}${isLast ? "└── " : "├── "}`,
        text: n.text,
        isDir,
      });
      if (n.children.length) {
        walk(n.children, `${prefix}${isLast ? "    " : "│   "}`);
      }
    }
  };
  walk(roots, "");
  return rows;
}

/** Splits a `tabs` / `columns` / `cards` body into child member blocks (`tab` / `column` / `card`). */
export function parseColonMembers(bodyLines, memberKind) {
  const memberRe = new RegExp(`^ {0,3}(:{3,})[ \\t]*${memberKind}(?:[ \\t]+(.*?))?[ \\t]*$`, "i");
  const members = [];
  const leading = [];
  for (let i = 0; i < bodyLines.length; i++) {
    const line = bodyLines[i];
    const m = memberRe.exec(line);
    if (m) {
      const outerLen = m[1].length;
      const label = (m[2] ?? "").trim() || null;
      const { body, endIdx } = collectColonBlock(bodyLines, i, outerLen);
      i = endIdx;
      while (body.length && !body[0].trim()) body.shift();
      while (body.length && !body[body.length - 1].trim()) body.pop();
      members.push({ label, bodyLines: body });
    } else if (members.length) {
      members[members.length - 1].bodyLines.push(line);
    } else {
      leading.push(line);
    }
  }
  if (!members.length) return null;
  if (leading.some((l) => l.trim())) {
    members[0].bodyLines.unshift(...leading, "");
  }
  return members.map((mem, idx) => {
    const b = mem.bodyLines.slice();
    while (b.length && !b[0].trim()) b.shift();
    while (b.length && !b[b.length - 1].trim()) b.pop();
    const fallbackLabel = memberKind === "tab" ? `Tab ${idx + 1}` : null;
    return { label: mem.label ?? fallbackLabel, body: b.join("\n") || " " };
  });
}

function advanceColonStack(lines, stack) {
  let innerFence = null;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (innerFence) {
      const cf = FENCE_RE.exec(l);
      if (cf && cf[1][0] === innerFence[0] && cf[1].length >= innerFence.length && !l.trim().slice(cf[1].length).trim()) {
        innerFence = null;
      }
      continue;
    }
    const fo = TOP_FENCE_OPEN_RE.exec(l);
    if (fo && !(fo[1][0] === "`" && fo[2].includes("`"))) {
      innerFence = fo[1];
      continue;
    }
    const closeM = COLON_CLOSE_RE.exec(l);
    if (closeM) {
      if (!stack.length) continue;
      const len = closeM[1].length;
      if (stack.length > 1 && len >= stack[0] && len > stack[stack.length - 1]) {
        stack.length = 0;
        continue;
      }
      if (len >= stack[stack.length - 1]) stack.pop();
      continue;
    }
    const openM = stack.length === 0 ? COLON_OPEN_RE.exec(l) : COLON_ANY_OPEN_RE.exec(l);
    if (openM) stack.push(openM[1].length);
  }
}

function fenceForCode(code) {
  let max = 2;
  for (const m of String(code ?? "").matchAll(/`+/g)) {
    if (m[0].length > max) max = m[0].length;
  }
  return "`".repeat(max + 1);
}

const COALESCE_CACHE = new WeakMap();

/**
 * Rejoins OMP colon-fenced containers (`::::tabs`, `:::columns`, `:::cards`, `:::details`, etc.)
 * that an older running host split around embedded fenced code blocks, preserving any host
 * syntax-highlighted `lines` on the resulting markdown block's `codeLines` map.
 *
 * @param {Array<any>} blocks
 * @returns {Array<any>}
 */
export function coalesceColonBlocks(blocks) {
  if (!Array.isArray(blocks) || blocks.length < 2) return blocks;
  const hit = COALESCE_CACHE.get(blocks);
  if (hit && hit.len === blocks.length && hit.first === blocks[0] && hit.last === blocks[blocks.length - 1]) {
    return hit.out;
  }
  let hasColon = false;
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b?.type === "markdown" && typeof b.text === "string" && b.text.includes(":::")) {
      hasColon = true;
      break;
    }
  }
  if (!hasColon) {
    COALESCE_CACHE.set(blocks, { len: blocks.length, first: blocks[0], last: blocks[blocks.length - 1], out: blocks });
    return blocks;
  }
  const out = [];
  let changed = false;
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (!b || b.type !== "markdown" || typeof b.text !== "string" || !b.text.includes(":::")) {
      out.push(b);
      continue;
    }
    const stack = [];
    advanceColonStack(b.text.split("\n"), stack);
    if (!stack.length) {
      out.push(b);
      continue;
    }
    changed = true;
    const parts = [b.text];
    const codeLines = b.codeLines ? { ...b.codeLines } : {};
    let hasCodeLines = Boolean(b.codeLines && Object.keys(b.codeLines).length);
    while (stack.length && i + 1 < blocks.length) {
      i++;
      const next = blocks[i];
      if (!next) continue;
      if (next.type === "code") {
        const lang = next.lang ?? "";
        const code = String(next.code ?? "");
        const fence = fenceForCode(code);
        parts.push(`${fence}${lang}\n${code}\n${fence}`);
        if (next.lines?.length) {
          codeLines[`${lang}\0${code}`] = next.lines;
          hasCodeLines = true;
        }
      } else if (next.type === "mermaid") {
        const src = String(next.source ?? "");
        const fence = fenceForCode(src);
        parts.push(`${fence}mermaid\n${src}\n${fence}`);
      } else if (next.type === "markdown") {
        const txt = String(next.text ?? "");
        parts.push(txt);
        if (next.codeLines) {
          Object.assign(codeLines, next.codeLines);
          hasCodeLines = true;
        }
        advanceColonStack(txt.split("\n"), stack);
      } else if (next.type === "image") {
        parts.push(`![${next.alt ?? ""}](${next.src ?? ""})`);
      }
    }
    out.push({
      type: "markdown",
      text: parts.join("\n\n"),
      ...(hasCodeLines ? { codeLines } : {}),
    });
  }
  const result = changed ? out : blocks;
  COALESCE_CACHE.set(blocks, { len: blocks.length, first: blocks[0], last: blocks[blocks.length - 1], out: result });
  return result;
}

/** Collects lines inside a colon-fenced block starting at `startIdx`, honoring nested `:::` and code fences. */
function collectColonBlock(lines, startIdx, outerLen) {
  const raw = [lines[startIdx]];
  const body = [];
  const stack = [outerLen];
  let innerFence = null;
  let i = startIdx + 1;

  for (; i < lines.length; i++) {
    const l = lines[i];
    if (innerFence) {
      raw.push(l);
      body.push(l);
      const cf = FENCE_RE.exec(l);
      if (cf && cf[1][0] === innerFence[0] && cf[1].length >= innerFence.length && !l.trim().slice(cf[1].length).trim()) {
        innerFence = null;
      }
      continue;
    }
    const fo = FENCE_RE.exec(l);
    if (fo) {
      innerFence = fo[1];
      raw.push(l);
      body.push(l);
      continue;
    }
    const closeM = COLON_CLOSE_RE.exec(l);
    if (closeM) {
      const len = closeM[1].length;
      if (stack.length > 1) {
        if (len >= stack[0] && len > stack[stack.length - 1]) {
          // Outer fence closed directly (e.g. `::::` closing an unclosed inner `:::`)
          raw.push(l);
          return { raw, body, endIdx: i, closed: true };
        }
        if (len >= stack[stack.length - 1]) stack.pop();
        raw.push(l);
        body.push(l);
        continue;
      }
      if (len >= stack[0]) {
        raw.push(l);
        return { raw, body, endIdx: i, closed: true };
      }
      raw.push(l);
      body.push(l);
      continue;
    }
    const nestedOpen = COLON_ANY_OPEN_RE.exec(l);
    if (nestedOpen) {
      stack.push(nestedOpen[1].length);
      raw.push(l);
      body.push(l);
      continue;
    }
    raw.push(l);
    body.push(l);
  }
  return { raw, body, endIdx: lines.length - 1, closed: false };
}

/** Splits one GFM pipe table row into trimmed cells, respecting `\|` and inline backticks. */
export function parseTableRow(line) {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells = [];
  let cur = "", ticks = 0;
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

function parseTableAligns(line) {
  return parseTableRow(line).map((c) => {
    const s = c.trim();
    const l = s.startsWith(":"), r = s.endsWith(":");
    return l && r ? "center" : r ? "right" : "left";
  });
}

function isTableStart(lines, i) {
  if (i + 1 >= lines.length) return false;
  const head = lines[i], sep = lines[i + 1];
  if (!head.includes("|") || !sep.includes("|") && !/^:?-{3,}:?$/.test(sep.trim())) return false;
  if (!TABLE_SEP_RE.test(sep)) return false;
  const hCells = parseTableRow(head);
  const sCells = parseTableRow(sep);
  return hCells.length >= 2 && hCells.length === sCells.length;
}

function parseListBlock(rawLines) {
  const items = [];
  const indentLevels = [];
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (!line.trim()) continue;
    if (FENCE_RE.test(line)) return null;
    const m = LIST_ITEM_RE.exec(line);
    if (m) {
      const spaces = m[1].length;
      const ordered = Boolean(m[3]);
      const marker = ordered ? `${m[3]}${m[4]}` : m[2];
      let body = m[5];
      if (HEADING_RE.test(body) || QUOTE_RE.test(body)) return null;
      let checked = null;
      if (!ordered) {
        const tm = TASK_RE.exec(body);
        if (tm) { checked = tm[1].toLowerCase() === "x"; body = tm[2]; }
      }
      // Map raw indentation to nesting depth (0, 1, 2…).
      while (indentLevels.length && spaces < indentLevels[indentLevels.length - 1]) indentLevels.pop();
      if (!indentLevels.length || spaces > indentLevels[indentLevels.length - 1]) indentLevels.push(spaces);
      const depth = Math.min(3, indentLevels.length - 1);
      items.push({ depth, ordered, marker, checked, text: body });
    } else if (items.length && /^[ \t]+/.test(line)) {
      const cont = line.trim();
      if (HEADING_RE.test(cont) || QUOTE_RE.test(cont) || TABLE_SEP_RE.test(cont)) return null;
      const prev = items[items.length - 1];
      const blankBefore = i > 0 && !rawLines[i - 1].trim();
      prev.text += (blankBefore ? "\n\n" : "\n") + cont;
    } else {
      return null;
    }
  }
  return items.length ? items : null;
}

/**
 * @param {string} text
 * @returns {Array<Record<string, any>>}
 */
export function mdChunks(text) {
  if (!text || !text.trim()) return [{ kind: "prose", text: " ", heading: false }];
  if (text.length <= PARSE_CACHE_MAX_LEN) {
    const hit = lruGet(MD_CHUNKS_CACHE, text);
    if (hit !== undefined) return hit;
  }
  if (REFDEF_RE.test(text)) {
    const out = [{ kind: "prose", text, heading: false }];
    if (text.length <= PARSE_CACHE_MAX_LEN) lruSet(MD_CHUNKS_CACHE, text, out);
    return out;
  }
  const lines = text.split("\n");
  const out = [];
  let cur = [];
  let fence = null;

  const pushProse = () => {
    while (cur.length && !cur[0].trim()) cur.shift();
    while (cur.length && !cur[cur.length - 1].trim()) cur.pop();
    if (cur.length) out.push({ kind: "prose", text: cur.join("\n"), heading: false });
    cur = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      cur.push(line);
      const f = FENCE_RE.exec(line);
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length && !line.trim().slice(f[1].length).trim()) fence = null;
      continue;
    }
    // Top-level fenced code block (e.g. inside `:::tab`, `:::details`, `:::column`, `:::card`, or custom cards):
    // emit as a typed `code` chunk so rich.js renders a styled code card with language badge and Copy button.
    const topF = cur.length === 0 ? TOP_FENCE_OPEN_RE.exec(line) : null;
    if (topF && !(topF[1][0] === "`" && topF[2].includes("`"))) {
      const fChar = topF[1][0];
      const fLen = topF[1].length;
      const rawLang = (topF[2].trim().split(/\s+/)[0] ?? "").replace(/^\{\.?/, "").replace(/[{}].*$/, "");
      const lang = rawLang || null;
      const rawLines = [line];
      const codeLines = [];
      let closed = false;
      for (let j = i + 1; j < lines.length; j++) {
        const l = lines[j];
        rawLines.push(l);
        const cf = /^ {0,3}(`+|~+)[ \t]*$/.exec(l);
        if (cf && cf[1][0] === fChar && cf[1].length >= fLen) {
          closed = true;
          i = j;
          break;
        }
        codeLines.push(l);
      }
      if (!closed) i = lines.length - 1;
      out.push({ kind: "code", lang, code: codeLines.join("\n"), open: !closed, text: rawLines.join("\n"), heading: false });
      continue;
    }
    const f = FENCE_RE.exec(line);
    if (f) {
      fence = f[1];
      cur.push(line);
      continue;
    }
    if (!line.trim()) {
      pushProse();
      continue;
    }
    // Heading (single line, colored by level)
    const hm = HEADING_RE.exec(line);
    if (hm) {
      pushProse();
      out.push({ kind: "heading", level: hm[1].length, text: line, heading: true });
      continue;
    }
    // OMP colon-fenced structured blocks (`note`/`tip`/`important`/`warning`/`caution`/`insight`,
    // `steps`, `tabs`/`tab`, `details`, `columns`/`column`, `cards`/`card`, `stats`, `tree`).
    const cmOpen = COLON_OPEN_RE.exec(line);
    if (cmOpen) {
      pushProse();
      const outerLen = cmOpen[1].length;
      const blockKind = cmOpen[2].toLowerCase();
      const title = (cmOpen[3] ?? "").trim() || null;
      const { raw, body, endIdx } = collectColonBlock(lines, i, outerLen);
      i = endIdx;
      while (body.length && !body[0].trim()) body.shift();
      while (body.length && !body[body.length - 1].trim()) body.pop();
      const rawJoined = raw.join("\n");
      const bodyJoined = body.join("\n") || " ";
      if (blockKind === "steps") {
        const stepItems = parseStepsBlock(body);
        out.push({ kind: "steps", title, items: stepItems ?? [], body: bodyJoined, text: rawJoined, heading: false });
      } else if (blockKind === "tabs" || blockKind === "tab") {
        const tabs = blockKind === "tab"
          ? [{ label: title ?? "Tab 1", body: bodyJoined }]
          : parseColonMembers(body, "tab");
        if (tabs && tabs.length) {
          out.push({ kind: "tabs", title: blockKind === "tabs" ? title : null, tabs, text: rawJoined, heading: false });
        } else {
          out.push({ kind: "callout", alert: "note", title, body: bodyJoined, text: rawJoined, heading: false });
        }
      } else if (blockKind === "columns" || blockKind === "column") {
        const columns = blockKind === "column"
          ? [{ label: title, body: bodyJoined }]
          : parseColonMembers(body, "column");
        if (columns && columns.length) {
          out.push({ kind: "columns", title: blockKind === "columns" ? title : null, columns, text: rawJoined, heading: false });
        } else {
          out.push({ kind: "callout", alert: "note", title, body: bodyJoined, text: rawJoined, heading: false });
        }
      } else if (blockKind === "cards" || blockKind === "card") {
        const cards = blockKind === "card"
          ? [{ label: title, body: bodyJoined }]
          : parseColonMembers(body, "card");
        if (cards && cards.length) {
          out.push({ kind: "cards", title: blockKind === "cards" ? title : null, cards, text: rawJoined, heading: false });
        } else {
          out.push({ kind: "callout", alert: "note", title, body: bodyJoined, text: rawJoined, heading: false });
        }
      } else if (blockKind === "details") {
        out.push({ kind: "details", title: title || "Details", body: bodyJoined, text: rawJoined, heading: false });
      } else if (blockKind === "stats") {
        const statItems = parseStatsBlock(body);
        out.push({ kind: "stats", title, items: statItems ?? [], body: bodyJoined, text: rawJoined, heading: false });
      } else if (blockKind === "tree") {
        const nodes = parseTreeBlock(body);
        out.push({ kind: "tree", title, nodes: nodes ?? [], body: bodyJoined, text: rawJoined, heading: false });
      } else {
        out.push({ kind: "callout", alert: blockKind, title, body: bodyJoined, text: rawJoined, heading: false });
      }
      continue;
    }
    // Horizontal rule (only at block boundary so setext `---` under a paragraph stays prose)
    if (cur.length === 0 && HR_RE.test(line)) {
      out.push({ kind: "hr", text: line, heading: false });
      continue;
    }
    // Blockquote / GitHub alert callout
    if (cur.length === 0 && QUOTE_RE.test(line)) {
      const raw = [];
      const stripped = [];
      while (i < lines.length && QUOTE_RE.test(lines[i])) {
        raw.push(lines[i]);
        stripped.push(QUOTE_RE.exec(lines[i])[1]);
        i++;
      }
      i--;
      const cm = CALLOUT_RE.exec(stripped[0]?.trim() ?? "");
      if (cm) {
        const bodyLines = stripped.slice(1);
        while (bodyLines.length && !bodyLines[0].trim()) bodyLines.shift();
        out.push({ kind: "callout", alert: cm[1].toLowerCase(), title: null, body: bodyLines.join("\n") || " ", text: raw.join("\n"), heading: false });
      } else {
        out.push({ kind: "blockquote", body: stripped.join("\n") || " ", text: raw.join("\n"), heading: false });
      }
      continue;
    }
    // GFM pipe table
    if (cur.length === 0 && isTableStart(lines, i)) {
      const raw = [lines[i], lines[i + 1]];
      const headers = parseTableRow(lines[i]);
      const aligns = parseTableAligns(lines[i + 1]);
      const rows = [];
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes("|") && !HEADING_RE.test(lines[i]) && !QUOTE_RE.test(lines[i]) && !FENCE_RE.test(lines[i])) {
        raw.push(lines[i]);
        const cells = parseTableRow(lines[i]);
        while (cells.length < headers.length) cells.push("");
        rows.push(cells.slice(0, headers.length));
        i++;
      }
      i--;
      out.push({ kind: "table", headers, aligns, rows, text: raw.join("\n"), heading: false });
      continue;
    }
    // Clean list block (unordered, ordered, or task list)
    if (cur.length === 0 && LIST_ITEM_RE.test(line)) {
      const firstM = LIST_ITEM_RE.exec(line);
      const firstIndent = firstM[1].length;
      const firstOrdered = Boolean(firstM[3]);
      const switchesListKind = (candidate) => {
        const lm = LIST_ITEM_RE.exec(candidate);
        return Boolean(lm && lm[1].length <= firstIndent && Boolean(lm[3]) !== firstOrdered);
      };
      const raw = [];
      let j = i;
      while (j < lines.length) {
        const l = lines[j];
        if (!l.trim()) {
          // Keep a blank line only if the next non-blank line continues the same list.
          let k = j + 1;
          while (k < lines.length && !lines[k].trim()) k++;
          if (k < lines.length && !switchesListKind(lines[k]) && (LIST_ITEM_RE.test(lines[k]) || /^[ \t]+/.test(lines[k]))) {
            raw.push(l);
            j++;
            continue;
          }
          break;
        }
        if (!switchesListKind(l) && (LIST_ITEM_RE.test(l) || /^[ \t]+/.test(l))) {
          raw.push(l);
          j++;
        } else {
          break;
        }
      }
      const items = parseListBlock(raw);
      i = j - 1;
      if (items) out.push({ kind: "list", items, text: raw.join("\n"), heading: false });
      else out.push({ kind: "prose", text: raw.join("\n"), heading: false });
      continue;
    }
    cur.push(line);
  }
  pushProse();
  const result = out.length ? out : [{ kind: "prose", text: " ", heading: false }];
  if (text.length <= PARSE_CACHE_MAX_LEN) lruSet(MD_CHUNKS_CACHE, text, result);
  return result;
}

const TOOL_VERB_RE = /^(\$|REPL|Read|Edit|Write|Grep|Find|List|Fetch|Search|Agent|Task|Question|Message|Schedule|Workflow|Run|Bash|Waiting|Swarm|Post)(\s+[\s\S]*|\s*)$/;

const VERB_KIND = {
  $: "bash",
  Bash: "bash",
  Run: "bash",
  REPL: "script",
  Read: "read",
  Edit: "edit",
  Write: "write",
  Grep: "search",
  Find: "search",
  List: "search",
  Search: "search",
  Fetch: "web",
  Agent: "agent",
  Task: "agent",
  Swarm: "agent",
  Post: "agent",
  Waiting: "wait",
};

/** Strips leading `#` markers (and optional closing `#` markers) from an ATX heading line. */
export function stripHeading(line) {
  return String(line ?? "").replace(/^ {0,3}#{1,6}(?:\s+|$)/, "").replace(/[ \t]+#+[ \t]*$/, "").trim();
}

const INLINE_SPAN_RE = /(`+)(?!`)(.+?)(?<!`)\1(?!`)|\[((?:[^[\]`]|`[^`]*`)+)\]\(([^)\s]+)\)|\*\*\*(?=\S)(.+?)(?<=\S)\*\*\*|\*\*(?=\S)(.+?)(?<=\S)\*\*|__(?=\S)(.+?)(?<=\S)__|(?<!\*)\*(?=\S)([^*]+?)(?<=\S)\*(?!\*)|(?<!\w)_(?=\S)([^_]+?)(?<=\S)_(?!\w)|~~(?=\S)(.+?)(?<=\S)~~/g;

/**
 * Parses a single-line markdown snippet (heading, table header, or inline form label) into flat
 * inline runs so GPUI native divs can paint it with a real foreground color (working around
 * gpui-shell's TextView resetting text color to theme.foreground) while keeping inline code pills,
 * bold, italic, strikethrough and clickable links intact.
 * @param {string} text
 * @param {{ bold?: boolean, italic?: boolean, strike?: boolean, url?: string }} [style]
 * @returns {Array<{ text: string, code?: boolean, bold?: boolean, italic?: boolean, strike?: boolean, url?: string }>}
 */
export function parseInlineSpans(text, style = {}) {
  const src = String(text ?? "");
  if (!src) return [];
  const plainStyle = !style || (!style.bold && !style.italic && !style.strike && !style.url);
  if (plainStyle && src.length <= 4096) {
    const hit = lruGet(INLINE_SPANS_CACHE, src);
    if (hit !== undefined) return hit;
  }
  // Collect regex matches for this level before recursing so the module-level RegExp can be reused safely.
  INLINE_SPAN_RE.lastIndex = 0;
  const matches = [];
  let m;
  while ((m = INLINE_SPAN_RE.exec(src)) !== null) {
    matches.push([m.index, INLINE_SPAN_RE.lastIndex, m[1], m[2], m[3], m[4], m[5], m[6], m[7], m[8], m[9], m[10]]);
  }
  if (!matches.length) {
    const single = [{ ...style, text: src }];
    if (plainStyle && src.length <= 4096) lruSet(INLINE_SPANS_CACHE, src, single);
    return single;
  }
  const out = [];
  const push = (run) => {
    if (!run.text) return;
    out.push(run);
  };
  let last = 0;
  for (const [idx, end, m1, m2, m3, m4, m5, m6, m7, m8, m9, m10] of matches) {
    if (idx > last) push({ ...style, text: src.slice(last, idx) });
    if (m1) {
      let body = m2;
      if (m1.length > 1 && body.startsWith(" ") && body.endsWith(" ") && body.trim()) body = body.slice(1, -1);
      push({ ...style, text: body, code: true });
    } else if (m3 != null && m4 != null) {
      out.push(...parseInlineSpans(m3, { ...style, url: m4 }));
    } else if (m5 != null) {
      out.push(...parseInlineSpans(m5, { ...style, bold: true, italic: true }));
    } else if (m6 != null || m7 != null) {
      out.push(...parseInlineSpans(m6 ?? m7, { ...style, bold: true }));
    } else if (m8 != null || m9 != null) {
      out.push(...parseInlineSpans(m8 ?? m9, { ...style, italic: true }));
    } else if (m10 != null) {
      out.push(...parseInlineSpans(m10, { ...style, strike: true }));
    }
    last = end;
  }
  if (last < src.length) push({ ...style, text: src.slice(last) });
  const result = out.length ? out : [{ ...style, text: src }];
  if (plainStyle && src.length <= 4096) lruSet(INLINE_SPANS_CACHE, src, result);
  return result;
}

/** Splits a tool's title into a colored leading verb and the rest, or null if none matches. */
export function splitToolVerb(title) {
  if (!title) return null;
  const m = TOOL_VERB_RE.exec(title);
  if (!m) return null;
  return { verb: m[1], rest: m[2].trimStart() };
}

/**
 * A tool row's colored verb, the rest of its title, and the kind its color comes from (`flavorPalette(t).tool(kind)`),
 * or null for a title without one. Code Mode's REPL row is titled with its script's description ("Run the tests",
 * "Read the config"), not a tool's verb: "REPL" goes before it, in the script color. A Poll's "Waiting" ("Waiting for
 * #12 Run the tests") is a wait's color, not a generic tool's.
 * @param {string | null | undefined} title
 * @param {{ type?: string } | null | undefined} [d] the tool's detail (inferred from verb when omitted)
 * @returns {{ verb: string, rest: string, kind: string } | null}
 */
export function toolVerb(title, d) {
  if (d?.type === "script") return { verb: "REPL", rest: title && title.trim() !== "REPL" ? title.trim() : "", kind: "script" };
  const sp = splitToolVerb(title);
  if (!sp) return null;
  return { ...sp, kind: sp.verb === "Waiting" ? "wait" : d?.type ?? VERB_KIND[sp.verb] ?? "generic" };
}

// A picture left in prose (inside a sentence, or one whose file the host didn't find: protocol
// v3.11) as a link with its words: the markdown view draws no pictures and would drop it whole.
// Code spans keep what they show.
export function picturesAsLinks(text) {
  if (!text.includes("![")) return text;
  return text.split(/(`+[^`\n]*`+)/).map((part, i) => (i % 2 ? part
    : part.replace(/!\[((?:[^\]\\\n]|\\.)*)\]\(/g, (_m, alt) => `[${alt || "picture"}](`))).join("");
}
