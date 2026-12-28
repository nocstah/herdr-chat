// A finished block (code card, or markdown that's no longer the streaming
// tail) as a retained nested view (cx.new): it rebuilds
// only when its props change (set_props), not on every render of the chat,
// so a long answer streaming under a few big highlighted blocks stays cheap.
// Its clicks go back to the chat view that owns it (`owners`, by `owner` id).
//
// A code card's lines scroll sideways by their scrollbar only, and select
// with the mouse: drag (double-click a word, triple-click a line), ⌘C copies,
// Esc or a press elsewhere clears. The lines are monospace, so a point is a
// line and a column: the column width is the widest line's width over its
// length.

import { View, div } from "gpui-kit";
import { v_flex, h_flex, Scrollbar } from "gpui-base";
import { theme } from "herdr";
import { alpha, codeLine, monoFont, spansText } from "./util.js";
import { LINE_H, codeCard, markdown } from "./rich.js";
import { appZoom } from "./timeline.js";

export const owners = new Map(); // owner id → the chat view (main.js)

const COPY = "herdrchat_code_copy", CLEAR = "herdrchat_code_clear";
const PAD_X = 12, PAD_Y = 8;
const OUT_LINE_H = LINE_H - 1;
const OUT_MAX_H = 446; // 24 lines * 18 + 4 top pad + 10 bottom scrollbar lane
const OUT_PAD_TOP = 4;
const OUT_PAD_BOT = 10; // dedicated bottom lane for horizontal scrollbar so it never overlaps text
const OUT_OVERSCAN = 4;
const OUT_BAR = 6;
// Kept off `this` so gpui-shell's bounded rollback snapshot during `update(props)`
// never walks thousands of syntax-highlighted span objects (10,000-object limit).
const OUT_CACHE = new WeakMap();
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const before = (a, b) => a.r < b.r || (a.r === b.r && a.c <= b.c);
const WORD = /[\p{L}\p{N}_$]/u;

// A code card's bindings in the app's keymap (keymap.js says when).
export function bindCodeKeys(cx) {
  cx.bind_keys([
    { keystroke: "cmd-c", action: COPY, context: "HerdrChatCode" },
    { keystroke: "ctrl-c", action: COPY, context: "HerdrChatCode" },
    { keystroke: "ctrl-shift-c", action: COPY, context: "HerdrChatCode" },
    { keystroke: "ctrl-insert", action: COPY, context: "HerdrChatCode" },
    { keystroke: "escape", action: CLEAR, context: "HerdrChatCode" },
  ]);
}

export class CodeView extends View {
  init(props, cx) {
    this.p = props ?? {};
    if (this.p.markdown != null) return;
    if (this.p.output || this.p.diff) {
      this.outTop = 0;
      this.outLeft = 0;
      this.outViewW = 0;
      this.outDrag = null;
      this.outPinned = false;
      if (this.p.output) this.initOutputScroll();
      return;
    }
    this.focus = cx.focus_handle();
    this.sel = null; // {a, b}: where the press was and where the pointer is, as {r: line, c: column}
    this.dragging = false;
    this.linesW = 0; // the lines' own width (the widest)
    /** @type {boolean} */ this.hover = false; // the pointer is over the card: its language, Copy and sideways bar show (rich.js codeCard)
    this.viewW = 0;
    owners.get(this.p.owner)?.codeSel?.set(this.p.key, this); // the E2E's chat.codesel command
  }

  update(props) {
    const prev = this.p;
    this.p = props ?? {};
    if (this.p.output) {
      const linesChanged = prev?.linesId !== this.p.linesId || prev?.lines !== this.p.lines;
      if (prev?.folded !== this.p.folded || (linesChanged && !this.p.headFirst && !this.outPinned)) {
        this.outPinned = false;
        this.initOutputScroll();
      } else {
        const m = this.outputMetrics();
        this.outTop = clamp(this.outTop ?? 0, 0, m.maxTop);
        this.outLeft = clamp(this.outLeft ?? 0, 0, m.maxLeft);
      }
    } else if (this.p.diff) {
      const m = this.diffMetrics();
      this.outTop = clamp(this.outTop ?? 0, 0, m.maxTop);
      this.outLeft = clamp(this.outLeft ?? 0, 0, m.maxLeft);
    }
  }

  outputMetrics() {
    const raw = this.p.lines ?? owners.get(this.p.owner)?.code?.block(this.p.key)?.lines ?? [];
    const folded = Boolean(this.p.folded);
    const previewCap = this.p.previewCap ?? 20;
    const cacheKey = `${folded ? 1 : 0}:${previewCap}:${Boolean(this.p.headFirst) ? 1 : 0}`;
    let cache = OUT_CACHE.get(this);
    if (!cache || cache.linesRef !== raw || cache.cacheKey !== cacheKey) {
      const trimmed = raw.length > 1 && !raw[raw.length - 1]?.some?.((x) => x.text) ? raw.slice(0, -1) : raw;
      const sliceFrom = folded && !this.p.headFirst ? Math.max(0, trimmed.length - previewCap) : 0;
      const shown = folded ? (this.p.headFirst ? trimmed.slice(0, previewCap) : trimmed.slice(sliceFrom)) : trimmed;
      let maxChars = 0;
      for (let i = 0; i < shown.length; i++) {
        const len = spansText(shown[i]).length;
        if (len > maxChars) maxChars = len;
      }
      cache = { linesRef: raw, cacheKey, lines: shown, sliceFrom, maxChars };
      OUT_CACHE.set(this, cache);
    }
    const lines = cache.lines;
    const n = lines.length;
    const sliceFrom = cache.sliceFrom;
    const first = this.p.first != null ? this.p.first + sliceFrom : null;
    const gutterW = first != null ? Math.max(2, String(first + n).length) * 7.6 + 14 : 0;
    const padY = OUT_PAD_TOP + OUT_PAD_BOT;
    const totalH = n * OUT_LINE_H + OUT_PAD_TOP;
    const textMaxH = OUT_MAX_H - OUT_PAD_BOT;
    const textH = folded ? Math.max(OUT_LINE_H + OUT_PAD_TOP, totalH) : Math.min(textMaxH, Math.max(OUT_LINE_H + OUT_PAD_TOP, totalH));
    const viewH = textH + OUT_PAD_BOT;
    const maxTop = folded ? 0 : Math.max(0, totalH - textH);
    const viewW = this.outViewW > 0 ? this.outViewW : 640;
    const contentW = gutterW + Math.ceil(cache.maxChars * 7.5) + 20;
    const maxLeft = Math.max(0, contentW - viewW);
    return { lines, n, first, gutterW, totalH, textH, viewH, maxTop, viewW, contentW, maxLeft, folded };
  }

  initOutputScroll() {
    const m = this.outputMetrics();
    this.outTop = m.folded || this.p.headFirst ? 0 : m.maxTop;
    this.outLeft = 0;
  }

  renderOutput(t) {
    const m = this.outputMetrics();
    this.outTop = clamp(this.outTop ?? 0, 0, m.maxTop);
    this.outLeft = clamp(this.outLeft ?? 0, 0, m.maxLeft);
    const start = m.folded ? 0 : Math.max(0, Math.floor((this.outTop - OUT_PAD_TOP) / OUT_LINE_H) - OUT_OVERSCAN);
    const end = m.folded ? m.n : Math.min(m.n, Math.ceil((this.outTop + m.textH - OUT_PAD_TOP) / OUT_LINE_H) + OUT_OVERSCAN);
    const base = this.p.colorKey === "foreground" ? t.foreground : t.muted;
    const rows = [];
    for (let i = start; i < end; i++) {
      const line = codeLine(m.lines[i], t, base);
      rows.push(m.first == null
        ? div().flex_none().h(OUT_LINE_H).child(line)
        : h_flex().flex_none().h(OUT_LINE_H)
          .child(div().flex_none().w(m.gutterW).pr(10).text_color(t.dim).opacity(0.7).flex().justify_end().child(String(m.first + i)))
          .child(line));
    }
    const overY = m.maxTop > 1;
    const thumbH = overY ? Math.max(24, (m.textH * m.textH) / m.totalH) : 0;
    const thumbTop = overY ? ((m.textH - thumbH) * this.outTop) / m.maxTop : 0;
    const overX = m.maxLeft > 1 && this.outViewW > 0;
    const thumbW = overX ? Math.max(24, (m.viewW * m.viewW) / m.contentW) : 0;
    const thumbLeft = overX ? ((m.viewW - thumbW) * this.outLeft) / m.maxLeft : 0;
    const id = `outv-${this.p.owner}-${this.p.key}`;
    return div().id(id).relative().w_full().h(m.viewH).overflow_hidden()
      .font_family(monoFont()).text_size(12).line_height(`${OUT_LINE_H}px`)
      .on_size_change((sz, cx) => {
        const w = sz.width / appZoom();
        if (w > 0 && Math.abs(w - this.outViewW) > 0.5) {
          this.outViewW = w;
          const ml = Math.max(0, m.contentW - w);
          if (this.outLeft > ml) this.outLeft = ml;
          cx.notify();
        }
      })
      .on_scroll_wheel((e, cx) => {
        const z = appZoom();
        const dx = (e.delta.x ?? 0) / z;
        const dy = (e.delta.y ?? 0) / z;
        const sideways = (e.modifiers?.shift && dx === 0) || Math.abs(dx) > Math.abs(dy);
        if (sideways) {
          const delta = e.modifiers?.shift && dx === 0 ? dy : dx;
          const next = clamp(this.outLeft - delta, 0, m.maxLeft);
          if (next !== this.outLeft) {
            this.outLeft = next;
            cx.stop_propagation();
            cx.notify();
          }
          return;
        }
        if (m.maxTop <= 0) return;
        const next = clamp(this.outTop - dy, 0, m.maxTop);
        if (next !== this.outTop) {
          this.outTop = next;
          this.outPinned = true;
          cx.stop_propagation();
          cx.notify();
        }
      })
      .when(Boolean(this.outDrag), (el) => el.on_window_mouse_move((e, cx) => {
        const d = this.outDrag;
        if (!d) return;
        const z = appZoom();
        if (d.axis === "x") {
          const next = clamp(d.left + (((e.position.x - d.x) / z) * m.maxLeft) / Math.max(1, m.viewW - thumbW), 0, m.maxLeft);
          if (next !== this.outLeft) { this.outLeft = next; cx.notify(); }
        } else {
          const next = clamp(d.top + (((e.position.y - d.y) / z) * m.maxTop) / Math.max(1, m.textH - thumbH), 0, m.maxTop);
          if (next !== this.outTop) { this.outTop = next; this.outPinned = true; cx.notify(); }
        }
      }))
      .on_window_mouse_up("left", (_e, cx) => { if (this.outDrag) { this.outDrag = null; cx.notify(); } })
      .child(div().relative().w_full().h(m.textH).overflow_hidden()
        .child(v_flex().absolute().top(OUT_PAD_TOP + start * OUT_LINE_H - this.outTop).left(-this.outLeft).items_start().children(rows)))
      .when(overY, (e) => e.child(div().id(`${id}-sy`).absolute().right(1).top(thumbTop).w(OUT_BAR).h(thumbH).rounded(3)
        .bg(alpha(t.muted, 0.35)).hover((s) => s.bg(alpha(t.muted, 0.6)))
        .on_mouse_down("left", (ev, cx) => { this.outDrag = { axis: "y", y: ev.position.y, top: this.outTop }; cx.stop_propagation(); cx.notify(); })))
      .when(overX, (e) => e.child(div().id(`${id}-sx`).absolute().bottom(1).left(thumbLeft).h(OUT_BAR).w(thumbW).rounded(3)
        .bg(alpha(t.muted, 0.35)).hover((s) => s.bg(alpha(t.muted, 0.6)))
        .on_mouse_down("left", (ev, cx) => { this.outDrag = { axis: "x", x: ev.position.x, left: this.outLeft }; cx.stop_propagation(); cx.notify(); })));
  }

  diffMetrics() {
    const raw = this.p.diffLines ?? owners.get(this.p.owner)?.code?.block(this.p.key)?.diffLines ?? [];
    let cache = OUT_CACHE.get(this);
    if (!cache || cache.diffRef !== raw) {
      const shown = [];
      let maxN = 9;
      let maxChars = 0;
      for (let i = 0; i < raw.length; i++) {
        const l = raw[i];
        if (l.kind === "meta") continue;
        shown.push(l);
        if (l.old != null && l.old > maxN) maxN = l.old;
        if (l.new != null && l.new > maxN) maxN = l.new;
        const len = spansText(l.spans).length;
        if (len > maxChars) maxChars = len;
      }
      cache = { diffRef: raw, lines: shown, maxN, maxChars };
      OUT_CACHE.set(this, cache);
    }
    const lines = cache.lines;
    const n = lines.length;
    const nw = String(cache.maxN).length * 7.4 + 8;
    const gutterW = nw * 2 + 16;
    const totalH = n * LINE_H + OUT_PAD_TOP;
    const textMaxH = OUT_MAX_H - OUT_PAD_BOT;
    const textH = Math.min(textMaxH, Math.max(LINE_H + OUT_PAD_TOP, totalH));
    const viewH = textH + OUT_PAD_BOT;
    const maxTop = Math.max(0, totalH - textH);
    const viewW = this.outViewW > 0 ? this.outViewW : 640;
    const contentW = gutterW + Math.ceil(cache.maxChars * 7.5) + 20;
    const maxLeft = Math.max(0, contentW - viewW);
    const rowW = Math.max(viewW, contentW);
    return { lines, n, nw, totalH, textH, viewH, maxTop, viewW, contentW, maxLeft, rowW };
  }

  renderDiff(t) {
    const m = this.diffMetrics();
    this.outTop = clamp(this.outTop ?? 0, 0, m.maxTop);
    this.outLeft = clamp(this.outLeft ?? 0, 0, m.maxLeft);
    const start = Math.max(0, Math.floor((this.outTop - OUT_PAD_TOP) / LINE_H) - OUT_OVERSCAN);
    const end = Math.min(m.n, Math.ceil((this.outTop + m.textH - OUT_PAD_TOP) / LINE_H) + OUT_OVERSCAN);
    const hunkBg = alpha(t.ansi4, 0.07);
    const addBg = alpha(t.ansi2, 0.13);
    const delBg = alpha(t.ansi1, 0.13);
    const rows = [];
    for (let i = start; i < end; i++) {
      const l = m.lines[i];
      if (l.kind === "hunk" || l.kind === "meta") {
        rows.push(h_flex().flex_none().min_w(m.rowW).h(LINE_H).items_center().px(8).bg(hunkBg).text_color(t.dim)
          .child(codeLine(l.spans, t, t.dim)));
        continue;
      }
      const add = l.kind === "add", del = l.kind === "del";
      const tint = add ? addBg : del ? delBg : null;
      let row = h_flex().flex_none().min_w(m.rowW).h(LINE_H)
        .child(div().flex_none().w(m.nw).pr(6).flex().justify_end().text_color(t.dim).opacity(0.75).child(l.old != null && !add ? String(l.old) : ""))
        .child(div().flex_none().w(m.nw).pr(6).flex().justify_end().text_color(t.dim).opacity(0.75).child(l.new != null && !del ? String(l.new) : ""))
        .child(div().flex_none().w(16).text_color(add ? t.ansi2 : del ? t.ansi1 : t.dim).child(add ? "+" : del ? "−" : " "))
        .child(codeLine(l.spans, t, t.foreground));
      if (tint) row = row.bg(tint);
      rows.push(row);
    }
    const overY = m.maxTop > 1;
    const thumbH = overY ? Math.max(24, (m.textH * m.textH) / m.totalH) : 0;
    const thumbTop = overY ? ((m.textH - thumbH) * this.outTop) / m.maxTop : 0;
    const overX = m.maxLeft > 1 && this.outViewW > 0;
    const thumbW = overX ? Math.max(24, (m.viewW * m.viewW) / m.contentW) : 0;
    const thumbLeft = overX ? ((m.viewW - thumbW) * this.outLeft) / m.maxLeft : 0;
    const id = `diff-${this.p.itemId ?? this.p.key}`;
    return div().id(id).relative().w_full().h(m.viewH).rounded(6).overflow_hidden().bg(t.background)
      .font_family(monoFont()).text_size(12).line_height(`${LINE_H}px`)
      .on_size_change((sz, cx) => {
        const w = sz.width / appZoom();
        if (w > 0 && Math.abs(w - this.outViewW) > 0.5) {
          this.outViewW = w;
          const ml = Math.max(0, m.contentW - w);
          if (this.outLeft > ml) this.outLeft = ml;
          cx.notify();
        }
      })
      .on_scroll_wheel((e, cx) => {
        const z = appZoom();
        const dx = (e.delta.x ?? 0) / z;
        const dy = (e.delta.y ?? 0) / z;
        const sideways = (e.modifiers?.shift && dx === 0) || Math.abs(dx) > Math.abs(dy);
        if (sideways) {
          const delta = e.modifiers?.shift && dx === 0 ? dy : dx;
          const next = clamp(this.outLeft - delta, 0, m.maxLeft);
          if (next !== this.outLeft) {
            this.outLeft = next;
            cx.stop_propagation();
            cx.notify();
          }
          return;
        }
        if (m.maxTop <= 0) return;
        const next = clamp(this.outTop - dy, 0, m.maxTop);
        if (next !== this.outTop) {
          this.outTop = next;
          cx.stop_propagation();
          cx.notify();
        }
      })
      .when(Boolean(this.outDrag), (el) => el.on_window_mouse_move((e, cx) => {
        const d = this.outDrag;
        if (!d) return;
        const z = appZoom();
        if (d.axis === "x") {
          const next = clamp(d.left + (((e.position.x - d.x) / z) * m.maxLeft) / Math.max(1, m.viewW - thumbW), 0, m.maxLeft);
          if (next !== this.outLeft) { this.outLeft = next; cx.notify(); }
        } else {
          const next = clamp(d.top + (((e.position.y - d.y) / z) * m.maxTop) / Math.max(1, m.textH - thumbH), 0, m.maxTop);
          if (next !== this.outTop) { this.outTop = next; cx.notify(); }
        }
      }))
      .on_window_mouse_up("left", (_e, cx) => { if (this.outDrag) { this.outDrag = null; cx.notify(); } })
      .child(div().relative().w_full().h(m.textH).overflow_hidden()
        .child(v_flex().absolute().top(OUT_PAD_TOP + start * LINE_H - this.outTop).left(-this.outLeft).items_start().children(rows)))
      .when(overY, (e) => e.child(div().id(`${id}-sy`).absolute().right(1).top(thumbTop).w(OUT_BAR).h(thumbH).rounded(3)
        .bg(alpha(t.muted, 0.35)).hover((s) => s.bg(alpha(t.muted, 0.6)))
        .on_mouse_down("left", (ev, cx) => { this.outDrag = { axis: "y", y: ev.position.y, top: this.outTop }; cx.stop_propagation(); cx.notify(); })))
      .when(overX, (e) => e.child(div().id(`${id}-sx`).absolute().bottom(1).left(thumbLeft).h(OUT_BAR).w(thumbW).rounded(3)
        .bg(alpha(t.muted, 0.35)).hover((s) => s.bg(alpha(t.muted, 0.6)))
        .on_mouse_down("left", (ev, cx) => { this.outDrag = { axis: "x", x: ev.position.x, left: this.outLeft }; cx.stop_propagation(); cx.notify(); })));
  }

  // The selection as text (null when empty).
  selected(texts) {
    if (!this.sel) return null;
    const [s, e] = before(this.sel.a, this.sel.b) ? [this.sel.a, this.sel.b] : [this.sel.b, this.sel.a];
    if (s.r === e.r && s.c === e.c) return null;
    const out = [];
    for (let r = s.r; r <= e.r; r++) out.push((texts[r] ?? "").slice(r === s.r ? s.c : 0, r === e.r ? e.c : undefined));
    return out.join("\n");
  }

  /** Active code selection as text (for right-click Copy), or null when nothing is selected. */
  selectedText() {
    if (!this.sel || this.p.markdown != null || this.p.output || this.p.diff) return null;
    return this.selected(String(this.p.code ?? "").replace(/\n$/, "").split("\n"));
  }

  // A redraw, and the chat's debug dump (main.js) rewritten with it.
  changed(cx) {
    cx.notify();
    owners.get(this.p.owner)?.debug?.mark();
  }

  /** Reports this code block's settled or cleared selection to the owning chat view. */
  reportSelection(position, cx) {
    if (this.p.markdown != null || this.p.output || this.p.diff) return;
    const owner = owners.get(this.p.owner);
    if (!owner?.onCodeSelection) return;
    const text = this.selectedText();
    const itemId = this.p.itemId ?? String(this.p.key ?? "").split(":")[0] ?? null;
    owner.onCodeSelection(
      this.p.key,
      text && text.trim()
        ? { text, itemId, lang: this.p.lang ?? null, position: position ? { x: position.x, y: position.y } : null }
        : null,
      cx,
    );
  }

  clear(cx) {
    if (!this.sel) return;
    this.sel = null;
    this.dragging = false;
    this.changed(cx);
    this.reportSelection(null, cx);
  }

  body(rendered, texts, t) {
    const id = `code-${this.p.owner}-${this.p.key}`;
    const longest = Math.max(1, ...texts.map((s) => s.length));
    const colW = this.linesW > 0 ? this.linesW / longest : 7.5;
    const at = (e) => {
      const p = e.local_position;
      if (!p) return null;
      const r = clamp(Math.floor((p.y - PAD_Y) / LINE_H), 0, texts.length - 1);
      return { r, c: clamp(Math.round((p.x - PAD_X) / colW), 0, (texts[r] ?? "").length) };
    };
    const word = (p) => {
      const s = texts[p.r] ?? "";
      let a = p.c, b = p.c;
      while (a > 0 && WORD.test(s[a - 1])) a--;
      while (b < s.length && WORD.test(s[b])) b++;
      return [{ r: p.r, c: a }, { r: p.r, c: b }];
    };
    // The selection, drawn behind the text: one band per line it covers.
    const marks = [];
    if (this.sel) {
      const [s, e] = before(this.sel.a, this.sel.b) ? [this.sel.a, this.sel.b] : [this.sel.b, this.sel.a];
      for (let r = s.r; r <= e.r; r++) {
        const c0 = r === s.r ? s.c : 0;
        const c1 = r === e.r ? e.c : (texts[r] ?? "").length + 1; // a line's end: its newline, one column
        if (c1 > c0) marks.push(div().absolute().top(PAD_Y + r * LINE_H).left(PAD_X + c0 * colW).w((c1 - c0) * colW).h(LINE_H).bg(t.selection ?? alpha(t.accent, 0.35)));
      }
    }
    // The lines' content, at least as wide as the card: a press anywhere on it selects.
    const content = v_flex().relative().flex_none().items_start().min_w("100%").px(PAD_X).py(PAD_Y).cursor_text()
      .on_mouse_down("left", (e, cx) => {
        const p = at(e);
        if (!p) return;
        this.focus?.focus();
        if (e.click_count >= 3) this.sel = { a: { r: p.r, c: 0 }, b: { r: p.r, c: (texts[p.r] ?? "").length } };
        else if (e.click_count === 2) { const [a, b] = word(p); this.sel = { a, b }; }
        else if (e.modifiers?.shift && this.sel) this.sel = { a: this.sel.a, b: p };
        else this.sel = { a: p, b: p };
        this.dragging = e.click_count < 2;
        this.changed(cx);
        if (e.click_count >= 2) this.reportSelection(e.position ?? null, cx);
        else owners.get(this.p.owner)?.onCodeSelection?.(this.p.key, null, cx);
      })
      .when(Boolean(this.dragging && this.sel), (el) => el.on_window_mouse_move((e, cx) => {
        if (!this.dragging || !this.sel) return;
        const p = at(e);
        if (!p || (p.r === this.sel.b.r && p.c === this.sel.b.c)) return;
        this.sel = { a: this.sel.a, b: p };
        this.changed(cx);
      }))
      .on_window_mouse_up("left", (e, cx) => {
        if (!this.dragging) return;
        this.dragging = false;
        this.changed(cx);
        this.reportSelection(e?.position ?? null, cx);
      })
      // The wheel never moves the lines (up/down scrolls the chat: overflow_scroll on both axes
      // keeps GPUI from turning it sideways); a sideways swipe goes nowhere.
      .on_scroll_wheel((e, cx) => { if (Math.abs(e.delta.x) > Math.abs(e.delta.y)) cx.stop_propagation(); })
      .children(marks)
      .child(v_flex().flex_none().items_start().children(rendered)
        .on_size_change((sz, cx) => { if (Math.abs(sz.width - this.linesW) > 0.5) { this.linesW = sz.width; this.changed(cx); } }));
    const wide = this.linesW + 2 * PAD_X > this.viewW + 0.5 && this.viewW > 0;
    return div().relative().w_full().key_context("HerdrChatCode").track_focus(this.focus)
      .on_action(COPY, (_e, cx) => {
        const text = this.selected(texts);
        if (text != null) owners.get(this.p.owner)?.copySelection(text, cx);
      })
      .on_action(CLEAR, (_e, cx) => { this.clear(cx); owners.get(this.p.owner)?.focusInput(); })
      .on_mouse_down_out((_e, cx) => this.clear(cx))
      .child(v_flex().id(id).w_full().items_start().overflow_scroll()
        .on_size_change((sz, cx) => { if (Math.abs(sz.width - this.viewW) > 0.5) { this.viewW = sz.width; this.changed(cx); } })
        .child(content))
      // The sideways bar shows while the pointer is over the card, else only while it moves (a drag
      // that leaves the card keeps it); its room is kept, so nothing moves when it shows.
      .when(wide, (el) => el.pb(10).child(div().absolute().left(0).right(0).bottom(0).h(10)
        .child(Scrollbar.horizontal(id).mode(this.hover ? "always" : "scrolling"))));
  }

  render() {
    const p = this.p;
    const t = theme();
    if (p.output) return this.renderOutput(t);
    if (p.diff) return this.renderDiff(t);
    if (p.markdown != null) {
      const owner = owners.get(p.owner);
      const itemId = p.itemId ?? String(p.key ?? "").split(":")[0] ?? null;
      const blk = owner?.code?.block(p.key);
      return markdown(
        p.id,
        p.markdown,
        (/** @type {string} */ url, /** @type {import("gpui-kit").Context} */ cx) => (owner ? owner.onLink(url, cx, { nested: true }) : cx.open_url(url)),
        t,
        {
          onSelect: owner ? (vid, sel, src, cx) => owner.onTextSelection(vid, sel, { itemId, source: src, nested: true }, cx) : null,
          findQuery: p.findQuery || null,
          findColor: p.findQuery ? alpha(t.ansi3 ?? t.accent, 0.35) : null,
          linkSession: owner ? (s) => owner.linkSessionText(s) : null,
          petBox: owner?.petBoxes?.on ? (el, id, label) => owner.petBoxes.box(el, id, label) : null,
          codeLines: blk?.codeLines ?? null,
          codeBg: t.background,
          line: alpha(t.border, 0.7),
          copy: (id, text, cx) => {
            owner?.copy(id, text, cx);
            (this.copiedIds ??= new Set()).add(id);
            this.changed(cx);
            cx?.timer?.after?.(1600, (cx) => { this.copiedIds?.delete(id); this.changed(cx); });
          },
          copied: (id) => Boolean(this.copiedIds?.has(id) || owner?.copied?.(id)),
          isOpen: (k) => Boolean(this.foldState?.has(k)),
          toggleOpen: (k, cx) => {
            const s = (this.foldState ??= new Set());
            if (s.has(k)) s.delete(k);
            else s.add(k);
            this.changed(cx);
          },
          activeTab: (k, n) => {
            const v = this.tabChoice?.get(k) ?? 0;
            return v >= 0 && v < n ? v : 0;
          },
          setTab: (k, idx, cx) => {
            (this.tabChoice ??= new Map()).set(k, idx);
            this.changed(cx);
          },
        },
      );
    }
    const key = p.key;
    const owner = () => owners.get(p.owner);
    const c = {
      t, mono: monoFont(), line: alpha(t.border, 0.7), codeBg: t.background,
      expanded: new Set(p.full ? [`code:${key}`] : []),
      copied: () => Boolean(p.copied),
      copy: (id, text, cx) => owner()?.copy(id, text, cx),
      toggle: (id, cx) => owner()?.toggle(id, cx),
      codeBody: (rendered, texts) => this.body(rendered, texts, t),
      codeHover: this.hover,
    };
    const lines = p.lines ?? owners.get(p.owner)?.code?.block(key)?.lines ?? null;
    return codeCard(key, p.lang, p.code ?? "", lines, false, c).id(`codecard-${p.owner}-${key}`)
      .on_hover((on, cx) => { if (on !== this.hover) { this.hover = on; this.changed(cx); } });
  }
}
