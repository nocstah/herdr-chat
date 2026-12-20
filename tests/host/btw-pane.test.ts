// Mocked GPUI end-to-end tests for BtwPane: glass column scrim, empty state,
// rich blocks + thinking + tool group rendering, Ctrl+L selection quoting to main,
// Enter submit via HerdrChatComposer, typeAnywhere ergonomics, and the pane's own
// controls (no bar of its own: threads, new, full chat and close sit around the composer).
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

type Harness = {
  BtwPane: any;
  logic: any;
  actionName: (name: string) => string;
  cx: any;
  /** A context whose spawn runs the task (the pane's own constructor gets `cx`, whose spawn does nothing). */
  live: any;
  /** Lets the tasks `live.spawn` started finish. */
  settle: () => Promise<void>;
  sharedMap: Map<string, any>;
  runCalls: Array<{ cmd: string; args: any }>;
  newPane: (over?: Record<string, unknown>) => any;
};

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
const textOf = (node: any): string => collectText(node).join(" ");
const click = (node: any, cx: any) => {
  assert.ok(node, "the element to click exists");
  assert.ok(node._clicks.length > 0, `#${node._id} takes clicks`);
  for (const fn of node._clicks) fn({}, cx);
};

const exchange = (id: string, question: string, over: Record<string, unknown> = {}) => ({
  id, question, state: "answered", thinking: null, tools: [], answer: `Answer to ${question}`, via: "agent", error: null,
  model: "claude-opus-5-5", startedAt: Date.now() - 4000, endedAt: Date.now() - 1000, ...over,
});
const thread = (id: string, exchanges: any[], over: Record<string, unknown> = {}) => ({
  id, sideId: `side-${id}`, title: exchanges[0]?.question ?? id, via: "agent", updatedAt: Date.now(), exchanges, ...over,
});

async function withPanes(run: (h: Harness) => Promise<void>): Promise<void> {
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
    export const TextView = {
      markdown: (id, md) => div().id(id).child(String(md ?? "").replace(/\\\\([\\\\\`*_{}[\\]()#+\\-.!~|<>])/g, "$1")),
    };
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
    // hc connect with a doc.get (hostpane.js getDoc): the layout document a test set, else no core.
    export const exec = async () => globalThis.__btwTestDoc
      ? { code: 0, stdout: JSON.stringify({ jsonrpc: "2.0", id: 2, result: { value: globalThis.__btwTestDoc, version: 1 } }) + "\\n", stderr: "" }
      : { code: 1, stdout: "", stderr: "" };
    export const focused = () => ({ pane: "p-btw", tab: "tb1", space: "s1" });
    export const hc = async () => ({ code: 0, stdout: "", stderr: "" });
    export const home = () => "/tmp/herdr-btw-pane-test";
    export const keys = () => [];
    export const layout = () => globalThis.__btwTestLayout ?? {};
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

  const panes: any[] = [];
  try {
    const { BtwPane }: any = await import(new URL("../../herdr-app/mods/chat/btw.js", import.meta.url).href);
    const { loadShortcuts, actionName }: any = await import(new URL("../../herdr-app/mods/chat/shortcuts.js", import.meta.url).href);
    const logic: any = await import(new URL("../../herdr-app/mods/chat/btw-logic.js", import.meta.url).href);
    await loadShortcuts();

    const cx: any = {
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
    const tasks: Promise<unknown>[] = [];
    const live: any = { ...cx, spawn: (fn: (cx: any) => unknown) => { tasks.push(Promise.resolve().then(() => fn(live)).catch(() => {})); } };
    const settle = async () => {
      while (tasks.length) await tasks.shift();
    };
    const newPane = (over: Record<string, unknown> = {}) => {
      const pane = new BtwPane({
        id: `btw-test-${panes.length + 1}`,
        parentChat: "c-parent",
        parentPane: "p-main",
        parentName: "Antigravity Main",
        provider: "antigravity",
        providerName: "Antigravity",
        cwd: "/tmp/herdr-btw-pane-test/my-repo",
        composeNew: true,
        ...over,
      }, cx);
      pane.width = 640;
      panes.push(pane);
      return pane;
    };
    await run({ BtwPane, logic, actionName, cx, live, settle, sharedMap, runCalls, newPane });
  } finally {
    for (const pane of panes) pane.close();
    hooks.deregister();
    delete (globalThis as any).__btwTestRun;
    delete (globalThis as any).__btwTestSetShared;
    delete (globalThis as any).__btwTestGetShared;
    delete (globalThis as any).__btwTestLayout;
    delete (globalThis as any).__btwTestDoc;
  }
}

test("BtwPane renders glass column, native empty state, rich blocks/tools/thinking, and supports Ctrl+L quote + Enter + typeAnywhere", async () => {
  await withPanes(async ({ cx, actionName, sharedMap, runCalls, newPane, logic }) => {
    const pane = newPane();
    const field = pane.input;

    // 1. Empty state renders glass column scrim + centered Side question + composer card, and no bar of its own
    const emptyTree = pane.render(cx);
    assert.equal(emptyTree._id, "herdr-btw-pane");
    assert.equal(emptyTree._keyCtx, "HerdrChat");
    const emptyText = textOf(emptyTree);
    assert.match(emptyText, /Side question/);
    assert.match(emptyText, /side chat for Antigravity Main/);
    assert.match(emptyText, /Ask a side question…/, "the pane draws the placeholder itself");
    assert.match(emptyText, /\/btw/, "the composer carries the /btw badge");
    assert.match(emptyText, /Read-only/);
    assert.equal(findById(emptyTree, "btw-header"), null, "no top bar of its own");
    assert.equal(findById(emptyTree, "btw-thread-tabs"), null, "no thread bar on top");
    assert.equal(findById(emptyTree, "btw-threads"), null, "no thread chips without threads");
    assert.equal(findById(emptyTree, "btw-new"), null, "nothing to start beside: no New yet");
    assert.ok(findById(emptyTree, "btw-composer-card"), "empty state should render floating composer card");
    assert.ok(findById(emptyTree, "btw-under-row"), "empty state should render underRow");
    const bgs = collectBgs(emptyTree);
    assert.ok(bgs.some((bg) => /^#eff2f7[0-9a-f]{2}$/i.test(bg) && bg !== "#eff2f74d"), "glass column scrim must render over translucent theme");

    // The close button is the pane's own only where the layout has no pane header to close it.
    assert.ok(findById(emptyTree, "btw-close-pane"), "a layout without pane headers gets a close button");
    (globalThis as any).__btwTestLayout = { type: "row", children: [{ id: "sidebar" }, { id: "main", content: { tab: "active", pane: { header: { content: { mod: "pane" } } } } }] };
    pane.paneHeaderAt = 0;
    assert.equal(pane.refreshPaneHeader(), true, "the pane header is noticed");
    assert.equal(findById(pane.render(cx), "btw-close-pane"), null, "the pane header closes the pane: no second close");
    (globalThis as any).__btwTestLayout = { type: "row", children: [{ id: "main", hidden: true, content: { tab: "active", pane: { header: {} } } }] };
    pane.paneHeaderAt = 0;
    assert.equal(pane.refreshPaneHeader(), true, "a hidden block's header doesn't count");
    assert.ok(findById(pane.render(cx), "btw-close-pane"));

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
    assert.equal(findById(activeTree, "btw-quote-all-0"), null, "one answer: nothing more to quote than it");
    assert.ok(findById(activeTree, "copy-msg:th-1:ex-1"), "copy markdown button should render");
    assert.ok(findById(activeTree, "copy-chat:th-1:ex-1"), "copy for chat button should render");
    assert.ok(findById(activeTree, "copy-code:th-1-ex-1:1"), "syntax-highlighted codeCard copy button should render");
    // The placeholder is the pane's own text: the app keeps drawing a field's first placeholder, so a field made
    // again with other words (as this pane once did) went on saying "Ask a side question…".
    const activeText = textOf(activeTree);
    assert.match(activeText, /Ask a follow-up…/, "a thread's composer asks for a follow-up");
    assert.doesNotMatch(activeText, /Ask a side question…/);
    assert.equal(pane.input, field, "the text field is never made again");
    assert.equal(pane.input._placeholder, "", "the field has no placeholder of its own to go stale");
    // One thread: no chips; the row under the composer has New, Full chat, the mode and the model.
    assert.equal(findById(activeTree, "btw-threads"), null);
    assert.equal(findById(activeTree, "btw-header"), null);
    const under = findById(activeTree, "btw-under-row");
    assert.match(textOf(under), /New/);
    assert.match(textOf(under), /Full chat/);
    assert.match(textOf(under), /Read-only/);
    assert.match(textOf(under), /gemini-4-neon-high/);
    assert.ok(findById(under, "btw-promote")._clicks.length > 0, "an answered thread with a side session can open as a full chat");

    // 3. Composer box binds HerdrChatComposer + steer (Enter)
    const compBox = findById(activeTree, "btw-composer-box");
    assert.equal(compBox._keyCtx, "HerdrChatComposer");
    assert.ok(compBox._actions.has(actionName("steer")), "Enter (steer) action must be wired on btw composer");

    // 4. Text selection shows floating Quote pill and Ctrl+L quotes directly to main chat!
    pane.onTextSelection("md-th-1-ex-1-0", { text: "Found pet mod", range: { start: 0, end: 15 } }, { itemId: "th-1-ex-1", source: "Found `pet` mod:" }, cx);
    const selTree = pane.render(cx);
    assert.ok(findById(selTree, "btw-sel-quote"), "floating quote-selection pill must show on text selection");
    pane.focusOrQuoteSelection(cx);
    const publishedQuote = sharedMap.get(logic.BTW_QUOTE_SHARED);
    assert.equal(publishedQuote?.chat, "c-parent");
    assert.match(publishedQuote?.text ?? "", /From \/btw \(Any new mods\?\)/);
    assert.match(publishedQuote?.text ?? "", /Found `pet` mod/);
    assert.ok(runCalls.some((r) => r.cmd === "pane.focus" && r.args?.pane === "p-main"), "quoting must focus main chat pane");

    // 5. typeAnywhere focuses composer and types into it; the placeholder leaves once there is text
    pane.inputFocused = false;
    pane.typeAnywhere({ key: "w", key_char: "w", modifiers: {} }, cx);
    assert.equal(pane.input.value(), "w");
    assert.ok(pane.input._focusCount >= 1);
    assert.doesNotMatch(textOf(pane.render(cx)), /Ask a follow-up…/);
  });
});

test("BtwPane: threads are chips above the composer; New, the chips, Esc, Full chat and the whole-thread quote work", async () => {
  await withPanes(async ({ cx, sharedMap, newPane, logic }) => {
    const pane = newPane({ composeNew: false });
    const th1 = thread("th-1", [exchange("ex-1", "Which port?"), exchange("ex-2", "And the host?")]);
    const th2 = thread("th-2", [exchange("ex-1", "Is it slow?", { state: "asking", answer: "", endedAt: null })]);

    // The first state shows the host's active thread, not simply the oldest.
    pane.applyBtw({ activeId: "th-2", threads: [th1, th2] });
    assert.equal(pane.selectedId, "th-2");
    let tree = pane.render(cx);
    const row = findById(tree, "btw-threads");
    assert.ok(row, "two threads: their chips show");
    assert.ok(findById(row, "btw-tab-th-1") && findById(row, "btw-tab-th-2"));
    assert.equal(findById(tree, "btw-thread-tabs"), null);
    assert.match(textOf(tree), /Answering…/, "an answer on its way: the composer says so");
    assert.ok(findById(tree, "btw-stop-btn"), "the send button stops while it answers");
    assert.equal(findById(tree, "btw-promote")._clicks.length, 0, "no full chat until the answer is in");

    // A chip shows its thread.
    click(findById(tree, "btw-tab-th-1"), cx);
    assert.equal(pane.selectedId, "th-1");
    tree = pane.render(cx);
    assert.match(textOf(tree), /Ask a follow-up…/);
    assert.ok(findById(tree, "btw-send-btn"));
    assert.equal(findById(tree, "btw-quote-all-0"), null, "the whole-thread quote sits under the last answer only");
    click(findById(tree, "btw-quote-all-1"), cx);
    const quote = sharedMap.get(logic.BTW_QUOTE_SHARED);
    assert.equal(quote.chat, "c-parent");
    assert.match(quote.text, /Which port\?[\s\S]*Answer to Which port\?[\s\S]*And the host\?[\s\S]*Answer to And the host\?/);
    assert.ok(Number.isFinite(quote.at), "a quote carries its time, so an old one can be dropped");

    // New: a fresh question beside the threads, whose chips stay to go back by; Esc goes back too.
    click(findById(tree, "btw-new"), cx);
    assert.equal(pane.composingNew, true);
    tree = pane.render(cx);
    assert.match(textOf(tree), /Side question/);
    assert.match(textOf(tree), /Ask a side question…/);
    assert.ok(findById(tree, "btw-threads"), "the chips stay while a new question is written");
    assert.equal(findById(tree, "btw-promote"), null, "nothing to promote yet");
    pane.handleEscape(cx);
    assert.equal(pane.composingNew, false);
    assert.equal(pane.activeThread().id, "th-1");

    // A thread the main chat adds meanwhile is shown; one that goes leaves the host's active one.
    pane.applyBtw({ activeId: "th-2", threads: [th1, th2, thread("th-3", [exchange("ex-1", "Third?")])] });
    assert.equal(pane.selectedId, "th-3");
    pane.applyBtw({ activeId: "th-2", threads: [th1, th2] });
    assert.equal(pane.selectedId, "th-2");

    // A promoted thread says so where the mode is, and can't be promoted twice.
    pane.applyBtw({ activeId: "th-1", threads: [{ ...th1, promoted: true }, th2] });
    pane.selectThread("th-1", cx);
    tree = pane.render(cx);
    assert.match(textOf(findById(tree, "btw-mode")), /Promoted/);
    assert.equal(findById(tree, "btw-promote")._clicks.length, 0);

    // A narrow pane keeps every control, without the words.
    pane.flashText = null;
    pane.width = 300;
    tree = pane.render(cx);
    const under = findById(tree, "btw-under-row");
    assert.ok(findById(under, "btw-new") && findById(under, "btw-promote") && findById(under, "btw-mode"));
    assert.doesNotMatch(textOf(under), /New|Full chat/);
    assert.equal(findById(under, "btw-hint"), null, "no room for the hint when nothing needs saying");
    pane.flash("Copied folder path", cx);
    assert.match(textOf(findById(pane.render(cx), "btw-hint")), /Copied folder path/, "a flash still shows");
  });
});

test("BtwPane: a retry replaces the failed thread, a failed send keeps the text, close closes only its own pane", async () => {
  await withPanes(async ({ cx, live, settle, runCalls, newPane }) => {
    // --- Retry of a first question: asked again as a new thread, and the failed one goes.
    const pane = newPane({ composeNew: false });
    pane.conn.status = "connected";
    const failed = thread("th-1", [exchange("ex-1", "Which port?", { state: "error", answer: "", error: "Claude Code gave no answer." })]);
    const fresh = thread("th-2", [exchange("ex-1", "Which port?", { state: "asking", answer: "", endedAt: null })]);
    pane.applyBtw({ activeId: "th-1", threads: [failed] });
    const ops: Array<[string, any]> = [];
    pane.req = async (op: string, args: any) => {
      ops.push([op, args]);
      if (op === "btw_ask") return { thread: fresh, btw: { activeId: "th-2", threads: [failed, fresh] } };
      if (op === "btw_close") return { btw: { activeId: "th-2", threads: [fresh] } };
      throw new Error(`unexpected ${op}`);
    };
    click(findById(pane.render(cx), "btw-retry-0"), live);
    await settle();
    assert.deepEqual(ops, [["btw_ask", { question: "Which port?" }], ["btw_close", { thread: "th-1" }]]);
    assert.deepEqual(pane.btw.threads.map((t: any) => t.id), ["th-2"], "no dead thread left among the chips");
    assert.equal(pane.selectedId, "th-2");
    assert.equal(pane.flashText, null, "its own cleanup isn't reported as a loss");
    assert.equal(pane.submitting, false);

    // --- Retry of a follow-up stays in its thread.
    const two = thread("th-3", [exchange("ex-1", "Which port?"), exchange("ex-2", "And the host?", { state: "error", answer: "", error: "timed out" })]);
    pane.applyBtw({ activeId: "th-3", threads: [two] });
    ops.length = 0;
    pane.req = async (op: string, args: any) => { ops.push([op, args]); return { thread: two, btw: { activeId: "th-3", threads: [two] } }; };
    pane.retryExchange(two.exchanges[1], two, live);
    await settle();
    assert.deepEqual(ops, [["btw_follow", { thread: "th-3", question: "And the host?" }]]);

    // --- A send that fails: the text comes back, and the line says why.
    pane.applyBtw({ activeId: "th-3", threads: [thread("th-3", [exchange("ex-1", "Which port?")])] });
    pane.req = async () => { throw new Error("the side session could not start"); };
    pane.input.set_value("and the host?");
    pane.submit(live);
    assert.equal(pane.input.value(), "", "the field clears at once");
    await settle();
    assert.equal(pane.input.value(), "and the host?");
    assert.deepEqual([pane.flashText.text, pane.flashText.err], ["the side session could not start", true]);
    assert.equal(pane.submitting, false);
    // … not over what the person typed meanwhile.
    pane.input.set_value("first");
    pane.req = async () => { pane.input.set_value("typed meanwhile"); throw new Error("no"); };
    pane.submit(live);
    await settle();
    assert.equal(pane.input.value(), "typed meanwhile");
    // Not connected: said in the person's words, not the link's.
    pane.conn.status = "reconnecting";
    pane.input.set_value("again");
    pane.req = async () => { throw new Error("not connected to the host"); };
    pane.submit(live);
    await settle();
    assert.equal(pane.flashText.text, "Not connected to the main chat");
    assert.match(textOf(pane.render(cx)), /Not connected to the main chat/);
    // While an answer is on its way, nothing is sent.
    pane.conn.status = "connected";
    pane.applyBtw({ activeId: "th-3", threads: [thread("th-3", [exchange("ex-1", "Which port?", { state: "asking", answer: "", endedAt: null })])] });
    ops.length = 0;
    pane.req = async (op: string, args: any) => { ops.push([op, args]); return {}; };
    pane.input.set_value("too early");
    pane.submit(live);
    await settle();
    assert.equal(ops.length, 0);
    assert.equal(pane.input.value(), "too early");
    assert.equal(pane.flashText.err, true);

    // --- A promoted thread carries on in its own tab: what is typed under it is a new side question, and its
    // failed follow-up is asked again as one too (the promoted thread stays).
    const kept = { ...thread("th-9", [exchange("ex-1", "Which port?"), exchange("ex-2", "And the host?", { state: "error", answer: "", error: "This side question moved to its own tab." })]), promoted: true };
    const next = thread("th-10", [exchange("ex-1", "one more", { state: "asking", answer: "", endedAt: null })]);
    pane.applyBtw({ activeId: "th-9", threads: [kept] });
    pane.selectThread("th-9", cx);
    pane.input.set_value("");
    pane.flashText = null;
    assert.match(textOf(pane.render(cx)), /Ask a new side question…/);
    assert.match(textOf(pane.render(cx)), /carries on in its own tab/);
    ops.length = 0;
    pane.req = async (op: string, args: any) => {
      ops.push([op, args]);
      return op === "btw_ask" ? { thread: next, btw: { activeId: "th-10", threads: [kept, next] } } : {};
    };
    pane.input.set_value("one more");
    pane.submit(live);
    await settle();
    assert.deepEqual(ops, [["btw_ask", { question: "one more" }]]);
    assert.equal(pane.selectedId, "th-10");
    pane.applyBtw({ activeId: "th-9", threads: [kept] });
    ops.length = 0;
    pane.retryExchange(kept.exchanges[1], kept, live);
    await settle();
    assert.deepEqual(ops, [["btw_ask", { question: "And the host?" }]], "no follow-up into a promoted thread, and it is not closed");

    // --- A question the person stopped is a quiet line with "Ask again", not a failure.
    const stoppedTh = thread("th-s", [exchange("ex-1", "Is it slow?", { state: "error", answer: "", error: "Canceled." })]);
    pane.applyBtw({ activeId: "th-s", threads: [stoppedTh] });
    pane.selectThread("th-s", cx);
    let stoppedTree = pane.render(cx);
    assert.match(textOf(findById(stoppedTree, "btw-stopped-0")), /Stopped[\s\S]*Ask again/);
    assert.doesNotMatch(textOf(stoppedTree), /Canceled/);
    ops.length = 0;
    pane.req = async (op: string, args: any) => { ops.push([op, args]); return {}; };
    click(findById(stoppedTree, "btw-retry-0"), live);
    await settle();
    assert.deepEqual(ops, [["btw_ask", { question: "Is it slow?" }]]);
    // A real failure keeps its box and its words.
    pane.applyBtw({ activeId: "th-s", threads: [thread("th-s", [exchange("ex-1", "Is it slow?", { state: "error", answer: "", error: "Claude Code gave no answer." })])] });
    stoppedTree = pane.render(cx);
    assert.equal(findById(stoppedTree, "btw-stopped-0"), null);
    assert.match(textOf(stoppedTree), /Claude Code gave no answer\./);

    // --- Threads that vanish without the person closing them are reported; ones they closed are not.
    pane.flashText = null;
    pane.applyBtw(null);
    assert.match(pane.flashText.text, /discarded its side threads/);
    assert.match(textOf(pane.render(cx)), /Side question/, "the pane is back at a first question");
    pane.applyBtw({ activeId: "th-9", threads: [thread("th-9", [exchange("ex-1", "Q?")])] });
    pane.flashText = null;
    pane.req = async () => ({ btw: null });
    pane.closeThread("th-9", live);
    await settle();
    assert.equal(pane.btw, null);
    assert.equal(pane.flashText, null);

    // --- Close: its own pane by id, then the main chat's gets the keyboard; a second click does nothing.
    pane.place = { pane: "p-btw", tab: "tb1", space: "s1" };
    ops.length = 0;
    pane.req = async (op: string, args: any) => { ops.push([op, args]); return {}; };
    runCalls.length = 0;
    pane.closePane(live);
    pane.closePane(live);
    await settle();
    assert.deepEqual(ops.map((o) => o[0]), ["btw_pane_closed"]);
    assert.deepEqual(runCalls, [{ cmd: "pane.close", args: { pane: "p-btw" } }, { cmd: "pane.focus", args: { pane: "p-main" } }]);

    // A pane that doesn't know its place yet finds it in the layout document …
    const early = newPane({ id: "btw-early" });
    (globalThis as any).__btwTestDoc = { spaces: [{ id: "s1", tabs: [{ id: "tb1", root: { id: "split", children: [
      { id: "p-main", content: { mod: "chat", props: { chat: "c-parent" } } },
      { id: "p-btw", content: { mod: "chat", props: { btw: { id: "btw-early" } } } },
    ] } }] }] };
    runCalls.length = 0;
    early.closePane(live);
    await settle();
    assert.deepEqual(runCalls[0], { cmd: "pane.close", args: { pane: "p-btw" } });

    // … and one that can't closes nothing (never an unnamed pane.close, which takes the focused pane) and says so.
    const lost = newPane({ id: "btw-lost" });
    delete (globalThis as any).__btwTestDoc;
    runCalls.length = 0;
    lost.closePane(live);
    await settle();
    assert.deepEqual(runCalls, []);
    assert.equal(lost.closingExplicit, false, "it can be tried again");
    assert.equal(lost.flashText.err, true);
  });
});

test("BtwPane: the main chat ending is said, with a way out", async () => {
  await withPanes(async ({ cx, live, settle, runCalls, newPane }) => {
    const pane = newPane({ composeNew: false });
    pane.place = { pane: "p-btw", tab: "tb1", space: "s1" };
    pane.applyBtw({ activeId: "th-1", threads: [thread("th-1", [exchange("ex-1", "Q?")])] });
    assert.equal(findById(pane.render(cx), "btw-ended-close"), null);
    pane.conn.status = "stopped";
    const tree = pane.render(cx);
    assert.match(textOf(tree), /The main chat ended/);
    runCalls.length = 0;
    click(findById(tree, "btw-ended-close"), live);
    await settle();
    assert.deepEqual(runCalls[0], { cmd: "pane.close", args: { pane: "p-btw" } }, "closing needs no host");

    // A link that is only slow says so in the hint after a moment, not at once.
    const slow = newPane({ composeNew: false });
    slow.applyBtw({ activeId: "th-1", threads: [thread("th-1", [exchange("ex-1", "Q?")])] });
    slow.conn.status = "reconnecting";
    slow.connSince = Date.now();
    assert.doesNotMatch(textOf(slow.render(cx)), /Reconnecting/);
    slow.connSince = Date.now() - 5000;
    assert.match(textOf(slow.render(cx)), /Reconnecting to the main chat…/);
  });
});

test("btw-logic: which thread shows, a split still on its way, stale quotes, model names", async () => {
  // @ts-ignore — plain JS mod logic tested directly in Node
  const { reconcileBtwSelection, btwSplitPending, btwQuoteStale, btwPaneName, BTW_PANE_PENDING_MS, BTW_QUOTE_TTL_MS } = await import("../../herdr-app/mods/chat/btw-logic.js");
  // @ts-ignore
  const { modelLabel } = await import("../../herdr-app/mods/chat/model-label.js");
  const t = (id: string) => ({ id, exchanges: [] });
  const btw = (activeId: string | null, ...ids: string[]) => ({ activeId, threads: ids.map(t) });

  // A stop the person asked for isn't counted or shown as a failure; anything else is.
  // @ts-ignore
  const { btwExchangeStopped, btwStatusSummary } = await import("../../herdr-app/mods/chat/btw-logic.js");
  assert.equal(btwExchangeStopped({ state: "error", error: "Canceled." }), true);
  assert.equal(btwExchangeStopped({ state: "error", error: "Side question was canceled." }), true);
  assert.equal(btwExchangeStopped({ state: "error", error: "Claude Code gave no answer." }), false);
  assert.equal(btwExchangeStopped({ state: "answered", error: "Canceled." }), false);
  assert.deepEqual(
    btwStatusSummary({ threads: [{ exchanges: [{ state: "error", error: "Canceled." }] }, { exchanges: [{ state: "error", error: "timed out" }] }] }),
    { total: 2, asking: 0, answered: 0, errors: 1 },
  );

  // The pane header's name says whose side chat it is.
  assert.equal(btwPaneName("  Fix   the login "), "/btw · Fix the login");
  assert.equal(btwPaneName(null), "/btw");
  assert.equal(btwPaneName(""), "/btw");
  assert.equal(btwPaneName("x".repeat(60)), `/btw · ${"x".repeat(39)}…`);

  // No threads: nothing to select; a new question stays a new question.
  assert.deepEqual(reconcileBtwSelection({ btw: null, selectedId: "a", composingNew: true, first: true }), { selectedId: null, composingNew: true, follow: false });
  assert.deepEqual(reconcileBtwSelection({ btw: { activeId: null, threads: [] }, selectedId: "a" }), { selectedId: null, composingNew: false, follow: false });
  // The first state: the thread asked for, else the host's active one, else the newest; never just the oldest.
  assert.deepEqual(reconcileBtwSelection({ btw: btw("b", "a", "b", "c"), first: true }), { selectedId: "b", composingNew: false, follow: true });
  assert.deepEqual(reconcileBtwSelection({ btw: btw("b", "a", "b", "c"), selectedId: "c", first: true }), { selectedId: "c", composingNew: false, follow: true });
  assert.deepEqual(reconcileBtwSelection({ btw: btw(null, "a", "b", "c"), selectedId: "gone", first: true, composingNew: true }), { selectedId: "c", composingNew: false, follow: true });
  // Later: a new thread is shown (the newest of several), even from a new question's draft.
  assert.deepEqual(reconcileBtwSelection({ prevIds: ["a"], btw: btw("a", "a", "b", "c"), selectedId: "a" }), { selectedId: "c", composingNew: false, follow: true });
  assert.deepEqual(reconcileBtwSelection({ prevIds: ["a"], btw: btw("a", "a", "b"), selectedId: null, composingNew: true }), { selectedId: "b", composingNew: false, follow: true });
  // Nothing new: the selection stays; so does a new question's draft.
  assert.deepEqual(reconcileBtwSelection({ prevIds: ["a", "b"], btw: btw("b", "a", "b"), selectedId: "a" }), { selectedId: "a", composingNew: false, follow: false });
  assert.deepEqual(reconcileBtwSelection({ prevIds: ["a", "b"], btw: btw("b", "a", "b"), selectedId: "a", composingNew: true }), { selectedId: "a", composingNew: true, follow: false });
  // The shown thread went: the host's active one, unless a new question is being written.
  assert.deepEqual(reconcileBtwSelection({ prevIds: ["a", "b", "c"], btw: btw("b", "b", "c"), selectedId: "a" }), { selectedId: "b", composingNew: false, follow: true });
  assert.deepEqual(reconcileBtwSelection({ prevIds: ["a", "b", "c"], btw: btw("gone", "b", "c"), selectedId: "a" }), { selectedId: "c", composingNew: false, follow: true });
  assert.deepEqual(reconcileBtwSelection({ prevIds: ["a", "b"], btw: btw("b", "b"), selectedId: "a", composingNew: true }), { selectedId: null, composingNew: true, follow: false });

  // A second /btw while the first split's pane hasn't published itself must not split again.
  const now = 1_000_000;
  assert.equal(btwSplitPending({ btwId: "x", at: now - 10 }, now), true);
  assert.equal(btwSplitPending({ btwId: "x", at: now - BTW_PANE_PENDING_MS + 1 }, now), true);
  assert.equal(btwSplitPending({ btwId: "x", at: now - BTW_PANE_PENDING_MS }, now), false, "a split that never showed up doesn't block for ever");
  assert.equal(btwSplitPending({ btwId: "x", at: now + 5000 }, now), false, "a clock that went back doesn't block");
  assert.equal(btwSplitPending(null, now), false);
  assert.equal(btwSplitPending({ btwId: "x" }, now), false);

  // A quote nobody picked up is dropped, so it can't land in a composer minutes later.
  assert.equal(btwQuoteStale({ id: "q", chat: "c", text: "> x", at: now - 1000 }, now), false);
  assert.equal(btwQuoteStale({ id: "q", chat: "c", text: "> x", at: now - BTW_QUOTE_TTL_MS - 1 }, now), true);
  assert.equal(btwQuoteStale({ id: "q", chat: "c", text: "> x" }, now), true, "one without a time is old");
  assert.equal(btwQuoteStale({ id: "q", chat: "c", text: "> x", at: now + BTW_QUOTE_TTL_MS + 1 }, now), true);
  assert.equal(btwQuoteStale(null, now), false);

  assert.equal(modelLabel("claude-opus-5-5"), "Opus 5.5");
  assert.equal(modelLabel("claude-fable-5-2[1m]"), "Fable 5.2");
  assert.equal(modelLabel("claude-sonnet-5-5-20261001"), "Sonnet 5.5");
  assert.equal(modelLabel("Claude Haiku 4.5"), "Haiku 4.5");
  assert.equal(modelLabel("gemini-4-neon-high"), "gemini-4-neon-high");
});
