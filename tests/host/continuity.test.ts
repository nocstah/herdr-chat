import assert from "node:assert/strict";
import { test } from "node:test";
import { idle, startHost } from "./harness.ts";

const { ConversationMemory, DraftShelf, KEEP_DRAFTS, awayMarker, catchUp, composeDraft, draftKey, resourceReplies } =
  await import(new URL("../../herdr-app/mods/chat/continuity.js", import.meta.url).href);

function fixture() {
  let disk: string | null = null;
  const flags = new Map<string, unknown>();
  const io = {
    appHome: () => "/fixture",
    shared: (k: string) => flags.get(k),
    setShared: (k: string, value: unknown) => flags.set(k, value),
    readTextFile: async () => disk,
    writeTextFile: async (_path: string, data: string, previous: string | null) => {
      if (disk !== previous) throw Error("concurrent update");
      disk = data;
    },
  };
  const tasks: Promise<void>[] = [];
  const cx = { notify() {}, spawn(f: (c: any) => Promise<void>) { tasks.push(f(cx)); } };
  const flush = async () => { while (tasks.length) await tasks.shift(); };
  function view() {
    const v: any = {
      chat: "c", place: { pane: "p" }, remoteMachine: () => null, providerId: () => "test",
      store: { loaded: true, state: { sessionFile: "/session" }, items: [], version: 1 },
      composer: { value: "", chips: [], set(s: string) { this.value = s; }, focus() {}, clear() { this.value = ""; this.chips = []; } },
      drop(paths: string[]) { this.dropped = paths; }, flash() {},
      inflightSends: new Map(), failedSends: [], retainUnconfirmed(x: any) { this.failedSends.push({ ...x, uncertain: true }); },
    };
    return { v, m: new ConversationMemory(v, io) };
  }
  return { view, io, cx, flush, disk: () => disk };
}

test("only ordinary local drafts are eligible, without paste or audio contents", () => {
  const { v } = fixture().view();
  for (const flags of [{ place: null }, { sub: true }, { peekMode: true }, { sharedChat: {} }, { remoteMachine: () => "other" }]) {
    assert.equal(draftKey({ ...v, ...flags }), null);
  }
  v.store.state.shared = {};
  assert.equal(draftKey(v), null);
  v.composer.value = "ordinary";
  v.composer.chips = [{ path: "/a" }, { kind: "paste", path: "/paste" }, { audio: true, path: "/audio" }, { pending: true, path: "/pending" }];
  assert.deepEqual(composeDraft(v), { text: "ordinary", files: ["/a"], omitted: true });
  for (const flags of [{ launch: {} }, { editingQueued: {} }, { pendingInitialPrompt: "initial" }]) {
    assert.equal(composeDraft({ ...v, ...flags }), undefined);
  }
  v.store.state.dialog = {};
  assert.equal(composeDraft(v), undefined);
  delete v.store.state.dialog;
  v.composer.value = "https://example.invalid/?token=example";
  assert.equal(composeDraft(v), null);
  v.composer.value = "a".repeat(65537);
  assert.equal(composeDraft(v), null);
});

test("drafts are opt-in, restore deliberately without overwriting and clear on disable", async () => {
  const f = fixture(), { v, m } = f.view();
  v.composer.value = "unsent";
  v.composer.chips = [{ sourcePath: "/fixture/doc.md" }];
  m.observe(f.cx, true);
  await f.flush();
  assert.equal(f.disk(), null);
  m.toggle(f.cx);
  m.observe(f.cx, true);
  await f.flush();
  m.observe(f.cx, true);
  await f.flush();
  const next = f.view();
  next.m.observe(f.cx, true);
  await f.flush();
  assert.equal(next.v.composer.value, "");
  next.v.composer.value = "new";
  next.m.restore(f.cx);
  assert.equal(next.v.composer.value, "new");
  next.v.composer.clear();
  next.m.restore(f.cx);
  assert.equal(next.v.composer.value, "unsent");
  assert.deepEqual(next.v.dropped, ["/fixture/doc.md"]);
  next.m.remove(f.cx);
  await f.flush();
  assert.equal(f.disk(), "[]");
  next.m.observe(f.cx, true, Date.now() + 2000);
  await f.flush();
  assert.equal(JSON.parse(f.disk()!)[0].text, "unsent");
  next.m.toggle(f.cx);
  await f.flush();
  assert.equal(f.disk(), "[]");
  assert.equal(f.io.shared(KEEP_DRAFTS), false);
});

test("concurrent draft edits never silently replace one another, unrelated sessions merge, old entries expire", async () => {
  const f = fixture(), a = new DraftShelf(f.io, "/draft"), b = new DraftShelf(f.io, "/draft");
  const draft = (id: string) => ({ id, text: id, files: [] });
  await Promise.all([a.put("s", draft("a"), null), b.put("other", draft("b"), null)]);
  await assert.rejects(b.put("s", draft("c"), null), /another window/);
  assert.equal((await b.get("s")).text, "a");
  assert.equal((await a.get("other")).text, "b");
  const old = { ...draft("old"), key: "old", at: Date.now() - 15 * 86400000 };
  await f.io.writeTextFile("", JSON.stringify([old]), f.disk());
  assert.equal(await a.get("old"), null);
  assert.equal(f.disk(), "[]");
  for (let i = 0; i < 51; i++) await a.put(String(i), draft(String(i)), null);
  assert.equal(JSON.parse(f.disk()!).length, 50);
  assert.equal(await b.get("0"), null);
});

test("a shelf full of multibyte drafts can be read back within Herdr’s 1 MiB limit", async () => {
  const f = fixture(), shelf = new DraftShelf(f.io, "/draft");
  const text = "測試".repeat(32768);
  for (let i = 0; i < 7; i++) await shelf.put(String(i), { id: "id", text, files: [] }, null);
  assert.ok(Buffer.byteLength(f.disk()!) <= 1024 * 1024);
  assert.equal((await shelf.get("6")).text, text);
  assert.equal(await shelf.get("0"), null);
});

test("a session change cancels old restoration and separates the composer, outbox and return marker", async () => {
  const f = fixture(), { v, m } = f.view();
  f.io.setShared(KEEP_DRAFTS, true);
  m.observe(f.cx, true);
  v.composer.value = "prior";
  v.inflightSends.set("x", {});
  m.returned = {};
  v.store.state.sessionFile = "/second";
  m.syncSession(f.cx);
  await f.flush();
  assert.equal(m.generation, 1);
  assert.equal(m.active, null);
  assert.equal(m.returned, null);
  assert.equal(v.inflightSends.size, 0);
  assert.equal(v.composer.value, "");
  assert.equal(f.disk(), null);
});

test("return after five minutes includes the stream that finished while away and skips aborted and nested replies", () => {
  const at = 5000;
  const a = { id: "a", kind: "assistant", ts: 1, text: "Old" };
  const b = { ...a, id: "b", ts: 3, text: "two words 中文" };
  const before = [a, { kind: "user", id: "u", ts: 2 }, { ...b, streaming: true }];
  const away = awayMarker(before, at);
  const items = [...before.slice(0, 2), b, { ...b, id: "c", stopReason: "aborted" }, { ...b, id: "d", parent: "t" }];
  assert.equal(catchUp(items, away, at + 299999, false), null);
  assert.deepEqual(catchUp(items, away, at + 300000, false), { first: "b", count: 1, minutes: 5, words: 4, partial: false, prompt: "u" });
  assert.equal(catchUp([b], away, at + 300000, true).partial, true);
  assert.equal(catchUp([a], away, at + 300000, true), null);
  const f = fixture(), { v, m } = f.view();
  v.store.items = before;
  m.observe(f.cx, true, at - 10);
  m.observe(f.cx, false, at);
  v.store.items = items;
  m.observe(f.cx, true, at + 300000);
  assert.equal(m.returned.first, "b");
});

test("new reference badge skips code, user text, streams and seen replies and resets on picker visit", () => {
  const f = fixture(), { v, m } = f.view();
  m.observe(f.cx, true, 20);
  const a = { kind: "assistant", id: "a", ts: 21, text: "notes.md and https://example.org" };
  v.store.items = [a, { ...a, kind: "user" }, { ...a, ts: 20 }, { ...a, streaming: true }, { ...a, id: "b", text: "~~~sh\ncat notes.md\n~~~" }];
  assert.equal(resourceReplies(v.store.items, 20), 1);
  v.store.version++;
  m.observe(f.cx, true, 22);
  assert.equal(m.resourceCount, 1);
  f.io.setShared("inapse-spaces.resources-seen", { '[null,"c"]': 21 });
  m.observe(f.cx, true, 23);
  assert.equal(m.resourceCount, 0);
});

test("late delivery uses IDs even with identical text, timeout preserves the draft and never replays", () => {
  const f = fixture(), { v, m } = f.view();
  for (const id of ["a", "b"]) v.inflightSends.set(id, { id, at: 100, text: "same" });
  m.settled("a", "pending", f.cx);
  m.settled("b", "followUp", f.cx);
  assert.equal(m.delivery.text, "Queued");
  assert.equal(v.inflightSends.get("a").waiting, true);
  m.observe(f.cx, true, 45100);
  assert.equal(v.inflightSends.size, 0);
  assert.equal(v.failedSends[0].id, "a");
  assert.equal(v.failedSends[0].uncertain, true);
  m.settled("a", "handled", f.cx);
  assert.equal(v.failedSends.length, 0);
  assert.equal(m.delivery.text, "Handled");
});

test("the host reports late command acceptance to the mod without echoing prompt content", async () => {
  const h = await startHost({ name: "late-confirm", scenario: "dialogs.json", speed: 1 });
  try {
    const c = await h.connect("mod");
    await c.waitFor(idle, 10000);
    const r = await c.req("send", { text: "/rpc-input", clientSendId: "fixture-id" });
    assert.equal(r.disposition, "pending");
    await c.waitFor(x => x.state.dialog?.method === "input", 3000);
    await c.req("dialog_answer", { dialog: c.state.dialog.id, value: "fixture" });
    await c.waitFor(x => x.records.some(row => row.t === "send_settled"), 5000);
    assert.deepEqual(c.records.filter(row => row.t === "send_settled"),
      [{ t: "send_settled", clientSendId: "fixture-id", disposition: "handled" }]);
    assert.ok(!h.client.records.some(row => row.t === "send_settled"));
  } finally { await h.stop(); }
});
