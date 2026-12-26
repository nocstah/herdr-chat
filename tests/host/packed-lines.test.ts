// A finished tool's coloured output and diff are kept as text in the chat's copy (herdr-app/mods/chat/packed-lines.js),
// and read back exactly as the host sent them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "gpui-kit" || specifier === "gpui-base" || specifier === "herdr") return { url: `packed-lines-mock:${specifier}`, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "packed-lines-mock:gpui-kit") return { format: "module", source: "export const div = () => ({}); export const image = () => ({}); export const svg = () => ({});", shortCircuit: true };
    if (url === "packed-lines-mock:gpui-base") return { format: "module", source: "export const h_flex = () => ({}); export const v_flex = () => ({});", shortCircuit: true };
    if (url === "packed-lines-mock:herdr") return { format: "module", source: "export const appHome = () => '/tmp'; export const settings = () => ({});", shortCircuit: true };
    return nextLoad(url, context);
  },
});

// @ts-expect-error plain JS module of the mod
const { packToolLines } = await import("../../herdr-app/mods/chat/packed-lines.js");
// @ts-expect-error plain JS module of the mod
const { Store } = await import("../../herdr-app/mods/chat/store.js");

const lines = (n: number, tag = "x") => Array.from({ length: n }, (_, i) => [{ text: `${tag} ${i} ` }, { text: "é \"q\"\\", fg: "#98c379" }]);
const diff = (n: number) => Array.from({ length: n }, (_, i) => ({ kind: "add", old: null, new: i + 1, spans: [{ text: `line ${i}`, fg: "#61afef" }] }));
const tool = (id: string, over: Record<string, unknown> = {}) => ({
  id, kind: "tool", status: "done", name: "Edit", output: "plain", outputLines: lines(40, id), detail: { type: "edit", path: "a.ts", diff: "@@", diffLines: diff(30) }, ...over,
});
const isPacked = (holder: any, key: string) => typeof Object.getOwnPropertyDescriptor(holder, key)?.get === "function";

test("lines read back exactly as sent, also from a copy or the item's JSON", () => {
  const sent = tool("a");
  const it = packToolLines(structuredClone(sent));
  assert.ok(isPacked(it, "outputLines") && isPacked(it.detail, "diffLines"));
  assert.deepEqual(it.outputLines, sent.outputLines);
  assert.deepEqual(it.detail.diffLines, sent.detail.diffLines);
  assert.equal(JSON.stringify(it), JSON.stringify(sent));
  assert.deepEqual({ ...it }, sent);
});

test("every read gives the same array while its lines are in use, so an open card isn't rebuilt on each draw", () => {
  const items = Array.from({ length: 30 }, (_, i) => packToolLines(tool(`t${i}`)));
  const held = items.map((it) => it.outputLines); // what 30 expanded cards' views hold: more than are kept as recent
  for (let draw = 0; draw < 3; draw++) items.forEach((it, i) => assert.equal(it.outputLines, held[i]));
});

test("a running tool, a few lines and other items stay as they are, and packing twice changes nothing", () => {
  for (const status of ["pending", "running"]) assert.ok(!isPacked(packToolLines(tool("r", { status })), "outputLines"));
  assert.ok(!isPacked(packToolLines(tool("s", { outputLines: lines(3) })), "outputLines"));
  assert.ok(!isPacked(packToolLines({ id: "u", kind: "user", outputLines: lines(9) }), "outputLines"));
  assert.doesNotThrow(() => { packToolLines(undefined); packToolLines(tool("n", { detail: undefined, outputLines: undefined })); });
  const it = packToolLines(tool("twice"));
  const before = it.outputLines;
  assert.equal(packToolLines(it).outputLines, before);
});

test("the chat's copy packs what a snapshot, a patch and older history bring, once a tool has finished", () => {
  const s = new Store();
  s.snapshot({ seq: 1, state: {}, items: [tool("snap")], hasOlder: true });
  assert.equal(s.patch({ seq: 2, upsert: [tool("live", { status: "running" })] }), true);
  s.prepend([tool("old")], false);
  assert.deepEqual(s.items.map((it: any) => [it.id, isPacked(it, "outputLines")]), [["old", true], ["snap", true], ["live", false]]);
  assert.equal(s.patch({ seq: 3, upsert: [tool("live", { outputLines: lines(50, "end") })] }), true);
  assert.ok(isPacked(s.get("live"), "outputLines"));
  assert.deepEqual(s.get("live").outputLines, lines(50, "end"));
  // Lines set anew replace the packed ones.
  s.get("live").outputLines = lines(2);
  assert.deepEqual(s.get("live").outputLines, lines(2));
});
