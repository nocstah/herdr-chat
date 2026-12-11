import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../../herdr-app/mods/chat/composer.js", import.meta.url), "utf8")
  .replace(/^import .*;\n/gm, "").replace(/^export /gm, "");
function rig(native: string | undefined, linux = true) {
  let value = "", range = { start: 0, end: 0 }, images = 0;
  let finish: (x: any) => void = () => {};
  let task = Promise.resolve();
  const calls: any[] = [];
  const handlers: Record<string, Function> = {};
  const ta = { set_auto_grow() {}, on(k: string, f: Function) { handlers[k] = f; }, value: () => value,
    selected_range: () => range, replace(t: string) { value = t; handlers.change!({}, cx); }, tokens: () => [] };
  const cx = { read_from_clipboard: () => native, notify() {}, spawn(f: any) { task = f(cx); } };
  const Composer = new Function("TextareaState", "MAC", "LINUX", "exec", source + "\nreturn Composer;")(
    { new: () => ta }, !linux, linux, (...args: any[]) => { calls.push(args); return new Promise(r => { finish = r; }); });
  const c = new Composer(cx, { onPasteOther: () => images++ });
  handlers.focus!({}, cx);
  return { c, cx, calls, handlers, get text() { return value; }, get images() { return images; },
    edit(t: string) { ta.replace(t); }, move() { range = { start: 1, end: 1 }; },
    async finish(r: any) { finish(r); await task; } };
}

test("native text pastes once without an image read", () => {
  const r = rig("a transcript"); r.c.pasteKey(r.cx);
  assert.equal(r.text, "a transcript"); assert.equal(r.images, 0); assert.equal(r.calls.length, 0);
});
for (const event of ["shortcut", "paste_other"]) test(`${event}: a missed external text offer is read locally before images`, async () => {
  const r = rig(undefined);
  if (event === "shortcut") r.c.pasteKey(r.cx); else r.handlers.paste_other!({}, r.cx);
  assert.deepEqual(r.calls, [["wl-paste", ["--no-newline", "--type", "text"], { on: "", timeout: 800 }]]);
  await r.finish({ code: 0, stdout: "  Hello\n世界\n" });
  assert.equal(r.text, "  Hello\n世界\n"); assert.equal(r.images, 0);
});
for (const change of ["edit", "move", "blur"]) test(`a delayed paste cannot replace a later ${change}`, async () => {
  const r = rig(undefined); r.c.pasteKey(r.cx);
  if (change === "edit") r.edit("new typing"); else if (change === "move") r.move(); else r.handlers.blur!({}, r.cx);
  await r.finish({ code: 0, stdout: "old transcript" });
  assert.equal(r.text, change === "edit" ? "new typing" : ""); assert.equal(r.images, 0);
});
test("a non-text clipboard still uses the image handler; other platforms keep native paste", async () => {
  const r = rig(undefined); r.c.pasteKey(r.cx); await r.finish({ code: 1, stdout: "" });
  assert.equal(r.images, 1);
  const mac = rig(undefined, false); mac.c.pasteKey(mac.cx);
  assert.equal(mac.images, 1); assert.equal(mac.calls.length, 0);
});
