// The terminal view (host/providers/claude/terminal.ts, mods/chat/faces.js):
// a chat that is the face of a Claude Code TUI in a terminal. Here against a
// fake `hc` (its event stream from a file the test appends to; sends logged),
// a stand-in process with Claude Code's registry entry, and a transcript that
// grows as the TUI would write it. No Herdr, no Claude Code.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ClaudeTerminalAdapter, bannerModel, effortSet, effortShown, modelIdOf, modelSet, readEffortSlider, readModelPicker } from "../../host/providers/claude/terminal.ts";
import { sessionPath } from "../../host/providers/claude/sessions.ts";
import { facesIn, unhide } from "../../host/panewatch.ts";
import type { NormalizedEvent } from "../../host/providers/types.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
process.env.HERDR_CHAT_SESSION_MS ??= "200"; // the registry read for a /clear in the terminal, sooner than the 1 s default
type Rec = Record<string, any>;

test("the two copies of faces.js (chat, new-chat) are the same file", () => {
  const a = readFileSync(join(ROOT, "herdr-app", "mods", "chat", "faces.js"), "utf8");
  const b = readFileSync(join(ROOT, "herdr-app", "mods", "new-chat", "faces.js"), "utf8");
  assert.equal(a, b);
});

test("the pane watch finds both faces, and shows a hidden terminal again", () => {
  const doc: any = { spaces: [{ id: "s1", tabs: [{ id: "tb1", root: { type: "row", children: [
    { id: "pT", type: "block", hidden: true, content: { terminal: "t3" } },
    { id: "pC", type: "block", content: { mod: "chat", props: { chat: "tv-1", attach: "t3" } } },
    { id: "pX", type: "block", content: { terminal: "t4" } },
  ] } }] }] };
  assert.deepEqual(facesIn(doc, "tv-1", "t3"), { view: { pane: "pC", hidden: false, tab: "tb1", alone: false }, term: { pane: "pT", hidden: true, tab: "tb1" } });
  assert.equal(unhide(doc, "pT"), true);
  assert.equal(doc.spaces[0].tabs[0].root.children[0].hidden, undefined);
  assert.equal(unhide(doc, "nope"), false);
  doc.spaces[0].tabs[0].root.children = [doc.spaces[0].tabs[0].root.children[1]];
  assert.deepEqual(facesIn(doc, "tv-1", "t3"), { view: { pane: "pC", hidden: false, tab: "tb1", alone: true }, term: null });
});

// ---- the adapter against a fake hc ----------------------------------------------------

const FAKE_HC = (dir: string) => `#!/usr/bin/env node
const fs = require("fs");
const dir = ${JSON.stringify(dir)};
const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "events") {
  // The snapshot and events the test appends, one JSON per line, as they come.
  let at = 0;
  const pump = () => {
    let s = "";
    try { s = fs.readFileSync(dir + "/events.jsonl", "utf8"); } catch {}
    if (s.length > at) { process.stdout.write(s.slice(at)); at = s.length; }
  };
  pump();
  setInterval(pump, 20);
} else if (cmd === "read") {
  // The screen the test wrote (Claude Code's dialogs are read from it); with cursor.json, the screen for where
  // its cursor is (one per row), which up and down move (left and right on a slider).
  // When --lines <N> is passed and scrollback.txt exists, return scrollback.txt (simulating terminal history).
  const wantsLines = rest.includes("--lines");
  let text = "";
  try {
    const c = JSON.parse(fs.readFileSync(dir + "/cursor.json", "utf8"));
    text = c.screens[c.at];
  } catch {
    if (wantsLines && fs.existsSync(dir + "/scrollback.txt")) {
      text = fs.readFileSync(dir + "/scrollback.txt", "utf8");
    } else {
      try { text = fs.readFileSync(dir + "/screen.txt", "utf8"); } catch {}
    }
  }
  process.stdout.write(JSON.stringify({ complete: true, how: "screen", text }) + "\\n");
} else {
  if (cmd === "keys" && fs.existsSync(dir + "/cursor.json")) {
    const c = JSON.parse(fs.readFileSync(dir + "/cursor.json", "utf8"));
    for (const k of rest) c.at = k === "down" || k === "right" ? Math.min(c.at + 1, c.screens.length - 1) : k === "up" || k === "left" ? Math.max(c.at - 1, 0) : c.at;
    // Esc closes the picker or slider: the screen under it shows again.
    if (rest.includes("esc")) fs.rmSync(dir + "/cursor.json");
    else fs.writeFileSync(dir + "/cursor.json", JSON.stringify(c));
  }
  fs.appendFileSync(dir + "/calls.jsonl", JSON.stringify([cmd, ...rest]) + "\\n");
  process.stdout.write("{}\\n");
}
`;

function rig() {
  const d = mkdtempSync(join(tmpdir(), "herdr-chat-tv-"));
  const cfg = join(d, "claude");
  const cwd = join(d, "proj");
  mkdirSync(join(cfg, "sessions"), { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const hc = join(d, "hc");
  writeFileSync(hc, FAKE_HC(d));
  chmodSync(hc, 0o755);
  writeFileSync(join(d, "events.jsonl"), "");
  // The stand-in for Claude Code: its config folder in its environment, as the adapter reads it.
  const tui = spawn("sleep", ["60"], { env: { ...process.env, CLAUDE_CONFIG_DIR: cfg }, stdio: "ignore" });
  const pid = tui.pid!;
  const register = (id: string) => writeFileSync(join(cfg, "sessions", `${pid}.json`), JSON.stringify({ pid, sessionId: id, cwd, status: "idle", kind: "interactive" }));
  const transcript = (id: string) => sessionPath(cwd, id, cfg);
  const write = (id: string, recs: Rec[]) => {
    mkdirSync(dirname(transcript(id)), { recursive: true });
    appendFileSync(transcript(id), recs.map((r) => JSON.stringify(r) + "\n").join(""));
  };
  const event = (m: Rec) => appendFileSync(join(d, "events.jsonl"), JSON.stringify(m) + "\n");
  const status = (state: string | null) => event({ method: "event", params: { type: "status", terminal: "t9", data: { status: state ? { app: "claude", state } : null } } });
  const calls = () => (existsSync(join(d, "calls.jsonl")) ? readFileSync(join(d, "calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  const events: NormalizedEvent[] = [];
  const logs: string[] = [];
  const host = { emit: (ev: NormalizedEvent) => events.push(ev), log: (m: string) => logs.push(m), running: false, working: false };
  const adapter = new ClaudeTerminalAdapter({ cwd, command: "claude", args: [], log: (m) => logs.push(m), terminal: "t9", hc, sentDir: join(d, "sent") });
  const done = () => {
    adapter.kill();
    tui.kill();
    rmSync(d, { recursive: true, force: true });
  };
  return { d, cwd, pid, register, transcript, write, event, status, calls, events, logs, host, adapter, done };
}

const until = async (what: string, f: () => boolean, ms = 3000) => {
  for (const t0 = Date.now(); !f(); await new Promise((r) => setTimeout(r, 20))) if (Date.now() - t0 > ms) throw new Error(`timed out: ${what}`);
};

let n = 0;
const rec = (o: Rec, parent: string | null = null): Rec => ({ parentUuid: parent, uuid: `r${++n}`, timestamp: new Date(1_800_000_000_000 + n * 1000).toISOString(), ...o });
const prompt = (text: string, parent: string | null = null) => rec({ type: "user", message: { role: "user", content: text } }, parent);
const answer = (id: string, text: string, parent: string | null, stop: string | null = "end_turn") =>
  rec({ type: "assistant", message: { id, model: "claude-opus-5-5", role: "assistant", content: [{ type: "text", text }], stop_reason: stop, usage: { input_tokens: 1200, output_tokens: 30 } } }, parent);

test("a session resumed from another folder than it was started in: its history and what it writes next, from the folder that has it", async () => {
  const r = rig();
  try {
    // Claude Code's registry names the folder it runs in now; the transcript stays in the first folder's project.
    const S1 = "11111111-1111-4111-8111-111111111111";
    const S2 = "22222222-2222-4222-8222-222222222222";
    const started = sessionPath(join(r.d, "home"), S1, join(r.d, "claude"));
    mkdirSync(dirname(started), { recursive: true });
    mkdirSync(dirname(r.transcript(S1)), { recursive: true }); // Claude Code makes this one's project folder too (its memory)
    const p1 = prompt("What does upload.ts do?");
    const a1 = answer("m1", "It uploads a file.", p1.uuid);
    writeFileSync(started, [p1, a1].map((x) => JSON.stringify(x) + "\n").join(""));
    r.register(S1);
    r.event({ terminals: [{ address: "t9", state: "live", foreground: { pid: r.pid, name: "claude", argv: ["claude"] }, status: { app: "claude", state: "idle" } }] });
    await r.adapter.start(null, r.host);
    assert.equal((r.events.find((e) => e.type === "session") as any).file, started);
    assert.deepEqual((await r.adapter.history()).filter((e) => e.type === "user_message").map((e: any) => e.text), ["What does upload.ts do?"]);

    r.events.length = 0;
    const p2 = prompt("And log each one", a1.uuid);
    appendFileSync(started, [p2, answer("m2", "Logged.", p2.uuid)].map((x) => JSON.stringify(x) + "\n").join(""));
    await until("the next message", () => r.events.some((e) => e.type === "user_message"));
    assert.equal((r.events.find((e) => e.type === "user_message") as any).text, "And log each one");

    // A new session there, nothing written yet: expected in the folder it runs in, and read once it's there.
    r.events.length = 0;
    r.register(S2);
    await until("the new session", () => r.events.some((e) => e.type === "session"));
    assert.equal((r.events.find((e) => e.type === "session") as any).file, r.transcript(S2));
    assert.deepEqual(await r.adapter.history(), []);
    r.write(S2, [prompt("start again")]);
    await until("its first message", () => r.events.some((e) => e.type === "user_message" && e.text === "start again"));
  } finally {
    r.done();
  }
});

test("the view: the TUI's session as history, a message typed into the terminal, the run with the terminal's status, and a /clear there followed", async () => {
  const r = rig();
  try {
    const S1 = "11111111-1111-4111-8111-111111111111";
    const S2 = "22222222-2222-4222-8222-222222222222";
    r.register(S1);
    const p1 = prompt("What does upload.ts do?");
    const a1 = answer("m1", "It uploads a file.", p1.uuid);
    r.write(S1, [p1, a1]);
    r.event({ terminals: [{ address: "t9", state: "live", foreground: { pid: r.pid, name: "claude", argv: ["claude"] }, status: { app: "claude", state: "idle" } }] });

    const info = await r.adapter.start(null, r.host);
    assert.deepEqual(info, { streaming: false, hasHistory: true });
    const sess = r.events.find((e) => e.type === "session") as any;
    assert.equal(sess.file, r.transcript(S1));
    assert.equal(sess.reload, undefined, "the first session isn't a reload");
    const hist = await r.adapter.history();
    assert.deepEqual(hist.filter((e) => e.type === "user_message").map((e: any) => e.text), ["What does upload.ts do?"]);
    assert.ok(r.events.some((e) => e.type === "model" && (e as any).model.id === "claude-opus-5-5"));

    // A send: typed into the terminal (hc send), its echo in the transcript confirms it.
    r.events.length = 0;
    const d = await r.adapter.prompt({ id: "u-1", text: "Add a retry", images: [], mode: "steer", busy: false });
    assert.equal(d.disposition, "started");
    assert.deepEqual(r.calls().at(-1), ["send", "--json", "t9", "Add a retry"]);
    r.status("working");
    await until("run_started", () => r.events.some((e) => e.type === "run_started"));
    const p2 = prompt("Add a retry", a1.uuid);
    const a2 = answer("m2", "Done: three retries.", p2.uuid, null);
    r.write(S1, [p2, a2]);
    await until("the echo", () => r.events.some((e) => e.type === "user_message"));
    const echo = r.events.find((e) => e.type === "user_message") as any;
    assert.equal(echo.clientId, "u-1");
    assert.equal(echo.source, undefined, "an echo (a source would make it a message of its own)");
    r.status("done");
    await until("run_settled", () => r.events.some((e) => e.type === "run_settled"));
    const types = r.events.map((e) => e.type);
    assert.ok(types.indexOf("assistant_end") < types.indexOf("run_settled"), "the open message closes before the run settles");

    // A message typed in the terminal itself: shown as the person's (external), a run of its own.
    r.events.length = 0;
    const p3 = prompt("And log each one", a2.uuid);
    const a3 = answer("m3", "Logged.", p3.uuid);
    r.write(S1, [p3, a3]);
    await until("the external message's run", () => r.events.some((e) => e.type === "run_settled"));
    assert.equal((r.events.find((e) => e.type === "user_message") as any).source, "external");

    // A long message from the chat goes in as a paste, and Claude Code writes it in <pasted_content> tags: still its
    // echo (not a second copy "from outside"), its text without the tags.
    r.events.length = 0;
    const spec = "Make it so:\n\n- retry three times\n- log each one";
    assert.equal((await r.adapter.prompt({ id: "u-3", text: spec, images: [], mode: "steer", busy: false })).disposition, "started");
    r.status("working");
    await until("the pasted message's run", () => r.events.some((e) => e.type === "run_started"));
    const pp = prompt(`\n\n<pasted_content id="f4fa">\n${spec}\n</pasted_content id="f4fa">\n`, a3.uuid);
    r.write(S1, [pp, answer("mp", "On it.", pp.uuid)]);
    await until("the pasted echo", () => r.events.some((e) => e.type === "user_message"));
    const pasted = r.events.filter((e) => e.type === "user_message") as any[];
    assert.deepEqual(pasted.map((m) => [m.text, m.source, m.clientId]), [[spec, undefined, "u-3"]]);
    r.status("done");
    await until("the pasted message's run settled", () => r.events.some((e) => e.type === "run_settled"));

    // A question on its screen: a send would answer it, so it's refused in words.
    r.status("blocked");
    await new Promise((res) => setTimeout(res, 150));
    await assert.rejects(r.adapter.prompt({ id: "u-9", text: "yes", images: [], mode: "steer", busy: true }), /asking something in its terminal/);
    r.status("idle");
    await new Promise((res) => setTimeout(res, 150));

    // A command is the TUI's: handled (no run of the chat's), still typed.
    assert.equal((await r.adapter.prompt({ id: "u-2", text: "/model", images: [], mode: "steer", busy: false })).disposition, "handled");
    assert.deepEqual(r.calls().at(-1), ["send", "--json", "t9", "/model"]);
    // Images: saved for Claude Code to read, @ mentions ahead of the words; the echo (mentions and all) confirms the message.
    const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    assert.equal((await r.adapter.prompt({ id: "u-5", text: "What is this?", images: [{ data: PNG, mimeType: "image/png" }], mode: "steer", busy: false })).disposition, "started");
    const typed = r.calls().at(-1)!.at(-1) as string;
    const m = /^@(\S+\/sent\/herdr-chat-[0-9a-f]{16}\.png) What is this\?$/.exec(typed);
    assert.ok(m, typed);
    assert.equal(readFileSync(m![1]!).toString("base64"), PNG);
    r.events.length = 0;
    const p5 = prompt(typed, a2.uuid);
    r.write(S1, [p5]);
    await until("the image message's echo", () => r.events.some((e) => e.type === "user_message"));
    const echo5 = r.events.find((e) => e.type === "user_message") as any;
    assert.equal(echo5.clientId, "u-5");
    assert.equal(echo5.text, "What is this?");
    assert.equal(echo5.images, 1);
    r.status("done");
    await until("its run settles", () => r.events.some((e) => e.type === "run_settled"));
    r.status("idle");
    await new Promise((res) => setTimeout(res, 150));
    // An image alone: the mentions and a space (the cursor out of the last mention).
    await r.adapter.prompt({ id: "u-6", text: "", images: [{ data: PNG, mimeType: "image/png" }], mode: "steer", busy: false });
    assert.match(r.calls().at(-1)!.at(-1) as string, /^@\S+\.png $/);
    await assert.rejects(r.adapter.prompt({ id: "u-7", text: "/model", images: [{ data: PNG, mimeType: "image/png" }], mode: "steer", busy: false }), /Images go with a message/);

    // A `!` command: Claude Code's bash mode runs it (its records come back as a Bash card); refused mid-run.
    assert.equal((await r.adapter.prompt({ id: "u-3", text: "! pnpm build", images: [], mode: "steer", busy: false })).disposition, "handled");
    assert.deepEqual(r.calls().at(-1), ["send", "--json", "t9", "!pnpm build"]);
    r.status("working");
    await new Promise((res) => setTimeout(res, 150));
    await assert.rejects(r.adapter.prompt({ id: "u-4", text: "!ls", images: [], mode: "steer", busy: true }), /working: run the command when it's done/);
    r.status("idle");
    await new Promise((res) => setTimeout(res, 150));

    // An agent's turn state on the stream isn't the terminal's end.
    r.event({ method: "event", params: { type: "turn", terminal: "t9", data: { state: "done", turn: 3 } } });
    await new Promise((res) => setTimeout(res, 150));
    assert.equal(r.adapter.alive, true, "a turn event leaves the terminal live");

    // Stop: the agent's stop key.
    r.adapter.abort();
    await until("interrupt", () => r.calls().some((c) => c[0] === "interrupt"));

    // /clear in the terminal: a new session in the registry, followed (its history replaces the timeline).
    r.events.length = 0;
    r.register(S2);
    await until("the new session", () => r.events.some((e) => e.type === "session"), 4000);
    const s2 = r.events.find((e) => e.type === "session") as any;
    assert.equal(s2.file, r.transcript(S2));
    assert.equal(s2.reload, true);
    const p4 = prompt("Fresh start");
    r.write(S2, [p4]);
    await new Promise((res) => setTimeout(res, 400));
    assert.ok(!r.events.some((e) => e.type === "user_message"), "the tail waits for the core's history read");
    assert.deepEqual((await r.adapter.history()).filter((e) => e.type === "user_message").map((e: any) => e.text), ["Fresh start"]);

    // Claude Code quits back to the shell: said once, sends refused.
    r.events.length = 0;
    rmSync(join(r.d, "claude", "sessions", `${r.pid}.json`));
    r.event({ method: "event", params: { type: "foreground", terminal: "t9", data: { pid: process.pid, name: "fish", argv: ["fish"], cwd: r.cwd } } });
    await until("the quit notice", () => r.events.some((e) => e.type === "notice"), 4000);
    await assert.rejects(r.adapter.prompt({ id: "u-3", text: "hi", images: [], mode: "steer", busy: false }), /isn't running in its terminal/);
    assert.equal(r.adapter.alive, true, "the terminal lives on: the view waits for Claude Code to start there again");
  } finally {
    r.done();
  }
});

test("the view: the effort and permission mode Claude Code runs with, from its records, as the chat's own state", async () => {
  const r = rig();
  try {
    const S1 = "33333333-3333-4333-8333-333333333333";
    r.register(S1);
    const p1: Rec = { ...prompt("What does upload.ts do?"), permissionMode: "auto" };
    const a1: Rec = { ...answer("m1", "It uploads a file.", p1.uuid), effort: "xhigh" };
    r.write(S1, [p1, a1]);
    r.event({ terminals: [{ address: "t9", state: "live", foreground: { pid: r.pid, name: "claude", argv: ["claude"] }, status: { app: "claude", state: "idle" } }] });
    await r.adapter.start(null, r.host);
    await r.adapter.history();
    const said = () => r.events.filter((e) => e.type === "thinking" || e.type === "permission_mode").map((e: any) => e.level ?? e.mode);
    assert.deepEqual(said(), ["auto", "xhigh"]);
    // the person switches mode in the TUI (Shift+Tab), then a reply at another effort; the same again says nothing
    r.events.length = 0;
    const sw = rec({ type: "permission-mode", permissionMode: "plan", sessionId: S1 }, a1.uuid);
    const p2: Rec = { ...prompt("Plan the retry", sw.uuid), permissionMode: "plan" };
    const a2: Rec = { ...answer("m2", "Here is the plan.", p2.uuid), effort: "medium" };
    const a3: Rec = { ...answer("m3", "And a note.", a2.uuid), effort: "medium" };
    r.write(S1, [sw, p2, a2, a3]);
    r.status("working");
    await until("the new settings", () => said().length >= 2);
    await new Promise((res) => setTimeout(res, 200));
    assert.deepEqual(said(), ["plan", "medium"]);
  } finally {
    r.done();
  }
});

test("the view: the terminal's program exits: said once, the view's agent is gone", async () => {
  const r = rig();
  try {
    r.register("33333333-3333-4333-8333-333333333333");
    r.event({ terminals: [{ address: "t9", state: "live", foreground: { pid: r.pid, name: "claude", argv: ["claude"] }, status: null }] });
    await r.adapter.start(null, r.host);
    r.event({ method: "event", params: { type: "finished", terminal: "t9", data: { exit_code: 0, reason: "exited", signal: null } } });
    await until("the end", () => !r.adapter.alive);
    assert.equal(r.events.filter((e) => e.type === "notice").length, 1);
  } finally {
    r.done();
  }
});

test("the view: a terminal that has ended can't be a chat", async () => {
  const r = rig();
  try {
    r.event({ terminals: [{ address: "t9", state: "finished", foreground: null, status: null }] });
    await assert.rejects(r.adapter.start(null, r.host), /has ended/);
  } finally {
    r.done();
  }
});

test("the view: a message typed while the agent works waits in the steering lane, then shows where it went in; its background work on the strip", async () => {
  const r = rig();
  try {
    const S1 = "33333333-3333-4333-8333-333333333333";
    r.register(S1);
    const p1 = prompt("Run the made-up suite");
    r.write(S1, [p1]);
    r.event({ terminals: [{ address: "t9", state: "live", foreground: { pid: r.pid, name: "claude", argv: ["claude"] }, status: { app: "claude", state: "working" } }] });
    await r.adapter.start(null, r.host);
    await r.adapter.history();
    const call = rec({ type: "assistant", message: { id: "m1", model: "claude-opus-5-5", role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "make test" } }], stop_reason: "tool_use", usage: { input_tokens: 10, output_tokens: 5 } } }, p1.uuid);
    const op = (operation: string, content: string) => ({ type: "queue-operation", operation, timestamp: new Date().toISOString(), sessionId: S1, content });
    // Typed into the TUI itself, then sent from the chat while it works (the TUI queues both).
    r.write(S1, [call, op("enqueue", "Also check the lint")]);
    const lane = () => r.events.filter((e) => e.type === "queue_changed").at(-1) as any;
    await until("the typed message in the lane", () => lane()?.steering.length === 1);
    assert.deepEqual(lane().steering, ["Also check the lint"]);
    assert.equal((await r.adapter.prompt({ id: "u-q", text: "And the docs", images: [], mode: "steer", busy: true })).disposition, "queued");
    r.write(S1, [op("enqueue", '<event kind="repl-eval">made up</event>'), op("enqueue", "And the docs")]);
    await until("the sent message in the lane", () => lane()?.steering.length === 2);
    assert.deepEqual([lane().steering, lane().steeringIds], [["Also check the lint", "And the docs"], [null, "u-q"]]);
    // Handed to the agent mid-turn: attachment records, never user records.
    const res = rec({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }] } }, call.uuid);
    const qa = rec({ type: "attachment", attachment: { type: "queued_command", prompt: "Also check the lint", commandMode: "prompt", origin: { kind: "human" } } }, res.uuid);
    const qb = rec({ type: "attachment", attachment: { type: "queued_command", prompt: "And the docs", commandMode: "prompt", origin: { kind: "human" } } }, qa.uuid);
    r.write(S1, [res, op("remove", "Also check the lint"), op("remove", "And the docs"), qa, qb]);
    await until("both messages", () => r.events.filter((e) => e.type === "user_message").length === 2);
    const msgs = r.events.filter((e) => e.type === "user_message") as any[];
    assert.deepEqual(msgs.map((m) => [m.text, m.source, m.clientId]), [["Also check the lint", "external", undefined], ["And the docs", undefined, "u-q"]]);
    assert.deepEqual(lane().steering, []);

    // A background agent the session started: on the strip, live.
    const sub = join(r.transcript(S1).replace(/\.jsonl$/, ""), "subagents");
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, "agent-ab12.meta.json"), JSON.stringify({ agentType: "Explore", description: "Map the made-up repo", requestShape: "background" }));
    writeFileSync(join(sub, "agent-ab12.jsonl"), JSON.stringify({ type: "user", isSidechain: true, timestamp: new Date().toISOString(), message: { role: "user", content: "a made-up task" } }) + "\n");
    const bg = () => r.events.filter((e) => e.type === "background").at(-1) as any;
    await until("the background agent", () => bg()?.background?.tasks?.length === 1, 4000);
    assert.deepEqual(((t) => [t.kind, t.name, t.title, t.state])(bg().background.tasks[0]), ["agent", "Explore", "Map the made-up repo", "running"]);
    writeFileSync(join(sub, "agent-ab12.meta.json"), JSON.stringify({ agentType: "Explore", description: "Map the made-up repo", requestShape: "background", finished: true }));
    await until("its end", () => bg()?.background?.tasks?.[0]?.state === "done", 4000);

    // The run settles: nothing waits in the lane.
    r.write(S1, [op("enqueue", "one more")]);
    await until("one more in the lane", () => lane()?.steering.length === 1);
    assert.equal(r.adapter.canSendQueuedNow(), true);
    // Send now: falls back to `ctrl+x ctrl+s` without a screen hint, or uses the screen's chord when shown.
    assert.equal(await r.adapter.sendQueuedNow(), true);
    assert.deepEqual(r.calls().at(-1), ["keys", "--json", "t9", "ctrl+x", "ctrl+s"]);
    writeFileSync(join(r.d, "screen.txt"), "● Running…\n  ⎿  Queued · ctrl+enter send now\n────\n❯ \n");
    assert.equal(await r.adapter.sendQueuedNow(), true);
    assert.deepEqual(r.calls().at(-1), ["keys", "--json", "t9", "ctrl+enter"]);
    // While blocked on a dialog, send-now is unavailable.
    r.status("blocked");
    await until("blocked hides send-now", () => !r.adapter.canSendQueuedNow());
    await assert.rejects(r.adapter.sendQueuedNow(), /asking something/);
    r.status("idle");
    await until("the lane empties as the run settles", () => r.events.some((e) => e.type === "run_settled") && lane()?.steering.length === 0);
    assert.equal(await r.adapter.sendQueuedNow(), false);
  } finally {
    r.done();
  }
});

test("Claude Code's dialogs: a card while it waits, the card's answer pressed as keys, the card gone when it moves on", async () => {
  const { SCREENS } = await import("./screen.test.ts");
  const r = rig();
  const screen = (s: string) => writeFileSync(join(r.d, "screen.txt"), s);
  const asks = () => r.events.filter((e) => e.type === "ask").map((e: any) => e.ask);
  const keys = () => r.calls().filter((c) => c[0] === "keys" || (c[0] === "send" && c.includes("--force")));
  process.env.HERDR_CHAT_ASK_MS = "40";
  try {
    const S1 = "11111111-1111-4111-8111-111111111111";
    r.register(S1);
    r.write(S1, [prompt("Clean up")]);
    r.event({ terminals: [{ address: "t9", state: "live", foreground: { pid: r.pid, name: "claude", argv: ["claude"] }, status: { app: "claude", state: "working" } }] });
    await r.adapter.start(null, r.host);
    await r.adapter.history();

    // A command's permission: a card with the rows as choices.
    screen(SCREENS.bash);
    r.status("blocked");
    await until("the permission card", () => asks().length === 1);
    const perm = asks()[0];
    assert.equal(perm.kind, "permission");
    assert.equal(perm.title, "Bash command");
    assert.match(perm.message, /```\nrm -rf build\/\n```/);
    assert.deepEqual(perm.choices.map((c: any) => [c.label, c.kind]), [
      ["Yes", "allow"], ["Yes, and always allow access to /tmp/demo from this project", "allow_always"],
      ["Yes, and switch to auto mode", "other"], ["No", "deny"],
    ]);
    await assert.rejects(r.adapter.prompt({ id: "u-2", text: "hi", images: [], mode: "steer", busy: false }), /answer its card/);
    // "No" with a reason: Tab, then (once the screen shows the row takes text) the reason typed into it.
    r.adapter.answer(perm.id, { choice: perm.choices[3].id, message: "Keep build/" });
    await until("Tab on No", () => keys().length === 1);
    assert.deepEqual(keys(), [["keys", "--json", "t9", "down", "down", "down", "tab"]]);
    await new Promise((res) => setTimeout(res, 200));
    assert.equal(keys().length, 1, "nothing typed before the screen shows the row");
    screen(SCREENS.bash.replace(" ❯ 1. Yes", "   1. Yes").replace("   4. No", " ❯ 4. No, and tell Claude what to do differently"));
    await until("the reason typed", () => keys().length === 2);
    assert.deepEqual(keys()[1], ["send", "--json", "--force", "t9", "Keep build/"]);

    // The next dialog (the same screen stays a while: no second card for it until the answer settles).
    screen(SCREENS.one);
    await until("the question card", () => asks().length === 2);
    const q = asks()[1];
    assert.equal(q.kind, "questions");
    assert.deepEqual(q.questions, [{ id: "q", header: "Fruit", question: "Which fruit?", options: [{ label: "Apple", description: "Crisp and sweet" }, { label: "Pear" }], multiSelect: false, allowOther: true }]);
    r.adapter.answer(q.id, { answers: { q: "Pear" } });
    await until("Pear picked", () => keys().length === 3);
    assert.deepEqual(keys().at(-1), ["keys", "--json", "t9", "down", "enter"]);

    // A multiple choice with a typed answer, then its review, sent as the last answer goes. The screen
    // follows the keys as Claude Code's would; each step waits for it.
    screen(SCREENS.tabs);
    await until("the multiple choice card", () => asks().length === 3);
    const m = asks()[2];
    assert.equal(m.title, "Claude Code has 2 questions (2 of 2)");
    r.adapter.answer(m.id, { answers: { q: ["Home", "Contact", "Blog"] } });
    const rows = (lines: string[]) => SCREENS.tabs.replace(/  1\. \[✔\] Home\n❯ 2\. \[ \] About\n  3\. \[ \] Contact\n  4\. \[ \] Type something\n     Submit/, lines.join("\n"));
    await until("Contact ticked", () => keys().length === 4);
    assert.deepEqual(keys()[3], ["keys", "--json", "t9", "down", "enter"]); // Home already is, About stays off
    screen(rows(["  1. [✔] Home", "  2. [ ] About", "❯ 3. [✔] Contact", "  4. [ ] Type something", "     Submit"]));
    await until("to Type something", () => keys().length === 5);
    assert.deepEqual(keys()[4], ["keys", "--json", "t9", "down"]);
    screen(rows(["  1. [✔] Home", "  2. [ ] About", "  3. [✔] Contact", "❯ 4. [ ] Type something", "     Submit"]));
    await until("Blog typed", () => keys().length === 6);
    assert.deepEqual(keys()[5], ["send", "--json", "--force", "t9", "Blog"]);
    screen(rows(["  1. [✔] Home", "  2. [ ] About", "  3. [✔] Contact", "❯ 4. [ ] Blog", "     Submit"]));
    await until("its box ticked", () => keys().length === 7);
    assert.deepEqual(keys()[6], ["keys", "--json", "t9", "enter"]);
    screen(rows(["  1. [✔] Home", "  2. [ ] About", "  3. [✔] Contact", "❯ 4. [✔] Blog", "     Submit"]));
    await until("Submit", () => keys().length === 8);
    assert.deepEqual(keys()[7], ["keys", "--json", "t9", "down", "enter"]);
    screen(SCREENS.review);
    await until("the review sent", () => keys().some((k) => k.join(" ") === "keys --json t9 enter"));
    assert.equal(asks().length, 3, "no card for the review");

    // It moves on: the card goes.
    screen(SCREENS.plan);
    await until("the plan card", () => asks().length === 4);
    r.status("working");
    await until("its card closed", () => r.events.some((e) => e.type === "ask_closed" && (e as any).id === asks()[3].id));
  } finally {
    delete process.env.HERDR_CHAT_ASK_MS;
    r.done();
  }
});

test("a menu open while Claude Code is at rest (/model's \"Switch model?\"): its card, kept from done to idle, answered, gone with it", async () => {
  const { SCREENS } = await import("./screen.test.ts");
  const r = rig();
  const screen = (s: string) => writeFileSync(join(r.d, "screen.txt"), s);
  const asks = () => r.events.filter((e) => e.type === "ask").map((e: any) => e.ask);
  const closed = () => r.events.filter((e) => e.type === "ask_closed").length;
  const keys = () => r.calls().filter((c) => c[0] === "keys");
  process.env.HERDR_CHAT_ASK_MS = "40";
  process.env.HERDR_CHAT_REST_ASK_MS = "80";
  try {
    const S1 = "11111111-1111-4111-8111-111111111111";
    r.register(S1);
    r.write(S1, [prompt("Hi")]);
    screen(SCREENS.idle);
    r.event({ terminals: [{ address: "t9", state: "live", foreground: { pid: r.pid, name: "claude", argv: ["claude"] }, status: { app: "claude", state: "done" } }] });
    await r.adapter.start(null, r.host);
    await r.adapter.history();
    await new Promise((res) => setTimeout(res, 300));
    assert.equal(asks().length, 0, "nothing at the prompt");

    screen(SCREENS.switchModel);
    await until("the card", () => asks().length === 1);
    const a = asks()[0];
    assert.equal(a.title, "Switch model?");
    assert.deepEqual(a.choices.map((c: any) => [c.label, c.kind]), [["Yes, switch to Opus 5.6", "allow"], ["No, go back", "deny"]]);
    assert.ok(!r.events.some((e) => e.type === "run_started"), "no run");
    await assert.rejects(r.adapter.prompt({ id: "u-1", text: "hi", images: [], mode: "steer", busy: false }), /answer its card/);
    r.status("idle");
    await new Promise((res) => setTimeout(res, 300));
    assert.deepEqual([asks().length, closed()], [1, 0], "the same card");

    r.adapter.answer(a.id, { choice: a.choices[1].id });
    await until("No pressed", () => keys().length === 1);
    assert.deepEqual(keys()[0], ["keys", "--json", "t9", "down", "enter"]);
    screen(SCREENS.idle);
    await new Promise((res) => setTimeout(res, 1000));
    assert.equal(asks().length, 1);

    // Answered in the terminal instead: the card goes.
    screen(SCREENS.switchModel);
    await until("the card again", () => asks().length === 2);
    screen(SCREENS.idle);
    await until("the card gone", () => closed() === 1);
  } finally {
    delete process.env.HERDR_CHAT_ASK_MS;
    delete process.env.HERDR_CHAT_REST_ASK_MS;
    r.done();
  }
});

/** A rig with Claude Code waiting on a question whose options have previews. */
async function previewRig() {
  const { BOX, LEFT, REPLY, previewScreen } = await import("./screen.test.ts");
  const r = rig();
  const asks = () => r.events.filter((e) => e.type === "ask").map((e: any) => e.ask);
  const keys = () => r.calls().filter((c) => c[0] === "keys");
  const S1 = "11111111-1111-4111-8111-111111111111";
  r.register(S1);
  r.write(S1, [prompt("Push it")]);
  r.event({ terminals: [{ address: "t9", state: "live", foreground: { pid: r.pid, name: "claude", argv: ["claude"] }, status: { app: "claude", state: "working" } }] });
  await r.adapter.start(null, r.host);
  await r.adapter.history();
  // The screen with the cursor on option i: its preview in the box.
  const BOXES = [REPLY, ["Leave the threads as they are."], ["Only the P1 fix, nothing pushed."]];
  const at = (i: number) => previewScreen(LEFT.map((l) => l.replace(/^[❯ ] (\d)\./, (_m, n) => `${Number(n) === i + 1 ? "❯" : " "} ${n}.`)), BOX(BOXES[i]!));
  return { r, asks, keys, at, BOXES };
}

test("a question with previews: the card has every option's, read by stepping the cursor, which goes back", async () => {
  const { r, asks, keys, at, BOXES } = await previewRig();
  process.env.HERDR_CHAT_ASK_MS = "40";
  try {
    writeFileSync(join(r.d, "cursor.json"), JSON.stringify({ at: 0, screens: [0, 1, 2].map(at) }));
    r.status("blocked");
    await until("the question card", () => asks().length === 1);
    const q = asks()[0];
    assert.deepEqual(q.questions[0].options.map((o: any) => [o.label, o.preview]), [
      ["Push and reply (Recommended)", BOXES[0]!.join("\n")],
      ["Push only", BOXES[1]![0]],
      ["P1 fix only", BOXES[2]![0]],
    ]);
    assert.deepEqual(keys().map((k) => k.slice(3)), [["down"], ["down"], ["up", "up"]], "one step at a time, then back");
    assert.equal(JSON.parse(readFileSync(join(r.d, "cursor.json"), "utf8")).at, 0, "the cursor where it was");
    // Shown again (the dialog stays a while after an answer), it keeps them without stepping again.
    await new Promise((res) => setTimeout(res, 200));
    assert.equal(keys().length, 3, "read once per dialog");
    r.adapter.answer(q.id, { answers: { q: "P1 fix only" } });
    await until("P1 fix only picked", () => keys().length === 4);
    assert.deepEqual(keys()[3]!.slice(3), ["down", "down", "enter"]);
  } finally {
    delete process.env.HERDR_CHAT_ASK_MS;
    r.done();
  }
});

test("a question with previews: the cursor won't move, so the card shows the one on screen", async () => {
  const { r, asks, at, BOXES } = await previewRig();
  process.env.HERDR_CHAT_ASK_MS = "40";
  try {
    writeFileSync(join(r.d, "screen.txt"), at(0)); // keys change nothing
    r.status("blocked");
    await until("the question card", () => asks().length === 1, 6000);
    assert.deepEqual(asks()[0].questions[0].options.map((o: any) => o.preview ?? null), [BOXES[0]!.join("\n"), null, null]);
    assert.ok(r.logs.some((l) => /previews: 1 of 3 read/.test(l)));
  } finally {
    delete process.env.HERDR_CHAT_ASK_MS;
    r.done();
  }
});

test("Claude Code 2.1.340 AskUserQuestion dialogs: multi-select Next tab with custom text, single-select tab, and auto-submitted Submit review tab", async () => {
  const r = rig();
  const screen = (s: string) => writeFileSync(join(r.d, "screen.txt"), s);
  const asks = () => r.events.filter((e) => e.type === "ask").map((e: any) => e.ask);
  const keys = () => r.calls().filter((c) => c[0] === "keys" || (c[0] === "send" && c.includes("--force")));
  process.env.HERDR_CHAT_ASK_MS = "40";
  const RULE = "─".repeat(78);
  const tab1 = (lines: string[], hint = "  ↑/↓ to navigate · ←/→ to switch · Space to toggle · Esc to cancel") => [
    RULE,
    "  Ask  Features   Theme   Submit",
    "",
    "  Which features?",
    "",
    ...lines,
    "",
    hint,
  ].join("\n");
  try {
    const S1 = "11111111-1111-4111-8111-111111111111";
    r.register(S1);
    r.write(S1, [prompt("Configure it")]);
    r.event({ terminals: [{ address: "t9", state: "live", foreground: { pid: r.pid, name: "claude", argv: ["claude"] }, status: { app: "claude", state: "working" } }] });
    await r.adapter.start(null, r.host);
    await r.adapter.history();

    screen(tab1([
      "  ❯ 1. [ ] Logs",
      "           Structured logs",
      "    2. [ ] Caching",
      "           Response cache",
      "    3. [ ] Type something else",
      "       Next",
    ]));
    r.status("blocked");
    await until("the 2.1.340 multi-select card", () => asks().length === 1);
    const m = asks()[0];
    assert.equal(m.title, "Claude Code has 2 questions (1 of 2)");
    assert.deepEqual(m.questions, [{
      id: "q",
      question: "Which features?",
      options: [
        { label: "Logs", description: "Structured logs" },
        { label: "Caching", description: "Response cache" },
      ],
      multiSelect: true,
      allowOther: true,
    }]);

    r.adapter.answer(m.id, { answers: { q: ["Logs", "Metrics"] } });
    await until("Logs ticked", () => keys().length === 1);
    assert.deepEqual(keys()[0], ["keys", "--json", "t9", "enter"]);
    screen(tab1([
      "  ❯ 1. [✔] Logs",
      "           Structured logs",
      "    2. [ ] Caching",
      "           Response cache",
      "    3. [ ] Type something else",
      "       Next",
    ]));
    await until("moved to Type something else", () => keys().length === 2);
    assert.deepEqual(keys()[1], ["keys", "--json", "t9", "down", "down"]);
    screen(tab1([
      "    1. [✔] Logs",
      "           Structured logs",
      "    2. [ ] Caching",
      "           Response cache",
      "  ❯ 3. [ ] Type something else",
      "       Next",
    ], "  ↑/↓ to navigate · Enter to confirm · ctrl+g to edit in Vim · Esc to cancel"));
    await until("Metrics sent", () => keys().length === 3);
    assert.deepEqual(keys()[2], ["send", "--json", "--force", "t9", "Metrics"]);
    // In Claude Code 2.1.340, Enter on custom text ticks [✔] Metrics and moves ❯ down onto Next.
    screen(tab1([
      "    1. [✔] Logs",
      "           Structured logs",
      "    2. [ ] Caching",
      "           Response cache",
      "    3. [✔] Metrics",
      "  ❯    Next",
    ], "  ↑/↓ to navigate · Enter to confirm · Esc to cancel"));
    await until("Next pressed", () => keys().length === 4);
    assert.deepEqual(keys()[3], ["keys", "--json", "t9", "enter"]);

    // Tab 2 (last open question): answering it sets autoSubmit so 2.1.340's Submit tab auto-submits.
    screen([
      RULE,
      "  Ask  Features ✔   Theme   Submit",
      "",
      "  Which theme?",
      "",
      "  ❯ 1. Light",
      "       Bright palette",
      "    2. Dark",
      "       Low-glare palette",
      "    3. Type something else",
      "",
      "  ↑/↓ to navigate · ←/→ to switch · Enter to select · Esc to cancel",
    ].join("\n"));
    await until("the second tab card", () => asks().length === 2);
    assert.equal(asks()[1].title, "Claude Code has 2 questions (2 of 2)");
    r.adapter.answer(asks()[1].id, { answers: { q: "Dark" } });
    await until("Dark picked", () => keys().length === 5);
    assert.deepEqual(keys()[4], ["keys", "--json", "t9", "down", "enter"]);

    screen([
      RULE,
      "  Ask  Features ✔   Theme ✔   Submit",
      "",
      "  Features:  Logs, Metrics",
      "  Theme:     Dark",
      "",
      "  ❯ 1. Submit answers",
      "    2. Cancel",
      "",
      "  ↑/↓ to navigate · ←/→ to switch · Enter to select · Esc to cancel",
    ].join("\n"));
    await until("the 2.1.340 Submit review auto-submitted", () => keys().length === 6);
    assert.deepEqual(keys()[5], ["keys", "--json", "t9", "enter"]);
    assert.equal(asks().length, 2, "no extra card shown for the Submit review tab");
  } finally {
    delete process.env.HERDR_CHAT_ASK_MS;
    r.done();
  }
});

test("Claude Code 2.1.341: a typed answer to a single choice goes in once the cursor is on its row, whatever editor the hint names", async () => {
  const r = rig();
  const screen = (s: string) => writeFileSync(join(r.d, "screen.txt"), s);
  const asks = () => r.events.filter((e) => e.type === "ask").map((e: any) => e.ask);
  const keys = () => r.calls().filter((c) => c[0] === "keys" || (c[0] === "send" && c.includes("--force")));
  process.env.HERDR_CHAT_ASK_MS = "40";
  const RULE = "─".repeat(78);
  const dialog = (cursorOn: number, hint: string) => [
    RULE,
    "  Ask · Name",
    "",
    "  Which name should we use?",
    ...["Alpha", "Beta", "Gamma", "Type something else"].map((label, i) => `  ${i === cursorOn ? "❯" : " "} ${i + 1}. ${label}`),
    "",
    hint,
  ].join("\n");
  try {
    const S1 = "11111111-1111-4111-8111-111111111111";
    r.register(S1);
    r.write(S1, [prompt("Name it")]);
    r.event({ terminals: [{ address: "t9", state: "live", foreground: { pid: r.pid, name: "claude", argv: ["claude"] }, status: { app: "claude", state: "working" } }] });
    await r.adapter.start(null, r.host);
    await r.adapter.history();

    screen(dialog(0, "  ↑/↓ to navigate · enter to select · esc to cancel"));
    r.status("blocked");
    await until("the question card", () => asks().length === 1);
    assert.equal(asks()[0].questions[0].allowOther, true);

    r.adapter.answer(asks()[0].id, { answers: { q: "Inapse Hyprflip" } });
    await until("moved to Type something else", () => keys().length === 1);
    assert.deepEqual(keys()[0], ["keys", "--json", "t9", "down", "down", "down"]);
    // On the row that takes text, 2.1.341's hint names $EDITOR: the host waited for "Vim" and gave up.
    screen(dialog(3, "  ↑/↓ to navigate · enter to submit · ctrl+g to edit in Omarchy-launch-editor · esc to cancel"));
    await until("the answer typed", () => keys().length === 2);
    assert.deepEqual(keys()[1], ["send", "--json", "--force", "t9", "Inapse Hyprflip"]);
    assert.equal(r.events.some((e: any) => e.type === "notice" && /didn't take the keys/.test(e.text ?? "")), false);
  } finally {
    delete process.env.HERDR_CHAT_ASK_MS;
    r.done();
  }
});

test("the model's name both ways, Claude Code's banner, and /model's answer in the transcript", () => {
  assert.equal(modelIdOf("Opus 5.5"), "claude-opus-5-5");
  assert.equal(modelIdOf("Sonnet 5.5 (1M context)"), "claude-sonnet-5-5[1m]");
  assert.equal(modelIdOf("Haiku 5"), "claude-haiku-5");
  assert.equal(modelIdOf("claude-fable-5-2"), "claude-fable-5-2");
  assert.equal(modelIdOf("Default (recommended)"), null);
  const banner = [" ▐▛███▛█   Claude Code v2.1.348", "▝▜██████▀  Opus 5.5 with xhigh effort · Claude Ultra", " ▝▝   ▝▝   ~/code/kaze", "", "❯ "].join("\n");
  assert.deepEqual(bannerModel(banner), { id: "claude-opus-5-5", effort: "xhigh" });
  assert.deepEqual(bannerModel(" ▐▛███▛█   Claude Code v2.1.348\n▝▜██████▀  Sonnet 5.5 · API Usage Billing\n"), { id: "claude-sonnet-5-5", effort: null });
  assert.equal(bannerModel("$ claude\n"), null);
  assert.equal(modelSet("<local-command-stdout>Set model to `Sonnet 5.5`</local-command-stdout>"), "claude-sonnet-5-5");
  assert.equal(modelSet("Kept model as `Opus 5.5`"), "claude-opus-5-5");
  assert.equal(modelSet("<local-command-stdout>Set model to `Opus 5.5` and saved as your default for new sessions</local-command-stdout>"), "claude-opus-5-5");
  assert.equal(modelSet("Set model to Sonnet 5.5 and saved as your default for new sessions"), "claude-sonnet-5-5");
  assert.equal(modelSet("Set model to Default (Opus 5.5)"), "claude-opus-5-5");
  // 2.1.357 marks the default model after its name.
  assert.equal(modelSet("<local-command-stdout>Set model to `Opus 5.6 (default)` and saved as your default for new sessions</local-command-stdout>"), "claude-opus-5-6");
  assert.equal(modelSet("Kept model as `Sonnet 5.5 (1M context) (default)`"), "claude-sonnet-5-5[1m]");
  assert.equal(modelSet("Model 'gpt' not found"), null);
});

// Claude Code 2.1.348's /model picker, its cursor on row `at`; without `s`, a Claude Code that can't pick for this session only.
const MODEL_ROWS = [
  "Default (recommended)  Opus 5.5 · For complex work and everyday tasks",
  "Opus ✔                 Opus 5.5 · For complex work and everyday tasks",
  "Fable                  Fable 5.2 · For your toughest challenges",
  "Sonnet                 Sonnet 5.5 · Most efficient for simpler tasks",
  "Haiku                  Haiku 5.5 · Fastest for quick answers",
];
const modelPicker = (at: number, sessionOnly = true) => [
  "❯ /model",
  "▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔",
  "  Select model",
  "  Your pick is the default for new sessions. For other models, use --model.",
  ...MODEL_ROWS.map((row, i) => `  ${i === at ? "❯" : " "} ${i + 1}. ${row}`),
  "  ◉ xHigh effort ←/→ to adjust",
  "  Use /fast to turn on fast mode (Opus 5.5).",
  sessionOnly ? "  ↑/↓ to navigate · s to use this session only · enter to save · esc to cancel" : "  ↑/↓ to navigate · enter to save · esc to cancel",
].join("\n");

test("Claude Code's /model picker read off the screen, and the effort beside its prompt", () => {
  const p = readModelPicker(modelPicker(1))!;
  assert.equal(p.sessionOnly, true);
  assert.deepEqual(p.rows.map((r) => [r.alias, r.label, r.model, r.cursor]), [
    ["default", "Default (recommended)", "Opus 5.5", false], ["opus", "Opus", "Opus 5.5", true], ["fable", "Fable", "Fable 5.2", false],
    ["sonnet", "Sonnet", "Sonnet 5.5", false], ["haiku", "Haiku", "Haiku 5.5", false],
  ]);
  assert.equal(readModelPicker(modelPicker(3, false))!.sessionOnly, false);
  assert.equal(readModelPicker("❯ \n  Opus 5.5 · xhigh\n"), null);
  assert.equal(effortShown("            ◐ medium · /effort\n────\n❯ \n"), "medium");
  assert.equal(effortShown("  ◉ xHigh effort ←/→ to adjust\n"), null);
  assert.equal(modelSet("<local-command-stdout>Set model to `Sonnet 5.5` for this session only</local-command-stdout>"), "claude-sonnet-5-5");
  assert.equal(modelSet("Set model to Sonnet 5.5 for this session only"), "claude-sonnet-5-5");
});

// Claude Code 2.1.352's /effort slider, its marker over level `at`; `levels` for a model with fewer, and without `s`,
// a Claude Code that can't set an effort for this session only. Over max, which is never saved, Enter is the key.
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const effortSlider = (at: number, sessionOnly = true, levels = EFFORTS) => {
  const gaps = ["", "     ", "     ", "     ", "      "];
  const labels = levels.map((l, i) => gaps[i] + l).join("");
  const mid = levels.map((l, i) => labels.indexOf(l, i ? labels.indexOf(levels[i - 1]!) + levels[i - 1]!.length : 0) + Math.floor((l.length - 1) / 2));
  const bar = "─".repeat(labels.length).split("");
  bar[mid[at]!] = "▲";
  const pad = " ".repeat(24);
  const max = levels[at] === "max";
  return [
    "❯ /effort",
    "▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔",
    "  Effort",
    "",
    `${pad}Faster                             Smarter`,
    `${pad}${bar.join("")}      Ultracode  off`,
    `${pad}${labels}      tab to toggle`,
    "",
    max ? "   May use excessive tokens resulting in long response times or overthinking. Use sparingly for the hardest" : "                               ~2.5x the estimated cost of medium (the default)",
    max ? "   tasks. (~5.2x)" : "",
    !sessionOnly ? "  ←/→ to adjust · enter to save · esc to cancel"
      : max ? "  ←/→ to adjust · enter to use this session only · esc to cancel" : "  ←/→ to adjust · s to use this session only · enter to save · esc to cancel",
  ].join("\n");
};

test("Claude Code's /effort slider read off the screen, and its answer", () => {
  // As 2.1.352 draws it, the marker over xhigh.
  const drawn = [
    "  Effort",
    "",
    "                        Faster                             Smarter",
    "                        ──────────────────────────────▲───────────      Ultracode  off",
    "                        low     medium     high     xhigh      max      tab to toggle",
    "",
    "                               ~2.5x the estimated cost of medium (the default)",
    "",
    "  ←/→ to adjust · s to use this session only · enter to save · esc to cancel",
  ].join("\n");
  assert.deepEqual(readEffortSlider(drawn), { levels: EFFORTS, at: 3, sessionKey: "s" });
  assert.deepEqual(EFFORTS.map((_, i) => readEffortSlider(effortSlider(i))!.at), [0, 1, 2, 3, 4]);
  // Over max there is no `s`: Enter sets it for this session only. A Claude Code without either can only save.
  assert.deepEqual(EFFORTS.map((_, i) => readEffortSlider(effortSlider(i))!.sessionKey), ["s", "s", "s", "s", "enter"]);
  assert.equal(readEffortSlider(effortSlider(2, false))!.sessionKey, null);
  assert.deepEqual(readEffortSlider(effortSlider(2, true, ["low", "medium", "high", "max"])), { levels: ["low", "medium", "high", "max"], at: 2, sessionKey: "s" });
  // /model's picker has an effort line of its own, and the prompt its effort: neither is the slider.
  assert.equal(readEffortSlider(modelPicker(1)), null);
  assert.equal(readEffortSlider("            ◐ medium · /effort\n────\n❯ \n"), null);
  assert.equal(effortSet("<local-command-stdout>Set effort level to medium (this session only): Balanced approach with standard implementation and testing</local-command-stdout>"), "medium");
  assert.equal(effortSet("Set effort level to xhigh: Deeper reasoning"), "xhigh");
  assert.equal(effortSet("Cancelled"), null);
  assert.equal(effortSet("Set model to Sonnet 5.5 for this session only"), null);
});

test("the effort picked in the chat is for this session only (/effort's slider, its `s`), and one set in the TUI shows at once", async () => {
  process.env.HERDR_CHAT_BANNER_MS = "50";
  const r = rig();
  const levels = () => r.events.filter((e) => e.type === "thinking").map((e: any) => e.level);
  try {
    const S1 = "11111111-1111-4111-8111-111111111111";
    r.register(S1);
    r.event({ terminals: [{ address: "t9", state: "live", foreground: { pid: r.pid, name: "claude", argv: ["claude"] }, status: { app: "claude", state: "idle" } }] });
    await r.adapter.start(null, r.host);
    const prompt0 = [" ▐▛███▛█   Claude Code v2.1.352", "▝▜██████▀  Fable 5.2 with xhigh effort · Claude Ultra", " ▝▝   ▝▝   ~/proj", "", "❯ "].join("\n");
    const tip = "                 /buddy\n────\n❯ \n"; // the prompt's line shows a tip in the effort's place
    writeFileSync(join(r.d, "screen.txt"), prompt0);
    await until("the banner's effort", () => levels().length === 1);
    assert.deepEqual(levels(), ["xhigh"]);
    assert.deepEqual(r.adapter.capabilities.thinkingLevels, EFFORTS, "the chat's effort picker has Claude Code's levels");

    await r.adapter.setThinking("xhigh"); // the one it runs: nothing typed
    assert.equal(r.calls().length, 0);

    const cursorFile = join(r.d, "cursor.json");
    const openSlider = (at: number, sessionOnly = true, names = EFFORTS) => writeFileSync(cursorFile, JSON.stringify({ at, screens: names.map((_, i) => effortSlider(i, sessionOnly, names)) }));
    const closeSlider = (screen: string) => {
      rmSync(cursorFile, { force: true });
      writeFileSync(join(r.d, "screen.txt"), screen);
    };
    const called = (...c: string[]) => r.calls().some((x) => JSON.stringify(x) === JSON.stringify(c));
    const typed = (from = 0) => r.calls().slice(from).map((c) => c.slice(3).join(" "));
    const said = (content: string) => rec({ type: "user", message: { role: "user", content } });
    const out = (text: string) => rec({ type: "system", subtype: "local_command", content: `<local-command-stdout>${text}</local-command-stdout>` });
    /** A pick started: `/effort` typed, its slider not open yet. */
    const pick = async (level: string) => {
      const from = r.calls().length;
      const done = r.adapter.setThinking(level);
      void done.catch(() => {});
      await until("/effort typed", () => r.calls().length > from);
      return { from, done };
    };

    // A pick: /effort opens its slider, the marker steps left to medium, and `s` sets it for this session only.
    const set = r.adapter.setThinking("medium");
    await until("/effort typed", () => called("send", "--json", "t9", "/effort"));
    await assert.rejects(r.adapter.prompt({ id: "u-x", text: "hi", images: [], mode: "steer", busy: false }), /changing its model or effort/);
    openSlider(3);
    await until("s pressed", () => called("keys", "--json", "t9", "s"));
    assert.deepEqual(typed(), ["/effort", "left left", "s"]);
    closeSlider(tip); // the transcript's answer says it
    r.write(S1, [
      { ...said("<local-command-caveat>The command below was run directly in Claude Code, not sent to you as a request.</local-command-caveat>"), isMeta: true },
      said("<command-name>/effort</command-name>\n<command-message>effort</command-message>\n<command-args></command-args>"),
      said("<local-command-stdout>Set effort level to medium (this session only): Balanced approach with standard implementation and testing</local-command-stdout>"),
    ]);
    await set;
    assert.deepEqual(levels(), ["xhigh", "medium"]);

    // One the person sets in the TUI (its slider, or `/effort high` typed): its answer moves the chat's chip, before any reply.
    r.write(S1, [out("Set effort level to high: Comprehensive implementation with extensive testing")]);
    await until("the TUI's own effort", () => levels().at(-1) === "high");

    // Up to max, where the slider has no `s`: Enter sets it for this session only. No answer in the transcript yet:
    // the prompt's line says it.
    const up = await pick("max");
    openSlider(2);
    await until("enter pressed", () => typed(up.from).includes("enter"));
    assert.deepEqual(typed(up.from), ["/effort", "right right", "enter"]);
    closeSlider("            ◉ max · /effort\n────\n❯ \n");
    await up.done;
    assert.equal(levels().at(-1), "max");

    // That pick's answer lands late, while the next pick waits for its slider: it isn't the next one's.
    const down = await pick("high");
    r.write(S1, [out("Set effort level to max (this session only): Maximum capability with deepest reasoning")]);
    await new Promise((res) => setTimeout(res, 250));
    openSlider(4);
    await until("s pressed", () => typed(down.from).includes("s"));
    assert.deepEqual(typed(down.from), ["/effort", "left left", "s"]);
    closeSlider(tip);
    r.write(S1, [out("Set effort level to high (this session only): Comprehensive implementation with extensive testing")]);
    await down.done;
    assert.equal(levels().at(-1), "high");

    // A model with fewer levels: the chat's picker lists the slider's from then on, and Esc closes the slider, nothing set.
    const fewer = ["low", "medium", "high", "max"];
    const none = await pick("xhigh");
    openSlider(2, true, fewer);
    await assert.rejects(none.done, /effort levels for this model are low, medium, high, max/);
    assert.deepEqual(typed(none.from), ["/effort", "esc"]);
    assert.deepEqual((r.events.filter((e) => e.type === "capabilities").at(-1) as any).capabilities, { thinkingLevels: fewer });
    r.write(S1, [out("Cancelled")]);

    // A Claude Code whose slider has no `s`: Esc closes it, nothing saved.
    const old = await pick("low");
    openSlider(2, false, fewer);
    await assert.rejects(old.done, /can't set an effort for this session only/);
    assert.deepEqual(typed(old.from), ["/effort", "left left", "esc"]);
    r.write(S1, [out("Cancelled")]);

    // A model without effort levels answers with words, and no slider opens: its words are the error.
    const flat = await pick("low");
    r.write(S1, [out("Effort is not supported by this model")]);
    await assert.rejects(flat.done, /Claude Code: Effort is not supported by this model/);
    assert.deepEqual(typed(flat.from), ["/effort"]);

    // A slider the person has open in the terminal: nothing is typed into it.
    openSlider(1);
    let from = r.calls().length;
    await assert.rejects(r.adapter.setThinking("low"), /has a picker open in its terminal/);
    assert.equal(r.calls().length, from);
    closeSlider(tip);
    assert.equal(levels().at(-1), "high", "nothing changed since");

    // While it works, no slider: the pick waits.
    r.status("working");
    await new Promise((res) => setTimeout(res, 150));
    from = r.calls().length;
    await assert.rejects(r.adapter.setThinking("low"), /pick the effort when it's done/);
    assert.equal(r.calls().length, from);
  } finally {
    r.done();
  }
});

test("a model on its own default effort: the banner doesn't name it, the line beside the prompt does", async () => {
  process.env.HERDR_CHAT_BANNER_MS = "50";
  const r = rig();
  const levels = () => r.events.filter((e) => e.type === "thinking").map((e: any) => e.level);
  const models = () => r.events.filter((e) => e.type === "model").map((e: any) => e.model.id);
  const screen = (line: string) => writeFileSync(join(r.d, "screen.txt"),
    [" ▐▛███▛█   Claude Code v2.1.357", "▝▜██████▀  Opus 5.6 · Claude Ultra", " ▝▝   ▝▝   ~/proj", "", line, "────", "❯ "].join("\n"));
  try {
    r.register("11111111-1111-4111-8111-111111111111");
    r.event({ terminals: [{ address: "t9", state: "live", foreground: { pid: r.pid, name: "claude", argv: ["claude"] }, status: { app: "claude", state: "idle" } }] });
    await r.adapter.start(null, r.host);
    screen("                 /buddy"); // a tip in the effort's place
    await until("the banner's model", () => models().length === 1);
    assert.deepEqual(models(), ["claude-opus-5-6"]);
    assert.deepEqual(levels(), [], "no effort is guessed");
    screen("            ◐ medium · /effort");
    await until("the effort beside the prompt", () => levels().length === 1);
    assert.deepEqual(levels(), ["medium"]);
    assert.deepEqual(models(), ["claude-opus-5-6"]);
  } finally {
    delete process.env.HERDR_CHAT_BANNER_MS;
    r.done();
  }
});

test("the model from the first moment: the banner names it before any reply, and the chat's pick is for this session only (/model's picker, its `s`)", async () => {
  process.env.HERDR_CHAT_BANNER_MS = "50";
  const r = rig();
  const models = () => r.events.filter((e) => e.type === "model").map((e: any) => e.model.id);
  try {
    const S1 = "11111111-1111-4111-8111-111111111111";
    r.register(S1);
    // A new session: no transcript yet, the TUI still drawing its banner when the chat opens.
    r.event({ terminals: [{ address: "t9", state: "live", foreground: { pid: r.pid, name: "claude", argv: ["claude"] }, status: { app: "claude", state: "idle" } }] });
    await r.adapter.start(null, r.host);
    writeFileSync(join(r.d, "screen.txt"), [" ▐▛███▛█   Claude Code v2.1.348", "▝▜██████▀  Opus 5.5 with xhigh effort · Claude Ultra", " ▝▝   ▝▝   ~/proj", "", "❯ "].join("\n"));
    await until("the banner's model", () => models().length === 1);
    assert.equal(models()[0], "claude-opus-5-5");
    assert.equal((r.events.find((e) => e.type === "model") as any).model.name, "Opus 5.5");
    assert.ok(r.events.some((e: any) => e.type === "thinking" && e.level === "xhigh"));

    // The chat's rows, before the picker was read: the family it runs carries its id (so the chat marks it), the rest their alias.
    const list = await r.adapter.listModels();
    assert.deepEqual(list.map((m) => [m.id, m.name]), [
      ["default", "Default (recommended)"], ["claude-opus-5-5", "Opus 5.5"], ["fable", "Fable"], ["sonnet", "Sonnet"], ["haiku", "Haiku"],
    ]);
    await r.adapter.setModel("anthropic", "claude-opus-5-5"); // the one it runs: nothing typed
    assert.equal(r.calls().length, 0);

    // A pick: /model opens its picker, the cursor steps down to Sonnet, and `s` sets it for this session only.
    const cursorFile = join(r.d, "cursor.json");
    const openPicker = (sessionOnly = true) => writeFileSync(cursorFile, JSON.stringify({ at: 1, screens: MODEL_ROWS.map((_, i) => modelPicker(i, sessionOnly)) }));
    const closePicker = (screen = "❯ /model\n  ⎿  Set model to Sonnet 5.5 for this session only\n            ◐ medium · /effort\n────\n❯ \n") => {
      rmSync(cursorFile, { force: true });
      writeFileSync(join(r.d, "screen.txt"), screen);
    };
    const called = (...c: string[]) => r.calls().some((x) => JSON.stringify(x) === JSON.stringify(c));
    const set = r.adapter.setModel("anthropic", "sonnet");
    await until("/model typed", () => called("send", "--json", "t9", "/model"));
    await assert.rejects(r.adapter.prompt({ id: "u-x", text: "hi", images: [], mode: "steer", busy: false }), /changing its model/);
    openPicker();
    await until("s pressed", () => called("keys", "--json", "t9", "s"));
    assert.deepEqual(r.calls().map((c) => c.slice(3).join(" ")), ["/model", "down down", "s"]);
    closePicker();
    // A session's first local command comes as user records (2.1.348); the ones after it as local_command records.
    const said = (content: string) => rec({ type: "user", message: { role: "user", content } });
    r.write(S1, [
      { ...said("<local-command-caveat>The command below was run directly in Claude Code, not sent to you as a request.</local-command-caveat>"), isMeta: true },
      said("<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args></command-args>"),
      said("<local-command-stdout>Set model to `Sonnet 5.5` for this session only</local-command-stdout>"),
    ]);
    await set;
    assert.equal(models().at(-1), "claude-sonnet-5-5");
    assert.equal((r.events.filter((e) => e.type === "thinking").at(-1) as any).level, "medium", "Sonnet's own effort, off the prompt's line");

    // From then on the chat lists the picker's own rows, the one it runs marked by its id.
    assert.deepEqual((await r.adapter.listModels()).map((m) => [m.id, m.name]), [
      ["default", "Default (recommended)"], ["opus", "Opus 5.5"], ["fable", "Fable 5.2"], ["claude-sonnet-5-5", "Sonnet 5.5"], ["haiku", "Haiku 5.5"],
    ]);

    // A Claude Code whose picker has no `s`, and a row it hasn't: Esc closes the picker, nothing saved.
    const n0 = r.calls().length;
    const plain = r.adapter.setModel("anthropic", "haiku");
    await until("/model typed again", () => r.calls().length === n0 + 1);
    openPicker(false);
    await assert.rejects(plain, /can't set a model for this session only/);
    assert.deepEqual(r.calls().slice(n0).map((c) => c.slice(3).join(" ")), ["/model", "esc"]);
    closePicker("❯ \n");
    const n1 = r.calls().length;
    const none = r.adapter.setModel("anthropic", "gpt-5");
    await until("/model typed a third time", () => r.calls().length === n1 + 1);
    openPicker();
    await assert.rejects(none, /has no "gpt-5"/);
    assert.deepEqual(r.calls().slice(n1).map((c) => c.slice(3).join(" ")), ["/model", "esc"]);
    closePicker("❯ \n");

    // /model typed in the terminal moves the chat too.
    r.write(S1, [rec({ type: "system", subtype: "local_command", content: "<local-command-stdout>Set model to `Haiku 5.5` and saved as your default for new sessions</local-command-stdout>" })]);
    await until("the terminal's /model", () => models().at(-1) === "claude-haiku-5-5");

    // While it works, a pick waits for it to be done.
    r.status("working");
    await until("working", () => (r.adapter as any).status === "working");
    await assert.rejects(r.adapter.setModel("anthropic", "opus"), /working: pick the model when it's done/);
  } finally {
    delete process.env.HERDR_CHAT_BANNER_MS;
    r.done();
  }
});

test("scrolled-off permission dialog recovers header via scrollback and stays stable across countdown ticks", async () => {
  process.env.HERDR_CHAT_ASK_MS = "40";
  const r = rig();
  const RULE = "─".repeat(78);
  const clipped = (sec: string) => [
    " │ ('import { createHash } from \"node:crypto\";', 'import { argon2Sync } from \"node:crypto\";'),",
    " │   const nonce = randomBytes(16);",
    "",
    ` Auto-denying in ${sec}`,
    "",
    " Do you want to proceed?",
    " ❯ 1. Yes",
    "   2. No",
    "",
    " Esc to cancel · Tab to amend",
  ].join("\n");
  const full = (sec: string) => [
    RULE,
    " Bash command",
    " │ S=/tmp/scratch; python3 - <<'E'",
    clipped(sec),
  ].join("\n");
  try {
    const S1 = "22222222-2222-4222-8222-222222222222";
    r.register(S1);
    writeFileSync(join(r.d, "screen.txt"), clipped("1m 42s"));
    writeFileSync(join(r.d, "scrollback.txt"), full("1m 42s"));
    r.event({ terminals: [{ address: "t9", state: "live", foreground: { pid: r.pid, name: "claude", argv: ["claude"] }, status: { app: "claude", state: "blocked" } }] });
    await r.adapter.start(null, r.host);

    await until("permission card arrives", () => r.events.some((e) => e.type === "ask"));
    const asks = () => r.events.filter((e): e is Extract<NormalizedEvent, { type: "ask" }> => e.type === "ask");
    const closed = () => r.events.filter((e) => e.type === "ask_closed");
    const first = asks()[0]!.ask;
    assert.equal(first.kind, "permission");
    assert.equal(first.title, "Bash command", "scrollback recovered the scrolled-off header");
    if (first.kind === "permission") {
      assert.ok(first.message?.includes("```\nS=/tmp/scratch; python3 - <<'E'"), first.message);
    }

    // Countdown ticks twice on screen: the dialog must NOT close/reopen or rotate its id.
    writeFileSync(join(r.d, "screen.txt"), clipped("1m 41s"));
    writeFileSync(join(r.d, "scrollback.txt"), full("1m 41s"));
    await new Promise((res) => setTimeout(res, 120));
    writeFileSync(join(r.d, "screen.txt"), clipped("59s"));
    writeFileSync(join(r.d, "scrollback.txt"), full("59s"));
    await new Promise((res) => setTimeout(res, 120));
    assert.equal(asks().length, 1, "countdown tick must not emit a duplicate ask");
    assert.equal(closed().length, 0, "countdown tick must not close the ask");

    // Answering after the countdown ticked still matches promptKey and sends keys cleanly.
    r.adapter.answer(first.id, { choice: "r0" });
    await until("answer keys pressed", () => r.calls().some((c) => c[0] === "keys" && c.includes("enter")));
    assert.equal(r.events.some((e) => e.type === "notice" && /changed in the terminal/.test(e.text)), false);
  } finally {
    delete process.env.HERDR_CHAT_ASK_MS;
    r.done();
  }
});
