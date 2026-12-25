// End-to-end mocked HerdrChat test for deleting queued steer/follow-up messages while editing them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

test("HerdrChat shows Editing queued bar with Delete, detaches edit chips, preserves prior draft, and handles empty Enter/Esc safely", async () => {
  const gpuiKitSrc = `
    function makeNode(tag) {
      const node = { _tag: tag, _id: null, _children: [], _clicks: [], _mouseDown: new Map(), _text: [] };
      const proxy = new Proxy(node, {
        get(target, prop) {
          if (prop in target) return target[prop];
          if (prop === "id") return (v) => { target._id = v; return proxy; };
          if (prop === "on_mouse_down") return (btn, fn) => { target._mouseDown.set(btn, fn); return proxy; };
          if (prop === "on_click") return (fn) => { target._clicks.push(fn); return proxy; };
          if (prop === "child") return (ch) => {
            if (typeof ch === "string" || typeof ch === "number") target._text.push(String(ch));
            else if (ch != null) target._children.push(ch);
            return proxy;
          };
          if (prop === "children") return (chs) => {
            if (Array.isArray(chs)) for (const ch of chs) {
              if (typeof ch === "string" || typeof ch === "number") target._text.push(String(ch));
              else if (ch != null) target._children.push(ch);
            }
            return proxy;
          };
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
    export const Popup = { new: (_id, trigger) => div().child(trigger) };
    export const Popover = { new: () => div() };
    export const ScrollHandle = { new: () => ({ scroll_to_item() {}, release() {} }) };
    export const Scrollbar = { horizontal: () => div(), vertical: () => div() };
    export const TextView = { markdown: () => div(), new: () => div() };
    export const TextareaState = {
      new() {
        let v = "";
        return {
          value: () => v,
          set_value(x) { v = typeof x === "string" ? x : x.text; },
          set_auto_grow() {},
          set_selected_range() {},
          selected_range: () => ({ start: v.length, end: v.length }),
          replace(t) { v += t; },
          focus() {},
          on() { return true; },
        };
      },
    };
    export const Textarea = { new: () => div() };
    export const InputState = { new: () => ({ focus() {}, value: () => "", set_value() {}, on() { return true; } }) };
    export const Input = { new: () => div() };
  `;
  const gpuiFpsSrc = `export const fps_monitor = () => ({});`;
  const websocketSrc = `export class WebSocket { constructor() {} close() {} send() {} }`;
  const herdrSrc = `
    export const agents = () => [];
    export const appHome = () => "/tmp/herdr-test-home";
    export const closeOverlay = () => {};
    export const exec = async () => ({ code: 1, stdout: "", stderr: "" });
    export const focused = () => ({ pane: "p1", tab: "tb1", space: "s1" });
    export const hc = async () => ({ code: 0, stdout: "", stderr: "" });
    export const home = () => "/tmp/herdr-test-home";
    export const keys = () => [];
    export const layout = () => ({});
    export const machines = () => [];
    export const nextCommand = () => new Promise(() => {});
    export const notify = () => {};
    export const openOverlay = () => "ov1";
    export const panes = () => [];
    export const platform = () => "linux";
    export const props = () => ({ chat: "c-test", cwd: "/tmp/proj" });
    export const readTextFile = async (p) => p.endsWith("keys.default.linux.json") ? JSON.stringify({ steer: "enter", followUp: "alt-enter" }) : "";
    export const run = () => {};
    export const setShared = () => {};
    export const settings = () => ({ zoom: 1, dark: true });
    export const shared = () => undefined;
    export const spaces = () => [];
    export const terminals = () => [];
    export const theme = () => ({
      background: "#111111", surface: "#181818", raised: "#222222", popover: "#1e1e1e", hover: "#2a2a2a",
      border: "#333333", input: "#444444", foreground: "#eeeeee", muted: "#aaaaaa", dim: "#777777",
      accent: "#5599ff", solid: "#ffffff", solid_foreground: "#000000", blocked: "#ffaa00", working: "#5599ff",
      ansi1: "#ff5555", ansi2: "#55ff55", ansi3: "#ffff55", ansi4: "#5599ff", ansi6: "#55ffff",
    });
    export const updates = () => null;
    export const watchFolder = () => new Promise(() => {});
    export const window = () => ({ active: true, visible: true });
  `;

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "gpui-kit" || specifier === "gpui-base" || specifier === "gpui-fps" || specifier === "herdr" || specifier === "websocket") {
        return { url: `chat-qdel-mock:${specifier}`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "chat-qdel-mock:gpui-kit") return { format: "module", source: gpuiKitSrc, shortCircuit: true };
      if (url === "chat-qdel-mock:gpui-base") return { format: "module", source: gpuiBaseSrc, shortCircuit: true };
      if (url === "chat-qdel-mock:gpui-fps") return { format: "module", source: gpuiFpsSrc, shortCircuit: true };
      if (url === "chat-qdel-mock:herdr") return { format: "module", source: herdrSrc, shortCircuit: true };
      if (url === "chat-qdel-mock:websocket") return { format: "module", source: websocketSrc, shortCircuit: true };
      return nextLoad(url, context);
    },
  });

  const findById = (node: any, id: string): any => {
    if (!node || typeof node !== "object") return null;
    if (node._id === id) return node;
    for (const ch of node._children ?? []) {
      const hit = findById(ch, id);
      if (hit) return hit;
    }
    return null;
  };
  const collectText = (node: any): string[] => {
    if (!node || typeof node !== "object") return [];
    const out = Array.isArray(node._text) ? [...node._text] : [];
    for (const ch of node._children ?? []) out.push(...collectText(ch));
    return out;
  };

  try {
    const { default: HerdrChat }: any = await import(new URL("../../herdr-app/mods/chat/main.js", import.meta.url).href);
    const { loadShortcuts }: any = await import(new URL("../../herdr-app/mods/chat/shortcuts.js", import.meta.url).href);
    const { Composer }: any = await import(new URL("../../herdr-app/mods/chat/composer.js", import.meta.url).href);
    await loadShortcuts();

    const chat = Object.create(HerdrChat.prototype);
    const reqs: { op: string; args: any }[] = [];
    const flashes: string[] = [];
    let abortCalls = 0;
    let sendNowCalls = 0;
    let focusCount = 0;

    const spawned: Promise<unknown>[] = [];
    const cx: any = {
      notify() {},
      spawn(fn: (c: any) => Promise<unknown>) {
        const p = Promise.resolve().then(() => fn(cx));
        spawned.push(p);
      },
      timer: { after: () => {} },
    };

    chat.chat = "c-test";
    chat.cwd = "/tmp/proj";
    chat.homeDir = "/tmp/herdr-test-home";
    chat.width = 900;
    chat.height = 700;
    chat.outerW = 900;
    chat.bottomH = 120;
    chat.sub = false;
    chat.sharedChat = false;
    chat.viewAttach = null;
    chat.launch = null;
    chat.picker = null;
    chat.runAsk = null;
    chat.pastePreviewId = null;
    chat.docPreviewId = null;
    chat.docPreviewBody = null;
    chat.editingQueued = null;
    chat.queueEditing = false;
    chat.sendingNow = false;
    chat.failedSends = [];
    chat.inflightSends = new Map();
    chat.sendSeq = 0;
    const { ConversationMemory } = await import(new URL("../../herdr-app/mods/chat/continuity.js", import.meta.url).href);
    chat.memory = new ConversationMemory(chat, { appHome: () => "/fixture", shared: () => undefined });
    chat.groups = new Map();
    chat.expanded = new Set();
    chat.full = new Map();
    chat.copiedAt = new Map();
    chat.ops = [];
    chat.logLines = [];
    chat.code = { views: new Map(), wanted: new Set(), dead: 0 };
    chat.codeSel = new Map();
    chat.svgSizes = new Map();
    chat.prefs = { widgetsOpen: {}, hiddenStatuses: [], plain: false };
    chat.debug = { mark() {} };
    chat.log = () => {};
    chat.flash = (msg: string) => { flashes.push(msg); chat.flashText = msg ? { text: msg } : null; };
    chat.abort = () => { abortCalls++; };
    chat.rebalancePastes = () => {};
    chat.updateMenu = () => {};
    chat.isSharedReadOnly = () => false;
    chat.sharedMeta = () => null;
    chat.sharedApprovalCard = () => null;
    chat.quotaCard = () => null;
    chat.isPreparing = () => false;
    chat.isEmpty = () => false;
    chat.isPlainMode = () => false;
    chat.isWorking = () => true;
    chat.supportsActivity = () => false;
    chat.activityLogEntries = () => [];
    chat.banner = () => null;
    chat.modDocked = () => false;
    chat.galleryDocked = () => false;
    chat.barSwitch = () => true;
    chat.viewFloats = () => false;
    chat.glassPlan = () => ({ chatBg: "#111111" });
    chat.glassColumn = () => null;
    chat.hud = (el: any) => el;
    chat.modUi = { pane: () => null, band: () => null, ui: null };
    chat.conn = { status: "connected", error: null, connects: 1, autoStart: true, link: { kind: "local" }, welcome: {} };
    chat.updater = { canRestart: () => false, dump: () => ({}) };
    chat.timeline = { sticky: true, top: 0, viewH: 500, total: 200, scale: 1, shown: 2, toBottom() {}, oscLocked: () => false, view: () => ({ _tag: "tl", _children: [] }) };
    chat.store = {
      loaded: true,
      version: 1,
      seq: 1,
      snapshots: 1,
      hasOlder: false,
      queueOrder: ["s-other", "f1"],
      items: [{ id: "u1", kind: "user", text: "work slowly", source: "composer", ts: 1 }],
      state: {
        phase: "working",
        cwd: "/tmp/proj",
        capabilities: { steer: true, followUp: true, audio: true },
        queue: {
          steering: ["other steer"],
          steeringIds: ["s-other"],
          steeringRemovable: [true],
          steeringSendNow: true,
          followUp: ["queued with image"],
          followUpIds: ["f1"],
          followUpRemovable: [true],
        },
        widgets: [],
        statuses: [],
        commands: [],
        dialog: null,
        plan: null,
        background: null,
        swarm: null,
        artifacts: [],
        btw: null,
        modUi: null,
      },
      working: () => true,
      editableQueuedForUp: () => ({ id: "f1", lane: "followUp", text: "queued with image", kind: "message" }),
      sentPrompts: () => ["work slowly"],
    };
    chat.composer = new Composer(cx, {
      onRemoveChip: (ch: any, c: any) => chat.handleRemoveChip(ch, c),
      skills: () => [],
    });
    const origFocus = chat.composer.focus.bind(chat.composer);
    chat.composer.focus = () => { focusCount++; origFocus(); };

    chat.req = async (op: string, args: any) => {
      reqs.push({ op, args });
      if (op === "queue_edit" && args.message === "f1") {
        return { text: "queued with image", images: ["/tmp/att/q1.png"], audio: ["/tmp/att/123-abcdef-clip.wav"] };
      }
      if (op === "queue_edit" && args.message === "s-other") {
        return { text: "other steer", images: [] };
      }
      if (op === "queue_send_now") {
        sendNowCalls++;
        return { sent: true };
      }
      return {};
    };

    // 1. Pre-existing draft + chip in composer, then pull a follow-up for editing.
    chat.composer.set("my draft");
    const priorChip = chat.composer.addChip("/tmp/att/prior.png");
    chat.queueRow("edit", "f1", cx);
    await Promise.all(spawned.splice(0));

    assert.equal(chat.composer.value, "my draft\n\nqueued with image");
    assert.equal(chat.composer.chips.length, 3);
    assert.equal(chat.editingQueued?.lane, "followUp");
    assert.deepEqual(chat.dump().composer.editingQueued, { lane: "followUp", count: 1 });

    // Render shows #composer-edit-bar and #composer-edit-delete inside the composer card.
    const rendered = chat.renderChat(cx);
    const bar = findById(rendered, "composer-edit-bar");
    const delBtn = findById(rendered, "composer-edit-delete");
    assert.ok(bar, "expected #composer-edit-bar while editing a queued message");
    assert.ok(delBtn, "expected #composer-edit-delete button");
    assert.ok(collectText(bar).some((t) => t.includes("Editing queued follow-up")));

    // 2. Click Delete -> restores prior draft + prior chip, detaches edit's image & audio, exits edit mode.
    let stopped = false;
    delBtn._clicks[0]({}, { ...cx, stop_propagation: () => { stopped = true; } });
    assert.equal(stopped, true);
    assert.equal(chat.editingQueued, null);
    assert.equal(chat.composer.value, "my draft");
    assert.deepEqual(chat.composer.chips, [priorChip]);
    assert.ok(reqs.some((r) => r.op === "detach_image" && r.args.path === "/tmp/att/q1.png"));
    assert.ok(reqs.some((r) => r.op === "detach_file" && r.args.path === "/tmp/att/123-abcdef-clip.wav"));
    assert.ok(!reqs.some((r) => r.args?.path === "/tmp/att/prior.png"), "prior chip must stay intact");
    assert.equal(flashes.at(-1), "Deleted queued follow-up");
    assert.equal(findById(chat.renderChat(cx), "composer-edit-bar"), null);
    assert.ok(focusCount >= 2);

    // 3. Edit from empty composer, clear text manually, and press Enter -> deletes without firing queue_send_now.
    chat.composer.clear();
    chat.queueRow("edit", "s-other", cx);
    await Promise.all(spawned.splice(0));
    assert.equal(chat.composer.value, "other steer");
    assert.equal(chat.editingQueued?.lane, "steer");

    chat.composer.set("   ");
    chat.send(cx, "auto");
    assert.equal(chat.editingQueued, null);
    assert.equal(chat.composer.value, "");
    assert.equal(sendNowCalls, 0, "empty Enter while editing queued must delete, never send_now another steer");
    assert.equal(flashes.at(-1), "Deleted queued steer");

    // 4. Edit from empty composer, clear text manually, and press Esc -> deletes without aborting working agent.
    chat.queueRow("edit", "s-other", cx);
    await Promise.all(spawned.splice(0));
    assert.equal(chat.editingQueued?.lane, "steer");
    chat.composer.set("");
    chat.action("herdrchat_escape", cx);
    assert.equal(chat.editingQueued, null);
    assert.equal(abortCalls, 0, "Esc on emptied queued edit must delete edit, not abort the working agent");
    assert.equal(flashes.at(-1), "Deleted queued steer");

    // The host starts spawn synchronously, including during render. A jump to an
    // already-loaded reply must yield before notifying and cancel on a session swap.
    const nav = Object.create(chat);
    const row = { id: "a7", kind: "assistant", text: "Example", ts: 123 };
    const revealed: string[] = [];
    nav.jumpSeq = 0;
    nav.store = { state: { sessionFile: "first", phase: "idle" }, items: [row], get: () => row };
    nav.timeline = { reveal: (id: string) => revealed.push(id) };
    nav.debug = { mark() {} };
    nav.groups = new Map();
    nav.isPlainMode = () => false;
    let frames = 0;
    const frame: any = {
      spawn(fn: (c: any) => Promise<unknown>) { spawned.push(fn(frame)); },
      sleep: async () => {}, timer: { after() {} }, notify() { frames++; },
    };
    nav.jumpToItem(row.id, frame, row.ts);
    assert.deepEqual(revealed, []);
    assert.equal(frames, 0);
    await Promise.all(spawned.splice(0));
    assert.deepEqual(revealed, ["a7"]);
    assert.equal(frames, 1);
    nav.jumpToItem(row.id, frame, row.ts);
    nav.store.state.sessionFile = "second";
    await Promise.all(spawned.splice(0));
    assert.equal(frames, 1);
    nav.myPane = () => ({ pane: "p1", tab: "tb1" });
    nav.keysBusy = () => false;
    nav.keysElsewhere = true;
    nav.composer = { focused: false };
    nav.hoverClaim(true, {
      notify() { assert.fail("hover must use the timer's live context"); },
      timer: { after(_ms: number, fn: (c: any) => void) { fn(frame); } },
    });
    assert.equal(frames, 2);

    // The cards share the composer with the queue. Navigate without changing its contents.
    chat._hasInapseSpaces = true;
    chat.memory.resourceCount = 2;
    chat.memory.returned = { minutes: 6, count: 2, words: 15, first: "a3", prompt: "u1" };
    let jumped = "";
    chat.jumpToItem = (id: string) => { jumped = id; };
    const back = chat.renderChat(cx);
    assert.ok(findById(back, "chip-resources"));
    assert.ok(collectText(back).some(s => s.includes("Since you left")));
    findById(back, "conversation-first")._clicks[0]({}, { ...cx, stop_propagation() {} });
    assert.equal(jumped, "a3");
    assert.equal(chat.memory.returned, null);
    const draft = { id: "s-test", rawText: "fixture", text: "fixture", chips: [], images: [], files: [], pastes: [] };
    chat.inflightSends.set(draft.id, draft);
    chat.memory.settled(draft.id, "pending", cx);
    assert.ok(collectText(chat.renderChat(cx)).some(s => s.includes("Awaiting confirmation")));
    chat.inflightSends.clear();
    chat.retainUnconfirmed(draft);
    const uncertain = chat.renderChat(cx);
    assert.ok(findById(uncertain, "unsent-edit-0"));
    assert.equal(findById(uncertain, "unsent-retry-0"), null);
    chat.onRecord({ t: "send_settled", clientSendId: draft.id, disposition: "queued" }, cx);
    const accepted = chat.renderChat(cx);
    assert.equal(findById(accepted, "unsent-card"), null);
    assert.ok(collectText(findById(accepted, "conversation-delivery")).includes("Queued"));
  } finally {
    hooks.deregister();
  }
});
