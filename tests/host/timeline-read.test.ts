// Timeline zoom/anchoring/oscillation guard + expanded Read / tool output folding & virtualization.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

function makeHarness(initialZoom = 1) {
  let currentZoom = initialZoom;
  const gpuiKitSrc = `
    export class View {}
    function node(tag) {
      const n = { tag, kids: [], calls: [], handlers: {}, idVal: null };
      const p = new Proxy(n, {
        get(t, prop) {
          if (prop in t) return t[prop];
          if (prop === "id") return (v) => { t.idVal = v; t.calls.push(["id", [v]]); return p; };
          if (prop === "child") return (c) => { if (c != null) t.kids.push(c); return p; };
          if (prop === "children") return (cs) => { for (const c of cs ?? []) if (c != null) t.kids.push(c); return p; };
          if (prop === "when") return (on, fn) => (on ? fn(p) : p);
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
    export const settings = () => ({ zoom: globalThis.__TEST_HERDR_ZOOM__ ?? 1 });
    export const theme = () => ({
      foreground: "#ffffff", muted: "#aaaaaa", dim: "#777777", border: "#333333",
      background: "#111111", surface: "#181818", raised: "#202020", hover: "#2a2a2a",
      accent: "#88aaff", ansi1: "#ff5555", ansi2: "#55ff55", ansi4: "#5599ff",
      blocked: "#ffaa00", working: "#88aaff",
    });
  `;
  (globalThis as any).__TEST_HERDR_ZOOM__ = currentZoom;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "gpui-kit" || specifier === "gpui-base" || specifier === "herdr") {
        return { url: "tl-mock:" + specifier, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "tl-mock:gpui-kit") return { format: "module", source: gpuiKitSrc, shortCircuit: true };
      if (url === "tl-mock:gpui-base") return { format: "module", source: gpuiBaseSrc, shortCircuit: true };
      if (url === "tl-mock:herdr") return { format: "module", source: herdrSrc, shortCircuit: true };
      return nextLoad(url, context);
    },
  });
  return {
    setZoom(z: number) {
      currentZoom = z;
      (globalThis as any).__TEST_HERDR_ZOOM__ = z;
    },
    deregister() {
      hooks.deregister();
      delete (globalThis as any).__TEST_HERDR_ZOOM__;
    },
  };
}

function findNodes(root: any, pred: (n: any) => boolean, out: any[] = []): any[] {
  if (!root || typeof root !== "object") return out;
  if (pred(root)) out.push(root);
  for (const k of root.kids ?? []) findNodes(k, pred, out);
  return out;
}

function hasCall(n: any, name: string): boolean {
  return (n?.calls ?? []).some((c: any[]) => c[0] === name);
}

test("Timeline: uses settings().zoom without h(100) probe, preserves heights across live zoom, and unzooms wheel", async () => {
  const h = makeHarness(1.3);
  try {
    const q = "?t=" + Date.now() + "a";
    const { Timeline } = await import(new URL("../../herdr-app/mods/chat/timeline.js", import.meta.url).href + q);
    const tl = new Timeline("tl");
    const items = [
      { id: "r1", kind: "item", item: { kind: "user" } },
      { id: "r2", kind: "group" },
      { id: "r3", kind: "item", item: { kind: "assistant" } },
    ];
    tl.heights.set("r1", 200);
    tl.heights.set("r2", 800);
    tl.heights.set("r3", 400);
    tl.sticky = false;
    tl.top = 300;
    let notifies = 0;
    const cx = { notify: () => { notifies++; } };

    const el = tl.view(items, () => ({ kids: [], calls: [] }));
    // No h(100) probe element.
    const probes = findNodes(el, (n) => (n.calls ?? []).some((c: any[]) => c[0] === "h" && c[1][0] === 100));
    assert.equal(probes.length, 0, "no h(100) probe div");

    // Viewport measurement divides by zoom=1.3.
    el.handlers.on_size_change({ width: 1300, height: 780 }, cx);
    assert.equal(tl.scale, 1.3);
    assert.ok(Math.abs(tl.viewH - 600) < 0.01);

    // Wheel delta divides by zoom=1.3.
    const topBefore = tl.top;
    el.handlers.on_scroll_wheel({ delta: { y: -130 } }, cx);
    assert.ok(Math.abs(tl.top - (topBefore + 100)) < 0.01, `expected +100 layout px, got ${tl.top - topBefore}`);

    // Live zoom change 1.3 -> 1.0 updates scale & viewH WITHOUT corrupting cached layout-px heights or top.
    h.setZoom(1.0);
    const topAtZoomChange = tl.top;
    tl.view(items, () => ({ kids: [], calls: [] }));
    assert.equal(tl.scale, 1.0);
    assert.equal(tl.heights.get("r1"), 200);
    assert.equal(tl.heights.get("r2"), 800);
    assert.equal(tl.heights.get("r3"), 400);
    assert.equal(tl.top, topAtZoomChange);
  } finally {
    h.deregister();
  }
});

test("Timeline: anchors rows strictly above viewport, never flings straddling open work groups", async () => {
  const h = makeHarness(1.0);
  try {
    const q = "?t=" + Date.now() + "b";
    const { Timeline } = await import(new URL("../../herdr-app/mods/chat/timeline.js", import.meta.url).href + q);
    const tl = new Timeline("tl");
    tl.viewH = 600;
    tl.viewRaw = 600;
    const items = [
      { id: "above", kind: "item", item: { kind: "user" } },
      { id: "straddle-grp", kind: "group" },
      { id: "below", kind: "item", item: { kind: "assistant" } },
    ];
    tl.heights.set("above", 200);        // [0, 200] -> strictly above top=500
    tl.heights.set("straddle-grp", 800); // [200, 1000] -> straddles top=500
    tl.heights.set("below", 400);        // [1000, 1400]
    tl.sticky = false;
    tl.top = 500;

    let notifies = 0;
    const cx = { notify: () => { notifies++; } };
    const el = tl.view(items, () => ({ kids: [], calls: [] }));

    // 1. Expanding a Read inside `straddle-grp` grows it from 800 -> 8000: must NOT jump `top`!
    const grpNode = findNodes(el, (n) => n.idVal === "row-straddle-grp")[0];
    assert.ok(grpNode, "straddle-grp mounted");
    grpNode.handlers.on_size_change({ height: 8000 }, cx);
    assert.equal(tl.top, 500, "straddling work group growth must keep top anchored");
    assert.equal(tl.heights.get("straddle-grp"), 8000);

    // 2. A row strictly above `top` growing from 200 -> 350 MUST shift `top` by +150 to keep screen still.
    const aboveNode = findNodes(el, (n) => n.idVal === "row-above")[0];
    assert.ok(aboveNode, "above row mounted (within OVERSCAN=400)");
    aboveNode.handlers.on_size_change({ height: 350 }, cx);
    assert.equal(tl.top, 650, "row strictly above viewport shifts top by +150");
  } finally {
    h.deregister();
  }
});

test("Timeline: oscillation dampener breaks A <-> B height flip-flops while allowing monotonic animation and manual toggles", async () => {
  const h = makeHarness(1.0);
  try {
    const q = "?t=" + Date.now() + "c";
    const { Timeline } = await import(new URL("../../herdr-app/mods/chat/timeline.js", import.meta.url).href + q);
    const tl = new Timeline("tl");
    tl.viewH = 600;
    tl.viewRaw = 600;
    const items = [
      { id: "g1", kind: "group" },
      { id: "u1", kind: "item", item: { kind: "user" } },
      { id: "a1", kind: "item", item: { kind: "assistant" } },
    ];
    tl.heights.set("g1", 300);
    tl.heights.set("u1", 200);
    tl.heights.set("a1", 800);
    tl.sticky = false;
    tl.top = 400; // g1 is [0, 300], strictly above top=400

    let notifies = 0;
    const cx = { notify: () => { notifies++; } };

    // Monotonic group open animation (46 -> 400 -> 700 -> 1000) never locks.
    tl.heights.set("a1", 46);
    for (const step of [400, 700, 1000]) {
      const el = tl.view(items, () => ({ kids: [], calls: [] }));
      findNodes(el, (n) => n.idVal === "row-a1")[0].handlers.on_size_change({ height: step }, cx);
    }
    assert.deepEqual(tl.oscLocked(), []);

    // Alternating A <-> B on g1 (300 -> 321.5 -> 300 -> 321.5 -> 300 -> 321.5) locks and stops notifying!
    notifies = 0;
    for (const hVal of [321.5, 300, 321.5, 300, 321.5, 300]) {
      const el = tl.view(items, () => ({ kids: [], calls: [] }));
      findNodes(el, (n) => n.idVal === "row-g1")[0].handlers.on_size_change({ height: hVal }, cx);
    }
    assert.equal(tl.oscLocked().length, 1, "oscillating row locked");
    const lockedNotifies = notifies;
    const lockedTop = tl.top;

    // Further flip-flops produce ZERO notifies and ZERO scroll drift.
    for (let i = 0; i < 10; i++) {
      const el = tl.view(items, () => ({ kids: [], calls: [] }));
      findNodes(el, (n) => n.idVal === "row-g1")[0].handlers.on_size_change({ height: i % 2 === 0 ? 300 : 321.5 }, cx);
    }
    assert.equal(notifies, lockedNotifies, "locked row stops notify loop");
    assert.equal(tl.top, lockedTop, "locked row stops scroll drift");

    // Genuine new height (e.g. user expanded something else) or clearOsc() unlocks it cleanly.
    const el2 = tl.view(items, () => ({ kids: [], calls: [] }));
    findNodes(el2, (n) => n.idVal === "row-g1")[0].handlers.on_size_change({ height: 900 }, cx);
    assert.deepEqual(tl.oscLocked(), [], "unlocked on genuine size change");
    assert.equal(tl.heights.get("g1"), 900);
  } finally {
    h.deregister();
  }
});

test("codeLine, outputBox, diffView, cards tool fold, and virtualized CodeView output mode", async () => {
  const h = makeHarness(1.3);
  try {
    const q = "?t=" + Date.now() + "d";
    const { codeLine } = await import(new URL("../../herdr-app/mods/chat/util.js", import.meta.url).href + q);
    const { outputBox, diffView } = await import(new URL("../../herdr-app/mods/chat/rich.js", import.meta.url).href + q);
    const { TOOL_PREVIEW, asLines, item } = await import(new URL("../../herdr-app/mods/chat/cards.js", import.meta.url).href + q);
    const { CodeView } = await import(new URL("../../herdr-app/mods/chat/codeview.js", import.meta.url).href + q);

    const t = {
      foreground: "#ffffff", muted: "#aaaaaa", dim: "#777777", border: "#333333",
      background: "#111111", surface: "#181818", raised: "#202020", hover: "#2a2a2a",
      accent: "#88aaff", ansi1: "#ff5555", ansi2: "#55ff55", ansi4: "#5599ff",
      blocked: "#ffaa00", working: "#88aaff",
    };

    // 1. Empty codeLine uses flex_none(), NOT h_full().
    const emptyLine = codeLine([], t, t.foreground);
    assert.ok(hasCall(emptyLine, "flex_none"), "empty codeLine has flex_none()");
    assert.ok(!hasCall(emptyLine, "h_full"), "empty codeLine must not use h_full()");

    // 2. asLines caches by string reference.
    const bigText = Array.from({ length: 500 }, (_, i) => `${i + 1}: const x${i} = ${i};`).join("\n");
    const parsed1 = asLines(bigText);
    const parsed2 = asLines(bigText);
    assert.equal(parsed1, parsed2, "asLines returns cached array");
    assert.equal(parsed1.length, 500);

    // 3. outputBox uses overflow_hidden() (avoids GPUI swallowing vertical wheel) and diffView avoids bare overflow_x_scroll().
    const c: any = {
      t, mono: "mono", expanded: new Set(["r1"]), full: new Map(), colW: 750,
      codeBg: "#111", line: "#333", cwd: "/repo",
      copied: () => false, copy: () => {}, toggle: () => {}, more: () => {}, openFile: () => {},
      mountView: () => null,
    };
    const ob = outputBox("k1", parsed1.slice(0, 10), c, { first: 1 });
    assert.ok(hasCall(ob, "overflow_hidden"), "outputBox uses overflow_hidden");
    assert.ok(!hasCall(ob, "overflow_x_scroll"), "outputBox avoids bare overflow_x_scroll");

    const dv = diffView("d1", [{ kind: "add", old: null, new: 1, spans: [{ text: "hi" }] }], c);
    assert.ok(hasCall(dv, "overflow_scroll"), "diffView uses overflow_scroll");
    assert.ok(!hasCall(dv, "overflow_x_scroll"), "diffView avoids bare overflow_x_scroll");

    // 4. Expanded 500-line Read folds to first TOOL_PREVIEW (20) lines by default and offers Show all + Load full output.
    const agyText = "Showing lines 1-500 of 820\n" + bigText;
    const agyLines = asLines(agyText);
    const readItem = {
      id: "r1", kind: "tool", name: "read_file", title: "Read /repo/foo.js", status: "done",
      detail: { type: "read", path: "/repo/foo.js", offset: 1 },
      output: agyText, outputLines: agyLines, outputTruncated: true,
    };
    const { toolOutputSpec } = await import(new URL("../../herdr-app/mods/chat/cards.js", import.meta.url).href + q);
    const spec = toolOutputSpec(readItem, null);
    const failedEdit = { name: "fileChange", status: "error", detail: { type: "edit", diff: "@@ -1 +1 @@\n-a\n+b" }, output: "Patch rejected" };
    assert.equal(toolOutputSpec(failedEdit).out, "Patch rejected");
    const report = item({ id: "r1", kind: "tool", name: "collabAgentToolCall", title: "Wait for agent", status: "done",
      detail: { type: "agent", description: "", agentType: "wait" }, output: "Tests passed" }, c);
    assert.ok(findNodes(report, (n) => n.idVal === "out-r1").length, "a standalone agent result expands to show its output");
    assert.equal(spec.first, null, "Antigravity 'Showing lines ...\\n1: ...' does not double-number lines");

    const folded = item(readItem, c);
    const outBox = findNodes(folded, (n) => n.idVal === "out-r1")[0];
    assert.ok(outBox, "folded fallback renders outputBox before retained view mounts");
    const rowsContainer = outBox.kids[0];
    assert.equal(rowsContainer.kids.length, TOOL_PREVIEW, `expected ${TOOL_PREVIEW} preview lines, got ${rowsContainer.kids.length}`);
    assert.ok(findNodes(folded, (n) => n.idVal === "out-more-r1").length === 1, "Show all N lines toggle present");
    assert.ok(findNodes(folded, (n) => n.idVal === "more-r1").length === 1, "Load full output button present when truncated");

    // 5. Folded CodeView (folded: true) renders TOOL_PREVIEW lines and passes 100% of vertical wheel through to Timeline.
    const lines1000 = Array.from({ length: 1000 }, (_, i) => [{ text: `${i + 1}: line ${i}` }]);
    const cv = new CodeView();
    cv.init({ owner: "v1", key: "out:r1", output: true, folded: true, previewCap: TOOL_PREVIEW, lines: lines1000, first: null, headFirst: true, colorKey: "foreground", themeKey: "dark" }, {});
    const fEl = cv.render();
    assert.equal(fEl.kids[0].kids[0].kids.length, TOOL_PREVIEW, "folded CodeView renders TOOL_PREVIEW lines");
    let stopped = 0, notified = 0;
    const wcx = { stop_propagation: () => { stopped++; }, notify: () => { notified++; } };
    fEl.handlers.on_scroll_wheel({ delta: { x: 0, y: -130 }, modifiers: {} }, wcx);
    assert.equal(stopped, 0, "folded CodeView never traps vertical wheel");
    assert.equal(notified, 0);

    // 6. Unfolded CodeView (folded: false) virtualizes 1,000 lines to <= 35 rows and passes wheel through at edges.
    cv.update({ owner: "v1", key: "out:r1", output: true, folded: false, previewCap: TOOL_PREVIEW, lines: lines1000, first: null, headFirst: true, colorKey: "foreground", themeKey: "dark" });
    const vEl = cv.render();
    const innerRows = vEl.kids[0].kids[0].kids;
    assert.ok(innerRows.length > 20 && innerRows.length <= 35, `virtualized row count should be bounded (got ${innerRows.length})`);

    // At top (outTop=0), scrolling UP does NOT stop propagation (passes through to Timeline).
    vEl.handlers.on_scroll_wheel({ delta: { x: 0, y: 130 }, modifiers: {} }, wcx);
    assert.equal(stopped, 0, "scrolling up at top edge bubbles to timeline");
    assert.equal(notified, 0);

    // Scrolling DOWN consumes the wheel and advances outTop by 130/1.3 = 100 layout px.
    vEl.handlers.on_scroll_wheel({ delta: { x: 0, y: -130 }, modifiers: {} }, wcx);
    assert.equal(stopped, 1, "scrolling down inside output box stops propagation");
    assert.ok(Math.abs(cv.outTop - 100) < 0.01);

    // 7. Virtualized CodeView diff mode reads diffLines in-process from owner.code.block(key) and bounds rendered rows.
    const { owners } = await import(new URL("../../herdr-app/mods/chat/codeview.js", import.meta.url).href + q);
    const diff500 = [
      { kind: "meta", spans: [{ text: "--- a.ts" }] },
      { kind: "hunk", spans: [{ text: "@@ -1,500 +1,500 @@" }] },
      ...Array.from({ length: 500 }, (_, i) => ({
        kind: i % 3 === 0 ? "add" : i % 3 === 1 ? "del" : "ctx",
        old: i % 3 === 0 ? null : i + 1,
        new: i % 3 === 1 ? null : i + 1,
        spans: [{ text: `const line_${i} = ${i};` }],
      })),
    ];
    owners.set("vdiff", {
      code: { block: (k: string) => (k === "diff:e1" ? { diffLines: diff500 } : k === "c1:0" ? { lines: [[{ text: "const x = 1;" }]] } : null) },
    });
    try {
      const dvCv = new CodeView();
      dvCv.init({ owner: "vdiff", key: "diff:e1", itemId: "e1", diff: true, linesId: 1, themeKey: "dark" }, {});
      const dEl = dvCv.render();
      assert.equal(dEl.idVal, "diff-e1");
      const diffRows = dEl.kids[0].kids[0].kids;
      assert.ok(diffRows.length > 15 && diffRows.length <= 35, `virtualized diff row count should be bounded (got ${diffRows.length})`);
      let dStopped = 0, dNotified = 0;
      const dwcx = { stop_propagation: () => { dStopped++; }, notify: () => { dNotified++; } };
      // At top edge, wheel UP bubbles to timeline; wheel DOWN scrolls inside diff.
      dEl.handlers.on_scroll_wheel({ delta: { x: 0, y: 130 }, modifiers: {} }, dwcx);
      assert.equal(dStopped, 0, "diff scrolling up at top edge bubbles to timeline");
      dEl.handlers.on_scroll_wheel({ delta: { x: 0, y: -130 }, modifiers: {} }, dwcx);
      assert.equal(dStopped, 1, "diff scrolling down consumes wheel");
      assert.ok(Math.abs(dvCv.outTop - 100) < 0.01);

      // 8. CodeView code-card mode reads lines in-process from owner.code.block(key) when props omit `lines`.
      const codeCv = new CodeView();
      codeCv.init({ owner: "vdiff", key: "c1:0", itemId: "c1", lang: "ts", code: "const x = 1;", linesId: 2, full: false, copied: false, themeKey: "dark" }, { focus_handle: () => ({ focus: () => {} }) });
      const cEl = codeCv.render();
      assert.ok(cEl, "code card rendered with scalar linesId and in-process block lines");
    } finally {
      owners.delete("vdiff");
    }
  } finally {
    h.deregister();
  }
});

test("Timeline: stays bottom-anchored while hasOlder is true, honors autoOlder pause, and allows manual wheel-up", async () => {
  const h = makeHarness(1.0);
  try {
    const q = "?t=" + Date.now() + "e";
    const { Timeline } = await import(new URL("../../herdr-app/mods/chat/timeline.js", import.meta.url).href + q);
    const tl = new Timeline("tl");
    tl.viewH = 930;
    tl.viewRaw = 930;
    const rows = [
      { id: "a1", kind: "item", item: { id: "a1", kind: "assistant" } },
      { id: "g1", kind: "group", items: [{ id: "t1" }, { id: "t2" }] },
      { id: "activity", kind: "activity" },
    ];
    tl.heights.set("a1", 560);
    tl.heights.set("g1", 46);
    tl.heights.set("activity", 8); // total = 614 < viewH = 930

    // 1. Genuinely short chat (hasOlder: false) anchors to top(0).
    const shortEl = tl.view(rows, () => ({ kids: [], calls: [] }), { hasOlder: false });
    const shortList = shortEl.kids[0];
    assert.ok(hasCall(shortList, "top"), "short conversation without older history uses top(0)");
    assert.ok(!hasCall(shortList, "bottom"));

    // 2. Truncated chat (hasOlder: true) stays pinned to bottom(0) so paging older items never jumps visible text.
    const nearTopCalls: any[] = [];
    const olderEl = tl.view(rows, () => ({ kids: [], calls: [] }), {
      hasOlder: true,
      autoOlder: true,
      onNearTop: (opts: any) => nearTopCalls.push(opts ?? {}),
    });
    const olderList = olderEl.kids[0];
    assert.ok(hasCall(olderList, "bottom"), "sticky timeline with older history above stays bottom-anchored");
    assert.ok(!hasCall(olderList, "top"));
    assert.equal(nearTopCalls.length, 1, "autoOlder pages older items when shorter than viewH");

    // 3. When autoOlder is paused (after a hard trim), sticky render does not auto-fetch,
    //    but manual wheel-up still calls onNearTop({ manual: true }) even while total <= viewH.
    nearTopCalls.length = 0;
    const pausedEl = tl.view(rows, () => ({ kids: [], calls: [] }), {
      hasOlder: true,
      autoOlder: false,
      onNearTop: (opts: any) => nearTopCalls.push(opts ?? {}),
    });
    assert.equal(nearTopCalls.length, 0, "autoOlder=false prevents trim <-> fetchOlder loop");
    const cx = { notify: () => {} };
    pausedEl.handlers.on_scroll_wheel({ delta: { y: 40 } }, cx);
    assert.deepEqual(nearTopCalls, [{ manual: true }], "manual wheel-up still pages older history");
  } finally {
    h.deregister();
  }
});

test("Timeline.trimFloor: preserves viewport + overscan rows and walks back over synthetic footers", async () => {
  const h = makeHarness(1.0);
  try {
    const q = "?t=" + Date.now() + "f";
    const { Timeline } = await import(new URL("../../herdr-app/mods/chat/timeline.js", import.meta.url).href + q);
    const tl = new Timeline("tl");
    const rows = [
      { id: "g-t0", kind: "group", items: [{ id: "t0" }, { id: "t1" }] },
      { id: "a2", kind: "item", item: { id: "a2", kind: "assistant" } },
      { id: "f-a2", kind: "footer" },
      { id: "u3", kind: "item", item: { id: "u3", kind: "user" } },
      { id: "g-t4", kind: "group", items: [{ id: "t4" }, { id: "t5" }] },
    ];
    const index = new Map([["t0", 0], ["t1", 1], ["a2", 2], ["u3", 3], ["t4", 4], ["t5", 5]]);
    tl.heights.set("g-t0", 40);
    tl.heights.set("a2", 600);
    tl.heights.set("f-a2", 24);
    tl.heights.set("u3", 70);
    tl.heights.set("g-t4", 46);

    // Before viewport is measured, trimming is unrestricted.
    assert.equal(tl.trimFloor(rows, index), Infinity);

    // Need = 500 + 400 = 900 -> all rows sum to 780 (< 900), so floor is 0.
    tl.viewH = 500;
    assert.equal(tl.trimFloor(rows, index), 0);

    // Need = 100 + 30 = 130 -> g-t4 (46) + u3 (70) + f-a2 (24) = 140 >= 130;
    // synthetic footer walks back to its owning row a2 (index 2).
    tl.viewH = 100;
    assert.equal(tl.trimFloor(rows, index, 30), 2);
  } finally {
    h.deregister();
  }
});

test("Timeline.h honors per-row estH before first measurement and prefers measured height afterwards", async () => {
  const h = makeHarness(1.0);
  try {
    const q = "?t=" + Date.now() + "g";
    const { Timeline } = await import(new URL("../../herdr-app/mods/chat/timeline.js", import.meta.url).href + q);
    const tl = new Timeline("tl");
    const compactRecap = { id: "recap-footer-compact", kind: "recap" };
    const expandedRecap = { id: "recap-footer-expanded", kind: "recap", estH: 280 };
    assert.equal(tl.h(compactRecap), 48);
    assert.equal(tl.h(expandedRecap), 280);
    tl.heights.set("recap-footer-expanded", 312);
    assert.equal(tl.h(expandedRecap), 312);
  } finally {
    h.deregister();
  }
});

test("activityDrawer keeps TextView.markdown capped to newest 20 rows at turn-end while following, and restores all on scroll-up", async () => {
  const h = makeHarness(1.0);
  try {
    const q = "?t=" + Date.now() + "h";
    const { activityDrawer } = await import(new URL("../../herdr-app/mods/chat/chrome.js", import.meta.url).href + q);
    const t = {
      foreground: "#ffffff", muted: "#aaaaaa", dim: "#777777", border: "#333333",
      background: "#111111", surface: "#181818", raised: "#202020", hover: "#2a2a2a",
      accent: "#88aaff", ansi1: "#ff5555", ansi2: "#55ff55", ansi4: "#5599ff",
      blocked: "#ffaa00", working: "#88aaff",
    };
    const entries = Array.from({ length: 40 }, (_, i) => ({ ts: 1_700_000_000_000 + i * 1000, kind: "tool", text: `Read src/f${i}.ts` }));
    const countMd = (root: any) => findNodes(root, (n) => hasCall(n, "TextView.markdown")).length;

    // Idle & following bottom: stays capped at 20 TextView.markdown widgets (no turn-end burst across all 40 rows).
    const idleFollowing = activityDrawer(
      { supportsActivity: () => true, activityOpen: true, activityFollow: true, activityPointerDown: false, activityScroll: {}, store: { working: () => false, items: [] } },
      { activityLog: entries, phase: "idle" },
      t,
    );
    assert.equal(countMd(idleFollowing), 20);

    // Scrolled up (activityFollow: false): mounts TextView.markdown on every row for selection.
    const scrolledUp = activityDrawer(
      { supportsActivity: () => true, activityOpen: true, activityFollow: false, activityPointerDown: false, activityScroll: {}, store: { working: () => false, items: [] } },
      { activityLog: entries, phase: "idle" },
      t,
    );
    assert.equal(countMd(scrolledUp), 40);
  } finally {
    h.deregister();
  }
});
