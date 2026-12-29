// Plain-typing invalidation fast-path & single-pass edit diff tests for herdr-chat's Composer.
// Ensures ordinary typing bursts inside a non-empty draft do not trigger root HerdrChat
// re-renders on every character, while every UI-visible transition still notifies immediately.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

async function loadComposerModule() {
  const gpuiKitSrc = `
    function makeNode() {
      const proxy = new Proxy({}, { get: () => () => proxy });
      return proxy;
    }
    export const div = () => makeNode();
    export const image = () => makeNode();
    export const svg = () => makeNode();
  `;
  const gpuiBaseSrc = `
    import { div } from "gpui-kit";
    export const v_flex = () => div();
    export const h_flex = () => div();
    export const TextareaState = {
      new(opts = {}) {
        const handlers = new Map();
        const state = {
          _value: opts.value ?? "",
          _tokens: [],
          _sel: { start: 0, end: 0 },
          _emit(ev, cx) { for (const fn of handlers.get(ev) ?? []) fn({}, cx); },
          value() { return state._value; },
          set_value(v) {
            if (typeof v === "string") { state._value = v; state._tokens = []; }
            else { state._value = v.text; state._tokens = v.tokens ?? []; }
          },
          tokens() { return state._tokens; },
          replace_with_token(tok) {
            const { start, end } = state._sel;
            state._value = state._value.slice(0, start) + tok.text + state._value.slice(end);
            state._tokens.push({ range: { start, end: start + tok.text.length }, token: tok });
          },
          set_auto_grow() {},
          set_selected_range(r) { state._sel = r; },
          selected_range() { return state._sel; },
          replace(t) { state._value += t; },
          focus() {},
          on(ev, fn) {
            if (!handlers.has(ev)) handlers.set(ev, []);
            handlers.get(ev).push(fn);
            return true;
          },
        };
        return state;
      },
    };
    export const Textarea = { new: () => div() };
    export const InputState = { new: () => ({ focus() {}, value() { return ""; }, set_value() {}, on() { return true; } }) };
    export const Input = { new: () => div() };
  `;
  const herdrSrc = `
    export const exec = async () => ({ code: 1, stdout: "", stderr: "" });
    export const appHome = () => "/tmp/herdr-test-home";
    export const readTextFile = async () => "";
    export const settings = () => ({});
    export const platform = () => "linux";
  `;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "gpui-kit" || specifier === "gpui-base" || specifier === "herdr") {
        return { url: `composer-notify-mock:${specifier}`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "composer-notify-mock:gpui-kit") return { format: "module", source: gpuiKitSrc, shortCircuit: true };
      if (url === "composer-notify-mock:gpui-base") return { format: "module", source: gpuiBaseSrc, shortCircuit: true };
      if (url === "composer-notify-mock:herdr") return { format: "module", source: herdrSrc, shortCircuit: true };
      return nextLoad(url, context);
    },
  });
  const modUrl = new URL("../../herdr-app/mods/chat/composer.js", import.meta.url).href + `?t=${Date.now()}-${Math.random()}`;
  const mod: any = await import(modUrl);
  return { mod, cleanup: () => hooks.deregister() };
}

test("ordinary typing burst triggers only 1 root notify on empty->non-empty transition, then 0 per character", async () => {
  const { mod, cleanup } = await loadComposerModule();
  try {
    const { Composer, composerRenderSnapshot, shouldNotifyOnComposerChange } = mod;
    let notifies = 0;
    let prevSig: any = null;
    const cx: any = {
      notify() { notifies++; },
      stop_propagation() {},
      timer: { after: () => ({ cancel() {} }) },
    };
    const comp = new Composer(cx, {
      onChange: (c: any, meta: any) => {
        const nextSig = composerRenderSnapshot(comp, {});
        const should = shouldNotifyOnComposerChange(prevSig, nextSig, meta);
        prevSig = nextSig;
        if (should) c.notify();
      },
      skills: () => [{ command: "plan", name: "plan" }],
    });
    prevSig = composerRenderSnapshot(comp, {});

    const message = "Hello world! Typing a long prompt with emoji 🚀 and punctuation.";
    let typed = "";
    for (const ch of message) {
      typed += ch;
      comp.ta._value = typed;
      comp.ta._emit("change", cx);
    }
    // Only the very first character ("H": empty -> non-empty) needed a root chat re-render
    assert.equal(notifies, 1);
    assert.equal(comp.value, message);
    assert.equal(comp.cursor, message.length);

    // Deleting back to whitespace-only and then empty MUST notify on both transitions
    comp.ta._value = "   ";
    comp.ta._emit("change", cx);
    assert.equal(notifies, 2);

    comp.ta._value = "";
    comp.ta._emit("change", cx);
    assert.equal(notifies, 3);
  } finally {
    cleanup();
  }
});

test("shouldNotifyOnComposerChange always notifies on menus, pastes, pills, history, startup cancel, dialogs, and buttons", async () => {
  const { mod, cleanup } = await loadComposerModule();
  try {
    const { Composer, composerRenderSnapshot, shouldNotifyOnComposerChange } = mod;
    const cx: any = { notify() {}, stop_propagation() {} };
    const comp = new Composer(cx, { skills: () => [{ command: "plan", name: "plan" }] });
    comp.set("hello");
    const base = composerRenderSnapshot(comp, {});

    // Same ordinary non-empty state -> false
    comp.set("hello world");
    assert.equal(shouldNotifyOnComposerChange(base, composerRenderSnapshot(comp, {})), false);

    // Meta triggers -> always true
    for (const flag of ["collapsed", "pillConverted", "historyCleared", "startupCancelled"]) {
      assert.equal(shouldNotifyOnComposerChange(base, composerRenderSnapshot(comp, {}), { [flag]: true }), true, flag);
    }

    // Menu open -> true
    comp.menu = { kind: "slash", query: "mo", items: [{ name: "model" }], sel: 0 };
    const withMenu = composerRenderSnapshot(comp, {});
    assert.equal(shouldNotifyOnComposerChange(base, withMenu), true);
    assert.equal(shouldNotifyOnComposerChange(withMenu, withMenu), true);
    comp.menu = null;

    // Paste chip present -> true (tooltip unpack eligibility depends on value.length)
    comp.chips = [{ kind: "paste", id: 1, text: "x".repeat(2000), mode: "inline" }];
    assert.equal(shouldNotifyOnComposerChange(base, composerRenderSnapshot(comp, {})), true);
    assert.equal(shouldNotifyOnComposerChange(composerRenderSnapshot(comp, {}), composerRenderSnapshot(comp, {})), true);
    comp.chips = [];

    // Dialog / picker / flash / working / peekMode transitions -> true
    assert.equal(shouldNotifyOnComposerChange(base, composerRenderSnapshot(comp, { hasDialog: true })), true);
    assert.equal(shouldNotifyOnComposerChange(base, composerRenderSnapshot(comp, { picker: { kind: "model" } })), true);
    assert.equal(shouldNotifyOnComposerChange(base, composerRenderSnapshot(comp, { hasFlash: true })), true);
    assert.equal(shouldNotifyOnComposerChange(base, composerRenderSnapshot(comp, { working: true })), true);
    assert.equal(shouldNotifyOnComposerChange(base, composerRenderSnapshot(comp, { launchQueued: true })), true);
  } finally {
    cleanup();
  }
});

test("single-pass diffEdit in composer collapses large pastes and detects skill pills accurately", async () => {
  const { mod, cleanup } = await loadComposerModule();
  try {
    const { Composer } = mod;
    const collapsed: string[] = [];
    const metas: any[] = [];
    const cx: any = { notify() {}, stop_propagation() {} };
    const comp = new Composer(cx, {
      onPasteCollapse: (text: string) => collapsed.push(text),
      onChange: (_c: any, meta: any) => metas.push(meta),
      skills: () => [{ command: "plan", name: "plan" }],
    });

    // Mid-string insertion & deletion update cursor accurately
    comp.ta._value = "ab";
    comp.ta._emit("change", cx);
    comp.ta._value = "a🚀b";
    comp.ta._emit("change", cx);
    assert.equal(comp.cursor, 3); // "a" (1) + "🚀" (2 UTF-16 code units)
    comp.ta._value = "ab";
    comp.ta._emit("change", cx);
    assert.equal(comp.cursor, 1);

    // Large multi-line paste collapses cleanly and sets meta.collapsed = true
    const bigPaste = Array.from({ length: 12 }, (_, i) => `line ${i}`).join("\n");
    comp.ta._value = "a" + bigPaste + "b";
    comp.ta._emit("change", cx);
    assert.equal(collapsed.length, 1);
    assert.equal(collapsed[0], bigPaste);
    assert.equal(comp.value, "ab");
    assert.equal(metas.at(-1)?.collapsed, true);

    // Typing `/plan ` character-by-character converts to a skill pill and sets meta.pillConverted = true
    comp.set("");
    for (const ch of "/plan ") {
      comp.ta._value += ch;
      comp.ta._emit("change", cx);
    }
    assert.equal(metas.at(-1)?.pillConverted, true);
  } finally {
    cleanup();
  }
});

test("long drafts keep cursor, mentions, commands and trailing paste behavior", async () => {
  const { mod, cleanup } = await loadComposerModule();
  try {
    const pasted: string[] = [];
    const cx = { notify() {} };
    const comp = new mod.Composer(cx, { onPasteCollapse: (s: string) => pasted.push(s) });
    const draft = "Example 🚀 ".repeat(450);
    const edit = (text: string) => {
      comp.ta._value = text;
      comp.ta._emit("change", cx);
    };
    comp.set(draft);
    edit(draft + "é");
    assert.equal(comp.cursor, draft.length + 1);
    assert.equal(comp.wanted(), null);
    edit(draft);
    assert.equal(comp.cursor, draft.length);
    edit(draft + "@notes");
    assert.equal(comp.wanted().query, "notes");
    edit(draft + "/plan");
    assert.equal(comp.wanted().kind, "slash");
    edit(draft);
    const paste = "one more line\n".repeat(15);
    edit(draft + paste);
    assert.deepEqual(pasted, [paste]);
    assert.equal(comp.value, draft);
    assert.equal(comp.cursor, draft.length);
  } finally {
    cleanup();
  }
});
