// Chat view right-click pane menu (panemenu.js, msgmenu.js, cards.js, chrome.js) and split-preserving flips (faces.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
// @ts-expect-error plain JS mod file
import { buildChatMenu, computeSubmenuPosition, formatChord, paneMenuItems, planClosePane, resolveChatPane, shortcutFor } from "../../herdr-app/mods/chat/panemenu.js";
// @ts-expect-error plain JS mod file
import { messageMenuItems } from "../../herdr-app/mods/chat/selcopy.js";

const SAMPLE_KEYS = [
  { section: "global", keys: "ctrl-shift-o", action: "pane.split:right" },
  { section: "global", keys: "ctrl-shift-e", action: "pane.split:down" },
  { section: "global", keys: "ctrl-shift-z", action: "pane.zoom" },
  { section: "global", keys: "ctrl-shift-x", action: "pane.close" },
  { section: "global", keys: "ctrl-shift-j", action: "new-chat.flip" },
  { section: "terminal", keys: "ctrl-r", action: "pane.rename" },
];

test("formatChord and shortcutFor format global Herdr pane bindings for Linux and macOS", () => {
  assert.equal(formatChord("ctrl-shift-o", false), "Ctrl+Shift+O");
  assert.equal(formatChord("cmd-shift-o", true), "⇧⌘O");
  assert.equal(formatChord("cmd--", true), "⌘-");
  assert.equal(formatChord("alt-enter", false), "Alt+Enter");

  assert.equal(shortcutFor(SAMPLE_KEYS, "pane.split", "right", false), "Ctrl+Shift+O");
  assert.equal(shortcutFor(SAMPLE_KEYS, "pane.split", "down", false), "Ctrl+Shift+E");
  assert.equal(shortcutFor(SAMPLE_KEYS, "pane.zoom", null, false), "Ctrl+Shift+Z");
  assert.equal(shortcutFor(SAMPLE_KEYS, "pane.close", null, false), "Ctrl+Shift+X");
  // Non-global bindings are ignored (same as shipped mods/menu/main.js).
  assert.equal(shortcutFor(SAMPLE_KEYS, "pane.rename", null, false), "");
});

test("resolveChatPane resolves via place, shared view/host maps, and focused chat pane, and skips peekMode", () => {
  const allPanes = [
    { pane: "pTerm", tab: "tb1", terminal: "t5" },
    { pane: "pChat", tab: "tb1", terminal: null, mod: "chat" },
    { pane: "pOther", tab: "tb1", terminal: null, mod: "my-files" },
  ];
  assert.equal(resolveChatPane({ place: { pane: "pChat" }, allPanes })?.pane, "pChat");
  assert.equal(resolveChatPane({ place: { pane: "pChat" }, allPanes, peekMode: true }), null);
  assert.equal(resolveChatPane({ allPanes, view: "t5", viewPanes: { pChat: "t5" } })?.pane, "pChat");
  assert.equal(resolveChatPane({ allPanes, hostAddr: "t9", showPanes: { pChat: "t9" } })?.pane, "pChat");
  assert.equal(resolveChatPane({ allPanes, focused: { pane: "pChat" } })?.pane, "pChat");
  assert.equal(resolveChatPane({ allPanes, focused: { pane: "pOther" } }), null);
  assert.equal(resolveChatPane({ allPanes, focused: { pane: "pTerm" } }), null);
});

test("paneMenuItems builds CLI-equivalent pane items for terminal view, standalone chat, and zoomed state", () => {
  const tv = paneMenuItems(
    { pane: "pChat", tab: "tb1", zoomed: false, view: "t5", host: null, sub: false },
    { keyBindings: SAMPLE_KEYS, mac: false, flipKey: "Ctrl+Shift+J" },
  );
  assert.deepEqual(tv.map((i: any) => [i.id, i.label, i.hint]), [
    ["pane-rename", "Rename", ""],
    ["pane-split-right", "Split right", "Ctrl+Shift+O"],
    ["pane-split-down", "Split down", "Ctrl+Shift+E"],
    ["pane-zoom", "Zoom", "Ctrl+Shift+Z"],
    ["pane-terminal", "Switch to terminal", "Ctrl+Shift+J"],
    ["pane-close", "Close pane", "Ctrl+Shift+X"],
  ]);
  assert.equal(tv.at(-1).separator, true);
  assert.deepEqual(tv[1].args, { direction: "right", pane: "pChat" });
  assert.deepEqual(tv[2].args, { direction: "down", pane: "pChat" });
  assert.equal(tv[4].command, "new-chat.flip:t5");

  const standalone = paneMenuItems(
    { pane: "pChat", tab: "tb1", zoomed: true, view: null, host: "t9", sub: false },
    { keyBindings: SAMPLE_KEYS, mac: false },
  );
  assert.deepEqual(standalone.map((i: any) => [i.id, i.label]), [
    ["pane-rename", "Rename"],
    ["pane-split-right", "Split right"],
    ["pane-split-down", "Split down"],
    ["pane-zoom", "Unzoom"],
    ["pane-close", "Close pane"],
  ]);

  assert.deepEqual(paneMenuItems(null), []);
});

test("planClosePane closes paired terminal/host cleanly in both solo and split tabs, and preserves sub-agent hosts", () => {
  // Terminal view alone in its tab -> closes tab atomically (avoids panewatch unhiding the terminal).
  assert.deepEqual(
    planClosePane(
      { pane: "pChat", tab: "tb1", view: "t5", host: null, sub: false },
      [
        { pane: "pTerm", tab: "tb1", terminal: "t5" },
        { pane: "pChat", tab: "tb1", terminal: null, mod: "chat" },
      ],
    ),
    [["tab.close", { id: "tb1" }]],
  );

  // Terminal view in a split tab -> closes hidden terminal + chat pane, keeping sibling pane.
  assert.deepEqual(
    planClosePane(
      { pane: "pChat", tab: "tb1", view: "t5", host: null, sub: false },
      [
        { pane: "pTerm", tab: "tb1", terminal: "t5" },
        { pane: "pChat", tab: "tb1", terminal: null, mod: "chat" },
        { pane: "pShell", tab: "tb1", terminal: "t6" },
      ],
    ),
    [
      ["pane.close", { pane: "pTerm" }],
      ["pane.close", { pane: "pChat" }],
    ],
  );

  // Standalone chat alone in its tab -> closes tab atomically.
  assert.deepEqual(
    planClosePane(
      { pane: "pChat", tab: "tb2", view: null, host: "t8", sub: false },
      [
        { pane: "pHost", tab: "tb2", terminal: "t8" },
        { pane: "pChat", tab: "tb2", terminal: null, mod: "chat" },
      ],
    ),
    [["tab.close", { id: "tb2" }]],
  );

  // Standalone chat in a split tab -> closes host pane + chat pane, keeping sibling pane.
  assert.deepEqual(
    planClosePane(
      { pane: "pChat", tab: "tb2", view: null, host: "t8", sub: false },
      [
        { pane: "pHost", tab: "tb2", terminal: "t8" },
        { pane: "pChat", tab: "tb2", terminal: null, mod: "chat" },
        { pane: "pOther", tab: "tb2", terminal: "t9" },
      ],
    ),
    [
      ["pane.close", { pane: "pHost" }],
      ["pane.close", { pane: "pChat" }],
    ],
  );

  // Sub-agent chat tab -> closes only the chat pane so the parent's host keeps running.
  assert.deepEqual(
    planClosePane(
      { pane: "pSub", tab: "tb3", view: null, host: null, sub: true },
      [{ pane: "pSub", tab: "tb3", terminal: null, mod: "chat" }],
    ),
    [["pane.close", { pane: "pSub" }]],
  );
});

test("buildChatMenu combines copy and pane sections with separators and accurate dimensions", () => {
  const paneItems = paneMenuItems(
    { pane: "pChat", tab: "tb1", view: "t5" },
    { keyBindings: SAMPLE_KEYS, mac: false },
  );

  // Empty-space right-click: pane items only.
  const paneOnly = buildChatMenu([], paneItems);
  assert.equal(paneOnly.items.length, 6);
  assert.equal(paneOnly.items[0].separator, undefined);
  assert.equal(paneOnly.items[5].separator, true);
  assert.equal(paneOnly.width, 244);
  assert.equal(paneOnly.height, 14 + 6 * 31 + 9);

  // Message right-click with selection: copy items (selection + message + chat), separator, pane items, separator, Close pane.
  const copyItems = messageMenuItems("selected words", "**full** message");
  const combined = buildChatMenu(copyItems, paneItems);
  assert.equal(combined.items.length, 9);
  assert.equal(combined.items[0].kind, "copy");
  assert.equal(combined.items[1].kind, "copy");
  assert.equal(combined.items[2].kind, "copy");
  assert.equal(combined.items[2].id, "copy-chat");
  assert.equal(combined.items[2].icon, "message-circle");
  assert.equal(combined.items[2].text, "full message");
  assert.equal(combined.items[3].id, "pane-rename");
  assert.equal(combined.items[3].separator, true);
  assert.equal(combined.items[8].id, "pane-close");
  assert.equal(combined.items[8].separator, true);
  assert.equal(combined.width, 276);
  assert.equal(combined.height, 14 + 9 * 31 + 2 * 9);

  // Peek mode (no pane items) + no copy items -> empty.
  assert.deepEqual(buildChatMenu([], []), { items: [], width: 0, height: 0 });
});

test("MessageMenu renders icons/shortcuts, runs pane commands/close/copy, and handles keyboard navigation", async () => {
  const ran: Array<[string, any]> = [];
  const closed: string[] = [];
  const copied: string[] = [];
  let livePanes: any[] = [
    { pane: "pTerm", tab: "tb1", terminal: "t5" },
    { pane: "pChat", tab: "tb1", terminal: null, mod: "chat" },
    { pane: "pShell", tab: "tb1", terminal: "t6" },
  ];

  const gpuiKitSrc = `
    function makeNode(tag) {
      const node = {
        _tag: tag,
        _id: null,
        _children: [],
        _clicks: [],
        _keyDown: [],
        _mouseDown: new Map(),
      };
      const proxy = new Proxy(node, {
        get(target, prop) {
          if (prop in target) return target[prop];
          if (prop === "id") return (v) => { target._id = v; return proxy; };
          if (prop === "on_click") return (fn) => { target._clicks.push(fn); return proxy; };
          if (prop === "on_key_down") return (fn) => { target._keyDown.push(fn); return proxy; };
          if (prop === "on_mouse_down") return (btn, fn) => { target._mouseDown.set(btn, fn); return proxy; };
          if (prop === "child") return (ch) => { if (ch != null) target._children.push(ch); return proxy; };
          if (prop === "children") return (chs) => { if (Array.isArray(chs)) for (const ch of chs) if (ch != null) target._children.push(ch); return proxy; };
          if (prop === "when") return (cond, fn) => (cond ? fn(proxy) : proxy);
          if (prop === "hover") return (fn) => { fn(makeNode("hover")); return proxy; };
          return () => proxy;
        },
      });
      return proxy;
    }
    export const div = () => makeNode("div");
    export const svg = (p) => { const n = makeNode("svg"); n._svg = p; return n; };
    export const image = () => makeNode("image");
  `;
  const gpuiBaseSrc = `
    import { div } from "gpui-kit";
    export const v_flex = () => div();
    export const h_flex = () => div();
    export const TextView = { markdown: () => div() };
  `;
  const herdrSrc = `
    export const closeOverlay = (id) => globalThis.__pmTest.closed.push(id);
    export const panes = () => globalThis.__pmTest.panes();
    export const props = () => ({ overlay: "ov-1" });
    export const run = (cmd, args) => globalThis.__pmTest.ran.push([cmd, args]);
    export const theme = () => ({
      popover: "#1e1e1e", foreground: "#ffffff", muted: "#aaaaaa", dim: "#777777",
      border: "#333333", hover: "#2a2a2a", selected: "#334455",
    });
    export const appHome = () => "/tmp/herdr-test";
    export const settings = () => ({});
  `;
  (globalThis as any).__pmTest = { ran, closed, panes: () => livePanes };

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "gpui-kit" || specifier === "gpui-base" || specifier === "herdr") {
        return { url: `pane-menu-mock:${specifier}`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "pane-menu-mock:gpui-kit") return { format: "module", source: gpuiKitSrc, shortCircuit: true };
      if (url === "pane-menu-mock:gpui-base") return { format: "module", source: gpuiBaseSrc, shortCircuit: true };
      if (url === "pane-menu-mock:herdr") return { format: "module", source: herdrSrc, shortCircuit: true };
      return nextLoad(url, context);
    },
  });

  const findById = (node: any, id: string): any => {
    if (!node || typeof node !== "object") return null;
    if (node._id === id) return node;
    for (const ch of node._children ?? []) {
      const hit = findById(ch, id);
      if (hit) return hit;
    }
    return null;
  };

  try {
    const modUrl = new URL("../../herdr-app/mods/chat/msgmenu.js", import.meta.url).href + `?t=${Date.now()}`;
    const { MessageMenu }: any = await import(modUrl);

    const paneItems = paneMenuItems(
      { pane: "pChat", tab: "tb1", zoomed: false, view: "t5" },
      { keyBindings: SAMPLE_KEYS, mac: false },
    );
    const { items } = buildChatMenu(messageMenuItems(null, "Hello world"), paneItems);

    let focused = 0;
    let released = 0;
    let notifies = 0;
    const cx = {
      focus_handle: () => ({ focus: () => focused++, release: () => released++ }),
      write_to_clipboard: (t: string) => copied.push(t),
      notify: () => notifies++,
    };

    const menu = new MessageMenu({ items }, cx);
    assert.equal(focused, 1);
    const tree = menu.render();

    // Clicking Copy message writes to clipboard and closes overlay.
    const copyRow = findById(tree, "chat-msg-menu-copy-message");
    assert.ok(copyRow);
    copyRow._clicks[0]({}, cx);
    assert.deepEqual(copied, ["Hello world"]);
    assert.deepEqual(closed, ["ov-1"]);

    // Clicking Copy for chat writes formatted text to clipboard and closes overlay.
    const copyChatRow = findById(tree, "chat-msg-menu-copy-chat");
    assert.ok(copyChatRow);
    copyChatRow._clicks[0]({}, cx);
    assert.deepEqual(copied, ["Hello world", "Hello world"]);

    // Clicking Split right runs pane.split { direction: "right", pane: "pChat" }.
    const splitRight = findById(tree, "chat-msg-menu-pane-split-right");
    assert.ok(splitRight);
    splitRight._clicks[0]({}, cx);
    assert.deepEqual(ran.at(-1), ["pane.split", { direction: "right", pane: "pChat" }]);

    // Clicking Close pane in a split tab closes both hidden terminal and chat pane.
    ran.length = 0;
    const closeRow = findById(tree, "chat-msg-menu-pane-close");
    assert.ok(closeRow);
    closeRow._clicks[0]({}, cx);
    assert.deepEqual(ran, [
      ["pane.close", { pane: "pTerm" }],
      ["pane.close", { pane: "pChat" }],
    ]);

    // Keyboard navigation: down × 4 (lands on Split right, index 3) -> enter.
    ran.length = 0;
    const rootKey = tree._keyDown[0];
    rootKey({ key: "down" }, cx); // 0: copy-message
    rootKey({ key: "down" }, cx); // 1: copy-chat
    rootKey({ key: "down" }, cx); // 2: pane-rename
    rootKey({ key: "down" }, cx); // 3: pane-split-right
    assert.equal(menu.at, 3);
    rootKey({ key: "enter" }, cx);
    assert.deepEqual(ran, [["pane.split", { direction: "right", pane: "pChat" }]]);

    // Escape closes the overlay.
    closed.length = 0;
    rootKey({ key: "escape" }, cx);
    assert.deepEqual(closed, ["ov-1"]);

    // Close releases focus handle.
    menu.close();
    assert.equal(released, 1);
  } finally {
    delete (globalThis as any).__pmTest;
    hooks.deregister();
  }
});

test("faces.js syncFacePlacement keeps Chat <-> Terminal flips inside the exact split slot", async () => {
  const herdrSrc = `
    export const exec = async () => ({ code: 0, stdout: "", stderr: "" });
    export const panes = () => [];
    export const setShared = () => {};
    export const shared = () => null;
    export const spaces = () => [];
  `;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "herdr") return { url: "faces-mock:herdr", shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "faces-mock:herdr") return { format: "module", source: herdrSrc, shortCircuit: true };
      return nextLoad(url, context);
    },
  });

  try {
    const modUrl = new URL("../../herdr-app/mods/chat/faces.js", import.meta.url).href + `?t=${Date.now()}`;
    const { facesOf, syncFacePlacement }: any = await import(modUrl);

    // 1. User was in Chat view and clicked Split down -> pChat moved into a column while hidden pTerm stayed in root row.
    const doc: any = {
      spaces: [{
        id: "s1",
        tabs: [{
          id: "tb1",
          root: {
            id: "r0",
            type: "row",
            children: [
              { id: "pTerm", type: "block", hidden: true, content: { terminal: "t5" } },
              {
                id: "c1",
                type: "column",
                children: [
                  { id: "pChat", type: "block", size: { weight: 0.4 }, content: { mod: "chat", props: { chat: "tv-1", attach: "t5" } } },
                  { id: "pNew", type: "block", size: { weight: 0.6 }, content: { terminal: "t6" } },
                ],
              },
            ],
          },
        }],
      }],
    };

    const f1 = facesOf(doc, "t5");
    assert.ok(f1);
    assert.equal(f1.parent.id, "r0");
    assert.equal(f1.viewParent.id, "c1");

    // Flipping chat -> terminal moves pTerm into c1 before pChat with weight 0.4, and collapses redundant root r0.
    syncFacePlacement(f1.tabNode, f1.term, f1.parent, f1.view, f1.viewParent, false);
    const rootAfter = doc.spaces[0].tabs[0].root;
    assert.equal(rootAfter.id, "c1");
    assert.equal(rootAfter.type, "column");
    assert.deepEqual(rootAfter.children.map((c: any) => c.id), ["pTerm", "pChat", "pNew"]);
    assert.deepEqual(rootAfter.children[0].size, { weight: 0.4 });

    // 2. Nested split: inner wrapper preserves its outer weight when collapsed.
    const nested: any = {
      spaces: [{
        id: "s1",
        tabs: [{
          id: "tb1",
          root: {
            id: "outer",
            type: "row",
            children: [
              { id: "pLeft", type: "block", size: { weight: 0.3 }, content: { terminal: "t1" } },
              {
                id: "inner",
                type: "row",
                size: { weight: 0.7 },
                children: [
                  { id: "pTerm", type: "block", hidden: true, content: { terminal: "t5" } },
                  {
                    id: "c1",
                    type: "column",
                    children: [
                      { id: "pChat", type: "block", size: { weight: 0.5 }, content: { mod: "chat", props: { chat: "tv-1", attach: "t5" } } },
                      { id: "pBottom", type: "block", size: { weight: 0.5 }, content: { terminal: "t6" } },
                    ],
                  },
                ],
              },
            ],
          },
        }],
      }],
    };
    const f2 = facesOf(nested, "t5");
    syncFacePlacement(f2.tabNode, f2.term, f2.parent, f2.view, f2.viewParent, false);
    const outer = nested.spaces[0].tabs[0].root;
    assert.deepEqual(outer.children.map((c: any) => c.id), ["pLeft", "c1"]);
    assert.deepEqual(outer.children[1].size, { weight: 0.7 });
    assert.deepEqual(outer.children[1].children.map((c: any) => c.id), ["pTerm", "pChat", "pBottom"]);
  } finally {
    hooks.deregister();
  }
});

test("cards.js message rows and chrome.js activity rows stop right-click propagation so root pane menu does not double-open", async () => {
  const gpuiKitSrc = `
    function makeNode(tag) {
      const node = { _tag: tag, _id: null, _children: [], _mouseDown: new Map() };
      const proxy = new Proxy(node, {
        get(target, prop) {
          if (prop in target) return target[prop];
          if (prop === "id") return (v) => { target._id = v; return proxy; };
          if (prop === "on_mouse_down") return (btn, fn) => { target._mouseDown.set(btn, fn); return proxy; };
          if (prop === "child") return (ch) => { if (ch != null) target._children.push(ch); return proxy; };
          if (prop === "children") return (chs) => { if (Array.isArray(chs)) for (const ch of chs) if (ch != null) target._children.push(ch); return proxy; };
          if (prop === "when") return (cond, fn) => (cond ? fn(proxy) : proxy);
          if (prop === "hover") return (fn) => { fn(makeNode("hover")); return proxy; };
          return () => proxy;
        },
      });
      return proxy;
    }
    export const div = () => makeNode("div");
    export const svg = () => makeNode("svg");
    export const image = () => makeNode("image");
  `;
  const gpuiBaseSrc = `
    import { div } from "gpui-kit";
    export const v_flex = () => div();
    export const h_flex = () => div();
    export const TextView = { markdown: () => div() };
    export const Popover = { new: () => div() };
    export const Scrollbar = { vertical: () => div() };
  `;
  const herdrSrc = `
    export const appHome = () => "/tmp/herdr-test";
    export const readTextFile = async () => "";
    export const settings = () => ({});
    export const window = () => ({ platform: "linux" });
  `;

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "gpui-kit" || specifier === "gpui-base" || specifier === "herdr") {
        return { url: `bubble-mock:${specifier}`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "bubble-mock:gpui-kit") return { format: "module", source: gpuiKitSrc, shortCircuit: true };
      if (url === "bubble-mock:gpui-base") return { format: "module", source: gpuiBaseSrc, shortCircuit: true };
      if (url === "bubble-mock:herdr") return { format: "module", source: herdrSrc, shortCircuit: true };
      return nextLoad(url, context);
    },
  });

  const findById = (node: any, id: string): any => {
    if (!node || typeof node !== "object") return null;
    if (node._id === id) return node;
    for (const ch of node._children ?? []) {
      const hit = findById(ch, id);
      if (hit) return hit;
    }
    return null;
  };

  try {
    const cardsUrl = new URL("../../herdr-app/mods/chat/cards.js", import.meta.url).href + `?t=${Date.now()}`;
    const chromeUrl = new URL("../../herdr-app/mods/chat/chrome.js", import.meta.url).href + `?t=${Date.now()}`;
    const { item }: any = await import(cardsUrl);
    const { activityDrawer }: any = await import(chromeUrl);

    const t = {
      background: "#111111", surface: "#181818", raised: "#222222", hover: "#2a2a2a",
      border: "#333333", foreground: "#eeeeee", muted: "#aaaaaa", dim: "#777777",
      accent: "#5599ff", working: "#5599ff", blocked: "#ffaa00", ansi1: "#ff5555",
      ansi2: "#55cc55", ansi3: "#ffaa00", ansi4: "#5599ff", ansi5: "#aa77ff", ansi6: "#55cccc",
    };

    const msgCalls: any[] = [];
    const msgEl = item(
      { id: "m1", kind: "user", text: "hello", ts: Date.now() },
      {
        t, mono: "mono", expanded: new Set(), full: new Map(), colW: 700, now: Date.now(),
        line: "#333333", hover: null, copied: () => false, setHover: () => {},
        messageMenu: (it: any, text: string) => msgCalls.push([it.id, text]),
      },
    );
    const msgNode = findById(msgEl, "msg-m1");
    assert.ok(msgNode);
    let stopped = false;
    msgNode._mouseDown.get("right")({}, { stop_propagation: () => { stopped = true; } });
    assert.equal(stopped, true);
    assert.deepEqual(msgCalls, [["m1", "hello"]]);

    const actCalls: string[] = [];
    const drawer = activityDrawer(
      {
        supportsActivity: () => true,
        activityOpen: true,
        activityFollow: true,
        activityScroll: {},
        store: { working: () => false, items: [] },
        openActivityMenu: (text: string) => actCalls.push(text),
        control: () => {},
      },
      { activityLog: [{ ts: Date.now(), kind: "tool", text: "Read src/a.ts" }], phase: "idle" },
      t,
    );
    const actRow = findById(drawer, "act-entry-0");
    assert.ok(actRow);
    stopped = false;
    actRow._mouseDown.get("right")({}, { stop_propagation: () => { stopped = true; } });
    assert.equal(stopped, true);
    assert.deepEqual(actCalls, ["Read src/a.ts"]);
  } finally {
    hooks.deregister();
  }
});

test("paneMenuItems includes cascading Agent menu submenu above Close pane, computeSubmenuPosition flips left near right edge, and MessageMenu expands/collapses it cleanly", async () => {
  const paneItems = paneMenuItems(
    {
      pane: "pChat",
      tab: "tb1",
      zoomed: false,
      view: "t5",
      agentMenu: { terminal: "t5", space: "sp1", pane: "pChat", tab: "tb1" },
    },
    { keyBindings: SAMPLE_KEYS, mac: false, flipKey: "Ctrl+Shift+J" },
  );
  assert.deepEqual(
    paneItems.map((i: any) => [i.id, i.kind, i.label, Boolean(i.submenu), Boolean(i.separator)]),
    [
      ["pane-rename", "command", "Rename", false, false],
      ["pane-split-right", "command", "Split right", false, false],
      ["pane-split-down", "command", "Split down", false, false],
      ["pane-zoom", "command", "Zoom", false, false],
      ["pane-terminal", "command", "Switch to terminal", false, false],
      ["pane-agent-menu", "agent-menu", "Agent menu", true, true],
      ["pane-close", "close-pane", "Close pane", false, true],
    ],
  );
  const built = buildChatMenu([], paneItems);
  assert.equal(built.items.length, 7);
  assert.equal(built.height, 14 + 7 * 31 + 2 * 9);

  // Viewport-aware positioning: right side when room, flips left near right edge, respects zoom
  assert.deepEqual(
    computeSubmenuPosition({
      rowBounds: { x: 250, y: 180, width: 234, height: 31 },
      viewport: { width: 1600, height: 900 },
      zoom: 1,
    }),
    { x: 486, y: 175 },
  );
  assert.deepEqual(
    computeSubmenuPosition({
      rowBounds: { x: 1320, y: 180, width: 234, height: 31 },
      viewport: { width: 1600, height: 900 },
      zoom: 1,
    }),
    { x: 1042, y: 175 },
  );

  const ran: Array<[string, any]> = [];
  const closed: string[] = [];
  const overlays: any[] = [];
  const cmdQueue: string[] = [];
  let cmdWaiter: ((c: string) => void) | null = null;
  let nextSubId = 1;
  const pushCmd = (c: string) => {
    if (cmdWaiter) { const r = cmdWaiter; cmdWaiter = null; r(c); }
    else cmdQueue.push(c);
  };

  const gpuiKitSrc = `
    function makeNode(tag) {
      const node = {
        _tag: tag, _id: null, _children: [], _clicks: [], _keyDown: [], _hover: [], _mouseMove: [], _mouseDown: new Map(),
      };
      const proxy = new Proxy(node, {
        get(target, prop) {
          if (prop in target) return target[prop];
          if (prop === "id") return (v) => { target._id = v; return proxy; };
          if (prop === "on_click") return (fn) => { target._clicks.push(fn); return proxy; };
          if (prop === "on_hover") return (fn) => { target._hover.push(fn); return proxy; };
          if (prop === "on_mouse_move") return (fn) => { target._mouseMove.push(fn); return proxy; };
          if (prop === "on_key_down") return (fn) => { target._keyDown.push(fn); return proxy; };
          if (prop === "on_mouse_down") return (btn, fn) => { target._mouseDown.set(btn, fn); return proxy; };
          if (prop === "child") return (ch) => { if (ch != null) target._children.push(ch); return proxy; };
          if (prop === "children") return (chs) => { if (Array.isArray(chs)) for (const ch of chs) if (ch != null) target._children.push(ch); return proxy; };
          if (prop === "when") return (cond, fn) => (cond ? fn(proxy) : proxy);
          if (prop === "hover") return (fn) => { fn(makeNode("hover")); return proxy; };
          return () => proxy;
        },
      });
      return proxy;
    }
    export const div = () => makeNode("div");
    export const svg = (p) => { const n = makeNode("svg"); n._svg = p; return n; };
    export const image = () => makeNode("image");
  `;
  const gpuiBaseSrc = `
    import { div } from "gpui-kit";
    export const v_flex = () => div();
    export const h_flex = () => div();
    export const TextView = { markdown: () => div() };
  `;
  const herdrSrc = `
    export const closeOverlay = (id) => globalThis.__subTest.closed.push(id);
    export const openOverlay = (spec) => globalThis.__subTest.open(spec);
    export const nextCommand = () => globalThis.__subTest.nextCommand();
    export const panes = () => [{ pane: "pChat", tab: "tb1", terminal: null, mod: "chat" }];
    export const props = () => ({ overlay: "ov-chat-menu" });
    export const run = (cmd, args) => globalThis.__subTest.ran.push([cmd, args]);
    export const theme = () => ({
      popover: "#1e1e1e", foreground: "#ffffff", muted: "#aaaaaa", dim: "#777777",
      border: "#333333", hover: "#2a2a2a", selected: "#334455",
    });
    export const appHome = () => "/tmp/herdr-test";
    export const settings = () => ({ zoom: 1 });
  `;
  (globalThis as any).__subTest = {
    ran,
    closed,
    open(spec: any) {
      const id = `ov-agent-${nextSubId++}`;
      overlays.push({ id, ...spec });
      return id;
    },
    nextCommand: () => new Promise<string>((resolve) => {
      if (cmdQueue.length) resolve(cmdQueue.shift()!);
      else cmdWaiter = resolve;
    }),
  };

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "gpui-kit" || specifier === "gpui-base" || specifier === "herdr") {
        return { url: `chat-submenu-mock:${specifier}`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "chat-submenu-mock:gpui-kit") return { format: "module", source: gpuiKitSrc, shortCircuit: true };
      if (url === "chat-submenu-mock:gpui-base") return { format: "module", source: gpuiBaseSrc, shortCircuit: true };
      if (url === "chat-submenu-mock:herdr") return { format: "module", source: herdrSrc, shortCircuit: true };
      return nextLoad(url, context);
    },
  });

  const findById = (node: any, id: string): any => {
    if (!node || typeof node !== "object") return null;
    if (node._id === id) return node;
    for (const ch of node._children ?? []) {
      const hit = findById(ch, id);
      if (hit) return hit;
    }
    return null;
  };

  try {
    const modUrl = new URL("../../herdr-app/mods/chat/msgmenu.js", import.meta.url).href + `?t=${Date.now()}`;
    const { MessageMenu }: any = await import(modUrl);

    const timers: Array<{ ms: number; fn: (c: any) => void; cancelled: boolean }> = [];
    let focused = 0;
    const cx: any = {
      window: { viewport_size: () => ({ width: 1600, height: 900 }), mouse_position: () => ({ x: 300, y: 200 }) },
      focus_handle: () => ({ focus: () => { focused++; }, release: () => {} }),
      notify: () => {},
      stop_propagation: () => {},
      spawn: (fn: (c: any) => Promise<void>) => { void fn(cx); },
      timer: {
        after: (ms: number, fn: (c: any) => void) => {
          const entry = { ms, fn, cancelled: false };
          timers.push(entry);
          return { cancel: () => { entry.cancelled = true; } };
        },
      },
    };

    const menu = new MessageMenu({ items: built.items, modName: "chat" }, cx);
    const tree = menu.render(cx);
    const agentRow = findById(tree, "chat-msg-menu-pane-agent-menu");
    const closeRow = findById(tree, "chat-msg-menu-pane-close");
    assert.ok(agentRow);
    assert.ok(closeRow);

    // Hover Agent menu -> opens after 110ms beside the row
    agentRow._mouseMove[0]({ bounds: { x: 250, y: 240, width: 234, height: 31 }, position: { x: 320, y: 250 } }, cx);
    agentRow._hover[0](true, cx);
    assert.equal(timers.at(-1)?.ms, 110);
    timers.at(-1)!.fn(cx);
    assert.equal(overlays.length, 1);
    assert.deepEqual(overlays[0], {
      id: "ov-agent-1",
      mod: "inapse-spaces",
      kind: "popup",
      width: 276,
      at: { x: 486, y: 235 },
      props: {
        view: "agent-menu",
        terminal: "t5",
        space: "sp1",
        pane: "pChat",
        tab: "tb1",
        parentOverlay: "ov-chat-menu",
        parentMod: "chat",
        fromPaneMenu: true,
      },
    });

    // Diagonal hover across Close pane then leaving before 180ms cancels close
    closeRow._hover[0](true, cx);
    assert.equal(timers.at(-1)?.ms, 180);
    closeRow._hover[0](false, cx);
    assert.equal(timers.at(-1)?.cancelled, true);
    assert.deepEqual([...closed], []);

    // agent-menu-closed:<id> notification clears open state and refocuses parent MessageMenu
    const focusedBefore = focused;
    pushCmd("agent-menu-closed:ov-agent-1");
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(menu.subOverlayId, null);
    assert.equal(focused, focusedBefore + 1);

    // Clicking Agent menu opens immediately without closing parent; Escape closes submenu first, then parent
    agentRow._clicks[0]({}, cx);
    assert.equal(overlays.length, 2);
    assert.equal(menu.subOverlayId, "ov-agent-2");
    tree._keyDown[0]({ key: "escape" }, cx);
    assert.deepEqual([...closed], ["ov-agent-2"]);
    assert.equal(menu.subOverlayId, null);
    tree._keyDown[0]({ key: "escape" }, cx);
    assert.deepEqual([...closed], ["ov-agent-2", "ov-chat-menu"]);

    // Teardown close() closes any open submenu
    agentRow._clicks[0]({}, cx);
    assert.equal(menu.subOverlayId, "ov-agent-3");
    menu.close();
    assert.ok(closed.includes("ov-agent-3"));
  } finally {
    delete (globalThis as any).__subTest;
    hooks.deregister();
  }
});
