// The boxes of a chat its pet can be dropped on (herdr-app/mods/chat/pet-boxes.js), and the pet that lives on one
// (pet.js): measured with a drag's mouse events, let go there, kept over a restart, handed to the floating layer.
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const modDir = resolve(here, "../../herdr-app/mods/chat");
const tmp = mkdtempSync(join(tmpdir(), "herdr-chat-pet-boxes-"));
let app: any, boxes: any, pet: any, Timeline: any;
const realNow = Date.now;
let clock = 1_800_000_000_000;

before(async () => {
  writeFileSync(join(tmp, "mock.mjs"), `
    export const store = new Map();
    const makeEl = (kind) => (...made) => {
      const calls = [["made", ...made]];
      const el = new Proxy({ kind, calls }, {
        get: (target, key) => key in target ? target[key]
          : key === "then" ? undefined
          : key === "when" ? (cond, fn) => (cond ? fn(el) : el)
          : (...args) => { calls.push([String(key), ...args]); return el; },
      });
      return el;
    };
    export const div = makeEl("div"), image = makeEl("image"), svg = makeEl("svg"), h_flex = makeEl("h_flex"), v_flex = makeEl("v_flex");
    export const Popup = { new: (id, at) => makeEl("Popup")().id(id).child(at) };
    export const shared = (k) => store.get(k);
    export const setShared = (k, v) => { store.set(k, v); return null; };
    export const focused = () => ({ pane: "p1" });
    export const layout = () => null;
    export const settings = () => ({ zoom: 1 });
    export const checking = () => false;
    export const window = () => ({ visible: true });
    export const theme = () => ({ popover: "#182425", surface: "#192526", border: "#344443", hover: "#2a3d3b", foreground: "#ffffff", muted: "#aaaaaa" });
    export const run = () => null;
    export const exec = async () => ({ code: 1, stdout: "", stderr: "" });
    export const toolVerb = (title) => ({ kind: "edit", rest: title });
  `);
  for (const name of ["pet.js", "pet-boxes.js"]) {
    writeFileSync(join(tmp, name.replace(".js", ".mjs")), readFileSync(join(modDir, name), "utf8")
      .replace(/from "(gpui-kit|gpui-base|herdr|\.\/flavor\.js)"/g, 'from "./mock.mjs"')
      .replaceAll('from "./pet-boxes.js"', 'from "./pet-boxes.mjs"').replace('import * as herdr from "./mock.mjs"', 'import * as herdr from "./mock.mjs"'));
  }
  app = await import(pathToFileURL(join(tmp, "mock.mjs")).href);
  boxes = await import(pathToFileURL(join(tmp, "pet-boxes.mjs")).href);
  pet = await import(pathToFileURL(join(tmp, "pet.mjs")).href);
});
after(() => { Date.now = realNow; rmSync(tmp, { recursive: true, force: true }); });
beforeEach(() => { clock += 1_000_000; Date.now = () => clock; app.store.clear(); });

const listener = (el: any) => el.calls.find((c: any) => c[0] === "on_window_mouse_move")?.[1];
const find = (node: any, id: string): any => {
  if (!node || typeof node !== "object" || !Array.isArray(node.calls)) return null;
  if (node.calls.some((c: any) => c[0] === "id" && c[1] === id)) return node;
  for (const [name, arg] of node.calls) {
    const kids = name === "child" || name === "content" ? [arg] : name === "children" && Array.isArray(arg) ? arg : [];
    for (const kid of kids) { const hit = find(kid, id); if (hit) return hit; }
  }
  return null;
};
const timers: { at: number; fn: any }[] = [];
const cx: any = { notify() {}, stop_propagation() {}, timer: { after: (ms: number, fn: any) => { timers.push({ at: clock + ms, fn }); } } };
const pass = (ms: number) => { clock += ms; for (const t of timers.splice(0)) if (t.at <= clock) t.fn(cx); else timers.push(t); };

/** One mouse event over the chat: the timeline, its rows and cards, and the column under it, each with its bounds. */
function measure(b: any, cards: [string, string, any][], { zoom = 1, perch = null as any } = {}) {
  const news = b.begin({ pane: "p1", zoom, pad: 24, on: true, perch });
  const z = (r: any) => ({ x: r.x * zoom, y: r.y * zoom, width: r.w * zoom, height: r.h * zoom });
  const fire = (el: any, r: any) => listener(el)?.({ bounds: z(r) }, cx);
  fire(b.frame(app.div(), "timeline"), { x: 300, y: 70, w: 1200, h: 500 });
  for (const [row, card, r] of cards) {
    fire(b.row(app.div(), row), { x: 500, y: r.y - 10, w: 800, h: r.h + 20 });
    fire(b.box(app.div(), card, `Card ${card}`), r);
  }
  fire(b.frame(app.div(), "bottom"), { x: 500, y: 570, w: 800, h: 100 });
  pass(20);
  return news;
}
const published = () => app.store.get(boxes.PET_BOXES_SHARED) ?? {};

test("a chat's boxes say where they are only while a pet is carried", () => {
  const b = new boxes.ChatBoxes({ petH: () => 60 });
  assert.equal(measure(b, [["m1", "c1", { x: 524, y: 200, w: 400, h: 80 }]]), false);
  assert.deepEqual(published(), {});
  assert.equal(listener(b.box(app.div(), "c1", "Card")), undefined);

  app.store.set(boxes.PET_WATCH_SHARED, { drag: 7, box: null });
  app.store.set(boxes.PET_BOXES_SHARED, { "other:box": { x: 1 }, "chat:p1|row:old": { x: 1 } });
  assert.equal(measure(b, [["m1", "c1", { x: 524, y: 200, w: 400, h: 80 }]], { zoom: 1.25 }), true);
  const now = published();
  assert.deepEqual(Object.keys(now).sort(), ["chat:p1|composer", "chat:p1|margin-left", "chat:p1|margin-right", "chat:p1|row:c1", "other:box"]);
  // layout px, the timeline as the part it may show in, and the chat's own pet size
  assert.deepEqual(now["chat:p1|row:c1"], { x: 524, y: 200, w: 400, h: 80, drag: 7, owner: "chat", pane: "p1", petH: 60, clipY: 70, clipH: 500, label: "Card c1" });
  assert.deepEqual([now["chat:p1|composer"].x, now["chat:p1|composer"].w], [524, 752]); // the column, without its padding
  assert.equal(now["chat:p1|margin-left"].edge, "floor");
  // the same places again are no news
  measure(b, [["m1", "c1", { x: 524, y: 200, w: 400, h: 80 }]], { zoom: 1.25 });
  assert.equal(published(), now);
});

test("let go on a card, the chat knows the row, the card's place in it, and where the feet are", () => {
  const b = new boxes.ChatBoxes({ petH: () => 60 });
  app.store.set(boxes.PET_WATCH_SHARED, { drag: 7, box: null });
  measure(b, [["m1", "c1", { x: 524, y: 200, w: 400, h: 80 }]]);
  app.store.set(boxes.PET_WATCH_SHARED, { drag: 0, box: null });
  app.store.set(boxes.PET_BOXES_SHARED, {}); // the layer cleans up as it lands
  app.store.set(boxes.PET_ARRIVAL_SHARED, { id: 7, pane: "p1", key: "chat:p1|row:c1", x: 700, at: clock });
  b.begin({ pane: "p1", pad: 24, on: true });
  assert.deepEqual(b.takeArrival(), { row: "m1", box: "c1", label: "Card c1", ix: 24, iy: 10, iw: 400, x: 176 });
  assert.equal(b.takeArrival(), null); // once
  app.store.set(boxes.PET_ARRIVAL_SHARED, { id: 8, pane: "p2", key: "chat:p2|row:c1", x: 700, at: clock });
  assert.equal(b.takeArrival(), null); // another chat's
  app.store.set(boxes.PET_ARRIVAL_SHARED, { id: 9, pane: "p1", key: "chat:p1|composer", x: 724, at: clock });
  assert.deepEqual(b.takeArrival(), { box: "composer", x: 224 });
  app.store.set(boxes.PET_ARRIVAL_SHARED, { id: 10, pane: "p1", key: "chat:p1|composer", x: 724, at: clock - 60_000 });
  assert.equal(b.takeArrival(), null); // from before this chat was opened
});

test("the one card it stands on keeps listening, and says when it moved in its row", () => {
  const moved: any[] = [];
  const b = new boxes.ChatBoxes({ petH: () => 60, onInset: (inset: any) => moved.push(inset) });
  const perch = { row: "m1", box: "c1" };
  assert.equal(measure(b, [["m1", "c1", { x: 524, y: 200, w: 400, h: 80 }], ["m2", "c2", { x: 524, y: 320, w: 400, h: 80 }]], { perch }), true);
  assert.deepEqual(moved, [{ ix: 24, iy: 10, iw: 400 }]);
  assert.equal(listener(b.box(app.div(), "c2", "Card")), undefined);
  assert.deepEqual(published(), {});
});

const fox = { id: "fox", label: "Fox", cacheBase: "data/inapse-spaces/pets/fox", cellW: 192, cellH: 208, ready: true };
const config = (over: any = {}) => app.store.set(pet.PET_SHARED, {
  enabled: true, chatView: "working", roam: true, bubbles: false, size: 120, speed: 1, transitions: true, floating: true, areas: true, home: null,
  avoidDuplicateInChat: true, active: fox, pets: { fox }, ...over,
});
const view = {
  working: false, hasDialog: false, hasRunAsk: false, providerId: "claude", provider: "Claude Code", chatKey: "chat-1",
  colW: 752, colOuterW: 800, paneW: 1400, paneH: 900, bottomH: 120, zoom: 1, paneId: "p1", cx, isClosed: () => false,
};
const CARD = { row: "m1", box: "c1", label: "Code", ix: 24, iy: 10, iw: 400, x: 176 };

test("a pet let go on a card stands in that card's row, walks along it, and is there again after a restart", () => {
  config();
  const p = new pet.ChatPet();
  assert.equal(p.render(view), null); // idle: tucked away
  p.land(CARD, "chat-1");
  const inRow = { ...view, perchRow: "m1", perchRoom: 200 };
  const r = p.render(inRow);
  assert.equal(r.box, "c1");
  assert.equal(p.perchRow, "m1");
  // the feet on the card's top edge (a little into it), the middle where it was let go: 24 + 176 in the row
  assert.equal(r.rowTop + r.height, CARD.iy + Math.max(2, Math.round(r.height * 0.055)));
  const middle = (d: any) => d.rowLeft + (d.width ?? Math.round((d.height * 192) / 208)) / 2;
  assert.ok(Math.abs(middle(r) - 200) <= 1.5, `middle at ${middle(r)}`);
  let walked = false;
  for (let i = 0; i < 1_200; i++) {
    clock += 95;
    const d = p.render(inRow);
    walked ||= Math.abs(middle(d) - 200) > 20;
    assert.ok(middle(d) >= CARD.ix - 2 && middle(d) <= CARD.ix + CARD.iw + 2, `off its card: ${middle(d)}`);
  }
  assert.ok(walked);
  // the pointer comes on it: it stands still to be picked up, and not for ever
  const step = () => { clock += 95; return p.render(inRow); };
  let d = step();
  for (let i = 0; i < 1_200 && !d.glide; i++) d = step();
  assert.ok(d.glide);
  d.el.calls.find((c: any) => c[0] === "on_hover")[1](true, cx);
  const still = step().rowLeft;
  for (let i = 0; i < 60; i++) assert.equal(step().rowLeft, still);
  let on = false;
  for (let i = 0; i < 1_200; i++) on ||= step().rowLeft !== still;
  assert.ok(on);
  const again = new pet.ChatPet();
  assert.equal(again.render(inRow).box, "c1");
  // a double click (or the menu's arrow) sends it back to the message box
  again.resetSpot("chat-1");
  assert.equal(again.perchRow, null);
  assert.equal(new pet.ChatPet().render(inRow), null);
});

test("its sub-agents' little pets stay on the card with it", () => {
  config({ swarmParty: true });
  const p = new pet.ChatPet();
  p.land({ ...CARD, x: 390 }, "chat-1"); // at the card's right end
  const swarm = { members: [{ name: "a", status: "working", activity: "tests" }, { name: "b", status: "working", activity: "lint" }] };
  const inRow = { ...view, perchRow: "m1", perchRoom: 200, swarm };
  for (let i = 0; i < 400; i++) {
    const d = p.render(inRow);
    assert.equal(d.partyCount, 2);
    const mini = Math.round((Math.max(32, Math.round(d.spriteHeight * 0.66)) * 192) / 208) + 4;
    assert.ok(d.rowLeft >= CARD.ix - d.width * 0.25, `left ${d.rowLeft}`);
    assert.ok(d.rowLeft + d.width + 2 * mini <= CARD.ix + CARD.iw + d.width * 0.25, `right ${d.rowLeft + d.width + 2 * mini}`);
    clock += 95;
  }
});

test("scrolled out of sight it waits by the message box, and goes back when its card shows again", () => {
  config();
  const p = new pet.ChatPet();
  p.land(CARD, "chat-1");
  p.render({ ...view, perchRow: "m1", perchRoom: 200 });
  assert.equal(p.trackPerch(-40, 500), 1_200); // the chat looks again then
  assert.equal(p.perchRow, "m1");
  clock += 1_300;
  assert.equal(p.trackPerch(-40, 500), null);
  assert.equal(p.perchRow, null);
  const waiting = p.render({ ...view, perchRow: null });
  assert.equal(waiting.rowTop, undefined);
  assert.equal(p.trackPerch(300, 500), null);
  assert.equal(p.perchRow, "m1");
  // the card moved in its row: news once
  assert.equal(p.perchMoved({ ix: 24, iy: 40, iw: 400 }), true);
  assert.equal(p.perchMoved({ ix: 24, iy: 40, iw: 400 }), false);
});

test("a margin and the message box are places too, and broken saved ones are left out", () => {
  config();
  for (const [box, x] of [["margin-left", 100], ["margin-right", 60], ["composer", 300]] as const) {
    const p = new pet.ChatPet();
    p.land({ box, x }, "chat-1");
    const r = p.render(view);
    assert.equal(r.box, box);
    assert.equal(p.perchRow, null);
    if (box === "margin-left") assert.ok(r.left < 0);
    if (box === "margin-right") assert.ok(r.left >= 800);
  }
  for (const on of [{ row: "m1", box: "c1" }, { row: "", box: "c1", iw: 400 }, "c1", { box: "elsewhere", x: 3 }]) {
    app.store.set(pet.PET_CHAT_SPOTS_SHARED, { "chat-1": { x: 0, y: 0, at: clock, on } });
    const p = new pet.ChatPet();
    p.render({ ...view, working: true });
    assert.equal(p.perch, null, JSON.stringify(on));
  }
});

/** Presses the pet and moves it: the press at its middle, then `dx`, `dy` further. */
function drag(p: any, opts: any, dx: number, dy: number) {
  const r = p.render(opts);
  const hit = r.el.calls.find((c: any) => c[0] === "on_mouse_down" && c[1] === "left")[2];
  hit({ position: { x: 700, y: 700 }, bounds: { x: 660, y: 660, width: 80, height: 80 } }, cx);
  const held = p.render(opts);
  listener(held.el)({ position: { x: 700 + dx, y: 700 + dy }, pressed_button: "left", modifiers: {} }, cx);
  return p.render(opts);
}

test("picked up, it's offered to the floating layer, and leaves the chat only once that has it", () => {
  config();
  const working = { ...view, working: true };
  const p = new pet.ChatPet();
  const held = drag(p, working, 30, -80);
  const offer = app.store.get(boxes.PET_HANDOFF_SHARED);
  assert.equal(offer.px, 730);
  assert.equal(offer.py, 620);
  assert.equal(offer.petId, "fox");
  assert.ok(offer.h > 0 && offer.fx >= 0 && offer.fx <= 1);
  assert.ok(held); // still here: nobody took it
  app.store.set(boxes.PET_WATCH_SHARED, { drag: offer.id, box: null });
  assert.equal(p.render(working), null);
  // it lands on a box outside the chat: no second one here, while that's its home
  app.store.set(boxes.PET_WATCH_SHARED, { drag: 0, box: "paddock:space:a" });
  config({ home: "herdr" });
  assert.equal(p.render(working), null);
  config({ home: "herdr", avoidDuplicateInChat: false });
  assert.ok(p.render(working));
  config();
  assert.ok(p.render(working));
});

test("with no layer to answer (a chat in a window of its own) it's dragged inside the chat, as before", () => {
  config();
  const working = { ...view, working: true };
  const p = new pet.ChatPet();
  drag(p, working, 30, -80);
  clock += 500;
  const r = p.render(working);
  assert.ok(r);
  assert.equal(r.parked, true);
  assert.equal(p.offer, null);
  // and with boxes off it's never offered
  app.store.clear();
  config({ areas: false });
  drag(new pet.ChatPet(), working, 30, -80);
  assert.equal(app.store.get(boxes.PET_HANDOFF_SHARED), undefined);
});

test("under the pointer the pet covers the text behind it, so dragging it selects none", () => {
  config();
  const working = { ...view, working: true };
  const p = new pet.ChatPet();
  const r = p.render(working);
  assert.equal(find(r.el, "chat-pet-cover"), null);
  r.el.calls.find((c: any) => c[0] === "on_hover")[1](true, cx);
  const cover = find(p.render(working).el, "chat-pet-cover-box");
  assert.ok(cover);
  assert.ok(cover.calls.some((c: any) => c[0] === "on_mouse_down" && c[1] === "left"));
  listener(cover)({ position: { x: 5, y: 5 }, bounds: { x: 100, y: 100, width: 60, height: 60 } }, cx);
  assert.equal(find(p.render(working).el, "chat-pet-cover"), null);
});

test("the chat redraws its pet's own view after a render, never from inside one", () => {
  const src = readFileSync(join(modDir, "main.js"), "utf8");
  // set_props throws during a render: the view was then dropped, and every frame of the pet drew the whole chat
  const calls = [...src.matchAll(/petView\.set_props\(/g)];
  assert.equal(calls.length, 1);
  const at = src.indexOf("  redrawPet(cx) {");
  assert.ok(at > 0 && calls[0]!.index! > at && calls[0]!.index! < at + 700);
  assert.match(src.slice(at, at + 700), /cx\.timer\.after\(0/);
});
