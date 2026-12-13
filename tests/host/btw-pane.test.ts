// Mocked GPUI end-to-end tests for BtwPane: glass column scrim, empty state,
// rich blocks + thinking + tool group rendering, Ctrl+L selection quoting to main,
// Enter submit via HerdrChatComposer, and typeAnywhere ergonomics.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

test("BtwPane renders glass column, native empty state, rich blocks/tools/thinking, and supports Ctrl+L quote + Enter + typeAnywhere", async () => {
  const sharedMap = new Map<string, any>();
  const runCalls: Array<{ cmd: string; args: any }> = [];
  let clipboard = "";

  const gpuiKitSrc = `
    function makeNode(tag) {
      const node = { _tag: tag, _id: null, _bg: null, _keyCtx: null, _children: [], _actions: new Map(), _clicks: [], _text: [], _keyDown: [] };
      const proxy = new Proxy(node, {
        get(target, prop) {
          if (prop in target) return target[prop];
          if (prop === "id") return (v) => { target._id = v; return proxy; };
          if (prop === "bg") return (v) => { target._bg = v; return proxy; };
          if (prop === "key_context") return (v) => { target._keyCtx = v; return proxy; };
          if (prop === "on_action") return (name, fn) => { target._actions.set(name, fn); return proxy; };
          if (prop === "on_key_down") return (fn) => { target._keyDown.push(fn); return proxy; };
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
    export const ScrollHandle = {
      new: () => ({
        _scrolledTo: [],
        scroll_to_item(i) { this._scrolledTo.push(i); },
        offset: () => ({ x: 0, y: 0 }),
        viewport_size: () => ({ width: 600, height: 400 }),
        content_size: () => ({ width: 600, height: 1200 }),
        release() {},
      }),
    };
    export const Scrollbar = { vertical: (id) => div().id("sb-" + id) };
    export const TextView = { markdown: (id, md) => div().id(id).child(md) };
    export const TextareaState = {
      new(opts) {
        let v = "";
        return {
          _placeholder: opts?.placeholder ?? "",
          _focusCount: 0,
          value: () => v,
          set_value(x) { v = typeof x === "string" ? x : x.text; },
          set_auto_grow() {},
          set_selected_range() {},
          selected_range: () => ({ start: v.length, end: v.length }),
          replace(t) { v += t; },
          focus() { this._focusCount++; },
          on() { return true; },
          release() {},
        };
      },
    };
    export const Textarea = { new: () => div() };
    export const InputState = { new: () => ({ focus() {}, value: () => "", set_value() {}, on() { return true; } }) };
    export const Input = { new: () => div() };
  `;
  const websocketSrc = `export class WebSocket { constructor() {} close() {} send() {} }`;
  const herdrSrc = `
    export const agents = () => [];
    export const appHome = () => "/tmp/herdr-btw-pane-test";
    export const closeOverlay = () => {};
    export const exec = async () => ({ code: 1, stdout: "", stderr: "" });
    export const focused = () => ({ pane: "p-btw", tab: "tb1", space: "s1" });
    export const hc = async () => ({ code: 0, stdout: "", stderr: "" });
    export const home = () => "/tmp/herdr-btw-pane-test";
    export const keys = () => [];
    export const layout = () => ({});
    export const machines = () => [];
    export const nextCommand = () => new Promise(() => {});
    export const notify = () => {};
    export const openOverlay = () => "ov1";
    export const panes = () => [{ pane: "p-main", tab: "tb1", mod: "chat" }, { pane: "p-btw", tab: "tb1", mod: "chat" }];
    export const platform = () => "linux";
    export const props = () => ({});
    export const readTextFile = async (p) => p.endsWith("keys.default.linux.json") ? JSON.stringify({ focusComposer: "ctrl-l", steer: "enter", stop: "escape" }) : "";
    export const run = (cmd, args) => { globalThis.__btwTestRun?.(cmd, args); };
    export const setShared = (k, v) => { globalThis.__btwTestSetShared?.(k, v); };
    export const settings = () => ({ zoom: 1, dark: false });
    export const shared = (k) => globalThis.__btwTestGetShared?.(k);
    export const spaces = () => [{ id: "s1", tabs: [{ id: "tb1" }] }];
    export const terminals = () => [];
    // Translucent light theme matching user's Omarchy glass setup!
    export const theme = () => ({
      background: "#eff2f74d", surface: "#f7f9fc", raised: "#e8edf5", popover: "#ffffff", hover: "#dce3ef",
      border: "#cdd6e4", input: "#c2ccd9", foreground: "#1e2430", muted: "#5a6475", dim: "#7c8596",
      accent: "#3b6fd8", solid: "#1e2430", solid_foreground: "#ffffff", blocked: "#c87a19", working: "#3b6fd8",
      ansi1: "#d14343", ansi2: "#2e8b57", ansi3: "#b58900", ansi4: "#3b6fd8", ansi5: "#8854d0", ansi6: "#1e889b",
    });
    export const watchFolder = () => new Promise(() => {});
    export const window = () => ({ active: true, visible: true });
  `;

  (globalThis as any).__btwTestRun = (cmd: string, args: any) => runCalls.push({ cmd, args });
  (globalThis as any).__btwTestSetShared = (k: string, v: any) => sharedMap.set(k, v);
  (globalThis as any).__btwTestGetShared = (k: string) => sharedMap.get(k);

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "gpui-kit" || specifier === "gpui-base" || specifier === "herdr" || specifier === "websocket") {
        return { url: `btw-pane-mock:${specifier}`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "btw-pane-mock:gpui-kit") return { format: "module", source: gpuiKitSrc, shortCircuit: true };
      if (url === "btw-pane-mock:gpui-base") return { format: "module", source: gpuiBaseSrc, shortCircuit: true };
      if (url === "btw-pane-mock:herdr") return { format: "module", source: herdrSrc, shortCircuit: true };
      if (url === "btw-pane-mock:websocket") return { format: "module", source: websocketSrc, shortCircuit: true };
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
  const collectText = (node: any): string[] => {
    if (!node || typeof node !== "object") return [];
    const out = Array.isArray(node._text) ? [...node._text] : [];
    for (const ch of node._children ?? []) out.push(...collectText(ch));
    return out;
  };
  const collectBgs = (node: any): string[] => {
    if (!node || typeof node !== "object") return [];
    const out = node._bg ? [node._bg] : [];
    for (const ch of node._children ?? []) out.push(...collectBgs(ch));
    return out;
  };

  try {
    const { BtwPane }: any = await import(new URL("../../herdr-app/mods/chat/btw.js", import.meta.url).href);
    const { loadShortcuts, actionName }: any = await import(new URL("../../herdr-app/mods/chat/shortcuts.js", import.meta.url).href);
    const { BTW_QUOTE_SHARED }: any = await import(new URL("../../herdr-app/mods/chat/btw-logic.js", import.meta.url).href);
    await loadShortcuts();

    const cx = {
      focus_handle: () => ({ focus() {}, release() {} }),
      timer: { every: () => ({ cancel() {} }), after: () => ({ cancel() {} }) },
      spawn: () => {},
      notify: () => {},
      bind_keys: () => {},
      write_to_clipboard: (s: string) => { clipboard = s; },
      read_from_clipboard: () => clipboard,
      open_url: () => {},
      stop_propagation: () => {},
    };

    const pane = new BtwPane({
      id: "btw-test-1",
      parentChat: "c-parent",
      parentPane: "p-main",
      parentName: "Antigravity Main",
      provider: "antigravity",
      providerName: "Antigravity",
      cwd: "/tmp/herdr-btw-pane-test/my-repo",
      composeNew: true,
    }, cx);

    try {
      // 1. Empty state renders glass column scrim + centered Side question + composer card
      pane.width = 640;
      const emptyTree = pane.render(cx);
      assert.equal(emptyTree._id, "herdr-btw-pane");
      assert.equal(emptyTree._keyCtx, "HerdrChat");
      const emptyText = collectText(emptyTree).join(" ");
      assert.match(emptyText, /Side question/);
      assert.match(emptyText, /from Antigravity Main/);
      assert.ok(findById(emptyTree, "btw-composer-card"), "empty state should render floating composer card");
      assert.ok(findById(emptyTree, "btw-under-row"), "empty state should render underRow");
      const bgs = collectBgs(emptyTree);
      assert.ok(bgs.some((bg) => /^#eff2f7[0-9a-f]{2}$/i.test(bg) && bg !== "#eff2f74d"), "glass column scrim must render over translucent theme");

      // 2. Active thread with thinking + tool group + host-rendered code block
      pane.applyBtw({
        activeId: "th-1",
        threads: [
          {
            id: "th-1",
            sideId: "aaaaaaaa-1111-2222-3333-444444444444",
            title: "Any new mods?",
            via: "agent",
            updatedAt: Date.now(),
            exchanges: [
              {
                id: "ex-1",
                question: "Any new mods?",
                state: "answered",
                thinking: "Checking mods directory",
                tools: [
                  { id: "t1", name: "list_dir", title: "List mods/", status: "done" },
                  { id: "t2", name: "view_file", title: "Read mods/pet/mod.json", status: "done" },
                ],
                answer: "Found `pet` mod:\n\n```json\n{\"name\": \"pet\"}\n```",
                blocks: [
                  { type: "markdown", text: "Found `pet` mod:" },
                  { type: "code", lang: "json", code: "{\"name\": \"pet\"}\n", lines: [[{ text: "{\"name\": \"pet\"}" }]] },
                ],
                via: "agent",
                error: null,
                model: "gemini-4-neon-high",
                startedAt: Date.now() - 4000,
                endedAt: Date.now() - 1000,
              },
            ],
          },
        ],
      });

      const activeTree = pane.render(cx);
      assert.ok(findById(activeTree, "btw-uwrap-0"), "user bubble should render");
      assert.ok(findById(activeTree, "btw-think-0"), "thinking rail should render");
      assert.ok(findById(activeTree, "btw-grp-0"), "collapsible tool work group should render");
      assert.ok(findById(activeTree, "btw-ans-0"), "assistant answer should render");
      assert.ok(findById(activeTree, "btw-quote-0"), "quote-to-main action should render");
      assert.ok(findById(activeTree, "copy-msg:th-1:ex-1"), "copy markdown button should render");
      assert.ok(findById(activeTree, "copy-chat:th-1:ex-1"), "copy for chat button should render");
      assert.ok(findById(activeTree, "copy-code:th-1-ex-1:1"), "syntax-highlighted codeCard copy button should render");
      assert.equal(pane.input._placeholder, "Ask a follow-up…", "placeholder must dynamically switch to follow-up");

      // 3. Composer box binds HerdrChatComposer + steer (Enter)
      const compBox = findById(activeTree, "btw-composer-box");
      assert.equal(compBox._keyCtx, "HerdrChatComposer");
      assert.ok(compBox._actions.has(actionName("steer")), "Enter (steer) action must be wired on btw composer");

      // 4. Text selection shows floating Quote pill and Ctrl+L quotes directly to main chat!
      pane.onTextSelection("md-th-1-ex-1-0", { text: "Found pet mod", range: { start: 0, end: 15 } }, { itemId: "th-1-ex-1", source: "Found `pet` mod:" }, cx);
      const selTree = pane.render(cx);
      assert.ok(findById(selTree, "btw-sel-quote"), "floating quote-selection pill must show on text selection");
      pane.focusOrQuoteSelection(cx);
      const publishedQuote = sharedMap.get(BTW_QUOTE_SHARED);
      assert.equal(publishedQuote?.chat, "c-parent");
      assert.match(publishedQuote?.text ?? "", /From \/btw \(Any new mods\?\)/);
      assert.match(publishedQuote?.text ?? "", /Found `pet` mod/);
      assert.ok(runCalls.some((r) => r.cmd === "pane.focus" && r.args?.pane === "p-main"), "quoting must focus main chat pane");

      // 5. typeAnywhere focuses composer and types into it
      pane.inputFocused = false;
      pane.typeAnywhere({ key: "w", key_char: "w", modifiers: {} }, cx);
      assert.equal(pane.input.value(), "w");
      assert.ok(pane.input._focusCount >= 1);
    } finally {
      pane.close();
    }
  } finally {
    hooks.deregister();
    delete (globalThis as any).__btwTestRun;
    delete (globalThis as any).__btwTestSetShared;
    delete (globalThis as any).__btwTestGetShared;
  }
});
