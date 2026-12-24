// Native TextView selection state, quoting, and message context menu (herdr-app/mods/chat/selcopy.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
// @ts-expect-error a plain JS module of the mod's
import { activityMenuItems, activityRowIds, agentSelectionForChat, appendQuoteToDraft, assistantCopyText, assistantErrorText, formatActivityLog, formatSelectionQuote, isAgentOutputItem, messageMenuItems, noticeText, placeSelectionPill, planCopyText, quotaErrorCopyText, selectionForQuote, toolCopyText, updateCodeSelection, updateSelection, visibleActivityEntries } from "../../herdr-app/mods/chat/selcopy.js";

const plainText = (s: string) =>
  s.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[*_`~#>|•]/g, " ").replace(/^\s*[-+]\s+/gm, " ")
    .replace(/\s+/g, " ").trim().toLowerCase();

test("updateSelection tracks active TextView selection, extracts Markdown slice, and ignores clears from other views", () => {
  const src = "See **important** and `code` here.";
  const start = src.indexOf("**important**");
  const end = start + "**important**".length;
  const s1 = updateSelection(null, "md-1-0", { text: "important", range: { start, end }, position: { x: 120, y: 240 } }, { itemId: "m1", source: src });
  assert.deepEqual(s1, {
    viewId: "md-1-0",
    itemId: "m1",
    text: "important",
    markdown: "**important**",
    range: { start, end },
    position: { x: 120, y: 240 },
  });

  // A null/clear from a different TextView must not wipe out the newer selection.
  assert.deepEqual(updateSelection(s1, "md-0-0", null), s1);
  // Clearing the owning TextView clears it.
  assert.equal(updateSelection(s1, "md-1-0", null), null);
  // Out-of-bounds range falls back cleanly to markdown: null while keeping plain text.
  const s2 = updateSelection(null, "md-2-0", { text: "hello", range: { start: 0, end: 999 } }, { itemId: "m2", source: "hi" });
  assert.equal(s2.markdown, null);
  assert.equal(s2.text, "hello");
});

test("selectionForQuote prefers live selection on the target message, then clipboard substring, else null", () => {
  const whole = "First line with **bold words** and more details here.";
  const sel = updateSelection(null, "md-a-0", { text: "bold words", range: { start: 16, end: 30 } }, { itemId: "a1", source: whole });
  assert.deepEqual(selectionForQuote(sel, "a1", whole, "unrelated clipboard", plainText), {
    body: "**bold words**",
    source: "selection",
  });
  // Selection from another message does not bleed into a different message's Quote.
  assert.equal(selectionForQuote(sel, "a2", whole, "unrelated clipboard", plainText), null);
  // Falls back to clipboard snippet matching the message when no live selection exists.
  assert.deepEqual(selectionForQuote(null, "a1", whole, "bold words and more", plainText), {
    body: "bold words and more",
    source: "clipboard",
  });
});

test("messageMenuItems: Copy for the selection (its start in the label), then Copy message and Copy for chat; none without either", () => {
  const items = messageMenuItems("Alpha  beta\ngamma delta epsilon zeta eta theta", "**The** whole [answer](file:///a/b.ts).");
  assert.deepEqual(items.map((i: { id: string }) => i.id), ["copy", "copy-message", "copy-chat"]);
  assert.equal(items[0].label, "Copy “Alpha beta gamma delta epsi…”");
  assert.equal(items[0].text, "Alpha  beta\ngamma delta epsilon zeta eta theta");
  assert.equal(items[1].text, "**The** whole [answer](file:///a/b.ts).");
  assert.equal(items[2].label, "Copy for chat");
  assert.equal(items[2].icon, "message-circle");
  assert.equal(items[2].text, "The whole answer.");
  assert.deepEqual(messageMenuItems(null, "x").map((i: { id: string }) => i.id), ["copy-message", "copy-chat"]);
  assert.deepEqual(messageMenuItems(null, ""), []);
  // A card with a readable version of a raw text (another agent's event, answers to Codex) offers the raw text as well.
  assert.deepEqual(messageMenuItems(null, "Done", "<event>Done</event>").map((i: { label: string }) => i.label), ["Copy message", "Copy for chat", "Copy original"]);
});

test("activityMenuItems, formatActivityLog, and activityRowIds support Activity drawer selection and copy", () => {
  const items = activityMenuItems(
    "/home/noc/code/kaze/themes/sakura/NOTICE.txt",
    "Read /home/noc/code/kaze/themes/sakura/NOTICE.txt",
    "16:09:49  Read /a\n16:10:01  Read /home/noc/code/kaze/themes/sakura/NOTICE.txt",
  );
  assert.deepEqual(items.map((i: { id: string }) => i.id), ["copy", "copy-entry", "copy-all"]);
  assert.equal(items[0].label, "Copy “/home/noc/code/kaze/themes/…”");
  assert.equal(items[0].text, "/home/noc/code/kaze/themes/sakura/NOTICE.txt");
  assert.equal(items[1].label, "Copy entry");
  assert.equal(items[2].label, "Copy all activity");

  // Single-entry activity log omits redundant Copy all.
  assert.deepEqual(activityMenuItems(null, "Running command... 1s", null).map((i: { id: string }) => i.id), ["copy-entry"]);
  assert.deepEqual(activityMenuItems(null, "Running command... 1s", "Running command... 1s").map((i: { id: string }) => i.id), ["copy-entry"]);

  // Activity selection never bleeds into an assistant message's Quote.
  const actSel = updateSelection(null, "act-md-1000-0", { text: "notice.txt" }, { itemId: "activity" });
  assert.equal(selectionForQuote(actSel, "a1", "Full answer mentioning notice.txt", "", plainText), null);

  // formatActivityLog formats HH:MM:SS + text and skips blank entries.
  const t1 = new Date(2026, 10, 29, 16, 9, 49).getTime();
  const t2 = new Date(2026, 10, 29, 16, 10, 1).getTime();
  assert.equal(
    formatActivityLog([
      { ts: t1, text: "Read /a/b.toml" },
      { ts: t1, text: "   " },
      { ts: t2, text: "$ grep -rn foo ." },
    ]),
    "16:09:49  Read /a/b.toml\n16:10:01  $ grep -rn foo .",
  );
  assert.equal(formatActivityLog([]), "");

  // activityRowIds gives unique IDs for same-ms timestamps and stays stable when oldest entries rotate out.
  const initial = [{ ts: 1000 }, { ts: 2000 }, { ts: 2000 }, { ts: 3000 }];
  const ids1 = activityRowIds(initial);
  assert.deepEqual(ids1, ["act-md-1000-0", "act-md-2000-0", "act-md-2000-1", "act-md-3000-0"]);
  const rotated = [...initial.slice(1), { ts: 4000 }];
  const ids2 = activityRowIds(rotated);
  assert.deepEqual(ids2.slice(0, 3), ids1.slice(1));

  // visibleActivityEntries keeps trailing placeholders while working, and strips them once settled.
  const logWithTail = [
    { ts: 1000, kind: "tool", text: "Read /a/b.toml" },
    { ts: 2000, kind: "status", text: "Workspace check complete" },
    { ts: 3000, kind: "status", text: "Working..." },
    { ts: 4000, kind: "status", text: "Loading..." },
  ];
  assert.equal(visibleActivityEntries(logWithTail, true).length, 4);
  assert.deepEqual(visibleActivityEntries(logWithTail, false).map((e: { text: string }) => e.text), [
    "Read /a/b.toml",
    "Workspace check complete",
  ]);
  assert.deepEqual(visibleActivityEntries([{ ts: 1000, kind: "status", text: "Working... 4s" }], false), []);
  assert.deepEqual(visibleActivityEntries([{ ts: 1000, kind: "status", text: "Loading..." }], false), []);
  assert.deepEqual(visibleActivityEntries([{ ts: 1000, kind: "status", text: "Loading… 2s" }], false), []);
  assert.deepEqual(visibleActivityEntries([{ ts: 1000, kind: "status", text: "2/4 steps · Loading... 1s" }], false), []);
  assert.deepEqual(visibleActivityEntries([{ ts: 1000, kind: "status", text: "3/5 steps · Working... 2s" }], false), []);
  assert.equal(visibleActivityEntries([{ ts: 1000, kind: "status", text: "Loading..." }], true).length, 1);
});

test("updateCodeSelection, isAgentOutputItem, and agentSelectionForChat accept agent outputs and ignore user bubbles", () => {
  const c1 = updateCodeSelection(null, "a1:0", { text: "const x = 1;", itemId: "a1", lang: "ts", position: { x: 200, y: 300 } });
  assert.deepEqual(c1, { key: "a1:0", itemId: "a1", text: "const x = 1;", lang: "ts", position: { x: 200, y: 300 } });
  // Clears from a different code block must not drop the active code selection.
  assert.deepEqual(updateCodeSelection(c1, "a2:0", null), c1);
  // Whitespace-only selection clears the matching key.
  assert.equal(updateCodeSelection(c1, "a1:0", { text: "   \n  " }), null);

  const items = new Map<string, any>([
    ["u1", { id: "u1", kind: "user", text: "Fix the bug" }],
    ["r1", { id: "r1", kind: "user", from: "t7 review", text: "Found an issue" }],
    ["r2", { id: "r2", kind: "user", text: '<hc from="t8">Done checking</hc>' }],
    ["a1", { id: "a1", kind: "assistant", text: "The **token** expired." }],
    ["t1", { id: "t1", kind: "thinking", text: "Let me trace the auth flow." }],
    ["x1", { id: "x1", kind: "custom", text: "Custom extension output" }],
    ["n1", { id: "n1", kind: "notice", text: "Connected" }],
  ]);
  const getItem = (id: string) => items.get(id) ?? null;

  assert.equal(isAgentOutputItem(items.get("u1")), false);
  assert.equal(isAgentOutputItem(items.get("n1")), false);
  assert.equal(isAgentOutputItem(items.get("a1")), true);
  assert.equal(isAgentOutputItem(items.get("t1")), true);
  assert.equal(isAgentOutputItem(items.get("r1")), true);
  assert.equal(isAgentOutputItem(items.get("r2")), true);
  assert.equal(isAgentOutputItem(items.get("x1")), true);

  // Assistant prose selection is eligible inside the timeline.
  const assistantSel = updateSelection(null, "md-a1", { text: "token", range: { start: 4, end: 13 }, position: { x: 300, y: 200 } }, { itemId: "a1", source: "The **token** expired." });
  assert.deepEqual(agentSelectionForChat(assistantSel, null, getItem), {
    kind: "text",
    itemId: "a1",
    text: "token",
    markdown: "**token**",
    lang: null,
    position: { x: 300, y: 200 },
    inTimeline: true,
  });

  // User prompt bubble selection never triggers the agent-output notification.
  const userSel = updateSelection(null, "md-u1", { text: "Fix the bug", position: { x: 300, y: 120 } }, { itemId: "u1", source: "Fix the bug" });
  assert.equal(agentSelectionForChat(userSel, null, getItem), null);

  // Subagent report, thinking, and custom items are eligible.
  const reportSel = updateSelection(null, "rp-r1", { text: "Found an issue" }, { itemId: "r1", source: "Found an issue" });
  assert.equal(agentSelectionForChat(reportSel, null, getItem)?.itemId, "r1");
  const thinkSel = updateSelection(null, "th-t1", { text: "trace the auth" }, { itemId: "t1", source: "Let me trace the auth flow." });
  assert.equal(agentSelectionForChat(thinkSel, null, getItem)?.itemId, "t1");

  // Activity drawer selection is eligible, docked above the composer (inTimeline: false).
  const actSel = updateSelection(null, "act-md-1000-0", { text: "pytest failed" }, { itemId: "activity" });
  assert.equal(agentSelectionForChat(actSel, null, getItem)?.inTimeline, false);

  // Code block selection is eligible and takes priority when active.
  assert.deepEqual(agentSelectionForChat(null, c1, getItem), {
    kind: "code",
    itemId: "a1",
    text: "const x = 1;",
    lang: "ts",
    markdown: null,
    position: { x: 200, y: 300 },
    inTimeline: true,
  });
});

test("formatSelectionQuote and appendQuoteToDraft format prose, inline code, and fenced code blocks cleanly", () => {
  // Prose prefers Markdown slice and preserves blank lines inside the quote.
  assert.equal(
    formatSelectionQuote({ kind: "text", text: "bold\n\nsecond", markdown: "**bold**\n\nsecond" }),
    "> **bold**\n>\n> second",
  );

  // Single-line code selection uses inline code inside a quote (and escapes embedded backticks).
  assert.equal(
    formatSelectionQuote({ kind: "code", text: "  const x = 1;  ", lang: "ts" }),
    "> `const x = 1;`",
  );
  assert.equal(
    formatSelectionQuote({ kind: "code", text: "const s = `hi`;", lang: "ts" }),
    "> ``const s = `hi`;``",
  );

  // Multi-line code selection wraps in a fenced block with language and preserves indentation.
  assert.equal(
    formatSelectionQuote({ kind: "code", text: "\n  if (ok) {\n    run();\n  }\n", lang: "ts" }),
    "> ```ts\n>   if (ok) {\n>     run();\n>   }\n> ```",
  );

  // Nested triple backticks widen the fence automatically.
  assert.equal(
    formatSelectionQuote({ kind: "code", text: "```md\nhello\n```", lang: "markdown" }),
    "> ````markdown\n> ```md\n> hello\n> ```\n> ````",
  );

  // Appending to an empty draft vs an existing draft stacks quotes cleanly with trailing blank line.
  const q1 = formatSelectionQuote({ kind: "text", text: "first part" });
  const q2 = formatSelectionQuote({ kind: "text", text: "second part" });
  const d1 = appendQuoteToDraft("", q1);
  assert.equal(d1, "> first part\n\n");
  assert.equal(appendQuoteToDraft(`${d1}Compare with:`, q2), "> first part\n\nCompare with:\n\n> second part\n\n");
});

test("placeSelectionPill positions near the selection, flips near the bottom, tracks scroll, and calibrates zoom", () => {
  const bounds = { x: 240, y: 40, width: 800, height: 600 };

  // Normal middle placement: centered on cursor X, 14 px below cursor Y.
  assert.deepEqual(
    placeSelectionPill({ position: { x: 640, y: 300 }, bounds, zoom: 1, viewW: 800, viewH: 600, pillW: 190, pillH: 28 }),
    { left: 305, top: 274 },
  );

  // Near bottom of timeline: flips above cursor instead of overlapping the composer edge.
  assert.deepEqual(
    placeSelectionPill({ position: { x: 640, y: 610 }, bounds, zoom: 1, viewW: 800, viewH: 600, pillW: 190, pillH: 28 }),
    { left: 305, top: 528 },
  );

  // Clamped horizontally to left and right edges.
  assert.equal(
    placeSelectionPill({ position: { x: 245, y: 300 }, bounds, zoom: 1, viewW: 800, viewH: 600, pillW: 190, pillH: 28 })?.left,
    12,
  );
  assert.equal(
    placeSelectionPill({ position: { x: 1035, y: 300 }, bounds, zoom: 1, viewW: 800, viewH: 600, pillW: 190, pillH: 28 })?.left,
    598,
  );

  // Scrolling down moves the pill up by scrollDelta; scrolling out of view falls back to docked (null).
  assert.deepEqual(
    placeSelectionPill({ position: { x: 640, y: 300 }, bounds, zoom: 1, viewW: 800, viewH: 600, scrollDelta: 80, pillW: 190, pillH: 28 }),
    { left: 305, top: 194 },
  );
  assert.equal(
    placeSelectionPill({ position: { x: 640, y: 300 }, bounds, zoom: 1, viewW: 800, viewH: 600, scrollDelta: 400, pillW: 190, pillH: 28 }),
    null,
  );

  // Self-calibrates when GPUI reports zoomed window bounds (e.g. zoom 1.25 -> 1000 px wide for 800 layout px).
  const zoomedBounds = { x: 300, y: 50, width: 1000, height: 750 };
  assert.deepEqual(
    placeSelectionPill({ position: { x: 800, y: 375 }, bounds: zoomedBounds, zoom: 1.25, viewW: 800, viewH: 600, pillW: 190, pillH: 28 }),
    { left: 305, top: 274 },
  );

  // Missing pointer position (Select-All) or bounds docks cleanly above the composer (null).
  assert.equal(placeSelectionPill({ position: null, bounds, zoom: 1, viewW: 800, viewH: 600 }), null);
  assert.equal(placeSelectionPill({ position: { x: 640, y: 300 }, bounds: null, zoom: 1, viewW: 800, viewH: 600 }), null);
});

test("CodeView reports settled code selections (drag, double-click, clear) to the owning chat view", async () => {
  const gpuiKitSrc = `
    function makeNode(tag) {
      const node = { _tag: tag, _id: null, _children: [], _mouseDown: new Map(), _winMouseMove: [], _winMouseUp: new Map(), _mouseDownOut: [], _actions: new Map() };
      const proxy = new Proxy(node, {
        get(target, prop) {
          if (prop in target) return target[prop];
          if (prop === "id") return (v) => { target._id = v; return proxy; };
          if (prop === "on_mouse_down") return (btn, fn) => { target._mouseDown.set(btn, fn); return proxy; };
          if (prop === "on_window_mouse_move") return (fn) => { target._winMouseMove.push(fn); return proxy; };
          if (prop === "on_window_mouse_up") return (btn, fn) => { target._winMouseUp.set(btn, fn); return proxy; };
          if (prop === "on_mouse_down_out") return (fn) => { target._mouseDownOut.push(fn); return proxy; };
          if (prop === "on_action") return (a, fn) => { target._actions.set(a, fn); return proxy; };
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
    export const Scrollbar = { horizontal: () => div(), vertical: () => div() };
    export const TextView = { markdown: () => div() };
  `;
  const herdrSrc = `
    export const appHome = () => "/tmp/herdr-test-home";
    export const settings = () => ({ zoom: 1 });
    export const theme = () => ({
      background: "#111111", surface: "#181818", raised: "#222222", hover: "#2a2a2a",
      border: "#333333", input: "#444444", foreground: "#eeeeee", muted: "#aaaaaa",
      dim: "#777777", accent: "#5599ff", selection: "#334466",
    });
  `;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "gpui-kit" || specifier === "gpui-base" || specifier === "herdr") {
        return { url: `codeview-sel-mock:${specifier}`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "codeview-sel-mock:gpui-kit") return { format: "module", source: gpuiKitSrc, shortCircuit: true };
      if (url === "codeview-sel-mock:gpui-base") return { format: "module", source: gpuiBaseSrc, shortCircuit: true };
      if (url === "codeview-sel-mock:herdr") return { format: "module", source: herdrSrc, shortCircuit: true };
      return nextLoad(url, context);
    },
  });

  const walk = (node: any, pred: (n: any) => boolean): any => {
    if (!node || typeof node !== "object") return null;
    if (pred(node)) return node;
    for (const ch of node._children ?? []) {
      const hit = walk(ch, pred);
      if (hit) return hit;
    }
    return null;
  };

  try {
    const modUrl = new URL("../../herdr-app/mods/chat/codeview.js", import.meta.url).href + `?t=${Date.now()}`;
    const { CodeView, owners }: any = await import(modUrl);

    const events: Array<{ key: string; sel: any }> = [];
    const owner = {
      codeSel: new Map(),
      debug: { mark() {} },
      onCodeSelection(key: string, sel: any) { events.push({ key, sel }); },
    };
    owners.set("v-test", owner);

    const cx = { focus_handle: () => ({ focus() {} }), notify() {} };
    const cv = new CodeView();
    cv.init({ owner: "v-test", key: "a1:0", itemId: "a1", lang: "ts", code: "const alpha = 42;\nreturn alpha;" }, cx);
    const tree = cv.render();

    // Find the selectable content node (has left mouse_down + window_mouse_up).
    const content = walk(tree, (n) => n._mouseDown?.has("left") && n._winMouseUp?.has("left"));
    assert.ok(content, "expected CodeView content element with selection handlers");

    // 1. Double-clicking "alpha" settles immediately and reports to owner with lang + itemId + position.
    content._mouseDown.get("left")({ click_count: 2, local_position: { x: 12 + 7 * 7.5, y: 12 }, position: { x: 350, y: 220 }, modifiers: {} }, cx);
    assert.equal(events.length, 1);
    assert.deepEqual(events[0], {
      key: "a1:0",
      sel: { text: "alpha", itemId: "a1", lang: "ts", position: { x: 350, y: 220 } },
    });

    // 2. Dragging suppresses reporting mid-drag (clears stale pill on press) and reports on mouse-up.
    //    CodeView only attaches on_window_mouse_move while actively dragging (zero idle mouse-move overhead).
    assert.equal(content._winMouseMove.length, 0, "idle CodeView should not attach window mouse_move listener");
    events.length = 0;
    content._mouseDown.get("left")({ click_count: 1, local_position: { x: 12, y: 12 }, position: { x: 300, y: 220 }, modifiers: {} }, cx);
    assert.equal(events.length, 1);
    assert.equal(events[0].sel, null);
    const dragTree = cv.render();
    const dragContent = walk(dragTree, (n) => n._mouseDown?.has("left") && n._winMouseMove?.length > 0);
    assert.ok(dragContent, "expected CodeView to attach window mouse_move listener while dragging");
    dragContent._winMouseMove[0]({ local_position: { x: 12 + 5 * 7.5, y: 12 }, position: { x: 340, y: 220 } }, cx);
    assert.equal(events.length, 1, "must not report mid-drag");
    dragContent._winMouseUp.get("left")({ position: { x: 340, y: 220 } }, cx);
    assert.equal(events.length, 2);
    assert.deepEqual(events[1], {
      key: "a1:0",
      sel: { text: "const", itemId: "a1", lang: "ts", position: { x: 340, y: 220 } },
    });

    // 3. Clearing the code selection notifies owner with null.
    events.length = 0;
    cv.clear(cx);
    assert.deepEqual(events, [{ key: "a1:0", sel: null }]);

    owners.delete("v-test");
  } finally {
    hooks.deregister();
  }
});

test("copy helpers cover assistant errors, notices, plans, quota warnings, and tools", () => {
  const err404 = '404: {"message":"The model `qwen4-35b-a3b-unbound` does not exist."}';
  assert.equal(assistantErrorText({ stopReason: "error", error: err404 }), err404);
  assert.equal(assistantErrorText({ stopReason: "error" }), "The model returned an error");
  assert.equal(assistantErrorText({ stopReason: "aborted", error: "cancelled" }), null);
  assert.equal(assistantErrorText({ stopReason: "stop" }), null);

  assert.equal(assistantCopyText({ text: "", stopReason: "error", error: err404 }), err404);
  assert.equal(assistantCopyText({ text: "Partial reply", stopReason: "error", error: err404 }), `Partial reply\n\n${err404}`);
  assert.equal(assistantCopyText({ text: "All good", stopReason: "stop" }), "All good");

  assert.equal(noticeText({ text: "Model switch failed" }), "Model switch failed");
  assert.equal(noticeText({ spans: [{ text: "Pi: " }, { text: "No matching models", fg: "ansi1" }] }), "Pi: No matching models");

  assert.equal(
    planCopyText({
      explanation: "Migration steps",
      steps: [
        { status: "completed", text: "Backup DB" },
        { status: "in_progress", text: "Run script" },
        { status: "failed", text: "Verify rows" },
        { status: "skipped", text: "Old hook" },
        { status: "pending", text: "Clean up" },
      ],
    }),
    "Migration steps\n\n[x] Backup DB\n[~] Run script\n[!] Verify rows\n[-] Old hook\n[ ] Clean up",
  );

  assert.equal(
    quotaErrorCopyText({ title: "Quota reached", message: "Try again at 12:00", errorId: "ERR-42" }),
    "Quota reached\nTry again at 12:00\nError ID: ERR-42",
  );
  assert.equal(
    quotaErrorCopyText({ title: "Quota reached", message: "Quota reached" }),
    "Quota reached",
  );

  assert.equal(
    toolCopyText({
      name: "bash",
      detail: { type: "bash", command: "curl http://127.0.0.1:11438/v1/models" },
      output: "curl: (7) Failed to connect",
    }),
    "$ curl http://127.0.0.1:11438/v1/models\n\ncurl: (7) Failed to connect",
  );
  assert.equal(
    toolCopyText({
      name: "edit",
      title: "Edit foo.ts",
      detail: {
        type: "edit",
        diffLines: [
          { kind: "hunk", spans: [{ text: "@@ -1,1 +1,1 @@" }] },
          { kind: "del", spans: [{ text: "old" }] },
          { kind: "add", spans: [{ text: "new" }] },
        ],
      },
    }),
    "Edit foo.ts\n\n@@ -1,1 +1,1 @@\n-old\n+new",
  );
});
