// End-to-end mocked HerdrChat test for the floating "Ctrl+L to add to chat" notification
// and Ctrl+L / pill-click quote-to-composer behavior.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

test("HerdrChat renders the floating Ctrl+L pill for agent output, quotes on Ctrl+L or pill click, and skips user bubbles", async () => {
  const gpuiKitSrc = `
    function makeNode(tag) {
      const node = { _tag: tag, _id: null, _children: [], _mouseDown: new Map(), _winMouseUp: new Map(), _clicks: [], _left: null, _top: null, _text: [] };
      const proxy = new Proxy(node, {
        get(target, prop) {
          if (prop in target) return target[prop];
          if (prop === "id") return (v) => { target._id = v; return proxy; };
          if (prop === "left") return (v) => { target._left = v; return proxy; };
          if (prop === "top") return (v) => { target._top = v; return proxy; };
          if (prop === "on_mouse_down") return (btn, fn) => { target._mouseDown.set(btn, fn); return proxy; };
          if (prop === "on_window_mouse_up") return (btn, fn) => { target._winMouseUp.set(btn, fn); return proxy; };
          if (prop === "on_click") return (fn) => { target._clicks.push(fn); return proxy; };
          if (prop === "child") return (ch) => {
            if (typeof ch === "string" || typeof ch === "number") target._text.push(String(ch));
            else if (ch != null) target._children.push(ch);
            return proxy;
          };
          if (prop === "children") return (chs) => {
            if (Array.isArray(chs)) for (const ch of chs) {
              if (typeof ch === "string" || typeof ch === "number") target._text.push(String(ch));
              else if (ch != null) target._children.push(ch);
            }
            return proxy;
          };
          if (prop === "when") return (cond, fn) => (cond ? fn(proxy) : proxy);
          if (prop === "hover") return (fn) => { fn(makeNode("hover")); return proxy; };
          return () => proxy;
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
    export const TextareaState = {
      new() {
        let v = "";
        return {
          _focusCount: 0,
          value: () => v,
          set_value(x) { v = typeof x === "string" ? x : x.text; },
          set_auto_grow() {},
          set_selected_range() {},
          selected_range: () => ({ start: v.length, end: v.length }),
          replace(t) { v += t; },
          focus() { this._focusCount++; },
          on() { return true; },
        };
      },
    };
    export const Textarea = { new: () => div() };
    export const InputState = { new: () => ({ focus() {}, value: () => "", set_value() {}, on() { return true; } }) };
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
    export const panes = () => [{ pane: "p1", tab: "tb1" }];
    export const platform = () => "linux";
    export const props = () => ({ chat: "c-test", cwd: "/tmp/proj" });
    export const readTextFile = async (p) => p.endsWith("keys.default.linux.json") ? JSON.stringify({ focusComposer: "ctrl-l", steer: "enter" }) : "";
    export const run = () => {};
    export const setShared = () => {};
    export const settings = () => ({ zoom: 1, dark: true });
    export const shared = () => undefined;
    export const spaces = () => [{ id: "s1", tabs: [{ id: "tb1" }] }];
    export const terminals = () => [];
    export const theme = () => ({
      background: "#111111", surface: "#181818", raised: "#222222", popover: "#1e1e1e", hover: "#2a2a2a",
      border: "#333333", input: "#444444", foreground: "#eeeeee", muted: "#aaaaaa", dim: "#777777",
      accent: "#5599ff", solid: "#ffffff", solid_foreground: "#000000", blocked: "#ffaa00", working: "#5599ff",
      ansi1: "#ff5555", ansi2: "#55ff55", ansi3: "#ffff55", ansi4: "#5599ff", ansi6: "#55ffff",
    });
    export const updates = () => null;
    export const watchFolder = () => new Promise(() => {});
    export const window = () => ({ active: true, visible: true });
  `;

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "gpui-kit" || specifier === "gpui-base" || specifier === "gpui-fps" || specifier === "herdr" || specifier === "websocket") {
        return { url: `chat-sel-mock:${specifier}`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "chat-sel-mock:gpui-kit") return { format: "module", source: gpuiKitSrc, shortCircuit: true };
      if (url === "chat-sel-mock:gpui-base") return { format: "module", source: gpuiBaseSrc, shortCircuit: true };
      if (url === "chat-sel-mock:gpui-fps") return { format: "module", source: gpuiFpsSrc, shortCircuit: true };
      if (url === "chat-sel-mock:herdr") return { format: "module", source: herdrSrc, shortCircuit: true };
      if (url === "chat-sel-mock:websocket") return { format: "module", source: websocketSrc, shortCircuit: true };
      return nextLoad(url, context);
    },
  });

  const findById = (node: any, id: string, parent: any = null): { node: any; parent: any } | null => {
    if (!node || typeof node !== "object") return null;
    if (node._id === id) return { node, parent };
    for (const ch of node._children ?? []) {
      const hit = findById(ch, id, node);
      if (hit) return hit;
    }
    return null;
  };
  const collectText = (node: any): string[] => {
    if (!node || typeof node !== "object") return [];
    const out = Array.isArray(node._text) ? [...node._text] : [];
    for (const ch of node._children ?? []) out.push(...collectText(ch));
    return out;
  };

  try {
    // Import without query string so main.js and shortcuts.js share the exact same module instance.
    const { default: HerdrChat }: any = await import(new URL("../../herdr-app/mods/chat/main.js", import.meta.url).href);
    const { loadShortcuts }: any = await import(new URL("../../herdr-app/mods/chat/shortcuts.js", import.meta.url).href);
    await loadShortcuts();

    const chat = Object.create(HerdrChat.prototype);
    const items = new Map<string, any>([
      ["u1", { id: "u1", kind: "user", text: "Explain the cache", ts: 1 }],
      ["a1", { id: "a1", kind: "assistant", text: "The **cache** invalidates on write.", ts: 2, blocks: [{ type: "markdown", text: "The **cache** invalidates on write." }] }],
    ]);
    let focusCount = 0;
    let composerValue = "";
    let notifyCount = 0;
    let wakeCount = 0;
    chat.chat = "c-test";
    chat.cwd = "/tmp/proj";
    chat.homeDir = "/tmp/herdr-test-home";
    chat.width = 800;
    chat.sub = null;
    chat.peekMode = false;
    chat.viewAttach = null;
    chat.expanded = new Set();
    chat.full = new Map();
    chat.groups = new Map();
    chat.groupAnims = new Map();
    chat.groupH = new Map();
    chat.copiedAt = new Map();
    chat.codeSel = new Map();
    chat.codeViews = new Map();
    chat.code = { mount: () => null, views: chat.codeViews, wanted: new Map(), dead: 0 };
    chat.prefs = { hiddenStatuses: [], widgetsOpen: {} };
    chat.replyStyleFile = "full";
    chat.replyStyleOverride = null;
    chat.seenReplyStyle = "full";
    chat.failedSends = [];
    chat.logLines = [];
    chat.ops = [];
    chat.debug = { mark() {}, fps: false };
    chat.wakeRender = () => { wakeCount++; };
    chat.store = {
      loaded: true,
      hasOlder: false,
      items: [...items.values()],
      state: { phase: "idle", statuses: [], widgets: [], commands: [], queue: { steering: [], followUp: [] }, capabilities: {} },
      get: (id: string) => items.get(id) ?? null,
      working: () => false,
      editableQueuedForUp: () => null,
    };
    chat.conn = { status: "connected", connects: 1, welcome: null };
    chat.updater = { bar: () => null };
    chat.modUi = { ui: null, any: () => false, band: () => null, pane: () => null };
    chat.timeline = { sticky: true, top: 0, viewW: 800, viewH: 600, view: () => ({ _tag: "tl", _children: [] }) };
    chat.timelineBounds = { x: 200, y: 40, width: 800, height: 600 };
    chat.composer = {
      get value() { return composerValue; },
      set(v: string) { composerValue = v; },
      focus() { focusCount++; },
      chips: [],
      menu: null,
      history: null,
      focused: false,
      view: () => ({ _tag: "composer", _children: [] }),
    };
    chat.textSelection = null;
    chat.textSelectionTop = null;
    chat.codeSelection = null;
    chat.codeSelectionTop = null;
    chat.picker = null;
    chat.find = null;
    chat.flashText = null;
    chat.rootFocus = null;
    chat.swarm = null;
    chat.artifacts = null;
    chat.dialog = { view: () => null };

    const cx = { notify() { notifyCount++; }, stop_propagation() {}, timer: { after() {} } };

    // 1. With no selection, no notification pill is rendered.
    assert.equal(findById(chat.renderChat(cx), "selection-add-chat"), null);

    // 2. Selecting text in the user's own bubble renders NO notification pill; Ctrl+L only focuses composer.
    chat.onTextSelection("md-u1", { text: "Explain the cache", position: { x: 500, y: 120 } }, { itemId: "u1", source: "Explain the cache" }, cx);
    assert.equal(findById(chat.renderChat(cx), "selection-add-chat"), null);
    chat.shortcut("focusComposer", cx);
    assert.equal(composerValue, "");
    assert.equal(focusCount, 1);

    // 3. Selecting text in an assistant reply renders the floating pill near the cursor with "Ctrl+L" + "to add to chat" and wakes nested render.
    const src = "The **cache** invalidates on write.";
    const start = src.indexOf("**cache**");
    chat.onTextSelection(
      "md-a1",
      { text: "cache invalidates", range: { start, end: start + "**cache** invalidates".length }, position: { x: 520, y: 240 } },
      { itemId: "a1", source: src, nested: true },
      cx,
    );
    assert.equal(wakeCount, 1, "nested CodeView selection must wake HerdrChat render loop");
    const treeWithPill = chat.renderChat(cx);
    const pillHit = findById(treeWithPill, "selection-add-chat");
    assert.ok(pillHit, "expected floating #selection-add-chat notification pill");
    assert.deepEqual(collectText(pillHit.node), ["Ctrl+L", "to add to chat"]);
    assert.equal(typeof pillHit.parent._left, "number");
    assert.equal(typeof pillHit.parent._top, "number");

    // 4. Pressing Ctrl+L (focusComposer) quotes the Markdown selection into the composer, focuses it, and clears the pill.
    chat.shortcut("focusComposer", cx);
    assert.equal(composerValue, "> **cache** invalidates\n\n");
    assert.equal(focusCount, 2);
    assert.equal(chat.textSelection, null);
    assert.equal(chat.flashText?.text, "Added selection to chat");
    assert.equal(findById(chat.renderChat(cx), "selection-add-chat"), null);

    // 5. Clicking the floating pill on a code selection quotes the code block even if on_mouse_down_out clears codeSelection first.
    chat.onCodeSelection("a1:0", { text: "const n = 1;\nreturn n;", itemId: "a1", lang: "ts", position: { x: 480, y: 300 } }, cx);
    const codePill = findById(chat.renderChat(cx), "selection-add-chat");
    assert.ok(codePill, "expected #selection-add-chat for code block selection");
    // Simulate CodeView.on_mouse_down_out clearing chat.codeSelection right before the pill's mouse_down runs.
    chat.onCodeSelection("a1:0", null, cx);
    let stopped = false;
    codePill.node._mouseDown.get("left")({}, { notify() {}, stop_propagation() { stopped = true; } });
    assert.equal(stopped, true);
    assert.equal(composerValue, "> **cache** invalidates\n\n> ```ts\n> const n = 1;\n> return n;\n> ```\n\n");
    assert.equal(focusCount, 3);

    // 6. Activity drawer selection docks the pill centered above the composer (no left/top cursor coords) and Esc dismisses it.
    chat.store.state.provider = "codex";
    chat.store.state.capabilities.extensionUi = false;
    chat.store.state.statuses = [{ key: "codex-tier", spans: [{ text: "Fast" }] }, { key: "codex-limits", spans: [{ text: "limits 5h 12%" }] }];
    chat.store.state.background = { tasks: [], at: Date.now(), shells: 2, monitors: 0 };
    chat.activityScroll = { scroll_to_item() {} };
    chat.store.state.activityLog = [{ ts: 1000, kind: "tool", text: "pytest failed" }];
    const wasWorking = chat.store.working;
    chat.store.working = () => true;
    chat.store.state.activityText = "Working · 18s";
    assert.deepEqual(chat.activityLogEntries().map((e: any) => e.text), ["pytest failed", "Working · 18s"]);
    assert.equal(chat.activityLogEntries()[1].ts, undefined);
    chat.store.working = wasWorking;
    chat.store.state.activityText = null;
    assert.equal(chat.activityLogEntries().length, 1);
    chat.shortcut("expandInfo", cx);
    const expanded = chat.renderChat(cx);
    assert.ok(findById(expanded, "activity-drawer"));
    assert.ok(findById(expanded, "activity-copy-all"));
    assert.ok(findById(expanded, "act-entry-0"));
    assert.ok(collectText(findById(expanded, "bg-strip")?.node).includes("2 background terminals"));
    assert.deepEqual(chat.visibleStatuses().map((entry: any) => entry.key), ["codex-tier", "codex-limits"]);
    assert.equal(chat.footerStatuses.shown.length + chat.footerStatuses.extra, 2);
    chat.replyStyleOverride = "plain";
    const plainView = chat.renderChat(cx);
    assert.equal(findById(plainView, "activity-drawer"), null);
    assert.ok(collectText(findById(plainView, "chip-reply-style")?.node).includes("Plain"));
    chat.replyStyleOverride = null;
    chat.renderChat(cx);
    chat.onTextSelection("act-md-1000-0", { text: "pytest failed" }, { itemId: "activity" }, cx);
    const actPill = findById(chat.renderChat(cx), "selection-add-chat");
    assert.ok(actPill, "expected docked #selection-add-chat for Activity drawer selection");
    assert.equal(actPill.parent._left, null);
    chat.action("herdrchat_escape", cx);
    assert.equal(chat.textSelection, null);
    assert.equal(findById(chat.renderChat(cx), "selection-add-chat"), null);

    // 7. When a picker is open, Ctrl+L closes the picker without quoting a stale hidden selection.
    chat.onTextSelection("md-a1", { text: "stale", position: { x: 520, y: 240 } }, { itemId: "a1", source: "stale" }, cx);
    chat.picker = { kind: "model", view: () => ({ _tag: "picker", _children: [] }) };
    assert.equal(findById(chat.renderChat(cx), "selection-add-chat"), null, "pill hidden while picker open");
    const draftBefore = composerValue;
    chat.shortcut("focusComposer", cx);
    assert.equal(chat.picker, null);
    assert.equal(composerValue, draftBefore);
    assert.equal(focusCount, 5);

    // These are local Codex chat controls. Sending a bare slash command must
    // open the panel without forwarding an unsupported slash to the terminal.
    const { SwarmPanel }: any = await import(new URL("../../herdr-app/mods/chat/swarm.js", import.meta.url).href);
    const { ArtifactReviewPanel }: any = await import(new URL("../../herdr-app/mods/chat/artifacts.js", import.meta.url).href);
    chat.picker = null;
    chat.viewAttach = "t5";
    chat.swarm = new SwarmPanel(chat, cx);
    chat.artifacts = new ArtifactReviewPanel(chat, cx);
    chat.composer.message = () => composerValue;
    chat.composer.clear = () => { composerValue = ""; };
    chat.composer.pasteChips = () => [];
    composerValue = "/swarm";
    chat.send(cx);
    assert.ok(chat.swarm.startOpen);
    const startCard = findById(chat.renderChat(cx), "swarm-start-card");
    assert.ok(startCard);
    assert.ok(collectText(startCard.node).includes("Request parallel work in Codex"));
    chat.swarm.close(cx);
    composerValue = "/artifact";
    chat.send(cx);
    assert.ok(chat.artifacts.modalOpen);
    chat.artifacts.closeModal(cx);
    chat.store.state.artifacts = [{ name: "Plan", status: "pending", path: "" }];
    const review = chat.renderChat(cx);
    assert.ok(findById(review, "artifact-strip-review"));
    assert.equal(findById(review, "artifact-strip-approve"), null);

    const modes: boolean[] = [];
    const styles = Object.assign(Object.create(HerdrChat.prototype), {
      placeFrom: "doc", place: { pane: "p1", tab: "tb1", space: "s1" },
      replyStyleFile: "full", replyStyleOverride: null, picker: null, expanded: new Set(), _expandedVer: 0,
      conn: { status: "connected", connects: 1 }, syncCode() {}, clearSelections() {}, flash() {},
      req: async (name: string, params: any) => { assert.equal(name, "set_plain_mode"); modes.push(params.enabled); },
      openPicker(picker: any) { this.picker = picker; }, closePicker() { this.picker = null; },
    });
    const reply = { id: "a", text: "Updated in src/user.ts.", plain: { state: "ready", text: "Updated the name.", simpleText: "Name saved." } };
    for (const [i, style] of ["full", "clean", "plain", "simple", "full"].entries()) {
      styles.openReplyStylePicker(cx);
      assert.equal(styles.picker.items().length, 5);
      styles.picker.choose(i, cx);
      assert.equal(styles.replyStyle(), style);
      assert.equal(styles.picker, null);
      assert.equal(styles.expanded.size, 0);
      if (style === "simple") {
        assert.equal(styles.displayFor(reply).text, reply.plain.simpleText);
        styles.expanded.add("detail:a");
        assert.equal(styles.displayFor(reply).text, reply.plain.text);
        styles.expanded.add("raw:a");
        assert.equal(styles.displayFor(reply).text, reply.text);
      }
    }
    assert.deepEqual(modes, [false, true, false]);
    assert.equal(styles.replyStyleOverride, null);
    styles.replyStyleFile = "clean";
    assert.equal(styles.replyStyle(), "clean");
    styles.place = null;
    styles.setReplyStyle("plain", cx);
    assert.equal(modes.at(-1), false);
    styles.place = { pane: "p1", tab: "tb1", space: "old" };
    styles.placeFrom = "guess";
    assert.equal(styles.replySpace(), null);
    styles.placeFrom = "doc";
    assert.equal(styles.findPlace().space, "s1", "same tab moved into another space");
    const oldReply = { ...reply, plain: { ...reply.plain, space: "old" } };
    assert.equal(styles.displayFor(oldReply).keyPrefix, "pruned:", "hide stale summary until the new space answers");
    styles.syncPlainHost(cx);
    assert.equal(modes.at(-1), true);
    styles.place.space = "other-machine/s1";
    styles.syncPlainHost(cx);
    assert.equal(modes.at(-1), false);
    styles.place = { pane: "other-machine/p1", tab: "other-machine/tb1", space: "other-machine/s1" };
    assert.equal(styles.replySpace(), "s1");
    styles.sharedChat = {};
    assert.equal(styles.replySpace(), null);
  } finally {
    hooks.deregister();
  }
});
