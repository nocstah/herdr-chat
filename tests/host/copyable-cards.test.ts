// Rendered copyability & text-selection guarantees for chat cards (herdr-app/mods/chat/cards.js):
// assistant errors, notices, short tool outputs, bash commands, generic args, and plans.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

test("cards.js renders assistant errors, notices, short tool outputs, and plans as selectable and copyable", async () => {
  const gpuiKitSrc = `
    function makeNode(tag, init = {}) {
      const node = {
        _tag: tag, _id: null, _children: [], _mouseDown: new Map(), _clicks: [],
        _selectable: false, _rawHtml: null, _onSelect: null, _text: init.text ?? null,
        _styles: {},
      };
      const proxy = new Proxy(node, {
        get(target, prop) {
          if (prop in target) return target[prop];
          if (prop === "id") return (v) => { target._id = v; return proxy; };
          if (prop === "selectable") return (v = true) => { target._selectable = Boolean(v); return proxy; };
          if (prop === "raw_html") return (v) => { target._rawHtml = v; return proxy; };
          if (prop === "on_selection_change") return (fn) => { target._onSelect = fn; return proxy; };
          if (prop === "on_mouse_down") return (btn, fn) => { target._mouseDown.set(btn, fn); return proxy; };
          if (prop === "on_click") return (fn) => { target._clicks.push(fn); return proxy; };
          if (prop === "child") return (ch) => { if (ch != null) target._children.push(ch); return proxy; };
          if (prop === "children") return (chs) => { if (Array.isArray(chs)) for (const ch of chs) if (ch != null) target._children.push(ch); return proxy; };
          if (prop === "when") return (cond, fn) => (cond ? fn(proxy) : proxy);
          if (prop === "hover") return (fn) => { fn(makeNode("hover")); return proxy; };
          if (prop === "w" || prop === "h" || prop === "min_h" || prop === "pt" || prop === "py") {
            return (v) => { target._styles[prop] = v; return proxy; };
          }
          return () => proxy;
        },
      });
      return proxy;
    }
    export class View {}
    export const div = () => makeNode("div");
    export const image = () => makeNode("image");
    export const svg = () => makeNode("svg");
    export const __makeNode = makeNode;
  `;
  const gpuiBaseSrc = `
    import { div, __makeNode } from "gpui-kit";
    export const v_flex = () => div();
    export const h_flex = () => div();
    export const Scrollbar = { horizontal: () => div(), vertical: () => div() };
    export const TextView = {
      markdown: (id, text) => { const n = __makeNode("TextView", { text }); n._id = id; return n; },
    };
  `;
  const herdrSrc = `
    export const appHome = () => "/tmp/herdr-test-home";
    export const home = () => "/home/noc";
    export const readTextFile = async () => null;
    export const shared = () => null;
    export const notify = () => null;
    export const settings = () => ({ zoom: 1, font_family: "monospace" });
    export const theme = () => ({
      background: "#111111", surface: "#181818", raised: "#222222", hover: "#2a2a2a",
      border: "#333333", input: "#444444", foreground: "#eeeeee", muted: "#aaaaaa",
      dim: "#777777", accent: "#5599ff", selection: "#334466",
      ansi1: "#ff5555", ansi2: "#55ff55", ansi3: "#ffff55", ansi4: "#5555ff", blocked: "#ffaa00", working: "#5599ff",
    });
  `;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "gpui-kit" || specifier === "gpui-base" || specifier === "herdr") {
        return { url: `cards-copy-mock:${specifier}`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "cards-copy-mock:gpui-kit") return { format: "module", source: gpuiKitSrc, shortCircuit: true };
      if (url === "cards-copy-mock:gpui-base") return { format: "module", source: gpuiBaseSrc, shortCircuit: true };
      if (url === "cards-copy-mock:herdr") return { format: "module", source: herdrSrc, shortCircuit: true };
      return nextLoad(url, context);
    },
  });

  const walkAll = (node: any, pred: (n: any) => boolean, out: any[] = []): any[] => {
    if (!node || typeof node !== "object") return out;
    if (pred(node)) out.push(node);
    for (const ch of node._children ?? []) walkAll(ch, pred, out);
    return out;
  };

  try {
    const modUrl = new URL("../../herdr-app/mods/chat/cards.js", import.meta.url).href;
    const { item }: any = await import(modUrl);

    const copied: Array<{ id: string; text: string }> = [];
    const menus: Array<{ id: string | null; text: string }> = [];
    const selections: Array<{ vid: string; sel: any; meta: any }> = [];
    const t = {
      background: "#111111", surface: "#181818", raised: "#222222", hover: "#2a2a2a",
      border: "#333333", input: "#444444", foreground: "#eeeeee", muted: "#aaaaaa",
      dim: "#777777", accent: "#5599ff", selection: "#334466",
      ansi1: "#ff5555", ansi2: "#55ff55", ansi3: "#ffff55", ansi4: "#5555ff", blocked: "#ffaa00", working: "#5599ff",
    };
    const c = {
      t, mono: "monospace", expanded: new Set(["tool-1"]), full: new Map(), cwd: "/tmp", colW: 720, now: Date.now(),
      codeBg: "#111111", line: "#333333", hover: "a-err", plainMode: false, readOnly: false,
      copy: (id: string, text: string) => copied.push({ id, text }),
      copied: () => false,
      setHover: () => {},
      toggle: () => {},
      more: () => {},
      quote: () => {},
      modelName: (m: string) => m,
      messageMenu: (it: any, text: string) => menus.push({ id: it?.id ?? null, text }),
      onSelect: (vid: string, sel: any, meta: any) => selections.push({ vid, sel, meta }),
      color: () => null,
    };
    const cx = { stop_propagation() {} };

    // 1. Assistant error-only turn (like a 404 model-not-found error)
    const errMsg = '404: {"message":"The model `qwen4-35b-a3b-unbound` does not exist."}';
    const errTree = item({ id: "a-err", kind: "assistant", text: "", stopReason: "error", error: errMsg, ts: Date.now() }, c, null, true);
    const errTvs = walkAll(errTree, (n) => n._tag === "TextView");
    assert.equal(errTvs.length, 1);
    assert.equal(errTvs[0]._selectable, true);
    assert.equal(errTvs[0]._rawHtml, false);
    assert.equal(typeof errTvs[0]._onSelect, "function");
    errTvs[0]._onSelect({ text: "qwen4-35b-a3b-unbound" }, cx);
    assert.deepEqual(selections.at(-1), { vid: "err-a-err", sel: { text: "qwen4-35b-a3b-unbound" }, meta: { itemId: "a-err", source: null } });
    const errCopyBtn = walkAll(errTree, (n) => n._id === "copy-err:a-err")[0];
    assert.ok(errCopyBtn, "inline Copy error button should render on assistant errors");
    errCopyBtn._clicks[0]({}, cx);
    assert.deepEqual(copied.at(-1), { id: "err:a-err", text: errMsg });
    const msgCopyBtn = walkAll(errTree, (n) => n._id === "copy-msg:a-err")[0];
    assert.ok(msgCopyBtn, "hover action bar Copy button should copy the error text too");
    msgCopyBtn._clicks[0]({}, cx);
    assert.deepEqual(copied.at(-1), { id: "msg:a-err", text: errMsg });
    assert.equal(typeof errTree._mouseDown.get("right"), "function");
    errTree._mouseDown.get("right")({}, cx);
    assert.deepEqual(menus.at(-1), { id: "a-err", text: errMsg });

    // 2. Warning/error notice item is selectable, has a Copy button, and supports right-click Copy
    const noticeMsg = "Couldn't switch model to bogus/nope: Pi: No matching models";
    const noticeTree = item({ id: "n-1", kind: "notice", level: "warning", text: noticeMsg }, c);
    const noticeTvs = walkAll(noticeTree, (n) => n._tag === "TextView");
    assert.equal(noticeTvs.length, 1);
    assert.equal(noticeTvs[0]._selectable, true);
    const noticeCopyBtn = walkAll(noticeTree, (n) => n._id === "copy-notice:n-1")[0];
    assert.ok(noticeCopyBtn, "warning notice should have a Copy button");
    noticeCopyBtn._clicks[0]({}, cx);
    assert.deepEqual(copied.at(-1), { id: "notice:n-1", text: noticeMsg });
    noticeTree._mouseDown.get("right")({}, cx);
    assert.deepEqual(menus.at(-1), { id: "n-1", text: noticeMsg });

    // 2b. Info compaction notice reserves its copy-button slot at rest so hover causes zero layout jump
    const compactNotice = { id: "n-compact", kind: "notice", level: "info", source: "compaction", text: "Compacting the conversation…" };
    const idleNoticeTree = item(compactNotice, { ...c, hover: null });
    const hoverNoticeTree = item(compactNotice, { ...c, hover: "n-compact" });
    assert.equal(idleNoticeTree._styles.min_h, 22);
    assert.equal(hoverNoticeTree._styles.min_h, 22);
    assert.equal(idleNoticeTree._children.length, 3, "unhovered info notice keeps reserved right copy slot");
    assert.equal(hoverNoticeTree._children.length, 3, "hovered info notice keeps the same 3-slot layout");
    assert.equal(idleNoticeTree._children[0]._styles.pt, 5);
    assert.equal(hoverNoticeTree._children[0]._styles.pt, 5);
    assert.equal(idleNoticeTree._children[1]._styles.py, 2);
    assert.equal(hoverNoticeTree._children[1]._styles.py, 2);
    assert.deepEqual(idleNoticeTree._children[2]._styles, { w: 24, h: 22 });
    assert.deepEqual(hoverNoticeTree._children[2]._styles, { w: 24, h: 22 });
    assert.equal(walkAll(idleNoticeTree, (n) => n._id === "copy-notice:n-compact").length, 0);
    const compactCopyBtn = walkAll(hoverNoticeTree, (n) => n._id === "copy-notice:n-compact")[0];
    assert.ok(compactCopyBtn, "hovered info notice should render Copy button inside the reserved slot");
    compactCopyBtn._clicks[0]({}, cx);
    assert.deepEqual(copied.at(-1), { id: "notice:n-compact", text: "Compacting the conversation…" });

    // 2c. Thinking row reserves its right copy-button slot at rest so hover never re-truncates preview text
    const thinkItem = { id: "th-1", kind: "thinking", text: "Checking layout stability", streaming: false, durationMs: 2000 };
    const idleThinkHead = item(thinkItem, { ...c, hover: null })._children[0];
    const hoverThinkHead = item(thinkItem, { ...c, hover: "th-1" })._children[0];
    assert.equal(idleThinkHead._children.length, hoverThinkHead._children.length);
    assert.deepEqual(idleThinkHead._children.at(-1)._styles, { w: 24, h: 22 });
    assert.deepEqual(hoverThinkHead._children.at(-1)._styles, { w: 24, h: 22 });
    assert.equal(walkAll(idleThinkHead, (n) => n._id === "copy-think:th-1").length, 0);
    const thinkCopyBtn = walkAll(hoverThinkHead, (n) => n._id === "copy-think:th-1")[0];
    assert.ok(thinkCopyBtn, "hovered thinking row should render Copy button inside the reserved slot");
    thinkCopyBtn._clicks[0]({}, cx);
    assert.deepEqual(copied.at(-1), { id: "think:th-1", text: "Checking layout stability" });

    // 3. Short bash tool error (<= 20 lines) renders command & short output selectable + Copy buttons + right-click
    const toolTree = item({
      id: "tool-1",
      kind: "tool",
      name: "bash",
      title: "$ curl http://127.0.0.1:11438/v1/models",
      status: "error",
      detail: { type: "bash", command: "curl http://127.0.0.1:11438/v1/models", exitCode: 7 },
      output: "curl: (7) Failed to connect",
    }, c);
    const toolTvs = walkAll(toolTree, (n) => n._tag === "TextView");
    assert.ok(toolTvs.length >= 2, "both bash command and short output should use selectable TextView");
    assert.ok(toolTvs.every((tv) => tv._selectable === true && tv._rawHtml === false));
    const toolOutCopy = walkAll(toolTree, (n) => n._id === "copy-tool:tool-1")[0];
    assert.ok(toolOutCopy, "short tool output should expose a Copy button");
    toolOutCopy._clicks[0]({}, cx);
    assert.deepEqual(copied.at(-1), { id: "tool:tool-1", text: "curl: (7) Failed to connect" });
    toolTree._mouseDown.get("right")({}, cx);
    assert.equal(menus.at(-1)?.text, "$ curl http://127.0.0.1:11438/v1/models\n\ncurl: (7) Failed to connect");

    // 4. Plan card steps are selectable and copyable
    const planTree = item({
      id: "p-1",
      kind: "plan",
      explanation: "Steps",
      steps: [{ status: "in_progress", text: "Fix copyability" }],
    }, c);
    const planTvs = walkAll(planTree, (n) => n._tag === "TextView");
    assert.equal(planTvs.length, 2);
    assert.ok(planTvs.every((tv) => tv._selectable === true));
    const planCopyBtn = walkAll(planTree, (n) => n._id === "copy-plan:p-1")[0];
    assert.ok(planCopyBtn, "plan card should expose a Copy button");
    planCopyBtn._clicks[0]({}, cx);
    assert.deepEqual(copied.at(-1), { id: "plan:p-1", text: "Steps\n\n[~] Fix copyability" });
  } finally {
    hooks.deregister();
  }
});

test("chrome.js makes folder paths under the agent name (emptyState) and on the chat bar (underRow) clickable to copy", async () => {
  const gpuiKitSrc = `
    function makeNode(tag) {
      const node = { _tag: tag, _id: null, _tip: null, _children: [], _mouseDown: new Map(), _clicks: [] };
      const proxy = new Proxy(node, {
        get(target, prop) {
          if (prop in target) return target[prop];
          if (prop === "id") return (v) => { target._id = v; return proxy; };
          if (prop === "tooltip") return (v) => { target._tip = v; return proxy; };
          if (prop === "on_mouse_down") return (btn, fn) => { target._mouseDown.set(btn, fn); return proxy; };
          if (prop === "on_click") return (fn) => { target._clicks.push(fn); return proxy; };
          if (prop === "child") return (ch) => { if (ch != null) target._children.push(ch); return proxy; };
          if (prop === "children") return (chs) => { if (Array.isArray(chs)) for (const ch of chs) if (ch != null) target._children.push(ch); return proxy; };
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
    export const Popover = { new: () => div() };
    export const Scrollbar = { horizontal: () => div(), vertical: () => div() };
    export const TextView = { markdown: () => div() };
  `;
  const herdrSrc = `
    export const appHome = () => "/tmp/herdr-test-home";
    export const home = () => "/home/noc";
    export const readTextFile = async () => null;
    export const shared = () => null;
    export const notify = () => null;
    export const settings = () => ({ zoom: 1, font_family: "monospace" });
    export const theme = () => ({
      background: "#111111", surface: "#181818", raised: "#222222", hover: "#2a2a2a",
      border: "#333333", input: "#444444", foreground: "#eeeeee", muted: "#aaaaaa",
      dim: "#777777", accent: "#5599ff", selection: "#334466",
      ansi1: "#ff5555", ansi2: "#55ff55", ansi3: "#ffff55", ansi4: "#5555ff", blocked: "#ffaa00", working: "#5599ff",
    });
  `;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "gpui-kit" || specifier === "gpui-base" || specifier === "herdr") {
        return { url: `chrome-copy-mock:${specifier}`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "chrome-copy-mock:gpui-kit") return { format: "module", source: gpuiKitSrc, shortCircuit: true };
      if (url === "chrome-copy-mock:gpui-base") return { format: "module", source: gpuiBaseSrc, shortCircuit: true };
      if (url === "chrome-copy-mock:herdr") return { format: "module", source: herdrSrc, shortCircuit: true };
      return nextLoad(url, context);
    },
  });

  const walkAll = (node: any, pred: (n: any) => boolean, out: any[] = []): any[] => {
    if (!node || typeof node !== "object") return out;
    if (pred(node)) out.push(node);
    for (const ch of node._children ?? []) walkAll(ch, pred, out);
    return out;
  };

  try {
    const modUrl = new URL("../../herdr-app/mods/chat/chrome.js", import.meta.url).href;
    const { emptyState, underRow }: any = await import(modUrl);
    const controls: string[] = [];
    const t = {
      background: "#111111", surface: "#181818", raised: "#222222", hover: "#2a2a2a",
      border: "#333333", input: "#444444", foreground: "#eeeeee", muted: "#aaaaaa",
      dim: "#777777", accent: "#5599ff", selection: "#334466",
      ansi1: "#ff5555", ansi2: "#55ff55", ansi3: "#ffff55", ansi4: "#5555ff", blocked: "#ffaa00", working: "#5599ff",
    };
    const v = {
      cwd: "/home/noc/code/inapse-spaces",
      homeDir: "/home/noc",
      sharedChat: null,
      store: { state: { cwd: "/home/noc/code/inapse-spaces", capabilities: {}, model: { name: "Claude" } } },
      providerId: () => "claude",
      providerName: () => "Claude Code",
      visibleStatuses: () => [],
      hiddenStatuses: () => [],
      control: (what: string) => controls.push(what),
    };
    let stopped = 0;
    const cx = { stop_propagation() { stopped++; } };

    // 1. emptyState path under agent name is clickable and triggers "folder" copy
    const emptyTree = emptyState(v, t);
    const emptyFolder = walkAll(emptyTree, (n) => n._id === "empty-folder")[0];
    assert.ok(emptyFolder, "emptyState should render clickable #empty-folder path");
    assert.equal(emptyFolder._tip, "~/code/inapse-spaces · Click to copy");
    assert.ok(emptyFolder._children.includes("~/code/inapse-spaces"));
    emptyFolder._clicks[0]({}, cx);
    assert.deepEqual(controls, ["folder"]);
    assert.equal(stopped, 1);

    // 2. Shared chat emptyState keeps non-clickable host attribution
    const sharedTree = emptyState({ ...v, sharedChat: { hostName: "Knut" }, sharedMeta: () => ({ hostName: "Knut" }) }, t);
    assert.equal(walkAll(sharedTree, (n) => n._id === "empty-folder").length, 0);

    // 3. underRow folder chip triggers "folder" copy and stops propagation
    const barTree = underRow(v, t, { width: 720 });
    const barFolder = walkAll(barTree, (n) => n._id === "folder")[0];
    assert.ok(barFolder, "underRow should render clickable #folder chip");
    assert.equal(barFolder._tip, "~/code/inapse-spaces · Click to copy");
    barFolder._clicks[0]({}, cx);
    assert.deepEqual(controls, ["folder", "folder"]);
    assert.equal(stopped, 2);
  } finally {
    hooks.deregister();
  }
});
