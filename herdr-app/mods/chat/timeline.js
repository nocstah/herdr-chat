// The timeline's own scroller. Only the rows on screen (plus some margin)
// are built, as ordinary elements, so cards can have their own click and
// hover handlers (rows of the app's virtual lists can't). Each row's height
// is measured with on_size_change once drawn; unmeasured rows use an
// estimate. While sticky, the last row's bottom is pinned to the viewport's
// bottom (absolute bottom 0), so a growing streamed answer needs no second
// layout pass. Scrolling up unsticks; reaching the bottom sticks again.
// A new row is drawn in the frame that makes room for it, with no fade: the
// rows above move at once, so a fade would show a blank hole first (#16).
//
// Every height here is in layout px, the unit top() and bottom() take. With
// the app's UI zoom other than 1, on_size_change and wheel events report
// zoomed px instead, so measurements are divided by settings().zoom (#28).

import { div } from "gpui-kit";
import { v_flex } from "gpui-base";
import { frameSettings } from "./util.js";

export const OVERSCAN = 400;
const EST = { user: 80, assistant: 120, thinking: 34, tool: 44, notice: 32, custom: 56, group: 40, footer: 32, activity: 38, recap: 48 };
const OSC_WINDOW_MS = 1500;

/** Map whose `ver` increments on mutating `set`/`delete`/`clear` so prefix-sum offsets cache stays exact even when callers mutate `heights` directly. */
class TrackedMap extends Map {
  constructor() {
    super();
    this.ver = 0;
  }
  set(k, v) {
    if (super.get(k) !== v || !super.has(k)) this.ver++;
    return super.set(k, v);
  }
  delete(k) {
    const r = super.delete(k);
    if (r) this.ver++;
    return r;
  }
  clear() {
    if (this.size) this.ver++;
    super.clear();
  }
}

/** Current UI zoom factor from Herdr settings (zoomed px per layout px). */
export function appZoom() {
  const z = Number(frameSettings()?.zoom);
  return Number.isFinite(z) && z > 0 ? z : 1;
}

export class Timeline {
  constructor(id) {
    this.id = id;
    this.heights = new TrackedMap();
    this._offsCache = null;
    this.offsets = new Map();
    this.sticky = true;
    this.top = 0;
    this.laidOutTop = 0; // `this.top` at the time `this.offsets` were computed in view()
    this.viewH = 0;
    this.viewW = 0;
    this.total = 0;
    this.pinnedTop = false; // a short conversation, laid out from the top
    this.shown = [];
    this.scale = appZoom(); // px on_size_change reports per layout px: settings().zoom
    this.viewRaw = 0; // the viewport's height as reported (zoomed)
    this.anchor = null; // history went in front: the rows on screen, to keep where they were [{id, dy}]
    this.heightsSeen = null; // debug only (trace()): row id → [[ms, height]…], the heights it was measured at
    /** @type {Map<string, {prev: number, last: number, flips: number, at: number, locked: {a: number, b: number} | null}>} */
    this.osc = new Map();
    /** @type {{id: string, passes: number, keep: boolean | null} | null} a row to bring into view (reveal) */
    this.want = null;
  }

  h(r) {
    return this.heights.get(r.id) ?? r.estH ?? EST[r.kind === "item" ? r.item.kind : r.kind] ?? 60;
  }

  scrollBy(dy) {
    if (this.sticky && dy > 0) {
      this.sticky = false;
      this.top = Math.max(0, this.total - this.viewH);
    }
    if (this.sticky) return;
    this.top -= dy;
    if (this.top < 0) this.top = 0;
    if (this.top >= this.total - this.viewH - 2) this.sticky = true;
  }

  /** Where a row's top is in the viewport, as the last view() laid it out (layout px); null when it isn't drawn. */
  rowY(id) {
    const at = this.offsets.get(id);
    if (at === undefined) return null;
    return this.pinnedTop ? at : at - (this.total > this.viewH ? this.top : this.total - this.viewH);
  }

  trace(debug) {
    this.heightsSeen = debug.trace();
  }

  toBottom() {
    this.sticky = true;
  }

  // Page Up (dir 1) and Page Down (-1): most of a screen, keeping a few lines
  // of the last one in view, as a wheel would scroll it.
  /** @param {1 | -1} dir */
  page(dir) {
    this.scrollBy(dir * Math.max(40, Math.round(this.viewH * 0.85)));
  }

  // The first loaded row at the top. Near the top, older history loads in front
  // (onNearTop) and the rows on screen stay put, so pressing it again goes further back.
  toTop() {
    if (this.total <= this.viewH) return;
    this.sticky = false;
    this.top = 0;
  }

  // Find's match: its row a quarter down the view, unless it's already in view.
  // The rows above it may still be estimates: the next few views aim again as
  // they're measured.
  /** @param {string} id */
  reveal(id) {
    this.want = { id, passes: 0, keep: null };
  }

  // Items were put in front (history): keep what's on screen where it is. The
  // next view() finds one of the rows shown now and puts it back at the same
  // y. (The items themselves don't say how much room they take: tools and
  // thinking fold into groups, and some items draw nothing.)
  prepended() {
    if (this.sticky) return;
    this.anchor = this.shown.map((id) => ({ id, dy: (this.offsets.get(id) ?? 0) - this.top }));
  }

  // Keeps `scale` and `viewH` aligned with settings().zoom without disturbing
  // cached layout-px row heights or scroll offset.
  syncZoom() {
    const z = appZoom();
    if (Math.abs(z - this.scale) < 0.001) return false;
    this.scale = z;
    if (this.viewRaw > 0) this.viewH = this.viewRaw / z;
    this.osc.clear();
    return true;
  }

  // Compatibility entry point: updates zoom without corrupting layout-px heights.
  rescale(k) {
    if (!(k > 0) || Math.abs(k - this.scale) < 0.001) return false;
    this.scale = k;
    if (this.viewRaw > 0) this.viewH = this.viewRaw / k;
    this.osc.clear();
    return true;
  }

  // Clears oscillation dampeners after an intentional user toggle/expand.
  clearOsc(id = null) {
    if (id == null) this.osc.clear();
    else this.osc.delete(id);
  }

  // Rows currently locked by the oscillation guard (for debug dumps).
  oscLocked() {
    const out = [];
    for (const [id, r] of this.osc) if (r.locked) out.push({ id, a: Math.round(r.locked.a), b: Math.round(r.locked.b) });
    return out;
  }

  // Earliest index in the store that must remain loaded so the newest rows still
  // fill `viewH + margin`. Prevents `Store.trim()` from dropping visible rows off
  // the top of a sticky viewport and triggering a trim <-> history ping-pong loop.
  // Returns `Infinity` before the viewport is measured (`viewH <= 0`), or `0` when
  // every loaded row is still needed.
  /** @param {any[]} rows @param {Map<string, number>} itemIndex @param {number} [margin] */
  trimFloor(rows, itemIndex, margin = OVERSCAN) {
    if (!(this.viewH > 0) || !rows.length) return Infinity;
    const need = this.viewH + margin;
    let used = 0;
    let floorRow = -1;
    for (let i = rows.length - 1; i >= 0; i--) {
      used += this.h(rows[i]);
      if (used >= need) {
        floorRow = i;
        break;
      }
    }
    if (floorRow < 0) return 0;
    for (let i = floorRow; i >= 0; i--) {
      const r = rows[i];
      const firstId = r.kind === "group" ? r.items?.[0]?.id : r.kind === "item" ? r.item?.id : null;
      if (firstId != null) {
        const idx = itemIndex.get(firstId);
        if (idx !== undefined) return idx;
      }
    }
    return 0;
  }

  // items: the rows (rows.js); row(r): its element; onNearTop(): page older
  // items; hasOlder: older history exists above items[0]; autoOlder: whether a
  // sticky viewport shorter than viewH should auto-page older items; thumb: the
  // scrollbar's color (drawn at the pane's edge while scrolled up).
  view(items, row, { onNearTop, hasOlder = false, autoOlder = true, thumb, notifyOnStickyResize = false } = {}) {
    this.syncZoom();
    let total, offs, hs;
    const hit = this._offsCache;
    if (hit && hit.items === items && hit.len === items.length && hit.ver === this.heights.ver) {
      total = hit.total;
      offs = hit.offs;
      hs = hit.hs;
    } else {
      total = 0;
      offs = new Array(items.length);
      hs = new Array(items.length);
      for (let i = 0; i < items.length; i++) {
        offs[i] = total;
        const hi = this.h(items[i]);
        hs[i] = hi;
        total += hi;
      }
      this._offsCache = { items, len: items.length, ver: this.heights.ver, total, offs, hs };
    }
    this.total = total;
    if (this.anchor) {
      const at = new Map(items.map((it, i) => [it.id, i]));
      const a = this.anchor.find((x) => at.has(x.id));
      if (a && !this.sticky) this.top = offs[at.get(a.id)] - a.dy;
      this.anchor = null;
    }
    if (this.want) {
      const i = items.findIndex((/** @type {any} */ x) => x.id === this.want?.id);
      if (i < 0 || total <= this.viewH) this.want = null;
      else {
        const w = this.want;
        const top = this.sticky ? Math.max(0, total - this.viewH) : this.top;
        w.keep ??= offs[i] >= top + 24 && offs[i] + Math.min(hs[i], this.viewH / 2) <= top + this.viewH - 24;
        if (!w.keep) { this.sticky = false; this.top = offs[i] - Math.round(this.viewH / 4); }
        if (++w.passes >= 4) this.want = null;
      }
    }
    const rows = [];
    let place;
    if (this.sticky || total <= this.viewH) {
      let used = 0;
      let i = items.length - 1;
      while (i >= 0 && used < this.viewH + OVERSCAN) used += hs[i--];
      for (let k = i + 1; k < items.length; k++) rows.push(k);
      this.top = Math.max(0, total - this.viewH);
      // Pin to the top only for a genuinely short conversation (no older history above).
      // While older history exists above items[0], keep the newest rows anchored to the
      // bottom so paging older items fills the space above without jumping visible text.
      const short = total <= this.viewH && !hasOlder;
      this.pinnedTop = short;
      place = (e) => (short ? e.top(0) : e.bottom(0));
    } else {
      this.top = Math.max(0, Math.min(this.top, total - this.viewH));
      const target = this.top - OVERSCAN;
      let lo = 0, hi = items.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (offs[mid] + hs[mid] < target) lo = mid + 1;
        else hi = mid;
      }
      let i = lo;
      const first = i < items.length ? offs[i] : 0;
      const bottomEdge = this.top + this.viewH + OVERSCAN;
      while (i < items.length && offs[i] < bottomEdge) rows.push(i++);
      this.pinnedTop = false;
      place = (e) => e.top(first - this.top);
    }
    this.offsets = new Map(rows.map((i) => [items[i].id, offs[i]]));
    this.laidOutTop = this.top;
    this.shown = rows.map((i) => items[i].id);
    if (this.top < 300 && onNearTop && !this.sticky) onNearTop();
    else if (this.sticky && autoOlder && total < this.viewH && onNearTop) onNearTop();
    const measured = (it) => div().id(`row-${it.id}`).w_full()
      .child(row(it)).on_size_change((s, cx) => {
      this.syncZoom();
      const h = s.height / this.scale;
      if (!(h >= 0) || !Number.isFinite(h)) return;
      const old = this.heights.get(it.id);
      if (old !== undefined && Math.abs(old - h) < 0.01) return;
      const now = Date.now();
      let rec = this.osc.get(it.id);
      if (rec?.locked) {
        if (Math.abs(h - rec.locked.a) < 1 || Math.abs(h - rec.locked.b) < 1) return;
        rec = undefined;
        this.osc.delete(it.id);
      }
      if (old !== undefined) {
        if (rec && Math.abs(h - rec.prev) < 1 && now - rec.at < OSC_WINDOW_MS) {
          rec.flips++;
          rec.prev = old;
          rec.last = h;
          rec.at = now;
          if (rec.flips >= 2) {
            const a = Math.min(old, h), b = Math.max(old, h);
            rec.locked = { a, b };
            if (Math.abs(old - b) >= 0.01) {
              const was = this.h(it);
              this.heights.set(it.id, b);
              const off = this.offsets.get(it.id);
              if (!this.sticky && off !== undefined && off + was <= this.laidOutTop + 1) {
                this.top = Math.max(0, this.top + (b - was));
              }
            }
            return;
          }
        } else {
          this.osc.set(it.id, { prev: old, last: h, flips: 0, at: now, locked: null });
        }
      }
      const was = this.h(it); // the height it was laid out with: its last measure, else the estimate
      this.heights.set(it.id, h);
      this.heightsSeen?.add(it.id, Math.round(h));
      // Only a row strictly above the viewport shifts `top` to hold the screen still.
      // A row straddling `top` (such as an open work group holding the card the user
      // just expanded) stays anchored at its top instead of jumping away.
      const off = this.offsets.get(it.id);
      if (!this.sticky && off !== undefined && off + was <= this.laidOutTop + 1) {
        this.top = Math.max(0, this.top + (h - was));
      }
      // Sticky, a known row growing needs no redraw while streaming: it's pinned to the bottom.
      // When settled with a timeline-anchored overlay (e.g. Jarvis perched on a user bubble),
      // notify once on meaningful height changes so the perch tracks footer/recap resizes cleanly.
      if (!this.sticky || old === undefined || (notifyOnStickyResize && Math.abs(h - old) >= 1)) cx.notify();
    });
    return div().id(this.id).relative().flex_1().min_h(0).w_full().overflow_hidden()
      .on_size_change((s, cx) => {
        const z = appZoom();
        const nextH = s.height / z;
        const nextW = (s.width ?? 0) / z;
        if (nextW > 0 && Math.abs(nextW - this.viewW) >= 0.5) {
          this.viewW = nextW;
          this.osc.clear();
        }
        if (s.height === this.viewRaw && Math.abs(z - this.scale) < 0.001 && Math.abs(nextH - this.viewH) < 0.01) return;
        this.scale = z;
        this.viewRaw = s.height;
        this.viewH = nextH;
        cx.notify();
      })
      .on_scroll_wheel((e, cx) => {
        const z = appZoom();
        const dy = e.delta.y / z;
        const before = [this.top, this.sticky];
        this.scrollBy(dy);
        if (dy > 0 && hasOlder && onNearTop && this.top < 300) onNearTop({ manual: true });
        if (before[0] !== this.top || before[1] !== this.sticky) cx.notify();
      })
      .child(place(v_flex().absolute().left(0).right(0)).children(rows.map((i) => measured(items[i]))))
      .when(!this.sticky && total > this.viewH && Boolean(thumb), (e) => {
        const h = Math.max(28, (this.viewH * this.viewH) / total);
        const y = ((this.viewH - h) * this.top) / Math.max(1, total - this.viewH);
        return e.child(div().absolute().right(3).top(y).w(5).h(h).rounded(3).bg(thumb));
      });
  }
}
