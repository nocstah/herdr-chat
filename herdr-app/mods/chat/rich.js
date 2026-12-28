// Rich content (visual-v2.md §3): an assistant message's blocks (markdown,
// highlighted code cards, mermaid diagrams, pictures), diffs with a line-number
// gutter, highlighted file excerpts and ANSI-colored command output.
// The host splits and highlights (protocol.md v2 `Block`, `syn:` spans);
// without blocks a message is one markdown block, as in v1.

import { div, image } from "gpui-kit";
import { appHome } from "herdr";
import { v_flex, h_flex, TextView } from "gpui-base";
import { alpha, codeLine, homeRel, icon, monoFont, plural, spinner } from "./util.js";
import { SPACE } from "./space.js";
import { linkPaths } from "./paths.js";
import { verbatimPlainMarkdown } from "./paste.js";
import { oneLine, runsInCode } from "./bang.js";
import { keepBreaks } from "./lines.js";
import { coalesceColonBlocks, decorateInlineCode, findMatchRanges, flavorPalette, inlineCodeRanges, mdChunks, parseInlineSpans, picturesAsLinks, stripHeading } from "./flavor.js";
import { groupVerificationBlocks, verificationOpen } from "./verification.js";

export { mdChunks };

export const CODE_CAP = 30; // lines shown before "Show all N lines"
const RENDER_MAX = 600; // lines ever built for one block (the rest: copy it)
export const LINE_H = 19;
const HEADING = /^ {0,3}#{1,6}(\s|$)/;

// `onLink` (an answer's prose): its file paths become links (linkPaths), and
// every link's click goes to it instead of straight to the system. On Herdr 0.1.18+
// (`highlight_range` + `raw_html`), standalone inline code spans and active Find
// matches paint natively with `highlight_range()` while `.raw_html(false)` keeps raw
// HTML tags literal and `selection.range` aligned with Markdown source.
/** @typedef {(url: string, cx: import("gpui-kit").Context) => void} OnLink */
/** @typedef {(viewId: string, sel: any, source: string, cx: import("gpui-kit").Context) => void} OnSelect */
/** @typedef {(text: string) => string} LinkSession */
/**
 * @param {string} id
 * @param {string} text
 * @param {OnLink} [onLink]
 * @param {{ t?: any, codeTint?: boolean, onSelect?: OnSelect | null, findQuery?: string | null, findColor?: string | null, linkSession?: LinkSession | null }} [opts]
 */
export const prose = (id, text, onLink, opts) => {
  const linkedPaths = onLink ? linkPaths(text) : text;
  const base = onLink && opts?.linkSession ? opts.linkSession(linkedPaths) : linkedPaths;
  const wantTint = Boolean(opts?.t && opts.codeTint !== false);
  const codeBg = wantTint ? flavorPalette(opts.t).codeBg : null;
  let view = TextView.markdown(id, base).selectable(true);
  const nativeHighlight = typeof view.highlight_range === "function";
  if (nativeHighlight) {
    if (typeof view.raw_html === "function") view = view.raw_html(false);
    if (codeBg) {
      for (const r of inlineCodeRanges(base)) view = view.highlight_range(r.start, r.end, codeBg);
    }
    if (opts?.findQuery && opts?.findColor) {
      for (const r of findMatchRanges(base, opts.findQuery)) view = view.highlight_range(r.start, r.end, opts.findColor);
    }
  } else if (codeBg) {
    view = TextView.markdown(id, decorateInlineCode(base, codeBg)).selectable(true);
  }
  if (opts?.onSelect && typeof view.on_selection_change === "function") {
    const onSelect = opts.onSelect;
    view = view.on_selection_change((sel, cx) => onSelect(id, sel, base, cx));
  }
  return onLink ? view.on_link_click(onLink) : view;
};

/**
 * Renders literal plain text inside a selectable GPUI `TextView.markdown` (CommonMark-escaped,
 * raw HTML disabled) so error messages, notices, banners, tool outputs, and dialog details can
 * be drag-selected and copied with Cmd/Ctrl+C or right-click Copy.
 * Passes `source: null` to `onSelect` so copied selections stay unescaped.
 *
 * @param {string} id
 * @param {string} text
 * @param {{ onSelect?: ((viewId: string, sel: any, meta: any, cx: any) => void) | null, itemId?: string | null, findQuery?: string | null, findColor?: string | null }} [opts]
 */
export function selectablePlain(id, text, opts = {}) {
  const raw = String(text ?? "");
  const md = verbatimPlainMarkdown(raw) || " ";
  let view = TextView.markdown(id, md).selectable(true);
  if (typeof view.raw_html === "function") view = view.raw_html(false);
  if (opts?.findQuery && opts?.findColor && typeof view.highlight_range === "function") {
    for (const r of findMatchRanges(md, opts.findQuery)) view = view.highlight_range(r.start, r.end, opts.findColor);
  }
  if (opts?.onSelect && typeof view.on_selection_change === "function") {
    const onSelect = opts.onSelect;
    const itemId = opts.itemId ?? null;
    view = view.on_selection_change((sel, cx) => onSelect(id, sel, { itemId, source: null }, cx));
  }
  return view;
}

// The space above a piece of an answer (or compact modal), after `prev` (null: the first).
const above = (heading, prev, compact = false) => {
  if (prev == null) return 0;
  if (compact) return heading ? 12 : prev.heading ? 4 : 8;
  return heading ? SPACE.headingAbove : prev.heading ? SPACE.headingBelow : SPACE.block;
};

function renderList(id, items, onLink, t, f, opts) {
  const maxOrd = items.reduce((m, it) => (it.ordered ? Math.max(m, it.marker.length) : m), 0);
  const numW = Math.max(20, maxOrd * 8 + 6);
  const bulletOf = (depth) => (depth === 0 ? ["•", f.bullet] : depth === 1 ? ["◦", f.bulletSub] : ["▪", f.bulletDeep]);
  return v_flex().min_w(0).gap(4).children(items.map((it, idx) => {
    const padL = it.depth * 18;
    let lead;
    if (it.checked !== null) {
      lead = div().flex_none().w(20).pt(4).flex().justify_center()
        .child(icon(it.checked ? "circle-check" : "circle", 13).text_color(it.checked ? f.check : t?.dim));
    } else if (it.ordered) {
      lead = div().flex_none().min_w(numW).pr(6).text_right().font_medium().text_color(f.ordered).child(it.marker);
    } else {
      const [glyph, col] = bulletOf(it.depth);
      lead = div().flex_none().w(18).pr(6).text_right().font_semibold().text_color(col).child(glyph);
    }
    const body = div().flex_1().min_w(0).when(it.checked === true, (e) => e.text_color(t?.muted))
      .child(prose(`${id}-li-${idx}`, it.text || " ", onLink, { ...opts, t }));
    return h_flex().min_w(0).items_start().when(padL > 0, (e) => e.pl(padL)).child(lead).child(body);
  }));
}

const HEADING_STYLE = [
  null,
  { size: 22, lh: "28px" },
  { size: 18, lh: "24px" },
  { size: 15.5, lh: "21px" },
  { size: 14, lh: "20px" },
  { size: 13.5, lh: "19px" },
  { size: 13, lh: "19px" },
];

const COMPACT_HEADING_STYLE = [
  null,
  { size: 16, lh: "22px" },
  { size: 14.5, lh: "20px" },
  { size: 13.5, lh: "19px" },
  { size: 13, lh: "18px" },
  { size: 12.5, lh: "18px" },
  { size: 12.5, lh: "18px" },
];

/**
 * Renders inline Markdown (`**bold**`, `*italic*`, `_italic_`, `` `code` ``, `~~strike~~`,
 * `[links](url)`) using native GPUI spans so text inherits an exact `color`, `size`, `lh`, and
 * `weight` (working around gpui-shell's TextView resetting foreground to `theme.foreground`),
 * and stays click-transparent inside interactive option rows (`stopLinkPropagation: true`).
 * Multi-line strings split on `\n` into stacked lines.
 *
 * @param {string} id
 * @param {string} text
 * @param {string} color
 * @param {OnLink | null | undefined} onLink
 * @param {any} t
 * @param {{ size?: number, lh?: string, align?: string, weight?: "normal" | "medium" | "semibold", linkSession?: LinkSession | null, stopLinkPropagation?: boolean }} [opts]
 */
export function inlineMarkdown(
  id,
  text,
  color,
  onLink,
  t,
  {
    size = 13,
    lh = "19px",
    align = "left",
    weight = "normal",
    linkSession = null,
    stopLinkPropagation = false,
  } = {},
) {
  const raw = String(text ?? "");
  const f = flavorPalette(t);
  const applyWeight = (el) => (weight === "semibold" ? el.font_semibold() : weight === "medium" ? el.font_medium() : el);
  const renderLine = (lineId, lineText) => {
    const linkedPaths = onLink ? linkPaths(lineText) : lineText;
    const src = onLink && linkSession ? linkSession(linkedPaths) : linkedPaths;
    const runs = parseInlineSpans(src);
    const single = runs.length === 1 && !runs[0].code && !runs[0].url && !runs[0].italic && !runs[0].strike;
    if (single) {
      return applyWeight(div().w_full().min_w(0).whitespace_normal().text_size(size).line_height(lh).text_color(color))
        .when(Boolean(runs[0].bold), (e) => e.font_bold())
        .when(align === "right", (e) => e.text_right())
        .when(align === "center", (e) => e.text_center())
        .child(runs[0].text || " ");
    }
    const mono = monoFont();
    const codeSize = Math.max(11, Math.round(size * 0.86 * 10) / 10);
    const parts = [];
    let seq = 0;
    const openUrl = (url, cx) => {
      if (stopLinkPropagation) cx?.stop_propagation?.();
      if (onLink) onLink(url, cx);
      else cx.open_url(url);
    };
    for (const r of runs) {
      const styleEl = (el) => el
        .when(Boolean(r.bold), (e) => e.font_bold())
        .when(Boolean(r.italic), (e) => e.italic())
        .when(Boolean(r.strike), (e) => e.line_through());
      if (r.code) {
        const pill = styleEl(div().flex_none().max_w_full().min_w(0).whitespace_normal().font_family(mono).text_size(codeSize).px(4).rounded(4).bg(f.codeBg)
          .text_color(r.url ? t?.accent ?? color : color))
          .child(r.text);
        if (r.url) {
          const url = r.url;
          parts.push(pill.id(`${lineId}-sp-${seq++}`).cursor_pointer().hover((s) => s.text_decoration_1())
            .on_click((_e, cx) => openUrl(url, cx)));
        } else {
          parts.push(pill);
        }
        continue;
      }
      if (r.url) {
        const url = r.url;
        for (const word of r.text.match(/\s+|\S+\s*/g) ?? [r.text]) {
          parts.push(styleEl(div().id(`${lineId}-sp-${seq++}`).flex_none().max_w_full().min_w(0).text_color(t?.accent ?? color).cursor_pointer()
            .hover((s) => s.text_decoration_1())
            .on_click((_e, cx) => openUrl(url, cx)))
            .child(word));
        }
        continue;
      }
      for (const word of r.text.match(/\s+|\S+\s*/g) ?? [r.text]) {
        parts.push(styleEl(div().flex_none().max_w_full().min_w(0)).child(word));
      }
    }
    return applyWeight(h_flex().w_full().min_w(0).flex_wrap().items_center().text_size(size).line_height(lh).text_color(color))
      .when(align === "right", (e) => e.justify_end())
      .when(align === "center", (e) => e.justify_center())
      .children(parts);
  };

  if (!raw.includes("\n")) return renderLine(id, raw);
  return v_flex().w_full().min_w(0).gap(2).children(raw.split("\n").map((line, i) => renderLine(`${id}-l${i}`, line)));
}

// Native colored inline line for headings and table headers.
function styledInline(id, text, color, onLink, t, _f, { size = 14, lh = "20px", align = "left", linkSession = null } = {}) {
  return inlineMarkdown(id, text, color, onLink, t, { size, lh, align, weight: "semibold", linkSession });
}

/**
 * Renders full Markdown inside a modal dialog / question card (`dialogs.js`, `questions.js`,
 * `artifacts.js`, echoed replies) with selection, clickable links, inline code pills, lists,
 * tables, callouts, and `.raw_html(false)` safety.
 *
 * @param {string} id
 * @param {string} text
 * @param {any} t
 * @param {any} [c]
 * @param {{ size?: number, lh?: string, muted?: boolean, maxH?: number | null, itemId?: string | null }} [opts]
 */
export function dialogMarkdown(id, text, t, c = null, { size = 13, lh = "19px", muted = false, maxH = null, itemId = null } = {}) {
  const mdOpts = {
    compact: true,
    onSelect: c?.onSelect ? (vid, sel, src, cx) => c.onSelect(vid, sel, { itemId, source: src }, cx) : null,
    linkSession: c?.linkSession ?? null,
  };
  let el = div().w_full().min_w(0).cursor_text().text_size(size).line_height(lh)
    .text_color(muted ? t.muted : t.foreground)
    .when(muted, (e) => e.opacity(0.82))
    .child(markdown(id, String(text ?? ""), c?.onLink, t, mdOpts));
  if (maxH != null) {
    el = div().id(`${id}-scroll`).w_full().min_w(0).max_h(maxH).overflow_y_scroll().child(el);
  }
  return el;
}

function renderTable(id, chunk, onLink, t, f, opts) {
  // Very wide tables (6+ cols) fall back to native TextView table column measurement.
  if (chunk.headers.length > 5) return prose(id, chunk.text, onLink, { ...opts, t });
  const alignCell = (el, a) => (a === "right" ? el.justify_end() : a === "center" ? el.justify_center() : el);
  const headCell = (cid, txt, a) => alignCell(h_flex().flex_1().min_w(0).px(10).py(6), a)
    .child(div().min_w(0).child(styledInline(cid, txt || " ", f.tableHead, onLink, t, f, { size: 13, lh: "19px", align: a, linkSession: opts?.linkSession ?? null })));
  const cell = (cid, txt, a, cellOpts) => alignCell(h_flex().flex_1().min_w(0).px(10).py(6), a)
    .child(div().min_w(0).child(prose(cid, txt || " ", onLink, cellOpts)));
  const head = h_flex().w_full().bg(f.tableHeadBg).border_b_1().border_color(t?.border).text_size(13).font_semibold().text_color(f.tableHead)
    .children(chunk.headers.map((h, ci) => headCell(`${id}-th-${ci}`, h, chunk.aligns[ci])));
  const body = chunk.rows.map((r, ri) => h_flex().w_full().text_size(13).line_height("20px")
    .when(ri > 0, (e) => e.border_t_1().border_color(alpha(t?.border, 0.55)))
    .when(ri % 2 === 1, (e) => e.bg(f.tableStripe))
    .children(r.map((val, ci) => cell(`${id}-td-${ri}-${ci}`, val, chunk.aligns[ci], { ...opts, t }))));
  const table = v_flex().w_full().rounded(8).overflow_hidden().border_1().border_color(t?.border).child(head).children(body);
  return opts?.petBox ? opts.petBox(table, id, "Table") : table;
}

function renderCallout(id, p, onLink, t, f, opts) {
  const ca = f.callout(p.alert);
  const title = typeof p.title === "string" && p.title.trim() ? p.title.trim() : null;
  const header = h_flex().w_full().min_w(0).gap(7).items_center()
    .child(h_flex().w(20).h(20).flex_none().rounded(6).items_center().justify_center().bg(ca.badgeBg)
      .child(icon(ca.icon, 12).text_color(ca.color)))
    .child(div().flex_none().text_size(11).font_bold().text_color(ca.color).child(ca.label.toUpperCase()))
    .when(Boolean(title), (e) => e
      .child(div().flex_none().text_size(11).text_color(alpha(ca.color, 0.55)).child("·"))
      .child(div().flex_1().min_w(0)
        .child(styledInline(`${id}-t`, title, t.foreground, onLink, t, f, { size: 13, lh: "18px", linkSession: opts?.linkSession ?? null }))));
  // Concentric rounded(9) + border_l_3 inside rounded(10).border_1 curves the semantic accent bar cleanly around corners.
  const inner = v_flex().w_full().min_w(0).rounded(9).border_l_3().border_color(ca.color).px(12).py(9).gap(6)
    .child(header)
    .when(Boolean(p.body && p.body.trim()), (e) => e
      .child(div().w_full().min_w(0).child(markdown(`${id}-b`, p.body, onLink, t, opts))));
  const card = v_flex().w_full().min_w(0).rounded(10).overflow_hidden().border_1().border_color(ca.border).bg(ca.bg).child(inner);
  return opts?.petBox ? opts.petBox(card, id, ca.label) : card;
}

function renderSteps(id, p, onLink, t, f, opts) {
  const st = f.steps;
  const items = Array.isArray(p.items) ? p.items : [];
  const title = typeof p.title === "string" && p.title.trim() ? p.title.trim() : null;
  const doneCount = items.filter((x) => x.status === "done").length;
  const failCount = items.filter((x) => x.status === "fail").length;
  const total = items.length;
  const allDone = total > 0 && doneCount === total && failCount === 0;
  const headColor = failCount > 0 ? st.fail : allDone ? st.done : t.muted;
  const badgeColor = failCount > 0 ? st.fail : allDone ? st.done : t.muted;
  const badgeBg = failCount > 0 ? st.failBg : allDone ? st.doneBg : st.pendingBg;
  const summaryText = failCount > 0
    ? `${failCount} failed · ${doneCount}/${total}`
    : total > 0
      ? `${doneCount}/${total} done`
      : null;

  const header = (title || total > 0)
    ? h_flex().w_full().min_w(0).px(12).py(7).gap(8).items_center()
        .bg(st.headerBg).border_b_1().border_color(alpha(t.border, 0.7))
        .child(icon("list-checks", 13).text_color(headColor))
        .child(title
          ? div().flex_1().min_w(0).child(styledInline(`${id}-t`, title, t.foreground, onLink, t, f, { size: 12.5, lh: "18px", linkSession: opts?.linkSession ?? null }))
          : div().flex_1().min_w(0).text_size(11).font_bold().text_color(t.muted).child("STEPS"))
        .when(Boolean(summaryText), (e) => e
          .child(div().flex_none().px(7).py(1).rounded(9).bg(badgeBg).text_size(10.5).font_semibold().text_color(badgeColor).child(summaryText)))
    : null;

  const body = items.length > 0
    ? v_flex().w_full().min_w(0).px(12).py(10).children(items.map((step, idx) => {
        const isLast = idx === items.length - 1;
        const isDone = step.status === "done";
        const isFail = step.status === "fail";
        const icName = isDone ? "check" : isFail ? "x" : "circle";
        const icSize = isDone || isFail ? 11 : 9;
        const icColor = isDone ? st.done : isFail ? st.fail : st.pending;
        const ringBg = isDone ? st.doneBg : isFail ? st.failBg : st.pendingBg;
        const ringBorder = isDone ? st.doneBorder : isFail ? st.failBorder : st.pendingBorder;
        const rail = v_flex().w(20).flex_none().items_center().pt(1)
          .child(h_flex().w(18).h(18).flex_none().rounded(9).items_center().justify_center()
            .border_1().border_color(ringBorder).bg(ringBg)
            .child(icon(icName, icSize).text_color(icColor)))
          .when(!isLast, (e) => e.child(div().w(1).flex_1().min_h(8).my(3).bg(st.rail)));
        const content = div().flex_1().min_w(0)
          .when(!isLast, (e) => e.pb(9))
          .child(prose(`${id}-st-${idx}`, step.text || " ", onLink, { ...opts, t }));
        return h_flex().w_full().min_w(0).gap(10).items_stretch().child(rail).child(content);
      }))
    : div().w_full().min_w(0).px(12).py(9).child(markdown(`${id}-sb`, p.body || " ", onLink, t, opts));

  const card = v_flex().w_full().min_w(0).rounded(10).overflow_hidden().border_1().border_color(t.border).bg(t.surface)
    .when(Boolean(header), (e) => e.child(header))
    .child(body);
  return opts?.petBox ? opts.petBox(card, id, title ?? "Steps") : card;
}

const STREAM_TABS = new WeakMap();

export function streamTabState(expanded) {
  if (!expanded || typeof expanded !== "object") return null;
  let m = STREAM_TABS.get(expanded);
  if (!m) { m = new Map(); STREAM_TABS.set(expanded, m); }
  return m;
}

function renderTabs(id, p, onLink, t, f, opts) {
  const tabs = Array.isArray(p.tabs) ? p.tabs : [];
  if (!tabs.length) return prose(id, p.text ?? " ", onLink, { ...opts, t });
  const blk = f.blocks;
  const tabKey = `tabs:${id}`;
  let activeIdx = opts?.activeTab ? opts.activeTab(tabKey, tabs.length) : 0;
  if (activeIdx < 0 || activeIdx >= tabs.length) activeIdx = 0;
  const fq = String(opts?.findQuery ?? "").trim().toLowerCase();
  if (fq) {
    const cur = tabs[activeIdx];
    const curHit = `${cur?.label ?? ""}\n${cur?.body ?? ""}`.toLowerCase().includes(fq);
    if (!curHit) {
      const hitIdx = tabs.findIndex((tb) => `${tb.label ?? ""}\n${tb.body ?? ""}`.toLowerCase().includes(fq));
      if (hitIdx >= 0) activeIdx = hitIdx;
    }
  }
  const active = tabs[activeIdx] ?? tabs[0];
  const bar = h_flex().w_full().min_w(0).flex_wrap().gap(4).px(8).py(6).items_center()
    .bg(blk.headerBg).border_b_1().border_color(alpha(t.border, 0.75))
    .when(Boolean(p.title), (e) => e.child(
      div().flex_none().pr(6).text_size(11.5).font_semibold().text_color(t.muted).child(p.title),
    ))
    .children(tabs.map((tb, idx) => {
      const selected = idx === activeIdx;
      return h_flex().id(`${id}-tab-${idx}`).flex_none().px(9).py(4).rounded(7).items_center()
        .border_1().border_color(selected ? blk.tabActiveBorder : alpha(t.border, 0))
        .when(selected, (e) => e.bg(blk.tabActiveBg).font_semibold().text_color(blk.tabActiveFg))
        .when(!selected, (e) => e.text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .on_click((_e, cx) => opts?.setTab?.(tabKey, idx, cx))
        .child(div().text_size(12).line_height("16px").child(tb.label || `Tab ${idx + 1}`));
    }));
  const body = div().w_full().min_w(0).px(12).py(10)
    .child(markdown(`${id}-tb-${activeIdx}`, active.body || " ", onLink, t, { ...opts, compact: true }));
  const card = v_flex().id(`tabs-${id}`).w_full().min_w(0).rounded(10).overflow_hidden()
    .border_1().border_color(t.border).bg(t.surface)
    .child(bar).child(body);
  return opts?.petBox ? opts.petBox(card, id, p.title ?? "Tabs") : card;
}

function renderPanelGrid(id, items, perRow, onLink, t, f, opts, { headColor, petLabel }) {
  const blk = f.blocks;
  const rows = [];
  for (let i = 0; i < items.length; i += perRow) rows.push(items.slice(i, i + perRow));
  const grid = v_flex().w_full().min_w(0).gap(10).children(rows.map((rowItems, ri) =>
    h_flex().w_full().min_w(0).gap(10).items_stretch().children(rowItems.map((item, ci) => {
      const idx = ri * perRow + ci;
      const card = v_flex().flex_1().min_w(0).rounded(10).overflow_hidden()
        .border_1().border_color(t.border).bg(t.surface)
        .when(Boolean(item.label), (e) => e.child(
          h_flex().w_full().min_w(0).px(12).py(7).items_center()
            .bg(blk.headerBg).border_b_1().border_color(alpha(t.border, 0.7))
            .child(div().flex_1().min_w(0).child(
              styledInline(`${id}-h-${idx}`, item.label, headColor, onLink, t, f, { size: 12.5, lh: "18px", linkSession: opts?.linkSession ?? null }),
            )),
        ))
        .child(div().w_full().min_w(0).px(12).py(9)
          .child(markdown(`${id}-b-${idx}`, item.body || " ", onLink, t, { ...opts, compact: true })));
      return opts?.petBox ? opts.petBox(card, `${id}-${idx}`, item.label ?? petLabel) : card;
    })),
  ));
  return grid;
}

function renderColumns(id, p, onLink, t, f, opts) {
  const cols = Array.isArray(p.columns) ? p.columns : [];
  if (!cols.length) return prose(id, p.text ?? " ", onLink, { ...opts, t });
  const perRow = cols.length <= 3 ? cols.length : 2;
  return renderPanelGrid(id, cols, perRow, onLink, t, f, opts, { headColor: f.tableHead, petLabel: "Column" });
}

function renderCards(id, p, onLink, t, f, opts) {
  const cards = Array.isArray(p.cards) ? p.cards : [];
  if (!cards.length) return prose(id, p.text ?? " ", onLink, { ...opts, t });
  const perRow = cards.length === 1 ? 1 : 2;
  return renderPanelGrid(id, cards, perRow, onLink, t, f, opts, { headColor: t.foreground, petLabel: "Card" });
}

function renderDetails(id, p, onLink, t, f, opts) {
  const blk = f.blocks;
  const foldKey = `details:${id}`;
  const fq = String(opts?.findQuery ?? "").trim().toLowerCase();
  const findHit = Boolean(fq && String(p.body ?? "").toLowerCase().includes(fq));
  const open = findHit || Boolean(opts?.isOpen?.(foldKey));
  const title = typeof p.title === "string" && p.title.trim() ? p.title.trim() : "Details";
  const head = h_flex().id(`det-h-${id}`).w_full().min_w(0).px(12).py(7).gap(7).items_center()
    .bg(blk.headerBg).cursor_pointer().hover((s) => s.bg(t.hover))
    .on_click((_e, cx) => opts?.toggleOpen?.(foldKey, cx))
    .child(icon(open ? "chevron-down" : "chevron-right", 12).text_color(t.muted))
    .child(div().flex_1().min_w(0).child(
      styledInline(`${id}-dt`, title, t.foreground, onLink, t, f, { size: 12.5, lh: "18px", linkSession: opts?.linkSession ?? null }),
    ))
    .child(div().flex_none().text_size(11).text_color(t.dim).child(open ? "Hide" : "Show"));
  const card = v_flex().id(`det-${id}`).w_full().min_w(0).rounded(10).overflow_hidden()
    .border_1().border_color(t.border).bg(t.surface)
    .child(head)
    .when(open, (e) => e.child(
      div().w_full().min_w(0).border_t_1().border_color(alpha(t.border, 0.7)).px(12).py(9)
        .child(markdown(`${id}-db`, p.body || " ", onLink, t, { ...opts, compact: true })),
    ));
  return opts?.petBox ? opts.petBox(card, id, title) : card;
}

function renderStats(id, p, onLink, t, f, opts) {
  const items = Array.isArray(p.items) ? p.items : [];
  if (!items.length) return div().w_full().min_w(0).child(markdown(`${id}-st`, p.body || " ", onLink, t, opts));
  const blk = f.blocks;
  const title = typeof p.title === "string" && p.title.trim() ? p.title.trim() : null;
  const perRow = items.length === 1 ? 1 : (items.length === 3 && items.every((x) => (x.label?.length ?? 0) <= 44)) ? 3 : 2;
  const rows = [];
  for (let i = 0; i < items.length; i += perRow) rows.push(items.slice(i, i + perRow));
  const card = v_flex().id(`stats-${id}`).w_full().min_w(0).rounded(10).overflow_hidden()
    .border_1().border_color(t.border).bg(t.surface)
    .when(Boolean(title), (e) => e.child(
      h_flex().w_full().min_w(0).px(12).py(7).gap(7).items_center()
        .bg(blk.headerBg).border_b_1().border_color(alpha(t.border, 0.7))
        .child(icon("sparkles", 12).text_color(blk.statValue))
        .child(div().flex_1().min_w(0).child(
          styledInline(`${id}-sh`, title, t.foreground, onLink, t, f, { size: 12.5, lh: "18px", linkSession: opts?.linkSession ?? null }),
        )),
    ))
    .children(rows.map((rowItems, ri) =>
      h_flex().w_full().min_w(0).items_stretch()
        .when(ri > 0, (e) => e.border_t_1().border_color(alpha(t.border, 0.65)))
        .children(rowItems.map((st, ci) => {
          const idx = ri * perRow + ci;
          const valRow = h_flex().w_full().min_w(0).flex_wrap().gap(5).items_center()
            .when(Boolean(st.before), (e) => e
              .child(div().flex_none().text_size(12.5).font_medium().text_color(t.dim).child(st.before))
              .child(div().flex_none().text_size(12).text_color(t.dim).child("→")))
            .child(div().flex_none().text_size(14.5).font_bold().text_color(blk.statValue).child(st.value))
            .when(Boolean(st.delta), (e) => e.child(
              div().flex_none().px(5).py(1).rounded(5).bg(blk.statDeltaBg)
                .text_size(10.5).font_semibold().text_color(blk.statDeltaFg).child(st.delta),
            ));
          return v_flex().flex_1().min_w(0).px(12).py(9).gap(3)
            .when(ci > 0, (e) => e.border_l_1().border_color(alpha(t.border, 0.65)))
            .child(valRow)
            .when(Boolean(st.label), (e) => e.child(
              inlineMarkdown(`${id}-sl-${idx}`, st.label, t.muted, onLink, t, { size: 12, lh: "17px", linkSession: opts?.linkSession ?? null }),
            ));
        })),
    ));
  return opts?.petBox ? opts.petBox(card, id, title ?? "Stats") : card;
}

function renderTree(id, p, onLink, t, f, opts) {
  const nodes = Array.isArray(p.nodes) ? p.nodes : [];
  if (!nodes.length) return div().w_full().min_w(0).child(markdown(`${id}-tr`, p.body || " ", onLink, t, opts));
  const blk = f.blocks;
  const title = typeof p.title === "string" && p.title.trim() ? p.title.trim() : null;
  const mono = monoFont();
  const card = v_flex().id(`tree-${id}`).w_full().min_w(0).rounded(10).overflow_hidden()
    .border_1().border_color(t.border).bg(t.surface)
    .when(Boolean(title), (e) => e.child(
      h_flex().w_full().min_w(0).px(12).py(7).gap(7).items_center()
        .bg(blk.headerBg).border_b_1().border_color(alpha(t.border, 0.7))
        .child(icon("folder", 12).text_color(blk.treeDir))
        .child(div().flex_1().min_w(0).child(
          styledInline(`${id}-th`, title, t.foreground, onLink, t, f, { size: 12.5, lh: "18px", linkSession: opts?.linkSession ?? null }),
        )),
    ))
    .child(v_flex().w_full().min_w(0).px(12).py(9).gap(1).font_family(mono).text_size(12.5).line_height("20px")
      .children(nodes.map((n, idx) =>
        h_flex().w_full().min_w(0).items_start()
          .child(div().flex_none().text_color(blk.treeGuide).child(n.prefix))
          .child(div().flex_1().min_w(0)
            .child(inlineMarkdown(`${id}-tn-${idx}`, n.text, n.isDir ? blk.treeDir : t.foreground, onLink, t, {
              size: 12.5, lh: "20px", weight: n.isDir ? "semibold" : "normal", linkSession: opts?.linkSession ?? null,
            }))),
      )));
  return opts?.petBox ? opts.petBox(card, id, title ?? "Tree") : card;
}

function renderEmbeddedCode(id, p, t, opts) {
  const lang = p.lang ?? null;
  const code = p.code ?? "";
  const lines = opts?.codeLines?.[`${lang ?? ""}\0${code}`] ?? null;
  const cardCtx = {
    t,
    mono: monoFont(),
    line: opts?.line ?? alpha(t.border, 0.7),
    codeBg: opts?.codeBg ?? t.background,
    expanded: { has: (k) => Boolean(opts?.isOpen?.(k)) },
    toggle: (k, cx) => opts?.toggleOpen?.(k, cx),
    copy: opts?.copy ?? (() => {}),
    copied: opts?.copied ?? (() => false),
  };
  return codeCard(id, lang, code, lines, Boolean(p.open), cardCtx);
}

function renderChunk(id, p, onLink, t, f, opts) {
  if (!t) return prose(id, p.text, onLink, opts);
  switch (p.kind) {
    case "heading": {
      const level = Math.max(1, Math.min(6, p.level ?? 1));
      const col = f.heading(level);
      const table = opts?.compact ? COMPACT_HEADING_STYLE : HEADING_STYLE;
      const st = table[level] ?? table[4];
      const title = stripHeading(p.text);
      return div().w_full().min_w(0)
        .when(level === 1, (e) => e.pb(4).border_b_1().border_color(f.h1Rule))
        .child(styledInline(id, title, col, onLink, t, f, { ...st, linkSession: opts?.linkSession ?? null }));
    }
    case "hr":
      return div().w_full().py(4).child(div().w_full().h(1).bg(f.hr));
    case "callout":
      return renderCallout(id, p, onLink, t, f, opts);
    case "steps":
      return renderSteps(id, p, onLink, t, f, opts);
    case "tabs":
      return renderTabs(id, p, onLink, t, f, opts);
    case "columns":
      return renderColumns(id, p, onLink, t, f, opts);
    case "cards":
      return renderCards(id, p, onLink, t, f, opts);
    case "details":
      return renderDetails(id, p, onLink, t, f, opts);
    case "stats":
      return renderStats(id, p, onLink, t, f, opts);
    case "tree":
      return renderTree(id, p, onLink, t, f, opts);
    case "code":
      return renderEmbeddedCode(id, p, t, opts);
    case "blockquote":
      return div().w_full().min_w(0).pl(12).pr(10).py(6).rounded_r(8)
        .border_l_2().border_color(f.quoteBar).bg(f.quoteBg)
        .child(markdown(`${id}-q`, p.body, onLink, t, opts));
    case "table":
      return renderTable(id, p, onLink, t, f, opts);
    case "list":
      return renderList(id, p.items, onLink, t, f, opts);
    default:
      return prose(id, opts?.preserveLineBreaks ? keepBreaks(p.text) : p.text, onLink, { ...opts, t });
  }
}

// Markdown as its chunks, spaced (one TextView when it's one plain chunk). `onLink`: prose().
/**
 * @param {string} id
 * @param {string} text
 * @param {OnLink} [onLink]
 * @param {any} [t]
 * @param {{ compact?: boolean, preserveLineBreaks?: boolean, onSelect?: OnSelect | null, findQuery?: string | null, findColor?: string | null, linkSession?: LinkSession | null, petBox?: ((el: any, id: string, label: string) => any) | null, codeLines?: Record<string, any> | null, codeBg?: any, line?: any, copy?: any, copied?: any, isOpen?: ((k: string) => boolean) | null, toggleOpen?: ((k: string, cx: any) => void) | null, activeTab?: ((k: string, n: number) => number) | null, setTab?: ((k: string, idx: number, cx: any) => void) | null }} [opts]
 */
export function markdown(id, text, onLink, t, opts) {
  const parts = mdChunks(picturesAsLinks(text || " "));
  const f = t ? flavorPalette(t) : null;
  if (parts.length === 1) return renderChunk(id, parts[0], onLink, t, f, opts);
  const compact = Boolean(opts?.compact);
  return v_flex().min_w(0).children(parts.map((p, j) => div().pt(above(p.heading, parts[j - 1], compact)).child(renderChunk(`${id}-${j}`, p, onLink, t, f, opts))));
}

// Whether a block starts or ends with a heading (for the space around it).
function edges(b) {
  if (b.type !== "markdown") return { first: false, last: false };
  const lines = (b.text ?? "").split("\n").filter((l) => l.trim());
  return { first: HEADING.test(lines[0] ?? ""), last: HEADING.test(lines[lines.length - 1] ?? "") };
}

function renderOneBlock(b, key, it, c, gap) {
  // A finished block's retained view (main.js, retained.js) goes into the element it would be in; one that
  // was released comes back null, and the block draws inline as a streaming one does.
  const mounted = (wrap) => c.mountView?.(key, (view) => div().pt(gap).child(wrap(view))) ?? null;
  let el;
  if (b.type === "code") {
    // Its `!` commands (bang.js): a bar under it for each run.
    const runs = c.runBang && !b.open ? runsInCode(b.code ?? "") : [];
    const boxed = (x) => (c.petBox ? c.petBox(div().w_full().min_w(0).child(x), key, "Code") : x);
    const withRuns = (x) => (runs.length ? v_flex().min_w(0).gap(6).child(x).children(runs.map((r, j) => runBar(`${key}:${j}`, r, runs.length > 1, c, it.id))) : x);
    const live = !b.open && mounted((view) => withRuns(boxed(view)));
    if (live) return live;
    el = withRuns(boxed(codeCard(key, b.lang, b.code ?? "", b.lines, b.open, c)));
  }
  else if (b.type === "mermaid") el = c.petBox ? c.petBox(mermaid(key, b, c), key, "Diagram") : mermaid(key, b, c);
  else if (b.type === "image") el = picture(key, b, c);
  else {
    const live = mounted((view) => view);
    if (live) return live;
    const tabsMap = streamTabState(c.expanded);
    el = markdown(`md-${key.replace(/[^a-z0-9_-]/gi, "-")}`, b.text, c.onLink, c.t, {
      onSelect: c.onSelect ? (vid, sel, src, cx) => c.onSelect(vid, sel, { itemId: it.id, source: src }, cx) : null,
      findQuery: c.findQuery ?? null,
      findColor: c.findColor ?? null,
      linkSession: c.linkSession ?? null,
      petBox: c.petBox ?? null,
      codeLines: b.codeLines ?? null,
      codeBg: c.codeBg,
      line: c.line,
      copy: c.copy,
      copied: c.copied,
      isOpen: (k) => Boolean(c.expanded?.has(k)),
      toggleOpen: (k, cx) => c.toggle?.(k, cx),
      activeTab: (k, n) => {
        const v = tabsMap?.get(k) ?? 0;
        return v >= 0 && v < n ? v : 0;
      },
      setTab: (k, idx, cx) => {
        tabsMap?.set(k, idx);
        c.toggle?.(`tabtick:${k}`, cx);
      },
    });
  }
  return div().pt(gap).child(el);
}

// Collapsible Verification section (`### Verification`, `## Tests`, etc.): starts collapsed behind a
// clickable arrow when checks pass, and auto-expands when any check failed, errored, was skipped, or couldn't run.
function verificationSection(entry, it, c, gap) {
  const t = c.t;
  const toggleKey = `verif:${it.id}:${entry.index}`;
  const open = verificationOpen(entry, c.expanded, toggleKey, c.findQuery);
  const meta = entry.hasIssues ? "Check issues" : entry.itemCount > 0 ? plural(entry.itemCount, "check") : null;
  const head = h_flex()
    .id(`verif-${toggleKey.replace(/[^a-z0-9_-]/gi, "-")}`)
    .h(26)
    .px(6)
    .gap(6)
    .items_center()
    .rounded(6)
    .cursor_pointer()
    .hover((s) => s.bg(t.hover))
    .on_click((_e, cx) => c.toggle(toggleKey, cx))
    .child(icon(open ? "chevron-down" : "chevron-right", 12).text_color(entry.hasIssues ? t.blocked : t.dim))
    .child(icon(entry.hasIssues ? "alert" : entry.confirmed ? "check" : "info", 12).text_color(entry.hasIssues ? t.blocked : entry.confirmed ? t.ansi2 : t.dim))
    .child(div().text_size(13).font_medium().text_color(entry.hasIssues ? t.blocked : t.muted).child(entry.title))
    .when(Boolean(meta), (e) => e.child(div().text_size(11.5).text_color(entry.hasIssues ? t.blocked : t.dim).child(meta)));
  if (!open) return div().pt(gap).child(h_flex().child(head));
  let innerPrev = null;
  const inner = entry.blocks.map((item) => {
    const e = edges(item.block);
    const innerGap = above(e.first, innerPrev && { heading: innerPrev.last });
    innerPrev = e;
    return renderOneBlock(item.block, `${it.id}:${item.keySuffix}`, it, c, innerGap);
  });
  return v_flex().w_full().min_w(0).pt(gap).gap(4)
    .child(h_flex().child(head))
    .child(v_flex().w_full().min_w(0).ml(6).pl(10).border_l_2().border_color(entry.hasIssues ? alpha(t.blocked, 0.45) : t.border).children(inner));
}

/** An assistant message's rich blocks (render.ts), its text as one while it has none. @param {any} it @returns {any[]} */
export function replyBlocks(it) {
  return it.blocks?.length ? coalesceColonBlocks(it.blocks) : [{ type: "markdown", text: it.text ?? "" }];
}

// An assistant message's body.
export function blocks(it, c) {
  const entries = groupVerificationBlocks(replyBlocks(it));
  let prev = null;
  return v_flex().min_w(0).children(entries.map((entry) => {
    if (entry.kind === "verification") {
      const gap = above(true, prev && { heading: prev.last });
      prev = { first: true, last: false };
      return verificationSection(entry, it, c, gap);
    }
    const b = entry.block;
    const key = `${it.id}:${entry.keySuffix}`;
    const e = edges(b);
    const gap = above(e.first, prev && { heading: prev.last });
    prev = e;
    return renderOneBlock(b, key, it, c, gap);
  }));
}

// A `!` run under its code block: run it in the agent (c.runBang.here names
// it; the terminal view types `!command` into Claude Code, as Ctrl+! does) or
// in a new tab of the space. A run of several runs them in order, stopping at
// the first that fails. `named`: the block has more than one run, so each bar
// says which.
/** @param {string} key @param {string[]} run @param {boolean} named @param {any} c @param {string} [messageId] */
function runBar(key, run, named, c, messageId) {
  const t = c.t;
  const here = c.runBang.here;
  const remote = c.runBang.remote ?? null;
  const working = Boolean(c.runBang.working);
  const terminalWindow = Boolean(c.runBang.terminalWindow);
  const spawnTerm = terminalWindow && !remote;
  const line = oneLine(run);
  const st = c.runBang.stateOf?.(run, key, messageId) ?? null;
  const ranHere = Boolean(st?.ran && st.where === "agent");
  const ranTab = Boolean(st?.ran && st.where === "tab");
  const ranLocal = Boolean(st?.ran && st.where === "local");
  const queuedHere = Boolean(st?.queued && !st.ran && st.where === "agent");
  const queuedTab = Boolean(st?.queued && !st.ran && st.where === "tab");
  const btn = (
    /** @type {string} */ id,
    /** @type {string} */ ic,
    /** @type {string} */ label,
    /** @type {string} */ tip,
    /** @type {(e: any, cx: any) => void} */ fn,
    { done = false, queued = false } = {},
  ) =>
    h_flex().id(id).h(24).px(8).gap(6).flex_none().items_center().rounded(6).border_1()
      .border_color(done ? alpha(t.ansi2, 0.45) : queued ? alpha(t.accent, 0.4) : c.line)
      .when(done, (e) => e.bg(alpha(t.ansi2, 0.1)))
      .cursor_pointer()
      .text_size(11.5).text_color(done ? t.ansi2 : queued ? t.accent : t.muted)
      .hover((s) => s.bg(done ? alpha(t.ansi2, 0.16) : t.hover).text_color(done ? t.ansi2 : t.foreground))
      .tooltip(tip).on_click((e, cx) => fn(e, cx))
      .child(icon(done ? "check" : ic, 12).text_color(done ? t.ansi2 : queued ? t.accent : t.muted))
      .child(label);
  const what = run.length > 1 ? `${run.length} commands in order, stopping at the first that fails` : null;
  const cmdHint = run.length > 1 ? "…" : run[0];
  return h_flex().min_w(0).gap(6).flex_wrap().items_center()
    .when(Boolean(here) && line !== null, (e) => e.child(btn(
      `run-here-${key}`,
      working || queuedHere ? "clock" : "corner-up-right",
      queuedHere ? `Queued in ${here}` : working ? `Queue in ${here}` : `Run in ${here}`,
      ranHere
        ? `Executed in ${here} · Click to run again`
        : working
          ? `Queue !${cmdHint} in ${here}: runs automatically after this turn finishes`
          : `Types !${cmdHint} into ${here}: it runs there, and ${here} sees what it prints`,
      (e, cx) => c.runBang.run(run, "agent", cx, { queue: working, barKey: key, clicks: e?.click_count ?? null }),
      { done: ranHere, queued: queuedHere },
    )))
    // a new tab/terminal opens at once, so it never waits for the turn: only the run in the agent queues
    .child(btn(
      `run-tab-${key}`,
      queuedTab ? "clock" : "terminal",
      queuedTab ? (spawnTerm ? "Queued in new terminal" : "Queued in new tab") : (spawnTerm ? "Run in a new terminal" : "Run in a new tab"),
      ranTab
        ? (spawnTerm ? "Executed in a new terminal · Click to run again" : "Executed in a new tab · Click to run again")
        : spawnTerm
          ? "Spawns a new terminal window in this folder: for sudo or interactive commands"
          : remote
            ? `In a terminal of its own, in this space (on ${remote}): for a command that asks something`
            : "In a terminal of its own, in this space: for a command that asks something",
      (e, cx) => c.runBang.run(run, "tab", cx, { queue: false, barKey: key, clicks: e?.click_count ?? null }),
      { done: ranTab, queued: queuedTab },
    ))
    .when(Boolean(remote), (e) => e.child(btn(
      `run-local-${key}`,
      "square-terminal",
      terminalWindow ? "Run locally in terminal" : "Run locally in new tab",
      ranLocal
        ? (terminalWindow ? "Executed locally in a terminal · Click to run again" : "Executed locally in a new tab · Click to run again")
        : terminalWindow
          ? `Spawns a local terminal window on this computer instead of ${remote}`
          : `On this computer instead of ${remote}, in a local space's new tab`,
      (e, cx) => c.runBang.run(run, "local", cx, { queue: false, barKey: key, clicks: e?.click_count ?? null }),
      { done: ranLocal },
    )))
    .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).when(named, (e) => e.font_family(c.mono))
      .child(named ? `! ${run[0]}${run.length > 1 ? ` (+${run.length - 1})` : ""}` : what ?? ""));
}

function plainLines(code) {
  return code.replace(/\n$/, "").split("\n").map((l) => [{ text: l }]);
}

// A copy button that shows ✓ for 1.5 s after copying.
/**
 * @param {string} id
 * @param {string | (() => string)} text
 * @param {any} c
 * @param {{ size?: number, label?: string | null, ic?: string, tip?: string, doneTip?: string }} [opts]
 */
export function copyButton(id, text, c, { size = 12, label = null, ic = "copy", tip = "Copy", doneTip = "Copied" } = {}) {
  const t = c.t;
  const done = c.copied(id);
  return h_flex().id(`copy-${id}`).h(22).px(6).gap(5).items_center().rounded(6).cursor_pointer()
    .text_size(11.5).text_color(done ? t.ansi2 : t.dim).hover((s) => s.bg(t.hover).text_color(done ? t.ansi2 : t.foreground))
    .tooltip(done ? doneTip : tip).on_click((_e, cx) => c.copy(id, typeof text === "function" ? text() : text, cx))
    .child(icon(done ? "check" : ic, size)).when(Boolean(label), (e) => e.child(done ? doneTip : label));
}

// A code card: highlighted monospace lines, capped at CODE_CAP lines until
// "Show all N lines". The language and Copy sit in the card's top right corner.
// A finished block (codeview.js) shows them while the pointer is over it
// (c.codeHover) or just after a copy: at rest it is the code alone. A card drawn
// in place (a fence still streaming, with a spinner; a diagram's source) always does.
export function codeCard(key, lang, code, lines, open, c) {
  const t = c.t;
  const f = flavorPalette(t);
  // Streaming (open fence): plain lines, one text run each, far cheaper to
  // rebuild every flush; highlighting arrives when the fence closes.
  const all = lines?.length && !open ? lines : plainLines(code);
  const n = all.length;
  const full = c.expanded.has(`code:${key}`);
  const shown = full ? all.slice(0, RENDER_MAX) : all.slice(0, CODE_CAP);
  const more = n - shown.length;
  const corner = open || !c.codeBody || c.codeHover || c.copied(`code:${key}`)
    ? h_flex().absolute().top(4).right(4).h(26).pl(9).pr(2).gap(6).items_center().rounded(7)
      .bg(c.codeBg).border_1().border_color(c.line)
      .child(div().text_size(11.5).font_medium().text_color(lang ? f.langTag : t.dim).child(lang || "text"))
      .when(Boolean(open), (e) => e.child(spinner(11, t.dim)))
      .child(copyButton(`code:${key}`, code, c))
    : null;
  const rendered = shown.map((l) => codeLine(l, t, t.foreground));
  // A finished block (codeview.js) scrolls sideways and selects; a streaming one is clipped.
  const body = (c.codeBody ? c.codeBody(rendered, code.replace(/\n$/, "").split("\n").slice(0, shown.length))
    : v_flex().px(12).py(8).overflow_hidden().children(rendered))
    .font_family(c.mono).text_size(12.5).line_height(`${LINE_H}px`).text_color(t.foreground);
  const foot = more > 0 || (full && n > CODE_CAP)
    ? h_flex().id(`code-more-${key}`).h(28).px(12).items_center().gap(6).border_t_1().border_color(c.line).cursor_pointer()
      .text_size(11.5).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => c.toggle(`code:${key}`, cx))
      .child(icon(full ? "chevron-up" : "chevron-down", 12))
      .child(full ? (more > 0 ? `Showing ${shown.length} of ${n} lines · copy for the rest` : "Show less") : `Show all ${n} lines`)
    : null;
  return v_flex().relative().w_full().rounded(10).overflow_hidden().border_1().border_color(f.codeBorder || t.border).bg(c.codeBg)
    .child(body).children(foot ? [foot] : []).children(corner ? [corner] : []);
}

// A mermaid block: the host's SVG (click to enlarge, "Show source"), its
// ASCII fallback, or the source while the fence streams.
function mermaid(key, b, c) {
  const t = c.t;
  if (b.open || (!b.svg && !b.ascii?.length)) return codeCard(key, "mermaid", b.source ?? "", null, b.open, c);
  const src = c.expanded.has(`src:${key}`);
  const rel = b.svg ? (c.imageRel ? c.imageRel(b.svg) : homeRel(b.svg, appHome())) : null;
  // No picture to show yet (a host on another machine's, on its way here) and no ASCII: the source.
  if (!rel && !b.ascii?.length) return codeCard(key, "mermaid", b.source ?? "", null, false, c);
  const size = rel ? c.svgSize(b.svg) : null;
  const head = h_flex().h(30).pl(12).pr(6).gap(4).items_center().border_b_1().border_color(c.line)
    .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(b.error && !rel ? "mermaid · shown as text" : "mermaid"))
    .child(h_flex().id(`src-${key}`).h(22).px(6).gap(5).items_center().rounded(6).cursor_pointer().text_size(11.5).text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => c.toggle(`src:${key}`, cx))
      .child(icon("code", 12)).child(src ? "Hide source" : "Show source"))
    .when(Boolean(rel), (e) => e.child(h_flex().id(`zoom-${key}`).h(22).px(6).items_center().rounded(6).cursor_pointer().text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Enlarge").on_click((_e, cx) => c.enlarge(b.svg, size, cx))
      .child(icon("maximize", 12))))
    .child(copyButton(`code:${key}`, b.source ?? "", c));
  let body;
  if (rel) {
    // Fit the column, up to 1.4× the drawing's own size so its 13 px labels read like
    // the prose (a diagram drawn as large as it can be, not left small in a wide card),
    // and at most 640 px tall; the SVG's own aspect ratio once known (else a guess).
    let w = Math.min(c.colW - 26, Math.round((size?.w ?? 600) * 1.4));
    let h = size ? Math.round((w * size.h) / size.w) : 260;
    if (h > 640) { w = Math.round((w * 640) / h); h = 640; }
    // On hover a ⤢ at the top right says a click opens the zoomable viewer (the click is the body's).
    body = div().id(`svg-${key}`).relative().p(12).flex().justify_center().cursor_pointer().on_click((_e, cx) => c.enlarge(b.svg, size, cx))
      .on_hover((on, cx) => c.setSvgHover(key, on, cx))
      .child(image(rel).w(w).h(h))
      .when(c.svgHover === key, (e) => e.child(div().absolute().top(8).right(8).w(26).h(26).flex().items_center().justify_center()
        .rounded(6).bg(alpha(t.popover, 0.92)).border_1().border_color(t.input).text_size(14).text_color(t.foreground).child("⤢")));
  } else {
    body = v_flex().id(`ascii-${key}`).px(12).py(8).overflow_hidden().font_family(c.mono).text_size(12.5).line_height(`${LINE_H}px`)
      .children(b.ascii.map((l) => codeLine(l, t, t.foreground)));
  }
  return v_flex().w_full().rounded(10).overflow_hidden().border_1().border_color(t.border).bg(c.codeBg)
    .child(head).child(body)
    .when(src, (e) => e.child(div().border_t_1().border_color(c.line).child(codeCard(`${key}:src`, "mermaid", b.source ?? "", null, false, c))));
}

// A picture the answer shows on a line of its own (protocol v3.11): the host's copy of the file at
// its own size, at most the column's width and PICTURE_MAX_H tall, enlarged on a click; its words
// (the alt text) in a tooltip. Another machine's, still on its way here: its box, so the row keeps its
// height. One that can't be drawn: the line as a link, as the answer wrote it.
const PICTURE_MAX_H = 560;
function picture(key, b, c) {
  const t = c.t;
  const rel = c.imageRel ? c.imageRel(b.path) : homeRel(b.path, appHome());
  const size = b.size ?? (rel && /\.svg$/i.test(b.path ?? "") ? c.svgSize(b.path) : null);
  const room = Math.max(40, (c.colW ?? 640) - 2);
  let w = Math.min(room, size?.w ?? room);
  let h = size?.w ? Math.round((w * size.h) / size.w) : Math.round((w * 10) / 16);
  if (h > PICTURE_MAX_H) { w = Math.max(1, Math.round((w * PICTURE_MAX_H) / h)); h = PICTURE_MAX_H; }
  w = Math.max(1, w); h = Math.max(1, h);
  if (!rel && c.imagePending?.(b.path)) return div().id(`pic-${key}`).w(w + 2).h(h + 2).rounded(10).border_1().border_color(t.border).bg(t.hover);
  if (!rel) return markdown(`md-pic-${key}`, `[${(b.alt || "picture").replace(/[[\]]/g, "\\$&")}](<${b.src}>)`, c.onLink, t);
  let el = h_flex().id(`pic-${key}`).flex_none().cursor_pointer().rounded(10).overflow_hidden().border_1().border_color(t.border)
    .on_click((_e, cx) => c.enlarge(b.path, size, cx))
    .child(image(rel).w(w).h(h));
  if (b.alt) el = el.tooltip(b.alt);
  if (c.petBox) el = c.petBox(el, key, "Picture");
  return h_flex().child(el);
}

// Styled lines (tool output, file excerpts) in a mono box, with an optional
// line-number gutter starting at `first`. `fromHead`: show the first `cap` lines
// (for file reads/scripts) instead of the tail (for command output).
export function outputBox(key, lines, c, { first = null, cap = 400, fromHead = false, color } = {}) {
  const t = c.t;
  if (lines.length > 1 && !lines[lines.length - 1]?.some?.((x) => x.text)) lines = lines.slice(0, -1);
  const n = lines.length;
  const from = fromHead ? 0 : Math.max(0, n - cap);
  const shown = fromHead ? lines.slice(0, cap) : lines.slice(from);
  const gutterW = first != null ? Math.max(2, String(first + n).length) * 7.6 + 14 : 0;
  const rows = shown.map((l, i) => {
    const line = codeLine(l, t, color ?? t.muted);
    if (first == null) return line;
    return h_flex().flex_none().child(div().flex_none().w(gutterW).pr(10).text_color(t.dim).opacity(0.7).flex().justify_end().child(String(first + from + i)))
      .child(line);
  });
  // overflow_hidden() (instead of overflow_x_scroll/overflow_scroll) avoids GPUI
  // swallowing vertical scroll-wheel events over inline tool previews; long tool
  // outputs (> TOOL_PREVIEW lines) render in a retained CodeView with JS scrolling.
  return v_flex().id(`out-${key}`).w_full().items_start().overflow_hidden().font_family(c.mono).text_size(12).line_height(`${LINE_H - 1}px`)
    .when(from > 0, (e) => e.child(div().flex_none().text_size(11).text_color(t.dim).child(`… ${plural(from, "earlier line")}`)))
    .child(v_flex().flex_none().items_start().children(rows));
}

// diffLines (protocol v2): gutter with old/new numbers, +/− tints, highlighted spans.
export function diffView(key, lines, c, { cap = 600 } = {}) {
  const t = c.t;
  const shown = lines.filter((l) => l.kind !== "meta").slice(0, cap); // the card's title names the file
  const maxN = Math.max(...shown.map((l) => Math.max(l.old ?? 0, l.new ?? 0)), 9);
  const nw = String(maxN).length * 7.4 + 8;
  const rows = shown.map((l) => {
    if (l.kind === "hunk" || l.kind === "meta") {
      return h_flex().flex_none().h(LINE_H + 3).items_center().px(8).bg(alpha(t.ansi4, 0.07)).text_color(t.dim)
        .child(codeLine(l.spans, t, t.dim));
    }
    const add = l.kind === "add", del = l.kind === "del";
    const tint = add ? alpha(t.ansi2, 0.13) : del ? alpha(t.ansi1, 0.13) : null;
    let row = h_flex().flex_none().min_w_full()
      .child(div().flex_none().w(nw).pr(6).flex().justify_end().text_color(t.dim).opacity(0.75).child(l.old != null && !add ? String(l.old) : ""))
      .child(div().flex_none().w(nw).pr(6).flex().justify_end().text_color(t.dim).opacity(0.75).child(l.new != null && !del ? String(l.new) : ""))
      .child(div().flex_none().w(16).text_color(add ? t.ansi2 : del ? t.ansi1 : t.dim).child(add ? "+" : del ? "−" : " "))
      .child(codeLine(l.spans, t, t.foreground));
    if (tint) row = row.bg(tint);
    return row;
  });
  return v_flex().id(`diff-${key}`).w_full().rounded(6).overflow_scroll().bg(c.codeBg).py(4)
    .font_family(c.mono).text_size(12).line_height(`${LINE_H}px`)
    .child(v_flex().flex_none().min_w_full().items_start().children(rows))
    .when(lines.length > cap, (e) => e.child(div().flex_none().px(8).text_size(11).text_color(t.dim).child(`… ${plural(lines.length - cap, "more line")}`)));
}

// A unified diff as text (v1 hosts): +/− tints only.
export function textDiff(key, text, c) {
  const lines = (text ?? "").replace(/\n$/, "").split("\n").slice(0, 600);
  let o = null, n = null;
  const dl = lines.map((l) => {
    const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(l);
    if (m) { o = Number(m[1]); n = Number(m[2]); return { kind: "hunk", spans: [{ text: l }] }; }
    if (l.startsWith("+++") || l.startsWith("---")) return { kind: "meta", spans: [{ text: l }] };
    if (l.startsWith("+")) return { kind: "add", new: n != null ? n++ : null, spans: [{ text: l.slice(1) }] };
    if (l.startsWith("-")) return { kind: "del", old: o != null ? o++ : null, spans: [{ text: l.slice(1) }] };
    const r = { kind: "ctx", old: o != null ? o++ : null, new: n != null ? n++ : null, spans: [{ text: l.replace(/^ /, "") }] };
    return r;
  });
  return diffView(key, dl, c);
}
