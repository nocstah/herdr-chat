// Right-side Image Gallery panel and narrow-pane notification bar for Herdr Desktop ChatView.
// Renders docked beside the timeline (>= 880 px) or inline above the composer on narrower panes.

import { div, image } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { alpha, icon, relTime } from "./util.js";
import { keyHint } from "./shortcuts.js";
import {
  filterGalleryMedia,
  formatBytes,
  formatDims,
  unseenGalleryCount,
} from "./gallery-logic.js";

/** Compute aspect-fitted pixel box inside `(boxW, boxH)` without upscaling small images aggressively. */
function fitBox(size, boxW, boxH) {
  if (!size || !(size.w > 0) || !(size.h > 0)) {
    return { w: Math.round(boxW), h: Math.round(boxH) };
  }
  const k = Math.min(boxW / size.w, boxH / size.h);
  return {
    w: Math.max(1, Math.round(size.w * k)),
    h: Math.max(1, Math.round(size.h * k)),
  };
}

/** Render a single image preview inside an alpha-friendly frame. */
function previewImage(id, m, boxW, boxH, c, { rounded = 6 } = {}) {
  const t = c.t;
  const preferredPath = m.thumbPath || m.path;
  const rel = c.imageRel(preferredPath) ?? (m.thumbPath ? c.imageRel(m.path) : null);
  const pending = !rel && (c.imagePending?.(preferredPath) || c.imagePending?.(m.path));
  const frameBg = alpha(t.foreground, 0.05);

  if (!rel) {
    return h_flex().id(id).w(boxW).h(boxH).rounded(rounded).items_center().justify_center()
      .bg(frameBg).border_1().border_color(alpha(t.border, 0.5))
      .child(v_flex().items_center().gap(4).text_size(11).text_color(t.dim)
        .child(icon("image", 16).text_color(t.dim))
        .child(pending ? "Syncing…" : "Unavailable"));
  }

  const fit = fitBox(m.size, boxW - 4, boxH - 4);
  c.traceThumb?.(preferredPath, fit.w, fit.h);
  return h_flex().id(id).w(boxW).h(boxH).rounded(rounded).overflow_hidden()
    .items_center().justify_center().bg(frameBg)
    .child(image(rel).w(fit.w).h(fit.h));
}

function tinyBtn(id, ic, tip, t, onClick, { active = false } = {}) {
  return h_flex().id(id).h(22).w(22).flex_none().items_center().justify_center().rounded(5).cursor_pointer()
    .text_color(active ? t.accent : t.dim)
    .when(active, (e) => e.bg(alpha(t.accent, 0.14)))
    .hover((s) => s.bg(t.hover).text_color(t.foreground))
    .tooltip(tip)
    .on_click(onClick)
    .child(icon(ic, 12));
}

function segPill(id, label, active, t, onClick, { tip = null } = {}) {
  let el = h_flex().id(id).h(22).px(8).flex_none().items_center().rounded(6).cursor_pointer()
    .text_size(11.5)
    .text_color(active ? t.foreground : t.muted)
    .when(active, (e) => e.bg(t.raised).font_medium())
    .hover((s) => s.bg(t.hover).text_color(t.foreground))
    .on_click(onClick)
    .child(label);
  if (tip) el = el.tooltip(tip);
  return el;
}

/**
 * Compact 1-line bar rendered above the composer on narrow panes (< 880 px) when
 * live auto-triggering images arrive while the gallery is closed.
 */
export function galleryNarrowBar(v, t) {
  const g = v.galleryState;
  if (!g || g.open || !(g.narrowNoticeCount > 0)) return null;
  const n = g.narrowNoticeCount;
  const key = keyHint("toggleGallery");
  return h_flex().id("gallery-narrow-bar").w_full().h(32).px(10).gap(8).items_center().rounded(9)
    .bg(t.surface).border_1().border_color(alpha(t.accent, 0.4))
    .child(icon("image", 13.5).text_color(t.accent))
    .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground)
      .child(`${n} new ${n === 1 ? "image" : "images"} ready`))
    .child(h_flex().id("gallery-narrow-open").h(22).px(9).items_center().rounded(6).cursor_pointer()
      .bg(alpha(t.accent, 0.16)).text_size(11.5).font_medium().text_color(t.accent)
      .hover((s) => s.bg(alpha(t.accent, 0.25)))
      .tooltip(key ? `Open image gallery (${key})` : "Open image gallery")
      .on_click((_e, cx) => v.control("gallery:open", cx))
      .child("Open gallery"))
    .child(tinyBtn("gallery-narrow-dismiss", "x", "Dismiss", t, (_e, cx) => v.control("gallery:dismiss-bar", cx)));
}

/**
 * Render the Image Gallery panel (docked right column or inline drawer on narrow panes).
 * `width`: available panel width in px (used for grid card sizing).
 */
export function galleryPanel(v, t, c, { docked = true, width = 340, maxH = 320, showDockTabs = false } = {}) {
  const g = v.galleryState;
  const allMedia = v.sessionMedia();
  const outputs = filterGalleryMedia(allMedia, "outputs");
  const allItems = filterGalleryMedia(allMedia, "all");
  const shown = g.filter === "all" ? allItems : outputs;
  const effMode = v.imageGalleryMode();
  const autoOn = effMode === "auto";
  const now = c.now ?? Date.now();
  const key = keyHint("toggleGallery");

  const innerW = Math.max(220, Math.round(width) - 20);
  const cols = docked && innerW >= 290 ? 2 : docked ? 1 : Math.max(2, Math.floor(innerW / 150));
  const gap = 8;
  const cardW = Math.max(112, Math.floor((innerW - gap * (cols - 1)) / cols));
  const thumbH = cols >= 2 ? 104 : 148;

  const autoTip = autoOn
    ? "Auto-open is ON: gallery opens automatically when commands produce new images · click to switch to Manual"
    : effMode === "manual"
      ? "Auto-open is Manual: badge pulses on new images · click to enable Auto-open"
      : "Image gallery auto-trigger is Off · click to enable Auto-open";

  const header = v_flex().flex_none().border_b_1().border_color(alpha(t.border, 0.7)).px(10).pt(8).pb(7).gap(6)
    .when(showDockTabs, (e) => e.child(
      h_flex().gap(4).pb(2).items_center()
        .child(segPill("dock-tab-gallery", `Gallery (${outputs.length})`, true, t, (_e, cx) => v.control("dock:tab:gallery", cx)))
        .child(segPill("dock-tab-mod", "Plugin", false, t, (_e, cx) => v.control("dock:tab:mod", cx))),
    ))
    .child(h_flex().gap(6).items_center()
      .child(icon("image", 13.5).text_color(t.accent))
      .child(div().text_size(12.5).font_medium().text_color(t.foreground).child("Gallery"))
      .child(div().px(6).py(1).rounded(10).bg(t.raised).text_size(11).text_color(t.muted).child(String(shown.length)))
      .child(div().flex_1())
      .child(h_flex().id("gallery-auto-toggle").h(22).px(7).gap(4).flex_none().items_center().rounded(6).cursor_pointer()
        .text_size(11)
        .when(autoOn, (e) => e.bg(alpha(t.accent, 0.14)).text_color(t.accent).font_medium())
        .when(!autoOn, (e) => e.bg(t.raised).text_color(t.dim))
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip(autoTip)
        .on_click((_e, cx) => v.control("gallery:toggle-auto", cx))
        .child(div().w(6).h(6).rounded_full().bg(autoOn ? t.accent : t.dim))
        .child(autoOn ? "Auto" : "Manual"))
      .child(tinyBtn("gallery-close", "x", key ? `Close gallery (${key})` : "Close gallery", t, (_e, cx) => v.control("gallery:close", cx))))
    .child(h_flex().gap(4).items_center()
      .child(h_flex().gap(2).p(2).rounded(7).bg(alpha(t.foreground, 0.04))
        .child(segPill("gallery-filter-outputs", `Outputs${outputs.length ? ` · ${outputs.length}` : ""}`, g.filter !== "all", t, (_e, cx) => v.control("gallery:filter:outputs", cx)))
        .child(segPill("gallery-filter-all", `All${allItems.length ? ` · ${allItems.length}` : ""}`, g.filter === "all", t, (_e, cx) => v.control("gallery:filter:all", cx))))
      .child(div().flex_1())
      .child(h_flex().gap(2).p(2).rounded(7).bg(alpha(t.foreground, 0.04))
        .child(segPill("gallery-layout-grid", "Grid", g.layout !== "detail", t, (_e, cx) => v.control("gallery:layout:grid", cx)))
        .child(segPill("gallery-layout-detail", "Detail", g.layout === "detail", t, (_e, cx) => v.control("gallery:layout:detail", cx)))));

  let body;
  if (!shown.length) {
    const hasHiddenUser = g.filter !== "all" && allItems.length > 0;
    body = v_flex().flex_1().min_h(120).items_center().justify_center().px(18).py(24).gap(8)
      .child(icon("image", 24).text_color(alpha(t.dim, 0.6)))
      .child(div().text_size(13).font_medium().text_color(t.muted).child("No images yet"))
      .child(div().text_size(11.5).text_color(t.dim).text_center()
        .child("Images generated by commands, tools, or replies will appear here automatically."))
      .when(hasHiddenUser, (e) => e.child(
        h_flex().id("gallery-show-all").mt(4).h(26).px(10).items_center().rounded(7).cursor_pointer()
          .bg(t.raised).border_1().border_color(t.border).text_size(11.5).text_color(t.foreground)
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => v.control("gallery:filter:all", cx))
          .child(`Show ${allItems.length} attached ${allItems.length === 1 ? "image" : "images"}`),
      ));
  } else if (g.layout === "detail") {
    const active = shown.find((m) => m.id === g.selectedId) ?? shown[0];
    const dims = formatDims(active.size);
    const sz = formatBytes(active.bytes);
    const meta = [dims, sz, active.ts ? relTime(active.ts, now) : null].filter(Boolean).join(" · ");
    const previewH = docked ? Math.min(280, Math.max(160, Math.round(innerW * 0.72))) : 160;
    const isNew = g.newBatchIds.has(active.id);

    const detailMain = v_flex().w_full().gap(8)
      .child(div().id(`gal-detail-hit-${active.id}`).relative().w_full().rounded(8).overflow_hidden().border_1().border_color(t.border).cursor_pointer()
        .tooltip("Click to zoom")
        .on_click((_e, cx) => v.enlarge(active.path, active.size, cx))
        .child(previewImage(`gal-detail-${active.id}`, active, innerW, previewH, c, { rounded: 7 }))
        .when(isNew, (e) => e.child(
          div().absolute().top(6).left(6).px(6).py(1).rounded(4).bg(t.accent).text_size(10).font_medium().text_color(t.background).child("NEW"),
        ))
        .when(active.revision != null, (e) => e.child(
          div().absolute().top(6).right(6).px(6).py(1).rounded(4).bg(alpha(t.background, 0.85)).border_1().border_color(t.border)
            .text_size(10).font_medium().text_color(t.foreground).child(`v${active.revision}`),
        )))
      .child(v_flex().gap(3)
        .child(h_flex().gap(6).items_center()
          .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_medium().text_color(t.foreground).child(active.name))
          .when(Boolean(dims), (e) => e.child(div().flex_none().text_size(11).text_color(t.dim).child(dims))))
        .when(Boolean(active.label), (e) => e.child(
          div().id(`gal-detail-lbl-${active.id}`).w_full().truncate().font_family(c.mono).text_size(11).text_color(t.muted).tooltip(active.label).child(active.label),
        ))
        .when(Boolean(meta), (e) => e.child(div().text_size(11).text_color(t.dim).child(meta))))
      .child(h_flex().gap(6).flex_wrap().items_center()
        .child(h_flex().id(`gal-act-zoom-${active.id}`).h(24).px(8).gap(5).items_center().rounded(6).cursor_pointer()
          .bg(alpha(t.accent, 0.14)).text_size(11.5).font_medium().text_color(t.accent)
          .hover((s) => s.bg(alpha(t.accent, 0.24)))
          .on_click((_e, cx) => v.enlarge(active.path, active.size, cx))
          .child(icon("maximize", 11.5)).child("Zoom"))
        .when(Boolean(active.itemId), (e) => e.child(
          h_flex().id(`gal-act-jump-${active.id}`).h(24).px(8).gap(5).items_center().rounded(6).cursor_pointer()
            .bg(t.raised).border_1().border_color(t.border).text_size(11.5).text_color(t.muted)
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .tooltip("Scroll chat to the command that produced this image")
            .on_click((_e, cx) => v.jumpToItem(active.itemId, cx))
            .child(icon("corner-up-right", 11.5)).child("Command"),
        ))
        .child(tinyBtn(`gal-act-copy-${active.id}`, c.copied(`gal:${active.id}`) ? "check" : "copy", "Copy image path", t,
          (_e, cx) => v.copy(`gal:${active.id}`, active.sourcePath || active.path, cx),
          { active: c.copied(`gal:${active.id}`) }))
        .when(Boolean(active.sourcePath) && !v.sharedChat && !v.remoteMachine(), (e) => e.child(
          tinyBtn(`gal-act-open-${active.id}`, "folder", `Open ${active.name}`, t,
            (_e, cx) => v.openFile(active.sourcePath, null, cx, { mustExist: true })),
        )));

    const stripItems = shown.slice(0, g.limit);
    const strip = h_flex().w_full().gap(6).flex_wrap().pt(6).border_t_1().border_color(alpha(t.border, 0.6))
      .children(stripItems.map((m) => {
        const sel = m.id === active.id;
        return div().id(`gal-strip-${m.id}`).rounded(7).p(1).cursor_pointer()
          .border_1().border_color(sel ? t.accent : t.border)
          .when(sel, (e) => e.bg(alpha(t.accent, 0.14)))
          .hover((s) => s.border_color(t.accent))
          .tooltip(m.name)
          .on_click((_e, cx) => v.control(`gallery:select:${m.id}`, cx))
          .child(previewImage(`gal-sthumb-${m.id}`, m, 52, 40, c, { rounded: 5 }));
      }));

    body = v_flex().id("gallery-detail-scroll").flex_1().min_h(0).overflow_y_scroll().p(10).gap(10)
      .child(detailMain)
      .when(shown.length > 1, (e) => e.child(strip));
  } else {
    const visible = shown.slice(0, g.limit);
    const remaining = shown.length - visible.length;
    const rows = [];
    for (let i = 0; i < visible.length; i += cols) {
      const slice = visible.slice(i, i + cols);
      rows.push(h_flex().w_full().gap(gap).items_start().children(slice.map((m) => {
        const isNew = g.newBatchIds.has(m.id);
        const dims = formatDims(m.size);
        const copied = c.copied(`gal:${m.id}`);
        const sub = [dims, m.label ? m.label : m.ts ? relTime(m.ts, now) : null].filter(Boolean).join(" · ");

        return v_flex().id(`gal-card-${m.id}`).w(cardW).flex_none().rounded(9).overflow_hidden()
          .bg(t.surface).border_1().border_color(isNew ? alpha(t.accent, 0.55) : t.border)
          .hover((s) => s.border_color(alpha(t.accent, 0.7)))
          .child(div().id(`gal-hit-${m.id}`).relative().w_full().cursor_pointer()
            .tooltip(`${m.name}${dims ? ` (${dims})` : ""} · Click to zoom`)
            .on_click((_e, cx) => {
              v.galleryState = { ...v.galleryState, selectedId: m.id };
              v.enlarge(m.path, m.size, cx);
            })
            .child(previewImage(`gal-img-${m.id}`, m, cardW - 2, thumbH, c, { rounded: 0 }))
            .when(isNew, (e) => e.child(
              div().absolute().top(5).left(5).px(5).py(1).rounded(4).bg(t.accent)
                .text_size(9.5).font_medium().text_color(t.background).child("NEW"),
            ))
            .when(m.revision != null, (e) => e.child(
              div().absolute().top(5).right(5).px(5).py(1).rounded(4).bg(alpha(t.background, 0.85))
                .border_1().border_color(t.border).text_size(9.5).font_medium().text_color(t.foreground).child(`v${m.revision}`),
            )))
          .child(v_flex().px(7).py(6).gap(2)
            .child(h_flex().gap(4).items_center()
              .child(div().flex_1().min_w(0).truncate().text_size(11.5).font_medium().text_color(t.foreground).child(m.name))
              .when(Boolean(m.itemId), (e) => e.child(
                tinyBtn(`gal-jump-${m.id}`, "corner-up-right", "Jump to command", t, (_e, cx) => {
                  cx.stop_propagation();
                  v.jumpToItem(m.itemId, cx);
                }),
              ))
              .child(tinyBtn(`gal-copy-${m.id}`, copied ? "check" : "copy", "Copy path", t, (_e, cx) => {
                cx.stop_propagation();
                v.copy(`gal:${m.id}`, m.sourcePath || m.path, cx);
              }, { active: copied })))
            .when(Boolean(sub), (e) => e.child(
              div().id(`gal-sub-${m.id}`).w_full().truncate().text_size(10.5).text_color(t.dim).tooltip(sub).child(sub),
            )));
      })));
    }

    body = v_flex().id("gallery-grid-scroll").flex_1().min_h(0).overflow_y_scroll().p(10).gap(gap)
      .children(rows)
      .when(remaining > 0, (e) => e.child(
        h_flex().id("gallery-more").w_full().h(28).items_center().justify_center().rounded(7).cursor_pointer()
          .bg(t.raised).border_1().border_color(t.border).text_size(11.5).text_color(t.muted)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => v.control("gallery:more", cx))
          .child(`Show ${Math.min(40, remaining)} more (${remaining} older)`),
      ));
  }

  const panel = v_flex().id("gallery-panel").bg(t.background).text_color(t.foreground)
    .when(docked, (e) => e.size_full().min_h(0).border_l_1().border_color(t.border))
    .when(!docked, (e) => e.w_full().max_h(maxH).rounded(10).border_1().border_color(t.border).overflow_hidden())
    .child(header)
    .child(body);

  return panel;
}

/** Chrome footer chip (`[🖼 N]`) with subtle unseen accent dot when closed and new outputs arrived. */
export function galleryChromeChip(v, t) {
  const media = v.sessionMedia();
  const outputsCount = media.filter((m) => m && m.origin !== "user").length;
  const totalCount = media.length;
  const count = outputsCount || totalCount;
  const open = Boolean(v.galleryState?.open);
  const unseen = unseenGalleryCount(v.galleryState, media);
  const key = keyHint("toggleGallery");
  const tip = [
    open ? "Hide image gallery" : "Show image gallery",
    count ? `${count} ${count === 1 ? "image" : "images"}` : "No images yet",
    key,
  ].filter(Boolean).join(" · ");

  return h_flex().id("chip-gallery").h(24).px(6).gap(5).flex_none().items_center().rounded(6).cursor_pointer()
    .text_size(12).text_color(open || unseen > 0 ? t.accent : t.muted)
    .when(open, (e) => e.bg(alpha(t.accent, 0.14)))
    .hover((s) => s.bg(t.hover).text_color(t.foreground))
    .tooltip(tip)
    .on_click((_e, cx) => v.control("gallery:toggle", cx))
    .child(icon("image", 12.5).text_color(open || unseen > 0 ? t.accent : t.muted))
    .when(count > 0, (e) => e.child(div().text_size(11.5).child(String(count))))
    .when(!open && unseen > 0, (e) => e.child(div().w(6).h(6).rounded_full().bg(t.accent)));
}
