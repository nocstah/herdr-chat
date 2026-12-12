// The chat's copy of its timeline stays bounded (herdr-app/mods/chat/store.js trim): patches no longer keep every
// new item for good, which filled the window's shared mod heap after a few hours of work.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "gpui-kit" || specifier === "gpui-base" || specifier === "herdr") {
      return { url: `store-trim-mock:${specifier}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "store-trim-mock:gpui-kit") return { format: "module", source: "export const div = () => ({}); export const image = () => ({}); export const svg = () => ({});", shortCircuit: true };
    if (url === "store-trim-mock:gpui-base") return { format: "module", source: "export const h_flex = () => ({}); export const v_flex = () => ({});", shortCircuit: true };
    if (url === "store-trim-mock:herdr") return { format: "module", source: "export const appHome = () => '/tmp'; export const settings = () => ({});", shortCircuit: true };
    return nextLoad(url, context);
  },
});

// @ts-expect-error plain JS module of the mod
const { Store, KEEP_ITEMS, TRIM_AT, MAX_VIEW_ITEMS } = await import("../../herdr-app/mods/chat/store.js");
// @ts-expect-error plain JS module of the mod
const { buildRows } = await import("../../herdr-app/mods/chat/rows.js");
// @ts-expect-error plain JS module of the mod
const { Timeline, OVERSCAN } = await import("../../herdr-app/mods/chat/timeline.js");

const tool = (n: number, status = "done") => ({ id: `t${n}`, kind: "tool", ts: n, toolCallId: `c${n}`, name: "Bash", title: `$ echo ${n}`, status, args: "", output: `${n}`, outputTruncated: false, detail: { type: "bash", command: `echo ${n}` } });

function filled(n: number, open: Set<number> = new Set()) {
  const s = new Store();
  s.snapshot({ seq: 1, state: {}, items: [], hasOlder: false });
  let seq = 1;
  for (let i = 0; i < n; i++) assert.equal(s.patch({ seq: ++seq, upsert: [tool(i, open.has(i) ? "running" : "done")] }), true);
  return s;
}

test("trim keeps the newest items once past TRIM_AT and marks older ones as in history", () => {
  const s = filled(TRIM_AT);
  assert.deepEqual(s.trim(), [], "at TRIM_AT nothing is dropped");
  assert.equal(s.hasOlder, false);

  const t = filled(TRIM_AT + 1);
  const dropped = t.trim();
  assert.equal(dropped.length, TRIM_AT + 1 - KEEP_ITEMS);
  assert.equal(dropped[0].id, "t0");
  assert.equal(t.items.length, KEEP_ITEMS);
  assert.equal(t.items[0].id, `t${TRIM_AT + 1 - KEEP_ITEMS}`);
  assert.equal(t.hasOlder, true, "scrolling up pages the dropped items back in through history");
  assert.equal(t.get("t0"), null);
  assert.equal(t.get(`t${TRIM_AT}`)?.id, `t${TRIM_AT}`, "the index is rebuilt");

  // Patches after a trim still apply in place and in order.
  const next = { ...tool(TRIM_AT), output: "changed" };
  assert.equal(t.patch({ seq: t.seq + 1, upsert: [next, tool(TRIM_AT + 1)] }), true);
  assert.equal(t.get(`t${TRIM_AT}`)?.output, "changed");
  assert.equal(t.items.at(-1).id, `t${TRIM_AT + 1}`);
});

test("trim stops before the oldest item still changing, so its patches don't land at the end", () => {
  const s = filled(TRIM_AT + 50, new Set([30]));
  const dropped = s.trim();
  assert.equal(dropped.length, 30);
  assert.equal(s.items[0].id, "t30");
  // When it finishes, the next trim goes on.
  assert.equal(s.patch({ seq: s.seq + 1, upsert: [tool(30)] }), true);
  assert.equal(s.items.length, TRIM_AT + 20);
  assert.equal(s.trim().length, TRIM_AT + 20 - KEEP_ITEMS);
  assert.equal(s.items.length, KEEP_ITEMS);
});

test("a long session stays bounded however many items arrive", () => {
  const s = filled(0);
  let seq = s.seq;
  let most = 0;
  for (let i = 0; i < 5000; i++) {
    s.patch({ seq: ++seq, upsert: [tool(i)] });
    s.trim();
    most = Math.max(most, s.items.length);
  }
  assert.ok(most <= TRIM_AT, `at most ${TRIM_AT} items held (held ${most})`);
  assert.equal(s.items.at(-1).id, "t4999");
});

test("trim honors minIndex up to maxView and overrides it past maxView to keep heap bounded", () => {
  const s = filled(TRIM_AT + 60);
  // Protecting everything from index 0 holds the trim while <= maxView.
  assert.deepEqual(s.trim(KEEP_ITEMS, TRIM_AT, { minIndex: 0 }), []);
  assert.equal(s.items.length, TRIM_AT + 60);
  assert.equal(s.hasOlder, false);

  // Protecting from index 40 trims only the 40 off-screen items above it.
  const dropped = s.trim(KEEP_ITEMS, TRIM_AT, { minIndex: 40 });
  assert.equal(dropped.length, 40);
  assert.equal(s.items[0].id, "t40");
  assert.equal(s.items.length, TRIM_AT + 20);
  assert.equal(s.hasOlder, true);

  // Past maxView, trim drops down to KEEP_ITEMS even when minIndex is 0.
  let seq = s.seq;
  while (s.items.length <= MAX_VIEW_ITEMS) {
    s.patch({ seq: ++seq, upsert: [tool(seq)] });
  }
  const hard = s.trim(KEEP_ITEMS, TRIM_AT, { minIndex: 0 });
  assert.ok(hard.length > 0, "hard trim drops items past MAX_VIEW_ITEMS");
  assert.equal(s.items.length, KEEP_ITEMS);
});

test("dense collapsed work groups do not ping-pong between trim() and sticky onNearTop()", () => {
  // Reproduces the chat-view jump/blink regression: a chat with >TRIM_AT items where
  // the newest 150 items are mostly collapsed tool calls shorter than viewH, while an
  // older assistant reply fills the top of the viewport.
  const s = new Store();
  const initial: any[] = [];
  for (let i = 0; i < 60; i++) initial.push(tool(i));
  initial.push({ id: "a-old", kind: "assistant", ts: 100, text: "older reply" });
  for (let i = 60; i < 120; i++) initial.push(tool(i));
  initial.push({ id: "a-recent", kind: "assistant", ts: 200, text: "recent reply" });
  initial.push({ id: "u-now", kind: "user", ts: 201, text: "follow up" });
  for (let i = 120; i < 210; i++) initial.push(tool(i));
  s.snapshot({ seq: 1, state: { phase: "working" }, items: initial, hasOlder: true });

  const tl = new Timeline("tl");
  tl.viewH = 930;
  tl.heights.set("a-old", 1000);
  tl.heights.set("a-recent", 560);
  tl.heights.set("u-now", 70);
  tl.heights.set("g-t60", 38);
  tl.heights.set("g-t120", 46);
  tl.heights.set("activity", 8);

  const rows0 = buildRows(s.items, s.state);
  const floor0 = tl.trimFloor(rows0, s.index);
  assert.equal(s.items[floor0].id, "a-old", "floor keeps the viewport-filling assistant row intact");

  // Patching drops only the 60 off-screen items strictly above `a-old`.
  let seq = s.seq;
  s.patch({ seq: ++seq, state: { activityText: "Thinking · 1s" } });
  const dropped0 = s.trim(KEEP_ITEMS, TRIM_AT, { minIndex: tl.trimFloor(buildRows(s.items, s.state), s.index) });
  assert.equal(dropped0.length, 60);
  assert.equal(s.items[0].id, "a-old");

  // Subsequent working patches (state-only and new tool calls) never drop `a-old` or shrink below viewH.
  for (let k = 0; k < 40; k++) {
    s.patch({
      seq: ++seq,
      state: { activityText: `Thinking · ${k + 2}s` },
      upsert: k % 2 === 0 ? [tool(300 + k)] : [],
    });
    const rows = buildRows(s.items, s.state);
    const minIndex = tl.trimFloor(rows, s.index);
    const dropped = s.trim(KEEP_ITEMS, TRIM_AT, { minIndex });
    assert.equal(dropped.length, 0, `patch ${k} must not drop viewport-filling rows`);
    assert.equal(s.items[0].id, "a-old");

    let total = 0;
    for (const r of rows) total += tl.h(r);
    assert.ok(total >= tl.viewH + OVERSCAN, `kept rows remain >= viewH + OVERSCAN (${total})`);
  }
});
