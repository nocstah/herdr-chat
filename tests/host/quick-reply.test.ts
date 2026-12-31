// Quick replies (host/quick-reply.ts): the short answer to a message sent while Claude Code works. Through the
// real host against fake-claude (Claude Code's own side question), and through the core with a stub agent that
// has none (a reply written from the digest, as in the terminal view).
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerHooks } from "node:module";
import { QuickReplies, QuickReplyStore, QUICK_REPLY_MAX_RUNNING, digestReply, quickDigest, quickQuestion, wantsQuickReply } from "../../host/quick-reply.ts";
import type { QuickReply } from "../../host/quick-reply.ts";
import type { BtwContext, BtwRunner, BtwRunnerOptions, BtwRunnerResult } from "../../host/btw-types.ts";
import type { Item } from "../../host/timeline.ts";
import { Chat } from "../../host/chat.ts";
import { Attachments } from "../../host/attachments.ts";
import type { AdapterHost, NormalizedEvent, ProviderAdapter } from "../../host/providers/types.ts";
import { chatConfig } from "../../host/settings.ts";
import { startClaude } from "../fake-claude/host.ts";
import { idle, sleep } from "./harness.ts";

const until = async (what: string, f: () => boolean, ms = 3000) => {
  for (const t0 = Date.now(); !f(); await sleep(10)) if (Date.now() - t0 > ms) throw new Error(`timed out: ${what}`);
};
const temp = () => mkdtempSync(join(tmpdir(), "herdr-quick-"));
const result = (o: Partial<BtwRunnerResult> = {}): BtwRunnerResult => ({ stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false, ...o });
const said = (text: string) => JSON.stringify({ type: "result", subtype: "success", is_error: false, result: text });

// ---------------------------------------------------------------- which messages, and what is asked

test("a reply is for the person's own words steered into a Claude Code run", () => {
  const m = { provider: "claude", busy: true, text: "how is it going?" };
  assert.equal(wantsQuickReply(m), true);
  assert.equal(wantsQuickReply({ ...m, source: "composer" }), true);
  assert.equal(wantsQuickReply({ ...m, busy: false }), false, "at rest the message is the next prompt");
  assert.equal(wantsQuickReply({ ...m, provider: "codex" }), false);
  assert.equal(wantsQuickReply({ ...m, from: "t7 review" }), false, "another agent's report");
  assert.equal(wantsQuickReply({ ...m, source: "system" }), false);
  assert.equal(wantsQuickReply({ ...m, echo: false }), false);
  for (const text of ["/compact", "!git status", "  "]) assert.equal(wantsQuickReply({ ...m, text }), false, text);
  assert.equal(wantsQuickReply({ ...m, text: "/ is the root folder, right?" }), true);
});

test("what is asked: the message, that the task reads it too, and images that can't be seen", () => {
  const q = quickQuestion("  add a test too \n");
  assert.match(q, /reads this same message at its next step/);
  assert.ok(q.endsWith("The message:\nadd a test too"));
  assert.doesNotMatch(q, /can't be seen/);
  assert.match(quickQuestion("this one", 2), /2 images that can't be seen/);
});

test("the setting: on unless settings.json says `quickReplies: false`", () => {
  assert.equal(chatConfig({}, {}).quickReplies, true);
  assert.equal(chatConfig({}, { quickReplies: false }).quickReplies, false);
  assert.equal(chatConfig({}, { quickReplies: "no" }).quickReplies, true);
});

// ---------------------------------------------------------------- the digest

const NOW = 1_800_000_000_000;
const user = (id: string, text: string, o: object = {}): Item => ({ id, kind: "user", ts: NOW, text, images: 0, source: "composer", ...o }) as Item;
const agent = (id: string, text: string, o: object = {}): Item => ({ id, kind: "assistant", ts: NOW, text, streaming: false, ...o }) as Item;
const tool = (id: string, title: string, o: object = {}): Item =>
  ({ id, kind: "tool", ts: NOW - 41_000, toolCallId: id, name: "Bash", title, status: "done", args: "", output: "", outputTruncated: false, detail: { type: "generic", tool: "Bash" }, ...o }) as Item;

test("the digest: the work in order, what runs now and for how long, the plan; not subagents' steps or system notes", () => {
  const d = quickDigest([
    user("u1", "Port the build"),
    user("u2", "<system-reminder>x</system-reminder>", { source: "system" }),
    agent("a1", "Porting the parser first."),
    tool("t1", "Edit src/parser.ts"),
    tool("t2", "Read a file for a subagent", { parent: "t9" }),
    tool("t3", "npm run lint", { status: "error", output: "2 problems\nin parser.ts" }),
    tool("t4", "npm test", { status: "running" }),
  ], { steps: [{ text: "Port", status: "completed" }, { text: "Run tests", status: "in_progress" }] }, NOW);
  assert.equal(d, [
    "User: Port the build",
    "Agent: Porting the parser first.",
    "Tool: Edit src/parser.ts (done)",
    "Tool: npm run lint (failed)\n  printed: 2 problems\n  in parser.ts",
    "Tool: npm test (running for 41 s)",
    "The agent's plan, 1 of 2 done:",
    "- [completed] Port",
    "- [in progress] Run tests",
  ].join("\n"));
});

test("the digest stays small however long the conversation is, and keeps the request it began with", () => {
  const long = [user("u", "The very first request"), ...Array.from({ length: 4000 }, (_, i) => agent(`a${i}`, `Step ${i} ${"word ".repeat(60)}`))];
  const d = quickDigest(long, null, NOW);
  assert.ok(d.length < 22_000, `${d.length} characters`);
  assert.ok(d.startsWith("User: The very first request\n(earlier parts left out)\n"));
  assert.ok(d.includes("Step 3999"), "the newest is in");
});

const CTX: BtwContext = { provider: "claude", command: "claude", cwd: "/work", sessionFile: "/home/me/.claude/projects/p/s.jsonl", model: "claude-opus-5-5", terminalView: true };

test("the digest run: no tools, settings, MCP servers or session, and only a finished answer counts", async () => {
  let seen: { command: string; args: string[]; opts: BtwRunnerOptions } | null = null;
  const signal = new AbortController().signal;
  const run = (lines: string[], r: Partial<BtwRunnerResult> = {}, ctx = CTX) => digestReply(ctx, "User: hi", "Q", {
    signal, home: "/home/me",
    runner: async (command, args, opts) => {
      seen = { command, args, opts };
      for (const l of lines) opts.onStdoutLine?.(l);
      return result(r);
    },
  });
  assert.equal(await run([said(" Going well. ")]), "Going well.");
  const { args, opts } = seen!;
  const after = (flag: string) => args[args.indexOf(flag) + 1];
  assert.equal(after("--tools"), "");
  assert.equal(after("--setting-sources"), "", "no hooks, so nothing is reported to a phone or a panel");
  assert.equal(after("--model"), "claude-opus-5-5");
  assert.ok(args.includes("--no-session-persistence") && args.includes("--strict-mcp-config"));
  assert.ok(!args.includes("--resume"));
  assert.equal(opts.stdin, "<digest>\nUser: hi\n</digest>\n\nQ");
  assert.notEqual(opts.cwd, "/work");
  assert.equal(opts.env?.CLAUDE_CONFIG_DIR, undefined);
  await run([said("x")], {}, { ...CTX, sessionFile: "/other/cfg/projects/p/s.jsonl" });
  assert.equal(seen!.opts.env?.CLAUDE_CONFIG_DIR, "/other/cfg", "the login the terminal's Claude Code uses");

  const half = JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Half an ans" } } });
  assert.equal(await run([half], { exitCode: 1 }), null);
  assert.equal(await run([half], { timedOut: true, exitCode: null }), null);
  assert.equal(await run([JSON.stringify({ type: "result", is_error: true, result: "Limit reached" })]), null);
});

// ---------------------------------------------------------------- the replies

function replies(o: { enabled?: () => boolean } = {}) {
  const asked = new Map<string, { signal: AbortSignal; onText: (t: string) => void; resolve: (t: string | null) => void; reject: (e: Error) => void }>();
  const changes: string[] = [];
  const logs: string[] = [];
  const q = new QuickReplies({
    enabled: o.enabled ?? (() => true),
    answer: (m, signal, onText) => new Promise((resolve, reject) => asked.set(m.id, { signal, onText, resolve, reject })),
    onChange: (id, r) => changes.push(`${id}:${r ? `${r.state}:${r.text}` : "gone"}`),
    log: (m) => logs.push(m),
  });
  const ask = (id: string) => q.ask({ id, text: "?", images: 0 });
  return { q, ask, asked, changes, logs };
}

test("a reply shows as it is written; one that can't be had goes without a word", async () => {
  const { q, ask, asked, changes, logs } = replies();
  for (const id of ["a", "b", "c"]) ask(id);
  asked.get("a")!.onText("Go");
  asked.get("a")!.resolve("Going well.");
  asked.get("b")!.resolve(null);
  asked.get("c")!.reject(new Error("offline"));
  await until("settled", () => changes.length === 7);
  assert.deepEqual(changes, ["a:asking:", "b:asking:", "c:asking:", "a:asking:Go", "a:answered:Going well.", "b:gone", "c:gone"]);
  assert.equal(q.get("a")?.text, "Going well.");
  assert.deepEqual(logs, ["quick reply: offline"]);
});

test("the run's end stops the replies still being written and keeps those given; a message taken back takes its reply along", async () => {
  const { q, ask, asked, changes } = replies();
  ask("given");
  asked.get("given")!.resolve("Yes.");
  await until("given", () => q.get("given")?.state === "answered");
  ask("late");
  q.settle();
  assert.equal(asked.get("late")!.signal.aborted, true);
  assert.equal(q.get("late"), null);
  assert.equal(q.get("given")?.text, "Yes.", "its message may still wait, and starts the next run");
  const n = changes.length;
  asked.get("late")!.resolve("Too late.");
  asked.get("late")!.onText("Too");
  await sleep(10);
  assert.equal(changes.length, n, "nothing shows after it");
  q.drop("given");
  assert.equal(q.get("given"), null);
});

test(`at most ${QUICK_REPLY_MAX_RUNNING} at once, and none with the setting off`, () => {
  const { ask, asked } = replies();
  for (const id of ["1", "2", "3", "4"]) ask(id);
  assert.equal(asked.size, QUICK_REPLY_MAX_RUNNING);
  let on = false;
  const off = replies({ enabled: () => on });
  off.ask("x");
  assert.equal(off.asked.size, 0);
  on = true;
  off.ask("y");
  assert.equal(off.asked.size, 1, "read for each message");
});

test("the store puts replies back under their messages: each once, the newest first, in their own session", () => {
  const dir = temp();
  try {
    const store = new QuickReplyStore(dir);
    const S = "/x/11111111-1111-4111-8111-111111111111.jsonl";
    const r = (text: string, at: number, state: QuickReply["state"] = "answered"): QuickReply => ({ state, text, at });
    store.save(S, "how is it going?", r("Halfway.", NOW));
    store.save(S, "how is it  going? ", r("Nearly there.", NOW + 60_000));
    store.save(S, "unfinished", r("…", NOW, "asking"));
    store.save(null, "how is it going?", r("No session.", NOW));
    const items = [
      user("u0", "how is it going?", { ts: NOW - 3_600_000 }),
      user("u1", "how is it going?", { ts: NOW + 5_000 }),
      user("u2", "unfinished"),
      user("u3", "how is it going?", { ts: NOW + 600_000 }), // it waited in the queue for nine minutes
    ];
    store.restore(S, items);
    assert.deepEqual(items.map((i) => (i as { quickReply?: QuickReply }).quickReply?.text ?? null), [null, "Halfway.", null, "Nearly there."]);
    const other = [user("u1", "how is it going?")];
    store.restore("/x/22222222-2222-4222-8222-222222222222.jsonl", other);
    assert.equal("quickReply" in other[0]!, false);
    assert.deepEqual(readdirSync(join(dir, "quick-replies")), ["11111111-1111-4111-8111-111111111111.json"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- a chat: Claude Code's own side question

const BUILD = { tool: "Bash", ask: false, input: { command: "make build", description: "Build" }, task: { lines: Array.from({ length: 6 }, (_, i) => `unit ${i + 1}`), everyMs: 300 } };
const building = (x: any) => x.items.some((i: any) => i.kind === "tool" && i.status === "running");
const steered = (x: any, text: string) => x.items.find((i: any) => i.kind === "user" && i.text === text);

describe("in a chat, through the real host", { concurrency: true }, () => {
  test("claude: a message sent mid-run is answered in its row of the queue, the run goes on, and the reply stays under the message, also after a restart", async () => {
    const scenario = { turns: [{ match: "Build", steps: [BUILD, { text: "Built. Also: {steers}" }] }], sideQuestion: { answer: "Unit 2 of 6 is compiling.", delayMs: 100 } };
    const h = await startClaude({ name: "quick-claude", speed: 1, scenario, quickReplies: true });
    let file: string;
    try {
      const c = h.client;
      await c.waitFor(idle, 10_000);
      await c.req("send", { text: "Build it" });
      await c.waitFor(building, 5000);
      await c.req("send", { text: "how is it going?" });
      await c.waitFor((x) => x.state.queue.steeringReplies?.[0]?.state === "asking", 2000, "being written");
      await c.waitFor((x) => x.state.queue.steeringReplies?.[0]?.state === "answered", 2000, "answered while it waits");
      assert.equal(c.state.queue.steeringReplies[0].text, "Unit 2 of 6 is compiling.");
      assert.ok(building(c), "the run wasn't touched");
      const [side] = h.controls("side_question");
      assert.equal(side.request.message_uuid, c.state.queue.steeringIds[0], "tied to the message");
      assert.ok(side.request.question.endsWith("The message:\nhow is it going?"));
      const wrote = h.inputs().map((r) => (r.type === "user" ? r.uuid : r.request?.subtype));
      assert.ok(wrote.indexOf(side.request.message_uuid) >= 0 && wrote.indexOf(side.request.message_uuid) < wrote.indexOf("side_question"), "the message goes first");

      await c.waitFor((x) => idle(x) && x.items.some((i: any) => /^Built\. Also: how is it going\?/.test(i.text ?? "")), 10_000, "the agent got the message too");
      assert.equal(steered(c, "how is it going?").quickReply.text, "Unit 2 of 6 is compiling.");
      assert.equal(steered(c, "Build it").quickReply, undefined, "a prompt gets none");
      assert.equal(c.state.queue.steeringReplies, undefined);
      file = c.state.sessionFile!;
    } finally {
      await h.stop();
    }
    const again = await startClaude({ name: "quick-claude-again", dir: h.dir, session: file, speed: 4, scenario, quickReplies: true });
    try {
      await again.client.waitFor((x) => idle(x) && Boolean(steered(x, "how is it going?")), 10_000);
      assert.equal(steered(again.client, "how is it going?").quickReply?.text, "Unit 2 of 6 is compiling.");
    } finally {
      await again.stop();
    }
  });

  test("claude: the turn reads the message first, or the message is taken back: no reply, and no trace of one", async () => {
    const h = await startClaude({
      name: "quick-late", speed: 1, quickReplies: true,
      scenario: { turns: [{ match: "Build", steps: [BUILD, { text: "Built. Also: {steers}" }] }], sideQuestion: { answer: "Too late.", delayMs: 3000 } },
    });
    try {
      const c = h.client;
      await c.waitFor(idle, 10_000);
      await c.req("send", { text: "Build it" });
      await c.waitFor(building, 5000);
      await c.req("send", { text: "take this back" });
      await c.req("send", { text: "and this?" });
      await c.waitFor((x) => x.state.queue.steeringReplies?.length === 2, 2000, "both being written");
      await c.req("queue_remove", { message: c.state.queue.steeringIds[0] });
      await c.waitFor((x) => x.state.queue.steering.length === 1 && x.state.queue.steeringReplies?.length === 1, 2000, "one row left, with its own reply");
      await c.waitFor((x) => idle(x) && Boolean(steered(x, "and this?")), 10_000);
      await sleep(1500); // past the late answers
      assert.equal(steered(c, "and this?").quickReply, undefined);
      assert.ok(!c.items.some((i: any) => i.kind === "notice" && /side_question|reply/i.test(i.text)), "not a word about it");
    } finally {
      await h.stop();
    }
  });

  test("claude: with `quickReplies: false` nothing is asked", async () => {
    const h = await startClaude({
      name: "quick-off", speed: 1,
      scenario: { turns: [{ match: "Build", steps: [BUILD, { text: "Built. Also: {steers}" }] }], sideQuestion: { answer: "No." } },
    });
    try {
      const c = h.client;
      await c.waitFor(idle, 10_000);
      await c.req("send", { text: "Build it" });
      await c.waitFor(building, 5000);
      await c.req("send", { text: "how is it going?" });
      await c.waitFor((x) => idle(x) && Boolean(steered(x, "how is it going?")), 10_000);
      assert.equal(h.controls("side_question").length, 0);
      assert.equal(steered(c, "how is it going?").quickReply, undefined);
      assert.equal(existsSync(join(h.stateDir, "quick-replies")), false);
    } finally {
      await h.stop();
    }
  });
});

// ---------------------------------------------------------------- the terminal view: a reply from the digest

function stub(dir: string) {
  let host: AdapterHost | null = null;
  const prompts: { id: string; text: string }[] = [];
  const adapter: ProviderAdapter = {
    id: "claude", name: "Claude Code",
    capabilities: {
      steer: true, followUp: true, thinkingLevels: [], permissions: true, permissionModes: [], extensionUi: false, compact: false,
      compactInstructions: false, rename: false, fork: false, images: false, cost: false, tui: false,
    },
    tools: { names: {} }, alive: true,
    sessions: { kind: "files", files: () => [], describe: () => null },
    start: async (_s, h) => ((host = h), { streaming: false, hasHistory: false }),
    dispose: async () => {}, kill: () => {},
    prompt: async (p) => (prompts.push({ id: p.id, text: p.text }), { disposition: p.busy ? "queued" : "started" }),
    clearQueue: async () => [], abort: () => {}, answer: () => {}, history: async () => [], listModels: async () => [], commands: async () => [],
    usage: async () => ({ contextTokens: null, contextWindow: null, percent: null, cost: null }),
    tuiCommand: () => [], setModel: async () => {}, setThinking: async () => {}, setPermissionMode: async () => {}, compact: async () => {},
    newSession: async () => {}, switchSession: async () => {}, setName: async () => {},
    btwContext: () => ({ ...CTX, cwd: dir }),
  };
  const emit = (ev: NormalizedEvent) => host!.emit(ev);
  return { adapter, prompts, emit };
}

test("the terminal view: the reply is written from the digest, and still comes when the agent has read the message", async () => {
  const dir = temp();
  const { adapter, prompts, emit } = stub(dir);
  const runs: { opts: BtwRunnerOptions; end: (text: string | null) => void }[] = [];
  const quickRunner: BtwRunner = (_c, _a, opts) => new Promise((done) => {
    const end = (text: string | null) => {
      if (text) opts.onStdoutLine?.(said(text));
      done(result(text ? {} : { aborted: true, exitCode: null }));
    };
    opts.signal?.addEventListener("abort", () => end(null));
    runs.push({ opts, end });
  });
  const chat = new Chat({
    chat: "tv-quick", cwd: dir, session: null, adapter, terminal: null, view: "t9", stateDir: dir,
    attachments: new Attachments(join(dir, "att")), log: () => {}, quickReplies: () => true, quickRunner,
  });
  const item = (text: string) => chat.timeline.items.find((i) => i.kind === "user" && i.text === text) as { quickReply?: QuickReply } | undefined;
  try {
    chat.start(null);
    await chat.whenReady(3000);
    await chat.op("send", { text: "Port the build" });
    assert.equal(runs.length, 0, "at rest: a prompt, not a question");
    emit({ type: "session", id: "s", file: join(dir, "11111111-1111-4111-8111-111111111111.jsonl") } as NormalizedEvent);
    emit({ type: "run_started" });
    emit({ type: "user_message", text: "Port the build", images: 0, clientId: prompts[0]!.id });
    emit({ type: "tool_call", callId: "c1", name: "Bash", args: { command: "npm test" } });

    await chat.op("send", { text: "why the resolver?" });
    await until("asked", () => runs.length === 1);
    assert.match(runs[0]!.opts.stdin!, /User: Port the build\nTool: .*npm test/s);
    const id = prompts[1]!.id;
    emit({ type: "queue_changed", steering: ["why the resolver?"], followUp: [], steeringIds: [id], followUpIds: [] });
    assert.equal(chat.state.queue.steeringReplies?.[0]?.state, "asking");
    // Taken at the next step, before the reply is there: it moves under the message, still being written.
    emit({ type: "queue_changed", steering: [], followUp: [], steeringIds: [], followUpIds: [] });
    emit({ type: "user_message", text: "why the resolver?", images: 0, clientId: id });
    assert.equal(item("why the resolver?")?.quickReply?.state, "asking");
    runs[0]!.end("Its imports moved.");
    await until("answered", () => item("why the resolver?")?.quickReply?.state === "answered");
    assert.equal(item("why the resolver?")?.quickReply?.text, "Its imports moved.");

    await chat.op("send", { text: "nearly done?" });
    await until("asked again", () => runs.length === 2);
    const id2 = prompts[2]!.id;
    emit({ type: "user_message", text: "nearly done?", images: 0, clientId: id2 });
    emit({ type: "run_settled", aborted: false });
    assert.equal(runs[1]!.opts.signal?.aborted, true, "the run is over: its answer is there");
    assert.equal(item("nearly done?")?.quickReply, undefined);
    assert.equal(item("why the resolver?")?.quickReply?.text, "Its imports moved.", "the one given stays");
  } finally {
    await chat.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- how it is drawn

test("drawn: under the message in the timeline, and in its row of the queue", async () => {
  const kit = `
    function make(tag, init = {}) {
      const n = { _tag: tag, _id: null, _children: [], _text: init.text ?? null, _click: null };
      const p = new Proxy(n, { get(o, k) {
        if (k in o) return o[k];
        if (k === "id") return (v) => { o._id = v; return p; };
        if (k === "on_click") return (f) => { o._click = f; return p; };
        if (k === "child") return (c) => { if (c != null) o._children.push(c); return p; };
        if (k === "children") return (cs) => { for (const c of cs ?? []) if (c != null) o._children.push(c); return p; };
        if (k === "when") return (c, f) => (c ? f(p) : p);
        return () => p;
      } });
      return p;
    }
    export class View {}
    export const div = () => make("div");
    export const image = () => make("image");
    export const svg = () => make("svg");
    export const __make = make;`;
  const base = `
    import { div, __make } from "gpui-kit";
    export const v_flex = () => div();
    export const h_flex = () => div();
    export const Popover = () => div();
    export const Scrollbar = { horizontal: () => div(), vertical: () => div() };
    export const TextView = { markdown: (id, text) => { const n = __make("TextView", { text }); n._id = id; return n; } };`;
  const colors = `{ background: "#111111", surface: "#181818", raised: "#222222", hover: "#2a2a2a", chrome: "#222222", selected: "#333333", border: "#333333", input: "#444444",
    foreground: "#eeeeee", muted: "#aaaaaa", dim: "#777777", accent: "#5599ff", selection: "#334466", ansi1: "#ff5555", ansi2: "#55ff55", ansi3: "#ffff55", ansi4: "#5555ff", ansi5: "#ff55ff", ansi6: "#55ffff", blocked: "#ffaa00", working: "#5599ff" }`;
  const herdr = `
    export const appHome = () => "/tmp/herdr-test-home";
    export const settings = () => ({ zoom: 1, font_family: "monospace" });
    export const theme = () => (${colors});
    export const shared = {}, spaces = {}, hc = {}, layout = {}, updates = {}, machines = {}, terminals = {}, agents = {}, window = {};
    export const keys = () => ({}), panes = () => [], props = () => ({}), home = () => "/tmp", focused = () => null;
    export const readTextFile = () => { throw new Error("no file"); };
    const none = async () => ({ code: 1, stdout: "", stderr: "" });
    export { none as exec, none as run, none as setShared, none as notify, none as nextCommand, none as openOverlay, none as closeOverlay, none as watchFolder };`;
  const src: Record<string, string> = { "gpui-kit": kit, "gpui-base": base, herdr };
  const hooks = registerHooks({
    resolve: (s, c, next) => (s in src ? { url: `quick-mock:${s}`, shortCircuit: true } : next(s, c)),
    load: (u, c, next) => (u.startsWith("quick-mock:") ? { format: "module", source: src[u.slice(11)]!, shortCircuit: true } : next(u, c)),
  });
  const find = (n: any, id: string): any => (!n || typeof n !== "object" ? null : n._id === id ? n : (n._children ?? []).reduce((hit: any, c: any) => hit ?? find(c, id), null));
  const words = (n: any): string => (typeof n === "string" ? n : !n || typeof n !== "object" ? "" : [n._text ?? "", ...(n._children ?? []).map(words)].filter(Boolean).join(" "));
  try {
    const at = (f: string) => import(new URL(`../../herdr-app/mods/chat/${f}`, import.meta.url).href) as Promise<any>;
    const { item } = await at("cards.js");
    const { queueChips } = await at("chrome.js");
    const t = (0, eval)(`(${colors})`);
    const c = { t, mono: "monospace", expanded: new Set(), full: new Map(), cwd: "/tmp", colW: 720, now: NOW, hover: null, copied: () => false, setHover() {}, toggle() {}, color: () => null };
    const msg = { id: "u7", kind: "user", ts: NOW, text: "how is it going?", images: 0, source: "queued" };
    const answered = { state: "answered", text: "Halfway.", at: NOW };
    assert.equal(find(item(msg, c, null, true), "quick-u7"), null);
    assert.match(words(find(item({ ...msg, quickReply: answered }, c, null, true), "quick-u7")), /Quick reply(?! ·).*Halfway\./);
    assert.match(words(find(item({ ...msg, quickReply: { state: "asking", text: "", at: NOW } }, c, null, true), "quick-u7")), /Claude is replying…/);

    const v = { control() {}, upQueuedId: () => null };
    const queue = { steering: ["how is it going?", "and add a test"], followUp: [], steeringIds: ["m1", "m2"], followUpIds: [], steeringRemovable: [true, true] };
    const chips = queueChips(v, { queue: { ...queue, steeringReplies: [answered, null] } }, t);
    assert.match(words(find(chips, "quick-m1")), /Quick reply · the task goes on.*Halfway\./);
    assert.equal(find(chips, "quick-m2"), null);
    assert.ok(find(queueChips(v, { queue }, t), "queued-steer-0"), "an older host sends no replies");

    // A message of several lines: its first ones, each a line of its own, then all of it once opened.
    const toggled: string[] = [];
    const many = (expanded: Set<string>) => queueChips({ ...v, expanded, toggle: (key: string) => toggled.push(key), colW: () => 720 },
      { queue: { ...queue, steering: ["first\nsecond\n\nthird\nfourth", "short"], steeringRemovable: [true, true] } }, t);
    const folded = many(new Set());
    assert.match(words(find(folded, "queued-steer-0")), /first second third(?!.*fourth).*Show all · 5 lines/);
    assert.equal(find(folded, "queued-more-steer-1"), null, "a short message has nothing to open");
    find(folded, "queued-more-steer-0")._click({}, { stop_propagation() {} });
    assert.deepEqual(toggled, ["queued:steer:m1"]);
    const opened = many(new Set(toggled));
    assert.match(find(opened, "queued-tv-steer-0")._text, /fourth/);
    assert.match(words(find(opened, "queued-steer-0")), /Show less/);
    assert.equal(find(opened, "queued-steer-0")._click, null, "opened, a click selects its text; Edit takes it back");
  } finally {
    hooks.deregister();
  }
});
