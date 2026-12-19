// The image viewer: an enlarged image or diagram in a dialog over the window
// (main.js enlarge() opens it), with zoom and pan.
//
//   zoom   ⌘ or ctrl + scroll, around the pointer · + / = and - around the
//          center · 0 fit · 1 100 % · the header's − % + Fit · 10 %–800 %
//   pan    plain scroll (both axes) · drag · clamped: an image larger than
//          the frame always covers it, a smaller one is centered on that axis
//
// Zoom is relative to the image's natural size (an SVG's width/height or
// viewBox, a raster's pixels). The image is drawn at the zoomed size inside an
// overflow-hidden frame, at an offset. GPUI rasterizes an SVG drawn by
// image() once, at its own width/height × 2, and caches it by path, so a
// bigger draw is a stretched bitmap. For sharpness the viewer writes copies of
// the SVG with width/height × 2, 4, 8 (viewBox kept) to data/herdr-chat/zoom and
// draws the smallest one at least as big as the zoom, within RASTER_MAX (past
// that the bitmap stretches). The bucket below stays under the new one while
// it loads, so a switch never shows a blank frame. Trackpad pinch zooms around
// the pointer via on_pinch (Herdr 0.1.18+).
//
// Commands (`chat.viewer:<c>`, for the E2E): zoom:<pct>[:x:y] (around a
// frame point, default the center) · wheel:<dx>:<dy>[:cmd][:x:y] (the wheel
// handler) · drag:<dx>:<dy> (a drag from the frame's center) · key:<k> · fit.
// Its debug dump is debug/viewer.json.

import { div, image } from "gpui-kit";
import * as fs from "fs/promises";
import { h_flex, v_flex } from "gpui-base";
import { appHome, closeOverlay, exec, nextCommand, props, readTextFile, setShared, theme } from "herdr";
import { stateDir } from "./connection.js";
import { Debug } from "./debug.js";
import { alpha, homeRel, icon } from "./util.js";
import { MAC } from "./platform.js";
import {
  GALLERY_JUMP_SHARED,
  GALLERY_QUOTE_SHARED,
  copyImageFileToClipboard,
  findComparePair,
  formatDims,
} from "./gallery-logic.js";

const MIN = 0.1;
const MAX = 8;
const STEP = 1.25; // + and - (and the buttons)
const BUCKETS = [2, 4, 8];
// The largest SVG raster: GPUI draws width/height × 2 device px, so ≤ 8192 px a side
// (the Metal texture limit is 16384) and ≤ 32 Mpx (128 MB).
const RASTER_SIDE = 8192;
const RASTER_AREA = 32e6;
const UNDER_MS = 2000; // the previous bucket stays under a new one this long

export class Viewer {
  constructor(v, cx) {
    this.chat = v.chat ?? null;
    this.readOnly = Boolean(v.readOnly);
    const rawList = Array.isArray(v.images) && v.images.length
      ? v.images.filter((x) => x && typeof x.path === "string" && x.path)
      : [{ path: v.path, w: v.w ?? null, h: v.h ?? null, name: v.name ?? null, label: v.label ?? null, itemId: v.itemId ?? null, sourcePath: v.sourcePath ?? null, sourceGroup: v.sourceGroup ?? null, mimeType: v.mimeType ?? null, revision: v.revision ?? null }];
    this.images = rawList;
    this.index = Math.max(0, Math.min(rawList.length - 1, Number.isInteger(v.index) ? v.index : 0));
    const [W, H] = v.want ?? [900, 600];
    this.frame = { w: W - 32, h: H - (this.images.length > 1 ? 142 : 84), measured: false }; // until on_size_change says
    this.drag = null;
    this.wheels = 0;
    this.copiedUntil = 0;
    this.copiedImgUntil = 0;
    this.compareMode = v.compare ? "side" : null; // null | "side" | "blink"
    this.blinkBefore = false;
    this.focus = cx.focus_handle();
    this.debug = new Debug(cx, "viewer", () => this.dump());
    this.loadIndex(this.index, cx, { initial: true });
    if (this.compareMode && !this.comparePair()) this.compareMode = null;
    cx.spawn(async (cx) => {
      await cx.sleep(30);
      this.focus.focus();
      cx.notify();
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "focus") this.focus.focus();
        else if (c.startsWith("viewer:")) {
          try {
            this.command(c.slice(7), cx);
          } catch (e) {
            this.lastError = String(e?.message ?? e);
          }
        }
        this.debug.mark();
        cx.notify();
      }
    });
  }

  current() {
    return this.images[this.index] ?? this.images[0];
  }

  comparePair() {
    return findComparePair(this.images, this.current());
  }

  cycleCompare() {
    const pair = this.comparePair();
    if (!pair) {
      this.compareMode = null;
      this.blinkBefore = false;
      return false;
    }
    if (!this.compareMode) this.compareMode = "side";
    else if (this.compareMode === "side") { this.compareMode = "blink"; this.blinkBefore = false; }
    else { this.compareMode = null; this.blinkBefore = false; }
    this.debug.mark();
    return true;
  }

  toggleBlink() {
    const pair = this.comparePair();
    if (!pair) return false;
    if (this.compareMode !== "blink") {
      this.compareMode = "blink";
      this.blinkBefore = true;
    } else {
      this.blinkBefore = !this.blinkBefore;
    }
    this.debug.mark();
    return true;
  }

  loadIndex(idx, cx, { initial = false } = {}) {
    const clamped = Math.max(0, Math.min(this.images.length - 1, idx));
    if (!initial && clamped === this.index) return;
    this.index = clamped;
    const cur = this.current();
    this.path = cur.path; // relative to the app's home
    this.abs = `${appHome().replace(/\/$/, "")}/${cur.path}`;
    this.svg = /\.svg$/i.test(cur.path);
    // A raster's size comes with its item or chip (protocol.md v3.7); without one (an older host) it's a
    // guess, since the mod can't read raster files (no fs.read grant). An SVG's is read below.
    this.natural = cur.w > 0 && cur.h > 0 ? { w: cur.w, h: cur.h } : this.svg ? null : { w: 1600, h: 1000 };
    this.fit = true;
    this.z = 1;
    this.x = 0;
    this.y = 0;
    this.drag = null;
    this.blinkBefore = false;
    if (this.compareMode && !this.comparePair()) this.compareMode = null;
    this.source = null;
    this.buckets = new Map([[1, this.path]]); // scale → rel path of a written copy
    this.writing = new Set();
    this.shown = 1; // the bucket drawn last
    this.under = null; // {scale, until}: drawn under a bucket that may still be loading
    const targetAbs = this.abs;
    if (!this.natural) {
      cx.spawn(async (cx) => {
        const sz = (await readSvgSize(targetAbs).catch(() => null)) ?? { w: 1600, h: 1000 };
        if (this.abs !== targetAbs) return;
        this.natural = sz;
        this.refit();
        cx.notify();
      });
    }
    this.refit();
  }

  step(delta, cx) {
    if (this.images.length <= 1) return false;
    const next = (this.index + delta + this.images.length) % this.images.length;
    this.loadIndex(next, cx);
    return true;
  }

  // ---- geometry ----------------------------------------------------------------------

  fitScale() {
    const n = this.natural ?? { w: 1600, h: 1000 };
    return Math.min(this.frame.w / n.w, this.frame.h / n.h, 3);
  }

  limits() {
    return [Math.min(MIN, this.fitScale()), MAX];
  }

  refit() {
    this.fit = true;
    this.z = this.fitScale();
    this.clamp();
    this.debug.mark();
  }

  // An image larger than the frame covers it (no empty edge); a smaller one is centered.
  clamp() {
    const n = this.natural ?? { w: 1600, h: 1000 };
    const W = n.w * this.z, H = n.h * this.z;
    this.x = W <= this.frame.w ? (this.frame.w - W) / 2 : Math.min(0, Math.max(this.frame.w - W, this.x));
    this.y = H <= this.frame.h ? (this.frame.h - H) / 2 : Math.min(0, Math.max(this.frame.h - H, this.y));
  }

  // Zoom to `z` keeping the image point under frame point (px, py) where it is.
  zoomTo(z, px = this.frame.w / 2, py = this.frame.h / 2) {
    const [lo, hi] = this.limits();
    z = Math.min(hi, Math.max(lo, z));
    const ix = (px - this.x) / this.z, iy = (py - this.y) / this.z;
    this.z = z;
    this.x = px - ix * z;
    this.y = py - iy * z;
    this.fit = false;
    this.clamp();
    this.debug.mark();
  }

  pan(dx, dy) {
    this.x += dx;
    this.y += dy;
    this.clamp();
    this.debug.mark();
  }

  // ---- input -------------------------------------------------------------------------

  wheel(dx, dy, zoom, px, py) {
    this.wheels++;
    if (zoom) this.zoomTo(this.z * Math.min(2, Math.max(0.5, Math.exp(dy * 0.01))), px, py);
    else this.pan(dx, dy);
  }

  key(k, cx) {
    if (k === "+" || k === "=") this.zoomTo(this.z * STEP);
    else if (k === "-" || k === "_") this.zoomTo(this.z / STEP);
    else if (k === "0") this.refit();
    else if (k === "1") this.zoomTo(1);
    else if (k === "left" || k === "ArrowLeft") {
      if (!this.step(-1, cx)) return false;
    } else if (k === "right" || k === "ArrowRight") {
      if (!this.step(1, cx)) return false;
    } else if (k === "home" && this.images.length > 1) {
      this.loadIndex(0, cx);
    } else if (k === "end" && this.images.length > 1) {
      this.loadIndex(this.images.length - 1, cx);
    } else if (k === "c" || k === "C") {
      if (!this.cycleCompare()) return false;
    } else if (k === " " || k === "space") {
      if (!this.toggleBlink()) return false;
    } else return false;
    this.lastKey = k;
    return true;
  }

  command(c, cx) {
    const [op, ...a] = c.split(":");
    const num = (i, d) => (a[i] === undefined || a[i] === "" ? d : Number(a[i]));
    if (op === "zoom") this.zoomTo(num(0, 100) / 100, num(1, undefined), num(2, undefined));
    else if (op === "wheel") {
      const zoom = a[2] === "cmd" || a[2] === "ctrl";
      const at = zoom ? 3 : 2;
      this.wheel(num(0, 0), num(1, 0), zoom, num(at, this.frame.w / 2), num(at + 1, this.frame.h / 2));
    } else if (op === "drag") {
      const cx0 = this.frame.w / 2, cy0 = this.frame.h / 2;
      this.dragStart(cx0, cy0);
      this.dragMove(cx0 + num(0, 0), cy0 + num(1, 0));
      this.dragEnd();
    } else if (op === "key") this.key(a.join(":"), cx);
    else if (op === "fit") this.refit();
    else if (op === "prev") this.step(-1, cx);
    else if (op === "next") this.step(1, cx);
    else if (op === "select") this.loadIndex(num(0, 0), cx);
    this.want(cx);
  }

  dragStart(px, py) {
    this.drag = { px, py, x: this.x, y: this.y };
    this.debug.mark();
  }

  dragMove(px, py) {
    if (!this.drag) return false;
    this.x = this.drag.x + px - this.drag.px;
    this.y = this.drag.y + py - this.drag.py;
    this.clamp();
    this.debug.mark();
    return true;
  }

  dragEnd() {
    if (!this.drag) return;
    this.drag = null;
    this.drags = (this.drags ?? 0) + 1;
    this.debug.mark();
  }

  // ---- sharp SVGs: copies drawn bigger -------------------------------------------------

  // The scale the zoom wants (the smallest bucket ≥ z within the raster cap).
  bucketFor(z) {
    if (!this.svg || !this.natural || z <= 1) return 1;
    const { w, h } = this.natural;
    let best = 1;
    for (const b of BUCKETS) {
      const rw = w * b * 2, rh = h * b * 2;
      if (rw > RASTER_SIDE || rh > RASTER_SIDE || rw * rh > RASTER_AREA) break;
      best = b;
      if (b >= z) break;
    }
    return best;
  }

  // The best bucket written so far for the zoom (the wanted one is written in the background).
  bucket() {
    const want = this.bucketFor(this.z);
    let b = 1;
    for (const [s] of this.buckets) if (s <= want && s > b) b = s;
    return b;
  }

  want(cx) {
    const b = this.bucketFor(this.z);
    if (this.buckets.has(b) || this.writing.has(b)) return;
    const targetAbs = this.abs;
    const targetNatural = this.natural;
    const targetBuckets = this.buckets;
    const targetWriting = this.writing;
    const cachedSource = this.source;
    targetWriting.add(b);
    cx.spawn(async (cx) => {
      try {
        const text = cachedSource ?? ((await readTextFile(targetAbs)) ?? "");
        if (this.abs !== targetAbs) return;
        if (this.source == null) this.source = text;
        const out = scaledSvg(text, targetNatural, b);
        if (!out) throw new Error("no <svg> root to scale");
        const dir = `${stateDir()}/zoom`;
        const file = `${dir}/${hash(targetAbs)}-${targetAbs.split("/").pop().replace(/\.svg$/i, "")}@${b}x.svg`;
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(file, out);
        if (this.abs !== targetAbs || this.buckets !== targetBuckets) return;
        const rel = homeRel(file, appHome());
        if (rel) targetBuckets.set(b, rel);
      } catch (e) {
        if (this.abs === targetAbs) this.bucketError = String(e?.message ?? e);
      } finally {
        targetWriting.delete(b);
        this.debug.mark();
        cx.notify();
      }
    });
  }

  // ---- view --------------------------------------------------------------------------

  render(cx) {
    this.renders = (this.renders ?? 0) + 1;
    const t = theme();
    const n = this.natural ?? { w: 1600, h: 1000 };
    const W = Math.round(n.w * this.z), H = Math.round(n.h * this.z);
    this.want(cx);
    const b = this.bucket();
    if (b !== this.shown) {
      this.under = { scale: this.shown, until: Date.now() + UNDER_MS };
      this.shown = b;
      cx.spawn(async (cx) => { await cx.sleep(UNDER_MS + 50); cx.notify(); });
    }
    if (this.under && Date.now() > this.under.until) this.under = null;
    const drawn = { w: W, h: H, x: Math.round(this.x), y: Math.round(this.y), scale: b, path: this.buckets.get(b) };
    if (JSON.stringify(drawn) !== JSON.stringify(this.drawn)) { this.drawn = drawn; this.debug.mark(); }
    const placed = (scale) => div().absolute().left(Math.round(this.x)).top(Math.round(this.y)).w(W).h(H)
      .child(image(this.buckets.get(scale) ?? this.path).size_full());
    const cur = this.current();
    const multi = this.images.length > 1;
    const pair = this.comparePair();
    const compareActive = Boolean(pair && this.compareMode);
    const title = cur.name || this.path.split("/").pop();
    const dims = formatDims(this.natural);
    const copied = Date.now() < this.copiedUntil;
    const copiedImg = Date.now() < this.copiedImgUntil;
    const pct = Math.round(this.z * 100);
    const btn = (id, label, tip, onClick, { active = false } = {}) => h_flex().id(id).h(26).min_w(26).px(8).gap(5).justify_center().items_center().rounded(6).cursor_pointer()
      .text_size(12).text_color(active ? t.accent : t.muted)
      .when(active, (e) => e.bg(alpha(t.accent, 0.14)).font_medium())
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tip)
      .on_click((_e, cx) => { onClick(cx); this.want(cx); cx.notify(); }).child(label);

    const fitInBox = (im, maxW, maxH) => {
      const iw = im?.w > 0 ? im.w : 1600;
      const ih = im?.h > 0 ? im.h : 1000;
      const k = Math.min(Math.max(40, maxW) / iw, Math.max(40, maxH) / ih, 2);
      return { w: Math.max(16, Math.round(iw * k)), h: Math.max(16, Math.round(ih * k)) };
    };

    let frame;
    if (compareActive && this.compareMode === "side") {
      const halfW = Math.max(160, Math.floor((this.frame.w - 28) / 2));
      const paneH = Math.max(160, Math.floor(this.frame.h - 24));
      const bSz = fitInBox(pair.before, halfW - 16, paneH - 34);
      const aSz = fitInBox(pair.after, halfW - 16, paneH - 34);
      const sidePane = (id, labelText, accent, im, sz) => v_flex().id(id).flex_1().h_full().min_w(0).relative().rounded(8).overflow_hidden()
        .bg(alpha(t.foreground, 0.04)).border_1().border_color(accent ? alpha(t.accent, 0.45) : alpha(t.border, 0.6))
        .items_center().justify_center().p(10)
        .child(div().absolute().top(8).left(8).px(7).py(2).rounded(5)
          .bg(accent ? t.accent : alpha(t.background, 0.88)).border_1().border_color(accent ? t.accent : t.border)
          .text_size(11).font_medium().text_color(accent ? t.background : t.foreground).child(labelText))
        .child(image(im.path).w(sz.w).h(sz.h));
      frame = h_flex().id("viewer-frame").flex_1().min_h(0).w_full().gap(10).p(6).rounded(8)
        .bg(alpha(t.foreground, 0.02)).border_1().border_color(alpha(t.border, 0.5))
        .on_size_change((sz, cx) => {
          if (this.frame.measured && Math.abs(sz.width - this.frame.w) < 0.5 && Math.abs(sz.height - this.frame.h) < 0.5) return;
          this.frame = { w: sz.width, h: sz.height, measured: true };
          cx.notify();
        })
        .child(sidePane("viewer-cmp-before", `Before · v${pair.before.revision ?? 1}`, false, pair.before, bSz))
        .child(sidePane("viewer-cmp-after", `After · v${pair.after.revision ?? 2}`, true, pair.after, aSz));
    } else {
      const blinkTarget = compareActive && this.compareMode === "blink"
        ? (this.blinkBefore ? pair.before : pair.after)
        : null;
      const blinkEl = blinkTarget
        ? div().absolute().left(Math.round(this.x)).top(Math.round(this.y)).w(W).h(H)
            .child(image(blinkTarget.path).size_full())
        : null;
      frame = div().id("viewer-frame").flex_1().min_h(0).w_full().relative().overflow_hidden().rounded(8)
        .bg(alpha(t.foreground, 0.04)).border_1().border_color(alpha(t.border, 0.5))
        .when(Boolean(this.drag), (e) => e.cursor_grabbing()).when(!this.drag, (e) => e.cursor_grab())
        .on_size_change((sz, cx) => {
          if (this.frame.measured && Math.abs(sz.width - this.frame.w) < 0.5 && Math.abs(sz.height - this.frame.h) < 0.5) return;
          this.frame = { w: sz.width, h: sz.height, measured: true };
          if (this.fit) this.refit(); else this.clamp();
          this.debug.mark();
          cx.notify();
        })
        .on_scroll_wheel((e, cx) => {
          const p = local(e);
          this.wheel(e.delta.x, e.delta.y, e.modifiers.platform || e.modifiers.control, p.x, p.y);
          cx.stop_propagation();
          cx.notify();
        })
        .on_pinch((e, cx) => {
          if (!e.delta) return;
          const p = local(e);
          this.zoomTo(this.z * Math.min(2, Math.max(0.5, Math.exp(e.delta))), p.x, p.y);
          this.want(cx);
          cx.stop_propagation();
          cx.notify();
        })
        .on_mouse_down("left", (e, cx) => {
          this.focus.focus();
          const p = local(e);
          this.dragStart(p.x, p.y);
          this.dragOrigin = { x: e.position.x - p.x, y: e.position.y - p.y }; // the frame's window position
          cx.notify();
        })
        .children(blinkEl ? [blinkEl] : (this.under && this.under.scale !== b ? [placed(this.under.scale), placed(b)] : [placed(b)]))
        .when(Boolean(blinkTarget), (e) => e.child(
          h_flex().id("viewer-blink-pill").absolute().top(10).left(10).h(26).px(10).gap(6).items_center().rounded(6).cursor_pointer()
            .bg(this.blinkBefore ? alpha(t.background, 0.9) : t.accent)
            .border_1().border_color(this.blinkBefore ? t.border : t.accent)
            .text_size(11.5).font_medium().text_color(this.blinkBefore ? t.foreground : t.background)
            .tooltip("Press Space or click to blink between Before & After")
            .on_click((_e, cx) => { cx.stop_propagation(); this.toggleBlink(); cx.notify(); })
            .child(this.blinkBefore ? `Before · v${pair.before.revision ?? 1}` : `After · v${pair.after.revision ?? 2}`)
            .child(div().text_size(10.5).opacity(0.8).child("· Space to flip")),
        ));
    }
    const filmstrip = multi
      ? h_flex().id("viewer-filmstrip").flex_none().w_full().h(52).px(4).gap(6).items_center()
          .when(this.images.length <= 10, (e) => e.justify_center())
          .when(this.images.length > 10, (e) => e.justify_start())
          .overflow_x_scroll()
          .children(this.images.map((im, i) => {
            const active = i === this.index;
            const src = im.thumbPath || im.path;
            let tw = 42;
            let th = 40;
            if (im.w > 0 && im.h > 0) {
              const s = Math.min(42 / im.w, 40 / im.h);
              tw = Math.max(8, Math.round(im.w * s));
              th = Math.max(8, Math.round(im.h * s));
            }
            return h_flex().id(`viewer-thumb-${i}`).w(46).h(44).flex_none().rounded(6).p(1).overflow_hidden().cursor_pointer()
              .items_center().justify_center().bg(alpha(t.foreground, 0.05))
              .border_1().border_color(active ? t.accent : t.border)
              .when(active, (e) => e.bg(alpha(t.accent, 0.14)))
              .hover((s) => s.border_color(t.accent))
              .tooltip(`${i + 1}/${this.images.length} · ${im.name || im.path.split("/").pop()}`)
              .on_click((_e, cx) => { this.loadIndex(i, cx); this.want(cx); cx.notify(); })
              .child(image(src).w(tw).h(th));
          }))
      : null;
    return v_flex().id("viewer").size_full().bg(t.background).p(16).gap(10)
      .track_focus(this.focus)
      .on_key_down((e, cx) => {
        const m = e.modifiers;
        if (m.platform || m.control || m.alt) return;
        if (this.key(e.key_char ?? e.key, cx)) { this.want(cx); cx.stop_propagation(); cx.notify(); }
      })
      .when(Boolean(this.drag && this.dragOrigin), (el) => el.on_window_mouse_move((e, cx) => {
        if (!this.drag || !this.dragOrigin) return;
        if (this.dragMove(e.position.x - this.dragOrigin.x, e.position.y - this.dragOrigin.y)) cx.notify();
      }))
      .on_window_mouse_up("left", (_e, cx) => { if (this.drag) { this.dragEnd(); cx.notify(); } })
      .child(h_flex().gap(4).items_center()
        .when(multi, (e) => e
          .child(btn("viewer-prev", "‹", "Previous image (←)", (cx) => this.step(-1, cx)))
          .child(div().flex_none().px(4).text_size(11.5).text_color(t.muted).child(`${this.index + 1} / ${this.images.length}`))
          .child(btn("viewer-next", "›", "Next image (→)", (cx) => this.step(1, cx)))
          .child(div().w(4)))
        .child(div().id("viewer-title").flex_none().max_w(220).truncate().text_size(12).font_medium().text_color(t.foreground).tooltip(cur.label || title).child(title))
        .when(cur.revision != null, (e) => e.child(div().flex_none().px(5).py(1).rounded(4).bg(t.raised).text_size(10.5).text_color(t.muted).child(`v${cur.revision}`)))
        .when(Boolean(dims), (e) => e.child(div().flex_none().pl(4).text_size(11).text_color(t.dim).child(dims)))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).pl(8).child(
          compareActive
            ? `Comparing v${pair.before.revision ?? 1} ↔ v${pair.after.revision ?? 2} · C switch mode · Space blink`
            : `${MAC ? "⌘" : "Ctrl+"} scroll to zoom · drag to pan · 0 fit${multi ? " · ←/→ switch" : ""}${pair ? " · C compare" : ""}`,
        ))
        .when(Boolean(pair), (e) => e.child(
          btn("viewer-compare", h_flex().gap(4).items_center().child(icon("arrow-left-right", 12)).child(
            this.compareMode === "side" ? "Side" : this.compareMode === "blink" ? "Blink" : `Compare`,
          ), "Compare revisions (C: Side-by-Side / Blink / Single · Space: Blink)", () => {
            this.cycleCompare();
          }, { active: compareActive }),
        ))
        .when(Boolean(this.chat && !this.readOnly), (e) => e.child(
          btn("viewer-quote", h_flex().gap(4).items_center().child(icon("quote", 12)).child("Ask"), "Reference this image in your reply", () => {
            setShared(GALLERY_QUOTE_SHARED, {
              chat: this.chat,
              name: cur.name || title,
              sourcePath: cur.sourcePath ?? null,
              revision: cur.revision ?? null,
              at: Date.now(),
            });
            closeOverlay(props()?.overlay);
          }),
        ))
        .when(Boolean(cur.itemId && this.chat), (e) => e.child(
          btn("viewer-jump", h_flex().gap(4).items_center().child(icon("corner-up-right", 12)).child("Command"), "Jump to command in chat", () => {
            setShared(GALLERY_JUMP_SHARED, { chat: this.chat, itemId: cur.itemId, at: Date.now() });
            closeOverlay(props()?.overlay);
          }),
        ))
        .child(btn("viewer-copy-img", h_flex().gap(4).items_center().child(icon(copiedImg ? "check" : "image", 12)).child(copiedImg ? "Copied" : "Copy"), "Copy image to clipboard", (cx) => {
          const absTarget = this.abs;
          const mimeTarget = cur.mimeType ?? null;
          cx.spawn(async (cx) => {
            const ok = await copyImageFileToClipboard(exec, absTarget, mimeTarget, { mac: MAC });
            if (ok) {
              this.copiedImgUntil = Date.now() + 1500;
              cx.notify();
              await cx.sleep(1550);
              cx.notify();
            } else {
              cx.write_to_clipboard(cur.sourcePath || absTarget);
              this.copiedUntil = Date.now() + 1500;
              cx.notify();
              await cx.sleep(1550);
              cx.notify();
            }
          });
        }, { active: copiedImg }))
        .child(btn("viewer-copy", h_flex().gap(4).items_center().child(icon(copied ? "check" : "copy", 12)).child(copied ? "Copied" : "Path"), "Copy image path", (cx) => {
          cx.write_to_clipboard(cur.sourcePath || this.abs);
          this.copiedUntil = Date.now() + 1500;
          cx.spawn(async (cx) => { await cx.sleep(1550); cx.notify(); });
        }, { active: copied }))
        .child(div().w(4))
        .child(btn("viewer-out", "−", "Zoom out (-)", () => this.zoomTo(this.z / STEP)))
        .child(btn("viewer-pct", `${pct} %`, "Fit (0)", () => this.refit()).min_w(52))
        .child(btn("viewer-in", "+", "Zoom in (+)", () => this.zoomTo(this.z * STEP)))
        .child(btn("viewer-fit", "Fit", "Fit (0)", () => this.refit()))
        .child(div().w(8))
        .child(btn("viewer-close", "Close · Esc", "Close (Esc)", () => closeOverlay(props()?.overlay))))
      .child(frame)
      .when(Boolean(filmstrip), (e) => e.child(filmstrip));
  }

  dump() {
    return {
      viewer: {
        renders: this.renders ?? 0, path: this.path, index: this.index, count: this.images.length, svg: this.svg, natural: this.natural, frame: this.frame, fit: this.fit,
        zoom: +this.z.toFixed(4), pct: Math.round(this.z * 100), fitPct: Math.round(this.fitScale() * 100),
        pan: { x: Math.round(this.x), y: Math.round(this.y) }, drawn: this.drawn ?? null,
        buckets: Object.fromEntries(this.buckets), wanted: this.bucketFor(this.z), under: this.under?.scale ?? null,
        focused: this.focus.is_focused(), dragging: Boolean(this.drag), drags: this.drags ?? 0, wheels: this.wheels,
        lastKey: this.lastKey ?? null, bucketError: this.bucketError ?? null, error: this.lastError ?? null,
      },
    };
  }
}

// An event's point in the element it was delivered to.
function local(e) {
  if (e.local_position) return e.local_position;
  if (e.bounds) return { x: e.position.x - e.bounds.x, y: e.position.y - e.bounds.y };
  return e.position;
}

// The SVG with its root drawn `b` times bigger: width/height × b, the viewBox kept (added when missing).
export function scaledSvg(text, natural, b) {
  const m = /<svg\b[^>]*>/.exec(text);
  if (!m || !natural) return null;
  let root = m[0].replace(/\s(width|height)="[^"]*"/g, "");
  if (!/\sviewBox="/.test(root)) root = root.replace(/<svg\b/, `<svg viewBox="0 0 ${natural.w} ${natural.h}"`);
  root = root.replace(/<svg\b/, `<svg width="${natural.w * b}" height="${natural.h * b}"`);
  return text.slice(0, m.index) + root + text.slice(m.index + m[0].length);
}

function hash(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

// An SVG's natural size: its width/height, else its viewBox. Null when unknown.
export async function readSvgSize(path) {
  const head = ((await readTextFile(path)) ?? "").slice(0, 2000);
  const vb = /viewBox="\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)/.exec(head);
  const w = Number(/\swidth="([\d.]+)(px)?"/.exec(head)?.[1] ?? vb?.[1]);
  const h = Number(/\sheight="([\d.]+)(px)?"/.exec(head)?.[1] ?? vb?.[2]);
  return w > 0 && h > 0 ? { w, h } : null;
}
