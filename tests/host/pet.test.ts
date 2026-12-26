// Chat view companion pet (herdr-app/mods/chat/pet.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const petSrcPath = resolve(here, "../../herdr-app/mods/chat/pet.js");
const petBoxesSrcPath = resolve(here, "../../herdr-app/mods/chat/pet-boxes.js");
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
  assert.match(src, /export function resolveChatPetHeight/);
  assert.match(src, /export function resolveDoneUserBubblePerch/);
  assert.match(src, /export function resolveChatDoneSpot/);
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
    "pet-tail-shadow.svg",
    "pet-tail-end-fill.svg",
    "pet-tail-end-stroke.svg",
    "pet-tail-end-shadow.svg",
    "pet-tail-left-fill.svg",
    "pet-tail-left-stroke.svg",
    "pet-tail-left-shadow.svg",
    "pet-tail-right-fill.svg",
    "pet-tail-right-stroke.svg",
    "pet-tail-right-shadow.svg",
  ]) {
    assert.equal(existsSync(resolve(iconsDir, svgName)), true, `missing ${svgName}`);
  }
});

test("herdr-chat main.js wires ChatPet with provider, pane bounds, swarm, activityLog, and draggable offset", () => {
  const mainSrc = readFileSync(resolve(here, "../../herdr-app/mods/chat/main.js"), "utf8");
  assert.match(mainSrc, /import \{ ChatPet, resolveChatPetAsset, resolveChatPetHeight, resolveDoneUserBubblePerch \} from "\.\/pet\.js"/);
  assert.match(mainSrc, /this\.chatPet = new ChatPet\(\)/);
  assert.match(mainSrc, /providerId: this\.providerId\(\)/);
  assert.match(mainSrc, /isJarvis: isJarvisChat/);
  // Every pet this chat picks (drawn, measured, perched) knows whether it's Jarvis's.
  assert.match(mainSrc, /const jarvisChat = petActiveCfg && this\.isJarvisChat\(\)/);
  assert.match(mainSrc, /isJarvis: isJarvisChat,\n\s+jarvisChat,/);
  assert.match(mainSrc, /resolveChatPetAsset\(cfg, \{[^}]*jarvis: this\.isJarvisChat\(\),?\s*\}\)/);
  assert.match(mainSrc, /resolveChatPetAsset\(petCfg, \{[^}]*jarvis: jarvisChat \}\)/);
  assert.match(mainSrc, /userBubblePerch/);
  assert.match(mainSrc, /paneW: petPaneW/);
  assert.match(mainSrc, /paneH: petPaneH/);
  assert.match(mainSrc, /isEmpty: empty/);
  assert.match(mainSrc, /swarm: s\.swarm/);
  assert.match(mainSrc, /const petCfg = shared\("herdr\.pet"\)/);
  assert.match(mainSrc, /this\.chatPet\?\.disable\?\./);
  assert.match(mainSrc, /const bottomWithPet = chatPet/);
});

test("ChatPet supports 2D drag-and-park, margin placement, top-edge bubble flip, right-click quick-preferences menu, and spot memory", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "herdr-chat-pet-test-"));
  try {
    writeFileSync(join(tmp, "mock.mjs"), `
      export const store = new Map();
      export const ran = [];
      export const execCalls = [];
      export let execImpl = null;
      export const setExecImpl = (fn) => { execImpl = fn; };
      export let mockLayout = null;
      export const setMockLayout = (v) => { mockLayout = v; };
      const parented = new WeakSet();
      const claimChild = (ch) => {
        if (!ch || typeof ch !== "object" || !Array.isArray(ch.calls)) return;
        if (parented.has(ch)) throw new Error(\`element \\\`\${ch.kind}\\\` was already added to a parent; elements are single-use values\`);
        parented.add(ch);
      };
      const makeEl = (kind) => (...made) => {
        const calls = [["made", ...made]];
        const el = new Proxy({ kind, calls }, {
          get: (target, key) => key in target ? target[key]
            : key === "then" ? undefined
            : key === "when" ? (cond, fn) => (cond ? fn(el) : el)
            : (...args) => {
              if (key === "child" || key === "content") claimChild(args[0]);
              else if (key === "children" && Array.isArray(args[0])) for (const ch of args[0]) claimChild(ch);
              calls.push([String(key), ...args]);
              return el;
            },
        });
        return el;
      };
      export const div = makeEl("div");
      export const image = makeEl("image");
      export const svg = makeEl("svg");
      export const h_flex = makeEl("h_flex");
      export const v_flex = makeEl("v_flex");
      export const Popup = { new: makeEl("Popup") };
      export const shared = (k) => store.get(k);
      export const setShared = (k, v) => { store.set(k, v); return null; };
      export const focused = () => ({ pane: "p-chat" });
      export const layout = () => mockLayout;
      export const settings = () => ({ zoom: 1 });
      export const checking = () => false;
      export const window = () => ({ visible: true });
      export const theme = () => ({ popover: "#182425", surface: "#192526", border: "#344443", hover: "#2a3d3b", foreground: "#ffffff", muted: "#aaaaaa" });
      export const run = (cmd) => { ran.push(cmd); return null; };
      export const exec = async (cmd, args = [], opts = {}) => {
        execCalls.push({ cmd, args, opts });
        if (execImpl) return await execImpl(cmd, args, opts);
        return { code: 1, stdout: "", stderr: "" };
      };
      export const toolVerb = (title) => ({ kind: "edit", rest: title });
    `);

    const rawSrc = readFileSync(petSrcPath, "utf8")
      .replace('from "gpui-kit"', 'from "./mock.mjs"')
      .replace('from "gpui-base"', 'from "./mock.mjs"')
      .replace('from "herdr"', 'from "./mock.mjs"')
      .replace('from "./flavor.js"', 'from "./mock.mjs"');
    const modPath = join(tmp, "pet.mjs");
    writeFileSync(modPath, rawSrc);
    writeFileSync(join(tmp, "pet-boxes.js"), readFileSync(petBoxesSrcPath, "utf8").replace('from "herdr"', 'from "./mock.mjs"'));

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

    // Idle ChatPet does not attach on_window_mouse_move until dragging (zero idle mouse-move overhead)
    assert.equal(r1.el.calls.find((c: any) => c[0] === "on_window_mouse_move"), undefined);

    // Drag left into the wide left glass margin (-220px) and up near the top of the pane (-700px)
    const down = r1.el.calls.find((c: any) => c[0] === "on_mouse_down" && c[1] === "left")[2];
    down({ position: { x: 700, y: 750 } }, cx);
    const rDrag = cp.render(baseOpts);
    const move = rDrag.el.calls.find((c: any) => c[0] === "on_window_mouse_move")[1];
    const up = rDrag.el.calls.find((c: any) => c[0] === "on_window_mouse_up" && c[1] === "left")[2];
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

    // Hover does NOT open #chat-pet-bar; tooltip points to right-click for preferences
    rMid.el.calls.find((c: any) => c[0] === "on_hover")[1](true, cx);
    const rHovered = cp.render(baseOpts);
    assert.equal(findById(rHovered.el, "chat-pet-bar"), null);
    // Under the pointer it covers the text behind it, so carrying it off doesn't select that
    assert.ok(findById(rHovered.el, "chat-pet-companion"));
    assert.equal(cp.hovered, true);
    cp.hovered = false;
    assert.equal(findById(rMid.el, "chat-pet-bar"), null);
    const closedTip = findById(rMid.el, "chat-pet-companion")?.calls.find((c: any) => c[0] === "tooltip")?.[1];
    assert.match(String(closedTip), /Right-click for preferences/);

    // Right-clicking reveals #chat-pet-bar with nudge, reset, settings, and hide buttons (without running settings directly)
    const ranBeforeRight = mockMod.ran.length;
    const rightDown = rMid.el.calls.find((c: any) => c[0] === "on_mouse_down" && c[1] === "right")[2];
    rightDown({}, cx);
    assert.equal(mockMod.ran.length, ranBeforeRight);
    const rMenuOpen = cp.render(baseOpts);
    const bar = findById(rMenuOpen.el, "chat-pet-bar");
    assert.ok(bar);
    assert.equal(findById(rMenuOpen.el, "chat-pet-companion")?.calls.find((c: any) => c[0] === "tooltip"), undefined);
    const nudgeBtn = findById(rMenuOpen.el, "chat-pet-nudge");
    const resetBtn = findById(rMenuOpen.el, "chat-pet-reset");
    const settingsBtn = findById(rMenuOpen.el, "chat-pet-settings");
    const hideBtn = findById(rMenuOpen.el, "chat-pet-hide");
    assert.ok(nudgeBtn);
    assert.ok(resetBtn);
    assert.ok(settingsBtn);
    assert.ok(hideBtn);

    // Clicking the settings gear wheel closes #chat-pet-bar and opens Pet settings directly
    settingsBtn.calls.find((c: any) => c[0] === "on_click")[1]({}, cx);
    assert.ok(mockMod.ran.includes("inapse-spaces.pet-settings"));
    assert.equal(findById(cp.render(baseOpts).el, "chat-pet-bar"), null);

    // Reopen via right-click -> Nudge jumps to opposite (right) side of the pane and closes the bar
    cp.menuClosedAt = 0;
    cp.render(baseOpts).el.calls.find((c: any) => c[0] === "on_mouse_down" && c[1] === "right")[2]({}, cx);
    const rForNudge = cp.render(baseOpts);
    const xBeforeNudge = cp.parkedPos.x;
    findById(rForNudge.el, "chat-pet-nudge").calls.find((c: any) => c[0] === "on_click")[1]({}, cx);
    assert.ok(cp.parkedPos.x > xBeforeNudge + 400);
    assert.equal(findById(cp.render(baseOpts).el, "chat-pet-bar"), null);

    // Double-click resets parked spot back to composer roaming
    const rParkedRight = cp.render(baseOpts);
    rParkedRight.el.calls.find((c: any) => c[0] === "on_mouse_down" && c[1] === "left")[2]({ position: { x: 900, y: 40 } }, cx);
    rParkedRight.el.calls.find((c: any) => c[0] === "on_window_mouse_up" && c[1] === "left")[2]({ position: { x: 900, y: 40 }, click_count: 2 }, cx);
    assert.equal(cp.isParked, false);

    // Clicking Tuck away (✕) from the right-click menu hides the Chat pet for this run while keeping Floating Pet yielded, and wakes on the next new turn
    cp.menuClosedAt = 0;
    cp.roamer.walking = true;
    cp.render(baseOpts).el.calls.find((c: any) => c[0] === "on_mouse_down" && c[1] === "right")[2]({}, cx);
    const rForHide = cp.render(baseOpts);
    assert.equal(cp.roamer.walking, false, "roaming should pause while right-click preferences menu is open");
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

    // --- Audit regression coverage ---

    // 1. Outside-window mouse release (modifiers present, pressed_button undefined or omitted) finishes drag cleanly
    const rPreOut = cp.render(baseOpts);
    const downOut = rPreOut.el.calls.find((c: any) => c[0] === "on_mouse_down" && c[1] === "left")[2];
    downOut({ position: { x: 400, y: 600 } }, cx);
    const rDragOut = cp.render(baseOpts);
    const moveOut = rDragOut.el.calls.find((c: any) => c[0] === "on_window_mouse_move")[1];
    moveOut({ position: { x: 260, y: 500 }, modifiers: {}, pressed_button: "left" }, cx);
    assert.equal(cp.dragging, true);
    assert.equal(cp.isParked, true);
    // Pointer re-enters with no button pressed -> finishes drag cleanly without getting stuck
    moveOut({ position: { x: 280, y: 500 }, modifiers: {}, pressed_button: undefined }, cx);
    assert.equal(cp.dragging, false);
    assert.equal(cp.dragDir, null);

    // 2. Press without drag (<4px) followed by outside-window release cancels silently (does NOT poke or reset)
    const pokeBefore = cp.pokeCount;
    const rPreCancel = cp.render(baseOpts);
    rPreCancel.el.calls.find((c: any) => c[0] === "on_mouse_down" && c[1] === "left")[2]({ position: { x: 260, y: 500 } }, cx);
    const rDragCancel = cp.render(baseOpts);
    rDragCancel.el.calls.find((c: any) => c[0] === "on_window_mouse_move")[1]({ position: { x: 261, y: 500 }, modifiers: {} }, cx);
    assert.equal(cp.dragging, false);
    assert.equal(cp.pokeCount, pokeBefore);
    assert.equal(cp.isParked, true);

    // 3. Cross-platform double-tap reset works even when GPUI reports click_count: 1 on mouse_up
    const rTap1 = cp.render(baseOpts);
    rTap1.el.calls.find((c: any) => c[0] === "on_mouse_down" && c[1] === "left")[2]({ position: { x: 260, y: 500 }, click_count: 1 }, cx);
    rTap1.el.calls.find((c: any) => c[0] === "on_window_mouse_up" && c[1] === "left")[2]({ position: { x: 260, y: 500 }, click_count: 1 }, cx);
    assert.equal(cp.isParked, true);
    const rTap2 = cp.render(baseOpts);
    rTap2.el.calls.find((c: any) => c[0] === "on_mouse_down" && c[1] === "left")[2]({ position: { x: 262, y: 501 }, click_count: 1 }, cx);
    rTap2.el.calls.find((c: any) => c[0] === "on_window_mouse_up" && c[1] === "left")[2]({ position: { x: 262, y: 501 }, click_count: 1 }, cx);
    assert.equal(cp.isParked, false);

    // 4. Mid-drag lingering-done expiry keeps the pet mounted until release, then unmounts cleanly
    const cpLinger = new petMod.ChatPet();
    cpLinger.render({ ...baseOpts, working: true });
    cpLinger.render({ ...baseOpts, working: false });
    const rLingerStart = cpLinger.render({ ...baseOpts, working: false });
    assert.ok(rLingerStart);
    rLingerStart.el.calls.find((c: any) => c[0] === "on_mouse_down" && c[1] === "left")[2]({ position: { x: 400, y: 600 } }, cx);
    cpLinger.anim.doneAt = Date.now() - 20_000;
    const rDuringDrag = cpLinger.render({ ...baseOpts, working: false });
    assert.ok(rDuringDrag, "pet must not unmount mid-drag when done linger expires");
    rDuringDrag.el.calls.find((c: any) => c[0] === "on_window_mouse_up" && c[1] === "left")[2]({ position: { x: 400, y: 600 } }, cx);
    assert.equal(cpLinger.render({ ...baseOpts, working: false }), null);
    assert.equal(cpLinger.dragging, false);

    // 5. Narrow split pane (460px, 3x bubbleScale) adapts bubble scale and never clips left edge
    mockMod.store.set(petMod.PET_SHARED, { ...mockMod.store.get(petMod.PET_SHARED), bubbleScale: 3.0 });
    const cpNarrow = new petMod.ChatPet();
    cpNarrow.parkedPos = { x: 380, y: -700 }; // top-right corner of 460px pane
    const narrowOpts = { ...baseOpts, chatKey: "chat-narrow", colW: 420, colOuterW: 460, paneW: 460, paneH: 800 };
    const rNarrowTop = cpNarrow.render(narrowOpts);
    assert.ok(rNarrowTop);
    assert.equal(rNarrowTop.bubbleSide, "left");
    assert.ok(rNarrowTop.bubbleScale < 3.0, `expected adaptive scale < 3.0 on narrow pane, got ${rNarrowTop.bubbleScale}`);
    assert.ok(rNarrowTop.left >= 0, `expected narrow top-right bubble left >= 0, got ${rNarrowTop.left}`);

    // Mid-right above bubble on narrow pane clamps shiftLeft so bubble never clips left
    cpNarrow.parkedPos = { x: 220, y: 0 };
    const rNarrowMid = cpNarrow.render(narrowOpts);
    assert.ok(rNarrowMid);
    assert.equal(rNarrowMid.bubbleSide, "above");
    assert.ok(rNarrowMid.left >= 6, `expected narrow above bubble left >= 6, got ${rNarrowMid.left}`);

    // 6. Right-half menuBar anchors right(0), closes on outside left-click, and toggles closed on repeat right-click
    cpNarrow.parkedPos = { x: 380, y: 0 };
    const rRightMenu0 = cpNarrow.render(narrowOpts);
    const narrowRight = rRightMenu0.el.calls.find((c: any) => c[0] === "on_mouse_down" && c[1] === "right")[2];
    narrowRight({}, cx);
    const rRightMenu1 = cpNarrow.render(narrowOpts);
    const barRight = findById(rRightMenu1.el, "chat-pet-bar");
    assert.ok(barRight);
    assert.ok(barRight.calls.some((c: any) => c[0] === "right" && c[1] === 0));
    barRight.calls.find((c: any) => c[0] === "on_mouse_down_out")[1]({ button: "left" }, cx);
    assert.equal(findById(cpNarrow.render(narrowOpts).el, "chat-pet-bar"), null);
    // Immediate reopen after left-click outside works; repeat right-click (capture down_out + bubble right) toggles closed
    narrowRight({}, cx);
    const barRight2 = findById(cpNarrow.render(narrowOpts).el, "chat-pet-bar");
    assert.ok(barRight2);
    barRight2.calls.find((c: any) => c[0] === "on_mouse_down_out")[1]({ button: "right" }, cx);
    narrowRight({}, cx);
    assert.equal(findById(cpNarrow.render(narrowOpts).el, "chat-pet-bar"), null);

    // 7. Swarm party renders without double-parenting single-use GPUI elements across all bubble layouts
    //    (side-left, side-right, above-end, above-start, and idle/no-bubble).
    const twoWorkers = {
      members: [
        { name: "lifecycle", status: "waiting", activity: "" },
        { name: "interaction", status: "waiting", activity: "" },
      ],
    };
    cpNarrow.parkedPos = { x: 320, y: -700 };
    const rPartyTop = cpNarrow.render({
      ...narrowOpts,
      swarm: { members: [{ name: "worker-1", status: "working", activity: "tests" }] },
    });
    assert.ok(rPartyTop);
    assert.equal(rPartyTop.partyCount, 1);
    assert.equal(rPartyTop.bubbleSide, "left");
    assert.ok(rPartyTop.el.calls.some((c: any) => c[0] === "items_start"));

    cpNarrow.parkedPos = { x: 10, y: -700 };
    const rPartyRight = cpNarrow.render({ ...narrowOpts, swarm: twoWorkers });
    assert.ok(rPartyRight);
    assert.equal(rPartyRight.partyCount, 2);
    assert.equal(rPartyRight.bubbleSide, "right");

    cpNarrow.parkedPos = { x: 260, y: 0 };
    const rPartyAboveEnd = cpNarrow.render({ ...narrowOpts, swarm: twoWorkers });
    assert.ok(rPartyAboveEnd);
    assert.equal(rPartyAboveEnd.partyCount, 2);
    assert.equal(rPartyAboveEnd.bubbleSide, "above");

    const cpPartyIdle = new petMod.ChatPet();
    const rPartyAboveStart = cpPartyIdle.render({ ...baseOpts, chatKey: "chat-party-above", working: true, swarm: twoWorkers });
    assert.ok(rPartyAboveStart);
    assert.equal(rPartyAboveStart.partyCount, 2);
    assert.equal(rPartyAboveStart.bubbleSide, "above");

    // Idle session with waiting swarm workers (no bubble -> `else` branch) must render cleanly
    const cpPartyNoBubble = new petMod.ChatPet();
    const rPartyIdle = cpPartyNoBubble.render({ ...baseOpts, chatKey: "chat-party-idle", working: false, swarm: twoWorkers });
    assert.ok(rPartyIdle);
    assert.equal(rPartyIdle.partyCount, 2);
    assert.equal(findById(rPartyIdle.el, "chat-pet-party-0") !== null, true);
    assert.equal(findById(rPartyIdle.el, "chat-pet-party-1") !== null, true);

    // 8. Empty-state pane (`isEmpty: true`) allows dragging both above and below the vertically centered composer
    const cpEmpty = new petMod.ChatPet();
    cpEmpty.parkedPos = { x: 100, y: 240 };
    const rEmpty = cpEmpty.render({ ...baseOpts, chatKey: "chat-empty", isEmpty: true });
    assert.ok(rEmpty);
    assert.ok(rEmpty.offsetY >= 200, `expected empty pane to allow downward drag, got ${rEmpty.offsetY}`);

    // 9. Config change wakes a tucked pet automatically
    const cpTuckWake = new petMod.ChatPet();
    assert.ok(cpTuckWake.render(baseOpts));
    cpTuckWake.tuckedForTurn = true;
    assert.equal(cpTuckWake.render(baseOpts), null);
    mockMod.store.set(petMod.PET_SHARED, { ...mockMod.store.get(petMod.PET_SHARED), chatView: "always" });
    assert.ok(cpTuckWake.render(baseOpts), "changing chatView config should wake tucked pet");

    // 10. Prototype-safe spotKey sanitization and true LRU eviction (>32 spots)
    const seeded: Record<string, { x: number; y: number; at: number }> = {};
    for (let i = 0; i < 32; i++) {
      // Give numeric key "100" a newer timestamp and string key "oldest-chat" the oldest timestamp
      const key = i === 0 ? "100" : i === 5 ? "oldest-chat" : `chat-seed-${i}`;
      seeded[key] = { x: i * 10, y: 0, at: i === 5 ? 1000 : 5000 + i * 100 };
    }
    mockMod.store.set(petMod.PET_CHAT_SPOTS_SHARED, seeded);

    // Forbidden key "__proto__" is rejected and cannot pollute Object.prototype or saved map
    const cpProto = new petMod.ChatPet();
    const rProto = cpProto.render({ ...baseOpts, chatKey: "__proto__", paneId: "__proto__" });
    assert.ok(rProto);
    rProto.el.calls.find((c: any) => c[0] === "on_mouse_down" && c[1] === "left")[2]({ position: { x: 200, y: 500 } }, cx);
    const rProtoDrag = cpProto.render({ ...baseOpts, chatKey: "__proto__", paneId: "__proto__" });
    rProtoDrag.el.calls.find((c: any) => c[0] === "on_window_mouse_move")[1]({ position: { x: 250, y: 500 }, pressed_button: "left" }, cx);
    rProtoDrag.el.calls.find((c: any) => c[0] === "on_window_mouse_up" && c[1] === "left")[2]({ position: { x: 250, y: 500 } }, cx);
    assert.equal(({} as any).x, undefined);

    // Saving a 33rd valid spot evicts "oldest-chat" (lowest `at`), NOT numeric key "100"
    const cpLru = new petMod.ChatPet();
    const rLru = cpLru.render({ ...baseOpts, chatKey: "chat-newest" });
    assert.ok(rLru);
    rLru.el.calls.find((c: any) => c[0] === "on_mouse_down" && c[1] === "left")[2]({ position: { x: 200, y: 500 } }, cx);
    const rLruDrag = cpLru.render({ ...baseOpts, chatKey: "chat-newest" });
    rLruDrag.el.calls.find((c: any) => c[0] === "on_window_mouse_move")[1]({ position: { x: 260, y: 480 }, pressed_button: "left" }, cx);
    rLruDrag.el.calls.find((c: any) => c[0] === "on_window_mouse_up" && c[1] === "left")[2]({ position: { x: 260, y: 480 } }, cx);
    const afterLru = mockMod.store.get(petMod.PET_CHAT_SPOTS_SHARED);
    assert.equal(Object.keys(afterLru).length, 32);
    assert.equal(afterLru["oldest-chat"], undefined, "oldest entry by `at` must be evicted");
    assert.ok(afterLru["100"], "newer numeric key must NOT be evicted early");
    assert.ok(afterLru["chat-newest"]);

    // 11. Gravity drop-to-ledge physics:
    //     (a) Dropped over center chat column -> falls under gravity and perches flush on the composer top ledge (y = 0)
    const cpGrav = new petMod.ChatPet();
    const gOpts = { ...baseOpts, chatKey: "chat-gravity" };
    const rG0 = cpGrav.render(gOpts);
    assert.ok(rG0);
    rG0.el.calls.find((c: any) => c[0] === "on_mouse_down" && c[1] === "left")[2]({ position: { x: 500, y: 740 } }, cx);
    const rG0Drag = cpGrav.render(gOpts);
    rG0Drag.el.calls.find((c: any) => c[0] === "on_window_mouse_move")[1]({ position: { x: 500, y: 380 }, modifiers: {}, pressed_button: "left" }, cx);
    rG0Drag.el.calls.find((c: any) => c[0] === "on_window_mouse_up" && c[1] === "left")[2]({ position: { x: 500, y: 380 }, click_count: 1 }, cx);
    assert.equal(cpGrav.isFalling, true);
    const rFalling = cpGrav.render(gOpts);
    assert.equal(rFalling.falling, true);
    assert.equal(rFalling.row, "jumping");
    // Step gravity forward until landed
    let gNow = cpGrav.fall.startedAt;
    for (let i = 0; i < 140 && cpGrav.fall; i++) {
      gNow += 16;
      const step = cpGrav.fall.step(gNow, cpGrav.lastFallBounds);
      cpGrav.parkedPos = { x: step.x, y: step.y };
      if (step.settled) cpGrav.fall = null;
    }
    assert.equal(cpGrav.isFalling, false);
    assert.equal(cpGrav.parkedPos.y, 0, "dropping over the composer column must land flush on y = 0");

    //     (b) Dropped in the left glass margin -> falls all the way down to the pane bottom floor (y = floorY > 0)
    const rG1 = cpGrav.render(gOpts);
    rG1.el.calls.find((c: any) => c[0] === "on_mouse_down" && c[1] === "left")[2]({ position: { x: 900, y: 740 } }, cx);
    const rG1Drag = cpGrav.render(gOpts);
    rG1Drag.el.calls.find((c: any) => c[0] === "on_window_mouse_move")[1]({ position: { x: 100, y: 340 }, modifiers: {}, pressed_button: "left" }, cx);
    rG1Drag.el.calls.find((c: any) => c[0] === "on_window_mouse_up" && c[1] === "left")[2]({ position: { x: 100, y: 340 }, click_count: 1 }, cx);
    assert.ok(cpGrav.parkedPos.x < -50, `expected left margin x < -50, got ${cpGrav.parkedPos.x}`);
    assert.equal(cpGrav.isFalling, true);
    // Catching mid-fall interrupts gravity immediately
    const rMidFall = cpGrav.render(gOpts);
    rMidFall.el.calls.find((c: any) => c[0] === "on_mouse_down" && c[1] === "left")[2]({ position: { x: 100, y: 400 } }, cx);
    assert.equal(cpGrav.isFalling, false);
    // Re-release in left margin and let gravity settle on bottom floor
    const rMidFallDrag = cpGrav.render(gOpts);
    rMidFallDrag.el.calls.find((c: any) => c[0] === "on_window_mouse_move")[1]({ position: { x: 90, y: 420 }, modifiers: {}, pressed_button: "left" }, cx);
    rMidFallDrag.el.calls.find((c: any) => c[0] === "on_window_mouse_up" && c[1] === "left")[2]({ position: { x: 90, y: 420 }, click_count: 1 }, cx);
    assert.equal(cpGrav.isFalling, true);
    cpGrav.fall.startedAt = Date.now() - 2500;
    const rMarginLanded = cpGrav.render(gOpts);
    assert.equal(cpGrav.isFalling, false);
    assert.ok(rMarginLanded.offsetY >= 90, `expected left-margin drop to land on bottom floor (>=90), got ${rMarginLanded.offsetY}`);
    assert.equal(mockMod.store.get(petMod.PET_CHAT_SPOTS_SHARED)?.["chat-gravity"]?.y, rMarginLanded.offsetY);

    //     (c) Unmounting/tucking mid-fall snaps & saves the landed ledge spot cleanly
    const rForSnap = cpGrav.render(gOpts);
    rForSnap.el.calls.find((c: any) => c[0] === "on_mouse_down" && c[1] === "left")[2]({ position: { x: 100, y: 740 } }, cx);
    const rForSnapDrag = cpGrav.render(gOpts);
    rForSnapDrag.el.calls.find((c: any) => c[0] === "on_window_mouse_move")[1]({ position: { x: 600, y: 400 }, modifiers: {}, pressed_button: "left" }, cx);
    rForSnapDrag.el.calls.find((c: any) => c[0] === "on_window_mouse_up" && c[1] === "left")[2]({ position: { x: 600, y: 400 }, click_count: 1 }, cx);
    assert.equal(cpGrav.isFalling, true);
    cpGrav.tuckedForTurn = true;
    assert.equal(cpGrav.render(gOpts), null);
    assert.equal(cpGrav.isFalling, false);
    assert.equal(cpGrav.parkedPos.y, 0);

    // 12. Speech bubble tail geometry: body paints over tail stubs, shadows clip cleanly, and tails never collide with rounded corners
    const directChildren = (node: any) => node.calls.filter((c: any) => c[0] === "child").map((c: any) => c[1]);
    const callArg = (node: any, name: string) => node?.calls?.find((c: any) => c[0] === name)?.[1];
    const hasCall = (node: any, name: string) => Boolean(node?.calls?.some((c: any) => c[0] === name));
    for (const scale of [0.8, 1.0, 1.5, 2.5, 3.0, 3.5]) {
      const borderW = Math.max(2, Math.round(2.5 * scale));
      const shX = Math.max(2, Math.round(2.5 * scale));
      const rad = Math.max(12, Math.round(14.5 * scale));
      const tailH = Math.max(15, Math.round(18 * scale));
      const tailW = Math.round((tailH * 28) / 20);
      for (const text of ["hi!", "done!"]) {
        const endBubble = petMod.renderBubble({}, "end-test", { text, tone: "done", kind: "speech" }, scale, { tail: "bottom", align: "end", anchorRight: 43 });
        const endKids = directChildren(endBubble.el);
        assert.equal(endKids.length, 5);
        const [, endTailShadow, , endTailBox, endBody] = endKids;
        assert.equal(callArg(endTailBox, "id"), "end-test-tail");
        assert.equal(callArg(endBody, "id"), "end-test-body");
        assert.equal(hasCall(endTailShadow, "overflow_hidden"), true);
        const insetRight = Number(callArg(endTailBox, "right")) - shX;
        assert.equal(Number(callArg(endTailShadow, "right")), insetRight);
        assert.ok(insetRight + (tailW - (23.2 / 28) * tailW) >= rad, `end tail right stem must clear corner radius at scale ${scale}`);

        const startBubble = petMod.renderBubble({}, "start-test", { text, tone: "done", kind: "speech" }, scale, { tail: "bottom", align: "start", anchorX: 16 });
        const startKids = directChildren(startBubble.el);
        assert.equal(startKids.length, 5);
        const [, startTailShadow, , startTailBox, startBody] = startKids;
        assert.equal(callArg(startBody, "id"), "start-test-body");
        assert.equal(hasCall(startTailShadow, "overflow_hidden"), true);
        const tailLeft = Number(callArg(startTailBox, "left"));
        assert.equal(Number(callArg(startTailShadow, "left")), tailLeft + shX);
        assert.ok(tailLeft + (4.8 / 28) * tailW >= rad, `start tail left stem must clear corner radius at scale ${scale}`);

        for (const side of ["left", "right"] as const) {
          const sideBubble = petMod.renderBubble({}, `side-${side}`, { text, tone: "done", kind: "speech" }, scale, { tail: side });
          const sideKids = directChildren(sideBubble.el);
          assert.equal(sideKids.length, 5);
          const [, sideShadow, sideInk, sideTail, sideBody] = sideKids;
          assert.equal(callArg(sideTail, "id"), `side-${side}-tail`);
          assert.equal(callArg(sideBody, "id"), `side-${side}-body`);
          assert.equal(hasCall(sideShadow, "overflow_hidden"), true);
          const sideRad = Number(callArg(sideInk, "rounded"));
          const bodyH = Number(callArg(sideBody, "h"));
          const flatV = bodyH + borderW * 2 - sideRad * 2;
          const sideTailH = Math.max(15, Math.round(17.5 * scale));
          assert.ok(flatV >= (16.2 / 26) * sideTailH, `side tail must fit flat vertical edge at scale ${scale}`);
        }
      }
    }

    // 13. Disabling pets completely via ChatPet.disable() clears transient state and marks pane visibility false
    const cpOff = new petMod.ChatPet();
    assert.ok(cpOff.render(baseOpts));
    assert.equal(mockMod.store.get(petMod.PET_CHAT_VISIBLE_SHARED)?.panes?.["p-chat"]?.visible, true);
    cpOff.disable("p-chat");
    assert.equal(mockMod.store.get(petMod.PET_CHAT_VISIBLE_SHARED)?.panes?.["p-chat"]?.visible, false);
    assert.equal(cpOff.dragging, false);
    assert.equal(cpOff.isFalling, false);
    mockMod.store.set(petMod.PET_SHARED, { ...mockMod.store.get(petMod.PET_SHARED), enabled: false });
    assert.equal(cpOff.render(baseOpts), null);

    // 14. Text-safe `done` parking: moves pet + "done!" bubble out of the summary text column
    mockMod.store.set(petMod.PET_SHARED, {
      enabled: true,
      chatView: "always",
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

    // (a) Pure geometry helper across wide, left-biased, and narrow panes
    const rightMarginSpot = petMod.resolveChatDoneSpot({ paneW: 1400, colOuterW: 800, width: 57, floorY: 110, currentX: 500 });
    assert.equal(rightMarginSpot.zone, "right-margin");
    assert.ok(rightMarginSpot.x >= 808, `expected right-margin x >= 808, got ${rightMarginSpot.x}`);
    assert.equal(rightMarginSpot.y, 110);

    const leftMarginSpot = petMod.resolveChatDoneSpot({ paneW: 1400, colOuterW: 800, width: 57, floorY: 110, currentX: 40 });
    assert.equal(leftMarginSpot.zone, "left-margin");
    assert.ok(leftMarginSpot.x + 57 <= -8, `expected left-margin right edge <= -8, got ${leftMarginSpot.x + 57}`);
    assert.equal(leftMarginSpot.y, 110);

    const narrowSpot = petMod.resolveChatDoneSpot({ paneW: 680, colOuterW: 680, width: 57, floorY: 110, currentX: 200 });
    assert.equal(narrowSpot.zone, "right-corner");
    assert.equal(narrowSpot.y, 0);
    assert.ok(narrowSpot.x >= 600);

    // (b) Wide pane: working -> done scurries off the text column into the right margin without flashing "done!" over text
    const cpDoneWide = new petMod.ChatPet();
    const wideDoneOpts = { ...baseOpts, chatKey: "chat-done-wide", paneW: 1400, colOuterW: 800, colW: 752 };
    cpDoneWide.roamer.x = 500;
    const rWideWork = cpDoneWide.render({ ...wideDoneOpts, working: true });
    assert.ok(rWideWork);
    assert.equal(rWideWork.offsetY, 0);
    const rWideStart = cpDoneWide.render({ ...wideDoneOpts, working: false });
    assert.ok(rWideStart);
    assert.equal(rWideStart.state, "done");
    assert.equal(rWideStart.doneZone, "right-margin");
    assert.equal(rWideStart.row, "running-right");
    assert.equal(findById(rWideStart.el, "chat-pet-bubble"), null, "must not flash done bubble while still crossing over text column");

    // Step forward until settled cleanly in the empty right margin beside the composer
    for (let i = 0; i < 40 && cpDoneWide.donePark && !cpDoneWide.donePark.settled; i++) {
      cpDoneWide.donePark.lastStepAt -= 60;
      cpDoneWide.render({ ...wideDoneOpts, working: false });
    }
    const rWideSettled = cpDoneWide.render({ ...wideDoneOpts, working: false });
    assert.ok(rWideSettled);
    assert.equal(cpDoneWide.donePark?.settled, true);
    assert.ok(rWideSettled.left >= 808, `expected settled pet outside text column (>=808), got ${rWideSettled.left}`);
    assert.ok(rWideSettled.offsetY >= 100, `expected settled pet on margin floor beside composer, got ${rWideSettled.offsetY}`);
    assert.equal(rWideSettled.bubbleSide, "above");
    assert.ok(findById(rWideSettled.el, "chat-pet-bubble"), "done bubble should show once settled in clear right margin");

    // Medium margin (paneW=1000 -> 100px right margin) with 2.5x bubbleScale shrinks bubble to stay inside margin, never spilling left over text
    const rTightMargin = cpDoneWide.render({ ...wideDoneOpts, paneW: 1000, working: false });
    assert.ok(rTightMargin);
    assert.equal(rTightMargin.doneZone, "right-margin");
    assert.ok(rTightMargin.left >= 800, `expected tight-margin done pet + bubble to stay >= 800, got ${rTightMargin.left}`);
    assert.ok(rTightMargin.bubbleScale < 2.5, `expected tight-margin bubble to scale down to fit margin, got ${rTightMargin.bubbleScale}`);

    // Settling from done -> idle keeps the pet parked in the margin instead of jumping back onto the text; starting a new turn returns it to the composer
    cpDoneWide.anim.doneAt = Date.now() - 100_000;
    const rIdleInMargin = cpDoneWide.render({ ...wideDoneOpts, working: false });
    assert.ok(rIdleInMargin);
    assert.equal(rIdleInMargin.state, "idle");
    assert.ok(rIdleInMargin.left >= 808, "pet should remain parked in margin after done settles to idle");
    const rNextTurnWork = cpDoneWide.render({ ...wideDoneOpts, working: true });
    assert.ok(rNextTurnWork);
    assert.equal(rNextTurnWork.doneZone, null);
    assert.equal(rNextTurnWork.offsetY, 0);

    // (c) Left-margin done spot keeps "done!" bubble aligned leftward inside the left margin (never spilling into [0, 800])
    const cpDoneLeft = new petMod.ChatPet();
    cpDoneLeft.roamer.x = 30;
    cpDoneLeft.render({ ...wideDoneOpts, chatKey: "chat-done-left", working: true });
    cpDoneLeft.render({ ...wideDoneOpts, chatKey: "chat-done-left", working: false });
    cpDoneLeft.donePark.lastStepAt -= 3_000; // fast-forward settle
    const rLeftSettled = cpDoneLeft.render({ ...wideDoneOpts, chatKey: "chat-done-left", working: false });
    assert.ok(rLeftSettled);
    assert.equal(rLeftSettled.doneZone, "left-margin");
    assert.ok(rLeftSettled.left < -60, `expected left-margin bubble+pet group left < -60, got ${rLeftSettled.left}`);
    assert.ok(findById(rLeftSettled.el, "chat-pet-bubble"));

    // (d) Narrow split pane (no side margin): parks flush right with a low-tucked horizontal side bubble instead of towering over text
    const cpDoneNarrow = new petMod.ChatPet();
    const narrowDoneOpts = { ...baseOpts, chatKey: "chat-done-narrow", colW: 420, colOuterW: 460, paneW: 460, paneH: 800 };
    cpDoneNarrow.render({ ...narrowDoneOpts, working: true });
    cpDoneNarrow.render({ ...narrowDoneOpts, working: false });
    if (cpDoneNarrow.donePark) cpDoneNarrow.donePark.lastStepAt -= 3_000;
    const rNarrowDone = cpDoneNarrow.render({ ...narrowDoneOpts, working: false });
    assert.ok(rNarrowDone);
    assert.equal(rNarrowDone.doneZone, "right-corner");
    assert.equal(rNarrowDone.offsetY, 0);
    assert.equal(rNarrowDone.bubbleSide, "left");
    assert.ok(rNarrowDone.el.calls.some((c: any) => c[0] === "items_end"), "narrow done bubble should tuck low along the composer border");
    assert.ok(rNarrowDone.bubbleScale < 2.5, "narrow done bubble should cap height so it never towers above the pet");

    // (e) With roaming disabled (`roam: false`), done still parks immediately in the clear right margin
    mockMod.store.set(petMod.PET_SHARED, { ...mockMod.store.get(petMod.PET_SHARED), roam: false });
    const cpDoneNoRoam = new petMod.ChatPet();
    cpDoneNoRoam.render({ ...wideDoneOpts, chatKey: "chat-done-noroam", working: true });
    const rNoRoamDone = cpDoneNoRoam.render({ ...wideDoneOpts, chatKey: "chat-done-noroam", working: false });
    assert.ok(rNoRoamDone);
    assert.equal(rNoRoamDone.doneZone, "right-margin");
    assert.ok(rNoRoamDone.left >= 808);
    assert.ok(rNoRoamDone.offsetY >= 100);

    // 15. Same-tab HC comm link keeps ChatPet awake in "working" mode, publishes live pet anchor
    //     coordinates, turns Codex V2 gaze toward the peer pet, and waves with a micro-bubble on burst.
    const basePetState = mockMod.store.get(petMod.PET_SHARED);
    mockMod.store.set(petMod.PET_SHARED, {
      ...basePetState,
      chatView: "working",
      roam: false,
      bubbles: true,
      bubbleScale: 1,
      active: { ...basePetState.active, hasGaze: true },
      pets: { dewey: { ...basePetState.pets.dewey, hasGaze: true } },
    });
    const nowTs = Date.now();
    mockMod.store.set(petMod.PANE_COMM_SHARED, {
      version: 1,
      tab: "tb-split",
      at: nowTs,
      edges: [
        {
          key: "t1\0t2",
          fromPane: "p-chat-comm",
          toPane: "p-peer",
          fromAddr: "t1",
          toAddr: "t2",
          fromLabel: "Claude",
          toLabel: "Codex",
          kind: "send",
          state: "active",
          bidirectional: false,
          at: nowTs,
          color: "#5b8def",
          fromX: 240,
          fromY: 500,
          toX: 880,
          toY: 500,
        },
      ],
    });
    const cpComm = new petMod.ChatPet();
    const rComm = cpComm.render({ ...baseOpts, paneId: "p-chat-comm", chatKey: "chat-comm", working: false });
    assert.ok(rComm, "ChatPet should stay awake in working mode while talking via same-tab HC comm");
    assert.equal(rComm.row, "waving", "fresh HC send burst triggers a cheerful wave reaction");
    const visComm = mockMod.store.get(petMod.PET_CHAT_VISIBLE_SHARED)?.panes?.["p-chat-comm"];
    assert.equal(visComm?.visible, true);
    assert.ok(Number.isFinite(visComm?.x) && Number.isFinite(visComm?.y), "publishes live pane-local pet center anchor");
    assert.ok(visComm.w > 0 && visComm.h > 0 && visComm.paneW > 0 && visComm.paneH > 0);
    // When a right-side dock (e.g. Image Gallery) is open, `paneW` reports the full outer pane width
    // alongside `chatW` so in-tab HC comm arrows never overshoot rightward by `outerPaneW / chatW`.
    const cpDocked = new petMod.ChatPet();
    const rDocked = cpDocked.render({ ...baseOpts, paneId: "p-chat-docked", chatKey: "chat-docked", paneW: 800, outerPaneW: 1120, working: true });
    assert.ok(rDocked);
    const visDocked = mockMod.store.get(petMod.PET_CHAT_VISIBLE_SHARED)?.panes?.["p-chat-docked"];
    assert.equal(visDocked?.paneW, 1120, "publishes full outer pane width when right dock is open");
    assert.equal(visDocked?.chatW, 800, "publishes inner chat column width alongside full pane width");
    assert.ok(visDocked.x > 0 && visDocked.x < 800, "pet center stays inside the left chat column");
    const commBubble = petMod.deriveChatBubble({
      state: "idle",
      tool: null,
      paneComm: { isSender: true, peerLabel: "Codex", kind: "send", isBurst: true },
    });
    assert.equal(commBubble?.text, "→ Codex!");
    const recvBubble = petMod.deriveChatBubble({
      state: "idle",
      tool: null,
      paneComm: { isSender: false, peerLabel: "Claude", kind: "send", isBurst: true },
    });
    assert.equal(recvBubble?.text, "from Claude!");
    // Urgent blocked bubble always wins over comm burst bubble
    const blockedBubble = petMod.deriveChatBubble({
      state: "blocked",
      tool: null,
      paneComm: { isSender: true, peerLabel: "Codex", kind: "send", isBurst: true },
    });
    assert.equal(blockedBubble?.text, "need you!");

    // Active comm pauses autonomous roaming AND never spams `setShared("herdr.pet.chatVisible")` on repeated renders or unsettled `donePark`!
    mockMod.store.set(petMod.PET_SHARED, { ...mockMod.store.get(petMod.PET_SHARED), roam: true });
    const cpNoStorm = new petMod.ChatPet();
    cpNoStorm.roamer.walking = true;
    const rStill = cpNoStorm.render({ ...baseOpts, paneId: "p-chat-comm", chatKey: "chat-comm-nostorm", working: true });
    assert.ok(rStill);
    assert.equal(cpNoStorm.roamer.walking, false, "ChatPet pauses autonomous pacing while tethered via HC comm");
    const firstVisRef = mockMod.store.get(petMod.PET_CHAT_VISIBLE_SHARED);
    // Simulate unsettled donePark animation: must NOT rewrite `herdr.pet.chatVisible` mid-slide!
    cpNoStorm.donePark = { zone: "right-margin", x: 100, y: 0, targetX: 400, targetY: 100, settled: false, lastStepAt: Date.now() - 40 };
    cpNoStorm.render({ ...baseOpts, paneId: "p-chat-comm", chatKey: "chat-comm-nostorm", working: false });
    assert.equal(mockMod.store.get(petMod.PET_CHAT_VISIBLE_SHARED), firstVisRef, "unsettled donePark must not spam setShared");

    mockMod.store.delete(petMod.PANE_COMM_SHARED);

    // 16. Team Chat message previews in ChatPet: fetches once in memory via agentctl (never writes bodies to shared state),
    //     renders 2-line preview bubbles across scales/tails, waves without corrupting done state, opens Team Chat on click,
    //     suppresses only the currently viewed docked channel, and wakes idle working-mode ChatPet only when floating pet is off.
    const collectText = (node: any, out: string[] = []): string[] => {
      if (typeof node === "string") { out.push(node); return out; }
      if (!node || typeof node !== "object" || !Array.isArray(node.calls)) return out;
      for (const call of node.calls) {
        if (call[0] === "child" || call[0] === "content") collectText(call[1], out);
        else if (call[0] === "children" && Array.isArray(call[1])) {
          for (const ch of call[1]) collectText(ch, out);
        }
      }
      return out;
    };

    assert.equal(
      petMod.formatTeamPreviewText("**Hey** `knut`, check [PR #42](https://example.com/42)\n> ready!"),
      "Hey knut, check PR #42 ready!",
    );
    assert.deepEqual(
      petMod.deriveChatBubble({
        state: "blocked",
        teamAlerts: 1,
        teamSender: "Noc",
        teamChannelKind: "channel",
        teamChannelLabel: "#general",
        teamPreview: "Hold deploys on `main`!",
      }),
      { text: "Noc · alert!", preview: "Hold deploys on main!", tone: "blocked", kind: "speech" },
    );
    assert.deepEqual(
      petMod.deriveChatBubble({
        state: "working",
        teamUnread: 1,
        teamSender: "Knut",
        teamChannelKind: "channel",
        teamChannelLabel: "#general",
        teamPreview: "Shipped the fix!",
      }),
      { text: "Knut · #general", preview: "Shipped the fix!", tone: "team", kind: "speech" },
    );
    assert.deepEqual(
      petMod.deriveChatBubble({
        state: "blocked",
        teamAttention: 1,
        teamSender: "Noc",
        teamChannelKind: "dm",
        teamPreview: "Got a sec?",
      }),
      { text: "need you!", tone: "blocked", kind: "speech" },
    );

    // 2-line preview balloon renders sender + preview body with intact 5-layer geometry across scales & tails
    for (const scale of [0.8, 1.0, 1.8, 3.0]) {
      for (const opts of [
        { tail: "bottom", align: "start", anchorX: 36 },
        { tail: "bottom", align: "end", anchorRight: 36 },
        { tail: "left" },
        { tail: "right" },
      ]) {
        const prevBbl = petMod.renderBubble({}, "chat-tm", {
          text: "Knut · #general",
          preview: "Can we ship this before lunch?",
          tone: "team",
          kind: "speech",
        }, scale, opts);
        assert.ok(prevBbl.width > 0 && prevBbl.height > 0);
        const kids = prevBbl.el.calls.filter((c: any) => c[0] === "child").map((c: any) => c[1]);
        assert.equal(kids.length, 5);
        assert.deepEqual(collectText(findById(prevBbl.el, "chat-tm-sender")), ["Knut · #general"]);
        assert.deepEqual(collectText(findById(prevBbl.el, "chat-tm-preview")), ["Can we ship this before lunch?"]);
      }
    }

    petMod.resetTeamPreviewCacheForTests();
    mockMod.execCalls.length = 0;
    const tasks: Promise<unknown>[] = [];
    const teamCx = {
      notified: 0,
      notify() { this.notified += 1; },
      stop_propagation() {},
      timer: { after() {} },
      spawn(fn: (c: any) => Promise<unknown>) {
        const p = Promise.resolve().then(() => fn(teamCx));
        tasks.push(p);
        return p;
      },
      async flush() {
        for (let i = 0; i < 6; i++) {
          await Promise.all(tasks.splice(0));
          await Promise.resolve();
        }
      },
    };

    const teamStatus: any = {
      rev: 12,
      connected: true,
      status: "live",
      machine: "cypherpunk",
      displayName: "Ronny",
      teamMachines: ["cypherpunk", "knut"],
      channels: [
        {
          id: "general",
          kind: "channel",
          name: "general",
          dmMembers: null,
          lastSeq: 8,
          readSeq: 7,
          updatedAt: Date.now(),
          unread: 1,
          unreadMentions: 0,
          attentionCount: 0,
          notifyLevel: "all",
          lastPreview: "SECRET-CHATPET-CHANNEL-MSG",
          lastAuthor: "Knut",
        },
        {
          id: "dm-cypherpunk-knut",
          kind: "dm",
          name: "cypherpunk & knut",
          dmMembers: ["cypherpunk", "knut"],
          lastSeq: 2,
          readSeq: 2,
          updatedAt: Date.now() - 5000,
          unread: 0,
          unreadMentions: 0,
          attentionCount: 0,
          notifyLevel: "all",
          lastPreview: "earlier dm",
          lastAuthor: "Knut",
        },
      ],
      peers: [{ clientId: "p1", machine: "knut", client: "herdr", displayName: "Knut", status: "online", connectedAt: Date.now() }],
      openAsks: [],
      pendingAlerts: [],
      totalUnread: 1,
      totalMentions: 0,
      totalAttention: 0,
    };
    mockMod.setExecImpl(async () => ({
      code: 0,
      stdout: JSON.stringify({ ok: true, running: true, status: teamStatus }),
      stderr: "",
    }));

    mockMod.store.set(petMod.PET_SHARED, {
      ...mockMod.store.get(petMod.PET_SHARED),
      chatView: "working",
      floating: true,
      roam: false,
      bubbles: true,
      bubbleScale: 1.5,
      active: fox,
      pets: { fox },
    });
    const teamOpts = { ...baseOpts, chatKey: "chat-team", paneId: "p-chat-team", cx: teamCx };

    // Two ChatPet tabs render while working -> initial render shows pointer-only header, fetches ONCE across both tabs
    const cpTeam1 = new petMod.ChatPet();
    const cpTeam2 = new petMod.ChatPet();
    cpTeam1.render({ ...teamOpts, working: true }); // baseline before message
    mockMod.store.set(petMod.TEAM_ROOM_SUMMARY_KEY, {
      connected: true,
      running: true,
      rev: 12,
      totalUnread: 1,
      totalMentions: 0,
      totalAttention: 0,
      openAsks: 0,
      pendingAlerts: 0,
      topChannelId: "general",
      topChannelLabel: "#general",
      topChannelKind: "channel",
      topSender: "Knut",
      topLastSeq: 8,
      topUpdatedAt: teamStatus.channels[0].updatedAt,
      topAlertSeq: 0,
    });
    const rTeamBefore = cpTeam1.render({ ...teamOpts, working: true });
    assert.ok(rTeamBefore);
    assert.equal(rTeamBefore.row, "waving", "new Team Chat message triggers waving reaction on ChatPet");
    cpTeam2.render({ ...teamOpts, chatKey: "chat-team-2", paneId: "p-chat-team-2", working: true });
    await teamCx.flush();
    assert.equal(mockMod.execCalls.length, 1, "preview fetch deduplicates across all open ChatPet tabs");

    const rTeamAfter = cpTeam1.render({ ...teamOpts, working: true });
    assert.ok(rTeamAfter);
    assert.deepEqual(collectText(findById(rTeamAfter.el, "chat-pet-bubble-sender")), ["Knut · #general"]);
    assert.deepEqual(collectText(findById(rTeamAfter.el, "chat-pet-bubble-preview")), ["SECRET-CHATPET-CHANNEL-MSG"]);
    assert.equal(mockMod.execCalls.length, 1, "cached preview does not re-fetch on re-render");
    assert.equal(JSON.stringify([...mockMod.store.entries()]).includes("SECRET-CHATPET-CHANNEL-MSG"), false, "never leaks message body into shared state");

    // Clicking ChatPet while previewing Team Chat opens that channel via inapse-spaces.team-room-open
    mockMod.ran.length = 0;
    rTeamAfter.el.calls.find((c: any) => c[0] === "on_mouse_down" && c[1] === "left")[2]({ position: { x: 400, y: 600 } }, teamCx);
    rTeamAfter.el.calls.find((c: any) => c[0] === "on_window_mouse_up" && c[1] === "left")[2]({ position: { x: 400, y: 600 } }, teamCx);
    assert.equal(mockMod.store.get(petMod.TEAM_ROOM_CHANNEL_KEY), "general");
    assert.ok(mockMod.ran.includes("inapse-spaces.team-room-open"));

    // Docked Team Chat panel open to #general suppresses #general preview, while a DM in another channel still previews
    mockMod.setMockLayout({
      id: "root",
      type: "row",
      children: [{
        id: "panel",
        hidden: false,
        children: [{
          id: "panel-body",
          active: "team-chat",
          children: [{ id: "team-chat", type: "block", content: { mod: "inapse-spaces", props: { view: "team-panel" } } }],
        }],
      }],
    });
    const rSuppressed = cpTeam1.render({ ...teamOpts, working: true });
    assert.equal(findById(rSuppressed.el, "chat-pet-bubble-preview"), null);
    assert.deepEqual(collectText(findById(rSuppressed.el, "chat-pet-bubble")), ["thinking…"]);
    // Closing the docked panel restores the cached preview immediately without re-fetching
    const execCountWhileSuppressed = mockMod.execCalls.length;
    mockMod.setMockLayout(null);
    const rTeamRestored = cpTeam1.render({ ...teamOpts, working: true });
    assert.equal(mockMod.execCalls.length, execCountWhileSuppressed, "temporary docked-panel suppression keeps RAM preview cache warm");
    assert.deepEqual(collectText(findById(rTeamRestored.el, "chat-pet-bubble-preview")), ["SECRET-CHATPET-CHANNEL-MSG"]);
    // Re-open docked panel on #general: a DM in another channel still previews
    mockMod.setMockLayout({
      id: "root",
      type: "row",
      children: [{
        id: "panel",
        hidden: false,
        children: [{
          id: "panel-body",
          active: "team-chat",
          children: [{ id: "team-chat", type: "block", content: { mod: "inapse-spaces", props: { view: "team-panel" } } }],
        }],
      }],
    });
    mockMod.setExecImpl(async () => ({
      code: 0,
      stdout: JSON.stringify({
        ok: true,
        status: {
          connected: true,
          rev: 13,
          ownMachine: "cypherpunk",
          totalUnread: 2,
          totalMentions: 0,
          totalAttention: 1,
          openAsks: [],
          pendingAlerts: [],
          peers: [{ machine: "omac", displayName: "Knut" }],
          channels: [
            { id: "dm:cypherpunk:omac", kind: "dm", name: "Knut", dmMembers: ["cypherpunk", "omac"], unread: 1, attentionCount: 1, lastAuthor: "Knut", lastPreview: "SECRET-OTHER-DM", lastSeq: 8, updatedAt: 2200 },
            { id: "general", kind: "channel", name: "general", unread: 1, attentionCount: 0, lastAuthor: "Knut", lastPreview: "SECRET-CHATPET-CHANNEL-MSG", lastSeq: 5, updatedAt: 1000 },
          ],
        },
      }),
    }));
    const prevSummary = mockMod.store.get(petMod.TEAM_ROOM_SUMMARY_KEY);
    mockMod.store.set(petMod.TEAM_ROOM_SUMMARY_KEY, {
      connected: true, running: true, rev: 13, totalUnread: 2, totalMentions: 0, totalAttention: 1,
      openAsks: 0, pendingAlerts: 0, topChannelId: "dm:cypherpunk:omac", topChannelLabel: "Knut",
      topChannelKind: "dm", topSender: "Knut", topLastSeq: 8, topUpdatedAt: 2200, topAlertSeq: 0,
    });
    cpTeam1.render({ ...teamOpts, working: true });
    await teamCx.flush();
    const rOtherCh = cpTeam1.render({ ...teamOpts, working: true });
    assert.deepEqual(collectText(findById(rOtherCh.el, "chat-pet-bubble-sender")), ["Knut · DM"]);
    assert.deepEqual(collectText(findById(rOtherCh.el, "chat-pet-bubble-preview")), ["SECRET-OTHER-DM"]);
    mockMod.store.set(petMod.TEAM_ROOM_SUMMARY_KEY, prevSummary);
    mockMod.setExecImpl(async () => ({
      code: 0,
      stdout: JSON.stringify({
        ok: true,
        status: {
          connected: true,
          rev: 12,
          ownMachine: "cypherpunk",
          totalUnread: 1,
          totalMentions: 0,
          totalAttention: 0,
          openAsks: [],
          pendingAlerts: [],
          peers: [{ machine: "omac", displayName: "Knut" }],
          channels: [{
            id: "general",
            kind: "channel",
            name: "general",
            unread: 1,
            attentionCount: 0,
            lastAuthor: "Knut",
            lastPreview: "SECRET-CHATPET-CHANNEL-MSG",
            lastSeq: 5,
            updatedAt: 1000,
          }],
        },
      }),
    }));
    mockMod.setMockLayout(null);
    cpTeam1.render({ ...teamOpts, working: true });
    await teamCx.flush();

    // Idle in "working" mode: stays tucked while floating pet is enabled, wakes when floating pet is disabled
    const cpIdleTeam = new petMod.ChatPet();
    assert.equal(cpIdleTeam.render({ ...teamOpts, chatKey: "chat-team-idle", working: false }), null);
    mockMod.store.set(petMod.PET_SHARED, { ...mockMod.store.get(petMod.PET_SHARED), floating: false });
    const rIdleAwake = cpIdleTeam.render({ ...teamOpts, chatKey: "chat-team-idle", working: false });
    assert.ok(rIdleAwake, "idle working-mode ChatPet wakes for Team Chat preview when floating pet is disabled");
    assert.deepEqual(collectText(findById(rIdleAwake.el, "chat-pet-bubble-preview")), ["SECRET-CHATPET-CHANNEL-MSG"]);
    assert.equal(cpIdleTeam.anim.doneAt, null, "Team Chat waving must not trigger fake agent done state");
    assert.equal(cpIdleTeam.donePark, null, "Team Chat waving must not trigger donePark scurry");

    // Clearing unread restores normal agent bubble immediately
    mockMod.store.set(petMod.TEAM_ROOM_SUMMARY_KEY, { connected: true, running: true, rev: 13, totalUnread: 0, totalMentions: 0, totalAttention: 0, openAsks: 0, pendingAlerts: 0 });
    const rCleared = cpTeam1.render({ ...teamOpts, working: true });
    assert.equal(findById(rCleared.el, "chat-pet-bubble-preview"), null);
    assert.deepEqual(collectText(findById(rCleared.el, "chat-pet-bubble")), ["thinking…"]);

    // Auto-expiry: Team Chat bubbles disappear after TEAM_PREVIEW_DURATION_MS, tuck idle ChatPets back away,
    // ignore volatile rev bumps, skip >15m stale unseen messages, and pop up genuinely new messages!
    const realNow = Date.now;
    let fakeNow = 1_797_424_000_000;
    Date.now = () => fakeNow;
    try {
      petMod.resetTeamPreviewCacheForTests();
      mockMod.store.delete(petMod.PET_TEAM_SEEN_SHARED);
      mockMod.execCalls.length = 0;
      const expStatus = {
        rev: 40,
        connected: true,
        machine: "cypherpunk",
        displayName: "Noc",
        channels: [{
          id: "general",
          kind: "channel",
          name: "general",
          lastSeq: 50,
          readSeq: 49,
          updatedAt: fakeNow,
          unread: 1,
          unreadMentions: 0,
          attentionCount: 0,
          notifyLevel: "all",
          lastPreview: "Quick heads up in general",
          lastAuthor: "Box",
        }],
        peers: [{ clientId: "p1", machine: "box", client: "herdr", displayName: "Box", status: "online", connectedAt: fakeNow }],
        openAsks: [],
        pendingAlerts: [],
        totalUnread: 1,
        totalMentions: 0,
        totalAttention: 0,
      };
      mockMod.setExecImpl(async () => ({
        code: 0,
        stdout: JSON.stringify({ ok: true, running: true, status: expStatus }),
        stderr: "",
      }));
      const expSummary = {
        connected: true, running: true, rev: 40, totalUnread: 1, totalMentions: 0, totalAttention: 0,
        openAsks: 0, pendingAlerts: 0, topChannelId: "general", topChannelLabel: "#general",
        topChannelKind: "channel", topSender: "Box", topLastSeq: 50, topUpdatedAt: fakeNow, topAlertSeq: 0,
      };
      mockMod.store.set(petMod.TEAM_ROOM_SUMMARY_KEY, expSummary);

      const cpExp = new petMod.ChatPet();
      const cpExpIdle = new petMod.ChatPet();
      cpExp.render({ ...teamOpts, chatKey: "chat-exp", paneId: "p-chat-exp", working: true });
      await teamCx.flush();
      const rShowing = cpExp.render({ ...teamOpts, chatKey: "chat-exp", paneId: "p-chat-exp", working: true });
      assert.ok(rShowing);
      assert.deepEqual(collectText(findById(rShowing.el, "chat-pet-bubble-preview")), ["Quick heads up in general"]);
      assert.equal(mockMod.execCalls.length, 1);
      assert.ok(cpExpIdle.render({ ...teamOpts, chatKey: "chat-exp-idle", paneId: "p-chat-exp-idle", working: false }), "idle pet wakes while window is active");

      // Volatile rev bump does NOT trigger another exec or extend the timer
      mockMod.store.set(petMod.TEAM_ROOM_SUMMARY_KEY, { ...expSummary, rev: 44 });
      fakeNow += 5_000;
      cpExp.render({ ...teamOpts, chatKey: "chat-exp", paneId: "p-chat-exp", working: true });
      await teamCx.flush();
      assert.equal(mockMod.execCalls.length, 1, "volatile rev bump reuses cached preview without spawning exec");

      // Once 12s elapse, working ChatPet returns to thinking…, idle ChatPet tucks away, and new tabs do not resurrect it
      fakeNow += petMod.TEAM_PREVIEW_DURATION_MS;
      const rExpired = cpExp.render({ ...teamOpts, chatKey: "chat-exp", paneId: "p-chat-exp", working: true });
      assert.ok(rExpired);
      assert.equal(findById(rExpired.el, "chat-pet-bubble-preview"), null);
      assert.deepEqual(collectText(findById(rExpired.el, "chat-pet-bubble")), ["thinking…"]);
      assert.equal(cpExpIdle.render({ ...teamOpts, chatKey: "chat-exp-idle", paneId: "p-chat-exp-idle", working: false }), null, "idle working-mode ChatPet tucks back away once Team Chat preview expires");

      const cpNewTab = new petMod.ChatPet();
      const rNewTab = cpNewTab.render({ ...teamOpts, chatKey: "chat-exp-new", paneId: "p-chat-exp-new", working: true });
      assert.ok(rNewTab);
      assert.equal(findById(rNewTab.el, "chat-pet-bubble-preview"), null, "newly opened tab honors shared herdr.pet.teamSeen expiry");

      // Unseen message older than TEAM_PREVIEW_STALE_AGE_MS never pops up
      mockMod.store.set(petMod.TEAM_ROOM_SUMMARY_KEY, {
        ...expSummary,
        rev: 45,
        topLastSeq: 51,
        topUpdatedAt: fakeNow - petMod.TEAM_PREVIEW_STALE_AGE_MS - 5_000,
      });
      const rStale = cpExp.render({ ...teamOpts, chatKey: "chat-exp", paneId: "p-chat-exp", working: true });
      assert.equal(findById(rStale!.el, "chat-pet-bubble-preview"), null, "stale unseen Team Chat messages do not pop up");

      // Brand-new message (fresh timestamp + higher lastSeq) pops up again
      const freshStatus = {
        ...expStatus,
        rev: 46,
        totalUnread: 2,
        channels: [{ ...expStatus.channels[0], lastSeq: 52, updatedAt: fakeNow, unread: 2, lastPreview: "Follow-up message!" }],
      };
      mockMod.setExecImpl(async () => ({
        code: 0,
        stdout: JSON.stringify({ ok: true, running: true, status: freshStatus }),
        stderr: "",
      }));
      mockMod.store.set(petMod.TEAM_ROOM_SUMMARY_KEY, {
        ...expSummary,
        rev: 46,
        totalUnread: 2,
        topLastSeq: 52,
        topUpdatedAt: fakeNow,
      });
      cpExp.render({ ...teamOpts, chatKey: "chat-exp", paneId: "p-chat-exp", working: true });
      await teamCx.flush();
      const rNextMsg = cpExp.render({ ...teamOpts, chatKey: "chat-exp", paneId: "p-chat-exp", working: true });
      assert.deepEqual(collectText(findById(rNextMsg!.el, "chat-pet-bubble-preview")), ["Follow-up message!"]);
    } finally {
      Date.now = realNow;
    }

    mockMod.store.delete(petMod.PET_TEAM_SEEN_SHARED);
    mockMod.store.delete(petMod.TEAM_ROOM_SUMMARY_KEY);
    mockMod.setExecImpl(null);

    // 17. Jarvis done jump-up onto user message bubble (narrow pop-out / no side margin):
    //     - resolveChatPetHeight honors cfg.jarvisSize independently of cfg.size
    //     - resolveDoneUserBubblePerch computes exact perch above reply (and Recap), clamps tall replies,
    //       skips short 1-turn chats where composer is already clear, skips non-bubble reports/system cards,
    //       and returns null when scrolled past the user bubble
    //     - resolveChatDoneSpot prefers side margins when wide, jumps to "user-bubble" for Jarvis when narrow,
    //       and leaves non-Jarvis pets unchanged ("right-corner")
    //     - ChatPet animates parabolic jump up, rides up when Recap card arrives, tucks "done!" bubble left,
    //       stays perched after settling to idle, returns to composer on next turn, and cold-opens cleanly perched
    const echo = { id: "jarvis-echo", label: "Echo", cacheBase: "data/inapse-spaces/pets/jarvis-echo", cellW: 192, cellH: 208, hasGaze: true, ready: true };
    assert.equal(petMod.resolveChatPetHeight({ size: 148, jarvisSize: 300 }, echo, true), 124);
    assert.equal(petMod.resolveChatPetHeight({ size: 120, jarvisSize: 300 }, fox, false), 86);

    // The pinned Jarvis chat has his own pet inside Herdr too, over the crew and over random pets; no other chat does.
    {
      const pi = { ...echo, id: "pagoda-pi", label: "Ink Pagoda Pi", cacheBase: "data/inapse-spaces/pets/pagoda-pi" };
      const crewCfg = { enabled: true, chatView: "always", active: fox, crew: { pi: "pagoda-pi" }, pets: { [fox.id]: fox, "pagoda-pi": pi }, jarvisPet: echo };
      const pick = (cfg: any, opts: any = {}) => petMod.resolveChatPetAsset(cfg, { providerId: "pi", chatKey: "c-1", ...opts })?.id;
      assert.equal(pick(crewCfg), "pagoda-pi");
      assert.equal(pick(crewCfg, { jarvis: true }), "jarvis-echo");
      assert.equal(pick({ ...crewCfg, randomPerTab: true }, { jarvis: true }), "jarvis-echo");
      assert.notEqual(pick(crewCfg, { jarvis: true, slotIndex: 1 }), "jarvis-echo", "his helpers are other pets");
      assert.equal(pick({ ...crewCfg, jarvisPet: undefined }, { jarvis: true }), "pagoda-pi", "without his pet: the crew's");
      mockMod.store.set(petMod.PET_SHARED, crewCfg);
      const drawn = (opts: any) => JSON.stringify(new petMod.ChatPet().render({ ...baseOpts, providerId: "pi", provider: "Pi", ...opts })?.el?.calls);
      assert.match(drawn({ jarvisChat: true, isJarvis: true }), /pets\/jarvis-echo\//);
      assert.doesNotMatch(drawn({ jarvisChat: true, isJarvis: true }), /pets\/pagoda-pi\//);
      assert.match(drawn({}), /pets\/pagoda-pi\//);
    }

    const makeRows = (specs: Array<{ id: string; kind: string; itemKind?: string; gap?: number; h: number; report?: boolean }>) =>
      specs.map((sp) => (sp.kind === "item"
        ? { id: sp.id, kind: "item", item: { id: sp.id, kind: sp.itemKind ?? "assistant", from: sp.report ? "t9" : null }, gap: sp.gap ?? 0, estH: sp.h }
        : { id: sp.id, kind: sp.kind, gap: sp.gap ?? 0, estH: sp.h }));

    const isBubble = (r: any) => r?.kind === "item" && r.item?.kind === "user" && !r.item?.from;

    // Multi-turn sticky conversation in 720×820 Jarvis pop-out (viewH=659, petHeight=216)
    const multiRows = makeRows([
      { id: "u1", kind: "item", itemKind: "user", gap: 8, h: 64 },
      { id: "a1", kind: "item", itemKind: "assistant", gap: 16, h: 1456 },
      { id: "u2", kind: "item", itemKind: "user", gap: 28, h: 84 }, // off=1520, bubble top=1548
      { id: "a2", kind: "item", itemKind: "assistant", gap: 16, h: 196 }, // total=1800 -> dist from bottom=252
    ]);
    const perchNormal = petMod.resolveDoneUserBubblePerch({
      rows: multiRows,
      rowHeight: (r: any) => r.estH,
      viewH: 659,
      top: 1141,
      sticky: true,
      hasOlder: false,
      petHeight: 216,
      bottomGap: 20,
      isUserBubble: isBubble,
    });
    assert.ok(perchNormal);
    assert.equal(perchNormal.rowId, "u2");
    assert.equal(perchNormal.y, -272); // -(20 + (1800 - 1548))
    assert.equal(perchNormal.clampedTop, false);

    // Recap card (+180px) inserted below reply shifts the user bubble perch higher automatically
    const withRecapRows = [...multiRows, { id: "recap-footer-expanded", kind: "recap", gap: 14, estH: 180 }];
    const perchWithRecap = petMod.resolveDoneUserBubblePerch({
      rows: withRecapRows,
      rowHeight: (r: any) => r.estH,
      viewH: 659,
      top: 1321,
      sticky: true,
      hasOlder: false,
      petHeight: 216,
      bottomGap: 20,
      isUserBubble: isBubble,
    });
    assert.ok(perchWithRecap);
    assert.equal(perchWithRecap.rowId, "u2");
    assert.equal(perchWithRecap.y, -452); // -(20 + (1980 - 1548))
    assert.equal(perchWithRecap.clampedTop, false);

    // Very tall reply pushing user bubble near/above top clamps cleanly inside timeline viewport
    const longReplyRows = makeRows([
      { id: "u1", kind: "item", itemKind: "user", gap: 28, h: 84 },
      { id: "a1", kind: "item", itemKind: "assistant", gap: 16, h: 720 },
    ]);
    const perchClamped = petMod.resolveDoneUserBubblePerch({
      rows: longReplyRows,
      rowHeight: (r: any) => r.estH,
      viewH: 659,
      top: 145,
      sticky: true,
      hasOlder: false,
      petHeight: 216,
      bottomGap: 20,
      isUserBubble: isBubble,
    });
    assert.ok(perchClamped);
    assert.equal(perchClamped.clampedTop, true);
    assert.equal(perchClamped.y, -457); // -(659 + 20 - 216 - 6)

    // Short 1-turn chat pinned at top where composer perch doesn't touch reply returns null
    const shortOneTurn = makeRows([
      { id: "u1", kind: "item", itemKind: "user", gap: 8, h: 56 },
      { id: "a1", kind: "item", itemKind: "assistant", gap: 16, h: 96 },
    ]);
    assert.equal(
      petMod.resolveDoneUserBubblePerch({
        rows: shortOneTurn,
        rowHeight: (r: any) => r.estH,
        viewH: 659,
        top: 0,
        sticky: true,
        hasOlder: false,
        petHeight: 216,
        bottomGap: 20,
        isUserBubble: isBubble,
      }),
      null,
    );

    // Skips `hc send` report cards to find the actual user message bubble above them
    const reportRows = makeRows([
      { id: "u1", kind: "item", itemKind: "user", gap: 8, h: 64 },
      { id: "a1", kind: "item", itemKind: "assistant", gap: 16, h: 900 },
      { id: "u2", kind: "item", itemKind: "user", gap: 28, h: 84 },
      { id: "rep1", kind: "item", itemKind: "user", gap: 16, h: 80, report: true },
      { id: "a2", kind: "item", itemKind: "assistant", gap: 16, h: 100 },
    ]);
    const perchOverReport = petMod.resolveDoneUserBubblePerch({
      rows: reportRows,
      rowHeight: (r: any) => r.estH,
      viewH: 659,
      top: 569,
      sticky: true,
      hasOlder: false,
      petHeight: 216,
      bottomGap: 20,
      isUserBubble: isBubble,
    });
    assert.equal(perchOverReport?.rowId, "u2");

    // Trailing user bubble with no reply after it returns null
    const noReplyRows = makeRows([
      { id: "u1", kind: "item", itemKind: "user", gap: 8, h: 64 },
      { id: "act", kind: "activity", gap: 8, h: 38 },
    ]);
    assert.equal(
      petMod.resolveDoneUserBubblePerch({
        rows: noReplyRows,
        rowHeight: (r: any) => r.estH,
        viewH: 659,
        top: 0,
        sticky: true,
        hasOlder: false,
        petHeight: 216,
        bottomGap: 20,
        isUserBubble: isBubble,
      }),
      null,
    );

    // Scrolled way up so the latest user bubble is below the visible viewport returns null
    assert.equal(
      petMod.resolveDoneUserBubblePerch({
        rows: multiRows,
        rowHeight: (r: any) => r.estH,
        viewH: 659,
        top: 0,
        sticky: false,
        hasOlder: false,
        petHeight: 216,
        bottomGap: 20,
        isUserBubble: isBubble,
      }),
      null,
    );

    // resolveChatDoneSpot: Jarvis jumps to user-bubble when narrow, uses side margin when wide; non-Jarvis stays right-corner
    const jarvisNarrowSpot = petMod.resolveChatDoneSpot({
      paneW: 720,
      colOuterW: 720,
      colPad: 24,
      width: 199,
      floorY: 100,
      isJarvis: true,
      userBubblePerch: perchNormal,
    });
    assert.equal(jarvisNarrowSpot.zone, "user-bubble");
    assert.equal(jarvisNarrowSpot.y, -272);
    assert.equal(jarvisNarrowSpot.x, 720 - 24 - 199 - 4);

    const jarvisWideSpot = petMod.resolveChatDoneSpot({
      paneW: 1400,
      colOuterW: 800,
      colPad: 24,
      width: 199,
      floorY: 100,
      isJarvis: true,
      userBubblePerch: perchNormal,
    });
    assert.equal(jarvisWideSpot.zone, "right-margin");
    assert.equal(jarvisWideSpot.y, 100);

    const nonJarvisNarrowSpot = petMod.resolveChatDoneSpot({
      paneW: 720,
      colOuterW: 720,
      colPad: 24,
      width: 80,
      floorY: 100,
      isJarvis: false,
      userBubblePerch: perchNormal,
    });
    assert.equal(nonJarvisNarrowSpot.zone, "right-corner");
    assert.equal(nonJarvisNarrowSpot.y, 0);

    // End-to-end ChatPet lifecycle for Jarvis in 720×820 pop-out
    const realNowJarvis = Date.now;
    let jNow = 1_798_100_000_000;
    Date.now = () => jNow;
    try {
      mockMod.store.set(petMod.PET_SHARED, {
        enabled: true,
        chatView: "always",
        floating: false,
        roam: true,
        bubbles: true,
        bubbleScale: 1.5,
        swarmParty: true,
        size: 148,
        jarvisSize: 300,
        speed: 1,
        transitions: true,
        active: echo,
        pets: { "jarvis-echo": echo },
      });

      const jarvisOpts = {
        ...baseOpts,
        providerId: "pi",
        provider: "Pi",
        chatKey: "jarvis-chat",
        paneId: "p-jarvis",
        isJarvis: true,
        colW: 672,
        colOuterW: 720,
        colPad: 24,
        paneW: 720,
        paneH: 790,
        bottomH: 105,
        userBubblePerch: perchNormal,
      };

      const cpJarvis = new petMod.ChatPet();
      const rWork = cpJarvis.render({ ...jarvisOpts, working: true });
      assert.ok(rWork);
      assert.equal(rWork.spriteHeight, 124);
      assert.equal(rWork.offsetY, 0);
      assert.equal(rWork.doneZone, null);

      // Turn finishes -> launches parabolic jump UP to user message bubble
      jNow += 100;
      const rJumpStart = cpJarvis.render({ ...jarvisOpts, working: false });
      assert.ok(rJumpStart);
      assert.equal(rJumpStart.state, "done");
      assert.equal(rJumpStart.doneZone, "user-bubble");
      assert.equal(rJumpStart.row, "jumping");
      assert.equal(findById(rJumpStart.el, "chat-pet-bubble"), null, "done bubble waits until jump lands");

      // Mid-jump frame rises smoothly above the composer (y < 0)
      jNow += 180;
      const rJumpMid = cpJarvis.render({ ...jarvisOpts, working: false });
      assert.ok(rJumpMid);
      assert.equal(rJumpMid.row, "jumping");
      assert.ok(rJumpMid.offsetY < -80, `expected mid-jump offsetY < -80, got ${rJumpMid.offsetY}`);

      // Jump completes -> lands squarely on the user message bubble with "done!" bubble tucked left
      jNow += 450;
      const rLanded = cpJarvis.render({ ...jarvisOpts, working: false });
      assert.ok(rLanded);
      assert.equal(cpJarvis.donePark?.settled, true);
      assert.equal(rLanded.doneZone, "user-bubble");
      assert.equal(rLanded.offsetY, -272);
      assert.equal(rLanded.row, "review");
      assert.equal(rLanded.bubbleSide, "left");
      assert.ok(findById(rLanded.el, "chat-pet-bubble"), "done bubble appears once perched on user bubble");

      // Recap card arrives and pushes user bubble higher -> Echo rides up with the bubble automatically
      jNow += 1200;
      const rAfterRecap = cpJarvis.render({ ...jarvisOpts, working: false, userBubblePerch: perchWithRecap });
      assert.ok(rAfterRecap);
      assert.equal(rAfterRecap.offsetY, -452);
      assert.equal(rAfterRecap.doneZone, "user-bubble");

      // Settling from done -> idle after 90s keeps Echo perched on the user bubble
      jNow += 100_000;
      const rIdlePerched = cpJarvis.render({ ...jarvisOpts, working: false, userBubblePerch: perchWithRecap });
      assert.ok(rIdlePerched);
      assert.equal(rIdlePerched.state, "idle");
      assert.equal(rIdlePerched.offsetY, -452);

      // Starting a new turn brings Echo back down onto the composer box
      jNow += 500;
      const rNextWork = cpJarvis.render({ ...jarvisOpts, working: true, userBubblePerch: perchWithRecap });
      assert.ok(rNextWork);
      assert.equal(rNextWork.offsetY, 0);
      assert.equal(rNextWork.doneZone, null);

      // Cold-open idle Jarvis window with an existing reply starts immediately perched on the user bubble (no mid-air jump)
      const cpCold = new petMod.ChatPet();
      const rCold = cpCold.render({ ...jarvisOpts, chatKey: "jarvis-cold", working: false, userBubblePerch: perchNormal });
      assert.ok(rCold);
      assert.equal(rCold.state, "idle");
      // The frame's outer 1px ring is clipped: enlarged, its last pixel row blends in the image packed beside it in GPUI's atlas
      const clips: any[] = [];
      const walk = (n: any) => {
        for (const c of n?.calls ?? []) {
          if (c[0] === "child" && c[1]?.kind === "image" && n.calls.some((k: any) => k[0] === "overflow_hidden")) clips.push([n, c[1]]);
          for (const v of c.slice(1).flat()) if (v?.calls) walk(v);
        }
      };
      walk(rCold.el);
      const arg = (node: any, name: string) => node.calls.find((c: any) => c[0] === name)?.[1];
      assert.equal(clips.length, 1);
      const [clip, img] = clips[0];
      assert.deepEqual([arg(clip, "top"), arg(clip, "left"), arg(img, "top"), arg(img, "left")], [1, 1, -1, -1]);
      assert.deepEqual([arg(clip, "w"), arg(clip, "h")], [arg(img, "w") - 2, arg(img, "h") - 2]);
      assert.equal(rCold.doneZone, "user-bubble");
      assert.equal(rCold.offsetY, -272);
      assert.equal(cpCold.donePark?.settled, true);
    } finally {
      Date.now = realNowJarvis;
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
