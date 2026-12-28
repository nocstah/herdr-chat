// Timeline rows → elements: user bubbles, assistant prose and rich blocks,
// thinking, tool cards (bash, read, edit diff, write, search, generic),
// work groups, notices, the turn footer, the hover action row and the live
// activity line (visual-v2.md §2, §3, §5, §6).
//
// `c` is the render context from main.js: theme `t`, `mono`, sets/maps of
// UI state (`expanded`, `full`), the column width `colW`, and the actions
// (toggle, more, copy, copied, enlarge, svgSize, openFile, editResend,
// hover, setHover, svgHover, setSvgHover, groupOpen, modelName, now), and
// traceThumb, debug only: the box each thumbnail is drawn at (the dump's thumbsSeen), and
// petBox(el, id, label), set while desk pets can stand on this chat's boxes: every card is given to it (pet-boxes.js).

import { div } from "gpui-kit";
import { v_flex, h_flex, TextView } from "gpui-base";
import { absTime, alpha, count, duration, fileChip, icon, money, plural, relTime, shortPath, spinner, thumbnail, typedText, unwrapHc, unwrapTeammate } from "./util.js";
import { blocks, copyButton, dialogMarkdown, diffView, markdown, outputBox, prose, selectablePlain, streamTabState, textDiff } from "./rich.js";
import { cardLive, defaultOpen, groupCards, groupSummary, thinkingOpen, thinkingPreview } from "./rows.js";
import { SPACE } from "./space.js";
import { keepBreaks } from "./lines.js";
import { verbatimUserMarkdown } from "./paste.js";
import { flavorPalette, findMatchRanges, toolVerb } from "./flavor.js";
import { quickReplyView } from "./quick-reply.js";
import { formatForChat } from "./chat-copy.js";
import { assistantCopyText, assistantErrorText, noticeText, planCopyText, toolCopyText } from "./selcopy.js";
import { formatCodexRepliesText, parseCodexQuestionReply, parseSystemEnvelope, provenanceLabel } from "./envelopes.js";
import { ADVISOR_FOLD_LIMIT, advisorAgeTooltip, isAdvisorReportType, parseAdvisorItem } from "./advisor.js";
import { foldReport, formatReportText, reportSeverity } from "./report.js";

export const TOOL_PREVIEW = 20;

const secsSince = (ts, c) => Math.max(0, Math.floor((c.now - ts) / 1000));

function mono(text, c, color, size = 12) {
  return div().font_family(c.mono).text_size(size).line_height("18px").text_color(color ?? c.t.muted).child(text);
}

const LINE_CACHE = new Map();
export function asLines(text) {
  const s = text ?? "";
  const hit = LINE_CACHE.get(s);
  if (hit) return hit;
  const lines = s.replace(/\n$/, "").split("\n").map((l) => [{ text: l }]);
  if (LINE_CACHE.size >= 32) LINE_CACHE.delete(LINE_CACHE.keys().next().value);
  LINE_CACHE.set(s, lines);
  return lines;
}

/** Shared output spec for `toolBody` and `main.js` retained output views. */
export function toolOutputSpec(it, fullText = null) {
  const d = it.detail ?? { type: "generic", tool: it.name };
  const isDiff = d.type === "edit" && (d.diffLines?.length || d.diff);
  const out = fullText ?? it.output ?? "";
  if (!out || (isDiff && it.name !== "fileChange")) return null;
  const lines = fullText == null && it.outputLines?.length ? it.outputLines : asLines(out);
  const headFirst = d.type === "read" || d.type === "script";
  const lineText = (i) => lines[i]?.map?.((s) => s.text).join("") ?? "";
  const alreadyNumbered = /^\s*\d+[\t│|:]/.test(lineText(0))
    || (/^(?:Showing lines|Lines|Total Lines)/i.test(lineText(0)) && /^\s*\d+[\t│|:]/.test(lineText(1)));
  const numbered = d.type === "read" && !alreadyNumbered;
  return {
    out,
    lines,
    headFirst,
    first: numbered ? d.offset ?? 1 : null,
    colorKey: d.type === "read" ? "foreground" : "muted",
  };
}

// A row of the timeline (rows.js) → its element, before the column wrapper.
// Rows carry no vertical padding of their own: `r.gap` (space.js) is the
// space above each one.
export function row(r, c) {
  return div().min_w(0).pt(r.gap ?? 0).child(rowBody(r, c));
}

function rowBody(r, c) {
  if (r.kind === "group") return group(r, c);
  if (r.kind === "footer") return actions(null, r.footer, c);
  if (r.kind === "activity") return activity(c);
  if (r.kind === "recap") return c.recapFooterEl ?? null;
  return item(r.item, c, r.footer, r.slot);
}

// `slot`: an answer that ends its turn keeps its actions and footer in a row
// under it (inside the turn gap); otherwise they show over its last line on hover.
export function item(it, c, footer, slot = true) {
  switch (it.kind) {
    case "user": return user(it, c);
    case "assistant": return assistant(it, c, footer, slot);
    case "thinking": return thinking(it, c);
    case "tool": return tool(it, c, { flat: !String(it.toolCallId ?? "").startsWith("you-") });
    case "notice": return notice(it, c);
    case "custom": return custom(it, c);
    case "plan": return plan(it, c);
    default: return div().text_color(c.t.dim).child(`(${it.kind})`);
  }
}

// Thumbnails of image files within 320 × 320 and 60 % of the column, never
// enlarged; a click enlarges. `sizes`: each file's pixel size from the host
// (protocol.md v3.7), so the row has its final height in its first frame.
// Without one (an older host), a 16:10 box. A file image() can't show
// (outside the app home) is a named chip.
function images(paths, sizes, owner, c, thumbs = null) {
  if (!paths?.length) return null;
  const maxW = Math.min(320, c.colW * 0.6);
  return h_flex().gap(8).flex_wrap().children(paths.map((path, i) => {
    const size = sizes?.[i] ?? null;
    const thumbPath = thumbs?.[i] ?? null;
    const k = size && Math.min(1, maxW / size.w, 320 / size.h);
    const [w, h] = (size ? [size.w * k, size.h * k] : [maxW, (maxW * 10) / 16]).map((v) => Math.max(1, Math.round(v)));
    return thumbnail(`img-${owner}-${i}`, { path, thumbPath, size }, w, h, c)
      ?? fileChip(`img-${owner}-${i}`, path.split("/").pop(), c.t).cursor_pointer().on_click((_e, cx) => c.enlarge(path, size, cx));
  }));
}

// Under a message: when it was, copy (Markdown + chat-ready plain text for agent replies), and (user) edit and resend. Fades in
// on hover; the run's footer, when given, stays (Clean leaves it out).
function actions(it, footer, c, { align = "start", text, chatCopy = false, editable = true } = {}) {
  const t = c.t;
  const on = it && c.hover === it.id;
  const rawText = text ?? it?.text ?? "";
  const btn = (id, ic, tip, fn) => h_flex().id(id).h(22).w(24).items_center().justify_center().rounded(6).cursor_pointer()
    .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tip).on_click(fn).child(icon(ic, 12.5));
  const acts = it ? h_flex().gap(2).items_center().opacity(on ? 1 : 0).transition("opacity", { duration: 120, easing: "ease-out" })
    .child(div().id(`ts-${it.id}`).px(4).text_size(11).text_color(t.dim).tooltip(absTime(it.ts)).child(relTime(it.ts, c.now)))
    .when(on, (e) => e.child(copyButton(`msg:${it.id}`, rawText, c, { size: 12.5, tip: chatCopy ? "Copy Markdown" : "Copy" }))
      .when(chatCopy && Boolean(rawText), (x) => x.child(copyButton(`msg-chat:${it.id}`, () => formatForChat(rawText), c, {
        size: 12,
        label: "Chat",
        tip: "Copy for chat (Telegram, WhatsApp…)",
      })))
      .when(editable && it.kind === "user" && !c.readOnly, (x) => x.child(btn(`edit-${it.id}`, "pencil", "Edit and resend", (_e, cx) => c.editResend(it, cx))))
      .when(it.kind === "assistant" && !c.readOnly, (x) => x.child(btn(`quote-${it.id}`, "quote", "Quote in your reply: your selection, else all of it",
        (/** @type {any} */ _e, /** @type {import("gpui-kit").Context} */ cx) => c.quote(it, cx, rawText)))))
    : null;
  let foot = null;
  if (footer && !c.plainMode) {
    const parts = [];
    if (footer.model) parts.push(c.modelName(footer.model));
    if (footer.ms) parts.push(duration(footer.ms));
    if (footer.output) parts.push(`${count(footer.output)} tok`);
    if (footer.cost != null && c.showCost !== false) parts.push(money(footer.cost));
    const tip = [`in ${count(footer.input)} · out ${count(footer.output)}`, footer.cache ? `cache ${count(footer.cache)}` : null]
      .filter(Boolean).join(" · ");
    foot = div().id(`foot-${it?.id ?? "run"}`).text_size(11).text_color(t.dim).tooltip(tip).child(parts.join(" · "));
  }
  return h_flex().h(SPACE.slot).gap(8).items_center().when(align === "end", (e) => e.justify_end())
    .children(foot ? [foot] : []).children(acts ? [acts] : []);
}

// A message's row: its hover actions, and its right-click menu (Copy for the text selected, Copy message: `text`, Copy original when it isn't what the card shows, plus pane actions).
function hoverable(el, it, c, text = it.text, original = null) {
  return el.id(`msg-${it.id}`).on_hover((h, cx) => c.setHover(it.id, h, cx))
    .on_mouse_down("right", (_e, cx) => {
      cx.stop_propagation();
      c.messageMenu?.(it, text ?? "", original, cx);
    });
}

// A long message of yours (a pasted log, a spec) folds to its first lines in
// its bubble, with "Show full message" under them; Copy and Edit take it whole.
const USER_LINES = 12;
function user(it, c) {
  const t = c.t;
  const tm = unwrapTeammate(it.text);
  const teammate = it.source === "teammate" ? (it.from || tm.author) : tm.author;
  const env = teammate ? { from: null, text: tm.author ? tm.text : it.text } : unwrapHc(it.text);
  const from = teammate ? null : (it.from ?? env.from);
  const text = teammate ? env.text : (env.from ? env.text : it.text);
  if (from) return report(it, from, text, c); // an `hc send` report (external, or queued first)
  if (!teammate) {
    const sysEnv = parseSystemEnvelope(it);
    if (sysEnv) return systemCard(it, sysEnv, c);
  }
  const tags = [];
  if (teammate) {
    const isMe = Boolean(c.viewerName && teammate === c.viewerName);
    tags.push(
      h_flex().gap(5).items_center()
        .child(div().px(6).py(1).rounded(5).bg(alpha(t.accent, 0.16)).text_size(10.5).font_semibold().text_color(t.accent)
          .child(isMe ? `${teammate} (you)` : teammate))
        .child(div().text_size(10.5).text_color(t.dim).child("teammate")),
    );
  } else {
    const prov = provenanceLabel(it, { isTerminalView: Boolean(c.terminalView) });
    if (prov) tags.push(div().child(prov));
  }
  if (it.images) tags.push(h_flex().gap(4).items_center().child(icon("image", 11)).child(plural(it.images, "image")));
  const codexReplies = !teammate && !it.skill ? parseCodexQuestionReply(text) : null;
  if (codexReplies) {
    const f = flavorPalette(t);
    const b = SPACE.bubble;
    const copyText = formatCodexRepliesText(codexReplies);
    return hoverable(v_flex().items_end(), it, c, copyText, it.text)
      .child(v_flex().relative().max_w(Math.round(c.colW * 0.85)).gap(8).px(b.x).py(b.y).rounded(b.r).bg(t.raised).border_1().border_color(f.userBorder)
        .when(Boolean(c.petBox), (e) => c.petBox(e, it.id, "Your message"))
        .child(div().absolute().right_full().bottom(2).pr(6).child(actions(it, null, c, { align: "end", text: copyText, editable: false })))
        .when(tags.length > 0, (e) => e.child(h_flex().gap(8).text_size(11).text_color(t.dim).children(tags)))
        .children(codexReplies.map((pair, idx) => {
          const vid = `qa-${it.id}-${idx}`;
          const md = verbatimUserMarkdown(pair.answer) || " ";
          let view = TextView.markdown(vid, md).selectable(true);
          if (typeof view.raw_html === "function") view = view.raw_html(false);
          if (c.onSelect && typeof view.on_selection_change === "function") {
            view = view.on_selection_change((sel, cx) => c.onSelect(vid, sel, { itemId: it.id, source: md }, cx));
          }
          return v_flex().gap(2)
            .when(Boolean(pair.question), (e) => e.child(dialogMarkdown(`qa-q-${it.id}-${idx}`, pair.question, t, c, {
              size: 11.5, lh: "16px", muted: true, itemId: it.id,
            })))
            .child(div().text_size(14).line_height(`${SPACE.lineH}px`).child(c.onLink ? view.on_link_click(c.onLink) : view));
        })));
  }
  // The actions sit left of the bubble, on its last line: no extra height.
  // The bubble is the column's own child, aligned right, so it is as wide as
  // its text up to its max: as an item of a row it was laid out at a fraction
  // of that (a two-line message took four). The actions are placed against its
  // left edge, outside the layout.
  const f = flavorPalette(t);
  const b = SPACE.bubble;
  const lines = (text ?? "").split("\n");
  const long = lines.length > USER_LINES + 2 || (text ?? "").length > 1500;
  const open = !long || c.expanded.has(`user:${it.id}`);
  const shown = open ? text : lines.slice(0, USER_LINES).join("\n").slice(0, 1200).trimEnd() + "\n\n…";
  const body = (key) => {
    const vid = `md-${it.id}${key}${open ? "" : "-f"}`;
    const md = verbatimUserMarkdown(shown) || " ";
    let view = TextView.markdown(vid, md).selectable(true);
    if (typeof view.raw_html === "function") view = view.raw_html(false);
    if (c.findQuery && c.findColor && typeof view.highlight_range === "function") {
      for (const r of findMatchRanges(md, c.findQuery)) view = view.highlight_range(r.start, r.end, c.findColor);
    }
    if (c.onSelect && typeof view.on_selection_change === "function") {
      view = view.on_selection_change((sel, cx) => c.onSelect(vid, sel, { itemId: it.id, source: md }, cx));
    }
    return div().text_size(14).line_height(`${SPACE.lineH}px`).child(c.onLink ? view.on_link_click(c.onLink) : view);
  };
  const more = long ? [h_flex().id(`user-more-${it.id}`).gap(4).items_center().text_size(11.5).text_color(t.accent).cursor_pointer()
    .on_click((_e, cx) => c.toggle(`user:${it.id}`, cx))
    .child(icon(open ? "chevron-up" : "chevron-down", 11)).child(open ? "Show less" : `Show full message · ${plural(lines.length, "line")}`)] : [];
  const skill = it.skill;
  // What the agent got for the skill, under its pill once opened.
  const skillBody = Boolean(skill?.body) && c.expanded.has(`skill:${it.id}`)
    ? [div().pl(12).border_l_1().border_color(t.border).text_size(12.5).line_height("19px").text_color(t.muted).child(prose(`skill-${it.id}`, skill.body, undefined, {
      onSelect: c.onSelect ? (vid, sel, src, cx) => c.onSelect(vid, sel, { itemId: it.id, source: src }, cx) : null,
      findQuery: c.findQuery ?? null,
      findColor: c.findColor ?? null,
    }))]
    : [];
  // A skill: its pill, then the message: beside it when that is one short line,
  // else under it (as the bubble's own rows: a nested column sizes the text too narrow).
  let content;
  if (!skill) content = text || !it.imagePaths?.length ? [body("")] : [];
  else if (!text) content = [h_flex().child(skillPill(it, c)), ...skillBody];
  else if (!text.includes("\n") && text.length <= 80) content = [h_flex().gap(8).items_center().child(skillPill(it, c)).child(body("-i").flex_1().min_w(0)), ...skillBody];
  else content = [h_flex().child(skillPill(it, c)), ...skillBody, body("-s")];
  return hoverable(v_flex().items_end(), it, c, typedText(it, text))
    .child(v_flex().relative().max_w(Math.round(c.colW * 0.85)).gap(6).px(b.x).py(b.y).rounded(b.r).bg(t.raised).border_1().border_color(teammate ? alpha(t.accent, 0.42) : f.userBorder)
      .when(Boolean(c.petBox), (e) => c.petBox(e, it.id, teammate ? "Teammate's message" : "Your message"))
      .child(div().absolute().right_full().bottom(2).pr(6).child(actions(it, null, c, { align: "end", text: typedText(it, text) })))
      .when(tags.length > 0, (e) => e.child(h_flex().gap(8).text_size(11).text_color(t.dim).children(tags)))
      .children(content)
      .children(more)
      .children([images(it.imagePaths, it.imageSizes, it.id, c, it.imageThumbs)].filter(Boolean)))
    .when(Boolean(it.quickReply), (e) => e.child(div().w_full().pt(10).child(quickReplyView(it.quickReply, it.id, t, {
      onLink: c.onLink,
      opts: {
        onSelect: c.onSelect ? (vid, sel, src, cx) => c.onSelect(vid, sel, { itemId: it.id, source: src }, cx) : null,
        findQuery: c.findQuery ?? null, findColor: c.findColor ?? null,
      },
    }))));
}

// The skill a message ran: a tinted pill with its name. Its file shows on
// hover; a click shows what the agent got (when the agent says).
function skillPill(it, c) {
  const t = c.t;
  const s = it.skill;
  const open = c.expanded.has(`skill:${it.id}`);
  const tip = [s.path ? s.path.replace(/^\/Users\/[^/]+/, "~") : `/${s.command}`, s.body ? (open ? "click to hide it" : "click to read it") : null].filter(Boolean).join(" · ");
  return h_flex().id(`skill-pill-${it.id}`).flex_none().h(22).px(7).gap(5).items_center().rounded(6)
    .bg(alpha(t.accent, 0.14)).text_color(t.accent).text_size(12).font_medium().tooltip(tip)
    .when(Boolean(s.body), (e) => e.cursor_pointer().hover((x) => x.bg(alpha(t.accent, 0.22))).on_click((_e, cx) => c.toggle(`skill:${it.id}`, cx)))
    .child(icon("book", 12)).child(s.name)
    .when(Boolean(s.body), (e) => e.child(icon(open ? "chevron-up" : "chevron-down", 10)));
}

// A message another agent sent with `hc send` (a subagent's report, `<hc from=…>`):
// left-aligned like the agent's side, a card headed "↩ from t7 review", the body as
// rich markdown (with automatic structure for dense single-line walls of text), folded
// cleanly at block/word boundaries when long (a click on the header or "Show all" opens it).
function report(it, from, text, c) {
  const t = c.t;
  const f = flavorPalette(t);
  const rawText = String(text ?? "");
  const formatted = formatReportText(rawText);
  const display = formatted.text;
  const folded = foldReport(display);
  const long = folded.long;
  const findHit = Boolean(c.findQuery && c.findItem === it.id);
  const open = !long || findHit || c.expanded.has(`report:${it.id}`);
  const shown = open ? display : folded.preview;
  const sev = reportSeverity(rawText);
  const accentColor = sev === "critical" ? t.ansi1 : sev === "high" ? t.blocked : (t.ansi6 ?? t.dim);
  const borderColor = sev === "critical" ? alpha(t.ansi1, 0.42) : sev === "high" ? alpha(t.blocked, 0.38) : t.border;
  const headerBg = sev === "critical"
    ? alpha(t.ansi1, f.dark ? 0.11 : 0.06)
    : sev === "high"
      ? alpha(t.blocked, f.dark ? 0.11 : 0.06)
      : f.blocks.headerBg;
  const copyText = formatted.changed ? display : rawText;
  // Its actions sit in the header (a click there doesn't fold the card): no row under it.
  const acts = h_flex().id(`report-acts-${it.id}`).flex_none().on_click((_e, cx) => cx.stop_propagation()).child(actions(it, null, c, { text: copyText, chatCopy: true }));
  // Resolve the sender short code (`from` = "t242" or "t242 review") into a clickable session chip when known.
  const fromToken = String(from ?? "").trim().split(/\s+/)[0] ?? "";
  const fromSession = fromToken && c.resolveSession ? c.resolveSession(fromToken) : null;
  const fromCanJump = Boolean(fromSession?.alive && !fromSession.isSelf && c.openSession);
  const fromDisplay = fromSession
    ? (fromSession.alive ? `${fromSession.label} (${fromSession.bare})` : `${fromSession.label} (closed)`)
    : from;
  const fromEl = fromCanJump
    ? h_flex().id(`report-from-${it.id}`).flex_none().max_w(320).px(6).h(20).gap(4).items_center().rounded(5)
      .bg(alpha(t.accent, 0.14)).border_1().border_color(alpha(t.accent, 0.38)).cursor_pointer()
      .hover((s) => s.bg(alpha(t.accent, 0.24)).border_color(alpha(t.accent, 0.75)))
      .tooltip(`Jump to ${fromDisplay}`)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); c.openSession(fromSession.address, cx); })
      .child(div().min_w(0).truncate().font_medium().text_color(t.foreground).child(fromDisplay))
      .child(div().flex_none().text_size(11).text_color(t.accent).child("↗"))
    : div().min_w(0).truncate().font_medium().text_color(fromSession && !fromSession.alive ? t.muted : t.foreground).child(fromDisplay);
  const tabsMap = streamTabState(c.expanded);
  const mdOpts = {
    compact: true,
    preserveLineBreaks: true,
    onSelect: c.onSelect ? (vid, sel, src, cx) => c.onSelect(vid, sel, { itemId: it.id, source: src }, cx) : null,
    findQuery: c.findQuery ?? null,
    findColor: c.findColor ?? null,
    linkSession: c.linkSession ?? null,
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
  };
  return hoverable(v_flex(), it, c, copyText, formatted.changed ? rawText : null)
    .child(v_flex().id(`report-${it.id}`).w_full().rounded(10).border_1().border_color(borderColor).bg(t.surface).overflow_hidden()
      .when(Boolean(c.petBox), (e) => c.petBox(e, it.id, "Report"))
      .child(h_flex().id(`report-head-${it.id}`).h(30).px(10).gap(7).items_center().bg(headerBg).text_size(12).text_color(t.muted)
        .when(long, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => c.toggle(`report:${it.id}`, cx)))
        .child(icon("corner-up-right", 12).text_color(accentColor))
        .child(div().flex_none().child("from"))
        .child(fromEl)
        .child(div().flex_1())
        .child(acts)
        .when(long, (e) => e.child(h_flex().flex_none().gap(4).items_center().text_size(11.5).text_color(t.dim)
          .child(open ? "Fold" : folded.badge).child(icon(open ? "chevron-up" : "chevron-down", 11)))))
      .child(div().border_t_1().border_color(c.line).px(12).py(9).cursor_text().text_size(13.5).line_height("20px").text_color(t.foreground)
        .child(markdown(`rp-${it.id}-${open ? 1 : 0}`, shown || " ", c.onLink, t, mdOpts)))
      .when(long && !open, (e) => e.child(h_flex().id(`report-more-${it.id}`).px(12).pb(8).gap(4).items_center().text_size(11.5).text_color(t.accent).cursor_pointer()
        .on_click((_e, cx) => c.toggle(`report:${it.id}`, cx))
        .child(icon("chevron-down", 11))
        .child(folded.moreLabel))));
}

// A compact left-aligned event card for automated/system notifications (`<task-notification>`,
// bare `<hc>…</hc>`, `<herdr-news>`, `<herdr-setting>`). Collapsed to one line by default;
// clicking the header (or matching via Find) opens details, metadata, output link, and result.
function systemCard(it, ev, c) {
  const t = c.t;
  const findHit = Boolean(c.findQuery && c.findItem === it.id);
  const open = ev.hasDetails && (findHit || c.expanded.has(`env:${it.id}`));
  const toneColor = ev.tone === "error" ? t.ansi1 : ev.tone === "warn" ? t.blocked : ev.tone === "ok" ? t.ansi2 : (t.ansi6 ?? t.dim);
  const borderColor = ev.tone === "error" ? alpha(t.ansi1, 0.42) : ev.tone === "warn" ? alpha(t.blocked, 0.36) : t.border;
  const acts = h_flex().id(`env-acts-${it.id}`).flex_none().on_click((_e, cx) => cx.stop_propagation())
    .child(actions(it, null, c, { text: ev.copyText, editable: false }));

  let sessionChip = null;
  if (ev.terminalToken) {
    const sess = c.resolveSession ? c.resolveSession(ev.terminalToken) : null;
    const canJump = Boolean(sess?.alive && !sess.isSelf && c.openSession);
    const label = sess ? (sess.alive ? `${sess.label} (${sess.bare})` : `${sess.label} (closed)`) : ev.terminalToken;
    sessionChip = canJump
      ? h_flex().id(`env-sess-${it.id}`).flex_none().max_w(240).px(6).h(20).gap(4).items_center().rounded(5)
        .bg(alpha(t.accent, 0.14)).border_1().border_color(alpha(t.accent, 0.38)).cursor_pointer()
        .hover((s) => s.bg(alpha(t.accent, 0.24)).border_color(alpha(t.accent, 0.75)))
        .tooltip(`Jump to ${label}`)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { cx.stop_propagation(); c.openSession(sess.address, cx); })
        .child(div().min_w(0).truncate().text_size(11.5).font_medium().text_color(t.foreground).child(label))
        .child(div().flex_none().text_size(10.5).text_color(t.accent).child("↗"))
      : chip(label, t.muted, t);
  }

  const outBtn = ev.outputFile && c.openFile
    ? h_flex().id(`env-out-${it.id}`).flex_none().h(20).px(6).gap(4).items_center().rounded(5).cursor_pointer()
      .bg(alpha(t.accent, 0.11)).text_size(11).text_color(t.accent)
      .hover((s) => s.bg(alpha(t.accent, 0.22)))
      .tooltip(`Open ${shortPath(ev.outputFile, c.cwd)}`)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); c.openFile(ev.outputFile, null, cx); })
      .child(icon("file-text", 11))
      .child("output")
    : null;

  const statsText = ev.stats?.length ? ev.stats.join(" · ") : null;

  const head = h_flex().id(`env-head-${it.id}`).h(30).px(10).gap(7).items_center()
    .when(ev.hasDetails, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => c.toggle(`env:${it.id}`, cx)))
    .child(icon(ev.icon || "info", 12.5).text_color(toneColor))
    .child(div().flex_none().text_size(12).font_medium().text_color(t.muted).child(ev.kindLabel))
    .when(Boolean(sessionChip), (e) => e.child(sessionChip))
    .when(!sessionChip && Boolean(ev.badge), (e) => e.child(chip(ev.badge, t.accent, t)))
    .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.foreground).child(ev.title))
    .when(Boolean(statsText), (e) => e.child(div().flex_none().text_size(11).text_color(t.dim).child(statsText)))
    .when(Boolean(ev.statusLabel), (e) => e.child(chip(ev.statusLabel, toneColor, t)))
    .when(Boolean(outBtn), (e) => e.child(outBtn))
    .child(acts)
    .when(ev.hasDetails, (e) => e.child(icon(open ? "chevron-down" : "chevron-right", 11).text_color(t.dim)));

  let drawer = null;
  if (open) {
    const metaParts = [];
    if (ev.agentType) metaParts.push(`agent ${ev.agentType}`);
    if (ev.taskIds?.length) metaParts.push(`tasks ${ev.taskIds.join(", ")}`);
    else if (ev.taskId) metaParts.push(`task ${ev.taskId}`);
    if (ev.worktreeBranch) metaParts.push(`branch ${ev.worktreeBranch}`);
    if (ev.toolUseId) metaParts.push(`call ${ev.toolUseId}`);
    if (ev.producer) metaParts.push(ev.producer);
    const proseOpts = {
      t,
      onSelect: c.onSelect ? (vid, sel, src, cx) => c.onSelect(vid, sel, { itemId: it.id, source: src }, cx) : null,
      findQuery: c.findQuery ?? null,
      findColor: c.findColor ?? null,
      linkSession: c.linkSession ?? null,
    };
    const showFullSummary = Boolean(ev.summary && ev.summary !== ev.title);
    const rows = [];
    if (showFullSummary) {
      rows.push(div().text_size(12.5).line_height("18px").text_color(t.foreground).child(ev.summary));
    }
    if (ev.command) {
      rows.push(div().w_full().min_w(0).px(8).py(5).rounded(6).bg(t.raised).border_1().border_color(c.line)
        .font_family(c.mono).text_size(12).line_height("17px").text_color(t.foreground).child(ev.command));
    }
    if (metaParts.length) {
      rows.push(div().font_family(c.mono).text_size(11).line_height("16px").text_color(t.dim).child(metaParts.join(" · ")));
    }
    if (ev.outputFile) {
      const shown = shortPath(ev.outputFile, c.cwd);
      rows.push(h_flex().id(`env-file-${it.id}`).gap(6).items_center().text_size(11.5).text_color(t.accent)
        .when(Boolean(c.openFile), (e) => e.cursor_pointer().hover((s) => s.text_decoration_1())
          .on_click((_e, cx) => { cx.stop_propagation(); c.openFile(ev.outputFile, null, cx); }))
        .child(icon("file-text", 11.5))
        .child(div().min_w(0).truncate().font_family(c.mono).child(shown)));
    }
    if (ev.body) {
      rows.push(div().text_size(13).line_height("19px").text_color(t.foreground)
        .child(prose(`env-body-${it.id}`, keepBreaks(ev.body), c.onLink, proseOpts)));
    }
    if (ev.note) {
      rows.push(div().text_size(12).line_height("18px").text_color(t.muted)
        .child(prose(`env-note-${it.id}`, keepBreaks(ev.note), c.onLink, proseOpts)));
    }
    if (rows.length) {
      drawer = v_flex().border_t_1().border_color(c.line).px(12).py(8).gap(6).children(rows);
    }
  }

  return hoverable(v_flex(), it, c, ev.copyText, it.text)
    .child(v_flex().id(`env-${it.id}`).w_full().rounded(9).border_1().border_color(borderColor).bg(t.surface).overflow_hidden()
      .when(Boolean(c.petBox), (e) => c.petBox(e, it.id, "Notice"))
      .child(head)
      .children(drawer ? [drawer] : []));
}

// `slot`: the actions and footer in a row under the answer (it ends its turn:
// the row sits inside the turn gap); else, on hover, over its last line's end.
function assistant(it, c, footer, slot) {
  const t = c.t;
  const showSlot = slot && !it.streaming;
  const over = !showSlot && !it.streaming && c.hover === it.id;
  const errText = assistantErrorText(it);
  const copyText = assistantCopyText(it);
  return hoverable(v_flex().relative().w_full().min_w(0).gap(SPACE.slotGap), it, c, copyText)
    .when(Boolean(it.autonomous), (e) => e.child(h_flex().gap(5).items_center().text_size(11).text_color(t.dim).child(icon("rotate", 11)).child("on its own")))
    .when(Boolean(it.text), (e) => e.child(div().w_full().min_w(0).text_size(14).line_height(`${SPACE.lineH}px`).child(blocks(it, c))))
    .when(it.stopReason === "aborted", (e) => e.child(div().text_size(11.5).text_color(t.dim).child("Stopped")))
    .when(it.stopReason === "length", (e) => e.child(div().text_size(11.5).text_color(t.blocked).child("Stopped at the length limit")))
    .when(Boolean(errText), (e) => e.child(h_flex().id(`err-box-${it.id}`).w_full().min_w(0).px(10).py(8).gap(8).items_start().rounded(8)
      .bg(alpha(t.ansi1, 0.1)).border_1().border_color(alpha(t.ansi1, 0.35)).text_size(12.5).line_height("18px")
      .when(Boolean(c.petBox), (e) => c.petBox(e, `err-${it.id}`, "Error"))
      .child(div().flex_none().pt(3).child(icon("alert", 13).text_color(t.ansi1)))
      .child(div().flex_1().min_w(0).whitespace_normal().cursor_text().child(selectablePlain(`err-${it.id}`, errText, {
        onSelect: c.onSelect,
        itemId: it.id,
        findQuery: c.findQuery,
        findColor: c.findColor,
      })))
      .when(Boolean(c.copy && c.copied), (x) => x.child(div().flex_none().child(copyButton(`err:${it.id}`, errText, c, { size: 12, tip: "Copy error" }))))))
    .when(showSlot, (e) => e.child(actions(it, footer, c, { text: copyText, chatCopy: true })))
    .when(over, (e) => e.child(h_flex().absolute().right(0).bottom(0).pl(4).rounded(8).bg(t.background).child(actions(it, null, c, { text: copyText, chatCopy: true }))));
}

// "Thinking… 4s" (pulsing) while it streams; "Thought for 6s" after,
// expanded by default once it has text, collapsible to a dim one-line preview snippet.
export function thinking(it, c) {
  const t = c.t;
  const f = flavorPalette(t);
  const open = thinkingOpen(it, c.expanded, c.findItem, c.findQuery);
  const secs = it.streaming ? secsSince(it.ts, c) : null;
  const label = it.streaming ? "Thinking…" : it.durationMs != null ? `Thought for ${duration(Math.max(1000, it.durationMs)).replace(/\.\d+s$/, "s")}` : "Thought";
  const preview = !open && !it.streaming ? thinkingPreview(it.text) : null;
  const on = c.hover === it.id;
  const canCopy = Boolean(it.text && c.copy && c.copied);
  return hoverable(v_flex(), it, c, it.text ?? "")
    .child(h_flex().id(`think-${it.id}`).w_full().min_w(0).h(28).gap(6).items_center().rounded(6).px(4).cursor_pointer().text_size(12.5).text_color(f.thinkingDone)
      .hover((s) => s.bg(t.hover).text_color(f.thinking)).on_click((_e, cx) => c.toggle(it.id, cx))
      .child(icon(open ? "chevron-down" : "chevron-right", 12).text_color(f.thinkingDone))
      .child(it.streaming
        ? div().flex_none().text_color(f.thinking).child(label)
        : div().flex_none().child(label))
      .when(secs != null, (e) => e.child(div().flex_none().text_color(t.dim).child(`${secs}s`)))
      .when(Boolean(preview), (e) => e.child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim).child(preview)))
      .when(!preview, (e) => e.child(div().flex_1()))
      .when(canCopy, (e) => e.child(
        h_flex().flex_none().w(24).h(22).items_center().justify_center()
          .when(on, (x) => x.on_click((ev) => ev?.stop_propagation?.())
            .child(copyButton(`think:${it.id}`, it.text ?? "", c, { size: 11.5, tip: "Copy thinking" }))),
      )))
    .when(open, (e) => e.child(div().ml(9).mt(2).mb(6).pl(14).border_l_2().border_color(f.thinkingRail).text_size(13).line_height("20px")
      .text_color(t.dim).italic().child(prose(`th-${it.id}`, it.text || " ", undefined, {
        onSelect: c.onSelect ? (vid, sel, src, cx) => c.onSelect(vid, sel, { itemId: it.id, source: src }, cx) : null,
        findQuery: c.findQuery ?? null,
        findColor: c.findColor ?? null,
      }))));
}

const TOOL_ICON = { bash: "terminal", read: "file-text", edit: "pencil", write: "file-plus", search: "search", web: "globe", agent: "bot", script: "code", generic: "wrench" };
const VERB = { read: "Read", edit: "Edit", write: "Write" };

export function statusIcon(status, t, size = 13) {
  if (status === "running" || status === "pending") return spinner(size - 1, t.working);
  if (status === "error") return icon("x", size).text_color(t.ansi1);
  if (status === "declined") return icon("ban", size - 1).text_color(t.blocked);
  return icon("check", size).text_color(t.ansi2);
}

function chip(text, color, t) {
  return div().flex_none().h(18).px(6).rounded(6).flex().items_center().text_size(11).text_color(color).bg(alpha(color, 0.13)).child(text);
}

// The line a file tool opens at: read's explicit offset, the edit's first hunk, or null for top/preview.
export function lineOf(d) {
  if (d.type === "read") return d.offset ?? null;
  if (d.type === "edit") return d.diffLines?.find((l) => l.new != null && l.kind !== "hunk")?.new ?? (Number(/@@ -\d+(?:,\d+)? \+(\d+)/.exec(d.diff ?? "")?.[1] ?? 0) || null);
  return null;
}

// A tool's one-line title, detail-aware: "$ cmd", "Read <path link> :10-40",
// "mcp server · tool". `it`: a tool item, or a permission dialog's `tool`.
export function toolTitle(it, d, c) {
  const t = c.t;
  const f = flavorPalette(t);
  const verbColor = f.tool(d?.type);
  if (VERB[d.type] && d.path) {
    const rest = (it.title ?? "").replace(/^\S+\s+/, "").slice(String(d.path).length);
    const shown = shortPath(d.path, c.cwd);
    return h_flex().flex_1().min_w(0).gap(6).items_center()
      .child(div().flex_none().text_size(12.5).font_medium().text_color(verbColor).child(VERB[d.type]))
      .child(div().id(`path-${it.id}`).min_w(0).truncate().font_family(c.mono).text_size(12.5).text_color(t.foreground).cursor_pointer()
        .hover((s) => s.text_color(t.accent).text_decoration_1()).tooltip(`Open ${shown}`)
        .on_click((_e, cx) => { cx.stop_propagation(); c.openFile(d.path, lineOf(d), cx); })
        .child(shown))
      .when(Boolean(rest) && !/^\s*$/.test(rest), (e) => e.child(div().flex_none().font_family(c.mono).text_size(12).text_color(f.lineRange).child(rest.trim())));
  }
  const raw = it.title || it.name || "";
  const sp = toolVerb(raw, d);
  if (sp) {
    return h_flex().flex_1().min_w(0).gap(6).items_center().font_family(c.mono).text_size(12.5)
      .child(div().flex_none().font_medium().text_color(f.tool(sp.kind)).child(sp.verb))
      .when(Boolean(sp.rest), (e) => e.child(div().min_w(0).truncate().text_color(t.foreground).child(sp.rest)));
  }
  return div().flex_1().min_w(0).truncate().font_family(c.mono).text_size(12.5).text_color(t.foreground).child(raw);
}

export const toolIcon = (d) => TOOL_ICON[d?.type] ?? "wrench";

// A tool call. `flat` (the timeline's own work, in a group or alone): one line,
// a chevron and the call, its status only when it isn't plain done; opened, what
// it did under a thin rule. Else (inside a subagent's card) a card of its own.
export function tool(it, c, { flat = false } = {}) {
  const t = c.t;
  const f = flavorPalette(t);
  const d = it.detail ?? { type: "generic", tool: it.name };
  // Codex can return a report directly on a wait/message card without a child transcript.
  if (d.type === "agent" && (!it.output || c.children?.get(it.id)?.length)) return agentCard(it, d, c);
  const open = c.expanded.has(it.id);
  const title = toolTitle(it, d, c);
  const added = d.added ?? null, removed = d.removed ?? null;
  const head = h_flex().id(`tool-${it.id}`).h(flat ? 28 : 34).px(flat ? 4 : 10).gap(flat ? 6 : 8).items_center().cursor_pointer()
    .when(flat, (e) => e.rounded(6)).hover((s) => s.bg(t.hover)).on_click((_e, cx) => c.toggle(it.id, cx))
    .child(flat ? icon(open ? "chevron-down" : "chevron-right", 12).text_color(t.dim) : icon(TOOL_ICON[d.type] ?? "wrench", 13).text_color(f.tool(d.type)))
    .child(title)
    .when(d.type === "edit" && (added != null || removed != null), (e) => e.child(h_flex().flex_none().gap(6).font_family(c.mono).text_size(11.5)
      .child(div().text_color(t.ansi2).child(`+${added ?? 0}`)).child(div().text_color(t.ansi1).child(`−${removed ?? 0}`))))
    .when(d.type === "bash" && d.exitCode != null && d.exitCode !== 0, (e) => e.child(chip(`exit ${d.exitCode}`, t.ansi1, t)))
    .when(Boolean(it.images?.length), (e) => e.child(
      h_flex().id(`tool-imgs-${it.id}`).flex_none().h(18).px(5).gap(3).items_center().rounded(5).cursor_pointer()
        .bg(alpha(t.accent, 0.12)).text_size(10.5).text_color(t.accent)
        .hover((x) => x.bg(alpha(t.accent, 0.22)))
        .tooltip(`${plural(it.images.length, "image")} · show in gallery`)
        .on_click((_e, cx) => {
          cx.stop_propagation();
          if (c.openGalleryForItem) c.openGalleryForItem(it.id, cx);
          else c.openGallery?.(cx);
        })
        .child(icon("image", 10).text_color(t.accent))
        .child(String(it.images.length)),
    ))
    .when(it.durationMs != null && it.durationMs >= 100, (e) => e.child(div().flex_none().text_size(11).text_color(t.dim).child(duration(it.durationMs))))
    .when(!flat || it.status !== "done", (e) => e.child(statusIcon(it.status, t)));
  const isUserBash = String(it.toolCallId ?? "").startsWith("you-") && d.type === "bash";
  let body = null;
  if (open) body = toolBody(it, d, c, flat);
  else if (it.status === "running" && it.output) {
    // Running: the output's last lines, so a long command shows life.
    const lines = it.outputLines?.length ? it.outputLines.slice(-4) : asLines(it.output).slice(-4);
    body = (flat ? div().py(4) : div().border_t_1().border_color(c.line).px(10).py(6)).child(outputBox(`${it.id}-tail`, lines, c, { color: t.dim }));
  } else if (isUserBash && it.status !== "running" && it.status !== "pending") {
    const fullText = c.full.get(it.id);
    const out = fullText ?? it.output ?? "";
    if (out) {
      const lines = fullText == null && it.outputLines?.length ? it.outputLines : asLines(out);
      const previewMax = 10;
      const clipped = lines.length > previewMax || it.outputTruncated;
      const shown = clipped ? lines.slice(0, previewMax) : lines;
      body = v_flex().border_t_1().border_color(c.line).px(10).py(6).gap(6)
        .child(outputBox(`${it.id}-preview`, shown, c, { color: t.muted }))
        .when(clipped, (e) => e.child(div().id(`you-more-${it.id}`).text_size(11.5).text_color(t.accent).cursor_pointer()
          .on_click((_e, cx) => c.toggle(it.id, cx))
          .child(it.outputTruncated ? "Show full output" : `Show all ${plural(lines.length, "line")}`)));
    }
  }
  const showInline = !c.galleryOpen || c.inlineImages !== "when-closed";
  const rightCopy = (_e, cx) => {
    cx.stop_propagation();
    c.messageMenu?.(it, toolCopyText(it, c.full.get(it.id) ?? null), null, cx);
  };
  if (flat) {
    const under = [
      ...(body ? [body] : []),
      ...(open && it.status === "declined" ? [div().py(4).text_size(11.5).text_color(t.blocked).child("Declined: not run")] : []),
      ...((open || showInline) && it.images?.length ? [div().py(4).child(images(it.images, it.imageSizes, it.id, c, it.imageThumbs))] : []),
    ];
    return v_flex().on_mouse_down("right", rightCopy).child(head)
      .when(under.length > 0, (e) => e.child(v_flex().ml(9).mt(2).mb(6).pl(14).border_l_1().border_color(t.border).gap(6).children(under)));
  }
  return v_flex().rounded(10).overflow_hidden().border_1()
    .when(Boolean(c.petBox), (e) => c.petBox(e, it.id, "Command"))
    .border_color(it.status === "error" ? alpha(t.ansi1, 0.45) : it.status === "declined" ? alpha(t.blocked, 0.45) : t.border).bg(t.surface)
    .on_mouse_down("right", rightCopy)
    .child(head).children(body ? [body] : [])
    .when(it.status === "declined", (e) => e.child(div().border_t_1().border_color(c.line).px(10).py(5).text_size(11.5).text_color(t.blocked).child("Declined: not run")))
    .children((open || showInline) && it.images?.length ? [div().px(10).pb(10).child(images(it.images, it.imageSizes, it.id, c, it.imageThumbs))] : []);
}

function hasStyledSpans(lines) {
  return Array.isArray(lines) && lines.some((l) => Array.isArray(l) && l.some((s) => s?.fg || s?.bg || s?.bold || s?.italic));
}

function toolOutputParts(parts, { key, boxKey, lines, first, headFirst, color, raw, truncated = false, itemId = null }, c) {
  const t = c.t;
  const long = lines.length > TOOL_PREVIEW;
  const showAll = !long || c.expanded.has(key);
  if (truncated && !headFirst && itemId) {
    parts.push(h_flex().gap(8).text_size(11).text_color(t.dim).child("… earlier output")
      .child(div().id(`more-${itemId}`).text_color(t.accent).cursor_pointer().on_click((_e, cx) => c.more(itemId, cx)).child("Show all")));
  }
  if (long) {
    const live = c.mountView?.(key, (view) => view) ?? null;
    parts.push(live ?? outputBox(boxKey, lines, c, { first, cap: TOOL_PREVIEW, fromHead: headFirst, color }));
  } else if (first == null && typeof raw === "string" && raw.length > 0 && !hasStyledSpans(lines)) {
    parts.push(div().id(`out-${boxKey}`).w_full().min_w(0).cursor_text().font_family(c.mono).text_size(12).line_height("18px")
      .child(selectablePlain(`out-tv-${boxKey}`, raw.replace(/\n$/, ""), {
        onSelect: c.onSelect,
        itemId: itemId ?? null,
        findQuery: c.findQuery,
        findColor: c.findColor,
      })));
  } else {
    parts.push(outputBox(boxKey, lines, c, { first, cap: lines.length, fromHead: headFirst, color }));
  }
  const hasCopy = typeof raw === "string" && raw.length > 0 && Boolean(c.copy && c.copied);
  if (long || (truncated && headFirst && itemId) || hasCopy) {
    const foot = h_flex().gap(10).items_center().text_size(11.5);
    if (long) {
      foot.child(h_flex().id(`out-more-${boxKey}`).gap(4).items_center().text_color(t.accent).cursor_pointer()
        .hover((s) => s.text_decoration_1())
        .on_click((_e, cx) => c.toggle(key, cx))
        .child(icon(showAll ? "chevron-up" : "chevron-down", 11))
        .child(showAll ? "Show less" : `Show all ${plural(lines.length, "line")}`));
    }
    if (truncated && headFirst && itemId) {
      foot.child(div().id(`more-${itemId}`).text_color(t.accent).cursor_pointer()
        .hover((s) => s.text_decoration_1())
        .on_click((_e, cx) => c.more(itemId, cx))
        .child("Load full output"));
    }
    if (hasCopy) foot.child(copyButton(`tool:${boxKey}`, raw, c, { size: 11.5 }));
    parts.push(foot);
  }
}

function toolBody(it, d, c, flat = false) {
  const t = c.t;
  const f = flavorPalette(t);
  const fullText = c.full.get(it.id);
  const out = fullText ?? it.output ?? "";
  const truncated = it.outputTruncated && fullText == null;
  const box = (flat ? v_flex().py(4) : v_flex().border_t_1().border_color(c.line).px(10).py(8)).gap(8).max_w_full();
  const parts = [];
  if (d.type === "bash") {
    const cmdText = d.command ?? "";
    parts.push(h_flex().w_full().min_w(0).gap(8).items_start().font_family(c.mono).text_size(12.5).line_height("19px")
      .child(div().flex_none().font_medium().text_color(f.tool("bash")).child("$"))
      .child(div().flex_1().min_w(0).cursor_text().child(selectablePlain(`cmd-${it.id}`, cmdText, {
        onSelect: c.onSelect,
        itemId: it.id,
        findQuery: c.findQuery,
        findColor: c.findColor,
      })))
      .when(Boolean(cmdText && c.copy && c.copied), (e) => e.child(div().flex_none().child(copyButton(`cmd:${it.id}`, cmdText, c, { size: 11.5, tip: "Copy command" })))));
  }
  // Code Mode's REPL call or omp `eval` cell: the script it handed over (with optional language badge).
  if (d.type === "script" && d.code) {
    if (d.lang) {
      parts.push(h_flex().gap(6).items_center()
        .child(chip(d.lang === "py" ? "Python" : d.lang === "js" ? "JavaScript (Bun)" : String(d.lang), t.accent, t)));
    }
    toolOutputParts(parts, {
      key: `script:${it.id}`,
      boxKey: `${it.id}-code`,
      lines: asLines(d.code),
      first: null,
      headFirst: true,
      color: t.foreground,
      raw: d.code,
    }, c);
  }
  if (d.type === "edit") {
    if (d.diffLines?.length) {
      const el = d.diffLines.length > TOOL_PREVIEW
        ? c.mountView?.(`diff:${it.id}`, (view) => view) ?? diffView(it.id, d.diffLines, c)
        : diffView(it.id, d.diffLines, c);
      parts.push(el);
    }
    else if (d.diff) parts.push(textDiff(it.id, d.diff, c));
    else parts.push(mono(d.path ?? "", c));
    const diffCopy = toolCopyText(it, null);
    if ((d.diffLines?.length || d.diff) && diffCopy && c.copy && c.copied) {
      parts.push(h_flex().items_center().child(copyButton(`diff:${it.id}`, diffCopy, c, { size: 11.5, tip: "Copy diff" })));
    }
  }
  if (d.type === "write" && d.bytes != null) parts.push(div().text_size(11.5).text_color(t.dim).child(`${count(d.bytes)} bytes`));
  if (d.type === "generic" || (d.type !== "bash" && d.type !== "edit" && d.type !== "script" && !out)) {
    if (it.args && it.args !== "{}") {
      parts.push(h_flex().w_full().min_w(0).gap(8).items_start().font_family(c.mono).text_size(12).line_height("18px")
        .child(div().flex_1().min_w(0).cursor_text().child(selectablePlain(`args-${it.id}`, it.args, {
          onSelect: c.onSelect,
          itemId: it.id,
          findQuery: c.findQuery,
          findColor: c.findColor,
        })))
        .when(Boolean(c.copy && c.copied), (e) => e.child(div().flex_none().child(copyButton(`args:${it.id}`, it.args, c, { size: 11.5, tip: "Copy arguments" })))));
    }
  }
  const spec = toolOutputSpec(it, fullText ?? null);
  if (spec) {
    toolOutputParts(parts, {
      key: `out:${it.id}`,
      boxKey: it.id,
      lines: spec.lines,
      first: spec.first,
      headFirst: spec.headFirst,
      color: spec.colorKey === "foreground" ? t.foreground : t.muted,
      raw: spec.out,
      truncated,
      itemId: it.id,
    }, c);
  }
  if (d.type === "bash" && d.exitCode != null) parts.push(h_flex().child(chip(`exit ${d.exitCode}`, d.exitCode === 0 ? t.dim : t.ansi1, t)));
  if (!parts.length) parts.push(div().text_size(11.5).text_color(t.dim).child(it.status === "running" ? "Running…" : "No output"));
  return box.children(parts);
}

// Find's match (main.js findGo, `c.findItem` inside a group): its row on a tint,
// a little wider than the row and behind it, so the row keeps its clicks and hover.
/** @param {any} el @param {any} t */
export function findMark(el, t) {
  return div().relative().child(div().absolute().top(-4).bottom(-4).left(-8).right(-8).rounded(8).bg(alpha(t.accent, 0.1)))
    .child(el);
}

// A work group: one summary row ("· 1 failed" in red when a step failed); open,
// its steps as rows under it. The running group shows its live step; a finished
// one is closed until opened. In Clean, technical tool counts and live peek
// rows stay tucked away behind a calm label ("Working…" / "Worked for 18s").
function groupImagesOf(items) {
  const out = [];
  const seen = new Set();
  for (const m of items ?? []) {
    if (m?.kind !== "tool" || !Array.isArray(m.images) || !m.images.length) continue;
    m.images.forEach((path, i) => {
      if (!path || seen.has(path)) return;
      seen.add(path);
      out.push({ path, thumbPath: m.imageThumbs?.[i] ?? null, size: m.imageSizes?.[i] ?? null, itemId: m.id });
    });
  }
  return out;
}

function group(r, c) {
  const t = c.t;
  const f = flavorPalette(t);
  const s = groupSummary(r.items);
  const plain = Boolean(c.plainMode);
  const open = c.groupOpen(r.id) ?? defaultOpen(r);
  const members = groupCards(r, open, c.children, plain);
  const gImgs = groupImagesOf(r.items);
  const headText = plain
    ? (s.running ? (c.plainStep || "Working…") : s.ms != null && s.ms >= 1000 ? `Worked for ${duration(s.ms)}` : "Worked")
    : s.text;
  const imgPill = !open && gImgs.length > 0
    ? h_flex().id(`grp-imgs-${r.id}`).flex_none().h(20).px(6).gap(4).items_center().rounded(6).cursor_pointer()
        .bg(alpha(t.accent, 0.12)).text_size(11).text_color(t.accent)
        .hover((x) => x.bg(alpha(t.accent, 0.22)))
        .tooltip(`${plural(gImgs.length, "image")} · click to show in gallery`)
        .on_click((_e, cx) => {
          cx.stop_propagation();
          if (c.openGalleryForItem) c.openGalleryForItem(gImgs[0].itemId, cx);
          else c.openGallery?.(cx);
        })
        .child(icon("image", 11).text_color(t.accent))
        .child(String(gImgs.length))
    : null;
  const head = h_flex().id(`grp-${r.id}`).h(plain ? 24 : 30).px(6).gap(7).items_center().rounded(8).cursor_pointer()
    .text_size(plain ? 12 : 12.5).text_color(s.running ? t.foreground : plain ? t.dim : t.muted).hover((x) => x.bg(t.hover).text_color(t.foreground))
    .on_click((_e, cx) => c.toggle(r.id, cx))
    .child(icon(open ? "chevron-down" : "chevron-right", 12).text_color(s.running ? f.bullet : t.dim))
    .child(div().flex_none().max_w_full().truncate().child(headText))
    // A step that failed on the way is the agent's business in Clean, and most turns have one: said, not in red.
    .when(s.failed > 0, (e) => e.child(div().flex_none().text_color(plain ? t.dim : t.ansi1).child(plain ? `· ${plural(s.failed, "step")} failed` : `· ${s.failed} failed`)))
    .when(s.declined > 0, (e) => e.child(div().flex_none().text_color(t.blocked).child(`· ${s.declined} declined`)))
    .when(Boolean(imgPill), (e) => e.child(imgPill))
    .when(!plain && s.ms != null && s.ms >= 1000 && !s.running, (e) => e.child(div().flex_none().text_size(11.5).text_color(t.dim).child(duration(s.ms))))
    .child(statusIcon(s.failed && !plain ? "error" : s.declined ? "declined" : s.running ? "running" : "done", t, 12));
  // Show a compact inline thumbnail strip directly beneath collapsed work groups (in Clean too)
  // whenever inlineImages is "always" (default) or the right-side gallery is closed.
  const showCollapsedStrip = !open && gImgs.length > 0 && (c.inlineImages !== "when-closed" || !c.galleryOpen);
  let collapsedStrip = null;
  if (showCollapsedStrip) {
    const shown = gImgs.slice(0, 4);
    const extra = gImgs.length - shown.length;
    collapsedStrip = h_flex().id(`grp-strip-${r.id}`).pl(22).pt(3).pb(4).gap(6).items_center().flex_wrap()
      .children(shown.map((im, i) => {
        const size = im.size;
        const k = size ? Math.min(1, 76 / size.w, 52 / size.h) : 1;
        const w = size ? Math.max(24, Math.round(size.w * k)) : 68;
        const h = size ? Math.max(24, Math.round(size.h * k)) : 48;
        return thumbnail(`grp-th-${r.id}-${i}`, { path: im.path, thumbPath: im.thumbPath, size }, w, h, c)
          ?? fileChip(`grp-th-${r.id}-${i}`, im.path.split("/").pop(), t).cursor_pointer().on_click((_e, cx) => c.enlarge(im.path, size, cx));
      }))
      .when(extra > 0, (e) => e.child(
        h_flex().id(`grp-strip-more-${r.id}`).h(48).px(10).items_center().justify_center().rounded(8).cursor_pointer()
          .bg(t.surface).border_1().border_color(t.border).text_size(11.5).font_medium().text_color(t.muted)
          .hover((x) => x.bg(t.hover).text_color(t.foreground))
          .tooltip(`Open gallery to view all ${gImgs.length} images`)
          .on_click((_e, cx) => {
            if (c.openGalleryForItem) c.openGalleryForItem(gImgs[0].itemId, cx);
            else c.openGallery?.(cx);
          })
          .child(`+${extra}`),
      ));
  }
  // Opening and closing animate the cards' height (main.js `groupAnim`):
  // an explicit height that changes once, with a native transition.
  const anim = c.groupAnim(r.id);
  const shownMembers = anim?.target === "close" ? r.items : members;
  let body = shownMembers.length
    ? v_flex().id(`grp-cards-${r.id}`).flex_none().pl(14).pt(2).on_size_change((sz, cx) => c.groupMeasured(r.id, sz.height, cx))
      .children(shownMembers.map((m) => {
        const el = m.kind === "thinking" ? thinking(m, c)
          : m.kind === "assistant" ? div().px(4).py(4).text_size(12.5).line_height("18px").text_color(t.muted).child(blocks(m, c))
          : m.kind === "notice" ? div().min_h(28).px(4).py(2).flex().items_center().child(notice(m, c)) : tool(m, c, { flat: true });
        return m.id === c.findItem ? findMark(el, t) : el;
      }))
    : null;
  if (body && anim) {
    const h = anim.step === 0 ? (anim.target === "open" ? 0 : anim.h ?? 0) : anim.target === "open" ? anim.h ?? 0 : 0;
    body = div().id(`grp-body-${r.id}`).overflow_hidden().h(h).opacity(anim.target === "close" && anim.step === 1 ? 0 : 1)
      .transition("height", { duration: 160, easing: "ease-out" }).transition("opacity", { duration: 160, easing: "ease-out" }).child(body);
  }
  return v_flex()
    .child(head)
    .children(collapsedStrip ? [collapsedStrip] : [])
    .children(body ? [body] : []);
}

// While Pi works: what it's doing now, at the bottom of the timeline.
// Clickable (or Ctrl+O) to expand the scrollable activity history drawer.
function activity(c) {
  const t = c.t;
  const f = flavorPalette(t);
  const a = c.activity;
  if (!a) return div();
  if (c.activityOpen && !a.waiting) return div();
  const lead = a.waiting
    ? div().flex_none().pt(5).child(div().w(8).h(8).rounded_full().bg(t.blocked))
    : div().flex_none().pt(3).child(spinner(12, t.working));
  const canExpand = !a.waiting && Boolean(c.toggleActivity);
  const countN = canExpand ? (c.activityLogCount ?? 0) : 0;
  const hintParts = [countN > 1 ? String(countN) : null, c.activityKey].filter(Boolean);
  const expandHint = canExpand && (countN > 0 || c.activityKey)
    ? h_flex().flex_none().gap(4).items_center().text_size(11).text_color(t.dim)
      .when(hintParts.length > 0, (e) => e.child(hintParts.join(" · ")))
      .child(icon("chevron-up", 11))
    : null;
  const body = a.since != null
    ? h_flex().flex_1().min_w(0).gap(8).items_start()
      .child(div().flex_1().min_w(0).child(a.text))
      .child(div().flex_none().text_color(f.lineRange).child(`· ${secsSince(a.since, c)}s`))
    : div().flex_1().min_w(0).child(a.text);
  return h_flex().id("activity-row").min_h(30).py(6).px(4).gap(8).items_start().rounded(6).text_size(12.5).line_height("18px")
    .text_color(a.waiting ? t.blocked : t.foreground)
    .when(canExpand, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover))
      .tooltip(c.activityKey ? `Expand activity log · ${c.activityKey}` : "Expand activity log")
      .on_click((_e, cx) => c.toggleActivity?.(cx)))
    .child(lead)
    .child(body)
    .when(Boolean(expandHint), (e) => e.child(expandHint));
}

function notice(it, c) {
  const t = c.t;
  const isErr = it.level === "error";
  const isWarn = it.level === "warning";
  const color = isErr ? t.ansi1 : isWarn ? t.blocked : t.dim;
  const text = noticeText(it);
  const on = c.hover === it.id;
  const canCopy = Boolean(text && c.copy && c.copied);
  const showCopy = canCopy && (isErr || isWarn || on);
  return hoverable(
    h_flex().w_full().min_w(0).min_h(22).gap(8).items_start().text_size(12).line_height("18px")
      .when(isErr || isWarn, (e) => e.px(10).py(7).rounded(8).bg(alpha(color, 0.09)).border_1().border_color(alpha(color, 0.32))
        .when(Boolean(c.petBox), (e) => c.petBox(e, it.id, "Notice"))),
    it,
    c,
    text,
  )
    .child(div().flex_none().pt(5).child(icon(it.source === "plan" ? "list-checks" : it.level === "info" ? "info" : "alert", 12).text_color(color)))
    .child(div().flex_1().min_w(0).py(2).cursor_text().child(selectablePlain(`nt-${it.id}`, text, {
      onSelect: c.onSelect,
      itemId: it.id,
      findQuery: c.findQuery,
      findColor: c.findColor,
    })))
    .when(canCopy, (e) => e.child(
      h_flex().flex_none().w(24).h(22).items_center().justify_center()
        .when(showCopy, (x) => x.child(copyButton(`notice:${it.id}`, text, c, { size: 11.5, tip: isErr ? "Copy error" : "Copy" }))),
    ));
}

function advisorCard(it, adv, c) {
  const t = c.t;
  const f = flavorPalette(t);
  const top = f.advisor(adv.topSeverity);
  const single = adv.notes.length === 1;
  const firstNote = adv.notes[0];
  const expandable = adv.notes.length > ADVISOR_FOLD_LIMIT;
  const findHit = Boolean(c.findQuery && c.findItem === it.id);
  const open = !expandable || findHit || c.expanded.has(`adv:${it.id}`);
  const visibleNotes = open ? adv.notes : adv.notes.slice(0, ADVISOR_FOLD_LIMIT);
  const hiddenCount = adv.notes.length - visibleNotes.length;

  const severityPill = (sev, labelText) => {
    const st = f.advisor(sev);
    return h_flex().flex_none().h(19).px(6).gap(4).items_center().rounded(6)
      .bg(st.badgeBg).border_1().border_color(st.badgeBorder)
      .child(icon(st.icon, 10.5).text_color(st.color))
      .child(div().text_size(10.5).font_bold().text_color(st.color).child(labelText));
  };

  const agePill = (note, keySuffix) => {
    if (note.turnsAgo == null || !(note.turnsAgo > 0)) return null;
    const tip = advisorAgeTooltip(note);
    return h_flex().id(`adv-age-${it.id}-${keySuffix}`).flex_none().h(19).px(6).gap(4).items_center().rounded(6)
      .bg(alpha(t.muted, 0.14)).border_1().border_color(alpha(t.muted, 0.25))
      .when(Boolean(tip), (e) => e.tooltip(tip))
      .child(icon("clock", 10).text_color(t.muted))
      .child(div().text_size(10.5).font_medium().text_color(t.muted).child(`T-${note.turnsAgo}`));
  };

  const sourcePill = (name) => {
    if (!name) return null;
    return h_flex().flex_none().h(19).px(6).items_center().rounded(6)
      .bg(alpha(t.foreground, f.dark ? 0.09 : 0.07))
      .child(div().text_size(10.5).font_medium().text_color(t.foreground).child(name));
  };

  const on = c.hover === it.id;
  const canCopy = Boolean(adv.copyText && c.copy && c.copied);
  const canQuote = Boolean(adv.copyText && !c.readOnly && c.quote);

  const headerLeft = h_flex().flex_1().min_w(0).flex_wrap().gap(6).items_center()
    .child(h_flex().w(20).h(20).flex_none().rounded(6).items_center().justify_center().bg(top.badgeBg)
      .child(icon("eye", 12).text_color(top.color)))
    .child(div().flex_none().text_size(11).font_bold().text_color(top.color).child("ADVISOR"))
    .when(Boolean(adv.sharedAdvisor), (e) => e.child(sourcePill(adv.sharedAdvisor)))
    .when(single, (e) => {
      const st = f.advisor(firstNote.severity);
      const age = agePill(firstNote, "0");
      return e
        .child(severityPill(firstNote.severity, st.label.toUpperCase()))
        .when(Boolean(age), (x) => x.child(age));
    })
    .when(!single, (e) => e
      .child(div().flex_none().text_size(11).font_medium().text_color(t.muted).child(plural(adv.notes.length, "note")))
      .children(adv.counts.map((g) => severityPill(g.severity, `${g.count} ${g.severity}${g.count === 1 ? "" : "s"}`))));

  const headerRight = h_flex().flex_none().gap(2).items_center()
    .when(on && Boolean(it.ts), (e) => e.child(
      div().id(`ts-${it.id}`).px(4).text_size(11).text_color(t.dim).tooltip(absTime(it.ts)).child(relTime(it.ts, c.now)),
    ))
    .when(canQuote && on, (e) => e.child(
      h_flex().id(`adv-quote-${it.id}`).h(22).w(24).items_center().justify_center().rounded(6).cursor_pointer()
        .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip("Quote advisor note in your reply")
        .on_click((_e, cx) => { cx.stop_propagation(); c.quote(it, cx, adv.copyText); })
        .child(icon("quote", 12)),
    ))
    .when(canCopy, (e) => e.child(
      copyButton(`cu:${it.id}`, adv.copyText, c, { size: 11.5, tip: "Copy advisor note" }),
    ));

  const header = h_flex().w_full().min_w(0).px(12).py(6).gap(8).items_center()
    .bg(top.headerBg).border_b_1().border_color(top.headerLine)
    .child(headerLeft)
    .child(headerRight);

  const mdOpts = {
    compact: true,
    onSelect: c.onSelect ? (vid, sel, src, cx) => c.onSelect(vid, sel, { itemId: it.id, source: src }, cx) : null,
    findQuery: c.findQuery ?? null,
    findColor: c.findColor ?? null,
    linkSession: c.linkSession ?? null,
    codeBg: c.codeBg,
    line: c.line,
    copy: c.copy,
    copied: c.copied,
    isOpen: (k) => Boolean(c.expanded?.has(k)),
    toggleOpen: (k, cx) => c.toggle?.(k, cx),
  };

  let body;
  if (single) {
    body = div().w_full().min_w(0).px(12).py(9).cursor_text().text_size(13.5).line_height("20px").text_color(t.foreground)
      .child(markdown(`cu-${it.id}-n0`, firstNote.note || " ", c.onLink, t, mdOpts));
  } else {
    body = v_flex().w_full().min_w(0).children(visibleNotes.map((n, idx) => {
      const st = f.advisor(n.severity);
      const age = agePill(n, String(idx));
      const src = adv.multiAdvisor && n.advisor ? sourcePill(n.advisor) : null;
      const meta = h_flex().w_full().min_w(0).flex_wrap().gap(5).items_center()
        .child(severityPill(n.severity, st.label.toUpperCase()))
        .when(Boolean(src), (e) => e.child(src))
        .when(Boolean(age), (e) => e.child(age));
      return v_flex().w_full().min_w(0)
        .when(idx > 0, (e) => e.border_t_1().border_color(alpha(t.border, 0.55)))
        .px(12).py(8)
        .child(v_flex().w_full().min_w(0).pl(9).border_l_2().border_color(st.color).gap(5)
          .child(meta)
          .child(div().w_full().min_w(0).cursor_text().text_size(13.5).line_height("20px").text_color(t.foreground)
            .child(markdown(`cu-${it.id}-n${idx}`, n.note || " ", c.onLink, t, mdOpts))));
    }));
  }

  const toggleBar = expandable
    ? h_flex().id(`adv-more-${it.id}`).w_full().h(28).px(12).gap(6).items_center()
        .border_t_1().border_color(top.headerLine).cursor_pointer()
        .text_size(11.5).font_medium().text_color(top.color)
        .hover((s) => s.bg(alpha(top.color, f.dark ? 0.12 : 0.08)))
        .on_click((_e, cx) => c.toggle(`adv:${it.id}`, cx))
        .child(icon(open ? "chevron-up" : "chevron-down", 12).text_color(top.color))
        .child(open ? "Show fewer notes" : `Show ${plural(hiddenCount, "more note")}`)
    : null;

  // Concentric rounded(9) + border_l_3 inside rounded(10).border_1 curves the semantic accent rail cleanly around corners.
  const inner = v_flex().w_full().min_w(0).rounded(9).overflow_hidden().border_l_3().border_color(top.rail)
    .child(header)
    .child(body)
    .when(Boolean(toggleBar), (e) => e.child(toggleBar));

  const card = v_flex().id(`adv-${it.id}`).w_full().min_w(0).rounded(10).overflow_hidden()
    .border_1().border_color(top.border).bg(top.bg)
    .when(Boolean(c.petBox), (e) => c.petBox(e, it.id, "Advisor"))
    .child(inner);

  return hoverable(v_flex(), it, c, adv.copyText, adv.hasRawOriginal ? it.text : null).child(card);
}

function custom(it, c) {
  const adv = parseAdvisorItem(it);
  if (adv) return advisorCard(it, adv, c);

  const t = c.t;
  const f = flavorPalette(t);
  const vid = `cu-${it.id}`;
  const md = it.text || " ";
  const isAdvReport = isAdvisorReportType(it.customType);
  const reportTone = isAdvReport ? f.advisor("nit") : null;
  const mdOpts = {
    compact: true,
    onSelect: c.onSelect ? (id, sel, src, cx) => c.onSelect(id, sel, { itemId: it.id, source: src }, cx) : null,
    findQuery: c.findQuery ?? null,
    findColor: c.findColor ?? null,
    linkSession: c.linkSession ?? null,
    codeBg: c.codeBg,
    line: c.line,
    copy: c.copy,
    copied: c.copied,
    isOpen: (k) => Boolean(c.expanded?.has(k)),
    toggleOpen: (k, cx) => c.toggle?.(k, cx),
  };
  return hoverable(v_flex(), it, c, it.text ?? "")
    .child(v_flex().w_full().min_w(0).rounded(10).overflow_hidden().border_1()
      .border_color(reportTone ? reportTone.border : t.border)
      .when(Boolean(reportTone), (e) => e.bg(reportTone.bg))
      .when(Boolean(c.petBox), (e) => c.petBox(e, it.id, isAdvReport ? "Advisor" : "Message"))
      .child(h_flex().gap(6).px(12).pt(isAdvReport ? 6 : 8).pb(isAdvReport ? 6 : 4).items_center()
        .when(Boolean(reportTone), (e) => e.bg(reportTone.headerBg).border_b_1().border_color(reportTone.headerLine))
        .when(Boolean(reportTone), (e) => e.child(h_flex().w(20).h(20).flex_none().rounded(6).items_center().justify_center().bg(reportTone.badgeBg)
          .child(icon("eye", 12).text_color(reportTone.color))))
        .child(div().flex_1().min_w(0).text_size(isAdvReport ? 11.5 : 11)
          .when(isAdvReport, (e) => e.font_semibold().text_color(reportTone.color))
          .when(!isAdvReport, (e) => e.text_color(t.dim))
          .child(it.customType ?? "message"))
        .when(Boolean(it.text && c.copy && c.copied), (e) => e.child(copyButton(`cu:${it.id}`, it.text ?? "", c, { size: 11.5, tip: "Copy" }))))
      .child(div().w_full().min_w(0).px(12).pt(isAdvReport ? 9 : 2).pb(isAdvReport ? 9 : 8).cursor_text().text_size(13.5).line_height("20px").text_color(t.foreground)
        .child(markdown(vid, md, c.onLink, t, mdOpts))));
}

// A subagent (ToolDetail "agent"): its description, then the steps its run
// produced (items with `parent` = this card), folded to "N steps" until opened.
function agentCard(it, d, c) {
  const t = c.t;
  const f = flavorPalette(t);
  const kids = (c.children?.get(it.id) ?? []).filter((k) => k.kind !== "assistant" || k.text?.trim());
  const open = c.expanded.has(`kids:${it.id}`);
  const live = open ? [] : cardLive(it, c.children);
  const agentCol = f.tool("agent");
  const head = h_flex().id(`agent-${it.id}`).h(34).px(10).gap(8).items_center().cursor_pointer()
    .hover((s) => s.bg(t.hover)).on_click((_e, cx) => c.toggle(`kids:${it.id}`, cx))
    .child(icon("bot", 13).text_color(agentCol))
    .child(div().flex_none().text_size(12.5).font_medium().text_color(agentCol).child("Agent"))
    .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.foreground).child(d.description || it.title || it.name))
    .when(Boolean(d.agentType), (e) => e.child(chip(d.agentType, t.muted, t)))
    .child(h_flex().flex_none().gap(4).items_center().text_size(11.5).text_color(t.dim)
      .child(plural(kids.length, "step")).child(icon(open ? "chevron-down" : "chevron-right", 11)))
    .when(it.durationMs != null && it.durationMs >= 100, (e) => e.child(div().flex_none().text_size(11).text_color(t.dim).child(duration(it.durationMs))))
    .child(statusIcon(it.status, t));
  let body = null;
  if (open && kids.length) {
    body = v_flex().border_t_1().border_color(c.line).pl(12).pr(8).py(8).gap(6)
      .children(kids.map((k) => (k.kind === "tool" ? tool(k, c) : k.kind === "thinking" ? thinking(k, c)
        : k.kind === "assistant" ? div().px(2).text_size(13.5).line_height("20px").child(blocks(k, c)) : item(k, c))));
  } else if (live.length) {
    body = v_flex().border_t_1().border_color(c.line).px(10).py(6).gap(4).children(live.map((k) => liveRow(k, c)));
  }
  return v_flex().rounded(10).overflow_hidden().border_1().border_color(it.status === "error" ? alpha(t.ansi1, 0.45) : t.border).bg(t.surface)
    .when(Boolean(c.petBox), (e) => c.petBox(e, it.id, "Sub-agent"))
    .child(head).children(body ? [body] : []);
}

// A step at work inside a folded agent card: a tool's title, or a thinking's seconds.
function liveRow(k, c) {
  const t = c.t;
  const row = h_flex().gap(8).items_center().text_size(12).text_color(t.dim).child(spinner(11, t.working));
  if (k.kind === "thinking") return row.child(div().flex_none().text_color(t.muted).child("Thinking…")).child(div().flex_none().child(`${secsSince(k.ts, c)}s`));
  return row.child(div().flex_1().min_w(0).truncate().font_family(c.mono).child(k.title || k.name));
}

// A subagent's plan (item kind "plan"), replaced in place as it changes.
function plan(it, c) {
  const t = c.t;
  const { done, total } = planProgress(it);
  const copyText = planCopyText(it);
  return hoverable(v_flex().rounded(10).border_1().border_color(t.border).bg(t.surface).px(12).py(10).gap(6)
    .when(Boolean(c.petBox), (e) => c.petBox(e, it.id, "Plan")), it, c, copyText)
    .child(h_flex().gap(8).items_center()
      .child(icon("list-checks", 13).text_color(t.dim))
      .child(div().flex_1().text_size(12.5).font_medium().text_color(t.foreground).child("Plan"))
      .child(div().text_size(11.5).text_color(t.dim).child(`${done} of ${total} done`))
      .when(Boolean(copyText && c.copy && c.copied), (e) => e.child(copyButton(`plan:${it.id}`, copyText, c, { size: 11.5, tip: "Copy plan" }))))
    .child(planSteps(it, t, { c, idPrefix: it.id }));
}

// A plan's progress (a subagent's card, or the strip's state.plan): how many
// steps are done, and the step it's on (in progress, else the first pending or failed one).
export function planProgress(plan) {
  const steps = plan.steps ?? [];
  const completed = steps.filter((x) => x.status === "completed").length;
  const skipped = steps.filter((x) => x.status === "skipped").length;
  const failed = steps.filter((x) => x.status === "failed").length;
  const done = completed + skipped;
  const finished = steps.length > 0 && done === steps.length;
  const current = steps.find((x) => x.status === "in_progress")
    ?? steps.find((x) => x.status === "pending")
    ?? steps.find((x) => x.status === "failed")
    ?? null;
  return { done, total: steps.length, current: current?.text ?? null, completed, skipped, failed, finished };
}

export { samePlan } from "./plan-logic.js";

export function planSteps(p, t, { idle = false, c = null, idPrefix = "plan" } = {}) {
  const renderStep = (x, keySuffix) => {
    const st = x.status;
    const activeInProgress = st === "in_progress" && !idle;
    const mark = st === "completed" ? icon("circle-check", 13).text_color(t.ansi2)
      : st === "in_progress" ? icon("circle-half", 13).text_color(activeInProgress ? t.accent : t.dim)
        : st === "failed" ? icon("x", 13).text_color(t.ansi1)
          : st === "skipped" ? icon("ban", 12).text_color(t.dim)
            : icon("circle", 13).text_color(t.dim);
    return h_flex().gap(8).items_start().text_size(13)
      .child(div().pt(3).child(mark))
      .child(div().flex_1().min_w(0).line_height("20px").cursor_text()
        .text_color(st === "completed" || st === "skipped" ? t.dim : st === "failed" ? t.ansi1 : activeInProgress ? t.foreground : t.muted)
        .when(st === "completed" || st === "skipped", (e) => e.line_through())
        .when(activeInProgress || st === "failed", (e) => e.font_medium())
        .child(selectablePlain(`${idPrefix}-st-${keySuffix}`, x.text, { onSelect: c?.onSelect, itemId: idPrefix, findQuery: c?.findQuery, findColor: c?.findColor })));
  };
  const phases = Array.isArray(p.phases) && p.phases.length ? p.phases : null;
  const body = phases
    ? v_flex().gap(8).children(phases.map((ph, pi) => {
        const phSteps = ph.steps ?? [];
        const phDone = phSteps.filter((s) => s.status === "completed" || s.status === "skipped").length;
        const phComplete = phSteps.length > 0 && phDone === phSteps.length;
        return v_flex().gap(3)
          .child(h_flex().gap(6).items_center().text_size(11.5)
            .child(div().font_semibold().text_color(phComplete ? t.ansi2 : t.accent).child(ph.name))
            .child(div().text_color(t.dim).child(`${phDone}/${phSteps.length}`)))
          .child(v_flex().gap(3).pl(6).children(phSteps.map((x, si) => renderStep(x, `p${pi}-${si}`))));
      }))
    : v_flex().gap(3).children((p.steps ?? []).map((x, idx) => renderStep(x, String(idx))));
  return v_flex().gap(6)
    .when(Boolean(p.explanation), (e) => e.child(div().text_size(12.5).text_color(t.muted).cursor_text()
      .child(selectablePlain(`${idPrefix}-expl`, p.explanation, { onSelect: c?.onSelect, itemId: idPrefix, findQuery: c?.findQuery, findColor: c?.findColor }))))
    .child(body);
}
