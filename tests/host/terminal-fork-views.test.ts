// /fork in the terminal views of Antigravity and Pi (host/providers/antigravity/terminal.ts, pi/terminal.ts), the
// way Claude Code's works (terminal-fork.test.ts): the chat's picker of the person's messages, a new conversation up
// to before the one picked, the message back in the chat's composer and out of the TUI's input. Against fake `hc`s
// that play the TUIs: Antigravity's /fork (a copy whose database names its parent), its /rewind list, its input,
// /resume and /clear; Pi's herdr-chat-lock command and its terminal label. No Herdr, no agy, no Pi.
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AntigravityTerminalAdapter, withoutRewound } from "../../host/providers/antigravity/terminal.ts";
import { agyComposerDraft, readAgyRewindList } from "../../host/providers/antigravity/screen.ts";
import { decodeAgyParentRef } from "../../host/providers/antigravity/db.ts";
import { transcriptPath } from "../../host/providers/antigravity/bind.ts";
import type { AgyBindIO } from "../../host/providers/antigravity/bind.ts";
import { PiTerminalAdapter } from "../../host/providers/pi/terminal.ts";
import type { PiBindIO } from "../../host/providers/pi/bind.ts";
import { sameRow } from "../../host/providers/terminal-fork.ts";
import type { NormalizedEvent } from "../../host/providers/types.ts";

process.env.HERDR_CHAT_SESSION_MS ??= "200";
type Rec = Record<string, any>;
const RULE = "─".repeat(60);

// ---------------------------------------------------------------- Antigravity

// The TUI's state in agy.json: the conversation it has open, each conversation's messages ({step, text}; the answer
// to each is the step after it) and last step, what it shows (its prompt or the /rewind list) and its input.
const FAKE_AGY_HC = (dir: string, dataDir: string) => `#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");
const dir = ${JSON.stringify(dir)};
const dataDir = ${JSON.stringify(dataDir)};
const [cmd, ...rest] = process.argv.slice(2);
const load = () => JSON.parse(fs.readFileSync(dir + "/agy.json", "utf8"));
const save = (s) => fs.writeFileSync(dir + "/agy.json", JSON.stringify(s));
const log = () => fs.appendFileSync(dir + "/calls.jsonl", JSON.stringify([cmd, ...rest]) + "\\n");
const RULE = ${JSON.stringify(RULE)};
const row = (t) => { const s = t.replace(/\\s+/g, " ").trim(); return s.length > 80 ? s.slice(0, 77) + "..." : s; };
const varint = (n) => { const out = []; do { let b = n & 0x7f; n = Math.floor(n / 128); if (n) b |= 0x80; out.push(b); } while (n); return out; };
const str = (f, s) => { const b = Buffer.from(s); return [...varint(f * 8 + 2), ...varint(b.length), ...b]; };
// parent_references as Antigravity CLI 1.5.27 writes it: 1 a ref id, 2 the last step copied, 6 the parent.
const ref = (parent, last) => Buffer.from([...str(1, "ref-" + parent), ...varint(2 * 8), ...varint(last), ...varint(3 * 8), 4, ...str(6, parent)]);
function writeDb(id, conv) {
  fs.mkdirSync(dataDir + "/conversations", { recursive: true });
  const f = dataDir + "/conversations/" + id + ".db";
  fs.rmSync(f, { force: true });
  const db = new DatabaseSync(f);
  db.exec("CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer, status integer, step_payload blob); CREATE TABLE parent_references (idx integer PRIMARY KEY, data blob);");
  const put = db.prepare("INSERT INTO steps VALUES (?, ?, 3, ?)");
  for (let i = 0; i <= conv.top; i++) put.run(i, conv.msgs.some((m) => m.step === i) ? 14 : 15, Buffer.from([0]));
  if (conv.parent) db.prepare("INSERT INTO parent_references VALUES (0, ?)").run(ref(conv.parent.id, conv.parent.last));
  db.close();
}
function screen(s) {
  const out = ["  earlier work", RULE];
  if (s.mode === "list") {
    const msgs = s.convs[s.conv].msgs.filter((m) => !(s.hide || []).includes(m.text));
    out.push(">", RULE, "Rewind Conversation");
    msgs.forEach((m, i) => out.push((i === s.at ? "> " : "  ") + row(m.text), "    (1m ago)"));
    out.push((s.at === msgs.length ? "> " : "  ") + "(current)", "Keyboard: ↑/↓ Navigate  enter Select  esc Cancel");
  } else {
    const lines = s.input.split("\\n");
    out.push("> " + lines[0], ...lines.slice(1).map((l) => "  " + l), RULE, "? for shortcuts        auto · Gemini 4 Neon · xhigh");
  }
  return out.join("\\n");
}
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
  process.stdout.write(JSON.stringify({ complete: true, how: "screen", text: screen(load()) }) + "\\n");
} else if (cmd === "send") {
  log();
  const s = load();
  const text = rest[rest.length - 1];
  if (text === "/fork") {
    const from = s.convs[s.conv];
    s.convs[s.forkId] = { msgs: from.msgs.slice(), top: from.top, parent: { id: s.conv, last: from.top } };
    writeDb(s.forkId, s.convs[s.forkId]);
    s.conv = s.forkId;
  } else if (text === "/rewind") {
    s.mode = "list";
    s.at = s.convs[s.conv].msgs.filter((m) => !(s.hide || []).includes(m.text)).length;
  } else if (text === "/clear") {
    s.convs[s.clearId] = { msgs: [], top: -1 };
    s.conv = s.clearId;
  } else if (text.startsWith("/resume ")) {
    s.conv = text.slice(8);
  }
  save(s);
  process.stdout.write("{}\\n");
} else if (cmd === "keys") {
  log();
  const s = load();
  for (const k of rest.slice(2)) {
    const conv = s.convs[s.conv];
    const msgs = conv.msgs.filter((m) => !(s.hide || []).includes(m.text));
    if (s.mode === "list") {
      if (k === "up") s.at = Math.max(0, s.at - 1);
      else if (k === "down") s.at = Math.min(msgs.length, s.at + 1);
      else if (k === "esc") s.mode = "prompt";
      else if (k === "enter" && s.at < msgs.length) {
        // Back to before that message, at once and saved: the copy keeps what came before, the message goes in the input.
        const m = msgs[s.at];
        conv.msgs = conv.msgs.filter((x) => x.step < m.step);
        conv.top = m.step - 1;
        if (conv.parent) conv.parent.last = Math.min(conv.parent.last, m.step - 1);
        writeDb(s.conv, conv);
        s.input = m.text;
        s.restored = m.text;
        s.mode = "prompt";
      }
    } else if (k === "ctrl+u") {
      const i = s.input.lastIndexOf("\\n");
      s.input = s.input.endsWith("\\n") ? s.input.slice(0, -1) : i < 0 ? "" : s.input.slice(0, i + 1);
    }
  }
  save(s);
  process.stdout.write("{}\\n");
} else {
  log();
  process.stdout.write("{}\\n");
}
`;

const A = "aaaaaaaa-1111-4111-8111-111111111111";
const COPY = "cccccccc-3333-4333-8333-333333333333";
const NEW = "dddddddd-4444-4444-8444-444444444444";

function agyRig(texts: string[], extra: Rec = {}) {
  const d = mkdtempSync(join(tmpdir(), "herdr-chat-agyfork-"));
  const cwd = join(d, "proj");
  const dataDir = join(d, "agy-data");
  mkdirSync(cwd, { recursive: true });
  const hc = join(d, "hc");
  writeFileSync(hc, FAKE_AGY_HC(d, dataDir));
  chmodSync(hc, 0o755);
  writeFileSync(join(d, "events.jsonl"), "");
  const msgs = texts.map((text, i) => ({ step: 2 * i, text }));
  writeFileSync(join(d, "agy.json"), JSON.stringify({ conv: A, forkId: COPY, clearId: NEW, mode: "prompt", at: 0, input: "", convs: { [A]: { msgs, top: 2 * texts.length - 1 } }, ...extra }));
  const state = () => JSON.parse(readFileSync(join(d, "agy.json"), "utf8"));
  const io: AgyBindIO = {
    tree: (pid) => (pid === 4000 ? [4000, 4001] : [pid]),
    argv: (pid) => (pid === 4000 ? ["fish"] : ["agy"]),
    cwd: () => cwd,
    env: (_p, n) => (n === "ANTIGRAVITY_CLI_DATA_DIR" ? dataDir : null),
    openFiles: (pids) => (pids.includes(4001) ? [join(dataDir, "presence", `${state().conv}.lock`)] : []),
    exists: existsSync,
    mtime: () => Date.now(),
  };
  const file = (id: string) => transcriptPath(dataDir, id);
  const write = (id: string, recs: Rec[]) => {
    mkdirSync(dirname(file(id)), { recursive: true });
    appendFileSync(file(id), recs.map((r) => JSON.stringify(r) + "\n").join(""));
  };
  // The original's transcript: each message, then its answer.
  write(A, msgs.flatMap((m) => [
    { step_index: m.step, type: "USER_INPUT", source: "USER_EXPLICIT", status: "DONE", content: `<USER_REQUEST>\n${m.text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>` },
    { step_index: m.step + 1, type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-4-neon-xhigh", content: `done: ${m.text.split("\n")[0]}` },
  ]));
  const event = (m: Rec) => appendFileSync(join(d, "events.jsonl"), JSON.stringify(m) + "\n");
  const calls = () => (existsSync(join(d, "calls.jsonl")) ? readFileSync(join(d, "calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  const events: NormalizedEvent[] = [];
  const host = { emit: (ev: NormalizedEvent) => events.push(ev), log: () => {}, running: false, working: false };
  const adapter = new AntigravityTerminalAdapter({ cwd, command: "agy", args: [], log: () => {}, terminal: "t5", hc, io, fetchModels: async () => [] });
  const start = async (status = "idle") => {
    event({ terminals: [{ address: "t5", state: "live", foreground: { pid: 4000, name: "fish", argv: ["fish"] }, status: { app: "antigravity", state: status } }] });
    await adapter.start(null, host);
    await adapter.history();
  };
  const done = () => {
    adapter.kill();
    rmSync(d, { recursive: true, force: true });
  };
  return { d, cwd, file, write, event, state, calls, events, adapter, start, done };
}

const userTexts = (evs: NormalizedEvent[]) => evs.filter((e) => e.type === "user_message").map((e: any) => e.text);
const sent = (calls: any[][]) => calls.filter((c) => c[0] === "send").map((c) => c[c.length - 1]);
const until = async (what: string, f: () => boolean, ms = 3000) => {
  for (const t0 = Date.now(); !f(); await new Promise((r) => setTimeout(r, 20))) if (Date.now() - t0 > ms) throw new Error(`timed out: ${what}`);
};

test("Antigravity's screens: its /rewind list, its input, and a parent reference", () => {
  const list = [RULE, ">", RULE, "Rewind Conversation", "  Fix the bug", "    (2m ago)", "> Try again", "    (1m ago)", "  (current)", "Keyboard: ↑/↓ Navigate  enter Select  esc Cancel", "   auto · Gemini 4 Neon · xhigh"].join("\n");
  assert.deepEqual({ ...readAgyRewindList(list)!, drawn: undefined }, { selected: "Try again", at: 2, drawn: undefined });
  assert.equal(agyComposerDraft(list), null, "no input while the list shows");
  const at = ["  done", RULE, "> first line", "  second", RULE, "   auto · Gemini 4 Neon · xhigh"].join("\n");
  assert.equal(readAgyRewindList(at), null);
  assert.equal(agyComposerDraft(at), "first line\nsecond");
  assert.equal(agyComposerDraft([RULE, "> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)", RULE, "? for shortcuts   auto · Gemini 4 Neon · xhigh"].join("\n")), "", "the placeholder is an empty input");
  assert.ok(sameRow("First line EPSILON here. Second line: reply with just the word EPSILON, no to...", "First line EPSILON here. Second line: reply with just the word EPSILON, no tools. x"));
  // Field 1 a ref id, 2 the last step copied, 6 the parent (read from a fork made by Antigravity CLI 1.5.27).
  const blob = Buffer.from("0a2437353564313335302d633238352d346330652d393639642d64623761336636643632323610011804200f2802322437363738623765622d646434312d343237632d626438372d353263616132326632646366", "hex");
  assert.deepEqual(decodeAgyParentRef(blob), { id: "7678b7eb-dd41-427c-bd87-52caa22f2dcf", last: 1 });
  assert.equal(decodeAgyParentRef(Buffer.from([0x10, 1])), null);
});

test("Antigravity's transcript after a /rewind in place: the steps written again replace what came from there on", () => {
  const recs = [0, 1, 2, 3, 4, 5].map((i) => ({ step_index: i, type: i % 2 ? "PLANNER_RESPONSE" : "USER_INPUT", n: "old" }));
  const again = [2, 3].map((i) => ({ step_index: i, type: i % 2 ? "PLANNER_RESPONSE" : "USER_INPUT", n: "new" }));
  assert.deepEqual(withoutRewound([...recs, ...again]).map((r) => `${r.step_index}${r.n}`), ["0old", "1old", "2new", "3new"]);
  // A tool's record that comes in late isn't a rewind.
  assert.equal(withoutRewound([...recs, { step_index: 3, type: "GENERIC" }]).length, 7);
});

test("/fork in Antigravity's view: /fork, then /rewind in the copy to before the message (a same-looking later one stepped over), the copy's history from its parent, the input cleared", async () => {
  const long = "Rewrite the uploader so that large files stream in chunks and retry on failure, with a progress bar and tests";
  const r = agyRig(["Fix the bug", "Try again", long, "Run the tests", "Try again"]);
  try {
    await r.start();
    const points = await r.adapter.forkPoints!();
    assert.deepEqual(points.map((p) => p.text), ["Fix the bug", "Try again", long, "Run the tests", "Try again"]);
    assert.deepEqual(points.map((p) => p.id), ["0", "2", "4", "6", "8"]);

    // The first "Try again": the last one looks the same and is stepped over.
    assert.deepEqual(await r.adapter.fork!("2"), {
      text: "Try again",
      original: { kind: "terminal", argv: ["agy", "--conversation", A], folder: r.cwd, name: "antigravity" },
    });
    assert.deepEqual(sent(r.calls()), ["/fork", "/rewind"]);
    const tui = r.state();
    assert.equal(tui.conv, COPY, "on the copy");
    assert.equal(tui.restored, "Try again", "rewound to the right row");
    assert.equal(tui.input, "", "the message left the TUI's input (the composer has it)");
    assert.deepEqual(tui.convs[A].msgs.length, 5, "the original as it was");

    // The chat followed to the copy, which has no transcript of its own yet: its history is its parent's up to the fork.
    await until("the copy's session", () => r.events.some((e) => e.type === "session" && (e as any).file === r.file(COPY)));
    assert.equal(existsSync(r.file(COPY)), false);
    assert.deepEqual(userTexts(await r.adapter.history()), ["Fix the bug"]);
    assert.deepEqual((await r.adapter.forkPoints!()).map((p) => p.text), ["Fix the bug"]);

    // Its first message: written from the step after the fork, after what it holds from its parent.
    r.write(COPY, [
      { step_index: 2, type: "USER_INPUT", source: "USER_EXPLICIT", status: "DONE", content: "<USER_REQUEST>\nTry something else\n</USER_REQUEST>" },
      { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", content: "ok" },
    ]);
    assert.deepEqual(userTexts(await r.adapter.history()), ["Fix the bug", "Try something else"]);
  } finally {
    r.done();
  }
});

test("/fork in Antigravity's view: before the first message is /clear; refused while it works or with text in its input", async () => {
  const r = agyRig(["Fix the bug", "Try again"]);
  try {
    await r.start("working");
    await assert.rejects(r.adapter.fork!("2"), /Antigravity is working: fork once it's done/);
    r.event({ method: "event", params: { type: "status", terminal: "t5", data: { status: { app: "antigravity", state: "idle" } } } });
    await new Promise((res) => setTimeout(res, 150));
    writeFileSync(join(r.d, "agy.json"), JSON.stringify({ ...r.state(), input: "half a thought" }));
    await assert.rejects(r.adapter.fork!("2"), /input has text in its terminal/);
    assert.deepEqual(sent(r.calls()), []);
    writeFileSync(join(r.d, "agy.json"), JSON.stringify({ ...r.state(), input: "" }));
    assert.deepEqual(await r.adapter.fork!("0"), {
      text: "Fix the bug",
      original: { kind: "terminal", argv: ["agy", "--conversation", A], folder: r.cwd, name: "antigravity" },
    });
    assert.deepEqual(sent(r.calls()), ["/clear"]);
    assert.equal(r.state().conv, NEW);
    await until("the new conversation", () => r.events.some((e) => e.type === "session" && (e as any).file === r.file(NEW)));
  } finally {
    r.done();
  }
});

test("/fork in Antigravity's view: a message its /rewind doesn't list goes back to the original conversation", async () => {
  const r = agyRig(["Fix the bug", "Try again", "Run the tests"], { hide: ["Try again"] });
  try {
    await r.start();
    await assert.rejects(r.adapter.fork!("2"), /Couldn't fork in Antigravity's terminal: that message isn't in its \/rewind list\. It's on this conversation as before/);
    assert.deepEqual(sent(r.calls()), ["/fork", "/rewind", `/resume ${A}`]);
    const tui = r.state();
    assert.equal(tui.conv, A);
    assert.equal(tui.mode, "prompt");
    assert.equal(tui.restored, undefined);
    assert.deepEqual(userTexts(await r.adapter.history()), ["Fix the bug", "Try again", "Run the tests"]);
  } finally {
    r.done();
  }
});

// ---------------------------------------------------------------- Pi

// The TUI's state in pi.json: the session it has open (its terminal's label) and herdr-chat-lock's version there.
// `/herdr-chat-fork <entry>` writes what Pi's ctx.fork(parent, {position: "at"}) would: a new session through the
// entry before it (or an empty one before the first message), and the extension labels the terminal with it.
const FAKE_PI_HC = (dir: string, sessDir: string) => `#!/usr/bin/env node
const fs = require("fs");
const dir = ${JSON.stringify(dir)};
const sessDir = ${JSON.stringify(sessDir)};
const [cmd, ...rest] = process.argv.slice(2);
const load = () => JSON.parse(fs.readFileSync(dir + "/pi.json", "utf8"));
const save = (s) => fs.writeFileSync(dir + "/pi.json", JSON.stringify(s));
if (cmd === "events") {
  let at = 0;
  const pump = () => {
    let s = "";
    try { s = fs.readFileSync(dir + "/events.jsonl", "utf8"); } catch {}
    if (s.length > at) { process.stdout.write(s.slice(at)); at = s.length; }
  };
  pump();
  setInterval(pump, 20);
} else if (cmd === "get") {
  const s = load();
  process.stdout.write(JSON.stringify({ address: "t9", labels: { "herdr-chat.session": s.session, ...(s.version ? { "herdr-chat-lock.version": String(s.version) } : {}) } }) + "\\n");
} else if (cmd === "read") {
  // Pi's editor between its rules (the upper one with the folder), its footer under them.
  const s = load();
  const text = ["done: Try again", "─".repeat(20) + " /proj ─", s.input || "", "─".repeat(60), "0.0%/128k (auto)        qwen4-35b-a3b • high"].join("\\n");
  process.stdout.write(JSON.stringify({ complete: true, how: "screen", text }) + "\\n");
} else {
  fs.appendFileSync(dir + "/calls.jsonl", JSON.stringify([cmd, ...rest]) + "\\n");
  const text = rest[rest.length - 1] || "";
  const m = /^\\/herdr-chat-fork (\\S+)$/.exec(text);
  if (cmd === "send" && m) {
    const s = load();
    const recs = fs.readFileSync(s.session, "utf8").split("\\n").filter(Boolean).map((l) => JSON.parse(l));
    const byId = new Map(recs.filter((r) => r.id).map((r) => [r.id, r]));
    const path = [];
    for (let cur = byId.get(m[1]) && byId.get(m[1]).parentId; cur; cur = byId.get(cur) && byId.get(cur).parentId) path.unshift(byId.get(cur));
    const file = sessDir + "/fork-" + m[1] + ".jsonl";
    fs.writeFileSync(file, [{ type: "session", version: 3, id: "fork-" + m[1], parentSession: s.session }, ...path].map((r) => JSON.stringify(r)).join("\\n") + "\\n");
    s.session = file;
    save(s);
  }
  process.stdout.write("{}\\n");
}
`;

function piRig(version: number) {
  const d = mkdtempSync(join(tmpdir(), "herdr-chat-pifork-"));
  const cwd = join(d, "proj");
  const agentDir = join(d, "agent");
  const sessDir = join(agentDir, "sessions");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(sessDir, { recursive: true });
  const hc = join(d, "hc");
  writeFileSync(hc, FAKE_PI_HC(d, sessDir));
  chmodSync(hc, 0o755);
  writeFileSync(join(d, "events.jsonl"), "");
  const s1 = join(sessDir, "2026-12-11T10-00-00Z_11111111-1111-4111-8111-111111111111.jsonl");
  let parent: string | null = null;
  const lines: Rec[] = [{ type: "session", version: 3, id: "11111111-1111-4111-8111-111111111111", timestamp: "2026-12-11T10:00:00Z", cwd }];
  ["Fix the bug", "Try again", "Run the tests"].forEach((t, i) => {
    lines.push({ type: "message", id: `u${i}`, parentId: parent, timestamp: "2026-12-11T10:00:01Z", message: { role: "user", content: t, timestamp: 1000 + i } });
    lines.push({ type: "message", id: `a${i}`, parentId: `u${i}`, timestamp: "2026-12-11T10:00:02Z", message: { role: "assistant", content: [{ type: "text", text: `done: ${t}` }], stopReason: "stop", timestamp: 2000 + i } });
    parent = `a${i}`;
  });
  writeFileSync(s1, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  writeFileSync(join(d, "pi.json"), JSON.stringify({ session: s1, version }));
  const io: PiBindIO = {
    tree: (pid) => [pid],
    argv: () => ["/usr/sbin/pi"],
    cwd: () => cwd,
    env: (_p, k) => (k === "PI_CODING_AGENT_DIR" ? agentDir : k === "HOME" ? d : null),
    startTimeMs: () => Date.now() - 5000,
    exists: existsSync,
    readDir: () => [],
    mtime: () => null,
    readText: (p) => (existsSync(p) ? readFileSync(p, "utf8") : null),
  };
  const event = (m: Rec) => appendFileSync(join(d, "events.jsonl"), JSON.stringify(m) + "\n");
  const calls = () => (existsSync(join(d, "calls.jsonl")) ? readFileSync(join(d, "calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  const events: NormalizedEvent[] = [];
  const host = { emit: (ev: NormalizedEvent) => events.push(ev), log: () => {}, running: false, working: false };
  const adapter = new PiTerminalAdapter({ cwd, command: "pi", args: [], log: () => {}, terminal: "t9", hc, io, loadModels: async () => [] });
  const start = async () => {
    event({ terminals: [{ address: "t9", state: "live", labels: { "herdr-chat.session": s1 }, foreground: { pid: 9999, name: "pi", argv: ["/usr/sbin/pi"] }, status: { app: "pi", state: "idle" } }] });
    await adapter.start(null, host);
    await adapter.history();
  };
  const done = () => {
    adapter.kill();
    rmSync(d, { recursive: true, force: true });
  };
  return { d, cwd, s1, calls, events, adapter, start, done, state: () => JSON.parse(readFileSync(join(d, "pi.json"), "utf8")) };
}

test("/fork in Pi's view: herdr-chat-lock's /herdr-chat-fork, the chat on the new session up to before the message", async () => {
  const r = piRig(2);
  try {
    await r.start();
    const points = await r.adapter.forkPoints!();
    assert.deepEqual(points, [{ id: "u0", text: "Fix the bug" }, { id: "u1", text: "Try again" }, { id: "u2", text: "Run the tests" }]);
    assert.deepEqual(await r.adapter.fork!("u1"), {
      text: "Try again",
      original: { kind: "terminal", argv: ["pi", "--session", r.s1], folder: r.cwd, name: "pi" },
    });
    assert.deepEqual(sent(r.calls()), ["/herdr-chat-fork u1"]);
    const file = r.state().session;
    assert.notEqual(file, r.s1);
    assert.ok(r.events.some((e) => e.type === "session" && (e as any).file === file && (e as any).reload), "the chat followed to the new session");
    assert.deepEqual(userTexts(await r.adapter.history()), ["Fix the bug"]);
    assert.deepEqual((await r.adapter.forkPoints!()).map((p) => p.text), ["Fix the bug"]);
    assert.equal(readFileSync(r.s1, "utf8").trim().split("\n").length, 7, "the original as it was");
  } finally {
    r.done();
  }
});

test("/fork in Pi's view: refused with an older herdr-chat-lock, or with text in Pi's input (nothing typed into Pi)", async () => {
  const r = piRig(0);
  try {
    await r.start();
    await assert.rejects(r.adapter.fork!("u1"), /herdr-chat-lock extension can't fork from the chat yet: update herdr-chat, then \/reload in Pi/);
    writeFileSync(join(r.d, "pi.json"), JSON.stringify({ ...r.state(), version: 2, input: "half a thought" }));
    await assert.rejects(r.adapter.fork!("u1"), /Pi's input has text in its terminal: send or clear it there first/);
    assert.deepEqual(sent(r.calls()), []);
  } finally {
    r.done();
  }
});
