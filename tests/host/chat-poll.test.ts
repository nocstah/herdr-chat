// Count whole-window reads made by the real 400 ms chat poll. No app or core required.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const modules: Record<string, string> = {
  "gpui-kit": "export class View {} export const div=null, image=null, svg=null;",
  "gpui-fps": "export const fps_monitor=null;",
  "gpui-base": "export const Input=null,InputState=null,Popover=null,Popup=null,ScrollHandle=null,Scrollbar=null,TextView=null,Textarea=null,TextareaState=null,h_flex=null,v_flex=null;",
  websocket: "export class WebSocket {}",
  herdr: `
    export const env = {};
    export const agents=()=>[], appHome=()=>"/tmp", home=appHome, closeOverlay=null, exec=(...args)=>env.exec(...args), hc=null, keys=()=>[],
      layout=()=>({}), machines=()=>[], nextCommand=null, notify=null, openOverlay=null, props=()=>({}),
      readTextFile=null, writeTextFile=(...args)=>env.writeTextFile(...args),
      settings=()=>({}), theme=()=>({}), updates=()=>null, watchFolder=null;
    export const focused=()=>env.focus, panes=()=>{env.reads.panes++;return env.panes},
      spaces=()=>{env.reads.spaces++;return env.spaces}, terminals=()=>{env.reads.terminals++;return env.terms},
      window=()=>({active:true, visible:true}), run=(...args)=>env.commands.push(args),
      shared=k=>env.shared.get(k), setShared=(k,v)=>env.shared.set(k,v);
  `,
};
const hooks = registerHooks({
  resolve(name, context, next) {
    if (Object.hasOwn(modules, name)) return { url: "chat-poll:" + name, shortCircuit: true };
    return next(name, context);
  },
  load(url, context, next) {
    if (url.startsWith("chat-poll:")) return { format: "module", source: modules[url.slice(10)], shortCircuit: true };
    return next(url, context);
  },
});
const { default: Chat } = await import(new URL("../../herdr-app/mods/chat/main.js", import.meta.url).href);
const { Store } = await import(new URL("../../herdr-app/mods/chat/store.js", import.meta.url).href);
const { buildRows } = await import(new URL("../../herdr-app/mods/chat/rows.js", import.meta.url).href);
const { space } = await import(new URL("../../herdr-app/mods/chat/space.js", import.meta.url).href);
const { env } = await import("herdr" as string);
hooks.deregister();

const cx = { spawn() {}, notify() {} };
function fixture(n = 1) {
  Object.assign(env, {
    reads: { panes: 0, spaces: 0, terminals: 0 }, commands: [], shared: new Map(),
    focus: { pane: "p0", tab: "tab0", space: "s" }, panes: [], terms: [], spaces: [{ id: "s", tabs: [] }],
  });
  return Array.from({ length: n }, (_, i) => {
    const tab = "tab" + i, pane = "p" + i, chat = "c" + i, address = "t" + i;
    env.spaces[0].tabs.push({ id: tab });
    env.panes.push({ pane, tab }, { pane: "terminal" + i, tab, terminal: address });
    env.terms.push({ address, state: "live", status: "idle" });
    const seen: boolean[] = [];
    return Object.assign(Object.create(Chat.prototype), {
      chat, viewAttach: address, place: { pane, tab, space: "s" }, placeFrom: "doc", face: "chat",
      faceReadAt: Date.now(), hadFocus: i === 0, copiedAt: new Map(), bgTickSkip: null,
      memory: { observe(_: unknown, here: boolean) { seen.push(here); } }, seen,
      store: { state: {}, items: [], loaded: true, working: () => false }, conn: { status: "connected" },
      updater: { due: () => false }, debug: { mark() {} }, syncTheme() {}, sessionIdxGen: 0,
      sweptAt: Date.now(), handoffChecked: true, _barSwitchLayout: { at: Date.now(), found: true },
      refocus() {}, log() {},
    });
  });
}

test("a failed billing launch clears only its own staged brief and lets the user retry", async () => {
  for (const edited of [false, true]) {
    const [chat] = fixture();
    let contents = "", notice = "", staged = false;
    env.writeTextFile = async (_path: string, text: string, expected: string) => {
      if (contents !== expected) throw new Error("stale snapshot");
      contents = text;
    };
    chat.remoteMachine = () => null;
    chat.providerName = () => "Antigravity";
    chat.flash = (s: string) => { notice = s; };
    chat.runAgentctlJson = async (args: string[]) => {
      if (args[1] === "handoff-stage") return { path: "/fake/brief.md" };
      staged = contents.includes("# Session Handoff") && args.includes("/fake/brief.md");
      if (edited) contents = "later edit";
      throw new Error("prepare failed");
    };
    const jobs: Promise<void>[] = [];
    const context = { spawn(fn: () => Promise<void>) { jobs.push(fn()); } };
    const model = { id: "test", handoff: { harness: "claude", targetBilling: "api" } };
    chat.launchBillingHandoff(model, { withContext: true }, context);
    chat.launchBillingHandoff(model, { withContext: true }, context);
    await Promise.all(jobs);
    assert.equal(jobs.length, 1);
    assert.ok(staged);
    assert.match(notice, /prepare failed/);
    assert.equal(chat.billingHandoffBusy, false);
    assert.equal(contents, edited ? "later edit" : "");
  }
});

test("active chat reads each full list only once, even while publishing and refreshing session links", () => {
  const [chat] = fixture();
  chat.tick(cx);
  assert.deepEqual(env.reads, { panes: 1, terminals: 1, spaces: 1 });
  assert.equal(env.shared.get("herdr-chat.ready").p0.terminal, "t0");
  assert.equal(chat.viewStatus, "idle");
  env.terms = [{ address: "t0", state: "live", status: "working" }];
  chat.tick(cx);
  assert.equal(chat.viewStatus, "working");
  assert.deepEqual(env.reads, { panes: 2, terminals: 2, spaces: 2 });
});

test("idle chats share visibility checks, still observe drafts, and spread maintenance over five polls", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 800000 });
  const chats = fixture(36);
  const maintenance = [];
  for (let round = 0; round < 5; ++round) {
    const before = env.reads.terminals;
    for (const chat of chats) chat.tick(cx);
    maintenance.push(env.reads.terminals - before);
    t.mock.timers.tick(400);
  }
  assert.deepEqual(maintenance, [8, 8, 8, 8, 8]);
  assert.ok(env.reads.panes <= 45);
  assert.equal(env.reads.spaces, 40);
  for (const [i, chat] of chats.entries()) assert.deepEqual(chat.seen, Array(5).fill(i === 0));
  assert.deepEqual(env.commands, []);
});

test("focus changes, split moves, working chats and handoffs bypass idle throttling", () => {
  const [, a, b, c, d] = fixture(5);
  env.panes.find((p: any) => p.pane === "p1").tab = "tab0";
  a.tick(cx);
  assert.deepEqual(a.seen, [true]);
  assert.equal(a.place.tab, "tab0");
  env.focus = { tab: "tab2", pane: "p2" };
  b.tick(cx);
  assert.deepEqual(b.seen, [true]);
  c.store.working = () => true;
  c.tick(cx);
  assert.equal(c.viewStatus, "idle");
  d.bgTickSkip = 0;
  d.handoff = { terminal: "gone", seen: true };
  let finished = 0;
  d.finishHandoff = () => finished++;
  d.tick(cx);
  assert.equal(finished, 1);
  assert.deepEqual(env.commands, []);
});

test("a missing tab does not wake every idle chat, and direct focus takes effect immediately", () => {
  const chats = fixture(35);
  env.focus = null;
  for (const chat of chats) chat.tick(cx);
  assert.equal(env.reads.terminals, 7);
  assert.equal(env.reads.panes, 7);
  env.focus = { pane: "p1", tab: "tab1" };
  chats[1].tick(cx);
  assert.deepEqual(chats[1].seen, [false, true]);
  assert.equal(env.reads.terminals, 8);
});

test("standalone host lookup is reused within a poll and dropped even if a callback throws", () => {
  const [chat] = fixture();
  chat.viewAttach = null;
  env.terms[0].labels = { "herdr-chat.chat": "c0", "herdr.tab": "tab0" };
  chat.tick(cx);
  assert.equal(env.reads.terminals, 1);
  assert.equal(env.shared.get("herdr-chat.ready").p0.terminal, "t0");
  chat.syncTheme = () => { throw Error("broken theme"); };
  assert.throws(() => chat.tick(cx), /broken theme/);
  env.terms = [];
  assert.equal(chat.hostPane(), null);
  assert.equal(env.reads.terminals, 3);
});

test("busy background chats share status checks but wake for blocks, approvals, focus and completion", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 900000 });
  const [, ...chats] = fixture(13);
  for (const [i, chat] of chats.entries()) {
    chat.store.working = () => true;
    env.terms[i + 1].status = "working";
    chat.tick(cx);
    assert.equal(chat.viewStatus, "working");
  }
  env.reads = { panes: 0, terminals: 0, spaces: 0 };
  for (let round = 0; round < 5; ++round) {
    t.mock.timers.tick(400);
    for (const chat of chats) chat.tick(cx);
  }
  assert.equal(env.reads.spaces, 12);
  assert.ok(env.reads.panes <= 17);
  assert.ok(env.reads.terminals <= 17);
  for (const chat of chats) {
    assert.deepEqual(chat.seen, Array(6).fill(false));
    chat.bgTickSkip = 0;
  }
  t.mock.timers.tick(400);
  const [a, b, c, d, e] = chats;
  env.terms[1].status = "blocked";
  b.store.state.dialog = { method: "permission" };
  env.focus = { tab: "tab3", pane: "p3" };
  d.store.working = () => false;
  env.terms[4].status = "done";
  env.terms[5].state = "ended";
  const before = env.reads.spaces;
  for (const chat of [a, b, c, d, e]) chat.tick(cx);
  assert.equal(env.reads.spaces - before, 5);
  assert.equal(a.viewStatus, "blocked");
  assert.equal(c.seen.at(-1), true);
  assert.equal(d.viewStatus, "done");
  assert.equal(e.viewStatus, "ended");
  assert.deepEqual(env.commands, []);
});

// Execute only the async callbacks. The doc.get transport is a stand-in,
// and local and remote layout documents deliberately use the same ids.
function layoutPolls() {
  const tasks: Promise<void>[] = [];
  const calls: string[] = [];
  let fail = false;
  env.exec = async (_bin: string, args: string[]) => {
    const remote = args[1]!.includes('"on":"box"');
    calls.push(remote ? "box" : "local");
    if (fail) throw new Error("unavailable");
    const tabs = env.terms.map(({ address }: { address: string }) => ({
      id: address, root: { children: [
        { content: { terminal: address }, hidden: remote },
        { content: { mod: "chat", props: { attach: address } } },
      ] },
    }));
    const result = { value: { spaces: [{ id: "s", tabs }] }, version: 1 };
    return { code: 0, stdout: JSON.stringify({ id: 2, result }) };
  };
  const context = { notify() {}, spawn(f: (cx: unknown) => Promise<void>) { tasks.push(f(context)); } };
  return {
    calls, fail(value: boolean) { fail = value; },
    poll(chat: any, forced = false) {
      chat.faceReadAt = forced ? 0 : 1;
      chat.viewTick(chat.place, context);
    },
    async settle() { await Promise.all(tasks.splice(0)); },
  };
}

test("passive face polls share only pending reads on the same machine, keeping flips and focus fresh", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 950000 });
  const [active, a, b, remote, resized] = fixture(5);
  remote.place.pane = "box/p3";
  const p = layoutPolls();
  p.poll(a);
  t.mock.timers.tick(5);
  env.shared.set("herdr-chat.faces", { t2: { face: "chat", at: Date.now() } });
  t.mock.timers.tick(5);
  p.poll(b);
  p.poll(remote);
  p.poll(active);
  p.poll(resized, true);
  assert.deepEqual(p.calls, ["local", "box", "local", "local"]);
  await p.settle();
  assert.equal(a.face, "terminal");
  assert.equal(b.face, "chat");
  assert.equal(remote.face, "chat");
  assert.equal(active.face, "terminal");
  assert.equal(resized.face, "terminal");
  p.poll(a);
  await p.settle();
  assert.equal(p.calls.length, 5);
  assert.deepEqual(env.commands, []);
});

test("a slow or failed layout read cannot pin other polls or update a closed chat", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 970000 });
  const [, a, b] = fixture(3);
  const p = layoutPolls();
  p.poll(a);
  a.closed = true;
  t.mock.timers.tick(400);
  p.poll(b);
  assert.equal(p.calls.length, 2);
  await p.settle();
  assert.equal(a.face, "chat");
  assert.equal(b.face, "terminal");
  p.fail(true);
  p.poll(b);
  await p.settle();
  assert.equal(b.faceReading, false);
  p.fail(false);
  p.poll(b);
  await p.settle();
  assert.equal(p.calls.length, 4);
});

for (const plainMode of [false, true]) {
  test(`streaming patches preserve the same timeline as a full rebuild (plainMode=${plainMode})`, () => {
    const [chat] = fixture();
    const store = chat.store = new Store();
    chat.afterState = () => {};
    chat.syncCode = () => {};
    chat.timeline = { sticky: false };
    const answer = (text: string) => ({
      id: "a", kind: "assistant", text, streaming: true, blocks: [{ type: "markdown", text }],
    });
    const items = [
      { id: "u", kind: "user", text: "Example" },
      { id: "intro", kind: "assistant", text: "Checking.", stopReason: "toolUse" },
      { id: "call", kind: "tool", name: "Read", status: "done" },
      { id: "child", kind: "assistant", text: "Nested", parent: "call" },
      answer("Some"),
    ];
    store.snapshot({ seq: 1, state: { phase: "working" }, items });
    const initial = chat.cachedRows(plainMode);
    function patch(changes: object) {
      chat.onRecord({ t: "patch", seq: store.seq + 1, ...changes }, cx);
      const rows = chat.cachedRows(plainMode);
      assert.deepEqual(rows, space(buildRows(store.items, store.state, { plainMode })));
      return rows;
    }
    assert.equal(patch({ state: { activityText: "Reading files" } }), initial);
    for (const text of ["Some text", "Some text with 🖋️", "# Answer\n\n" + "words ".repeat(130)]) {
      const current = patch({ upsert: [answer(text)] });
      assert.equal(current, initial);
      assert.equal(current.at(-2).item.text, text);
    }
    assert.notEqual(patch({ upsert: [answer("  ")] }), initial);
    patch({ upsert: [answer("New answer")] });
    patch({ upsert: [{ ...answer("Check"), stopReason: "toolUse" }] });
    patch({ upsert: [{ ...answer("Child update"), parent: "call" }] });
    patch({ upsert: [answer("Back"), { id: "call", kind: "tool", status: "error" }] });
    patch({ remove: ["child"] });
    patch({ state: { dialog: { method: "permission" } } });
    patch({ state: { phase: "idle", dialog: null }, upsert: [{ ...answer("Done"), streaming: false, durationMs: 400 }] });
    assert.equal(chat.cachedRows(plainMode).at(-1).footer.ms, 400);
    assert.deepEqual(chat.cachedRows(!plainMode), space(buildRows(store.items, store.state, { plainMode: !plainMode })));
    store.prepend([{ id: "old", kind: "user", text: "Older turn" }], false);
    patch({ state: { phase: "working" } });
    assert.equal(chat.cachedRows(plainMode)[0].id, "old");
  });
}

test("a view says what closing it would lose, once per change, and takes it back when it's gone or it closes", () => {
  const KEY = "herdr-chat.unsent";
  const [a, b] = fixture(2);
  for (const v of [a, b]) Object.assign(v, { composer: { value: "", chips: [] }, inflightSends: new Map(), failedSends: [] });
  let writes = 0;
  const { set } = env.shared;
  env.shared.set = function (k: string, v: unknown) { if (k === KEY) writes++; return set.call(this, k, v); };
  const said = () => env.shared.get(KEY) ?? {};
  a.tick(cx);
  assert.equal(writes, 0, "nothing to say");
  b.composer.value = "half a thought"; // in a background tab, whose slower checks wait
  for (let i = 0; i < 3; i++) { a.tick(cx); b.tick(cx); }
  assert.deepEqual([said(), writes], [{ c1: true }, 1]);
  b.composer.value = "  ";
  b.tick(cx);
  assert.deepEqual([said(), writes], [{}, 2]);
  const holds: [string, (v: any) => void, (v: any) => void][] = [
    ["an attachment", (v) => v.composer.chips.push({}), (v) => { v.composer.chips = []; }],
    ["a message not sent", (v) => v.failedSends.push({}), (v) => { v.failedSends = []; }],
    ["one on its way", (v) => v.inflightSends.set("m", {}), (v) => v.inflightSends.clear()],
    ["one the host holds", (v) => { v.store.state.queue = { steering: [], followUp: ["later"] }; }, (v) => { v.store.state.queue = { steering: ["typed into the terminal already"], followUp: [] }; }],
    ["a side question", (v) => { v.store.state.btw = { threads: [{}] }; }, (v) => { v.store.state.btw = null; }],
  ];
  for (const [what, on, off] of holds) {
    on(a); a.tick(cx);
    assert.deepEqual(said(), { c0: true }, what);
    off(a); a.tick(cx);
    assert.deepEqual(said(), {}, `${what}, gone`);
  }
  a.composer.value = "x"; a.tick(cx);
  a.publishUnsent(false); // close()
  assert.deepEqual(said(), {});
});
