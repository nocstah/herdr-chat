// Top-edge drag resize for the Ctrl+O live activity drawer (#activity-drawer / #activity-resize-handle).
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

function makeChromeHarness(initialZoom = 1) {
  const gpuiKitSrc = `
    export class View {}
    function node(tag) {
      const n = { tag, kids: [], calls: [], handlers: {}, idVal: null, mouseDown: new Map(), winMouseUp: new Map() };
      const p = new Proxy(n, {
        get(t, prop) {
          if (prop in t) return t[prop];
          if (prop === "id") return (v) => { t.idVal = v; t.calls.push(["id", [v]]); return p; };
          if (prop === "child") return (c) => { if (c != null) t.kids.push(c); return p; };
          if (prop === "children") return (cs) => { for (const c of cs ?? []) if (c != null) t.kids.push(c); return p; };
          if (prop === "when") return (on, fn) => (on ? fn(p) : p);
          if (prop === "hover") return (fn) => { fn(node("hover")); t.calls.push(["hover", []]); return p; };
          if (prop === "on_mouse_down") return (btn, fn) => { t.mouseDown.set(btn, fn); t.calls.push(["on_mouse_down", [btn, fn]]); return p; };
          if (prop === "on_window_mouse_up") return (btn, fn) => { t.winMouseUp.set(btn, fn); t.calls.push(["on_window_mouse_up", [btn, fn]]); return p; };
          if (typeof prop === "string" && prop.startsWith("on_")) return (...a) => { t.handlers[prop] = a.at(-1); t.calls.push([prop, a]); return p; };
          return (...a) => { t.calls.push([prop, a]); return p; };
        },
      });
      return p;
    }
    export const div = () => node("div");
    export const image = () => node("image");
    export const svg = () => node("svg");
  `;
  const gpuiBaseSrc = `
    import { div } from "gpui-kit";
    export const v_flex = () => div();
    export const h_flex = () => div();
    export const Popover = { new: () => div() };
    export const Scrollbar = { horizontal: () => div(), vertical: () => div() };
    export const TextView = { markdown: (...a) => { const n = div(); n.calls.push(["TextView.markdown", a]); return n; } };
  `;
  const herdrSrc = `
    export const appHome = () => "/tmp/herdr-test-home";
    export const readTextFile = async () => null;
    export const settings = () => ({ zoom: globalThis.__TEST_ACT_ZOOM__ ?? 1 });
    export const theme = () => ({
      foreground: "#ffffff", muted: "#aaaaaa", dim: "#777777", border: "#333333",
      background: "#111111", surface: "#181818", raised: "#202020", hover: "#2a2a2a",
      accent: "#88aaff", ansi1: "#ff5555", ansi2: "#55ff55", ansi4: "#5599ff",
      blocked: "#ffaa00", working: "#88aaff",
    });
  `;
  (globalThis as any).__TEST_ACT_ZOOM__ = initialZoom;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "gpui-kit" || specifier === "gpui-base" || specifier === "herdr") {
        return { url: "act-mock:" + specifier, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "act-mock:gpui-kit") return { format: "module", source: gpuiKitSrc, shortCircuit: true };
      if (url === "act-mock:gpui-base") return { format: "module", source: gpuiBaseSrc, shortCircuit: true };
      if (url === "act-mock:herdr") return { format: "module", source: herdrSrc, shortCircuit: true };
      return nextLoad(url, context);
    },
  });
  return {
    setZoom(z: number) { (globalThis as any).__TEST_ACT_ZOOM__ = z; },
    deregister() {
      hooks.deregister();
      delete (globalThis as any).__TEST_ACT_ZOOM__;
    },
  };
}

function findNodes(root: any, pred: (n: any) => boolean, out: any[] = []): any[] {
  if (!root || typeof root !== "object") return out;
  if (pred(root)) out.push(root);
  for (const k of root.kids ?? []) findNodes(k, pred, out);
  return out;
}

function findById(root: any, id: string): any {
  return findNodes(root, (n) => n.idVal === id)[0] ?? null;
}

function callArg(node: any, name: string): any {
  const hit = (node?.calls ?? []).find((c: any[]) => c[0] === name);
  return hit ? hit[1][0] : undefined;
}

function hasCall(node: any, name: string): boolean {
  return (node?.calls ?? []).some((c: any[]) => c[0] === name);
}

const THEME = {
  foreground: "#ffffff", muted: "#aaaaaa", dim: "#777777", border: "#333333",
  background: "#111111", surface: "#181818", raised: "#202020", hover: "#2a2a2a",
  accent: "#88aaff", ansi1: "#ff5555", ansi2: "#55ff55", ansi4: "#5599ff",
  blocked: "#ffaa00", working: "#88aaff",
};

test("activityHeightMax, clampActivityHeight, and resolveActivityDrawerHeight compute bounded auto-fit and fixed heights", async () => {
  const h = makeChromeHarness(1);
  try {
    const mod: any = await import(new URL("../../herdr-app/mods/chat/chrome.js", import.meta.url).href + `?t=${Date.now()}a`);
    const { ACTIVITY_HEIGHT_DEFAULT, ACTIVITY_HEIGHT_MIN, ACTIVITY_HEIGHT_MAX_FALLBACK, activityHeightMax, clampActivityHeight, resolveActivityDrawerHeight } = mod;

    assert.equal(activityHeightMax({ paneH: 0 }), ACTIVITY_HEIGHT_MAX_FALLBACK);
    // 1000px pane with 160px other bottom chrome -> min(1000 - 160 - 110, 750) = 730
    assert.equal(activityHeightMax({ paneH: 1000, otherBottomH: 160 }), 730);
    // Small split pane (340px) still keeps at least ACTIVITY_HEIGHT_MIN
    assert.equal(activityHeightMax({ paneH: 340, otherBottomH: 180 }), 50);
    assert.equal(activityHeightMax({ paneH: 250, otherBottomH: 180 }), ACTIVITY_HEIGHT_MIN);

    assert.equal(clampActivityHeight(null, { paneH: 900 }), null);
    assert.equal(clampActivityHeight(20, { paneH: 900 }), ACTIVITY_HEIGHT_MIN);
    assert.equal(clampActivityHeight(9999, { paneH: 900, otherBottomH: 160 }), 630);

    // Default: auto-fit max_h(240)
    assert.deepEqual(resolveActivityDrawerHeight({ paneH: 900, otherBottomH: 160 }), {
      mode: "max", height: ACTIVITY_HEIGHT_DEFAULT, maxH: 630, isCustom: false,
    });
    // Saved preference in a fresh tab: auto-fit max_h up to saved height
    assert.deepEqual(resolveActivityDrawerHeight({ prefHeight: 420, paneH: 900, otherBottomH: 160 }), {
      mode: "max", height: 420, maxH: 630, isCustom: true,
    });
    // Pinned height in current tab: fixed height clamped to shrinking pane
    assert.deepEqual(resolveActivityDrawerHeight({ pinnedHeight: 420, paneH: 500, otherBottomH: 160 }), {
      mode: "fixed", height: 230, maxH: 230, isCustom: true,
    });
    // Active drag takes precedence over pinned/pref heights
    assert.deepEqual(resolveActivityDrawerHeight({
      resize: { moved: true, height: 350, minH: 48 },
      pinnedHeight: 200,
      paneH: 900,
      otherBottomH: 160,
    }), {
      mode: "fixed", height: 350, maxH: 630, isCustom: true,
    });
  } finally {
    h.deregister();
  }
});

test("activityDrawer top handle drags up and down with zoom scaling, follows bottom, handles outside release, and double-click resets", async () => {
  const h = makeChromeHarness(1.25);
  try {
    const mod: any = await import(new URL("../../herdr-app/mods/chat/chrome.js", import.meta.url).href + `?t=${Date.now()}b`);
    const { activityDrawer, ACTIVITY_HEIGHT_DEFAULT, ACTIVITY_HEIGHT_MIN } = mod;

    const entries = Array.from({ length: 45 }, (_, i) => ({
      ts: 1_700_000_000_000 + i * 1000,
      kind: "tool",
      text: `Read src/file-${i}.ts`,
    }));

    const scrollCalls: number[] = [];
    const committed: number[] = [];
    let resets = 0;
    let notifies = 0;
    const cx = {
      notify() { notifies++; },
      stop_propagation() { stopped++; },
    };
    let stopped = 0;

    const view: any = {
      supportsActivity: () => true,
      activityOpen: true,
      activityFollow: true,
      activityPointerDown: false,
      activityHeight: null,
      activityMeasuredH: 0,
      activityResize: null,
      activityResizeHover: false,
      height: 1000 * 1.25, // 1000 logical px
      bottomH: 400 * 1.25, // 400 logical px (240 log + 160 chrome)
      prefs: { activityHeight: null },
      activityScroll: { scroll_to_item(idx: number) { scrollCalls.push(idx); } },
      store: { working: () => false, items: [] },
      setActivityHeight(val: number) { view.activityHeight = val; committed.push(val); },
      resetActivityHeight() { view.activityHeight = null; view.prefs.activityHeight = null; resets++; },
    };

    const render = () => activityDrawer(view, { activityLog: entries, phase: "idle" }, THEME, entries);

    // 1. Idle state: default max_h(240), cursor_ns_resize on top handle, ZERO on_window_mouse_move listener.
    const idleTree = render();
    const handle0 = findById(idleTree, "activity-resize-handle");
    const log0 = findById(idleTree, "activity-log");
    assert.ok(handle0, "expected #activity-resize-handle at top of activity drawer");
    assert.equal(idleTree.kids[0].idVal, "activity-resize-handle", "resize handle sits at the top of #activity-drawer");
    assert.equal(hasCall(handle0, "cursor_ns_resize"), true);
    assert.equal(handle0.handlers.on_window_mouse_move, undefined, "idle handle must not attach on_window_mouse_move");
    assert.equal(typeof handle0.winMouseUp.get("left"), "function", "window mouse-up always attached so sub-frame clicks never stick");
    assert.equal(callArg(log0, "max_h"), ACTIVITY_HEIGHT_DEFAULT);

    // Simulate GPUI reporting initial measured height of #activity-log at zoom 1.25 (240 logical px -> 300 zoomed px).
    log0.handlers.on_size_change({ width: 800, height: 300 });
    assert.equal(view.activityMeasuredH, 240);

    // 2. Press top handle and drag UP by 200 zoomed px (= 160 logical px) -> height grows 240 -> 400.
    handle0.mouseDown.get("left")({ position: { x: 300, y: 500 }, click_count: 1 }, cx);
    assert.equal(stopped, 1, "mouse down on handle must stop propagation");
    assert.ok(view.activityResize);
    assert.equal(view.activityResize.startH, 240);

    const draggingTree1 = render();
    const handle1 = findById(draggingTree1, "activity-resize-handle");
    assert.equal(typeof handle1.handlers.on_window_mouse_move, "function", "active drag attaches on_window_mouse_move");

    handle1.handlers.on_window_mouse_move({ position: { x: 300, y: 300 }, pressed_button: "left", modifiers: {} }, cx);
    assert.equal(view.activityResize.moved, true);
    assert.equal(view.activityResize.height, 400);
    assert.equal(scrollCalls.at(-1), entries.length - 1, "follow-bottom keeps newest entry visible while resizing");

    // Re-render at 400px: wrapper has fixed h(400), log has flex_1 + min_h(0), and more TextView.markdown rows mount for the taller viewport.
    const draggingTree2 = render();
    const scrollWrap = draggingTree2.kids[1];
    const log2 = findById(draggingTree2, "activity-log");
    assert.equal(callArg(scrollWrap, "h"), 400);
    assert.equal(hasCall(log2, "flex_1"), true);
    assert.equal(callArg(log2, "max_h"), undefined);
    const mdCountTall = findNodes(draggingTree2, (n) => hasCall(n, "TextView.markdown")).length;
    assert.ok(mdCountTall > 20, `expected >20 markdown rows for 400px viewport, got ${mdCountTall}`);

    // 3. Drag DOWN by 400 zoomed px (= 320 logical px below start -> 240 - 320 = -80 -> clamped to ACTIVITY_HEIGHT_MIN).
    const handle2 = findById(draggingTree2, "activity-resize-handle");
    handle2.handlers.on_window_mouse_move({ position: { x: 300, y: 900 }, pressed_button: "left", modifiers: {} }, cx);
    assert.equal(view.activityResize.height, ACTIVITY_HEIGHT_MIN);

    // Drag back UP to 360 logical px (dy = -120 logical = -150 zoomed -> y = 350) and release left button.
    handle2.handlers.on_window_mouse_move({ position: { x: 300, y: 350 }, pressed_button: "left", modifiers: {} }, cx);
    assert.equal(view.activityResize.height, 360);
    handle2.winMouseUp.get("left")({ position: { x: 300, y: 350 } }, cx);
    assert.equal(view.activityResize, null);
    assert.equal(view.activityHeight, 360);
    assert.deepEqual(committed, [360]);

    // 4. Outside-window mouse release (modifiers present, pressed_button undefined) finishes drag cleanly.
    const postTree = render();
    const handle3 = findById(postTree, "activity-resize-handle");
    assert.equal(handle3.handlers.on_window_mouse_move, undefined, "on_window_mouse_move detached after release");
    view.activityFollow = false;
    const scrollsBefore = scrollCalls.length;
    handle3.mouseDown.get("left")({ position: { x: 300, y: 400 }, click_count: 1 }, cx);
    const dragOutTree = render();
    const handleOut = findById(dragOutTree, "activity-resize-handle");
    handleOut.handlers.on_window_mouse_move({ position: { x: 300, y: 350 }, pressed_button: "left", modifiers: {} }, cx);
    assert.equal(view.activityResize.height, 400);
    assert.equal(scrollCalls.length, scrollsBefore, "must not force scroll-to-bottom when user scrolled up");
    handleOut.handlers.on_window_mouse_move({ position: { x: 300, y: 350 }, modifiers: {} }, cx);
    assert.equal(view.activityResize, null, "outside-window release clears active drag");
    assert.equal(view.activityHeight, 400);

    // 5. Double-click on top handle resets back to default auto-fit.
    const resetTree = render();
    const handleReset = findById(resetTree, "activity-resize-handle");
    handleReset.mouseDown.get("left")({ position: { x: 300, y: 400 }, click_count: 2 }, cx);
    assert.equal(resets, 1);
    assert.equal(view.activityHeight, null);
    assert.equal(view.activityResize, null);
    const backToDefault = render();
    assert.equal(callArg(findById(backToDefault, "activity-log"), "max_h"), ACTIVITY_HEIGHT_DEFAULT);

    // 6. Short 1-line auto-fit box (measured 32px < ACTIVITY_HEIGHT_MIN): dragging DOWN does not jump upward; dragging UP grows 1:1.
    view.activityMeasuredH = 32;
    const shortTree = render();
    const shortHandle = findById(shortTree, "activity-resize-handle");
    shortHandle.mouseDown.get("left")({ position: { x: 300, y: 600 }, click_count: 1 }, cx);
    const shortDragTree = render();
    const shortMove = findById(shortDragTree, "activity-resize-handle").handlers.on_window_mouse_move;
    shortMove({ position: { x: 300, y: 625 }, pressed_button: "left", modifiers: {} }, cx);
    assert.equal(view.activityResize.moved, false, "dragging downward on a 1-line box must not snap taller");
    assert.equal(view.activityResize.height, 32);
    shortMove({ position: { x: 300, y: 500 }, pressed_button: "left", modifiers: {} }, cx);
    assert.equal(view.activityResize.moved, true);
    assert.equal(view.activityResize.height, 112, "dragging UP 100 zoomed px (80 logical px) from 32px grows cleanly to 112px");
    findById(shortDragTree, "activity-resize-handle").winMouseUp.get("left")({}, cx);
    assert.equal(view.activityHeight, 112);
    assert.ok(notifies > 0);
  } finally {
    h.deregister();
  }
});

test("HerdrChat persists dragged activity height in localStorage, keeps it across Ctrl+O toggles, and cancels drag on Esc", async () => {
  const gpuiKitSrc = `
    function makeNode(tag) {
      const node = { _tag: tag, _id: null, _children: [], _calls: [], _mouseDown: new Map(), _winMouseUp: new Map(), _winMouseMove: null, _sizeChange: null };
      const proxy = new Proxy(node, {
        get(target, prop) {
          if (prop in target) return target[prop];
          if (prop === "id") return (v) => { target._id = v; return proxy; };
          if (prop === "on_mouse_down") return (btn, fn) => { target._mouseDown.set(btn, fn); return proxy; };
          if (prop === "on_window_mouse_up") return (btn, fn) => { target._winMouseUp.set(btn, fn); return proxy; };
          if (prop === "on_window_mouse_move") return (fn) => { target._winMouseMove = fn; return proxy; };
          if (prop === "on_size_change") return (fn) => { target._sizeChange = fn; return proxy; };
          if (prop === "child") return (ch) => { if (ch != null && typeof ch === "object") target._children.push(ch); return proxy; };
          if (prop === "children") return (chs) => { if (Array.isArray(chs)) for (const ch of chs) if (ch != null && typeof ch === "object") target._children.push(ch); return proxy; };
          if (prop === "when") return (cond, fn) => (cond ? fn(proxy) : proxy);
          if (prop === "hover") return (fn) => { fn(makeNode("hover")); return proxy; };
          return (...a) => { target._calls.push([prop, a]); return proxy; };
        },
      });
      return proxy;
    }
    export class View {}
    export const div = () => makeNode("div");
    export const image = () => makeNode("image");
    export const svg = () => makeNode("svg");
  `;
  const gpuiBaseSrc = `
    import { div } from "gpui-kit";
    export const v_flex = () => div();
    export const h_flex = () => div();
    export const Popup = { new: (_id, trigger) => div().child(trigger) };
    export const Popover = { new: () => div() };
    export const ScrollHandle = { new: () => ({ scroll_to_item() {}, release() {} }) };
    export const Scrollbar = { horizontal: () => div(), vertical: () => div() };
    export const TextView = { markdown: () => div() };
    export const TextareaState = { new: () => ({ value: () => "", set_value() {}, set_auto_grow() {}, set_selected_range() {}, selected_range: () => ({ start: 0, end: 0 }), replace() {}, focus() {}, on: () => true }) };
    export const Textarea = { new: () => div() };
    export const InputState = { new: () => ({ focus() {}, value: () => "", set_value() {}, on: () => true }) };
    export const Input = { new: () => div() };
  `;
  const gpuiFpsSrc = `export const fps_monitor = () => ({});`;
  const websocketSrc = `export class WebSocket { constructor() {} close() {} send() {} }`;
  const herdrSrc = `
    export const agents = () => [];
    export const appHome = () => "/tmp/herdr-test-home";
    export const closeOverlay = () => {};
    export const exec = async () => ({ code: 1, stdout: "", stderr: "" });
    export const focused = () => ({ pane: "p1", tab: "tb1", space: "s1" });
    export const hc = async () => ({ code: 0, stdout: "", stderr: "" });
    export const home = () => "/tmp/herdr-test-home";
    export const keys = () => [];
    export const layout = () => ({});
    export const machines = () => [];
    export const nextCommand = () => new Promise(() => {});
    export const notify = () => {};
    export const openOverlay = () => "ov1";
    export const panes = () => [];
    export const platform = () => "linux";
    export const props = () => ({});
    export const readTextFile = async () => null;
    export const run = () => {};
    export const settings = () => ({ zoom: 1, font_family: "mono" });
    export const setShared = () => {};
    export const shared = () => undefined;
    export const spaces = () => [];
    export const terminals = () => [];
    export const theme = () => ({
      background: "#111111", surface: "#181818", raised: "#222222", popover: "#262626", hover: "#2a2a2a",
      border: "#333333", input: "#444444", foreground: "#eeeeee", muted: "#aaaaaa", dim: "#777777",
      accent: "#5599ff", working: "#5599ff", blocked: "#ffaa00", solid: "#5599ff", solid_foreground: "#ffffff",
      ansi1: "#ff5555", ansi2: "#55cc55", ansi3: "#ffaa00", ansi4: "#5599ff", ansi5: "#aa77ff", ansi6: "#55cccc",
    });
    export const updates = () => null;
    export const watchFolder = () => new Promise(() => {});
    export const window = () => ({ platform: "linux", active: true });
  `;

  const storage = new Map<string, string>();
  const prevDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, String(v)); },
      removeItem: (k: string) => { storage.delete(k); },
    },
  });

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (["gpui-kit", "gpui-base", "gpui-fps", "herdr", "websocket"].includes(specifier)) {
        return { url: `act-chat-mock:${specifier}`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "act-chat-mock:gpui-kit") return { format: "module", source: gpuiKitSrc, shortCircuit: true };
      if (url === "act-chat-mock:gpui-base") return { format: "module", source: gpuiBaseSrc, shortCircuit: true };
      if (url === "act-chat-mock:gpui-fps") return { format: "module", source: gpuiFpsSrc, shortCircuit: true };
      if (url === "act-chat-mock:herdr") return { format: "module", source: herdrSrc, shortCircuit: true };
      if (url === "act-chat-mock:websocket") return { format: "module", source: websocketSrc, shortCircuit: true };
      return nextLoad(url, context);
    },
  });

  const find = (node: any, id: string): any => {
    if (!node || typeof node !== "object") return null;
    if (node._id === id) return node;
    for (const ch of node._children ?? []) {
      const hit = find(ch, id);
      if (hit) return hit;
    }
    return null;
  };

  try {
    const { default: HerdrChat }: any = await import(new URL("../../herdr-app/mods/chat/main.js", import.meta.url).href + `?t=${Date.now()}c`);
    const cx = {
      notify() {},
      stop_propagation() {},
      spawn() {},
      new() { return null; },
      focus_handle() { return { is_focused: () => false, focus() {} }; },
      timer: { after() {}, every() { return { cancel() {} }; } },
      bind_keys() {},
    };

    const makeChat = () => {
      const chat = Object.create(HerdrChat.prototype);
      chat.uid = "v1";
      chat.width = 900;
      chat.height = 900;
      chat.bottomH = 400;
      chat.prefs = JSON.parse(storage.get("herdr-chat.prefs") ?? '{"hiddenStatuses":[],"widgetsOpen":{},"activityHeight":null}');
      chat.replyStyleFile = "full";
      chat.replyStyleOverride = null;
      chat.seenPlainMode = false;
      chat.recapRepliesFile = true;
      chat.recapFooterFile = "smart";
      chat.attachmentsPolicyFile = {};
      chat.store = {
        loaded: true,
        version: 1,
        items: [{ id: "u1", kind: "user", text: "hi" }, { id: "a1", kind: "assistant", text: "hello" }],
        state: {
          provider: "claude",
          phase: "idle",
          capabilities: { extensionUi: false },
          widgets: [],
          statuses: [],
          queue: { steer: [], followUp: [] },
          activityLog: [{ ts: 1000, kind: "tool", text: "Read src/a.ts" }, { ts: 2000, kind: "tool", text: "Edit src/a.ts" }],
        },
        working: () => false,
        editableQueuedForUp: () => null,
      };
      chat.modUi = { any: () => false, pane: () => null, band: () => null, ui: null };
      chat.timeline = { sticky: true, viewH: 500, viewW: 900, total: 200, top: 0, view: () => ({ _tag: "tl", _children: [] }), clearOsc() {} };
      chat.composer = { value: "", chips: [], menu: null, history: false, focused: false, view: () => ({ _tag: "comp", _children: [] }), focus() {} };
      chat.expanded = new Set();
      chat.full = new Map();
      chat.groups = new Map();
      chat.groupAnims = new Map();
      chat.groupH = new Map();
      chat.copiedAt = new Map();
      chat.failedSends = [];
      chat.logLines = [];
      chat.ops = [];
      chat.activityOpen = true;
      chat.activityFollow = true;
      chat.activityScroll = { scroll_to_item() {}, release() {} };
      chat.activityScrollCount = 0;
      chat.activityPointerDown = false;
      chat.activityHeight = null;
      chat.activityMeasuredH = 200;
      chat.activityResize = null;
      chat.activityResizeHover = false;
      chat._activityResizeTapAt = 0;
      chat._activityOtherBottomH = 0;
      chat.planOpen = false;
      chat.debug = { mark() {} };
      chat.conn = { status: "ready", welcome: null };
      chat.code = { views: new Map(), wanted: new Set(), dead: 0 };
      chat.codeSel = new Map();
      chat.consumeBtwQuote = () => {};
      chat.isPreparing = () => false;
      chat.isEmpty = () => false;
      chat.banner = () => null;
      chat.quotaCard = () => null;
      chat.sharedApprovalCard = () => null;
      chat.isSharedReadOnly = () => false;
      chat.sharedMeta = () => null;
      chat.barSwitch = () => false;
      chat.viewFloats = () => false;
      chat.glassPlan = () => ({ active: false, chatBg: "#111111" });
      chat.glassColumn = () => null;
      chat.activeAgentSelection = () => null;
      chat.supportsActivity = () => true;
      chat.activity = () => null;
      chat.providerId = () => "claude";
      chat.providerName = () => "Claude Code";
      chat.colW = () => 760;
      chat.pad = () => 24;
      chat.modDocked = () => false;
      chat.modInlineH = () => 300;
      chat.hud = (el: any) => el;
      chat.clearSelections = () => false;
      chat.recapFlags = () => ({});
      chat.flash = () => {};
      return chat;
    };

    const chat = makeChat();
    const tree1 = chat.renderChat(cx);
    const handle1 = find(tree1, "activity-resize-handle");
    assert.ok(handle1);

    // Drag up 140px from 200 -> 340
    handle1._mouseDown.get("left")({ position: { x: 200, y: 500 }, click_count: 1 }, cx);
    const treeDrag = chat.renderChat(cx);
    assert.ok(treeDrag._calls.some((c: any[]) => c[0] === "cursor_ns_resize"), "root sets cursor_ns_resize while dragging");
    const handleDrag = find(treeDrag, "activity-resize-handle");
    handleDrag._winMouseMove({ position: { x: 200, y: 360 }, pressed_button: "left", modifiers: {} }, cx);
    handleDrag._winMouseUp.get("left")({ position: { x: 200, y: 360 } }, cx);

    assert.equal(chat.activityHeight, 340);
    assert.equal(JSON.parse(storage.get("herdr-chat.prefs")!).activityHeight, 340);

    // Toggle Ctrl+O off and back on: dragged height stays 340
    chat.toggleActivity(cx);
    assert.equal(chat.activityOpen, false);
    chat.toggleActivity(cx);
    assert.equal(chat.activityOpen, true);
    assert.equal(chat.activityHeight, 340);

    // Pressing Esc while mid-drag closes the drawer and clears activityResize cleanly
    const tree2 = chat.renderChat(cx);
    find(tree2, "activity-resize-handle")._mouseDown.get("left")({ position: { x: 200, y: 360 }, click_count: 1 }, cx);
    assert.ok(chat.activityResize);
    chat.action("herdrchat_escape", cx);
    assert.equal(chat.activityOpen, false);
    assert.equal(chat.activityResize, null);

    // Fresh tab loads persisted preference (340px) as max_h
    const chat2 = makeChat();
    const treeFresh = chat2.renderChat(cx);
    const logFresh = find(treeFresh, "activity-log");
    assert.equal(logFresh._calls.find((c: any[]) => c[0] === "max_h")?.[1]?.[0], 340);

    // Double-click resets persisted preference
    find(treeFresh, "activity-resize-handle")._mouseDown.get("left")({ position: { x: 200, y: 360 }, click_count: 2 }, cx);
    assert.equal(chat2.activityHeight, null);
    assert.equal(JSON.parse(storage.get("herdr-chat.prefs")!).activityHeight, null);
  } finally {
    hooks.deregister();
    if (prevDesc) Object.defineProperty(globalThis, "localStorage", prevDesc);
    else delete (globalThis as any).localStorage;
  }
});
