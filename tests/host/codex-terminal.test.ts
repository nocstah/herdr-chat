// The terminal view of a Codex TUI (host/providers/codex/terminal.ts): against a fake
// `hc` (its event stream from a file the test appends to, its screen from another, its
// other calls logged) and a stand-in for /proc that says which rollout the TUI shows.
// The rollout grows as Codex 0.171 writes one. No Herdr, no Codex.
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexTerminalAdapter } from "../../host/providers/codex/terminal.ts";
import type { BindIO } from "../../host/providers/codex/bind.ts";
import { rolloutMessages } from "../../host/providers/codex/bind.ts";
import type { NormalizedEvent } from "../../host/providers/types.ts";
import { Chat } from "../../host/chat.ts";
import { Attachments } from "../../host/attachments.ts";

process.env.HERDR_CHAT_SESSION_MS ??= "200";
type Rec = Record<string, any>;

const FAKE_HC = (dir: string) => `#!/usr/bin/env node
const fs = require("fs");
const dir = ${JSON.stringify(dir)};
const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "events") {
  let at = 0;
  const pump = () => {
    let s = "";
    try { s = fs.readFileSync(dir + "/events.jsonl", "utf8"); } catch {}
    if (s.length > at) { process.stdout.write(s.slice(at)); at = s.length; }
  };
  pump();
  setInterval(pump, 20);
} else if (cmd === "read") {
  let text = "";
  try { text = fs.readFileSync(dir + "/screen.txt", "utf8"); } catch {}
  process.stdout.write(JSON.stringify({ complete: true, how: "screen", text }) + "\\n");
} else {
  fs.appendFileSync(dir + "/calls.jsonl", JSON.stringify([cmd, ...rest]) + "\\n");
  process.stdout.write("{}\\n");
}
`;

// Made on the day the rig files them under (2026-11-21, as UUIDv7 says it): bind.ts findRollout looks a thread up by
// its id's day, then the last week, so an id from another day stops being found a week after this file was written.
const A = "01a1fd8c-6900-7000-8000-0000000000a1";
const B = "01a1fd8c-6900-7000-8000-0000000000b2";

function rig(o: { sent?: boolean; idleRecorded?: boolean } = {}) {
  const d = mkdtempSync(join(tmpdir(), "herdr-chat-cv-"));
  const cwd = join(d, "proj");
  const home = join(d, "codex");
  mkdirSync(cwd, { recursive: true });
  const hc = join(d, "hc");
  writeFileSync(hc, FAKE_HC(d));
  chmodSync(hc, 0o755);
  writeFileSync(join(d, "events.jsonl"), "");
  const file = (id: string) => join(home, "sessions", "2026", "11", "21", `rollout-2026-11-21T10-00-00-${id}.jsonl`);
  mkdirSync(join(home, "sessions", "2026", "11", "21"), { recursive: true });
  let shown: string | null = file(A);
  let running = true;
  // The TUI's process (pid 4242), holding the rollout it shows open (as `codex --no-daemon` does).
  const io: BindIO = {
    tree: (pid) => [pid],
    argv: (pid) => (pid === 4242 && running ? ["codex"] : ["fish"]),
    cwd: () => cwd,
    start: () => Date.now() - 60_000,
    env: (_p, n) => (n === "CODEX_HOME" ? home : null),
    openRollouts: () => (shown && running && !o.idleRecorded ? [shown] : []),
    loaded: () => [],
    rolloutOf: () => null,
    meta: (p) => ({ id: p.includes(A) ? A : B, cwd, interactive: true }),
    tuis: () => [],
    prompts: () => [],
    recorded: () => o.idleRecorded ? [file(A), file(B)].filter(existsSync) : [],
    messages: p => rolloutMessages(p, true),
  };
  let n = 0;
  const write = (id: string, recs: [string, Rec][]) => appendFileSync(file(id), recs.map(([type, payload]) => JSON.stringify({ timestamp: new Date(1_800_000_000_000 + ++n * 1000).toISOString(), type, payload }) + "\n").join(""));
  const item = (it: Rec): [string, Rec] => ["event_msg", { type: "item_completed", thread_id: A, turn_id: "t", item: it }];
  const user = (id: string, text: string) => item({ type: "UserMessage", id, content: [{ type: "text", text, text_elements: [] }] });
  const said = (id: string, text: string) => item({ type: "AgentMessage", id, content: [{ type: "Text", text }], phase: "final_answer" });
  const event = (m: Rec) => appendFileSync(join(d, "events.jsonl"), JSON.stringify(m) + "\n");
  const status = (state: string | null) => event({ method: "event", params: { type: "status", terminal: "t5", data: { status: state ? { app: "codex", state } : null } } });
  const screen = (text: string) => writeFileSync(join(d, "screen.txt"), text);
  const calls = () => (existsSync(join(d, "calls.jsonl")) ? readFileSync(join(d, "calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  const events: NormalizedEvent[] = [];
  const logs: string[] = [];
  const host = { emit: (ev: NormalizedEvent) => events.push(ev), log: (m: string) => logs.push(m), running: false, working: false };
  const adapter = new CodexTerminalAdapter({ cwd, command: "codex", args: [], log: (m) => logs.push(m), terminal: "t5", hc, io, ...(o.sent ? { sentDir: join(d, "sent") } : {}) });
  const done = () => {
    adapter.kill();
    rmSync(d, { recursive: true, force: true });
  };
  return {
    d, file, write, item, user, said, event, status, screen, calls, events, logs, host, adapter, done,
    show: (id: string | null) => (shown = id ? file(id) : null), quit: () => (running = false),
  };
}

const until = async (what: string, f: () => boolean, ms = 3000) => {
  for (const t0 = Date.now(); !f(); await new Promise((r) => setTimeout(r, 20))) if (Date.now() - t0 > ms) throw new Error(`timed out: ${what}`);
};
const pause = (ms = 150) => new Promise((r) => setTimeout(r, ms));

test("Codex chat follows activity, background terminals, usage, errors and a session switch without sending keys", async () => {
  const r = rig();
  const chat = new Chat({ chat: "activity-test", cwd: join(r.d, "proj"), session: null,
    adapter: r.adapter, terminal: null, view: "t5", attachments: new Attachments(join(r.d, "attachments")), log: m => r.logs.push(m) });
  const setting = (key: string) => chat.state.statuses.find(s => s.key === key)?.spans.map(s => s.text).join("");
  const usage = (input: number): [string, Rec] => ["event_msg", { type: "token_count",
    info: { total_token_usage: { input_tokens: input }, last_token_usage: { input_tokens: input }, model_context_window: 1000 },
    rate_limits: { primary: { used_percent: 17, window_minutes: 300 } } }];
  const command = (id: string) => r.item({ type: "CommandExecution", id, command: ["bash", "-lc", "npm test"],
    parsed_cmd: [], status: "completed", aggregated_output: "passed", exit_code: 0 });
  const screen = (seconds: number) => r.screen(`• Checking build (${seconds}s • esc to interrupt) · 2 background terminals running · /ps to view
  └ Tip: Try /status

› Ask Codex
  GPT-6 high fast · ~/proj`);
  try {
    r.write(A, [["session_meta", { id: A }], r.user("old", "previous request"), command("old-cmd"), usage(110),
      ["event_msg", { type: "task_complete" }],
      ["event_msg", { type: "thread_settings_applied", thread_settings: { model: "gpt-6", service_tier: "priority" } }]]);
    r.event({ terminals: [{ address: "t5", state: "live", foreground: { pid: 4242 }, status: { app: "codex", state: "idle" } }] });
    chat.start();
    await until("loaded usage", () => chat.state.usage?.percent === 11 && chat.state.phase === "idle");
    assert.equal(chat.state.activityLog.length, 0);
    assert.equal(setting("codex-tier"), "Fast");
    assert.equal(setting("codex-limits"), "limits 5h 17%");
    screen(5);
    r.status("working");
    r.write(A, [["event_msg", { type: "task_started", collaboration_mode_kind: "plan" }], r.user("now", "run the build"), usage(220)]);
    await until("live activity and usage", () => chat.state.background?.shells === 2 && chat.state.usage?.percent === 22);
    assert.equal(setting("codex-mode"), "Plan");
    assert.equal(setting("codex-tip"), "Try /status");
    screen(6);
    await until("timer tick", () => chat.state.activityText === "Checking build · 6s");
    assert.deepEqual(chat.state.activityLog.map(x => x.text), ["Checking build · 6s"]);
    r.screen("• Working (7s • esc to interrupt)\n\n› Ask Codex\n  GPT-6 high · ~/proj");
    r.write(A, [command("new-cmd")]);
    await until("finished tool", () => !chat.state.background && chat.state.activityLog.some(e => e.kind === "tool"));
    assert.equal(setting("codex-tier"), undefined);
    assert.equal(setting("codex-tip"), undefined);
    assert.equal(chat.state.activityLog.filter(e => e.text === "$ npm test").length, 1);
    assert.equal(chat.state.usage?.contextTokens, 220);
    r.write(A, [["event_msg", { type: "error", message: "Usage limit reached" }]]);
    r.status("error");
    await until("usage warning", () => chat.state.quotaWarning?.title === "Codex usage limit");
    assert.equal(chat.state.phase, "idle");
    assert.equal(chat.state.activityText, null);
    assert.equal(chat.state.activityLog.at(-1)?.text, "$ npm test");
    r.screen("• Reviewing output (1s • esc to interrupt)\n\n› Ask Codex");
    r.status("working");
    await until("new turn", () => chat.state.activityText === "Reviewing output · 1s");
    assert.equal(chat.state.quotaWarning, null);
    assert.deepEqual(chat.state.activityLog.map(x => x.text), ["Reviewing output · 1s"]);
    r.status("idle");
    r.write(B, [["session_meta", { id: B }], r.user("u-b", "start again")]);
    r.show(B);
    await until("switched sessions", () => chat.timeline.items.some(it => it.kind === "user" && it.text === "start again"));
    assert.deepEqual(chat.state.statuses, []);
    assert.equal(chat.state.activityLog.length, 0);
    assert.deepEqual(r.calls(), []);
  } finally { await chat.shutdown(); r.done(); }
});

test("Codex panels attach, follow the rollout, send explicit requests, and forget a previous thread", async () => {
  const r = rig();
  const chat = new Chat({ chat: "panels-test", cwd: join(r.d, "proj"), session: null,
    adapter: r.adapter, terminal: null, view: "t5", attachments: new Attachments(join(r.d, "attachments")), log: () => {} });
  const sendTexts = () => r.calls().filter(call => call[0] === "send").map(call => call.at(-1));
  try {
    r.write(A, [["session_meta", { id: A }], r.user("u", "check the project"),
      r.item({ type: "SubAgentActivity", id: "a", agent_thread_id: B, agent_path: "/root/tests", kind: "started", model: "sample" }),
      r.item({ type: "Plan", id: "p", text: "# Test plan" })]);
    r.event({ terminals: [{ address: "t5", state: "live", foreground: { pid: 4242 }, status: { app: "codex", state: "idle" } }] });
    chat.start();
    await until("restored worker", () => chat.state.phase === "idle" && chat.state.swarm?.counts.workers_working === 1);
    assert.equal(chat.state.artifacts.length, 1);
    const name = chat.state.artifacts[0]!.name;
    assert.equal(chat.state.artifacts[0]!.content, undefined);
    assert.equal((await chat.op("artifact_read", { name }) as any).artifact.content, "# Test plan");
    assert.equal((await chat.op("swarm_member", { member: "tests" }) as any).detail.member.model, "sample");
    assert.equal(r.calls().length, 0);
    r.write(A, [r.item({ type: "CollabAgentToolCall", id: "w", tool: "wait", receiver_thread_ids: [B],
      agents_states: { [B]: { status: "completed", message: "All tests passed" } } })]);
    await until("worker report", () => chat.state.swarm?.done === true);
    assert.equal(chat.state.swarm?.latest_post?.text, "All tests passed");
    assert.equal(chat.state.swarm?.counts.workers_total, 1);
    assert.equal((await chat.op("swarm_member", { member: "tests", limit: 1 }) as any).detail.events[0].text, "All tests passed");
    r.status("blocked");
    await until("blocked", () => chat.state.phase === "working");
    await assert.rejects(chat.op("artifact_review", { action: "approve", artifact: name }), /asking/);
    assert.equal(r.calls().length, 0);
    r.status("idle");
    await until("open prompt", () => chat.state.phase === "idle");
    await chat.op("artifact_review", { action: "reject", artifact: name, message: "Include lint" });
    assert.deepEqual(sendTexts(), ["[Rejected] " + name + "\n\nInclude lint"]);
    assert.equal(chat.state.artifacts[0]!.status, "rejected");
    r.write(A, [r.user("feedback", sendTexts()[0]), r.item({ type: "Plan", id: "p2", text: "# Revised plan" })]);
    await until("new revision", () => chat.state.artifacts[0]?.name !== name);
    await assert.rejects(chat.op("artifact_review", { action: "approve", artifact: name }), /current/);
    await chat.op("swarm_action", { action: "start", task: "Check the docs" });
    assert.match(sendTexts()[1], /^Use parallel Codex subagents.*\n\nCheck the docs$/);
    assert.equal(sendTexts().length, 2);
    r.write(B, [["session_meta", { id: B }], r.user("next", "new thread")]);
    r.show(B);
    await until("old panels cleared", () => !chat.state.swarm && chat.state.artifacts.length === 0);
    assert.equal(r.adapter.readArtifact(name), null);
    assert.equal(r.adapter.swarmMember("tests"), null);
  } finally { await chat.shutdown(); r.done(); }
});

test("attach in the middle of a JSON line, finish the tool once, then interrupt", async () => {
  const r = rig();
  try {
    r.write(A, [["session_meta", { id: A }], ["event_msg", { type: "task_started" }]]);
    const [type, payload] = r.item({ type: "FileChange", id: "edit", status: "failed", changes: {}, stderr: "No matching lines" });
    const line = JSON.stringify({ type, payload });
    appendFileSync(r.file(A), line.slice(0, 20));
    r.event({ terminals: [{ address: "t5", state: "live", foreground: { pid: 4242 }, status: { app: "codex", state: "working" } }] });
    await r.adapter.start(null, r.host);
    const events = await r.adapter.history();
    assert.ok(!events.some(e => e.type === "tool_started"));
    appendFileSync(r.file(A), line.slice(20) + "\n");
    r.write(A, [["event_msg", { type: "turn_aborted" }]]);
    r.status("idle");
    await until("interruption", () => r.events.some(e => e.type === "run_settled" && e.aborted));
    assert.equal(r.events.filter(e => e.type === "tool_ended" && e.output === "No matching lines").length, 1);
  } finally { r.done(); }
});

const APPROVAL = `› list the files

  Would you like to run the following command?

  Reason: to see what's here

  $ ls -la


› 1. Yes, proceed (y)
  2. Yes, and don't ask again for commands that start with \`ls -la\` (p)
  3. No, and tell Codex what to do differently (esc)

  Press enter to confirm or esc to cancel`;

const QUESTION = `
  Question 1/1 (1 unanswered)
  Which database?

  › 1. Postgres           The one we run
    2. SQLite             Simpler
    3. None of the above  Optionally, add details in notes (tab)

  tab to add notes | enter to submit answer | esc to interrupt`;

for (const [late, working] of [[false, false], [false, true], [true, false], [true, true]]) test(`history loads without sending a message (late discovery=${late}, working=${working})`, async () => {
  const r = rig({ idleRecorded: !late });
  const chat = new Chat({ chat: "idle-test", cwd: join(r.d, "proj"), session: null,
    adapter: r.adapter, terminal: null, view: "t5", attachments: new Attachments(join(r.d, "attachments")), log: m => r.logs.push(m) });
  const answer = "The parser now handles nested quoted values correctly.";
  try {
    r.write(A, [
      ["session_meta", { id: A, cwd: join(r.d, "proj"), source: "cli" }],
      ["event_msg", { type: "task_started", turn_id: "old-turn" }],
      r.user("old-user", "Please fix nested quoted values in the parser."),
      r.said("old-answer", answer),
      ["event_msg", { type: "task_complete", turn_id: "old-turn" }],
    ]);
    if (late) r.show(null);
    r.screen(`• ${answer}\n\n› Ask Codex to do anything`);
    r.event({ terminals: [{ address: "t5", state: "live", foreground: { pid: 4242, name: "codex", argv: ["codex"] }, status: { app: "codex", state: working ? "working" : "idle" } }] });
    chat.start();
    await until("chat ready", () => chat.state.phase === (working ? "working" : "idle"));
    if (late) r.show(A); // A writer becomes discoverable while the TUI remains idle.
    await until("existing answer loaded", () => chat.timeline.items.some(it => it.kind === "assistant" && it.text === answer));
    assert.equal(chat.state.phase, working ? "working" : "idle");
    assert.equal(chat.timeline.items.filter(it => it.kind === "user").length, 1);
    assert.equal(chat.timeline.items.filter(it => it.kind === "assistant").length, 1);
    assert.ok(!chat.timeline.items.some(it => it.kind === "notice" && it.text.includes("started a run on its own")), "history is not replayed as new work");
    assert.ok(!r.calls().some(c => c[0] === "send" || c[0] === "keys"), "opening chat sends nothing to Codex");
  } finally { await chat.shutdown(); r.done(); }
});

test("the view: the TUI's conversation as history, a send typed in, the run with the terminal's status, its cards answered by key, a /new followed", async () => {
  const r = rig();
  try {
    r.write(A, [
      ["session_meta", { id: A, cwd: "/proj", source: "cli", originator: "codex-tui", cli_version: "0.171.0" }],
      ["turn_context", { model: "gpt-5.5", effort: "medium", cwd: "/proj" }],
      ["event_msg", { type: "task_started", turn_id: "t1" }],
      r.user("u1", "What does upload.ts do?"),
      r.said("m1", "It uploads a file."),
      ["event_msg", { type: "task_complete", turn_id: "t1" }],
    ]);
    r.event({ terminals: [{ address: "t5", state: "live", foreground: { pid: 4242, name: "codex", argv: ["codex"] }, status: { app: "codex", state: "idle" } }] });
    const info = await r.adapter.start(null, r.host);
    assert.deepEqual(info, { streaming: false, hasHistory: true });
    const sess = r.events.find((e) => e.type === "session") as any;
    assert.equal(sess.file, r.file(A));
    assert.equal(sess.id, A);
    const hist = await r.adapter.history();
    assert.deepEqual(hist.filter((e) => e.type === "user_message").map((e: any) => [e.text, e.source]), [["What does upload.ts do?", "composer"]]);
    assert.ok(hist.some((e) => e.type === "assistant_end" && (e as any).content.some((b: any) => b?.text === "It uploads a file.")));
    // The model and effort are the chat's state: sent as events, not in the history the timeline loads.
    assert.ok(!hist.some((e) => e.type === "model"));
    assert.ok(r.events.some((e) => e.type === "model" && (e as any).model.id === "gpt-5.5"));
    assert.ok(r.events.some((e) => e.type === "thinking" && (e as any).level === "medium"));

    // A send: typed in; its echo in the rollout confirms it; a command card; the run ends with the status.
    r.events.length = 0;
    assert.equal((await r.adapter.prompt({ id: "u-1", text: "List the files", images: [], mode: "steer", busy: false })).disposition, "started");
    assert.deepEqual(r.calls().at(-1), ["send", "--json", "t5", "List the files"]);
    r.status("working");
    await until("run_started", () => r.events.some((e) => e.type === "run_started"));
    r.write(A, [
      ["event_msg", { type: "task_started", turn_id: "t2" }],
      r.user("u2", "List the files"),
      r.item({ type: "CommandExecution", id: "c1", command: ["/bin/bash", "-lc", "ls"], cwd: "/proj", status: "completed", parsed_cmd: [{ type: "list_files", cmd: "ls", path: null }], aggregated_output: "a.ts\nb.ts\n", exit_code: 0, duration: { secs: 0, nanos: 9_000_000 } }),
      r.said("m2", "Two files."),
    ]);
    await until("the echo and the card", () => r.events.some((e) => e.type === "tool_ended"));
    const echo = r.events.find((e) => e.type === "user_message") as any;
    assert.equal(echo.clientId, "u-1");
    assert.equal(echo.source, undefined);
    const tool = r.events.find((e) => e.type === "tool_ended") as any;
    assert.equal(tool.name, "commandExecution");
    assert.equal(tool.output, "a.ts\nb.ts\n");
    r.write(A, [["event_msg", { type: "task_complete", turn_id: "t2" }]]);
    r.status("done");
    await until("run_settled", () => r.events.some((e) => e.type === "run_settled"));
    await pause();
    const types = r.events.map((e) => e.type);
    assert.equal(types.filter((t) => t === "run_settled").length, 1, "settled once");
    assert.ok(types.lastIndexOf("assistant_end") < types.indexOf("run_settled"), "the answer closes before the run settles");

    // A message typed in the terminal itself: the person's, from outside the chat.
    r.events.length = 0;
    r.write(A, [r.user("u3", "And their sizes?")]);
    await until("the external message", () => r.events.some((e) => e.type === "user_message"));
    assert.equal((r.events.find((e) => e.type === "user_message") as any).source, "external");
    r.write(A, [["event_msg", { type: "task_complete", turn_id: "t3" }]]);
    await pause();

    // An approval: a card; a send meanwhile is refused; Yes is its key.
    r.events.length = 0;
    r.screen(APPROVAL);
    r.status("blocked");
    await until("the approval card", () => r.events.some((e) => e.type === "ask"));
    const ask = (r.events.find((e) => e.type === "ask") as any).ask;
    assert.equal(ask.kind, "permission");
    assert.equal(ask.title, "Codex wants to run the following command");
    assert.match(ask.message, /Reason: to see what's here/);
    assert.match(ask.message, /```sh\nls -la\n```/);
    assert.deepEqual(ask.choices.map((c: any) => [c.label, c.kind]), [
      ["Yes, proceed", "allow"],
      ["Yes, and don't ask again for commands that start with `ls -la`", "allow_always"],
      ["No, and tell Codex what to do differently", "deny"],
    ]);
    await assert.rejects(r.adapter.prompt({ id: "u-9", text: "hi", images: [], mode: "steer", busy: true }), /answer its card/);
    r.adapter.answer(ask.id, { choice: ask.choices[0].id });
    await until("Yes pressed", () => r.calls().some((c) => c[0] === "keys" && c.at(-1) === "y"));
    // A No with a reason: its key, then the reason as a message once Codex is back at its prompt.
    await pause(800);
    r.events.length = 0;
    r.screen(APPROVAL.replace("ls -la", "rm -rf build").replace("`ls -la`", "`rm -rf build`"));
    await until("the next card", () => r.events.some((e) => e.type === "ask"));
    const ask2 = (r.events.find((e) => e.type === "ask") as any).ask;
    r.adapter.answer(ask2.id, { choice: ask2.choices[2].id, message: "keep the build folder" });
    await until("esc pressed", () => r.calls().some((c) => c[0] === "keys" && c.at(-1) === "esc"));
    r.screen("› rm -rf build\n\n■ Denied.\n\n› ");
    r.status("idle");
    await until("the reason sent", () => r.calls().some((c) => c[0] === "send" && c.at(-1) === "keep the build folder"));

    // A question: its options; an answer is the moves to it and Enter.
    await pause();
    r.events.length = 0;
    r.screen(QUESTION);
    r.status("blocked");
    await until("the question card", () => r.events.some((e) => e.type === "ask"));
    const q = (r.events.find((e) => e.type === "ask") as any).ask;
    assert.equal(q.kind, "questions");
    assert.equal(q.questions[0].question, "Which database?");
    assert.deepEqual(q.questions[0].options.map((o: any) => o.label), ["Postgres", "SQLite"]);
    assert.equal(q.questions[0].allowOther, true);
    r.adapter.answer(q.id, { answers: { q: "SQLite" } });
    await until("down, enter", () => r.calls().some((c) => c[0] === "keys" && c.slice(-2).join(" ") === "down enter"));
    r.status("idle");
    await pause();

    // Images: refused in words (Codex takes one only as a pasted path).
    await assert.rejects(r.adapter.prompt({ id: "u-7", text: "this", images: [{ data: "AA==", mimeType: "image/png" }], mode: "steer", busy: false }), /Images can't be sent from here/);
    // A command is the TUI's: handled, still typed.
    assert.equal((await r.adapter.prompt({ id: "u-8", text: "/model", images: [], mode: "steer", busy: false })).disposition, "handled");

    // /new there: another rollout; the chat reloads onto it.
    r.events.length = 0;
    r.write(B, [["session_meta", { id: B, cwd: "/proj", source: "cli" }]]);
    r.show(B);
    await until("the new conversation", () => r.events.some((e) => e.type === "session" && (e as any).reload));
    assert.equal((r.events.find((e) => e.type === "session") as any).file, r.file(B));

    // Codex quits back to the shell: said once; sends refused.
    r.quit();
    r.event({ method: "event", params: { type: "foreground", terminal: "t5", data: { pid: 4343, name: "fish", argv: ["fish"] } } });
    await until("the quit notice", () => r.events.some((e) => e.type === "notice" && /Codex quit in its terminal/.test((e as any).text)));
    await assert.rejects(r.adapter.prompt({ id: "u-10", text: "hi", images: [], mode: "steer", busy: false }), /Codex isn't running in its terminal/);
  } finally {
    r.done();
  }
});

test("a fork's conversation shows its source's turns before its own", async () => {
  const r = rig();
  try {
    r.write(B, [["session_meta", { id: B, cwd: "/proj", source: "cli" }]]);
    writeFileSync(r.file(B), "");
    appendFileSync(r.file(B), [
      { ordinal: 0, type: "session_meta", payload: { id: B, cwd: "/proj", source: "cli" } },
      { ordinal: 1, type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", id: "s1", content: [{ type: "text", text: "first, in the source" }] } } },
      { ordinal: 2, type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", id: "s2", content: [{ type: "text", text: "after the fork point" }] } } },
    ].map((x) => JSON.stringify(x) + "\n").join(""));
    writeFileSync(r.file(A), [
      { type: "session_meta", payload: { id: A, cwd: "/proj", source: "cli", history_base: { thread_id: B, end_ordinal_exclusive: 2 } } },
      { type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", id: "f1", content: [{ type: "text", text: "in the fork" }] } } },
    ].map((x) => JSON.stringify(x) + "\n").join(""));
    r.event({ terminals: [{ address: "t5", state: "live", foreground: { pid: 4242, name: "codex", argv: ["codex"] }, status: { app: "codex", state: "idle" } }] });
    await r.adapter.start(null, r.host);
    const hist = await r.adapter.history();
    assert.deepEqual(hist.filter((e) => e.type === "user_message").map((e: any) => e.text), ["first, in the source", "in the fork"]);
  } finally {
    r.done();
  }
});

test("the chat toggles Persistent in the attached TUI and waits for confirmation before changing effort", async () => {
  const r = rig();
  const chat = new Chat({ chat: "astra-test", cwd: join(r.d, "proj"), session: null,
    adapter: r.adapter, terminal: null, view: "t5", attachments: new Attachments(join(r.d, "attachments")), log: m => r.logs.push(m) });
  try {
    const model = "gpt-6.3-astra";
    writeFileSync(join(r.d, "codex", "models_cache.json"), JSON.stringify({ models: [
      { slug: model, display_name: "GPT-6.3-Astra", visibility: "list", default_reasoning_level: "medium",
        supported_reasoning_levels: ["low", "medium", "high", "persistent"].map(effort => ({ effort })) },
    ] }));
    r.write(A, [["session_meta", { id: A }], ["turn_context", { model, effort: "high", cwd: "/proj" }]]);
    const prompt = (level: string) => "› Ask Codex to do anything\n\n  GPT-6.3-Astra " + level + " · /proj\n  ? for shortcuts";
    r.screen(prompt("high"));
    r.event({ terminals: [{ address: "t5", state: "live", foreground: { pid: 4242, name: "codex", argv: ["codex"] }, status: { app: "codex", state: "idle" } }] });
    chat.start();
    await until("Astra effort", () => chat.state.phase === "idle" && chat.state.thinking === "high" &&
      chat.state.commands.some(c => c.name === "persistent" && c.source === "builtin"));
    for (const level of ["persistent", "high"]) {
      const picked = chat.send({ text: "/persistent" });
      await until("model command", () => r.calls().some(row => row.at(-1) === "/model --reasoning=" + level));
      assert.notEqual(chat.state.thinking, level);
      r.screen("• Model changed to " + model + " " + level + " for this session only\n\n" + prompt(level));
      assert.equal((await picked).disposition, "handled");
      assert.equal(chat.state.thinking, level);
      assert.notEqual(r.adapter.btwContext().thinking, "persistent");
      if (level === "persistent") {
        // Reopening a view can replay the previous turn before the new
        // thread settings reach the rollout. Its live footer still wins.
        for (let reload = 0; reload < 2; reload++) {
          await r.adapter.history();
          await until("Persistent after history reload", () => chat.state.thinking === level);
        }
      }
    }
    assert.equal(r.calls().length, 2);
  } finally { await chat.shutdown(); r.done(); }
});

test("the view's model picker: Codex's own catalog, a pick typed as /model with its effort, a refusal Codex prints, and the trip back from a screen", async () => {
  const r = rig();
  try {
    const home = join(r.d, "codex");
    const lv = (...e: string[]) => e.map((effort) => ({ effort, description: effort }));
    writeFileSync(join(home, "models_cache.json"), JSON.stringify({ models: [
      { slug: "gpt-5.5", display_name: "GPT-5.5", visibility: "list", priority: 2, default_reasoning_level: "medium", supported_reasoning_levels: lv("low", "medium", "high") },
      { slug: "gpt-6", display_name: "GPT-6", visibility: "list", priority: 1, default_reasoning_level: "high", supported_reasoning_levels: lv("high", "xhigh") },
      { slug: "auto-review", display_name: "Auto Review", visibility: "hide", priority: 3, supported_reasoning_levels: [] },
    ] }));
    r.write(A, [
      ["session_meta", { id: A, cwd: "/proj", source: "cli", originator: "codex-tui", cli_version: "0.171.0" }],
      ["turn_context", { model: "gpt-5.5", effort: "medium", cwd: "/proj" }],
    ]);
    r.screen("› Ask Codex to do anything\n\n  ? for shortcuts      100% context left");
    r.event({ terminals: [{ address: "t5", state: "live", foreground: { pid: 4242, name: "codex", argv: ["codex"] }, status: { app: "codex", state: "idle" } }] });
    await r.adapter.start(null, r.host);
    await r.adapter.history();
    // the model it runs with brings its levels for the effort chip
    const levels = () => (r.events.filter((e) => e.type === "capabilities").pop() as any)?.capabilities.thinkingLevels;
    assert.deepEqual(levels(), ["low", "medium", "high"]);
    assert.deepEqual((await r.adapter.listModels()).map((m) => [m.id, m.name]), [["gpt-6", "GPT-6"], ["gpt-5.5", "GPT-5.5"]]);

    // a model without the effort it has now: that model's default, typed in one line
    await r.adapter.setModel("openai", "gpt-6");
    assert.deepEqual(r.calls().pop(), ["send", "--json", "t5", "/model gpt-6 --reasoning=high"]);
    assert.equal((r.events.filter((e) => e.type === "model").pop() as any).model.id, "gpt-6");
    assert.equal((r.events.filter((e) => e.type === "thinking").pop() as any).level, "high");
    assert.deepEqual(levels(), ["high", "xhigh"]);
    // an effort the model has: typed alone; one it hasn't: refused before typing
    await r.adapter.setThinking("xhigh");
    assert.deepEqual(r.calls().pop(), ["send", "--json", "t5", "/model --reasoning=xhigh"]);
    const sent = r.calls().length;
    await assert.rejects(r.adapter.setThinking("low"), /GPT-6 has high, xhigh/);
    await assert.rejects(r.adapter.setModel("openai", "gpt-9"), /no "gpt-9"/);
    assert.equal(r.calls().length, sent);

    // what Codex prints for the line is the pick's error
    const refused = r.adapter.setModel("openai", "gpt-5.5");
    await until("the /model line", () => r.calls().length > sent);
    r.screen("› Ask Codex to do anything\n\n■ Session is still starting; try /model again in a moment.\n\n  ? for shortcuts");
    await assert.rejects(refused, /Codex: Session is still starting/);

    // a screen a command opened (Codex's own picker), Esc, and the prompt again: back
    r.screen("› Ask Codex to do anything");
    const trip = r.adapter.awaitPrompt();
    r.screen("  Select Model and Effort\n\n› 1. GPT-6 (current)  Newest\n  2. GPT-5.5          Older\n\n  enter select · esc back");
    await pause(500);
    let back: { back: boolean } | null = null;
    void trip.then((b) => (back = b));
    await pause(500);
    assert.equal(back, null, "still in the picker");
    r.screen("› Ask Codex to do anything\n\n  ? for shortcuts      100% context left");
    await until("back at the prompt", () => back !== null, 3000);
    assert.deepEqual(back, { back: true });
    // a newer trip replaces an older one
    const first = r.adapter.awaitPrompt();
    r.screen("  Select Model and Effort\n\n  enter select · esc back");
    const second = r.adapter.awaitPrompt();
    assert.deepEqual(await first, { back: false });
    await pause(500); // the newer one has seen the picker
    r.screen("› Ask Codex to do anything");
    assert.deepEqual(await second, { back: true });

    // while Codex asks something, a pick waits for the answer
    r.status("blocked");
    await until("blocked", () => (r.adapter as any).status === "blocked");
    await assert.rejects(r.adapter.setModel("openai", "gpt-5.5"), /asking something/);
    // the model it has already: nothing to type
    const now = r.calls().length;
    await r.adapter.setModel("openai", "gpt-6");
    assert.equal(r.calls().length, now);
  } finally {
    r.done();
  }
});

test("the view's images: saved as files and named in the message for Codex's image viewer; shown as the message's images again, from the echo and from history", async () => {
  const r = rig({ sent: true });
  try {
    const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    // An earlier message whose image the host named (before the view took images): shown from its file
    const old = join(r.d, "attachments-paste.png");
    writeFileSync(old, Buffer.from(PNG, "base64"));
    r.write(A, [
      ["session_meta", { id: A, cwd: "/proj", source: "cli", originator: "codex-tui", cli_version: "0.171.0" }],
      ["turn_context", { model: "gpt-5.5", effort: "medium", cwd: "/proj" }],
      r.user("u1", `What is this?\n\n[Image available at: ${old}]`),
      r.user("u2", "[Image available at: /nowhere/gone.png]"),
    ]);
    r.event({ terminals: [{ address: "t5", state: "live", foreground: { pid: 4242, name: "codex", argv: ["codex"] }, status: { app: "codex", state: "idle" } }] });
    await r.adapter.start(null, r.host);
    const hist = (await r.adapter.history()).filter((e) => e.type === "user_message") as any[];
    assert.deepEqual(hist.map((e) => [e.text, e.images, e.imageBlocks?.[0]?.data ?? null]), [["What is this?", 1, PNG], ["[Image available at: /nowhere/gone.png]", 0, null]]); // a file that's gone: its line stays, not an empty message
    assert.equal(r.adapter.capabilities.images, true);

    // A message with an image: the file in the sent folder, its line after the words
    const sentDone = r.adapter.prompt({ id: "u-img", text: "And this one?", images: [{ data: PNG, mimeType: "image/png" }], mode: "steer", busy: false });
    assert.equal((await sentDone).disposition, "started");
    const typed = r.calls().filter((c: string[]) => c[0] === "send").pop()![3] as string;
    const m = /^And this one\?\n\n\[Image available at: (\/.*\/sent\/herdr-chat-[0-9a-f]{16}\.png)\]$/.exec(typed);
    assert.ok(m, typed);
    assert.equal(readFileSync(m![1]!).toString("base64"), PNG);
    // Codex's echo: the chat's message, its image shown, the line gone
    r.write(A, [["event_msg", { type: "task_started", turn_id: "t2" }], r.user("u3", typed)]);
    await until("the echo", () => r.events.some((e) => e.type === "user_message" && (e as any).clientId === "u-img"));
    const echo = r.events.find((e) => e.type === "user_message" && (e as any).clientId === "u-img") as any;
    assert.deepEqual([echo.text, echo.images, echo.imageBlocks[0].data], ["And this one?", 1, PNG]);
    // an image alone; a command with one is refused
    await r.adapter.prompt({ id: "u-only", text: "", images: [{ data: PNG, mimeType: "image/png" }], mode: "steer", busy: false });
    assert.match(r.calls().filter((c: string[]) => c[0] === "send").pop()![3] as string, /^\[Image available at: \/.*\.png\]$/);
    await assert.rejects(r.adapter.prompt({ id: "u-c", text: "/review", images: [{ data: PNG, mimeType: "image/png" }], mode: "steer", busy: false }), /Images go with a message/);

    // Queued messages while Codex works show in the steering lane and clear once echoed or settled.
    r.events.length = 0;
    r.status("working");
    await until("working for codex queue", () => (r.adapter as any).status === "working");
    const q = await r.adapter.prompt({ id: "u-q1", text: "steer while busy", images: [], mode: "auto", busy: true });
    assert.equal(q.disposition, "queued");
    assert.deepEqual((r.events.filter((e) => e.type === "queue_changed").at(-1) as any)?.steering, ["steer while busy"]);
    r.write(A, [r.user("u4", "steer while busy")]);
    await until("codex queued echo", () => r.events.some((e) => e.type === "user_message" && (e as any).clientId === "u-q1"));
    assert.deepEqual((r.events.filter((e) => e.type === "queue_changed").at(-1) as any)?.steering, []);
    // A queued message cancelled in the terminal clears when the run settles.
    await r.adapter.prompt({ id: "u-q2", text: "cancelled codex steer", images: [], mode: "auto", busy: true });
    assert.deepEqual((r.events.filter((e) => e.type === "queue_changed").at(-1) as any)?.steering, ["cancelled codex steer"]);
    r.status("idle");
    await until("codex queue settled", () => r.events.some((e) => e.type === "run_settled"));
    assert.deepEqual((r.events.filter((e) => e.type === "queue_changed").at(-1) as any)?.steering, []);
  } finally {
    r.done();
  }
});


test("async questions appear while Codex works, survive settling, send native replies, and close when answered in the TUI", async () => {
  const r = rig();
  const question = (id: string) => r.item({type: "AgentMessage", id, content: [{type:"Text",text:"Which test color?"}], phase:"final_answer", delivery:"async", questions:[{title:"Which test color?",options:["Red","Blue"]}]});
  try {
    r.write(A, [["session_meta", {id:A,cwd:"/proj",source:"cli"}]]);
    r.event({terminals:[{address:"t5",state:"live",foreground:{pid:4242,name:"codex",argv:["codex"]},status:{app:"codex",state:"working"}}]});
    await r.adapter.start(null,r.host);
    await r.adapter.history();
    r.screen("• Working (esc to interrupt)\n\n• Queued follow-up inputs\n  ? 1 question\n    shift+← to answer\n\n› Ask Codex to do anything");
    r.write(A,[question("call_color")]);
    await until("async question while working",()=>r.events.some(e=>e.type==="ask" && e.ask.id==="tv-async-call_color"));
    const ask=(r.events.find(e=>e.type==="ask" && e.ask.id==="tv-async-call_color") as any).ask;
    assert.equal(ask.nonBlocking,true);
    assert.deepEqual(ask.questions[0].options.map((o:any)=>o.label),["Red","Blue"]);
    const qid=ask.questions[0].id;
    r.status("idle"); await pause();
    r.adapter.answer(ask.id,{answers:{[qid]:"Blue"}});
    await until("native structured reply sent",()=>r.calls().some(c=>c[0]==="send"));
    const sent=r.calls().find(c=>c[0]==="send");
    assert.deepEqual(sent.slice(0,4),["send","--json","--force","t5"]);
    const reply=sent.at(-1);
    assert.match(reply,/<send_user_message_question_reply>/);
    assert.deepEqual(JSON.parse(reply.split("\n")[1]),[{answer:"Blue",question:"Which test color?",questionItemId:JSON.stringify(["request_user_input_async","call_color",0])}]);
    assert.ok(!r.calls().some(c=>c[0]==="keys"),"answering does not navigate the terminal's overlays");
    r.write(A,[r.user("reply",reply),question("call_other")]);
    await until("second question",()=>r.events.some(e=>e.type==="ask" && e.ask.id==="tv-async-call_other"));
    const external=reply.replaceAll("call_color","call_other");
    r.write(A,[r.user("external",external)]);
    await until("answer elsewhere closes card",()=>r.events.some(e=>e.type==="ask_closed" && e.id==="tv-async-call_other"));
    r.events.length=0; await r.adapter.history();
    assert.ok(!r.events.some(e=>e.type==="ask"),"reloading does not resurrect answered questions");
  } finally {r.done();}
});

test("chat keeps an async question after completion and prioritizes a blocking approval", async () => {
  const r = rig();
  const chat = new Chat({ chat: "async-test", cwd: join(r.d,"proj"), session: null,
    adapter: r.adapter, terminal: null, view: "t5", attachments: new Attachments(join(r.d,"attachments")), log: m => r.logs.push(m) });
  try {
    r.write(A, [["session_meta", {id:A,cwd:join(r.d,"proj"),source:"cli"}]]);
    r.event({terminals:[{address:"t5",state:"live",foreground:{pid:4242,name:"codex",argv:["codex"]},status:{app:"codex",state:"idle"}}]});
    r.screen("› Ask Codex to do anything");
    chat.start();
    await until("chat ready",()=>chat.state.phase==="idle");
    r.status("working");
    await until("chat working",()=>chat.state.phase==="working");
    r.write(A, [r.item({type:"AgentMessage",id:"call_chat",delivery:"async",content:[],questions:[{title:"Which test color?",options:["Red","Blue"]}]})]);
    await until("question card",()=>chat.state.dialog?.id==="tv-async-call_chat");
    assert.equal(chat.state.phase,"working");
    r.screen(APPROVAL); r.status("blocked");
    await until("approval takes priority",()=>chat.state.dialog?.method==="permission");
    assert.equal(chat.state.dialogsPending,2);
    r.screen("› Ask Codex to do anything"); r.status("idle");
    await until("question survives turn completion",()=>chat.state.phase==="idle" && chat.state.dialog?.id==="tv-async-call_chat");
    assert.equal(chat.state.dialogsPending,1);
    const d=chat.state.dialog!;
    assert.equal(d.method,"questions");
    if(d.method!=="questions") throw new Error("Expected questions");
    // The idle TUI has a Command Center to the left of the composer. An Other
    // answer must reach the question exactly once, without navigating that pane.
    r.screen([
      "  Command Center".padEnd(36) + "│ • Done",
      " ".repeat(36) + "│",
      " ".repeat(36) + "│ › Ask Codex to do anything",
      " ".repeat(36) + "│",
      " ".repeat(36) + "│   GPT-6 high · ~/proj",
      "  ^x a focus Command Center".padEnd(36) + "│   ← for agents · ? for shortcuts",
    ].join("\n"));
    const q = d.questions[0]!;
    const answer = "A custom color + blue";
    chat.dialogAnswer({ dialog: d.id, answers: { [q.id]: answer } });
    await until("answer sent or rejected", () => r.calls().some(c => c[0] === "send") || chat.state.dialog !== null);
    const sends = r.calls().filter(c => c[0] === "send");
    assert.equal(sends.length, 1);
    assert.deepEqual(JSON.parse(sends[0].at(-1).split("\n")[1]), [{ answer, question: q.question, questionItemId: q.id }]);
    assert.ok(!r.calls().some(c => c[0] === "keys"));
    assert.equal(chat.state.dialog,null);
  } finally { await chat.shutdown(); r.done(); }
});

test("an async answer waits for the composer instead of typing into an approval", async () => {
  const r = rig();
  try {
    r.write(A, [["session_meta", {id:A,cwd:"/proj",source:"cli"}],r.item({type:"AgentMessage",id:"call_guard",delivery:"async",content:[],questions:[{title:"Which test color?"}]})]);
    r.event({terminals:[{address:"t5",state:"live",foreground:{pid:4242,name:"codex",argv:["codex"]},status:{app:"codex",state:"idle"}}]});
    await r.adapter.start(null,r.host); await r.adapter.history();
    r.screen(APPROVAL);
    r.adapter.answer("tv-async-call_guard",{answers:{[JSON.stringify(["request_user_input_async","call_guard",0])]:"Blue"}});
    await until("question retained with an explanation",()=>r.events.some(e=>e.type==="notice" && e.text.includes("another dialog open")));
    assert.ok(!r.calls().some(c=>c[0]==="send"));
    assert.equal(r.events.filter(e=>e.type==="ask" && e.ask.id==="tv-async-call_guard").length,2);
  } finally { r.done(); }
});

test("Astra/Codex 0.177+: live activity polling, regular prompt drops stale async questions, and collapsed queue allows sends when blocked", async () => {
  const r = rig();
  try {
    const home = join(r.d, "codex");
    writeFileSync(join(home, "models_cache.json"), JSON.stringify({ models: [
      { slug: "gpt-6-astra", display_name: "GPT-6-Astra", visibility: "list", priority: 1, default_reasoning_level: "xhigh", supported_reasoning_levels: [{ effort: "xhigh" }] },
    ] }));
    r.write(A, [
      ["session_meta", { id: A, cwd: "/proj", source: "cli" }],
      r.item({ type: "AgentMessage", id: "call_old_q", delivery: "async", content: [{ type: "Text", text: "Old question?" }], phase: "final_answer", questions: [{ title: "Old question?" }] }),
    ]);
    r.screen("• Designing preview schema (12s • esc to interrupt)\n  └ MCP workspace.browser_navigate\n\n• Queued follow-up inputs\n  ? 1 question\n    shift+← to answer\n\n› Ask Codex to do anything\n  GPT-6-Astra xhigh fast · ~/proj");
    r.event({ terminals: [{ address: "t5", state: "live", foreground: { pid: 4242, name: "codex", argv: ["codex"] }, status: { app: "codex", state: "working" } }] });
    await r.adapter.start(null, r.host);
    await r.adapter.history();
    await until("live activity text", () => r.events.some((e) => e.type === "activity_text" && e.text === "Designing preview schema: MCP workspace.browser_navigate · 12s"));
    await until("model synced from status bar", () => r.events.some((e) => e.type === "model" && (e as any).model.id === "gpt-6-astra"));

    // Terminal marked blocked solely due to collapsed queued async question still allows regular sends with --force.
    r.status("blocked");
    await until("blocked status", () => (r.adapter as any).status === "blocked");
    await r.adapter.prompt({ id: "u-next", text: "go ahead with option A", images: [], mode: "steer", busy: true });
    assert.deepEqual(r.calls().at(-1), ["send", "--json", "--force", "t5", "go ahead with option A"]);

    // Once that regular UserMessage lands in the rollout, the stale async question closes (and stays closed on reload).
    r.write(A, [r.user("u-turn2", "go ahead with option A")]);
    await until("stale async question closed", () => r.events.some((e) => e.type === "ask_closed" && e.id === "tv-async-call_old_q"));
    r.events.length = 0;
    await r.adapter.history();
    assert.ok(!r.events.some((e) => e.type === "ask"), "superseded async question does not resurrect after regular turn");
  } finally {
    r.done();
  }
});

test("Codex 0.177.4 startup: falls back to terminal root pid when foreground is null and surfaces keyed startup/trust record", async () => {
  const r = rig();
  try {
    const trustScreen = [
      "  Folder access",
      "  /proj",
      "",
      "  Trust this folder? Codex can read, edit, and run files here.",
      "",
      "› 1. Trust and continue",
      "  2. Back to Agent Command Center",
      "",
      "  enter continue · esc back · ^c quit",
    ].join("\n");
    r.screen(trustScreen);
    // Direct non-dumpable Codex terminal: hc reports foreground=null with root pid, and startup/trust under keyed records.
    r.event({
      terminals: [{
        address: "t5",
        state: "live",
        pid: 4242,
        argv: ["codex"],
        foreground: null,
        status: null,
        records: { "startup/trust": { app: "codex", kind: "permission", state: "blocked" } },
      }],
    });
    const info = await r.adapter.start(null, r.host);
    assert.equal(info.streaming, true);
    await until("Folder access ask opened", () => r.events.some((e) => e.type === "ask" && e.ask.title === "Folder access"));
    const ask = (r.events.find((e) => e.type === "ask") as any).ask;
    assert.equal(ask.kind, "permission");
    assert.deepEqual(ask.choices.map((c: any) => [c.label, c.kind]), [
      ["Trust and continue", "allow"],
      ["Back to Agent Command Center", "deny"],
    ]);

    // Answering Trust and continue presses enter, and clearing keyed records settles the run.
    r.adapter.answer(ask.id, { choice: ask.choices[0].id });
    await until("enter sent", () => r.calls().some((c) => c[0] === "keys" && c.at(-1) === "enter"));
    r.screen("› Ask Codex to do anything\n  GPT-6-Astra xhigh fast · /proj");
    r.event({ method: "event", params: { type: "status", terminal: "t5", data: { status: null, records: {} } } });
    r.event({ method: "event", params: { type: "status", terminal: "t5", data: { status: { app: "codex", state: "idle" }, records: {} } } });
    await until("settled", () => r.events.some((e) => e.type === "run_settled"));

    // A keyed blocked record cleared externally in the TUI emits ask_closed.
    r.screen(trustScreen);
    r.event({ method: "event", params: { type: "status", terminal: "t5", data: { status: { app: "codex", state: "idle" }, records: { "startup/trust": { app: "codex", kind: "permission", state: "blocked" } } } } });
    await until("second Folder access ask opened", () => r.events.filter((e) => e.type === "ask").length === 2);
    const ask2 = (r.events.filter((e) => e.type === "ask")[1] as any).ask;
    r.event({ method: "event", params: { type: "status", terminal: "t5", data: { status: { app: "codex", state: "idle" }, records: {} } } });
    await until("ask closed", () => r.events.some((e) => e.type === "ask_closed" && e.id === ask2.id));

    // Prompting still succeeds via root pid fallback even when hc emits another foreground: null update.
    r.event({ method: "event", params: { type: "foreground", terminal: "t5", data: {} } });
    await r.adapter.prompt({ id: "u-after-trust", text: "hello", images: [], mode: "auto", busy: false });
    assert.deepEqual(r.calls().at(-1), ["send", "--json", "t5", "hello"]);
  } finally {
    r.done();
  }
});

test("Codex 0.179 startup/hooks: surfaces Hooks need review card, handles all 3 choices, round-trips Review hooks, and guards /hooks overlay", async () => {
  const r = rig();
  try {
    const hooksPrompt = [
      "",
      "  Hooks need review",
      "  2 hooks are new or changed.",
      "  Hooks can run outside the sandbox after you trust them.",
      "",
      "",
      "› 1. Review hooks",
      "  2. Trust all and continue",
      "  3. Continue without trusting (hooks won't run)",
      "",
      "  enter confirm · esc skip",
    ].join("\n");
    const hooksOverlay = [
      "  Hooks",
      "  Lifecycle hooks from config and enabled plugins.",
      "",
      "  ⚠ 2 hooks need review before they can run.",
      "",
      "› PostToolUse           1           0           1           After a tool execute",
      "",
      "  t trust all · enter review · esc close",
    ].join("\n");
    const loadingPrompt = "  >_ OpenAI Codex (v0.179.0)\n     /proj\n\n› Ask Codex to do anything\n  ? for shortcuts";
    const livePrompt = "› Ask Codex to do anything\n  GPT-6-Sol default fast · /proj\n  ← for agents · ? for shortcuts";

    r.screen(hooksPrompt);
    r.event({
      terminals: [{
        address: "t5",
        state: "live",
        pid: 4242,
        argv: ["codex"],
        foreground: { pid: 4242, name: "fish", argv: ["fish", "codex", "--no-daemon"] },
        status: null,
        records: { "startup/hooks": { app: "codex", kind: "permission", state: "blocked" } },
      }],
    });
    const info = await r.adapter.start(null, r.host);
    assert.equal(info.streaming, true);
    await until("Hooks need review ask opened", () => r.events.some((e) => e.type === "ask" && e.ask.title === "Hooks need review"));
    const ask = (r.events.find((e) => e.type === "ask") as any).ask;
    assert.equal(ask.kind, "permission");
    assert.match(ask.message, /2 hooks are new or changed/);
    assert.deepEqual(ask.choices.map((c: any) => [c.label, c.kind, Boolean(c.openTerminal), c.takesReason]), [
      ["Review hooks", "allow", true, undefined],
      ["Trust all and continue", "allow_always", false, undefined],
      ["Continue without trusting (hooks won't run)", "deny", false, false],
    ]);

    // Sending while the Hooks need review card is open refuses with the card message (never typing into the prompt).
    await assert.rejects(r.adapter.prompt({ id: "u-blocked", text: "hi", images: [], mode: "auto", busy: false }), /answer its card/);

    // Choosing "Trust all and continue" sends down + enter (never bare enter).
    r.adapter.answer(ask.id, { choice: ask.choices[1].id });
    await until("down enter sent for trust all", () => r.calls().some((c) => c[0] === "keys" && c.slice(-2).join(" ") === "down enter"));
    r.screen(livePrompt);
    r.event({ method: "event", params: { type: "status", terminal: "t5", data: { status: { app: "codex", state: "idle" }, records: {} } } });
    await until("settled after trust all", () => r.events.some((e) => e.type === "run_settled"));

    // Second startup/hooks prompt: choosing "Continue without trusting" sends down, down, enter.
    await pause(800);
    r.events.length = 0;
    r.screen(hooksPrompt);
    r.event({ method: "event", params: { type: "status", terminal: "t5", data: { status: null, records: { "startup/hooks": { app: "codex", kind: "permission", state: "blocked" } } } } });
    await until("second hooks ask", () => r.events.some((e) => e.type === "ask"));
    const ask2 = (r.events.find((e) => e.type === "ask") as any).ask;
    const callsBeforeSkip = r.calls().length;
    r.adapter.answer(ask2.id, { choice: ask2.choices[2].id });
    await until("down down enter sent for skip", () => r.calls().slice(callsBeforeSkip).some((c) => c[0] === "keys" && c.slice(-3).join(" ") === "down down enter"));
    r.screen(livePrompt);
    r.event({ method: "event", params: { type: "status", terminal: "t5", data: { status: { app: "codex", state: "idle" }, records: {} } } });
    await until("settled after skip", () => r.events.some((e) => e.type === "run_settled"));

    // Third startup/hooks prompt: choosing "Review hooks" sends enter and waits through the transient loading screen
    // until the Hooks overlay opens, then returns { back: true } once it closes back to the live prompt.
    await pause(800);
    r.events.length = 0;
    r.screen(hooksPrompt);
    r.event({ method: "event", params: { type: "status", terminal: "t5", data: { status: null, records: { "startup/hooks": { app: "codex", kind: "permission", state: "blocked" } } } } });
    await until("third hooks ask", () => r.events.some((e) => e.type === "ask"));
    const ask3 = (r.events.find((e) => e.type === "ask") as any).ask;
    const callsBeforeReview = r.calls().length;
    r.adapter.answer(ask3.id, { choice: ask3.choices[0].id });
    const trip = r.adapter.awaitPrompt();
    let returned: { back: boolean } | null = null;
    void trip.then((res) => (returned = res));
    await until("enter sent for Review hooks", () => r.calls().slice(callsBeforeReview).some((c) => c[0] === "keys" && c.at(-1) === "enter"));

    // Transient loading composer before /hooks opens must NOT prematurely return to chat.
    r.screen(loadingPrompt);
    r.event({ method: "event", params: { type: "status", terminal: "t5", data: { status: { app: "codex", state: "idle" }, records: {} } } });
    await pause(1000);
    assert.equal(returned, null, "waits for Hooks overlay instead of returning on transient loading composer");

    // /hooks overlay opens while status is idle: sending a chat message is refused (never types 't' into the overlay!).
    r.screen(hooksOverlay);
    await pause(500);
    assert.equal(returned, null, "stays in terminal while Hooks overlay is open");
    const callsBeforeGuard = r.calls().length;
    await assert.rejects(r.adapter.prompt({ id: "u-during-hooks", text: "tell me what hooks ran", images: [], mode: "auto", busy: false }), /Hooks review screen open/);
    assert.equal(r.calls().length, callsBeforeGuard, "nothing sent while Hooks overlay is open");

    // Closing /hooks with Esc returns to the live prompt and finishes the round-trip back to chat.
    r.screen(livePrompt);
    await until("returned to chat after closing Hooks", () => returned !== null, 3000);
    assert.deepEqual(returned, { back: true });

    // Once back at the live prompt, sending works normally.
    await r.adapter.prompt({ id: "u-after-hooks", text: "continue", images: [], mode: "auto", busy: false });
    assert.deepEqual(r.calls().at(-1), ["send", "--json", "t5", "continue"]);
  } finally {
    r.done();
  }
});

test("an async answer succeeds when the reply above Codex's live prompt mentions Esc to close", async () => {
  const r = rig();
  try {
    const qid = JSON.stringify(["request_user_input_async", "call_wrapup", 0]);
    r.write(A, [
      ["session_meta", { id: A, cwd: "/proj", source: "cli" }],
      r.item({
        type: "AgentMessage",
        id: "call_wrapup",
        delivery: "async",
        content: [],
        questions: [{
          title: "Which route do you want?",
          options: ["Prepare and test a separate copy", "Guide me through the reports first"],
        }],
      }),
    ]);
    r.screen([
      "  My recommendation:",
      "",
      "  1. Press Esc to close Wrap Up. Leave every chat open.",
      "  2. Let me combine and test everything in a separate working copy.",
      "",
      "  Shall we proceed that way?",
      "",
      "",
      "› Ask Codex to do anything",
      "",
      "  GPT-6.3 Astra persistent fast · ~/proj · Analyze wrap-up system",
      "  ← for agents · ? for shortcuts                                  ∞ Persistent",
    ].join("\n"));
    r.event({ terminals: [{ address: "t5", state: "live", foreground: { pid: 4242, name: "codex", argv: ["codex"] }, status: { app: "codex", state: "done" } }] });
    await r.adapter.start(null, r.host);
    await r.adapter.history();
    r.adapter.answer("tv-async-call_wrapup", { answers: { [qid]: "Prepare and test a separate copy" } });
    await until("async answer sent", () => r.calls().some((c) => c[0] === "send"));
    assert.ok(!r.events.some((e) => e.type === "notice" && e.text.includes("another dialog open")));
    const send = r.calls().find((c) => c[0] === "send")!;
    assert.deepEqual(send.slice(0, 4), ["send", "--json", "--force", "t5"]);
    assert.deepEqual(JSON.parse(send[4]!.split("\n")[1]!), [{
      answer: "Prepare and test a separate copy",
      question: "Which route do you want?",
      questionItemId: qid,
    }]);
    await until("async question closed", () => r.events.some((e) => e.type === "ask_closed" && e.id === "tv-async-call_wrapup"));
  } finally {
    r.done();
  }
});
