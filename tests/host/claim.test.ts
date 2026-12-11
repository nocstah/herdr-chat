// The composer claims the keyboard (herdr-app/mods/chat/claim.js): what a keystroke types into it from elsewhere in
// the chat, when the pointer over the chat may give it the keyboard, and ensuring modals, swarm panels, and secondary
// inputs never lose keystrokes or focus to the main composer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
// @ts-expect-error a plain JS module of the mod's
import { HOVER_CLAIM_MS, consumeShieldedTyping, isKeysBusy, markTypingShielded, mayClaim, shieldTyping, typedChar } from "../../herdr-app/mods/chat/claim.js";

const none = { control: false, alt: false, platform: false, function: false, shift: false };
const key = (key_char: string | undefined, mods: Partial<typeof none> = {}, name?: string) => ({
  key: name ?? key_char ?? "",
  key_char,
  modifiers: { ...none, ...mods },
});

test("typedChar: a printable character, with Shift at most; chords and control keys type nothing", () => {
  assert.equal(typedChar(key("a")), "a");
  assert.equal(typedChar(key("A", { shift: true })), "A");
  assert.equal(typedChar(key(" ")), " ");
  assert.equal(typedChar(key("é")), "é");
  assert.equal(typedChar(key("/")), "/");
  assert.equal(typedChar(key("c", { control: true })), null);
  assert.equal(typedChar(key("v", { platform: true })), null);
  assert.equal(typedChar(key("x", { alt: true })), null);
  assert.equal(typedChar(key("\r")), null);
  assert.equal(typedChar(key("\t")), null);
  assert.equal(typedChar(key("\x1b")), null);
  assert.equal(typedChar(key("\x7f")), null);
  assert.equal(typedChar(key(undefined)), null);
  assert.equal(typedChar(null), null);
});

test("mayClaim: only after a press elsewhere, while Herdr's focus is on this chat's pane, and nothing in the chat has the keys", () => {
  const s = { composerFocused: false, busy: false, keysElsewhere: true, focused: { pane: "p1", tab: "t1" }, pane: "p1", tab: "t1" };
  assert.equal(mayClaim(s), true);
  assert.equal(mayClaim({ ...s, keysElsewhere: false }), false, "a press in the chat keeps the keys where it put them");
  assert.equal(mayClaim({ ...s, composerFocused: true }), false);
  assert.equal(mayClaim({ ...s, busy: true }), false);
  assert.equal(mayClaim({ ...s, focused: { pane: "p2", tab: "t1" } }), false, "a terminal clicked in a split keeps its keys");
  assert.equal(mayClaim({ ...s, focused: { pane: "p1", tab: "t2" } }), false);
  assert.equal(mayClaim({ ...s, focused: null }), false);
  assert.equal(mayClaim({ ...s, pane: null }), false);
  assert.ok(HOVER_CLAIM_MS >= 150 && HOVER_CLAIM_MS <= 500);
});

test("isKeysBusy: stands down composer auto-claim for swarm surfaces, modals, dialogs, and focused secondary inputs", () => {
  const idle = {
    picker: false,
    dialog: false,
    find: false,
    askCard: false,
    artifactModal: false,
    pastePreview: false,
    swarmOpen: false,
    swarmModal: false,
    swarmStart: false,
    otherInputFocused: false,
  };
  assert.equal(isKeysBusy(null), false);
  assert.equal(isKeysBusy(idle), false);
  for (const field of Object.keys(idle) as Array<keyof typeof idle>) {
    assert.equal(isKeysBusy({ ...idle, [field]: true }), true, `${field} must mark keys busy`);
  }
});

test("shieldTyping: shields printable keys for typeAnywhere without calling stop_propagation (so GPUI text input inserts them)", () => {
  let handler: ((e: any, cx: any) => void) | null = null;
  const el = {
    on_key_down(fn: (e: any, cx: any) => void) {
      handler = fn;
      return el;
    },
  };
  assert.equal(shieldTyping(el), el);
  assert.ok(handler);

  const run = (ev: any, cloneForParent = false) => {
    let stopped = false;
    handler!(ev, { stop_propagation() { stopped = true; } });
    const parentEv = cloneForParent ? { ...ev, modifiers: { ...ev.modifiers } } : ev;
    const shielded = consumeShieldedTyping(parentEv);
    return { stopped, shielded };
  };

  // Printable characters are marked shielded (even across freshly serialized parent KeyEvent objects)
  // while leaving propagation intact so GPUI's EntityInputHandler inserts the character.
  assert.deepEqual(run(key("h")), { stopped: false, shielded: true });
  assert.deepEqual(run(key("h"), true), { stopped: false, shielded: true });
  assert.deepEqual(run(key("H", { shift: true }), true), { stopped: false, shielded: true });
  assert.deepEqual(run(key(" "), true), { stopped: false, shielded: true });
  assert.deepEqual(run(key("/"), true), { stopped: false, shielded: true });

  // Once consumed, an unshielded printable key on #herdr-chat is not suppressed.
  assert.equal(consumeShieldedTyping(key("h")), false);

  // Shortcuts and control keys are neither stopped nor marked shielded.
  assert.deepEqual(run(key("v", { control: true })), { stopped: false, shielded: false }, "Ctrl+V must pass through");
  assert.deepEqual(run(key("v", { control: true, shift: true })), { stopped: false, shielded: false }, "Ctrl+Shift+V must pass through");
  assert.deepEqual(run(key("\r", {}, "enter")), { stopped: false, shielded: false }, "Enter must pass through");
  assert.deepEqual(run(key("\x1b", {}, "escape")), { stopped: false, shielded: false }, "Escape must pass through");
  assert.deepEqual(run(key("\t", {}, "tab")), { stopped: false, shielded: false }, "Tab must pass through");
  assert.deepEqual(run(key("\x7f", {}, "backspace")), { stopped: false, shielded: false }, "Backspace must pass through");

  // Direct modal helper behaves identically.
  assert.equal(markTypingShielded(key("q")), true);
  assert.equal(consumeShieldedTyping(key("q")), true);
  assert.equal(consumeShieldedTyping(key("q")), false);
});

test("swarm start card, drawer inputs, and maximized modal keep keystrokes and focus away from main composer", async () => {
  const gpuiKitSrc = `
    function makeNode(tag) {
      const node = {
        _tag: tag,
        _id: null,
        _children: [],
        _keyDown: [],
        _actions: new Map(),
        _focusHandle: null,
      };
      const proxy = new Proxy(node, {
        get(target, prop) {
          if (prop in target) return target[prop];
          if (prop === "id") return (v) => { target._id = v; return proxy; };
          if (prop === "on_key_down") return (fn) => { target._keyDown.push(fn); return proxy; };
          if (prop === "on_action") return (a, fn) => { target._actions.set(a, fn); return proxy; };
          if (prop === "track_focus") return (fh) => { target._focusHandle = fh; return proxy; };
          if (prop === "child") return (ch) => { if (ch != null) target._children.push(ch); return proxy; };
          if (prop === "children") return (chs) => { if (Array.isArray(chs)) for (const ch of chs) if (ch != null) target._children.push(ch); return proxy; };
          if (prop === "when") return (cond, fn) => (cond ? fn(proxy) : proxy);
          if (prop === "hover") return (fn) => { fn(makeNode("hover")); return proxy; };
          return () => proxy;
        },
      });
      return proxy;
    }
    export const div = () => makeNode("div");
    export const image = () => makeNode("image");
    export const svg = () => makeNode("svg");
  `;

  const gpuiBaseSrc = `
    import { div } from "gpui-kit";
    function makeState(opts = {}) {
      const handlers = new Map();
      const state = {
        _value: opts.value ?? "",
        _focusCount: 0,
        _emit(ev, cx) { for (const fn of handlers.get(ev) ?? []) fn({}, cx); },
        value() { return state._value; },
        set_value(v) { state._value = typeof v === "string" ? v : v.text; },
        set_auto_grow() {},
        set_selected_range() {},
        selected_range() { return { start: 0, end: 0 }; },
        replace(t) { state._value += t; },
        focus() { state._focusCount++; state._emit("focus", { notify() {} }); },
        blur() { state._emit("blur", { notify() {} }); },
        release() {},
        on(ev, fn) {
          if (!handlers.has(ev)) handlers.set(ev, []);
          handlers.get(ev).push(fn);
          return true;
        },
      };
      return state;
    }
    export const v_flex = () => div();
    export const h_flex = () => div();
    export const InputState = { new: makeState };
    export const TextareaState = { new: makeState };
    export const Input = { new: (state) => { const el = div(); el._tag = "Input"; el._state = state; return el; } };
    export const Textarea = { new: (state) => { const el = div(); el._tag = "Textarea"; el._state = state; return el; } };
  `;

  const herdrSrc = `
    export const exec = async () => ({ code: 1, stdout: "", stderr: "" }); // the composer's wl-paste read
    export const appHome = () => "/tmp/herdr-claim-test";
    export const readTextFile = async () => "";
    export const settings = () => ({ font_family: "JetBrains Mono", dark: true });
    export const platform = () => "linux";
  `;

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "gpui-kit" || specifier === "gpui-base" || specifier === "herdr") {
        return { url: `claim-swarm-mock:${specifier}`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "claim-swarm-mock:gpui-kit") return { format: "module", source: gpuiKitSrc, shortCircuit: true };
      if (url === "claim-swarm-mock:gpui-base") return { format: "module", source: gpuiBaseSrc, shortCircuit: true };
      if (url === "claim-swarm-mock:herdr") return { format: "module", source: herdrSrc, shortCircuit: true };
      return nextLoad(url, context);
    },
  });

  const findPathById = (node: any, id: string, trail: any[] = []): any[] | null => {
    if (!node || typeof node !== "object") return null;
    const next = [...trail, node];
    if (node._id === id) return next;
    for (const ch of node._children ?? []) {
      const hit = findPathById(ch, id, next);
      if (hit) return hit;
    }
    return null;
  };

  // Mirrors GPUI's dispatch_key_down: delivers KeyDownEvent from target up to root (each listener
  // receives a fresh event snapshot, as gpui-kit serializes across Rust->JS), then only runs
  // EntityInputHandler text insertion into the target's Input/Textarea when propagation was NOT stopped.
  const directInputState = (node: any): any => {
    for (const ch of node?._children ?? []) {
      if ((ch?._tag === "Input" || ch?._tag === "Textarea") && ch._state) return ch._state;
    }
    return null;
  };

  const bubbleKeyDown = (root: any, targetId: string, ev: any) => {
    const path = findPathById(root, targetId);
    assert.ok(path, `expected #${targetId} to be rendered`);
    let stopped = false;
    const cx = {
      stop_propagation() { stopped = true; },
      notify() {},
    };
    for (let i = path.length - 1; i >= 0; i--) {
      for (const fn of path[i]._keyDown ?? []) {
        const snapshot = { ...ev, modifiers: { ...(ev.modifiers ?? {}) } };
        fn(snapshot, cx);
        if (stopped) break;
      }
      if (stopped) break;
    }
    const ch = typedChar(ev);
    const inputState = directInputState(path[path.length - 1]);
    if (!stopped && ch != null && inputState) inputState.replace(ch);
    return { stopped };
  };

  try {
    const swarmUrl = new URL("../../herdr-app/mods/chat/swarm.js", import.meta.url).href + `?t=${Date.now()}`;
    const { SwarmPanel, swarmStrip, swarmDrawer, swarmModal }: any = await import(swarmUrl);
    // @ts-expect-error mocked via registerHooks
    const { div }: any = await import("gpui-kit");

    const theme = {
      background: "#111111", surface: "#181818", popover: "#1c1c1c", raised: "#222222",
      hover: "#262626", border: "#333333", input: "#444444", foreground: "#eeeeee",
      muted: "#aaaaaa", dim: "#777777", accent: "#38bdf8", solid: "#38bdf8",
      solid_foreground: "#000000", blocked: "#f87171",
      ansi1: "#f87171", ansi2: "#34d399", ansi3: "#fbbf24", ansi4: "#60a5fa", ansi5: "#c084fc", ansi6: "#22d3ee",
    };

    const makeHarness = (swarmState: any) => {
      let modalFocused = false;
      let modalFocusCalls = 0;
      const composer = { focused: false, text: "", focusCalls: 0, focus() { this.focused = true; this.focusCalls++; }, typeText(ch: string) { this.text += ch; } };
      const cx = {
        focus_handle: () => ({
          focus() { modalFocused = true; modalFocusCalls++; composer.focused = false; },
          is_focused: () => modalFocused,
          release() { modalFocused = false; },
        }),
        notify() {},
        spawn(fn: any) { void fn(cx); },
        stop_propagation() {},
      };
      const v: any = {
        view: "t5",
        store: { state: { swarm: swarmState } },
        composer,
        debug: { mark() {} },
        conn: { req: async () => ({}) },
        req: async () => ({}),
        fire() {},
        flash() {},
        log() {},
        showFace() {},
        enlarge() {},
        control(what: string, c = cx) {
          if (what.startsWith("swarm:")) v.swarm.control(what.slice(6), c);
        },
        keysBusy() {
          return isKeysBusy({
            swarmOpen: Boolean(v.swarm?.open),
            swarmModal: Boolean(v.swarm?.modal),
            swarmStart: Boolean(v.swarm?.startOpen),
            otherInputFocused: Boolean(v.swarm?.hasFocus?.()),
          });
        },
        typeAnywhere(e: any, c: any) {
          const shielded = consumeShieldedTyping(e);
          if (shielded || composer.focused || v.keysBusy()) return;
          const ch = typedChar(e);
          if (ch == null) return;
          composer.focus();
          composer.typeText(ch);
          c.stop_propagation();
        },
      };
      v.swarm = new SwarmPanel(v, cx);
      const wrapRoot = (child: any) => div().id("herdr-chat").on_key_down((e: any, c: any) => v.typeAnywhere(e, c)).child(child);
      return { v, cx, composer, wrapRoot, getModalFocusCalls: () => modalFocusCalls };
    };

    const renderCtx = { t: theme, colW: 680, imageRel: () => null, imagePending: () => false, traceThumb() {}, enlarge() {} };

    // 1. Launch /swarm start card: typing in startInput never leaks into the main composer.
    const startH = makeHarness(null);
    startH.v.control("swarm:start:open", startH.cx);
    assert.equal(startH.v.swarm.startOpen, true);
    assert.equal(startH.v.swarm.focusedInput, "start");
    assert.equal(startH.v.swarm.hasFocus(), true);
    assert.equal(startH.v.swarm.activeInput(), startH.v.swarm.startInput);
    assert.equal(startH.v.keysBusy(), true);
    assert.equal(mayClaim({ composerFocused: false, busy: startH.v.keysBusy(), keysElsewhere: true, focused: { pane: "p1", tab: "t1" }, pane: "p1", tab: "t1" }), false);

    const startRoot = startH.wrapRoot(swarmStrip(startH.v, startH.v.store.state, theme));
    const startKey = bubbleKeyDown(startRoot, "swarm-start-field", key("a"));
    assert.equal(startKey.stopped, false, "printable key in startInput must keep propagation open for GPUI text input");
    assert.equal(startH.v.swarm.startInput.value(), "a", "GPUI text input must receive typed characters in startInput");
    assert.equal(startH.composer.text, "", "main composer must receive nothing");
    assert.equal(startH.composer.focused, false, "main composer must not steal focus");

    // Defense in depth: even if keysBusy() were false, shieldTyping alone still keeps typeAnywhere out.
    const savedKeysBusy = startH.v.keysBusy;
    startH.v.keysBusy = () => false;
    const shieldOnlyKey = bubbleKeyDown(startRoot, "swarm-start-field", key("b"));
    startH.v.keysBusy = savedKeysBusy;
    assert.equal(shieldOnlyKey.stopped, false);
    assert.equal(startH.v.swarm.startInput.value(), "ab");
    assert.equal(startH.composer.text, "");
    assert.equal(startH.composer.focused, false);

    // Control keys / shortcuts pass through fieldWrap so Ctrl+Enter / Esc / paste actions work.
    assert.equal(bubbleKeyDown(startRoot, "swarm-start-field", key("\r", { control: true }, "enter")).stopped, false);
    assert.equal(bubbleKeyDown(startRoot, "swarm-start-field", key("v", { control: true, shift: true })).stopped, false);

    // Closing the launch card clears busy state and returns focus to composer.
    startH.v.control("swarm:start:close", startH.cx);
    assert.equal(startH.v.swarm.startOpen, false);
    assert.equal(startH.v.swarm.focusedInput, null);
    assert.equal(startH.v.keysBusy(), false);
    assert.equal(startH.composer.focused, true);

    // 2. Active swarm: Board & Members inputs in both docked drawer and maximized modal never leak to main composer.
    const snap = {
      coordinator_id: "coord-1",
      title: "Fix autofocus",
      me: "coordinator",
      head_seq: 1,
      counts: { active: 2, working: 1, waiting: 1, blocked: 0, killed: 0, attention: 0 },
      channels: [{ name: "main", message_count: 1, archived: false }],
      members: [
        { name: "coordinator", status: "working", steps: 1, posts: 1, unread: 0, killed: false, role_worker: false },
        { name: "api-1", status: "waiting", steps: 2, posts: 0, unread: 0, killed: false, role_worker: false },
      ],
      messages: [{ seq: 1, agent: "coordinator", channel: "main", text: "Kickoff", ts: Date.now() }],
      models: ["gemini-pro"],
    };

    const modalH = makeHarness(snap);
    modalH.composer.focused = true;
    modalH.v.control("swarm:open:board", modalH.cx);
    modalH.v.control("swarm:modal", modalH.cx);
    assert.equal(modalH.v.swarm.modal, true);
    assert.equal(modalH.getModalFocusCalls(), 1, "expanding swarm modal takes focus off hidden composer");
    assert.equal(modalH.composer.focused, false);
    assert.equal(modalH.v.keysBusy(), true);

    // Clicking a target pill focuses postInput so typing immediately steers that worker.
    modalH.v.control("swarm:post:target:api-1", modalH.cx);
    assert.equal(modalH.v.swarm.focusedInput, "post");
    assert.equal(modalH.v.swarm.activeInput(), modalH.v.swarm.postInput);

    const modalBoardRoot = modalH.wrapRoot(swarmModal(modalH.v, modalH.v.store.state, theme, renderCtx));
    for (const [id, input] of [
      ["swarm-post-field", modalH.v.swarm.postInput],
      ["swarm-board-search", modalH.v.swarm.searchInput],
      ["swarm-modal-dialog", null],
    ] as const) {
      const res = bubbleKeyDown(modalBoardRoot, id, key("x"));
      assert.equal(res.stopped, false, `printable key in #${id} must keep propagation open for GPUI text input`);
      if (input) assert.equal(input.value(), "x", `#${id} must receive typed text`);
      assert.equal(modalH.composer.text, "", `typing in #${id} must not reach main composer`);
      assert.equal(modalH.composer.focused, false, `typing in #${id} must not focus main composer`);
    }

    // Members -> Add worker inputs in modal are also shielded and receive typed characters.
    modalH.v.control("swarm:tab:members", modalH.cx);
    modalH.v.control("swarm:add:open", modalH.cx);
    assert.equal(modalH.v.swarm.focusedInput, "addName");
    assert.equal(modalH.v.swarm.activeInput(), modalH.v.swarm.addNameInput);
    const modalMembersRoot = modalH.wrapRoot(swarmModal(modalH.v, modalH.v.store.state, theme, renderCtx));
    for (const [id, input] of [
      ["swarm-add-name", modalH.v.swarm.addNameInput],
      ["swarm-add-model", modalH.v.swarm.addModelInput],
      ["swarm-add-brief", modalH.v.swarm.addBriefInput],
    ] as const) {
      const res = bubbleKeyDown(modalMembersRoot, id, key("w"));
      assert.equal(res.stopped, false, `printable key in #${id} must keep propagation open for GPUI text input`);
      assert.equal(input.value(), "w", `#${id} must receive typed text`);
      assert.equal(modalH.composer.text, "", `typing in #${id} must not reach main composer`);
    }

    // Escape on swarm-modal-dialog (when no input is focused) closes addOpen first, then closes the modal.
    modalH.v.swarm.addNameInput.blur();
    assert.equal(modalH.v.swarm.focusedInput, null);
    const escAdd = bubbleKeyDown(modalMembersRoot, "swarm-modal-dialog", key("\x1b", {}, "escape"));
    assert.equal(escAdd.stopped, true);
    assert.equal(modalH.v.swarm.addOpen, false);
    assert.equal(modalH.v.swarm.open, true, "first Esc closes add-worker form, keeping modal open");

    const modalMembersClosedAdd = modalH.wrapRoot(swarmModal(modalH.v, modalH.v.store.state, theme, renderCtx));
    const escModal = bubbleKeyDown(modalMembersClosedAdd, "swarm-modal-dialog", key("\x1b", {}, "escape"));
    assert.equal(escModal.stopped, true);
    assert.equal(modalH.v.swarm.open, false);
    assert.equal(modalH.v.swarm.modal, false);
    assert.equal(modalH.v.keysBusy(), false);
    assert.equal(modalH.composer.focused, true);

    // Docked drawer Board inputs are shielded too.
    const dockH = makeHarness(snap);
    dockH.v.control("swarm:open:board", dockH.cx);
    dockH.v.control("swarm:reply:api-1", dockH.cx);
    assert.equal(dockH.v.swarm.focusedInput, "post");
    assert.equal(dockH.v.keysBusy(), true);
    const dockRoot = dockH.wrapRoot(swarmDrawer(dockH.v, dockH.v.store.state, theme, renderCtx));
    const dockKey = bubbleKeyDown(dockRoot, "swarm-post-field", key("z"));
    assert.equal(dockKey.stopped, false);
    assert.equal(dockH.v.swarm.postInput.value(), "z");
    assert.equal(dockH.composer.text, "");
    assert.equal(dockH.composer.focused, false);

    // After closing Swarm, normal typeAnywhere works again on the chat root.
    dockH.v.control("swarm:close", dockH.cx);
    dockH.composer.focused = false;
    const idleRoot = dockH.wrapRoot(div().id("timeline-msg"));
    const idleKey = bubbleKeyDown(idleRoot, "timeline-msg", key("k"));
    assert.equal(idleKey.stopped, true);
    assert.equal(dockH.composer.focused, true);
    assert.equal(dockH.composer.text, "k");
  } finally {
    hooks.deregister();
  }
});
