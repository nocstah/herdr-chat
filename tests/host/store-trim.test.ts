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
    if (url === "store-trim-mock:gpui-base") return { format: "module", source: "export const h_flex = () => ({});", shortCircuit: true };
    if (url === "store-trim-mock:herdr") return { format: "module", source: "export const appHome = () => '/tmp'; export const settings = () => ({});", shortCircuit: true };
    return nextLoad(url, context);
  },
});

// @ts-expect-error plain JS module of the mod
const { Store, KEEP_ITEMS, TRIM_AT } = await import("../../herdr-app/mods/chat/store.js");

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
