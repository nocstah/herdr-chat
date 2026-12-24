// The chat's boxes a desk pet can stand on: a message's bubble, a tool's card, a code block, a plan, the composer and
// the empty margins beside the column. The pet is carried by the Inapse Spaces mod's floating layer (its pet.js and
// pet-areas.js), which knows a box only by what's published in `herdr.pet.boxes`; let go on one of these, it's this
// chat's again (`herdr.pet.arrival`) and stands on that box, inside its row, so it scrolls along with it.
//
// It costs nothing at rest: the app tells no element where it is except with a mouse event, so the boxes only listen
// while a pet is being carried (`herdr.pet.watch`.drag), and the one box this chat's pet stands on while it does.
import * as herdr from "herdr";

/** `{ drag, box }`: a pet is being carried (`drag` = that drag's id, else 0), and the box one stands on. */
export const PET_WATCH_SHARED = "herdr.pet.watch";
/** Box key → `{ x, y, w, h, label, drag, owner, pane, … }`, in layout px of the window. */
export const PET_BOXES_SHARED = "herdr.pet.boxes";
/** Chat → floating layer: the pet was picked up here; the layer carries it from now on. */
export const PET_HANDOFF_SHARED = "herdr.pet.handoff";
/** Floating layer → chat: the pet was let go on one of this chat's boxes. */
export const PET_ARRIVAL_SHARED = "herdr.pet.arrival";

/** The boxes that aren't in a row of the timeline. */
export const COMPOSER_BOX = "composer";
export const LEFT_MARGIN_BOX = "margin-left";
export const RIGHT_MARGIN_BOX = "margin-right";

const FLUSH_MS = 12;
const ARRIVAL_FRESH_MS = 3_000;
const MAX_PER_PANE = 60;

const finite = (v) => typeof v === "number" && Number.isFinite(v);
const round = (v) => Math.round(v * 10) / 10;

function read(key) {
  try { return typeof herdr.shared === "function" ? herdr.shared(key) : null; }
  catch { return null; }
}

/** The drag going on in this window: its id, or 0. */
export function carriedPet() {
  return Number(read(PET_WATCH_SHARED)?.drag) || 0;
}

const isRect = (b) => Boolean(b) && finite(b.x) && finite(b.y) && finite(b.width) && finite(b.height);

/** What this chat has on screen, as the mouse events tell it, for one pane. */
export class ChatBoxes {
  /** `petH()`: how tall the chat draws its pet; `onInset(inset, cx)`: the box it stands on moved in its row. */
  constructor({ petH = () => 62, onInset = null } = {}) {
    this.petH = petH;
    this.onInset = onInset;
    this.pane = null;
    this.drag = 0;
    this.on = false;
    this.zoom = 1;
    this.pad = 0;
    this.perch = null; // { row, box } while the pet stands on a row's box
    this.frames = new Map(); // "timeline" | "bottom" → raw bounds
    this.rows = new Map(); // row id → raw bounds
    this.boxes = new Map(); // box id → { label, b, at }
    this.landings = new Map(); // key → what's behind it (kept after a drag, for the arrival)
    this.passAt = 0; // when the last mouse event was heard
    this.flushAt = 0;
    this.seenArrival = read(PET_ARRIVAL_SHARED)?.id ?? null;
  }

  /** Once per render of the chat, before its rows are built. `on`: this chat's boxes can be stood on at all; `pad`: the
   *  column's own padding, left and right. True when other boxes listen from now on. */
  begin({ pane, zoom = 1, pad = 0, on = true, perch = null }) {
    this.pane = pane ?? null;
    this.pad = Number(pad) || 0;
    this.zoom = Number(zoom) > 0 ? Number(zoom) : 1;
    this.on = Boolean(on && this.pane);
    const drag = this.on ? carriedPet() : 0;
    const news = drag !== this.drag || perch?.box !== this.perch?.box;
    if (drag && drag !== this.drag) {
      this.rows.clear();
      this.boxes.clear();
      this.frames.clear();
    }
    this.perch = perch;
    this.drag = drag;
    return news;
  }

  prefix() {
    return `chat:${this.pane}|`;
  }

  _heard(cx) {
    this.passAt = Date.now();
    if (this.flushAt && this.passAt - this.flushAt < 400) return;
    this.flushAt = this.passAt;
    const flush = (cx) => { this.flushAt = 0; this.flush(cx); };
    if (typeof cx?.timer?.after === "function") cx.timer.after(FLUSH_MS, flush);
    else flush(cx);
  }

  /** The timeline's viewport, and the column with all that's under it. */
  frame(el, name) {
    if (!this.on || !this.drag) return el;
    return el.on_window_mouse_move((e, cx) => {
      if (!isRect(e?.bounds)) return;
      this.frames.set(name, { ...rect(e.bounds), at: Date.now() });
      this._heard(cx);
    });
  }

  /** A row of the timeline: what a box's place is kept against, as it moves with every line above it. */
  row(el, id) {
    if (!this.on || (!this.drag && this.perch?.row !== id)) return el;
    return el.on_window_mouse_move((e, cx) => {
      if (!isRect(e?.bounds)) return;
      this.rows.set(id, { ...rect(e.bounds), at: Date.now() });
      this._heard(cx);
    });
  }

  /** A card in a row. `id`: the same on every render, one per box of the chat. */
  box(el, id, label) {
    if (!this.on || (!this.drag && this.perch?.box !== id)) return el;
    return el.on_window_mouse_move((e, cx) => {
      if (!isRect(e?.bounds)) return;
      this.boxes.set(id, { label, b: rect(e.bounds), at: Date.now() });
      this._heard(cx);
    });
  }

  /** The row a box is in: the one its middle is in. */
  _rowOf(b, since) {
    const mid = b.y + b.height / 2;
    for (const [id, r] of this.rows) {
      if (r.at >= since && mid >= r.y - 1 && mid <= r.y + r.height + 1) return { id, r };
    }
    return null;
  }

  _inset(b, r) {
    const z = this.zoom;
    return { ix: round((b.x - r.x) / z), iy: round((b.y - r.y) / z), iw: round(b.width / z) };
  }

  flush(cx) {
    const since = this.passAt - 40; // what the last mouse event reached: the rest is no longer drawn
    if (!this.drag) {
      const p = this.perch;
      const own = p && this.boxes.get(p.box);
      const row = p && this.rows.get(p.row);
      if (own && row && own.at >= since && row.at >= since) this.onInset?.(this._inset(own.b, row), cx);
      return;
    }
    const now = this.gather(since);
    this.landings = now;
    const prefix = this.prefix();
    const cur = read(PET_BOXES_SHARED);
    const all = cur && typeof cur === "object" && !Array.isArray(cur) ? cur : {};
    const next = {};
    let changed = false;
    for (const [key, v] of Object.entries(all)) {
      if (!key.startsWith(prefix)) next[key] = v;
      else if (!now.has(key)) changed = true;
    }
    for (const [key, { box }] of now) {
      next[key] = box;
      changed ||= !same(all[key], box);
    }
    if (!changed) return;
    try { herdr.setShared?.(PET_BOXES_SHARED, next); } catch {}
  }

  /** Every box heard since then: key → `{ box (as published), row, boxId, inset, label }`. */
  gather(since = 0) {
    const out = new Map();
    const z = this.zoom;
    const petH = this.petH();
    const tl = this.frames.get("timeline");
    const bottom = this.frames.get("bottom");
    const base = { drag: this.drag, owner: "chat", pane: this.pane, petH };
    const lay = (b) => ({ x: round(b.x / z), y: round(b.y / z), w: round(b.width / z), h: round(b.height / z) });
    const clip = tl ? { clipY: round(tl.y / z), clipH: round(tl.height / z) } : {};
    for (const [id, { label, b, at }] of this.boxes) {
      if (at < since || out.size >= MAX_PER_PANE) continue;
      const row = this._rowOf(b, since);
      if (!row) continue;
      out.set(`${this.prefix()}row:${id}`, { box: { ...lay(b), ...base, ...clip, label }, row: row.id, boxId: id, inset: this._inset(b, row.r), label });
    }
    if (!bottom) return out;
    const outer = lay(bottom);
    out.set(this.prefix() + COMPOSER_BOX, { box: { ...outer, x: outer.x + this.pad, w: Math.max(0, outer.w - 2 * this.pad), ...base, label: "Message box" }, row: null, boxId: COMPOSER_BOX, inset: null, label: "Message box" });
    if (!tl) return out;
    const petW = petH * 0.93;
    const top = tl.y / z;
    const floor = (bottom.y + bottom.height) / z - 4;
    const sides = [
      [LEFT_MARGIN_BOX, tl.x / z, bottom.x / z],
      [RIGHT_MARGIN_BOX, (bottom.x + bottom.width) / z, (tl.x + tl.width) / z],
    ];
    for (const [id, x0, x1] of sides) {
      if (x1 - x0 < petW + 16) continue;
      const box = { x: round(x0), y: round(top), w: round(x1 - x0), h: round(floor - top), ...base, label: "Beside the chat", edge: "floor" };
      out.set(this.prefix() + id, { box, row: null, boxId: id, inset: null, label: box.label });
    }
    return out;
  }

  /**
   * The pet let go on a box of this chat, once: `{ row, box, label, ix, iy, iw, x }` for a row's box, `{ box, x }` for
   * the composer or a margin. `x`: the middle of its feet, from the box's left edge (the column's for the composer).
   */
  takeArrival(now = Date.now()) {
    const a = read(PET_ARRIVAL_SHARED);
    if (!a?.id || a.id === this.seenArrival) return null;
    this.seenArrival = a.id;
    if (!this.on || a.pane !== this.pane || now - (Number(a.at) || 0) > ARRIVAL_FRESH_MS) return null;
    const at = this.landings.get(a.key);
    if (!at) return null;
    const x = round((Number(a.x) || 0) - at.box.x + (at.boxId === COMPOSER_BOX ? this.pad : 0));
    return at.row ? { row: at.row, box: at.boxId, label: at.label, ...at.inset, x } : { box: at.boxId, x };
  }
}

function rect(b) {
  return { x: b.x, y: b.y, width: b.width, height: b.height };
}

function same(a, b) {
  return Boolean(a) && ["x", "y", "w", "h", "clipY", "clipH"].every((k) => a[k] === b[k] || Math.abs(a[k] - b[k]) < 0.75)
    && ["drag", "petH", "label", "edge"].every((k) => a[k] === b[k]);
}

/**
 * Offers the pet to the floating layer, and returns the handoff's id (0: it couldn't). The layer answers by taking that
 * id as the drag it carries (`carriedPet()`); until it does, the pet is still this chat's. `id`: the same offer again,
 * with `up`: the button was let go before it was taken.
 */
export function offerPet({ id = 0, px, py, fx, fy, w, h, petId = null, up = false }) {
  const now = Date.now();
  const last = Math.max(Number(read(PET_HANDOFF_SHARED)?.id) || 0, carriedPet());
  const offer = id || Math.max(now, last + 1);
  if (typeof herdr.setShared !== "function") return 0;
  try { herdr.setShared(PET_HANDOFF_SHARED, { id: offer, at: now, px, py, fx, fy, w, h, petId, ...(up ? { up: true } : {}) }); }
  catch { return 0; }
  return offer;
}
