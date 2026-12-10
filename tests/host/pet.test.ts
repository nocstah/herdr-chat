// Chat view companion pet (herdr-app/mods/chat/pet.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const petSrcPath = resolve(here, "../../herdr-app/mods/chat/pet.js");
const iconsDir = resolve(here, "../../herdr-app/mods/chat/icons");

function findById(node: any, id: string): any {
  if (!node || typeof node !== "object" || !Array.isArray(node.calls)) return null;
  if (node.calls.some((c: any) => c[0] === "id" && c[1] === id)) return node;
  for (const call of node.calls) {
    if (call[0] === "child" || call[0] === "content") {
      const hit = findById(call[1], id);
      if (hit) return hit;
    } else if (call[0] === "children" && Array.isArray(call[1])) {
      for (const ch of call[1]) {
        const hit = findById(ch, id);
        if (hit) return hit;
      }
    }
  }
  return null;
}

test("herdr-chat pet.js defines ChatPet, 2D drag-and-park, edge-flip bubbles, crew resolution, roaming, and Swarm Party", () => {
  const src = readFileSync(petSrcPath, "utf8");
  assert.match(src, /export const PET_SHARED = "herdr\.pet"/);
  assert.match(src, /export const PET_CHAT_VISIBLE_SHARED = "herdr\.pet\.chatVisible"/);
  assert.match(src, /export const PET_CHAT_SPOTS_SHARED = "herdr\.pet\.chatSpots"/);
  assert.match(src, /export function resolveChatPetAsset/);
  assert.match(src, /export function deriveChatPetStatus/);
  assert.match(src, /export function deriveChatBubble/);
  assert.match(src, /export function collectPartyWorkers/);
  assert.match(src, /class ChatRoamer/);
  assert.match(src, /export class ChatPet/);
  assert.match(src, /cfg\.bubbleScale/);
  assert.match(src, /thinking…/);
  assert.match(src, /kind: "thought"/);
  assert.match(src, /kind: "speech"/);
  assert.match(src, /pet-tail-fill\.svg/);
  assert.match(src, /pet-tail-stroke\.svg/);
  assert.match(src, /pet-tail-left-fill\.svg/);
  assert.match(src, /pet-tail-right-fill\.svg/);
  assert.match(src, /pet-cloud-left-/);
  assert.match(src, /pet-cloud-mid-/);
  assert.match(src, /pet-cloud-right-/);
  assert.match(src, /hasGaze/);
  assert.match(src, /on_window_mouse_move/);
  assert.match(src, /on_window_mouse_up/);
  assert.match(src, /chat-pet-nudge/);
  assert.match(src, /chat-pet-reset/);
  assert.match(src, /chat-pet-hide/);
  assert.match(src, /inapse-spaces\.pet-settings/);

  for (const svgName of [
    "pet-tail-fill.svg",
    "pet-tail-stroke.svg",
    "pet-tail-left-fill.svg",
    "pet-tail-left-stroke.svg",
    "pet-tail-right-fill.svg",
    "pet-tail-right-stroke.svg",
  ]) {
    assert.equal(existsSync(resolve(iconsDir, svgName)), true, `missing ${svgName}`);
  }
});

test("herdr-chat main.js wires ChatPet with provider, pane bounds, swarm, activityLog, and draggable offset", () => {
  const mainSrc = readFileSync(resolve(here, "../../herdr-app/mods/chat/main.js"), "utf8");
  assert.match(mainSrc, /import \{ ChatPet \} from "\.\/pet\.js"/);
  assert.match(mainSrc, /this\.chatPet = new ChatPet\(\)/);
  assert.match(mainSrc, /providerId: this\.providerId\(\)/);
  assert.match(mainSrc, /paneW: petPaneW/);
  assert.match(mainSrc, /paneH: petPaneH/);
  assert.match(mainSrc, /swarm: s\.swarm/);
  assert.match(mainSrc, /const bottomWithPet = chatPet/);
});

test("ChatPet supports 2D drag-and-park, margin placement, top-edge bubble flip, hover nudge/reset/tuck, and spot memory", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "herdr-chat-pet-test-"));
  try {
    writeFileSync(join(tmp, "mock.mjs"), `
      export const store = new Map();
      export const ran = [];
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
      export const div = makeEl("div");
      export const image = makeEl("image");
      export const svg = makeEl("svg");
      export const h_flex = makeEl("h_flex");
      export const v_flex = makeEl("v_flex");
      export const shared = (k) => store.get(k);
      export const setShared = (k, v) => { store.set(k, v); return null; };
      export const focused = () => ({ pane: "p-chat" });
      export const settings = () => ({ zoom: 1 });
      export const checking = () => false;
      export const window = () => ({ visible: true });
      export const theme = () => ({ popover: "#182425", surface: "#192526", border: "#344443", hover: "#2a3d3b", foreground: "#ffffff", muted: "#aaaaaa" });
      export const run = (cmd) => { ran.push(cmd); return null; };
      export const toolVerb = (title) => ({ kind: "edit", rest: title });
    `);

    const rawSrc = readFileSync(petSrcPath, "utf8")
      .replace('from "gpui-kit"', 'from "./mock.mjs"')
      .replace('from "gpui-base"', 'from "./mock.mjs"')
      .replace('from "herdr"', 'from "./mock.mjs"')
      .replace('from "./flavor.js"', 'from "./mock.mjs"');
    const modPath = join(tmp, "pet.mjs");
    writeFileSync(modPath, rawSrc);

    const mockMod = await import(pathToFileURL(join(tmp, "mock.mjs")).href);
    const petMod = await import(pathToFileURL(modPath).href);

    const fox = { id: "fox", label: "Fox", cacheBase: "data/inapse-spaces/pets/fox", cellW: 192, cellH: 208, hasGaze: true, ready: true };
    mockMod.store.set(petMod.PET_SHARED, {
      enabled: true,
      chatView: "working",
      roam: true,
      bubbles: true,
      bubbleScale: 2.5,
      swarmParty: true,
      size: 120,
      speed: 1,
      transitions: true,
      active: fox,
      pets: { fox },
    });

    const cx = {
      notified: 0,
      notify() { this.notified += 1; },
      stop_propagation() {},
      timer: { after() {} },
    };

    const cp = new petMod.ChatPet();
    const baseOpts = {
      working: true,
      hasDialog: false,
      hasRunAsk: false,
      providerId: "antigravity",
      provider: "Antigravity",
      chatKey: "chat-1",
      colW: 752,
      colOuterW: 800,
      paneW: 1400, // 300px side margins on left and right
      paneH: 900,
      bottomH: 120,
      zoom: 1,
      paneId: "p-chat",
      cx,
      isClosed: () => false,
    };

    const r1 = cp.render(baseOpts);
    assert.ok(r1);
    assert.equal(r1.parked, false);
    assert.equal(r1.bubbleSide, "above");

    // Drag left into the wide left glass margin (-220px) and up near the top of the pane (-700px)
    const down = r1.el.calls.find((c: any) => c[0] === "on_mouse_down" && c[1] === "left")[2];
    const move = r1.el.calls.find((c: any) => c[0] === "on_window_mouse_move")[1];
    const up = r1.el.calls.find((c: any) => c[0] === "on_window_mouse_up" && c[1] === "left")[2];

    down({ position: { x: 700, y: 750 } }, cx);
    move({ position: { x: 80, y: 40 }, pressed_button: "left" }, cx);
    const rMid = cp.render(baseOpts);
    assert.equal(rMid.row, "running-left");
    assert.equal(rMid.parked, true);
    // Near the top-left corner, bubble flips cleanly to the right side of the pet so it doesn't clip off the top!
    assert.equal(rMid.bubbleSide, "right");
    assert.ok(rMid.left < 0, `expected left margin placement < 0, got ${rMid.left}`);

    up({ position: { x: 80, y: 40 }, click_count: 1 }, cx);
    const savedSpots = mockMod.store.get(petMod.PET_CHAT_SPOTS_SHARED);
    assert.ok(savedSpots?.["chat-1"]);

    // Fresh ChatPet instance for the same chatKey restores the parked spot automatically
    const cpRestored = new petMod.ChatPet();
    const rRestored = cpRestored.render(baseOpts);
    assert.equal(rRestored.parked, true);
    assert.equal(rRestored.offsetY, cp.parkedPos.y);

    // Hovering reveals #chat-pet-bar with nudge, reset, settings, and hide buttons
    const hover = rMid.el.calls.find((c: any) => c[0] === "on_hover")[1];
    hover(true, cx);
    const rHovered = cp.render(baseOpts);
    const bar = findById(rHovered.el, "chat-pet-bar");
    assert.ok(bar);
    const nudgeBtn = findById(rHovered.el, "chat-pet-nudge");
    const resetBtn = findById(rHovered.el, "chat-pet-reset");
    const hideBtn = findById(rHovered.el, "chat-pet-hide");
    assert.ok(nudgeBtn);
    assert.ok(resetBtn);
    assert.ok(hideBtn);

    // Nudge jumps to opposite (right) side of the pane
    const xBeforeNudge = cp.parkedPos.x;
    nudgeBtn.calls.find((c: any) => c[0] === "on_click")[1]({}, cx);
    assert.ok(cp.parkedPos.x > xBeforeNudge + 400);

    // Double-click resets parked spot back to composer roaming
    const rParkedRight = cp.render(baseOpts);
    rParkedRight.el.calls.find((c: any) => c[0] === "on_mouse_down" && c[1] === "left")[2]({ position: { x: 900, y: 40 } }, cx);
    rParkedRight.el.calls.find((c: any) => c[0] === "on_window_mouse_up" && c[1] === "left")[2]({ position: { x: 900, y: 40 }, click_count: 2 }, cx);
    assert.equal(cp.isParked, false);

    // Clicking Tuck away (✕) hides the Chat pet for this run while keeping Floating Pet yielded, and wakes on the next new turn
    const rForHide = cp.render(baseOpts);
    findById(rForHide.el, "chat-pet-hide").calls.find((c: any) => c[0] === "on_click")[1]({}, cx);
    const rHidden = cp.render(baseOpts);
    assert.equal(rHidden, null);
    assert.equal(mockMod.store.get(petMod.PET_CHAT_VISIBLE_SHARED)?.panes?.["p-chat"]?.visible, true);

    // Turn finishes, then next turn starts -> wakes automatically
    cp.render({ ...baseOpts, working: false });
    cp.anim.doneAt = Date.now() - 20_000;
    cp.render({ ...baseOpts, working: false });
    const rNextTurn = cp.render({ ...baseOpts, working: true });
    assert.ok(rNextTurn);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
