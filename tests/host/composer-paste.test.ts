import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../../herdr-app/mods/chat/composer.js", import.meta.url), "utf8")
  .replace(/^import .*;\n/gm, "").replace(/^export /gm, "");
const mainSource = readFileSync(new URL("../../herdr-app/mods/chat/main.js", import.meta.url), "utf8");

function rig(
  native: string | undefined,
  linux = true,
  { startFocused = true, withSleep = false, execQueue }: { startFocused?: boolean; withSleep?: boolean; execQueue?: Array<any | Error> } = {},
) {
  let value = "", range = { start: 0, end: 0 }, images = 0, nativeReads = 0;
  let finish: (x: any) => void = () => {};
  let task = Promise.resolve();
  const calls: any[] = [];
  const sleeps: number[] = [];
  const debugEvents: any[] = [];
  const handlers: Record<string, Function> = {};
  const ta = { set_auto_grow() {}, on(k: string, f: Function) { handlers[k] = f; }, value: () => value,
    selected_range: () => range, replace(t: string) { value = t; handlers.change!({}, cx); }, tokens: () => [], focus() {} };
  const cx: any = {
    read_from_clipboard: () => { nativeReads++; return native; },
    notify() {},
    spawn(f: any) { task = f(cx); },
    ...(withSleep ? { sleep: async (ms: number) => { sleeps.push(ms); } } : {}),
  };
  let qIdx = 0;
  const mod = new Function("TextareaState", "MAC", "LINUX", "exec", source + "\nreturn { Composer, pasteField, bindComposerKeys };")(
    { new: () => ta }, !linux, linux, (...args: any[]) => {
      // Mirror Herdr's src/mods.rs: passing on: "" routes to `hc exec --on ""` and fails with unknown machine "".
      if (typeof args[2]?.on === "string") return Promise.reject(new Error(`unknown machine ${JSON.stringify(args[2].on)}`));
      calls.push(args);
      if (execQueue) {
        const next = execQueue[Math.min(qIdx++, execQueue.length - 1)];
        return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
      }
      return new Promise(r => { finish = r; });
    });
  const c = new mod.Composer(cx, { onPasteOther: () => images++, onPasteDebug: (e: any) => debugEvents.push(e) });
  if (startFocused) handlers.focus!({}, cx);
  return {
    c, ta, pasteField: mod.pasteField, bindComposerKeys: mod.bindComposerKeys, cx, calls, sleeps, debugEvents, handlers,
    get text() { return value; },
    get images() { return images; },
    get nativeReads() { return nativeReads; },
    edit(t: string) { ta.replace(t); },
    move() { range = { start: 1, end: 1 }; },
    async finish(r: any) { finish(r); await task; },
    async drain() { await task; },
  };
}

test("native text pastes once without an image read", () => {
  const r = rig("a transcript"); r.c.pasteKey(r.cx);
  assert.equal(r.text, "a transcript"); assert.equal(r.images, 0); assert.equal(r.calls.length, 0);
});
for (const event of ["shortcut", "paste_other"]) test(`${event}: a missed external text offer is read locally before images`, async () => {
  const r = rig(undefined);
  if (event === "shortcut") r.c.pasteKey(r.cx); else r.handlers.paste_other!({}, r.cx);
  assert.deepEqual(r.calls, [["wl-paste", ["--no-newline", "--type", "text"], { timeout: 800 }]]);
  await r.finish({ code: 0, stdout: "  Hello\n世界\n" });
  assert.equal(r.text, "  Hello\n世界\n"); assert.equal(r.images, 0);
});
for (const change of ["edit", "move", "blur"]) test(`a delayed paste cannot replace a later ${change}`, async () => {
  const r = rig(undefined); r.c.pasteKey(r.cx);
  if (change === "edit") r.edit("new typing"); else if (change === "move") r.move(); else r.handlers.blur!({}, r.cx);
  await r.finish({ code: 0, stdout: "old transcript" });
  assert.equal(r.text, change === "edit" ? "new typing" : ""); assert.equal(r.images, 0);
});
test("pasteAnywhere claimingFocus accepts wl-paste before focus fires, but still cancels on blur or edit", async () => {
  const r = rig(undefined, true, { startFocused: false });
  r.c.pasteKey(r.cx, { claimingFocus: true });
  await r.finish({ code: 0, stdout: "dictated before focus" });
  assert.equal(r.text, "dictated before focus"); assert.equal(r.images, 0);

  const blurred = rig(undefined, true, { startFocused: false });
  blurred.c.pasteKey(blurred.cx, { claimingFocus: true });
  blurred.handlers.blur!({}, blurred.cx);
  await blurred.finish({ code: 0, stdout: "too late" });
  assert.equal(blurred.text, ""); assert.equal(blurred.images, 0);
});
test("preferExternal on Linux reads wl-paste before GPUI native clipboard to avoid stale text or blocking image offers", async () => {
  const r = rig("stale gpui text", true, {
    withSleep: true,
    execQueue: [{ code: 0, stdout: "fresh dictation", stderr: "" }],
  });
  r.c.pasteKey(r.cx, { preferExternal: true });
  await r.drain();
  assert.equal(r.text, "fresh dictation");
  assert.equal(r.nativeReads, 0);
  assert.equal(r.images, 0);
  assert.deepEqual(r.sleeps, []);
  assert.equal(r.debugEvents.at(-1)?.outcome, "wl-paste");
});
test("preferExternal retries mid-swap Wayland clipboard misses (image -> text and transient empty)", async () => {
  const swapFromImage = rig(undefined, true, {
    withSleep: true,
    execQueue: [
      { code: 1, stdout: "", stderr: 'Clipboard content is not available as requested type "text"' },
      { code: 0, stdout: "dictated over image clipboard", stderr: "" },
    ],
  });
  swapFromImage.c.pasteKey(swapFromImage.cx, { preferExternal: true });
  await swapFromImage.drain();
  assert.equal(swapFromImage.text, "dictated over image clipboard");
  assert.equal(swapFromImage.images, 0);
  assert.deepEqual(swapFromImage.sleeps, [30]);

  const transientEmpty = rig(undefined, true, {
    withSleep: true,
    execQueue: [
      { code: 1, stdout: "", stderr: "Nothing is copied" },
      { code: 1, stdout: "", stderr: "Nothing is copied" },
      { code: 0, stdout: "dictated after brief empty swap", stderr: "" },
    ],
  });
  transientEmpty.c.pasteKey(transientEmpty.cx, { preferExternal: true });
  await transientEmpty.drain();
  assert.equal(transientEmpty.text, "dictated after brief empty swap");
  assert.equal(transientEmpty.images, 0);
  assert.deepEqual(transientEmpty.sleeps, [30, 60]);
});
test("preferExternal falls back immediately to GPUI clipboard when wl-paste is unavailable (e.g. X11)", async () => {
  const x11 = rig("x11 text", true, {
    withSleep: true,
    execQueue: [{ code: 1, stdout: "", stderr: "Failed to connect to a compositor" }],
  });
  x11.c.pasteKey(x11.cx, { preferExternal: true });
  await x11.drain();
  assert.equal(x11.text, "x11 text");
  assert.equal(x11.nativeReads, 1);
  assert.deepEqual(x11.sleeps, []);
  assert.equal(x11.images, 0);

  const missingBin = rig("fallback text", true, {
    withSleep: true,
    execQueue: [new Error("cannot run wl-paste: ENOENT")],
  });
  missingBin.c.pasteKey(missingBin.cx, { preferExternal: true });
  await missingBin.drain();
  assert.equal(missingBin.text, "fallback text");
  assert.equal(missingBin.nativeReads, 1);
  assert.deepEqual(missingBin.sleeps, []);
});
test("preferExternal still falls through to image paste when Wayland holds a non-text clipboard", async () => {
  const screenshot = rig(undefined, true, {
    withSleep: true,
    execQueue: [{ code: 1, stdout: "", stderr: 'Clipboard content is not available as requested type "text"' }],
  });
  screenshot.c.pasteKey(screenshot.cx, { preferExternal: true });
  await screenshot.drain();
  assert.equal(screenshot.text, "");
  assert.equal(screenshot.images, 1);
  assert.deepEqual(screenshot.sleeps, [30, 60]);
  assert.equal(screenshot.nativeReads, 0);
});
test("bindComposerKeys routes Linux Ctrl+Shift+V / Shift+Insert to external paste actions", () => {
  const r = rig(undefined, true);
  const bindings: any[] = [];
  r.bindComposerKeys({ bind_keys: (list: any[]) => bindings.push(...list) });
  assert.ok(bindings.some((b) => b.keystroke === "ctrl-v" && b.action === "herdrchat_paste" && b.context === "HerdrChatEmpty > Input"));
  assert.ok(bindings.some((b) => b.keystroke === "ctrl-shift-v" && b.action === "herdrchat_paste_external" && b.context === "HerdrChatEmpty > Input"));
  assert.ok(bindings.some((b) => b.keystroke === "shift-insert" && b.action === "herdrchat_paste_external" && b.context === "HerdrChatComposer > Input"));
  assert.ok(bindings.some((b) => b.keystroke === "ctrl-shift-v" && b.action === "herdrchat_paste_anywhere_external" && b.context === "HerdrChat"));
});
test("pasteField reads wl-paste first on Linux and falls back to native clipboard when unavailable", async () => {
  const r = rig("stale", true, {
    withSleep: true,
    execQueue: [{ code: 0, stdout: "secondary field dictation", stderr: "" }],
  });
  r.pasteField(r.ta, r.cx);
  await r.drain();
  assert.deepEqual(r.calls, [["wl-paste", ["--no-newline", "--type", "text"], { timeout: 800 }]]);
  assert.equal(r.text, "secondary field dictation");
  assert.equal(r.nativeReads, 0);

  const x11 = rig("x11 secondary", true, {
    withSleep: true,
    execQueue: [{ code: 1, stdout: "", stderr: "WAYLAND_DISPLAY is not set" }],
  });
  x11.pasteField(x11.ta, x11.cx);
  await x11.drain();
  assert.equal(x11.text, "x11 secondary");
  assert.equal(x11.nativeReads, 1);
});
test("a non-text clipboard still uses the image handler; other platforms keep native paste", async () => {
  const r = rig(undefined); r.c.pasteKey(r.cx); await r.finish({ code: 1, stdout: "" });
  assert.equal(r.images, 1);
  const mac = rig(undefined, false); mac.c.pasteKey(mac.cx);
  assert.equal(mac.images, 1); assert.equal(mac.calls.length, 0);
});
test("main.js suppresses 'The clipboard has no image' on keyboard paste misses while keeping it for explicit + menu paste", () => {
  assert.match(mainSource, /onPasteOther:\s*\(cx\)\s*=>\s*this\.pasteImage\(cx,\s*\{\s*silentIfEmpty:\s*true\s*\}\)/);
  assert.match(mainSource, /case "plus:image":[\s\S]*?this\.pasteImage\(cx\);/);
  assert.match(mainSource, /if \(!silentIfEmpty\) this\.flash\("The clipboard has no image", cx\);/);
});
