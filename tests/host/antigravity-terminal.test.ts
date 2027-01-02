// The terminal view of an Antigravity CLI (`agy`) TUI (host/providers/antigravity/terminal.ts):
// against a fake `hc` and a stand-in /proc reader. No Herdr, no live `agy`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AntigravityTerminalAdapter, fullTranscriptPath } from "../../host/providers/antigravity/terminal.ts";
import { Chat } from "../../host/chat.ts";
import { Attachments } from "../../host/attachments.ts";
import { transcriptPath } from "../../host/providers/antigravity/bind.ts";
import type { AgyBindIO } from "../../host/providers/antigravity/bind.ts";
import { parseModelsOutput } from "../../host/providers/antigravity/models.ts";
import type { NormalizedEvent } from "../../host/providers/types.ts";
// @ts-ignore JS mod helper
import { buildRows } from "../../herdr-app/mods/chat/rows.js";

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
} else if (cmd === "connect") {
  const enc = (ch, kind, payload) => {
    const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, "utf8");
    const out = Buffer.allocUnsafe(9 + body.length);
    out.writeUInt32LE(ch, 0);
    out[4] = kind;
    out.writeUInt32LE(body.length, 5);
    body.copy(out, 9);
    return out;
  };
  let framed = false;
  let buf = Buffer.alloc(0);
  const handle = (ch, kind, payload) => {
    if (ch === 0 && kind === 0) {
      const m = JSON.parse(payload.toString("utf8"));
      const reply = (result) => process.stdout.write(enc(0, 0, JSON.stringify({ jsonrpc: "2.0", id: m.id, result })));
      if (m.method === "terminal.get") {
        let state = "idle";
        try {
          const evs = fs.readFileSync(dir + "/events.jsonl", "utf8").trim().split("\\n").filter(Boolean);
          for (const l of evs) {
            const e = JSON.parse(l);
            if (e.params && e.params.type === "status" && e.params.data && e.params.data.status) state = e.params.data.status.state || state;
          }
        } catch {}
        reply({ address: m.params.terminal, state: "live", cols: 100, rows: 30, status: { app: "antigravity", state } });
      } else if (m.method === "terminal.read") {
        let text = "";
        try { text = fs.readFileSync(dir + "/screen.txt", "utf8"); } catch {}
        reply({ complete: true, how: "screen", text });
      } else if (m.method === "terminal.attach") {
        reply({ channel: 7, terminal: { address: m.params.terminal, cols: 100, rows: 30 } });
      }
    } else if (ch === 7 && kind === 0) {
      const s = payload.toString("utf8");
      fs.appendFileSync(dir + "/attach.jsonl", JSON.stringify(s) + "\\n");
      if (s === "!") {
        if (fs.existsSync(dir + "/no-shell-mode")) {
          if (fs.existsSync(dir + "/draft-mode")) {
            fs.writeFileSync(dir + "/screen.txt", "────────────────────────────────────\\n> my draft!\\n────────────────────────────────────\\n? for shortcuts        auto · Gemini 4 Neon · xhigh\\n");
          }
        } else {
          fs.writeFileSync(dir + "/screen.txt", "────────────────────────────────────\\n!\\n────────────────────────────────────\\n activated bash mode · esc to cancel        auto · Gemini 4 Neon · xhigh\\n");
        }
      }
    } else if (ch === 7 && kind === 2) {
      process.stdout.write(enc(7, 2, Buffer.alloc(0)));
    }
  };
  process.stdin.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    if (!framed) {
      const nl = buf.indexOf(10);
      if (nl < 0) return;
      const m = JSON.parse(buf.subarray(0, nl).toString("utf8"));
      buf = buf.subarray(nl + 1);
      framed = true;
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { generation: 1, framed: true, version: "0.1.21", core: { id: "c1", name: "test" }, methods: [], features: ["framed"] } }) + "\\n");
    }
    while (buf.length >= 9) {
      const len = buf.readUInt32LE(5);
      if (buf.length < 9 + len) break;
      const ch = buf.readUInt32LE(0);
      const kind = buf[4];
      const payload = buf.subarray(9, 9 + len);
      buf = buf.subarray(9 + len);
      handle(ch, kind, payload);
    }
  });
} else {
  fs.appendFileSync(dir + "/calls.jsonl", JSON.stringify([cmd, ...rest]) + "\\n");
  if (cmd === "keys" && rest.includes("shift+tab") && fs.existsSync(dir + "/modes.json")) {
    const m = JSON.parse(fs.readFileSync(dir + "/modes.json", "utf8"));
    m.i = (m.i + 1) % m.list.length;
    fs.writeFileSync(dir + "/modes.json", JSON.stringify(m));
    const mode = m.list[m.i];
    const prefix = mode === "default" ? "" : mode + " · ";
    fs.writeFileSync(dir + "/screen.txt", "────────────────────────────────────\\n> \\n────────────────────────────────────\\n? for shortcuts      " + prefix + "Gemini 4 Neon · xhigh\\n");
  } else if (cmd === "keys" && rest.includes("0") && fs.existsSync(dir + "/survey-dismiss.txt")) {
    fs.writeFileSync(dir + "/screen.txt", fs.readFileSync(dir + "/survey-dismiss.txt", "utf8"));
    fs.unlinkSync(dir + "/survey-dismiss.txt");
  } else if (cmd === "send" && fs.existsSync(dir + "/after-send-screen.txt")) {
    fs.writeFileSync(dir + "/screen.txt", fs.readFileSync(dir + "/after-send-screen.txt", "utf8"));
    fs.unlinkSync(dir + "/after-send-screen.txt");
  }
  process.stdout.write("{}\\n");
}
`;

const A = "b4eb6fd9-0bac-43cb-843d-45b695b83656";
const B = "5ced34d3-3860-4269-90cc-73f7049209da";

const CATALOG = parseModelsOutput(`
gemini-4-neon-high     Gemini 4 Neon (High)
gemini-4-neon-xhigh    Gemini 4 Neon (XHigh)
gemini-4-neon-medium   Gemini 4 Neon (Medium)
gemini-4-neon-low      Gemini 4 Neon (Low)
gemini-3.8-flash-high  Gemini 3.8 Flash (High)
gemini-3.8-flash-low   Gemini 3.8 Flash (Low)
`);

const IDLE_SCREEN = `────────────────────────────────────
> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)
────────────────────────────────────
? for shortcuts        auto · Gemini 4 Neon · xhigh`;

const EDIT_APPROVAL = `Edit src/app.ts
  - a
  + b

Accept this file edit?
> 1. Yes, accept this change
  2. No, reject this change
  Press 1-2, enter to confirm, tab to reject with feedback`;

const QUESTION = `Question 1/1
Which store?
> 1. Postgres   Primary
  2. SQLite     Simple
  3. Other (write your answer)
  ↑/↓ Navigate · enter to select · esc to cancel`;

function rig(o: { sent?: boolean } = {}) {
  const d = mkdtempSync(join(tmpdir(), "herdr-chat-agy-"));
  const cwd = join(d, "proj");
  const dataDir = join(d, "agy-data");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const hc = join(d, "hc");
  writeFileSync(hc, FAKE_HC(d));
  chmodSync(hc, 0o755);
  writeFileSync(join(d, "events.jsonl"), "");
  writeFileSync(join(d, "screen.txt"), IDLE_SCREEN);

  let shown: string | null = A;
  let running = true;
  const io: AgyBindIO = {
    tree: (pid) => (pid === 4000 ? [4000, 4001] : [pid]),
    argv: (pid) => (pid === 4000 ? ["fish", "-ic", "agy"] : pid === 4001 && running ? ["agy"] : ["fish"]),
    cwd: () => cwd,
    env: (_p, n) => (n === "ANTIGRAVITY_CLI_DATA_DIR" ? dataDir : null),
    openFiles: (pids) => (shown && running && pids.includes(4001) ? [join(dataDir, "presence", `${shown}.lock`)] : []),
    exists: existsSync,
    mtime: () => Date.now(),
  };

  const file = (id: string) => transcriptPath(dataDir, id);
  const write = (id: string, recs: Rec[]) => {
    const p = file(id);
    mkdirSync(dirname(p), { recursive: true });
    appendFileSync(p, recs.map((r) => JSON.stringify(r) + "\n").join(""));
  };
  const event = (m: Rec) => appendFileSync(join(d, "events.jsonl"), JSON.stringify(m) + "\n");
  const status = (state: string | null) => event({ method: "event", params: { type: "status", terminal: "t5", data: { status: state ? { app: "antigravity", state } : null } } });
  const screen = (text: string) => writeFileSync(join(d, "screen.txt"), text);
  const calls = () => (existsSync(join(d, "calls.jsonl")) ? readFileSync(join(d, "calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  const events: NormalizedEvent[] = [];
  const logs: string[] = [];
  const host = { emit: (ev: NormalizedEvent) => events.push(ev), log: (m: string) => logs.push(m), running: false, working: false };
  const adapter = new AntigravityTerminalAdapter({
    cwd, command: "agy", args: [], log: (m) => logs.push(m), terminal: "t5", hc, io,
    ...(o.sent ? { sentDir: join(d, "sent") } : {}),
    fetchModels: async () => CATALOG,
  });
  const done = () => {
    adapter.kill();
    rmSync(d, { recursive: true, force: true });
  };
  return { d, file, write, event, status, screen, calls, events, logs, host, adapter, done, show: (id: string | null) => (shown = id), quit: () => (running = false) };
}

const until = async (what: string, f: () => boolean, ms = 3000) => {
  for (const t0 = Date.now(); !f(); await new Promise((r) => setTimeout(r, 20))) if (Date.now() - t0 > ms) throw new Error(`timed out: ${what}`);
};
const pause = (ms = 150) => new Promise((r) => setTimeout(r, ms));

test("the Antigravity view: history, live send/echo, tools, dialogs, images, pickers, mode switch, /clear and quit", async () => {
  const r = rig({ sent: true });
  try {
    r.write(A, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-11-22T23:15:32Z", content: "<USER_REQUEST>\nExplain app.ts\n</USER_REQUEST>" },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-22T23:15:35Z", model: "gemini-4-neon-xhigh", input_tokens: 4000, cache_read_tokens: 500, output_tokens: 80, content: "It starts the server." },
    ]);
    r.event({ terminals: [{ address: "t5", state: "live", foreground: { pid: 4000, name: "fish", argv: ["fish", "-ic", "agy"] }, status: { app: "antigravity", state: "idle" } }] });
    const info = await r.adapter.start(null, r.host);
    assert.deepEqual(info, { streaming: false, hasHistory: true });
    assert.equal((r.events.find((e) => e.type === "session") as any).file, r.file(A));
    assert.ok(r.events.some((e) => e.type === "permission_mode" && (e as any).mode === "auto"));

    const hist = await r.adapter.history();
    assert.deepEqual(hist.filter((e) => e.type === "user_message").map((e: any) => [e.text, e.source]), [["Explain app.ts", "composer"]]);
    assert.ok(hist.some((e) => e.type === "assistant_end" && (e as any).content.some((b: any) => b?.text === "It starts the server.")));
    assert.ok(r.events.some((e) => e.type === "model" && (e as any).model.id === "gemini-4-neon"));
    assert.ok(r.events.some((e) => e.type === "thinking" && (e as any).level === "xhigh"));
    assert.ok(r.events.some((e) => e.type === "capabilities" && (e as any).capabilities.thinkingLevels?.includes("xhigh")));
    assert.equal((await r.adapter.usage()).contextTokens, 4500);

    // Send a prompt with an image: saved to sentDir, typed with marker, echoed as image block.
    const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    r.events.length = 0;
    const sentRes = await r.adapter.prompt({ id: "u-1", text: "What is this?", images: [{ data: PNG, mimeType: "image/png" }], mode: "steer", busy: false });
    assert.equal(sentRes.disposition, "started");
    const typed = r.calls().at(-1)!.at(-1) as string;
    assert.match(typed, /What is this\?\n\n\[Image available at: \/.*herdr-chat-[0-9a-f]{16}\.png\]/);
    r.status("working");
    await until("run_started", () => r.events.some((e) => e.type === "run_started"));
    r.write(A, [
      { step_index: 2, type: "USER_INPUT", status: "DONE", content: `<USER_REQUEST>\n${typed}\n</USER_REQUEST>` },
      { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-4-neon-xhigh", tool_calls: [{ name: "run_command", args: { CommandLine: '"ls"' } }] },
      { step_index: 4, type: "GENERIC", status: "DONE", content: "Created At: 2026-11-23T06:16:00+07:00\nCommand exited with code 0.\n\nCommand output:\napp.ts\n" },
      { step_index: 5, type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-4-neon-xhigh", content: "A 1x1 pixel." },
    ]);
    await until("tool_ended and answer", () => r.events.some((e) => e.type === "assistant_end" && (e as any).stopReason === "stop"));
    const echo = r.events.find((e) => e.type === "user_message") as any;
    assert.equal(echo.clientId, "u-1");
    assert.equal(echo.text, "What is this?");
    assert.equal(echo.images, 1);
    r.status("done");
    await until("run_settled", () => r.events.some((e) => e.type === "run_settled"));
    await pause();
    assert.equal(r.events.filter((e) => e.type === "run_settled").length, 1);

    // Blocking edit approval dialog -> permission card -> answered with enter.
    r.events.length = 0;
    r.screen(EDIT_APPROVAL);
    r.status("blocked");
    await until("permission ask", () => r.events.some((e) => e.type === "ask"));
    const ask = (r.events.find((e) => e.type === "ask") as any).ask;
    assert.equal(ask.kind, "permission");
    assert.equal(ask.title, "Accept this file edit?");
    await assert.rejects(r.adapter.prompt({ id: "u-b", text: "hi", images: [], mode: "steer", busy: true }), /answer its card/);
    r.adapter.answer(ask.id, { choice: ask.choices[0].id });
    await until("enter sent", () => r.calls().some((c) => c[0] === "keys" && c.at(-1) === "enter"));

    // Question card -> answered with down + enter.
    r.status("idle");
    await pause(800);
    r.events.length = 0;
    r.screen(QUESTION);
    r.status("blocked");
    await until("question ask", () => r.events.some((e) => e.type === "ask"));
    const q = (r.events.find((e) => e.type === "ask") as any).ask;
    assert.equal(q.kind, "questions");
    r.adapter.answer(q.id, { answers: { q: "SQLite" } });
    await until("down enter sent", () => r.calls().some((c) => c[0] === "keys" && c.slice(-2).join(" ") === "down enter"));

    // Antigravity 1.5 single-line Question 1/1 + Write-in... custom answer.
    r.status("idle");
    await pause(800);
    r.events.length = 0;
    r.screen(`Question\n────────────────────────────────────\n\nQuestion 1/1: Which file?\n\n> 1. (Recommended) hello.txt\n  2. bye.txt\n  3. Write-in...\n\n  ↑/↓ Navigate · enter Select · esc Skip\nesc to cancel        auto · Gemini 4 Neon · xhigh`);
    r.status("blocked");
    await until("agy 1.5 question ask", () => r.events.some((e) => e.type === "ask"));
    const q15 = (r.events.find((e) => e.type === "ask") as any).ask;
    assert.equal(q15.kind, "questions");
    assert.equal(q15.questions[0].question, "Which file?");
    assert.deepEqual(q15.questions[0].options.map((o: any) => o.label), ["(Recommended) hello.txt", "bye.txt"]);
    assert.equal(q15.questions[0].allowOther, true);
    r.adapter.answer(q15.id, { answers: { q: "custom.txt" } });
    await until("write-in typed", () => r.calls().some((c) => c[0] === "send" && c.at(-1) === "custom.txt"));
    r.screen(IDLE_SCREEN);
    r.status("idle");
    await pause();

    // Model & effort pickers type /model and /effort inline.
    const prevOmaDir = process.env.OMARELAY_STATE_DIR;
    process.env.OMARELAY_STATE_DIR = join(r.d, "omarelay-empty");
    let models;
    try {
      models = await r.adapter.listModels();
    } finally {
      if (prevOmaDir === undefined) delete process.env.OMARELAY_STATE_DIR;
      else process.env.OMARELAY_STATE_DIR = prevOmaDir;
    }
    assert.deepEqual(models.map((m) => m.id), ["gemini-4-neon", "gemini-3.8-flash"]);
    const setModelP = r.adapter.setModel("google", "gemini-3.8-flash");
    await until("/model typed", () => r.calls().some((c) => c[0] === "send" && c.at(-1) === "/model gemini-3.8-flash-high"));
    r.screen("────────────────────────────────────\n> \n────────────────────────────────────\n? for shortcuts        auto · Gemini 3.8 Flash · high");
    await setModelP;

    const setEffP = r.adapter.setThinking("low");
    await until("/effort typed", () => r.calls().some((c) => c[0] === "send" && c.at(-1) === "/effort low"));
    r.screen("────────────────────────────────────\n> \n────────────────────────────────────\n? for shortcuts        auto · Gemini 3.8 Flash · low");
    await setEffP;

    // Permission mode switch cycles Shift+Tab (hc `shift+tab`) until status bar matches.
    writeFileSync(join(r.d, "modes.json"), JSON.stringify({ i: 0, list: ["auto", "plan", "default", "accept-edits"] }));
    r.screen(IDLE_SCREEN);
    await r.adapter.setPermissionMode("plan");
    assert.ok(r.events.some((e) => e.type === "permission_mode" && (e as any).mode === "plan"));
    assert.ok(r.calls().some((c) => c[0] === "keys" && c.includes("shift+tab")));
    assert.ok(!r.calls().some((c) => c[0] === "keys" && c.includes("shift-tab")));

    // Idle screen sync reflects terminal-side Shift+Tab and /effort changes.
    r.events.length = 0;
    r.screen("────────────────────────────────────\n> \n────────────────────────────────────\n? for shortcuts        accept-edits · Gemini 3.8 Flash · max");
    await until("idle screen sync", () => r.events.some((e) => e.type === "permission_mode" && (e as any).mode === "accept-edits")
      && r.events.some((e) => e.type === "thinking" && (e as any).level === "max"));

    // External screenshot uploaded via OmaRelay (`@<cwd>/.ovis/paste-….jpg`): shown as an image block without raw path text.
    const ovisDir = join(r.d, "proj", ".ovis");
    mkdirSync(ovisDir, { recursive: true });
    const ovisShot = join(ovisDir, "paste-20261123-031336-81ae7966.jpg");
    const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
    writeFileSync(ovisShot, JPEG);
    r.events.length = 0;
    r.write(A, [
      { step_index: 6, type: "USER_INPUT", status: "DONE", content: `<USER_REQUEST>\n@${ovisShot}\n</USER_REQUEST>` },
    ]);
    await until("external screenshot message", () => r.events.some((e) => e.type === "user_message"));
    const extShot = r.events.find((e) => e.type === "user_message") as any;
    assert.equal(extShot.source, "external");
    assert.equal(extShot.text, "");
    assert.equal(extShot.images, 1);
    assert.equal(extShot.imageBlocks?.[0]?.mimeType, "image/jpeg");
    assert.equal(extShot.imageBlocks?.[0]?.data, JPEG.toString("base64"));

    // Quota warning printed above idle composer emits `quota_warning`, updates on new Error ID, and clears on run_started.
    r.events.length = 0;
    r.screen(`⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in\n1h50m10s.\nError ID: 0b64d408-0b25-43c1-90a3-095569e7b843-235\n\n${IDLE_SCREEN}`);
    await until("quota_warning emitted", () => r.events.some((e) => e.type === "quota_warning" && (e as any).warning !== null));
    const qw = (r.events.find((e) => e.type === "quota_warning" && (e as any).warning !== null) as any).warning;
    assert.equal(qw.title, "Quota reached");
    assert.equal(qw.errorId, "0b64d408-0b25-43c1-90a3-095569e7b843-235");
    r.events.length = 0;
    r.status("working");
    await until("quota_warning cleared on working", () => r.events.some((e) => e.type === "quota_warning" && (e as any).warning === null));
    r.screen(IDLE_SCREEN);
    r.status("idle");
    await pause();

    // Bang command (`! <cmd>`): enters Antigravity's bash mode via raw `!` over `hc connect`
    // (not bracketed-pasted via `hc send`, which agy would submit to the LLM), pastes the command,
    // presses Enter, refuses when bash mode does not open (undoing `!` on a draft without sending
    // the command or Enter), and refuses while working.
    const callsBeforeBang = r.calls().length;
    const bangRes = await r.adapter.prompt({ id: "u-bang", text: "! echo hello", images: [], mode: "auto", busy: false });
    assert.equal(bangRes.disposition, "handled");
    assert.equal(r.calls().length, callsBeforeBang);
    const attached = readFileSync(join(r.d, "attach.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(attached, ["!", "\x1b[200~echo hello\x1b[201~", "\r"]);
    // If Antigravity already has a draft and doesn't enter shell mode, `!` is undone and cmd/Enter are never sent.
    writeFileSync(join(r.d, "attach.jsonl"), "");
    r.screen("────────────────────────────────────\n> my draft\n────────────────────────────────────\n? for shortcuts        auto · Gemini 4 Neon · xhigh");
    writeFileSync(join(r.d, "no-shell-mode"), "");
    writeFileSync(join(r.d, "draft-mode"), "");
    await assert.rejects(
      r.adapter.prompt({ id: "u-bang-draft", text: "! echo never-sent", images: [], mode: "auto", busy: false }),
      /didn't enter shell mode/,
    );
    const aborted = readFileSync(join(r.d, "attach.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(aborted, ["!", "\x7f"]);
    rmSync(join(r.d, "no-shell-mode"));
    rmSync(join(r.d, "draft-mode"));
    r.screen(IDLE_SCREEN);
    r.events.length = 0;
    r.status("working");
    await until("working before bang refusal", () => r.events.some((e) => e.type === "run_started"));
    await assert.rejects(r.adapter.prompt({ id: "u-bang-busy", text: "! echo busy", images: [], mode: "auto", busy: true }), /Antigravity is working/);
    r.status("idle");
    await until("settled after bang check", () => r.events.some((e) => e.type === "run_settled"));

    // Queued messages while working show in the steering lane (`queue_changed`), clear when delivered
    // (including when Antigravity concatenates multiple queued messages with "\n" into one USER_INPUT),
    // and clear on settle if cancelled in the terminal.
    r.events.length = 0;
    r.status("working");
    await until("working for queue test", () => r.events.some((e) => e.type === "run_started"));
    const q1 = await r.adapter.prompt({ id: "u-q1", text: "first queued note", images: [], mode: "auto", busy: true });
    const q2 = await r.adapter.prompt({ id: "u-q2", text: "second queued note", images: [], mode: "auto", busy: true });
    assert.deepEqual([q1.disposition, q2.disposition], ["queued", "queued"]);
    const qEvents = r.events.filter((e) => e.type === "queue_changed") as any[];
    assert.deepEqual(qEvents.at(-1)?.steering, ["first queued note", "second queued note"]);
    assert.deepEqual(qEvents.at(-1)?.steeringIds, ["u-q1", "u-q2"]);
    r.events.length = 0;
    r.write(A, [
      { step_index: 7, type: "USER_INPUT", status: "DONE", content: "<USER_REQUEST>\nfirst queued note\nsecond queued note\n</USER_REQUEST>" },
    ]);
    await until("merged queued echo", () => r.events.some((e) => e.type === "user_message"));
    const mergedEcho = r.events.find((e) => e.type === "user_message") as any;
    assert.equal(mergedEcho.clientId, "u-q1");
    assert.equal(mergedEcho.source, undefined);
    const clearedQ = r.events.filter((e) => e.type === "queue_changed").at(-1) as any;
    assert.deepEqual(clearedQ?.steering, []);
    // A queued message cancelled in the terminal clears when the run settles.
    r.events.length = 0;
    await r.adapter.prompt({ id: "u-q3", text: "cancelled in tui", images: [], mode: "auto", busy: true });
    assert.deepEqual((r.events.filter((e) => e.type === "queue_changed").at(-1) as any)?.steering, ["cancelled in tui"]);
    r.status("idle");
    await until("settled clears cancelled queue", () => r.events.some((e) => e.type === "run_settled"));
    assert.deepEqual((r.events.filter((e) => e.type === "queue_changed").at(-1) as any)?.steering, []);

    // /new / /resume -> presence lock moves to B -> reload session emitted.
    r.events.length = 0;
    r.write(B, [{ step_index: 0, type: "USER_INPUT", status: "DONE", content: "<USER_REQUEST>\nFresh\n</USER_REQUEST>" }]);
    r.show(B);
    await until("session reload", () => r.events.some((e) => e.type === "session" && (e as any).reload));
    assert.equal((r.events.find((e) => e.type === "session") as any).id, B);

    // Antigravity quits back to shell.
    r.events.length = 0;
    r.quit();
    r.event({ method: "event", params: { type: "foreground", terminal: "t5", data: { pid: 5000, name: "fish", argv: ["fish"] } } });
    await until("quit notice", () => r.events.some((e) => e.type === "notice" && /Antigravity quit/.test((e as any).text)));
    await assert.rejects(r.adapter.prompt({ id: "u-q", text: "hi", images: [], mode: "steer", busy: false }), /isn't running in its terminal/);
  } finally {
    r.done();
  }
});

test("uncataloged models still expose all five effort tiers and startup falls back to default mode when screen has no status bar", async () => {
  const d = mkdtempSync(join(tmpdir(), "herdr-chat-agy-uncat-"));
  const cwd = join(d, "proj");
  const dataDir = join(d, "agy-data");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const hc = join(d, "hc");
  writeFileSync(hc, FAKE_HC(d));
  chmodSync(hc, 0o755);
  writeFileSync(join(d, "events.jsonl"), JSON.stringify({ terminals: [{ address: "t5", state: "live", foreground: { pid: 4001, name: "antigravity", argv: ["antigravity"] }, status: { app: "antigravity", state: "idle" } }] }) + "\n");
  writeFileSync(join(d, "screen.txt"), "scrolled output with no status bar\n");
  const p = transcriptPath(dataDir, A);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify({ step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-4-neon-high", content: "hi" }) + "\n");
  const io: AgyBindIO = {
    tree: (pid) => [pid],
    argv: () => ["antigravity"],
    cwd: () => cwd,
    env: (_p, n) => (n === "ANTIGRAVITY_CLI_DATA_DIR" ? dataDir : null),
    openFiles: () => [join(dataDir, "presence", `${A}.lock`)],
    exists: existsSync,
    mtime: () => Date.now(),
  };
  const events: NormalizedEvent[] = [];
  const adapter = new AntigravityTerminalAdapter({
    cwd, command: "agy", args: [], log: () => {}, terminal: "t5", hc, io,
    fetchModels: async () => [],
  });
  try {
    await adapter.start(null, { emit: (ev) => events.push(ev), log: () => {}, running: false, working: false });
    assert.ok(events.some((e) => e.type === "permission_mode" && (e as any).mode === "default"));
    await adapter.history();
    const caps = [...events].reverse().find((e) => e.type === "capabilities") as any;
    assert.deepEqual(caps?.capabilities?.thinkingLevels, ["low", "medium", "high", "xhigh", "max"]);
  } finally {
    adapter.kill();
    rmSync(d, { recursive: true, force: true });
  }
});

test("command approval cards emit structured run_command tool, separate reason, recover verbatim pending CommandLine, and compact always-allow labels", async () => {
  const r = rig();
  try {
    const exactCmd = `python3 -c "import sys; sys.path.insert(0, '/home/noc/code/omarelay/scripts'); import ovis; print('OK')"`;
    r.write(A, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", content: "<USER_REQUEST>\nRun tests\n</USER_REQUEST>" },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-4-neon-xhigh", tool_calls: [{ name: "run_command", args: { CommandLine: JSON.stringify(exactCmd) } }] },
    ]);
    r.event({ terminals: [{ address: "t5", state: "live", foreground: { pid: 4000, name: "fish", argv: ["fish", "-ic", "agy"] }, status: { app: "antigravity", state: "idle" } }] });
    await r.adapter.start(null, r.host);
    await r.adapter.history();

    r.events.length = 0;
    r.screen([
      "────────────────────────────────────────────────────────────────────────",
      "Reason: Runs tests outside the workspace sandbox. Requesting permission for: python3 -c \"import sys; sys.path.insert(0, '/home/noc/code/oma",
      "relay/scripts'); import ovis; print('OK')\"",
      "",
      "Run this command?",
      "> 1. Yes, run command",
      "  2. Yes, and always allow in this conversation for commands that start with 'python3 -c \"import sys; sys.path.insert(0, '/home/noc/code/omarelay/scripts'); i...'",
      "  3. Yes, and always allow for commands that start with 'python3 -c \"import sys; sys.path.insert(0, '/home/noc/code/omarelay/scripts'); i...' (Persist to settings.json)",
      "  4. No, cancel",
      "  ↑/↓ Navigate · enter Confirm · esc Cancel",
    ].join("\n"));
    r.status("blocked");
    await until("command permission ask", () => r.events.some((e) => e.type === "ask"));

    const ask = (r.events.find((e) => e.type === "ask") as any).ask;
    assert.equal(ask.kind, "permission");
    assert.equal(ask.title, "Run this command?");
    // Exact verbatim command recovered from pending tool_call despite mid-word screen wrap (`oma\nrelay`).
    assert.deepEqual(ask.tool, { name: "run_command", args: { CommandLine: exactCmd } });
    assert.equal(ask.message, "Runs tests outside the workspace sandbox.");
    assert.deepEqual(ask.choices.map((c: any) => [c.kind, c.label]), [
      ["allow", "Yes, run command"],
      ["allow_always", `Always allow 'python3 -c "import sys; sys.path.…' (this chat)`],
      ["allow_always", `Always allow 'python3 -c "import sys; sys.path.…' (Persist to settings.json)`],
      ["deny", "No, cancel"],
    ]);
    assert.match(ask.choices[1].description, /Yes, and always allow in this conversation/);
    assert.match(ask.choices[2].description, /Persist to settings\.json/);

    // Answering the formatted always-allow option still navigates to row 2 cleanly.
    r.adapter.answer(ask.id, { choice: ask.choices[1].id });
    await until("down enter sent", () => r.calls().some((c) => c[0] === "keys" && c.slice(-2).join(" ") === "down enter"));
  } finally {
    r.done();
  }
});

test("live working status ticker polls screen while working, deduplicates frame ticks, and clears on blocked and settle", async () => {
  const prevPoll = process.env.HERDR_CHAT_WORK_STATUS_MS;
  process.env.HERDR_CHAT_WORK_STATUS_MS = "40";
  const r = rig();
  try {
    const workingScreen = (spinner: string, msg: string) => [
      "● Ran (ls -la) (ctrl+o to expand)",
      `${spinner} ${msg}`,
      "│ Tip: Use /settings to configure",
      "────────────────────────────────────",
      ">",
      "────────────────────────────────────",
      "esc to cancel        auto · Gemini 4 Neon · xhigh",
    ].join("\n");

    r.write(A, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", content: "<USER_REQUEST>\nCheck usage.test.ts\n</USER_REQUEST>" },
    ]);
    // Start already working so initial poll kicks in immediately.
    r.screen(workingScreen("⣿", "Reviewing usage.test.ts to understand path resolution..."));
    r.event({ terminals: [{ address: "t5", state: "live", foreground: { pid: 4000, name: "fish", argv: ["fish", "-ic", "agy"] }, status: { app: "antigravity", state: "working" } }] });
    const info = await r.adapter.start(null, r.host);
    assert.equal(info.streaming, true);
    await r.adapter.history();

    await until("initial activity_text emitted", () =>
      r.events.some((e) => e.type === "activity_text" && (e as any).text === "Reviewing usage.test.ts to understand path resolution..."),
    );

    // Changing only the braille spinner frame must NOT re-emit the same activity_text.
    r.events.length = 0;
    r.screen(workingScreen("⣷", "Reviewing usage.test.ts to understand path resolution..."));
    await pause(120);
    assert.equal(r.events.filter((e) => e.type === "activity_text").length, 0);

    // Updating the status text emits the new message.
    r.screen(workingScreen("⠋", "Verifying Antigravity status bar parsing..."));
    await until("updated activity_text emitted", () =>
      r.events.some((e) => e.type === "activity_text" && (e as any).text === "Verifying Antigravity status bar parsing..."),
    );

    // Transitioning to blocked clears activity_text; returning to working resumes polling.
    r.events.length = 0;
    r.screen(EDIT_APPROVAL);
    r.status("blocked");
    await until("activity_text cleared on blocked", () =>
      r.events.some((e) => e.type === "activity_text" && (e as any).text === null),
    );
    r.events.length = 0;
    r.screen(workingScreen("⠙", "Applying the edit and running tests..."));
    r.status("working");
    await until("activity_text resumed after blocked", () =>
      r.events.some((e) => e.type === "activity_text" && (e as any).text === "Applying the edit and running tests..."),
    );

    // Settling to done clears activity_text.
    r.events.length = 0;
    r.screen(IDLE_SCREEN);
    r.status("done");
    await until("activity_text cleared on done", () =>
      r.events.some((e) => e.type === "activity_text" && (e as any).text === null)
      && r.events.some((e) => e.type === "run_settled"),
    );
  } finally {
    if (prevPoll === undefined) delete process.env.HERDR_CHAT_WORK_STATUS_MS;
    else process.env.HERDR_CHAT_WORK_STATUS_MS = prevPoll;
    r.done();
  }
});

test("catches Interrupted banner while working (even without status transition) and deduplicates on idle polls", async () => {
  const prevPoll = process.env.HERDR_CHAT_WORK_STATUS_MS;
  process.env.HERDR_CHAT_WORK_STATUS_MS = "40";
  const r = rig();
  try {
    const workingScreen = [
      "● Ran (ls -la) (ctrl+o to expand)",
      "⠋ Checking files...",
      "└ Tip: Press ctrl+g to open an external editor",
      "────────────────────────────────────",
      ">",
      "────────────────────────────────────",
      "esc to cancel        auto · Gemini 4 Neon · xhigh",
    ].join("\n");
    const interruptedScreen = [
      "● Ran (ls -la) (ctrl+o to expand)",
      "Interrupted · What should Antigravity CLI do instead?",
      "────────────────────────────────────",
      ">",
      "────────────────────────────────────",
      "? for shortcuts      auto · Gemini 4 Neon · xhigh",
    ].join("\n");

    r.write(A, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", content: "<USER_REQUEST>\nDo work\n</USER_REQUEST>" },
    ]);
    r.screen(workingScreen);
    r.event({ terminals: [{ address: "t5", state: "live", foreground: { pid: 4000, name: "fish", argv: ["fish", "-ic", "agy"] }, status: { app: "antigravity", state: "working" } }] });
    await r.adapter.start(null, r.host);
    await r.adapter.history();

    await until("initial status read", () =>
      r.events.some((e) => e.type === "activity_text" && (e as any).text === "Checking files..."),
    );

    // Antigravity interrupts on screen without herdr-core transitioning status away from working.
    r.events.length = 0;
    r.screen(interruptedScreen);
    await until("interrupted settles as aborted and emits warning notice", () =>
      r.events.some((e) => e.type === "run_settled" && (e as any).aborted === true)
      && r.events.some((e) => e.type === "notice" && (e as any).text === "Interrupted · What should Antigravity CLI do instead?"),
    );

    // Subsequent status -> idle and idle polls must NOT duplicate the notice.
    r.events.length = 0;
    r.status("idle");
    await pause(280);
    assert.equal(r.events.filter((e) => e.type === "notice").length, 0);

    // A new working turn clears the guard so a later interruption is caught again.
    r.screen(workingScreen);
    r.status("working");
    await until("second turn working", () =>
      r.events.some((e) => e.type === "activity_text" && (e as any).text === "Checking files..."),
    );
    r.events.length = 0;
    r.screen(interruptedScreen);
    r.status("done");
    await until("second interruption caught on settle sync", () =>
      r.events.some((e) => e.type === "notice" && (e as any).text === "Interrupted · What should Antigravity CLI do instead?"),
    );
  } finally {
    if (prevPoll === undefined) delete process.env.HERDR_CHAT_WORK_STATUS_MS;
    else process.env.HERDR_CHAT_WORK_STATUS_MS = prevPoll;
    r.done();
  }
});

test("Chat accumulates activityLog with prefix collapsing, keeps it after settle, and resets on the next run", async () => {
  const prevPoll = process.env.HERDR_CHAT_WORK_STATUS_MS;
  process.env.HERDR_CHAT_WORK_STATUS_MS = "40";
  const r = rig();
  try {
    const workingScreen = (msg: string) => [
      "● Ran (ls -la) (ctrl+o to expand)",
      `⠋ ${msg}`,
      "────────────────────────────────────",
      ">",
      "────────────────────────────────────",
      "esc to cancel        auto · Gemini 4 Neon · xhigh",
    ].join("\n");

    r.write(A, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", content: "<USER_REQUEST>\nTrack activity\n</USER_REQUEST>" },
    ]);
    r.screen(workingScreen("Reviewing usage.test.ts..."));
    r.event({ terminals: [{ address: "t5", state: "live", foreground: { pid: 4000, name: "fish", argv: ["fish", "-ic", "agy"] }, status: { app: "antigravity", state: "working" } }] });

    const chat = new Chat({
      chat: "c-act",
      cwd: r.d,
      session: null,
      adapter: r.adapter,
      terminal: null,
      attachments: new Attachments(join(r.d, "att")),
      view: "t5",
      log: () => {},
    });
    chat.start(null);
    await chat.whenReady(5000);

    await until("first status recorded", () => chat.state.activityLog.some((e) => e.text === "Reviewing usage.test.ts..."));

    // Progressive prefix extension replaces the latest status entry in place.
    r.screen(workingScreen("Reviewing usage.test.ts to verify icon paths..."));
    await until("prefix collapsed", () => chat.state.activityLog.some((e) => e.text === "Reviewing usage.test.ts to verify icon paths..."));
    assert.equal(chat.state.activityLog.filter((e) => e.kind === "status").length, 1);

    // Distinct new status appends a second entry.
    r.screen(workingScreen("Running tests across both repos..."));
    await until("second status appended", () => chat.state.activityLog.some((e) => e.text === "Running tests across both repos..."));
    assert.equal(chat.state.activityLog.filter((e) => e.kind === "status").length, 2);

    // Settling clears activityText but keeps activityLog readable for Ctrl+O inspection.
    r.screen(IDLE_SCREEN);
    r.status("done");
    await until("settled with log preserved", () => chat.state.phase === "idle" && chat.state.activityText === null);
    assert.equal(chat.state.activityLog.length, 2);

    // Starting the next run clears the previous run's activityLog.
    r.screen(workingScreen("Starting fresh task..."));
    r.status("working");
    await until("next run resets log", () => chat.state.activityLog.length === 1 && chat.state.activityLog[0]!.text === "Starting fresh task...");

    await chat.shutdown();
  } finally {
    if (prevPoll === undefined) delete process.env.HERDR_CHAT_WORK_STATUS_MS;
    else process.env.HERDR_CHAT_WORK_STATUS_MS = prevPoll;
    r.done();
  }
});

test("Antigravity hydrates truncated compact transcript records from sibling transcript_full.jsonl in history and live tail", async () => {
  const r = rig();
  try {
    const compactPath = r.file(A);
    const fullPath = fullTranscriptPath(compactPath)!;
    assert.ok(fullPath.endsWith("transcript_full.jsonl"));
    const writeFull = (recs: Rec[]) => {
      mkdirSync(dirname(fullPath), { recursive: true });
      appendFileSync(fullPath, recs.map((x) => JSON.stringify(x) + "\n").join(""));
    };

    const fullReply1 = "1. **Bug: `herdr-app` strips `text_color(...)` from all `TextView.markdown` headings**\n   - Full details preserved.\n2. **Second item**";
    const compactReply1 = "1. **Bug: `herdr-app` stri\n<truncated 848 bytes>\n.markdown` headings**";

    r.write(A, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", content: "<USER_REQUEST>\nCheck colors\n</USER_REQUEST>" },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-4-neon-xhigh", content: compactReply1, truncated_fields: ["content"] },
    ]);
    writeFull([
      { step_index: 0, type: "USER_INPUT", status: "DONE", content: "<USER_REQUEST>\nCheck colors\n</USER_REQUEST>" },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-4-neon-xhigh", content: fullReply1 },
    ]);

    r.event({ terminals: [{ address: "t5", state: "live", foreground: { pid: 4000, name: "fish", argv: ["fish", "-ic", "agy"] }, status: { app: "antigravity", state: "idle" } }] });
    await r.adapter.start(null, r.host);

    const hist = await r.adapter.history();
    const histAnswer = hist.find((e) => e.type === "assistant_end") as any;
    assert.ok(histAnswer);
    assert.equal(histAnswer.content.find((b: any) => b?.type === "text")?.text, fullReply1);

    // Live tail: compact truncated record arrives slightly before transcript_full.jsonl flushes.
    const fullReply2 = "### Live Answer\n- Complete `code` and [link](file:///a.ts) without truncation.";
    const compactReply2 = "### Live Ans\n<truncated 400 bytes>\ntruncation.";
    r.events.length = 0;
    r.write(A, [
      { step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-4-neon-xhigh", content: compactReply2, truncated_fields: ["content"] },
    ]);
    // Pause briefly before writing the full record so tail() exercises its wait-for-full path.
    await pause(200);
    assert.equal(r.events.filter((e) => e.type === "assistant_end").length, 0, "waits briefly for transcript_full.jsonl instead of emitting corrupted compact text");
    writeFull([
      { step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-4-neon-xhigh", content: fullReply2 },
    ]);
    await until("live hydrated answer", () => r.events.some((e) => e.type === "assistant_end"));
    const liveAnswer = r.events.find((e) => e.type === "assistant_end") as any;
    assert.equal(liveAnswer.content.find((b: any) => b?.type === "text")?.text, fullReply2);
  } finally {
    r.done();
  }
});

test("Chat queue_edit and queue_send_now on Antigravity hold steers editably, clear immediately on Send immediately, and drain on settle", async () => {
  const r = rig();
  try {
    r.write(A, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", content: "<USER_REQUEST>\nRun the build\n</USER_REQUEST>" },
    ]);
    r.screen("⠋ Building...\n────────────────────────────────────\n>\n────────────────────────────────────\nesc to cancel        auto · Gemini 4 Neon · xhigh");
    r.event({ terminals: [{ address: "t5", state: "live", foreground: { pid: 4000, name: "fish", argv: ["fish", "-ic", "agy"] }, status: { app: "antigravity", state: "working" } }] });

    const chat = new Chat({
      chat: "c-send-now",
      cwd: r.d,
      session: null,
      adapter: r.adapter,
      terminal: null,
      attachments: new Attachments(join(r.d, "att")),
      view: "t5",
      log: () => {},
    });
    chat.start(null);
    await chat.whenReady(5000);

    // Nothing queued yet -> no-op `{ sent: false }`.
    assert.deepEqual(await chat.op("queue_send_now", {}), { sent: false });

    // Queue a steering message while working -> held locally so it is editable AND sendable immediately.
    await chat.op("send", { text: "Stop and fix tests first" });
    await until(
      "steering queued with removable + steeringSendNow",
      () =>
        chat.state.queue.steering[0] === "Stop and fix tests first" &&
        chat.state.queue.steeringRemovable?.[0] === true &&
        chat.state.queue.steeringSendNow === true,
    );
    assert.equal(r.calls().filter((c) => c[0] === "send").length, 0, "held locally until sent now or turn ends");

    // Edit pulls the queued steer cleanly back out of the lane with its exact text.
    const editId = chat.state.queue.steeringIds![0]!;
    const edited = (await chat.op("queue_edit", { message: editId })) as { text: string; images: string[] };
    assert.equal(edited.text, "Stop and fix tests first");
    assert.equal(chat.state.queue.steering.length, 0);

    // Re-queue after editing and send immediately with default `alt+m`: clears box immediately, calls send then keys.
    await chat.op("send", { text: "Stop and fix lint first" });
    await until("re-queued steer", () => chat.state.queue.steering[0] === "Stop and fix lint first");
    assert.deepEqual(await chat.op("queue_send_now", {}), { sent: true });
    assert.equal(chat.state.queue.steering.length, 0, "steer box clears immediately after Send immediately");
    assert.equal(chat.state.queue.steeringSendNow, undefined);
    const afterDefault = r.calls();
    assert.deepEqual(afterDefault.at(-2), ["send", "--json", "t5", "Stop and fix lint first"]);
    assert.deepEqual(afterDefault.at(-1), ["keys", "--json", "t5", "alt+m"]);

    // Custom key shown on Antigravity's screen: presses that exact key (`ctrl+m`).
    await chat.op("send", { text: "Also update docs" });
    await until("queued second steer", () => chat.state.queue.steering[0] === "Also update docs");
    r.screen("⠋ Building...\nQueued (1) (ctrl+m to send immediately)\n  Also update docs\n────────────────────────────────────\n>\n────────────────────────────────────\nesc to cancel        auto · Gemini 4 Neon · xhigh");
    assert.deepEqual(await chat.op("queue_send_now", {}), { sent: true });
    assert.equal(chat.state.queue.steering.length, 0);
    const afterCustom = r.calls();
    assert.deepEqual(afterCustom.at(-2), ["send", "--json", "t5", "Also update docs"]);
    assert.deepEqual(afterCustom.at(-1), ["keys", "--json", "t5", "ctrl+m"]);

    // While blocked on a dialog, steeringSendNow turns off and queue_send_now refuses, while message stays safely queued.
    await chat.op("send", { text: "After approval run e2e" });
    await until("queued third steer", () => chat.state.queue.steering[0] === "After approval run e2e");
    r.screen(EDIT_APPROVAL);
    r.status("blocked");
    await until("blocked clears steeringSendNow", () => !chat.state.queue.steeringSendNow);
    await assert.rejects(chat.op("queue_send_now", {}), /can't send queued messages immediately/);

    // Returning to working restores steeringSendNow; settling naturally drains the held steer into `hc send`.
    r.screen("⠋ Building...\n────────────────────────────────────\n>\n────────────────────────────────────\nesc to cancel        auto · Gemini 4 Neon · xhigh");
    r.status("working");
    await until("working restores steeringSendNow", () => chat.state.queue.steeringSendNow === true);

    r.screen(IDLE_SCREEN);
    r.status("done");
    await until("queued steer drained on turn settle", () =>
      chat.state.queue.steering.length === 0 && r.calls().some((c) => c[0] === "send" && c[3] === "After approval run e2e"),
    );
    assert.deepEqual(await chat.op("queue_send_now", {}), { sent: false });

    await chat.shutdown();
  } finally {
    r.done();
  }
});

test("Antigravity `!` bang runs mirror live TUI output into a standalone you-bash card and deduplicate native SHELL_EXEC", async () => {
  const prevPoll = process.env.HERDR_CHAT_BANG_POLL_MS;
  process.env.HERDR_CHAT_BANG_POLL_MS = "30";
  const r = rig();
  try {
    const beforeScreen = [
      "Run this command:",
      "! sample-install --from ./dist",
      "────────────────────────────────────",
      "> Auto mode: edits & safe commands auto-approved",
      "────────────────────────────────────",
      "? for shortcuts        auto · Gemini 4 Neon · xhigh",
    ].join("\n");
    r.write(A, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", content: "<USER_REQUEST>\nBuild it\n</USER_REQUEST>" },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-4-neon-xhigh", content: "```bash\n! sample-install --from ./dist\n```" },
    ]);
    r.screen(beforeScreen);
    r.event({ terminals: [{ address: "t5", state: "live", foreground: { pid: 4000, name: "fish", argv: ["fish", "-ic", "agy"] }, status: { app: "antigravity", state: "idle" } }] });

    const chat = new Chat({
      chat: "c-bang-live",
      cwd: r.d,
      session: null,
      adapter: r.adapter,
      terminal: null,
      attachments: new Attachments(join(r.d, "att")),
      view: "t5",
      log: () => {},
    });
    chat.start(null);
    await chat.whenReady(5000);

    // Click "Run in Antigravity" (`echo: false`): immediately adds a standalone running you-bash card.
    const res = (await chat.op("send", { text: "! sample-install --from ./dist", mode: "auto", echo: false })) as { disposition: string };
    assert.equal(res.disposition, "handled");
    await until("live you-bash card running", () =>
      chat.timeline.items.some((it) => it.kind === "tool" && it.toolCallId.startsWith("you-bash-live-") && it.status === "running"),
    );

    // Stream intermediate TUI output while command is still running (`esc to cancel`).
    r.screen([
      "Run this command:",
      "! sample-install --from ./dist",
      "! sample-install --from ./dist",
      "Unpacking bundle...",
      "────────────────────────────────────",
      ">",
      "────────────────────────────────────",
      "esc to cancel        auto · Gemini 4 Neon · xhigh",
    ].join("\n"));
    await until("live output streamed", () =>
      chat.timeline.items.some((it) => it.kind === "tool" && it.toolCallId.startsWith("you-bash-live-") && it.output.includes("Unpacking bundle...")),
    );

    // Command completes and returns to idle prompt -> card settles with complete output and exitCode 0.
    r.screen([
      "Run this command:",
      "! sample-install --from ./dist",
      "! sample-install --from ./dist",
      "Unpacking bundle...",
      "Installed sample-app 1.2.3",
      "────────────────────────────────────",
      ">",
      "────────────────────────────────────",
      "? for shortcuts        auto · Gemini 4 Neon · xhigh",
    ].join("\n"));
    await until("live card settled done", () =>
      chat.timeline.items.some((it) => it.kind === "tool" && it.toolCallId.startsWith("you-bash-live-") && it.status === "done"),
    );
    const bashCard = chat.timeline.items.find((it) => it.kind === "tool" && it.toolCallId.startsWith("you-bash-live-")) as any;
    assert.equal(bashCard.detail.type, "bash");
    assert.equal(bashCard.detail.command, "sample-install --from ./dist");
    assert.equal(bashCard.detail.exitCode, 0);
    assert.equal(bashCard.output, "Unpacking bundle...\nInstalled sample-app 1.2.3");

    // If Antigravity later also writes a matching native SHELL_EXEC record, it deduplicates 1-to-1 instead of duplicating the card.
    r.write(A, [
      { step_index: 2, type: "SHELL_EXEC", status: "DONE", command: "sample-install --from ./dist", exit_code: 0, output: "Installed sample-app 1.2.3" },
    ]);
    await pause(250);
    assert.equal(chat.timeline.items.filter((it) => it.kind === "tool" && it.toolCallId.startsWith("you-bash-")).length, 1);

    // A failing `!` command captures its non-zero exit code and renders with status "error".
    const failBefore = [
      "Installed sample-app 1.2.3",
      "────────────────────────────────────",
      ">",
      "────────────────────────────────────",
      "? for shortcuts        auto · Gemini 4 Neon · xhigh",
    ].join("\n");
    r.screen(failBefore);
    await chat.op("send", { text: "! sample-check --strict", mode: "auto", echo: false });
    r.screen([
      "Installed sample-app 1.2.3",
      "! sample-check --strict",
      "error: assertion failed",
      "Exit code: 1",
      "────────────────────────────────────",
      ">",
      "────────────────────────────────────",
      "? for shortcuts        auto · Gemini 4 Neon · xhigh",
    ].join("\n"));
    await until("failed bang card settled", () =>
      chat.timeline.items.some((it) => it.kind === "tool" && it.detail.type === "bash" && it.detail.command === "sample-check --strict" && it.status === "error"),
    );
    const failCard = chat.timeline.items.find((it) => it.kind === "tool" && it.detail.type === "bash" && it.detail.command === "sample-check --strict") as any;
    assert.equal(failCard.detail.exitCode, 1);
    assert.equal(failCard.output, "error: assertion failed\nExit code: 1");

    await chat.shutdown();
  } finally {
    if (prevPoll === undefined) delete process.env.HERDR_CHAT_BANG_POLL_MS;
    else process.env.HERDR_CHAT_BANG_POLL_MS = prevPoll;
    r.done();
  }
});

test("Antigravity queues `!` bang runs and new-tab runs while working, drains them on settle, and waits for bang before follow-ups", async () => {
  const prevPoll = process.env.HERDR_CHAT_BANG_POLL_MS;
  process.env.HERDR_CHAT_BANG_POLL_MS = "30";
  const r = rig();
  try {
    r.write(A, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", content: "<USER_REQUEST>\nStart build\n</USER_REQUEST>" },
    ]);
    r.screen([
      "Working on build...",
      "────────────────────────────────────",
      ">",
      "────────────────────────────────────",
      "esc to cancel        auto · Gemini 4 Neon · xhigh",
    ].join("\n"));
    r.event({ terminals: [{ address: "t5", state: "live", foreground: { pid: 4000, name: "fish", argv: ["fish", "-ic", "agy"] }, status: { app: "antigravity", state: "working" } }] });

    const tabEvents: any[] = [];
    const chat = new Chat({
      chat: "c-bang-queue",
      cwd: r.d,
      session: null,
      adapter: r.adapter,
      terminal: null,
      attachments: new Attachments(join(r.d, "att")),
      view: "t5",
      log: () => {},
    });
    chat.sinks.push({
      patch: () => {},
      snapshot: () => {},
      toast: () => {},
      runTab: (info) => tabEvents.push(info),
      bye: () => {},
    });
    chat.start(null);
    await chat.whenReady(5000);
    await until("chat phase is working", () => chat.state.phase === "working");

    // 1. Queue `!` bang command while working (`echo: false`).
    const qBang = (await chat.op("send", { text: "! sample-build --fast", mode: "followUp", echo: false })) as { disposition: string };
    assert.equal(qBang.disposition, "queued");

    // 2. Queue two new-tab runs while working, and trigger `queue_run_now` on the second immediately.
    const qTab1 = (await chat.op("queue_tab", { commands: ["inapse-spaces repair"], space: "sp1", folder: "/tmp/demo" })) as { disposition: string; id: string };
    assert.equal(qTab1.disposition, "queued");
    const qTab2 = (await chat.op("queue_tab", { commands: ["echo now"], space: "sp1", folder: "/tmp/demo" })) as { disposition: string; id: string };
    assert.equal(qTab2.disposition, "queued");

    // 3. Queue a follow-up message after the bang + tab runs.
    const qMsg = (await chat.op("send", { text: "Check the build result", mode: "followUp" })) as { disposition: string };
    assert.equal(qMsg.disposition, "queued");

    assert.deepEqual(chat.state.queue.followUp, ["! sample-build --fast", "inapse-spaces repair", "echo now", "Check the build result"]);
    assert.deepEqual(chat.state.queue.followUpKinds, ["bang", "tab", "tab", "message"]);

    // Tab rows cannot be edited in composer; bang & tab rows cannot move to steer mid-turn.
    await assert.rejects(() => chat.op("queue_edit", { message: qTab1.id }), /cannot|not edited/i);
    await assert.rejects(() => chat.op("queue_move", { message: chat.state.queue.followUpIds![0], to: "steer" }), /can't steer/i);
    await assert.rejects(() => chat.op("queue_move", { message: qTab1.id, to: "steer" }), /can't steer/i);

    // Pop second tab run early via `queue_run_now`.
    const popped = (await chat.op("queue_run_now", { message: qTab2.id })) as { id: string; commands: string[]; space: string | null; folder: string | null };
    assert.deepEqual(popped, { id: qTab2.id, commands: ["echo now"], space: "sp1", folder: "/tmp/demo" });
    assert.deepEqual(chat.state.queue.followUp, ["! sample-build --fast", "inapse-spaces repair", "Check the build result"]);

    // Turn settles -> bang command runs first as live you-bash card; tab & follow-up message wait until bang settles!
    r.screen(IDLE_SCREEN);
    r.status("done");
    await until("queued bang started live card", () =>
      chat.timeline.items.some((it) => it.kind === "tool" && it.toolCallId.startsWith("you-bash-live-") && it.detail.type === "bash" && it.detail.command === "sample-build --fast"),
    );
    // Keep bang visibly running on screen and verify follow-up message hasn't been sent yet!
    r.screen([
      "! sample-build --fast",
      "Building...",
      "────────────────────────────────────",
      ">",
      "────────────────────────────────────",
      "esc to cancel        auto · Gemini 4 Neon · xhigh",
    ].join("\n"));
    await pause(120);
    assert.equal(r.calls().some((c) => c[0] === "send" && c[3] === "Check the build result"), false, "follow-up waits for bang command to finish");
    assert.equal(tabEvents.length, 0, "queued tab also waits behind active bang command");

    // Bang command finishes -> queued tab emits `runTab`, then follow-up message is sent!
    r.screen([
      "! sample-build --fast",
      "Building...",
      "Done!",
      "────────────────────────────────────",
      ">",
      "────────────────────────────────────",
      "? for shortcuts        auto · Gemini 4 Neon · xhigh",
    ].join("\n"));
    await until("queued tab fired and follow-up message sent", () =>
      tabEvents.length === 1 && r.calls().some((c) => c[0] === "send" && c[3] === "Check the build result"),
    );
    assert.deepEqual(tabEvents[0], { id: qTab1.id, commands: ["inapse-spaces repair"], space: "sp1", folder: "/tmp/demo" });
    assert.deepEqual(chat.state.queue, { steering: [], followUp: [] });
    // Bang ran with `echo: false`: no `! sample-build --fast` user bubble on the timeline.
    assert.equal(chat.timeline.items.some((it) => it.kind === "user" && it.text.includes("sample-build")), false);

    await chat.shutdown();
  } finally {
    if (prevPoll === undefined) delete process.env.HERDR_CHAT_BANG_POLL_MS;
    else process.env.HERDR_CHAT_BANG_POLL_MS = prevPoll;
    r.done();
  }
});

test("Antigravity live steps (update_steps), steps-tree activity ticker, and background tasks surface in Chat state with live log detail", async () => {
  const prevWork = process.env.HERDR_CHAT_WORK_STATUS_MS;
  const prevTail = process.env.HERDR_CHAT_TAIL_MS;
  process.env.HERDR_CHAT_WORK_STATUS_MS = "35";
  process.env.HERDR_CHAT_TAIL_MS = "35";
  const r = rig();
  try {
    const taskLog = join(r.d, "agy-data", "brain", A, ".system_generated", "tasks", "task-213.log");
    mkdirSync(dirname(taskLog), { recursive: true });
    writeFileSync(taskLog, "Running suite...\n✔ 480 passed\n");

    const startedIso = new Date().toISOString();
    r.write(A, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: startedIso, content: "<USER_REQUEST>\nShip selection notify\n</USER_REQUEST>" },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: startedIso,
        model: "gemini-4-neon-xhigh",
        tool_calls: [
          {
            name: "update_steps",
            args: {
              steps: JSON.stringify([
                { title: "Add selection helpers", status: "done" },
                { title: "Wire Ctrl+L notification", status: "done" },
                { title: "Run unit tests", status: "in_progress" },
                { title: "Build and install", status: "pending" },
              ]),
            },
          },
          {
            name: "run_command",
            args: {
              CommandLine: JSON.stringify("npm test"),
              toolSummary: JSON.stringify("Run full test suite"),
            },
          },
        ],
      },
      { step_index: 2, type: "GENERIC", status: "DONE", created_at: startedIso, content: "OK" },
      {
        step_index: 3,
        type: "GENERIC",
        status: "RUNNING",
        created_at: startedIso,
        content: [
          `Created At: ${startedIso}`,
          `Tool is running as a background task with task id: ${A}/task-213`,
          "Task Description: npm test",
          `Task logs are available at: file://${taskLog}`,
        ].join("\n"),
      },
    ]);

    r.screen([
      "⣿ 2/4 steps · Checking test failures across host modules... 13s",
      "  └ ✓ Add selection helpers",
      "    ✓ Wire Ctrl+L notification",
      "    ● Run unit tests",
      "    ○ Build and install",
      "────────────────────────────────────────────────────────────────────────",
      ">",
      "────────────────────────────────────────────────────────────────────────",
      "  ● [07:52:01] npm test running",
      "────────────────────────────────────────────────────────────────────────",
      "esc to cancel               auto · Gemini 4 Neon · xhigh · 1 task(s) · /tasks",
    ].join("\n"));

    r.event({
      terminals: [{
        address: "t5",
        state: "live",
        foreground: { pid: 4000, name: "fish", argv: ["fish", "-ic", "agy"] },
        status: { app: "antigravity", state: "working" },
      }],
    });

    const chat = new Chat({
      chat: "c-agy-steps-bg",
      cwd: r.d,
      session: null,
      adapter: r.adapter,
      terminal: null,
      attachments: new Attachments(join(r.d, "att")),
      view: "t5",
      log: () => {},
    });
    chat.sinks.push({ patch: () => {}, snapshot: () => {}, toast: () => {}, bye: () => {} });
    chat.start(null);
    await chat.whenReady(5000);

    // 1. Plan replayed from history `update_steps` without noisy raw `update_steps` tool card.
    await until("plan populated from history", () => (chat.state.plan?.steps.length ?? 0) === 4);
    assert.deepEqual(chat.state.plan, {
      steps: [
        { text: "Add selection helpers", status: "completed" },
        { text: "Wire Ctrl+L notification", status: "completed" },
        { text: "Run unit tests", status: "in_progress" },
        { text: "Build and install", status: "pending" },
      ],
    });
    assert.equal(chat.timeline.items.some((i) => i.kind === "tool" && i.name === "update_steps"), false);
    assert.ok(chat.timeline.items.some((i) => i.kind === "notice" && i.source === "plan" && /Plan created · 4 steps/.test(i.text)));

    // 2. Live thinking activity ticker parsed cleanly above steps tree and stacked background task box.
    await until("activityText populated", () => chat.state.activityText === "2/4 steps · Checking test failures across host modules... 13s");
    assert.equal(chat.state.model?.name, "Gemini 4 Neon");
    assert.equal(chat.state.thinking, "xhigh");

    // 3. Background task surfaced with live log activity and expandable detail.
    await until("background task surfaced", () => (chat.state.background?.tasks.length ?? 0) === 1);
    assert.equal(chat.state.background!.shells, 1);
    assert.equal(chat.state.background!.tasks[0]!.id, "task-213");
    assert.equal(chat.state.background!.tasks[0]!.title, "npm test");
    assert.equal(chat.state.background!.tasks[0]!.activity, "✔ 480 passed");
    const detail = (await chat.op("background_detail", { task: "task-213" })) as { detail: any };
    assert.ok(detail.detail);
    assert.equal(detail.detail.title, "npm test");
    assert.equal(detail.detail.outputFile, taskLog);
    assert.match(detail.detail.output, /✔ 480 passed/);

    // 4. Live update_steps advances plan to 3/4, and SYSTEM_MESSAGE finishes background task.
    r.write(A, [
      {
        step_index: 4,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: new Date().toISOString(),
        content: `<SYSTEM_MESSAGE>\nTask id "${A}/task-213" finished with result:\nCommand exited with code 0.\nLog: file://${taskLog}\n</SYSTEM_MESSAGE>`,
      },
      {
        step_index: 5,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date().toISOString(),
        tool_calls: [{
          name: "update_steps",
          args: {
            steps: JSON.stringify([
              { title: "Add selection helpers", status: "done" },
              { title: "Wire Ctrl+L notification", status: "done" },
              { title: "Run unit tests", status: "done" },
              { title: "Build and install", status: "in_progress" },
            ]),
          },
        }],
      },
      { step_index: 6, type: "GENERIC", status: "DONE", created_at: new Date().toISOString(), content: "OK" },
    ]);
    await until("plan advanced to 3/4", () => chat.state.plan?.steps[2]?.status === "completed" && chat.state.plan?.steps[3]?.status === "in_progress");
    await until("background task marked done", () => chat.state.background?.tasks[0]?.state === "done" && chat.state.background?.shells === 0);

    // 5. Enriched `3/4 steps · Running command... 5s` turns into `$ npm run build · ... · 5s` without losing step prefix.
    r.write(A, [
      {
        step_index: 7,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date().toISOString(),
        tool_calls: [{ name: "run_command", args: { CommandLine: JSON.stringify("npm run build"), toolSummary: JSON.stringify("Build release tarball") } }],
      },
    ]);
    r.screen([
      "⣻  3/4 steps · Running command... 5s",
      "  ⎿  ✓ Add selection helpers",
      "     ✓ Wire Ctrl+L notification",
      "     ✓ Run unit tests",
      "     ● Build and install",
      "────────────────────────────────────────────────────────────────────────",
      ">",
      "────────────────────────────────────────────────────────────────────────",
      "esc to cancel                               auto · Gemini 4 Neon · xhigh",
    ].join("\n"));
    await until("enriched step-prefixed command activity", () =>
      chat.state.activityText === "3/4 steps · $ npm run build · Build release tarball · 5s",
    );

    await chat.shutdown();
  } finally {
    if (prevWork === undefined) delete process.env.HERDR_CHAT_WORK_STATUS_MS;
    else process.env.HERDR_CHAT_WORK_STATUS_MS = prevWork;
    if (prevTail === undefined) delete process.env.HERDR_CHAT_TAIL_MS;
    else process.env.HERDR_CHAT_TAIL_MS = prevTail;
    r.done();
  }
});

test("Antigravity screen steps act as live fallback before update_steps lands in transcript, then yield to full transcript titles", async () => {
  const prevWork = process.env.HERDR_CHAT_WORK_STATUS_MS;
  const prevTail = process.env.HERDR_CHAT_TAIL_MS;
  process.env.HERDR_CHAT_WORK_STATUS_MS = "35";
  process.env.HERDR_CHAT_TAIL_MS = "35";
  const r = rig();
  try {
    r.write(A, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", content: "<USER_REQUEST>\nRefactor parser\n</USER_REQUEST>" },
    ]);
    r.screen([
      "⠋ 1/2 steps · Thinking...",
      "  ⎿  ✓ Inspect parser",
      "     ● Update regexes",
      "────────────────────────────────────────────────────────────────────────",
      ">",
      "────────────────────────────────────────────────────────────────────────",
      "esc to cancel                               auto · Gemini 4 Neon · xhigh",
    ].join("\n"));
    r.event({
      terminals: [{
        address: "t5",
        state: "live",
        foreground: { pid: 4000, name: "fish", argv: ["fish", "-ic", "agy"] },
        status: { app: "antigravity", state: "working" },
      }],
    });

    const chat = new Chat({
      chat: "c-agy-screen-plan",
      cwd: r.d,
      session: null,
      adapter: r.adapter,
      terminal: null,
      attachments: new Attachments(join(r.d, "att")),
      view: "t5",
      log: () => {},
    });
    chat.sinks.push({ patch: () => {}, snapshot: () => {}, toast: () => {}, bye: () => {} });
    chat.start(null);
    await chat.whenReady(5000);

    await until("screen fallback plan surfaced", () => (chat.state.plan?.steps.length ?? 0) === 2);
    assert.deepEqual(chat.state.plan, {
      steps: [
        { text: "Inspect parser", status: "completed" },
        { text: "Update regexes", status: "in_progress" },
      ],
    });

    // Once transcript emits authoritative full titles, screen fallback stops overwriting them.
    r.write(A, [
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{
          name: "update_steps",
          args: {
            steps: JSON.stringify([
              { title: "Inspect parser thoroughly", status: "done" },
              { title: "Update regexes and add tests", status: "in_progress" },
            ]),
          },
        }],
      },
      { step_index: 2, type: "GENERIC", status: "DONE", content: "OK" },
    ]);
    await until("transcript plan overrode fallback", () => chat.state.plan?.steps[0]?.text === "Inspect parser thoroughly");
    await pause(100);
    assert.equal(chat.state.plan?.steps[1]?.text, "Update regexes and add tests");

    await chat.shutdown();
  } finally {
    if (prevWork === undefined) delete process.env.HERDR_CHAT_WORK_STATUS_MS;
    else process.env.HERDR_CHAT_WORK_STATUS_MS = prevWork;
    if (prevTail === undefined) delete process.env.HERDR_CHAT_TAIL_MS;
    else process.env.HERDR_CHAT_TAIL_MS = prevTail;
    r.done();
  }
});

test("Antigravity live swarm streams worker thinking, board posts, and worker approval cards without bogus autonomous notices", async () => {
  const prevWork = process.env.HERDR_CHAT_WORK_STATUS_MS;
  const prevTail = process.env.HERDR_CHAT_TAIL_MS;
  const prevSession = process.env.HERDR_CHAT_SESSION_MS;
  process.env.HERDR_CHAT_WORK_STATUS_MS = "30";
  process.env.HERDR_CHAT_TAIL_MS = "30";
  process.env.HERDR_CHAT_SESSION_MS = "100";
  const r = rig();
  try {
    const WORKER_ID = "22222222-2222-4222-8222-222222222222";
    const swarmDir = join(r.d, "agy-data", "brain", A, ".system_generated", "swarm");
    mkdirSync(swarmDir, { recursive: true });
    writeFileSync(
      join(swarmDir, "members.json"),
      JSON.stringify({
        title: "Gateway Swarm",
        members: {
          coordinator: { conversation_id: A, model: "gemini-4-neon", role: "coordinator", wake_mode: "mentions", last_read_seq: 1, killed: false },
          backend: { conversation_id: WORKER_ID, model: "gemini-4-neon", role: "worker", wake_mode: "", last_read_seq: 1, killed: false },
        },
      }),
    );
    writeFileSync(
      join(swarmDir, "board.jsonl"),
      `${JSON.stringify({ seq: 1, agent: "coordinator", text: "@backend start implementation", time: "2026-12-08 10:00:00", channel: "main" })}\n`,
    );
    r.write(WORKER_ID, [
      { step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "read_file", args: { Path: JSON.stringify("/repo/api.ts") } }] },
    ]);
    r.write(A, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", content: "<USER_REQUEST>\nRun /swarm\n</USER_REQUEST>" },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "swarm_wait", args: { mode: JSON.stringify("mentions") } }] },
    ]);
    // 1. Coordinator thinking above Swarm footer box must still be parsed cleanly.
    r.screen([
      "⡿  Coordinating backend rollout... 4s",
      "────────────────────────────────────────────────────────────────────────",
      ">",
      "────────────────────────────────────────────────────────────────────────",
      "  ● Swarm(Gateway Swarm) @backend started · 1 posts",
      "  ● Agent(worker: Swarm Worker (backend)) Auditing gateway routes... · 1m10s",
      "────────────────────────────────────────────────────────────────────────",
      "esc to cancel          auto · Gemini 4 Neon · xhigh · 1 subagent(s)",
    ].join("\n"));
    r.event({
      terminals: [{
        address: "t5",
        state: "live",
        foreground: { pid: 4000, name: "fish", argv: ["fish", "-ic", "agy"] },
        status: { app: "antigravity", state: "working" },
      }],
    });

    const chat = new Chat({
      chat: "c-agy-swarm-live",
      cwd: r.d,
      session: null,
      adapter: r.adapter,
      terminal: null,
      attachments: new Attachments(join(r.d, "att")),
      view: "t5",
      log: () => {},
    });
    chat.sinks.push({ patch: () => {}, snapshot: () => {}, toast: () => {}, bye: () => {} });
    chat.start(null);
    await chat.whenReady(5000);

    await until("coordinator thinking surfaced despite Swarm footer", () =>
      chat.state.activityText === "Coordinating backend rollout... 4s"
      && chat.state.model?.name === "Gemini 4 Neon"
      && chat.state.thinking === "xhigh",
    );
    await until("worker thinking streamed into activityLog", () =>
      chat.state.activityLog.some((e) => e.text === "@backend · Auditing gateway routes..."),
    );

    // 2. Coordinator parks in swarm_wait (no braille spinner) -> activityText falls back to live worker thinking,
    //    and a new board post streams into activityLog.
    appendFileSync(
      join(swarmDir, "board.jsonl"),
      `${JSON.stringify({ seq: 2, agent: "backend", text: "@coordinator API endpoints ready for review", time: "2026-12-08 10:02:00", channel: "main" })}\n`,
    );
    r.screen([
      "● Waiting for swarm @mentions",
      "────────────────────────────────────────────────────────────────────────",
      ">",
      "────────────────────────────────────────────────────────────────────────",
      "  ● Swarm(Gateway Swarm) @backend API endpoints ready · 2 posts",
      "  ● Agent(worker: Swarm Worker (backend)) Writing unit tests for auth... · 2m05s",
      "────────────────────────────────────────────────────────────────────────",
      "esc to cancel          auto · Gemini 4 Neon · xhigh · 1 subagent(s)",
    ].join("\n"));

    await until("live worker activity replaces silent swarm_wait", () =>
      chat.state.activityText === "@backend · Writing unit tests for auth...",
    );
    await until("new board post appears in activityLog", () =>
      chat.state.activityLog.some((e) => e.text.includes("Board #2 @backend: @coordinator API endpoints ready")),
    );

    // 3. Worker approval callout surfaces native Chat dialog card and approving sends ctrl+k.
    r.screen([
      "┃ worker needs approval for Bash",
      "┃ ● Bash(pnpm test)",
      "┃ ctrl+k approve · alt+j manage",
      "────────────────────────────────────────────────────────────────────────",
      ">",
      "────────────────────────────────────────────────────────────────────────",
      "  ● Swarm(Gateway Swarm) Waiting on verification · 2 posts",
      "  ● Agent(worker: Swarm Worker (backend)) Blocked · Bash · 2m15s",
      "────────────────────────────────────────────────────────────────────────",
      "? for shortcuts        auto · Gemini 4 Neon · xhigh · 1 subagent(s)",
    ].join("\n"));

    const permDialog = () => {
      const dlg = chat.state.dialog;
      return dlg && dlg.method === "permission" ? dlg : null;
    };
    await until("worker approval card surfaced", () =>
      permDialog()?.title === "@backend needs approval for Bash"
      && chat.state.swarm?.counts.blocked === 1,
    );
    assert.deepEqual(
      permDialog()!.choices.map((c) => c.label),
      ["Approve (ctrl+k)", "Manage / Deny (alt+j)"],
    );

    const dialogId = permDialog()!.id;
    r.adapter.answer(dialogId, { choice: "r0" });
    await until("ctrl+k sent to approve worker", () =>
      r.calls().some((c) => c[0] === "keys" && c.includes("ctrl+k")),
    );

    // 4. Swarm wakeup (idle -> working without user send) keeps activityLog and emits NO autonomous notice.
    r.screen([
      "────────────────────────────────────────────────────────────────────────",
      ">",
      "────────────────────────────────────────────────────────────────────────",
      "  ● Swarm(Gateway Swarm) Running · 2 posts",
      "  ● Agent(worker: Swarm Worker (backend)) Generating · 2m30s",
      "────────────────────────────────────────────────────────────────────────",
      "? for shortcuts        auto · Gemini 4 Neon · xhigh · 1 subagent(s)",
    ].join("\n"));
    r.status("idle");
    await until("settled to idle", () => chat.state.phase === "idle");
    const countBeforeWake = chat.state.activityLog.length;
    assert.ok(countBeforeWake > 0);
    r.status("working");
    await until("resumed working on swarm wakeup", () => chat.state.phase === "working");
    assert.ok(chat.state.activityLog.length >= countBeforeWake, "swarm wakeup should keep activityLog intact");
    assert.equal(
      chat.timeline.items.some((it) => it.kind === "notice" && /started a run on its own/i.test(it.text)),
      false,
      "swarm wakeup must not emit bogus autonomous-run notice",
    );

    await chat.shutdown();
  } finally {
    if (prevWork === undefined) delete process.env.HERDR_CHAT_WORK_STATUS_MS;
    else process.env.HERDR_CHAT_WORK_STATUS_MS = prevWork;
    if (prevTail === undefined) delete process.env.HERDR_CHAT_TAIL_MS;
    else process.env.HERDR_CHAT_TAIL_MS = prevTail;
    if (prevSession === undefined) delete process.env.HERDR_CHAT_SESSION_MS;
    else process.env.HERDR_CHAT_SESSION_MS = prevSession;
    r.done();
  }
});

test("Antigravity hardens idle sends against unpolled inline surveys, menus, late-popped surveys, and swallowed pastes", async () => {
  const prevVerify = process.env.HERDR_CHAT_SEND_VERIFY_MS;
  const prevTail = process.env.HERDR_CHAT_TAIL_MS;
  const prevSession = process.env.HERDR_CHAT_SESSION_MS;
  process.env.HERDR_CHAT_SEND_VERIFY_MS = "320";
  process.env.HERDR_CHAT_TAIL_MS = "30";
  process.env.HERDR_CHAT_SESSION_MS = "5000"; // deliberately slow so syncFromScreen() hasn't pre-cached survey state

  const r = rig({ sent: true });
  try {
    r.write(A, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", content: "<USER_REQUEST>\nInitial\n</USER_REQUEST>" },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-4-neon-xhigh", content: "Done." },
    ]);
    r.event({
      terminals: [{
        address: "t5",
        state: "live",
        foreground: { pid: 4000, name: "fish", argv: ["fish", "-ic", "agy"] },
        status: { app: "antigravity", state: "idle" },
      }],
    });

    const rejected: Array<{ clientSendId?: string; text: string; images: string[]; reason: string }> = [];
    const chat = new Chat({
      chat: "c-agy-send-harden",
      cwd: r.d,
      session: null,
      adapter: r.adapter,
      terminal: null,
      attachments: new Attachments(join(r.d, "att")),
      view: "t5",
      log: () => {},
    });
    chat.sinks.push({
      patch: () => {},
      snapshot: () => {},
      toast: () => {},
      sendRejected: (info) => rejected.push(info),
      bye: () => {},
    });
    chat.start(null);
    await chat.whenReady(5000);

    // 1. Pre-send live check: survey appears AFTER startup (before syncFromScreen polls).
    //    Sending must read live screen, press `0` to skip the survey, and then deliver the prompt.
    const surveyScreen = [
      "  Replaced rectangular masks with 2-pass silhouette union.",
      "",
      " How's the CLI experience so far? Help us improve:",
      " [1] Good  [2] Fine  [3] Bad  [0] Skip",
      "? for shortcuts        auto · Gemini 4 Neon · xhigh",
    ].join("\n");
    r.screen(surveyScreen);
    writeFileSync(join(r.d, "survey-dismiss.txt"), IDLE_SCREEN);

    const s1 = (await chat.op("send", { text: "Check cartoon bubble clipping", clientSendId: "cs-1" })) as { disposition: string };
    assert.equal(s1.disposition, "started");
    const calls1 = r.calls();
    const keyIdx = calls1.findIndex((c) => c[0] === "keys" && c.includes("0"));
    const sendIdx = calls1.findIndex((c) => c[0] === "send" && c.at(-1) === "Check cartoon bubble clipping");
    assert.ok(keyIdx >= 0 && sendIdx > keyIdx, "must dismiss inline survey with `0` BEFORE calling `hc send`");
    r.status("working");
    await until("turn 1 status working", () => (r.adapter as any).status === "working");
    r.write(A, [
      { step_index: 2, type: "USER_INPUT", status: "DONE", content: "<USER_REQUEST>\nCheck cartoon bubble clipping\n</USER_REQUEST>" },
      { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-4-neon-xhigh", content: "Fixed clipping." },
    ]);
    await until("turn 1 answer", () => chat.timeline.items.some((it) => it.kind === "assistant" && it.text.includes("Fixed clipping.")));
    r.status("idle");
    await until("turn 1 settled", () => chat.state.phase === "idle" && (r.adapter as any).status === "idle");

    // 2. Open slash menu (`/model` / `/config` overlay) in terminal while status is idle -> refuses cleanly before pasting.
    r.screen([
      "────────────────────────────────────────────────────────────────────────",
      ">",
      "────────────────────────────────────────────────────────────────────────",
      "Switch Model",
      "> Gemini 4 Neon (current)",
      "Keyboard: ↑/↓ Navigate  enter Select  esc Go Back",
    ].join("\n"));
    await assert.rejects(
      () => chat.op("send", { text: "Don't paste into model picker" }),
      /menu open in its terminal/i,
    );
    assert.equal(chat.state.phase, "idle");
    assert.equal(
      chat.timeline.items.some((it) => it.kind === "user" && it.text.includes("Don't paste into model picker")),
      false,
      "refused send must roll back optimistic user item",
    );

    // 3. Late-popped survey race: screen is at IDLE_SCREEN during pre-send check, but survey pops up right as `hc send` runs
    //    and swallows the first paste. `watchSentAcceptance` detects the survey, skips with `0`, and retries `hc send` once!
    r.screen(IDLE_SCREEN);
    writeFileSync(join(r.d, "after-send-screen.txt"), surveyScreen);
    writeFileSync(join(r.d, "survey-dismiss.txt"), IDLE_SCREEN);
    const sendsBeforeRetry = r.calls().filter((c) => c[0] === "send" && c.at(-1) === "Retry across late survey").length;
    await chat.op("send", { text: "Retry across late survey", clientSendId: "cs-late" });
    await until(
      "auto-retried send after dismissing late survey",
      () => r.calls().filter((c) => c[0] === "send" && c.at(-1) === "Retry across late survey").length === sendsBeforeRetry + 2,
    );
    r.status("working");
    await until("late-survey retry status working", () => (r.adapter as any).status === "working");
    r.write(A, [
      { step_index: 4, type: "USER_INPUT", status: "DONE", content: "<USER_REQUEST>\nRetry across late survey\n</USER_REQUEST>" },
      { step_index: 5, type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-4-neon-xhigh", content: "Received after retry." },
    ]);
    await until("late-survey retry turn answered", () =>
      chat.timeline.items.some((it) => it.kind === "assistant" && it.text.includes("Received after retry.")),
    );
    r.status("idle");
    await until("late-survey retry settled", () => chat.state.phase === "idle" && (r.adapter as any).status === "idle");
    assert.equal(rejected.length, 0);

    // 4. Completely swallowed `hc send` (e.g. TUI ignored paste and stayed idle with zero USER_INPUT):
    //    rolls back optimistic user item, un-wedges phase from "working" back to "idle", and fires sendRejected!
    r.screen(IDLE_SCREEN);
    await chat.op("send", { text: "Swallowed by TUI", clientSendId: "cs-drop" });
    assert.equal(chat.state.phase, "working");
    assert.equal(chat.timeline.items.some((it) => it.kind === "user" && it.text === "Swallowed by TUI"), true);

    await until("swallowed send rolled back to idle and reported via sendRejected", () =>
      chat.state.phase === "idle" && rejected.some((x) => x.clientSendId === "cs-drop"),
    );
    assert.equal(
      chat.timeline.items.some((it) => it.kind === "user" && it.text === "Swallowed by TUI"),
      false,
      "rolled-back send must be removed from ChatView timeline so it matches CLI",
    );
    assert.equal(rejected[0]!.text, "Swallowed by TUI");
    assert.match(rejected[0]!.reason, /didn't receive the message/i);

    await chat.shutdown();
  } finally {
    if (prevVerify === undefined) delete process.env.HERDR_CHAT_SEND_VERIFY_MS;
    else process.env.HERDR_CHAT_SEND_VERIFY_MS = prevVerify;
    if (prevTail === undefined) delete process.env.HERDR_CHAT_TAIL_MS;
    else process.env.HERDR_CHAT_TAIL_MS = prevTail;
    if (prevSession === undefined) delete process.env.HERDR_CHAT_SESSION_MS;
    else process.env.HERDR_CHAT_SESSION_MS = prevSession;
    r.done();
  }
});

test("Antigravity flushes live WAL DB-only fatal errors across step gaps before run_settled and recovers via --force", async () => {
  const { createRequire } = await import("node:module");
  const req = createRequire(import.meta.url);
  let DatabaseSync: any = null;
  try {
    DatabaseSync = req(`node:${"sqlite"}`)?.DatabaseSync ?? null;
  } catch {}
  if (!DatabaseSync) return;

  const pbVarint = (n: number): Buffer => {
    const bytes: number[] = [];
    let v = n;
    while (v >= 0x80) {
      bytes.push((v & 0x7f) | 0x80);
      v = Math.floor(v / 128);
    }
    bytes.push(v);
    return Buffer.from(bytes);
  };
  const pbTag = (field: number, wire: number): Buffer => pbVarint(field * 8 + wire);
  const pbVarField = (field: number, val: number): Buffer => Buffer.concat([pbTag(field, 0), pbVarint(val)]);
  const pbBytesField = (field: number, data: Buffer | string): Buffer => {
    const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    return Buffer.concat([pbTag(field, 2), pbVarint(buf.length), buf]);
  };

  const r = rig();
  let writer: any = null;
  try {
    r.write(A, [
      { step_index: 6, type: "USER_INPUT", status: "DONE", content: "<USER_REQUEST>\nRun checks\n</USER_REQUEST>" },
      {
        step_index: 7,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-neon-xhigh",
        tool_calls: [{ name: "run_command", args: { CommandLine: '"npm test"' } }],
      },
    ]);

    const dbDir = join(r.d, "agy-data", "conversations");
    mkdirSync(dbDir, { recursive: true });
    const dbPath = join(dbDir, `${A}.db`);
    writer = new DatabaseSync(dbPath);
    writer.exec("PRAGMA journal_mode = WAL; CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB);");

    r.event({
      terminals: [{
        address: "t5",
        state: "live",
        foreground: { pid: 4000, name: "fish", argv: ["fish", "-ic", "agy"] },
        status: { app: "antigravity", state: "working" },
      }],
    });

    const chat = new Chat({
      chat: "c-agy-wal-fatal",
      cwd: r.d,
      session: null,
      adapter: r.adapter,
      terminal: null,
      attachments: new Attachments(join(r.d, "att")),
      view: "t5",
      log: () => {},
    });
    chat.sinks.push({ patch: () => {}, snapshot: () => {}, toast: () => {}, bye: () => {} });
    chat.start(null);
    await chat.whenReady(5000);
    await until("chat working with pending tool", () =>
      chat.state.phase === "working" && chat.timeline.items.some((it) => it.kind === "tool" && it.status === "running"),
    );

    // Queue a held follow-up while working; on fatal error it must return to editorText instead of draining.
    await chat.op("send", { text: "Deploy if green", mode: "followUp" });
    assert.deepEqual(chat.state.queue.followUp, ["Deploy if green"]);

    // Commit fatal step_type=17 at gapped idx=10 into WAL (writer stays open, uncheckpointed!).
    const errInfoJson = JSON.stringify({
      "@type": "type.googleapis.com/google.rpc.ErrorInfo",
      reason: "VALIDATION_REQUIRED",
      metadata: {
        validation_error_message: "Verify your account to continue.",
        validation_url_link_text: "Verify your account",
        validation_url: "https://example.test/verify?id=10",
      },
    });
    const errDetails = Buffer.concat([
      pbBytesField(1, "Verification Required"),
      pbBytesField(2, "PERMISSION_DENIED (code 403): Verify your account to continue."),
      pbBytesField(6, "5facf3ae-0fe8-4452-800e-7c19eb7652f6-182"),
      pbVarField(7, 403),
      pbBytesField(10, errInfoJson),
    ]);
    const verifyPayload = Buffer.concat([
      pbVarField(1, 17),
      pbVarField(4, 3),
      pbBytesField(24, Buffer.concat([pbBytesField(3, errDetails), pbVarField(5, 1)])),
    ]);
    writer.prepare("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)").run(10, 17, 3, verifyPayload);

    r.screen([
      "⚠ Verification Required",
      "Error ID: 5facf3ae-0fe8-4452-800e-7c19eb7652f6-182",
      "",
      IDLE_SCREEN,
    ].join("\n"));
    r.status("error");

    await until("fatal DB error settled before run_settled", () =>
      chat.state.phase === "idle" && chat.state.quotaWarning?.title === "Verification Required",
    );
    const interruptedTool = chat.timeline.items.find((it) => it.kind === "tool");
    assert.equal(interruptedTool?.kind === "tool" ? interruptedTool.status : null, "error");
    const errAssistant = chat.timeline.items.filter((it) => it.kind === "assistant").at(-1);
    assert.equal(errAssistant?.kind === "assistant" ? errAssistant.stopReason : null, "error");
    assert.equal(chat.state.quotaWarning?.links?.[0]?.url, "https://example.test/verify?id=10");
    assert.deepEqual(chat.state.queue.followUp, []);
    assert.equal(chat.state.editorText, "Deploy if green");

    // Sending recovery prompt across settled `"error"` status uses `--force`.
    await chat.op("send", { text: "Continue now that account is verified" });
    assert.ok(
      r.calls().some((c) => c[0] === "send" && c.includes("--force") && c.at(-1) === "Continue now that account is verified"),
      "must pass --force to hc send when recovering from settled error status at prompt",
    );

    await chat.shutdown();
  } finally {
    try { writer?.close(); } catch {}
    r.done();
  }
});

test("revisiting an idle Antigravity session loads history once without dumping notices or filling activityLog", async () => {
  const r = rig();
  try {
    const t0 = Date.now() - 60_000;
    const iso = (s: number) => new Date(t0 + s * 1000).toISOString();
    r.write(A, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: iso(0), content: "<USER_REQUEST>\nVerify and commit\n</USER_REQUEST>" },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: iso(1),
        model: "gemini-4-neon-xhigh",
        input_tokens: 4000,
        output_tokens: 120,
        tool_calls: [
          {
            name: "update_steps",
            args: { steps: JSON.stringify([{ title: "Run tests", status: "in_progress" }, { title: "Commit", status: "pending" }]) },
          },
          { name: "run_command", args: { CommandLine: JSON.stringify("git status -s") } },
        ],
      },
      { step_index: 2, type: "GENERIC", status: "DONE", created_at: iso(2), content: "OK" },
      { step_index: 3, type: "GENERIC", status: "DONE", created_at: iso(3), content: "Tool is running as a background task with task id: conv/task-837" },
      { step_index: 4, type: "SYSTEM_MESSAGE", status: "DONE", created_at: iso(8), content: 'Task id "conv/task-837" finished with result:\nCommand exited with code 0.' },
      {
        step_index: 5,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: iso(9),
        model: "gemini-4-neon-xhigh",
        input_tokens: 5000,
        output_tokens: 80,
        tool_calls: [{ name: "run_command", args: { CommandLine: JSON.stringify("npm test") } }],
      },
      { step_index: 6, type: "GENERIC", status: "DONE", created_at: iso(10), content: "Tool is running as a background task with task id: conv/task-929" },
      { step_index: 7, type: "SYSTEM_MESSAGE", status: "DONE", created_at: iso(12), content: 'Task id "conv/task-929" was canceled with result:\ncanceled' },
      { step_index: 8, type: "SYSTEM_MESSAGE", status: "DONE", created_at: iso(15), content: 'Task id "conv/task-1320" finished with result:\nCommand exited with code 0.' },
      {
        step_index: 9,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: iso(16),
        model: "gemini-4-neon-xhigh",
        input_tokens: 6000,
        output_tokens: 200,
        content: "All wrapped up and committed.",
      },
    ]);
    r.event({
      terminals: [{
        address: "t5",
        state: "live",
        foreground: { pid: 4000, name: "fish", argv: ["fish", "-ic", "agy"] },
        status: { app: "antigravity", state: "idle" },
      }],
    });

    const chat = new Chat({
      chat: "c-agy-revisit-idle",
      cwd: r.d,
      session: null,
      adapter: r.adapter,
      terminal: null,
      attachments: new Attachments(join(r.d, "att")),
      view: "t5",
      log: () => {},
    });
    chat.sinks.push({ patch: () => {}, snapshot: () => {}, toast: () => {}, bye: () => {} });
    chat.start(null);
    await chat.whenReady(5000);
    await pause(250);

    // 1. Historical tool calls must NOT leak into activityLog during startup.
    assert.deepEqual(chat.state.activityLog, []);
    // 2. Final item must be the actual final reply, never a duplicated wall of startup notices.
    const last = chat.timeline.items.at(-1);
    assert.equal(last?.kind, "assistant");
    assert.equal(last?.kind === "assistant" ? last.text : "", "All wrapped up and committed.");
    // 3. No notice from history may be duplicated.
    const notices = chat.timeline.items.filter((it) => it.kind === "notice");
    assert.equal(notices.filter((n) => n.text.includes("task-837")).length, 1);
    assert.equal(notices.filter((n) => n.text.includes("task-929")).length, 1);
    assert.equal(notices.filter((n) => n.text.includes("Plan created")).length, 1);
    // 4. In rendered rows, routine `finished` background task notices stay hidden while the final reply carries the footer.
    const rows = buildRows(chat.timeline.items, chat.state);
    assert.ok(!rows.some((row: any) => row.kind === "item" && row.item.kind === "notice" && /task-837|task-1320/.test(row.item.text)));
    assert.equal(rows.at(-1)?.kind, "item");
    assert.equal(rows.at(-1)?.item?.kind, "assistant");
    assert.ok(rows.at(-1)?.footer, "final assistant row should carry the run footer");

    await chat.shutdown();
  } finally {
    r.done();
  }
});

test("late-binding an existing idle Antigravity transcript reloads cleanly as history instead of live tailing", async () => {
  const r = rig();
  try {
    r.show(null);
    r.write(A, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", content: "<USER_REQUEST>\nEarlier task\n</USER_REQUEST>" },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-neon-xhigh",
        tool_calls: [{ name: "run_command", args: { CommandLine: JSON.stringify("git log -1") } }],
      },
      { step_index: 2, type: "GENERIC", status: "DONE", content: "ok" },
      { step_index: 3, type: "SYSTEM_MESSAGE", status: "DONE", content: 'Task id "conv/task-50" finished with result:\nok' },
      { step_index: 4, type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-4-neon-xhigh", content: "Earlier answer." },
    ]);
    r.event({
      terminals: [{
        address: "t5",
        state: "live",
        foreground: { pid: 4000, name: "fish", argv: ["fish", "-ic", "agy"] },
        status: { app: "antigravity", state: "idle" },
      }],
    });

    const chat = new Chat({
      chat: "c-agy-late-idle",
      cwd: r.d,
      session: null,
      adapter: r.adapter,
      terminal: null,
      attachments: new Attachments(join(r.d, "att")),
      view: "t5",
      log: () => {},
    });
    chat.sinks.push({ patch: () => {}, snapshot: () => {}, toast: () => {}, bye: () => {} });
    chat.start(null);
    await chat.whenReady(5000);
    assert.equal(chat.timeline.items.length, 0);

    // Now `agy --resume` binds its existing conversation lock after start() already finished.
    r.show(A);
    await until("late idle history loaded", () =>
      chat.timeline.items.some((it) => it.kind === "assistant" && it.text === "Earlier answer."),
    );
    await pause(250);
    assert.deepEqual(chat.state.activityLog, []);
    assert.equal(chat.timeline.items.at(-1)?.kind, "assistant");

    await chat.shutdown();
  } finally {
    r.done();
  }
});

test("Antigravity listModels exposes Anthropic API (5.6) Claude Code handoff models whenever an Anthropic API key is saved", async () => {
  const r = rig();
  const prevOmaDir = process.env.OMARELAY_STATE_DIR;
  const omaDir = join(r.d, "omarelay");
  process.env.OMARELAY_STATE_DIR = omaDir;
  try {
    // Without saved keys, only Antigravity's own catalog is listed.
    const withoutKeys = await r.adapter.listModels();
    assert.equal(withoutKeys.some((m) => m.provider === "anthropic-api"), false);

    // Once an Anthropic API key exists, Antigravity offers cross-harness Claude Code API 5.6 handoff rows.
    mkdirSync(join(omaDir, "api-chat"), { recursive: true });
    writeFileSync(join(omaDir, "api-chat", "anthropic.key"), "unused-in-test", { mode: 0o600 });
    const withKey = await r.adapter.listModels();
    const apiRows = withKey.filter((m) => m.provider === "anthropic-api");
    assert.deepEqual(apiRows.map((m) => m.id), [
      "claude-opus-5-6",
      "claude-sonnet-5-6",
      "claude-haiku-5-5",
      "claude-sonnet-4-6",
    ]);
    assert.deepEqual(apiRows[0]?.handoff, {
      harness: "claude",
      targetBilling: "api",
      apiVendor: "anthropic",
      modelId: "claude-opus-5-6",
    });
  } finally {
    if (prevOmaDir === undefined) delete process.env.OMARELAY_STATE_DIR;
    else process.env.OMARELAY_STATE_DIR = prevOmaDir;
    r.done();
  }
});

test("Antigravity settles main turn to idle when OSC 7501 stays working only for a background subagent, drains queues, delivers new prompts, and wakes on subagent report", async () => {
  const prevWork = process.env.HERDR_CHAT_WORK_STATUS_MS;
  const prevTail = process.env.HERDR_CHAT_TAIL_MS;
  const prevVerify = process.env.HERDR_CHAT_SEND_VERIFY_MS;
  process.env.HERDR_CHAT_WORK_STATUS_MS = "30";
  process.env.HERDR_CHAT_TAIL_MS = "30";
  process.env.HERDR_CHAT_SEND_VERIFY_MS = "260";
  const r = rig();
  try {
    const SUB_ID = "b3502b2a-acd6-4b8e-94ac-10c4d7ea1bd8";
    const subLog = join(r.d, "agy-data", "brain", SUB_ID, ".system_generated", "logs", "transcript.jsonl");
    mkdirSync(dirname(subLog), { recursive: true });
    writeFileSync(
      subLog,
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "run_command", args: { CommandLine: JSON.stringify("wpctl status") } }],
      }) + "\n",
    );

    const activeSpinScreen = [
      "⠋ Spawning Audio & STT Investigator...",
      "────────────────────────────────────────────────────────────────────────",
      ">",
      "────────────────────────────────────────────────────────────────────────",
      "esc to cancel                auto · Gemini Neon · xhigh",
    ].join("\n");
    const bgIdleSubagentScreen = (activity: string) => [
      "  I've spun up Audio & STT Investigator — we can keep going in parallel.",
      "────────────────────────────────────────────────────────────────────────",
      ">",
      "────────────────────────────────────────────────────────────────────────",
      `  ● Agent(self: Audio & STT Investigator) · Gemini Neon  ${activity} · 5m48s`,
      "────────────────────────────────────────────────────────────────────────",
      "? for shortcuts              auto · Gemini Neon · xhigh · 1 subagent · /agents",
    ].join("\n");
    const bgIdleMidTurnScreen = [
      "────────────────────────────────────────────────────────────────────────",
      ">",
      "────────────────────────────────────────────────────────────────────────",
      "  ● Agent(self: Audio & STT Investigator) · Gemini Neon  Checking mic... · 0m10s",
      "────────────────────────────────────────────────────────────────────────",
      "? for shortcuts              auto · Gemini Neon · xhigh · 1 subagent · /agents",
    ].join("\n");

    const nowIso = new Date().toISOString();
    r.write(A, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: nowIso, content: "<USER_REQUEST>\nInvestigate mic in a separate agent\n</USER_REQUEST>" },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: nowIso,
        model: "gemini-4-neon-xhigh",
        tool_calls: [{ name: "invoke_subagent", args: { TypeName: JSON.stringify("self"), Role: JSON.stringify("Audio & STT Investigator") } }],
      },
      {
        step_index: 2,
        type: "GENERIC",
        status: "DONE",
        created_at: nowIso,
        content: `Created the following subagent:\n${JSON.stringify({ conversationId: SUB_ID, logAbsoluteUri: `file://${subLog}` })}`,
      },
    ]);
    r.screen(activeSpinScreen);
    r.event({
      terminals: [{
        address: "t5",
        state: "live",
        foreground: { pid: 4000, name: "fish", argv: ["fish", "-ic", "agy"] },
        status: { app: "antigravity", state: "working" },
      }],
    });

    const rejected: Array<{ clientSendId?: string; text: string; reason: string }> = [];
    const chat = new Chat({
      chat: "c-agy-bg-subagent",
      cwd: r.d,
      session: null,
      adapter: r.adapter,
      terminal: null,
      attachments: new Attachments(join(r.d, "att")),
      view: "t5",
      log: () => {},
    });
    chat.sinks.push({
      patch: () => {},
      snapshot: () => {},
      toast: () => {},
      sendRejected: (info) => rejected.push(info),
      bye: () => {},
    });
    chat.start(null);
    await chat.whenReady(5000);

    // 1. Mid-turn (follower.turn === "running", no final PLANNER_RESPONSE yet): even if screen briefly shows
    //    idle chrome with a subagent footer, Chat MUST stay working and NOT falsely settle.
    r.screen(bgIdleMidTurnScreen);
    await pause(160);
    assert.equal(chat.state.phase, "working", "must not settle while parent turn is still running");

    // Queue a steer while the main turn is still finishing.
    await chat.op("send", { text: "What about the other sheets?" });
    await until("steer queued while main turn active", () => chat.state.queue.steering[0] === "What about the other sheets?");
    assert.equal(r.calls().filter((c) => c[0] === "send").length, 0);

    // 2. Main turn finishes (PLANNER_RESPONSE with no tool calls) and returns to `? for shortcuts` with the
    //    background subagent still running, while OSC 7501 stays pinned at `working`.
    r.write(A, [
      {
        step_index: 3,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date().toISOString(),
        model: "gemini-4-neon-xhigh",
        content: "I've spun up Audio & STT Investigator — we can keep going in parallel.",
      },
    ]);
    r.screen(bgIdleSubagentScreen("Inspecting PipeWire nodes..."));

    // Background subagent surfaces in state.background, and the queued steer drains automatically instead of sticking!
    await until("background subagent surfaced with live activity", () =>
      Boolean(chat.state.background?.tasks.some((t) => t.id === SUB_ID && t.kind === "agent" && t.activity?.includes("PipeWire"))),
    );
    await until("queued steer drained automatically despite OSC 7501 working", () =>
      chat.state.queue.steering.length === 0
      && r.calls().some((c) => c[0] === "send" && c.at(-1) === "What about the other sheets?"),
    );

    // Parent handles the drained prompt while subagent keeps running, then settles back to idle again.
    r.screen([
      "⠋ Regenerating Overview_Fixed.xlsx...",
      "────────────────────────────────────────────────────────────────────────",
      ">",
      "────────────────────────────────────────────────────────────────────────",
      "  ● Agent(self: Audio & STT Investigator) · Gemini Neon  Inspecting PipeWire nodes... · 5m55s",
      "────────────────────────────────────────────────────────────────────────",
      "esc to cancel                auto · Gemini Neon · xhigh · 1 subagent · /agents",
    ].join("\n"));
    r.write(A, [
      { step_index: 4, type: "USER_INPUT", status: "DONE", content: "<USER_REQUEST>\nWhat about the other sheets?\n</USER_REQUEST>" },
    ]);
    await until("parent woke up for drained prompt", () => chat.state.phase === "working");
    r.write(A, [
      { step_index: 5, type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-4-neon-xhigh", content: "Preserved all 7 tabs." },
    ]);
    r.screen(bgIdleSubagentScreen("Comparing Deepgram Nova-3 options..."));
    await until("settled back to idle while subagent still running", () =>
      chat.state.phase === "idle"
      && Boolean(chat.state.background?.tasks[0]?.activity?.includes("Deepgram Nova-3")),
    );

    // 3. Sending a brand-new message while in backgroundIdle delivers directly (`started`, NOT `queued`)
    //    and rolls back cleanly if swallowed (never fooled by stale OSC 7501 working).
    const directRes = (await chat.op("send", { text: "Direct parallel follow-up", clientSendId: "cs-bg-direct" })) as { disposition: string };
    assert.equal(directRes.disposition, "started");
    assert.equal(chat.state.queue.steering.length, 0);
    assert.ok(r.calls().some((c) => c[0] === "send" && c.at(-1) === "Direct parallel follow-up"));
    // Simulate TUI ignoring that send (no USER_INPUT, screen stays idle) -> watchSentAcceptance catches it!
    await until("swallowed send during backgroundIdle still rolls back", () =>
      chat.state.phase === "idle" && rejected.some((x) => x.clientSendId === "cs-bg-direct"),
    );

    // 4. Subagent approval callout during backgroundIdle still surfaces a native permission card!
    r.screen([
      "┃ subagent needs approval for Bash",
      "┃ ● Bash(pactl list sources)",
      "┃ ctrl+k approve · alt+j manage",
      "────────────────────────────────────────────────────────────────────────",
      ">",
      "────────────────────────────────────────────────────────────────────────",
      "  ● Agent(self: Audio & STT Investigator) Blocked · Bash · 6m01s",
      "────────────────────────────────────────────────────────────────────────",
      "? for shortcuts              auto · Gemini Neon · xhigh · 1 subagent · /agents",
    ].join("\n"));
    await until("subagent approval dialog surfaced while backgroundIdle", () =>
      chat.state.dialog?.method === "permission" && /needs approval for Bash/.test(chat.state.dialog.title),
    );
    // Clear approval and return to backgroundIdle.
    r.screen(bgIdleSubagentScreen("Wrapping up report..."));
    await until("returned to backgroundIdle after approval cleared", () =>
      chat.state.dialog === null && chat.state.phase === "idle",
    );

    // 5. Subagent finishes and sends SYSTEM_MESSAGE -> marks background agent done and wakes parent with clear run_cause!
    r.screen([
      "⠋ Summarizing audio diagnosis...",
      "────────────────────────────────────────────────────────────────────────",
      ">",
      "────────────────────────────────────────────────────────────────────────",
      "esc to cancel                auto · Gemini Neon · xhigh",
    ].join("\n"));
    r.write(A, [
      {
        step_index: 6,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: new Date().toISOString(),
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2027-01-02T12:42:10Z sender=${SUB_ID} priority=MESSAGE_PRIORITY_HIGH content=Root cause found\n</SYSTEM_MESSAGE>`,
      },
    ]);
    await until("parent woke up on subagent completion with role-named cause", () =>
      chat.state.phase === "working"
      && chat.state.background?.tasks[0]?.state === "done"
      && chat.timeline.items.some((it) => it.kind === "notice" && /Subagent Audio & STT Investigator reported back\./.test(it.text)),
    );

    r.write(A, [
      { step_index: 7, type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-4-neon-xhigh", content: "Found 120 Hz hum and low mic gain." },
    ]);
    r.screen(IDLE_SCREEN);
    r.status("done");
    await until("final settle on OSC 7501 done", () => chat.state.phase === "idle");

    await chat.shutdown();
  } finally {
    if (prevWork === undefined) delete process.env.HERDR_CHAT_WORK_STATUS_MS;
    else process.env.HERDR_CHAT_WORK_STATUS_MS = prevWork;
    if (prevTail === undefined) delete process.env.HERDR_CHAT_TAIL_MS;
    else process.env.HERDR_CHAT_TAIL_MS = prevTail;
    if (prevVerify === undefined) delete process.env.HERDR_CHAT_SEND_VERIFY_MS;
    else process.env.HERDR_CHAT_SEND_VERIFY_MS = prevVerify;
    r.done();
  }
});

test("Antigravity reattaching to an idle prompt with a running background shell settles and drains queued follow-ups", async () => {
  const prevWork = process.env.HERDR_CHAT_WORK_STATUS_MS;
  const prevTail = process.env.HERDR_CHAT_TAIL_MS;
  process.env.HERDR_CHAT_WORK_STATUS_MS = "30";
  process.env.HERDR_CHAT_TAIL_MS = "30";
  const r = rig();
  try {
    const nowIso = new Date().toISOString();
    r.write(A, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: nowIso, content: "<USER_REQUEST>\nStart dev watcher in background\n</USER_REQUEST>" },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: nowIso,
        model: "gemini-4-neon-xhigh",
        tool_calls: [{ name: "run_command", args: { CommandLine: JSON.stringify("npm run watch") } }],
      },
      {
        step_index: 2,
        type: "GENERIC",
        status: "RUNNING",
        created_at: nowIso,
        content: `Tool is running as a background task with task id: ${A}/task-501\nTask Description: npm run watch`,
      },
      {
        step_index: 3,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: nowIso,
        model: "gemini-4-neon-xhigh",
        content: "Watcher is running in the background.",
      },
    ]);
    r.screen([
      "  Watcher is running in the background.",
      "────────────────────────────────────────────────────────────────────────",
      ">",
      "────────────────────────────────────────────────────────────────────────",
      "  ● [19:36:05] npm run watch running",
      "────────────────────────────────────────────────────────────────────────",
      "? for shortcuts              auto · Gemini Neon · xhigh · 1 task(s) · /tasks",
    ].join("\n"));
    r.event({
      terminals: [{
        address: "t5",
        state: "live",
        foreground: { pid: 4000, name: "fish", argv: ["fish", "-ic", "agy"] },
        status: { app: "antigravity", state: "working" },
      }],
    });

    const chat = new Chat({
      chat: "c-agy-bg-shell-reattach",
      cwd: r.d,
      session: null,
      adapter: r.adapter,
      terminal: null,
      attachments: new Attachments(join(r.d, "att")),
      view: "t5",
      log: () => {},
    });
    chat.sinks.push({ patch: () => {}, snapshot: () => {}, toast: () => {}, bye: () => {} });
    chat.start(null);
    await chat.whenReady(5000);

    // Queue a follow-up right at startup while initial phase is still working -> settles & drains automatically!
    if (chat.state.phase === "working") {
      await chat.op("send", { text: "Check lint too", mode: "followUp" });
    } else {
      await chat.op("send", { text: "Check lint too" });
    }

    await until("reattached background-idle session settles and delivers follow-up", () =>
      chat.state.queue.followUp.length === 0
      && r.calls().some((c) => c[0] === "send" && c.at(-1) === "Check lint too"),
    );

    await chat.shutdown();
  } finally {
    if (prevWork === undefined) delete process.env.HERDR_CHAT_WORK_STATUS_MS;
    else process.env.HERDR_CHAT_WORK_STATUS_MS = prevWork;
    if (prevTail === undefined) delete process.env.HERDR_CHAT_TAIL_MS;
    else process.env.HERDR_CHAT_TAIL_MS = prevTail;
    r.done();
  }
});
