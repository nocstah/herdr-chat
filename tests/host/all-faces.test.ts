// "All agents: Chat / Terminal" (new-chat.all-faces): the layout edit (mods/chat/faces.js setAllFaces, flipAll), the
// setting and the words (mods/new-chat/first-face.js), and what a view says it would lose (mods/chat/main.js
// hasUnsent). `herdr` is a stand-in whose `hc connect` answers from a document here: no app, no core.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { facesIn } from "../../host/panewatch.ts";

const env: any = ((globalThis as any).__allFaces = { shared: new Map(), doc: null, version: 1, conflicts: 0, sets: 0, panes: [], spaces: [] });
const stub = `
  const env = globalThis.__allFaces;
  export const panes = () => env.panes, spaces = () => env.spaces, terminals = () => [], focused = () => null;
  export const shared = (k) => env.shared.get(k), setShared = (k, v) => env.shared.set(k, v);
  export const exec = async (_sh, [, script]) => {
    const req = JSON.parse(/printf '%s\\\\n' '(\\{"jsonrpc":"2.0","id":2.*\\})'; \\}/s.exec(script)[1].replaceAll("'\\\\''", "'"));
    const say = (o) => ({ code: 0, stdout: JSON.stringify({ id: 1, result: {} }) + "\\n" + JSON.stringify({ id: 2, ...o }) + "\\n", stderr: "" });
    if (req.method === "doc.get") return say({ result: { value: env.doc, version: env.version } });
    env.sets++;
    if (env.conflicts-- > 0) { env.version++; return say({ error: { message: "conflict", data: { kind: "conflict" } } }); }
    if (req.params.version !== env.version) return say({ error: { message: "wrong version" } });
    env.doc = req.params.value; env.version++;
    return say({ result: {} });
  };`;
const hooks = registerHooks({
  resolve: (name, context, next) => (name === "herdr" ? { url: "all-faces:herdr", shortCircuit: true } : next(name, context)),
  load: (url, context, next) => (url === "all-faces:herdr" ? { format: "module", source: stub, shortCircuit: true } : next(url, context)),
});
const faces = await import(new URL("../../herdr-app/mods/new-chat/faces.js", import.meta.url).href);
hooks.deregister();
// @ts-expect-error: a mod's plain JavaScript, with no declarations
const { ALL_FACES_COMMAND, VIEW_AGENTS, allFacesSaid, allFacesTarget, faceOf, withAllFaces } = await import("../../herdr-app/mods/new-chat/first-face.js");

const cx = { sleep: async () => {} };
const T = (id: string, terminal: string, o = {}) => ({ id, type: "block", content: { terminal }, ...o });
const V = (id: string, attach: string, o = {}) => ({ id, type: "block", content: { mod: "chat", props: { chat: `tv-${attach}`, attach, provider: "claude" } }, ...o });
const row = (...children: any[]) => ({ type: "row", children });
const tab = (id: string, root: any) => ({ id, root });
const docOf = (...tabs: any[]): any => ({ spaces: [{ id: "s1", tabs }] });
const ids = (n: any): any => (n.children ? n.children.map(ids) : n.id + (n.hidden ? "-" : ""));

test("to the terminals: every view's pane leaves the document, its terminal shows, everything else stays as it was", () => {
  const headless = { id: "pH", type: "block", content: { mod: "chat", props: { chat: "c-1", provider: "pi" } } };
  const doc = docOf(
    tab("tb1", row(T("pA", "t1", { hidden: true }), V("vA", "t1"), T("pS", "t9"))),
    tab("tb2", row(T("pB", "t2"), V("vB", "t2", { hidden: true }))), // flipped back by hand: its host still runs
    tab("tb3", row(headless, T("pX", "t8", { hidden: true }))), // a chat with no terminal of its own, and its host's hidden pane
    tab("tb4", row(T("pC", "t3"))),
  );
  const r = faces.setAllFaces(doc, "terminal");
  assert.deepEqual(doc.spaces[0].tabs.map((t: any) => ids(t.root)), [["pA", "pS"], ["pB"], ["pH", "pX-"], ["pC"]]);
  assert.deepEqual(r, { faces: { t1: "terminal", t2: "terminal" }, closed: ["t1", "t2"], kept: [], opened: [], panes: { t1: { term: "pA", view: null }, t2: { term: "pB", view: null } } });
  // what each host's pane watch reads next: no view, a terminal already shown, so it exits and writes nothing
  assert.deepEqual(facesIn(doc as any, "tv-t1", "t1"), { view: null, term: { pane: "pA", hidden: false, tab: "tb1" } });
});

test("a view that holds something unsent is hidden, not closed; already hidden, nothing is written for it", () => {
  const doc = docOf(tab("tb1", row(T("pA", "t1", { hidden: true }), V("vA", "t1"))), tab("tb2", row(T("pB", "t2"), V("vB", "t2", { hidden: true }))), tab("tb3", row(T("pC", "t3", { hidden: true }), V("vC", "t3"))));
  const r = faces.setAllFaces(doc, "terminal", { keep: (chat: string) => chat !== "tv-t3" });
  assert.deepEqual(doc.spaces[0].tabs.map((t: any) => ids(t.root)), [["pA", "vA-"], ["pB", "vB-"], ["pC"]]);
  assert.deepEqual([r.kept, r.closed, Object.keys(r.faces)], [["t1", "t2"], ["t3"], ["t1", "t3"]]);
});

test("a view split off into a container of its own: the terminal takes its place and size, no empty container left", () => {
  const doc = docOf(tab("tb1", row(T("pA", "t1", { hidden: true, size: { flex: 1 } }), { type: "col", size: { flex: 3 }, children: [V("vA", "t1", { size: { flex: 2 } }), T("pS", "t9")] })));
  faces.setAllFaces(doc, "terminal");
  assert.deepEqual(doc.spaces[0].tabs[0].root, { type: "col", children: [T("pA", "t1", { size: { flex: 2 } }), T("pS", "t9")] });
});

test("to the chat views: hidden ones show, missing ones are added beside their terminal; shells and shown ones stay", () => {
  const doc = docOf(tab("tb1", row(T("pA", "t1"), V("vA", "t1", { hidden: true }))), tab("tb2", row(T("pB", "t2", { size: { flex: 2 } }), T("pS", "t9"))), tab("tb3", row(T("pC", "t3", { hidden: true }), V("vC", "t3"))));
  const view = (t: string) => ({ chat: `tv-new-${t}`, provider: "codex", attach: t });
  const r = faces.setAllFaces(doc, "chat", { views: { t1: view("t1"), t2: view("t2"), t3: view("t3"), t77: view("t77") } });
  assert.deepEqual(r.opened, ["t1", "t2"], "t3 shows its view already; t77 has no pane (a sub-agent's terminal)");
  const [a, b, c] = doc.spaces[0].tabs.map((t: any) => t.root.children);
  assert.deepEqual([ids({ children: a }), ids({ children: c })], [["pA-", "vA"], ["pC-", "vC"]]);
  assert.equal(a[1].content.props.chat, "tv-t1", "its own view, not a second one");
  assert.deepEqual([b.length, b[0].hidden, b[1].content.props, b[1].size, b[2].id], [3, true, view("t2"), { flex: 2 }, "pS"]);
  assert.deepEqual(r.panes.t2, { term: "pB", view: b[1].id });
});

test("there and back: the layout is what it was, bar the views' new ids", () => {
  const doc = docOf(tab("tb1", row(T("pA", "t1", { hidden: true }), V("vA", "t1"), T("pS", "t9"))));
  const before = JSON.parse(JSON.stringify(doc));
  faces.setAllFaces(doc, "terminal");
  faces.setAllFaces(doc, "chat", { views: { t1: { chat: "tv-t1", attach: "t1", provider: "claude" } } });
  doc.spaces[0].tabs[0].root.children[1].id = "vA";
  assert.deepEqual(doc, before);
});

test("flipAll: one write for all of them, again after a conflict, none when nothing changes; the mods are told the faces", async () => {
  Object.assign(env, { doc: docOf(tab("tb1", row(T("pA", "t1", { hidden: true }), V("vA", "t1"))), tab("tb2", row(T("pB", "t2", { hidden: true }), V("vB", "t2")))), conflicts: 1, sets: 0 });
  const live = () => {
    env.spaces = env.doc.spaces;
    env.panes = env.doc.spaces[0].tabs.flatMap((t: any) => t.root.children.map((n: any) => ({ pane: n.id, tab: t.id, terminal: n.content.terminal ?? null })));
  };
  live();
  const r = await faces.flipAll(cx, "terminal", {});
  assert.deepEqual(r.closed, ["t1", "t2"]);
  assert.equal(env.sets, 2, "the conflict, then the one write");
  assert.deepEqual(env.doc.spaces[0].tabs.map((t: any) => ids(t.root)), [["pA"], ["pB"]]);
  assert.equal(faces.sharedFace("t1").face, "terminal");
  live();
  await faces.flipAll(cx, "terminal", {});
  assert.equal(env.sets, 2, "nothing to change: nothing written");
});

test("the setting: every agent's face, the rest of the file kept; a toggle leaves for the chat views only when all open in their terminal", () => {
  const mixed = { updates: { check: false }, claude: { face: "chat", env: { A: "1" } }, codex: { face: "terminal" } };
  const all = withAllFaces(mixed, "terminal");
  assert.ok(VIEW_AGENTS.every((a: string) => faceOf(all, a) === "terminal"));
  assert.deepEqual([all.updates, all.claude], [{ check: false }, { face: "terminal", env: { A: "1" } }]);
  assert.equal(allFacesTarget("toggle", mixed), "terminal", "some open as chats");
  assert.equal(allFacesTarget("toggle", {}), "terminal");
  assert.equal(allFacesTarget("toggle", all), "chat");
  assert.equal(allFacesTarget("", all), "chat");
  assert.deepEqual([allFacesTarget("chat", mixed), allFacesTarget("terminal", all), allFacesTarget("cli", all)], ["chat", "terminal", null]);
  assert.equal(ALL_FACES_COMMAND, "new-chat.all-faces");
});

test("what it says: how many closed, and which are only hidden", () => {
  const r = (o: object) => ({ closed: [], kept: [], opened: [], ...o });
  assert.equal(allFacesSaid("terminal", r({})), "Every agent opens in its terminal from now on.");
  assert.equal(allFacesSaid("terminal", r({ closed: ["a", "b"], kept: ["c"] })), "Every agent opens in its terminal from now on. 2 chat views closed to free memory. 1 is only hidden: it holds something unsent.");
  assert.equal(allFacesSaid("chat", r({ opened: ["a"] })), "Every agent opens in its chat view from now on. 1 terminal switched.");
});
