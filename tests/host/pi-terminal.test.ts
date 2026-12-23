// Pi terminal view (host/providers/pi/terminal.ts): a chat face attached to a
// live Pi TUI in a Herdr terminal against a fake `hc` + disposable JSONL files.
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiTerminalAdapter } from "../../host/providers/pi/terminal.ts";
import { Chat } from "../../host/chat.ts";
import { Attachments } from "../../host/attachments.ts";
import { lockPath } from "../../host/registry.ts";
import type { PiBindIO } from "../../host/providers/pi/bind.ts";
import type { NormalizedEvent } from "../../host/providers/types.ts";

process.env.HERDR_CHAT_SESSION_MS = "120";
process.env.HERDR_CHAT_TAIL_MS = "40";
process.env.HERDR_CHAT_ASK_MS = "40";

type Rec = Record<string, any>;
const RULE = "─".repeat(80);
const IDLE_SCREEN = [
  RULE,
  "",
  RULE,
  "/proj",
  "0.0%/1.0M (auto)                                  (inapse-local) qwen4-35b-a3b • high",
].join("\n");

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
  setInterval(pump, 15);
} else if (cmd === "get") {
  let out = "{}";
  try { out = fs.readFileSync(dir + "/get.json", "utf8"); } catch {}
  process.stdout.write(out + "\\n");
} else if (cmd === "read") {
  let text = "";
  try { text = fs.readFileSync(dir + "/screen.txt", "utf8"); } catch {}
  process.stdout.write(JSON.stringify({ complete: true, how: "screen", text }) + "\\n");
} else {
  fs.appendFileSync(dir + "/calls.jsonl", JSON.stringify([cmd, ...rest]) + "\\n");
  if (cmd === "keys" && rest.includes("esc")) {
    // Closing the model picker restores the idle prompt screen.
    fs.writeFileSync(dir + "/screen.txt", ${JSON.stringify(IDLE_SCREEN)});
  }
  if (cmd === "send") {
    const msg = rest.at(-1) || "";
    if (msg === "/reload") {
      fs.writeFileSync(dir + "/reloaded.flag", "1");
      fs.appendFileSync(dir + "/screen.txt", "\\nReloaded keybindings, extensions, skills, prompts, themes, and context files\\n" + ${JSON.stringify(IDLE_SCREEN)} + "\\n");
    } else if (msg.startsWith("/model inapse-local/muse-glimmer-1.5-30b-uncensored")) {
      if (fs.existsSync(dir + "/reloaded.flag")) {
        fs.appendFileSync(dir + "/screen.txt", "\\nModel: muse-glimmer-1.5-30b-uncensored\\n");
      } else {
        fs.appendFileSync(dir + "/screen.txt", "\\nRefreshing model catalogs…\\nOnly showing models from configured providers.\\nNo matching models\\nEnter to select · Ctrl+S to set as default · Escape/Ctrl+C to cancel\\n");
      }
    } else if (msg.startsWith("/model inapse-local/qwen4-35b-a3b")) {
      fs.appendFileSync(dir + "/screen.txt", "\\nModel: qwen4-35b-a3b\\n");
    } else if (msg.startsWith("/model anthropic/claude-sonnet-4-5")) {
      fs.appendFileSync(dir + "/screen.txt", "\\nModel: claude-sonnet-4-5\\n");
    } else if (msg.startsWith("/model bogus/nope")) {
      fs.appendFileSync(dir + "/screen.txt", "\\nOnly showing models from configured providers.\\nNo matching models\\nEnter to select · Ctrl+S to set as default · Escape/Ctrl+C to cancel\\n");
    } else if (msg.startsWith("/thinking low")) {
      fs.appendFileSync(dir + "/screen.txt", "\\nThinking level: low\\n");
    } else if (msg.startsWith("/thinking bogus")) {
      fs.appendFileSync(dir + "/screen.txt", '\\nError: Unknown thinking level "bogus".\\n');
    }
  }
  process.stdout.write("{}\\n");
}
`;

function rig() {
  const d = mkdtempSync(join(tmpdir(), "herdr-chat-pi-tv-"));
  const cwd = join(d, "proj");
  const agentDir = join(d, "agent");
  const sessDir = join(agentDir, "sessions");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(sessDir, { recursive: true });
  const hc = join(d, "hc");
  writeFileSync(hc, FAKE_HC(d));
  chmodSync(hc, 0o755);
  writeFileSync(join(d, "events.jsonl"), "");
  writeFileSync(join(d, "screen.txt"), IDLE_SCREEN);

  let runningPi = true;
  const io: PiBindIO = {
    tree: (pid) => [pid],
    argv: () => (runningPi ? ["/usr/sbin/pi"] : ["fish"]),
    cwd: () => cwd,
    env: (_p, k) => (k === "PI_CODING_AGENT_DIR" ? agentDir : k === "HOME" ? d : null),
    startTimeMs: () => Date.now() - 5000,
    exists: existsSync,
    readDir: () => [],
    mtime: () => null,
    readText: (p) => (existsSync(p) ? readFileSync(p, "utf8") : null),
  };

  const sessionFile = (name: string) => join(sessDir, name);
  const setLabel = (file: string) => writeFileSync(join(d, "get.json"), JSON.stringify({ address: "t9", labels: { "herdr-chat.session": file } }));
  const write = (file: string, recs: Rec[]) => appendFileSync(file, recs.map((r) => JSON.stringify(r) + "\n").join(""));
  const event = (m: Rec) => appendFileSync(join(d, "events.jsonl"), JSON.stringify(m) + "\n");
  const status = (state: string | null) => event({ method: "event", params: { type: "status", terminal: "t9", data: { status: state ? { app: "pi", state } : null } } });
  const calls = () => (existsSync(join(d, "calls.jsonl")) ? readFileSync(join(d, "calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  const events: NormalizedEvent[] = [];
  const logs: string[] = [];
  const host = { emit: (ev: NormalizedEvent) => events.push(ev), log: (m: string) => logs.push(m), running: false, working: false };
  const adapter = new PiTerminalAdapter({
    cwd, command: "pi", args: [], log: (m) => logs.push(m), terminal: "t9", hc, io, sentDir: join(d, "sent"),
    loadModels: async () => [
      { provider: "inapse-local", id: "qwen4-35b-a3b", name: "qwen4-35b-a3b", contextWindow: 1_000_000, maxTokens: 1_000_000, reasoning: true, images: true },
      { provider: "inapse-local", id: "muse-glimmer-1.5-30b-uncensored", name: "muse-glimmer-1.5-30b-uncensored", contextWindow: 1_048_576, maxTokens: 262_144, reasoning: true, images: false },
      { provider: "anthropic", id: "claude-sonnet-4-5", name: "claude-sonnet-4-5", contextWindow: 200_000, maxTokens: 64_000, reasoning: true, images: true },
    ],
  });
  const done = () => {
    adapter.kill();
    rmSync(d, { recursive: true, force: true });
  };
  return { d, cwd, sessDir, hc, io, setRunning: (v: boolean) => { runningPi = v; }, sessionFile, setLabel, write, event, status, calls, events, logs, host, adapter, done };
}

const until = async (what: string, f: () => boolean, ms = 3000) => {
  for (const t0 = Date.now(); !f(); await new Promise((r) => setTimeout(r, 20))) if (Date.now() - t0 > ms) throw new Error(`timed out: ${what}`);
};

test("PiTerminalAdapter: binds by label, loads history, echoes sends, handles images, !cmd, models, dialogs, /new, /tree, fork, and quit", async () => {
  const r = rig();
  try {
    const s1 = r.sessionFile("2026-12-08T10-00-00Z_11111111-1111-4111-8111-111111111111.jsonl");
    const s2 = r.sessionFile("2026-12-08T10-10-00Z_22222222-2222-4222-8222-222222222222.jsonl");
    r.setLabel(s1);
    r.write(s1, [
      { type: "session", version: 3, id: "11111111-1111-4111-8111-111111111111", timestamp: "2026-12-08T10:00:00Z", cwd: r.cwd },
      { type: "model_change", id: "e0", parentId: null, provider: "inapse-local", modelId: "qwen4-35b-a3b", timestamp: "2026-12-08T10:00:00Z" },
      { type: "thinking_level_change", id: "e1", parentId: "e0", thinkingLevel: "high", timestamp: "2026-12-08T10:00:00Z" },
      { type: "message", id: "e2", parentId: "e1", timestamp: "2026-12-08T10:00:01Z", message: { role: "user", content: "Hello Pi", timestamp: 1000 } },
      { type: "message", id: "e3", parentId: "e2", timestamp: "2026-12-08T10:00:02Z", message: { role: "assistant", provider: "inapse-local", model: "qwen4-35b-a3b", content: [{ type: "text", text: "Hi there!" }], stopReason: "stop", usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 60, cost: { total: 0 } }, timestamp: 2000 } },
    ]);
    r.event({
      terminals: [{
        address: "t9", state: "live",
        labels: { "herdr-chat.session": s1 },
        foreground: { pid: 9999, name: "pi", argv: ["/usr/sbin/pi"] },
        status: { app: "pi", state: "idle" },
      }],
    });

    const info = await r.adapter.start(null, r.host);
    assert.deepEqual(info, { streaming: false, hasHistory: true });
    const hist = await r.adapter.history();
    assert.deepEqual(hist.filter((e) => e.type === "user_message").map((e: any) => e.text), ["Hello Pi"]);
    assert.ok(r.events.some((e) => e.type === "model" && (e as any).model.id === "qwen4-35b-a3b"));
    assert.ok(r.events.some((e) => e.type === "thinking" && (e as any).level === "high"));

    // Send a prompt and verify echo confirmation + settle
    r.events.length = 0;
    const d1 = await r.adapter.prompt({ id: "u-1", text: "Check status", images: [], mode: "steer", busy: false });
    assert.equal(d1.disposition, "started");
    assert.deepEqual(r.calls().at(-1), ["send", "--json", "t9", "Check status"]);
    r.status("working");
    await until("run_started", () => r.events.some((e) => e.type === "run_started"));
    r.write(s1, [
      { type: "message", id: "e4", parentId: "e3", timestamp: "2026-12-08T10:00:03Z", message: { role: "user", content: "Check status", timestamp: 3000 } },
      { type: "message", id: "e5", parentId: "e4", timestamp: "2026-12-08T10:00:04Z", message: { role: "assistant", provider: "inapse-local", model: "qwen4-35b-a3b", content: [{ type: "text", text: "All green." }], stopReason: "stop", usage: { input: 80, output: 15, cacheRead: 0, cacheWrite: 0, totalTokens: 95, cost: { total: 0 } }, timestamp: 4000 } },
    ]);
    await until("echo matched", () => r.events.some((e) => e.type === "user_message" && (e as any).clientId === "u-1"));
    r.status("done");
    await until("run_settled", () => r.events.some((e) => e.type === "run_settled"));

    // Message typed directly in Pi's TUI appears as external
    r.events.length = 0;
    r.write(s1, [
      { type: "message", id: "e6", parentId: "e5", timestamp: "2026-12-08T10:00:05Z", message: { role: "user", content: "From terminal", timestamp: 5000 } },
      { type: "message", id: "e7", parentId: "e6", timestamp: "2026-12-08T10:00:06Z", message: { role: "assistant", content: [{ type: "text", text: "Ack." }], stopReason: "stop", timestamp: 6000 } },
    ]);
    await until("external user message", () => r.events.some((e) => e.type === "user_message" && (e as any).source === "external"));
    r.status("idle");

    // Image attachment: saved to sentDir and sent as @<path>, then echoed cleanly
    const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const dImg = await r.adapter.prompt({ id: "u-img", text: "Inspect this", images: [{ data: PNG, mimeType: "image/png" }], mode: "steer", busy: false });
    assert.equal(dImg.disposition, "started");
    const sentImgText = r.calls().at(-1)!.at(-1) as string;
    assert.match(sentImgText, /^@\S+\/sent\/herdr-chat-[0-9a-f]{16}\.png Inspect this$/);

    // Bang command `!ls` and `!!ls`
    assert.equal((await r.adapter.prompt({ id: "u-b1", text: "! ls -la", images: [], mode: "steer", busy: false })).disposition, "handled");
    assert.deepEqual(r.calls().at(-1), ["send", "--json", "t9", "!ls -la"]);
    assert.equal((await r.adapter.prompt({ id: "u-b2", text: "!! pwd", images: [], mode: "steer", busy: false })).disposition, "handled");
    assert.deepEqual(r.calls().at(-1), ["send", "--json", "t9", "!!pwd"]);

    // Models & thinking inline commands (including refusal + Esc cleanup when picker opens,
    // and auto-/reload + retry when the model exists in disk catalog but the live Pi hasn't reloaded yet)
    const models = await r.adapter.listModels();
    assert.equal(models.length, 3);
    assert.equal(models[0]!.enabled, true);
    await r.adapter.setModel("anthropic", "claude-sonnet-4-5");
    assert.deepEqual(r.calls().at(-1), ["send", "--json", "t9", "/model anthropic/claude-sonnet-4-5"]);
    // Stale extension model: first /model fails with No matching models -> Esc -> /reload -> retry succeeds!
    r.events.length = 0;
    await r.adapter.setModel("inapse-local", "muse-glimmer-1.5-30b-uncensored");
    const lastFour = r.calls().slice(-4);
    assert.deepEqual(lastFour, [
      ["send", "--json", "t9", "/model inapse-local/muse-glimmer-1.5-30b-uncensored"],
      ["keys", "--json", "t9", "esc"],
      ["send", "--json", "t9", "/reload"],
      ["send", "--json", "t9", "/model inapse-local/muse-glimmer-1.5-30b-uncensored"],
    ]);
    assert.ok(r.events.some((e) => e.type === "model" && (e as any).model.id === "muse-glimmer-1.5-30b-uncensored"));
    // Truly unknown model (not in catalog): Esc cleanup without running /reload
    const callsBeforeBogus = r.calls().length;
    await assert.rejects(r.adapter.setModel("bogus", "nope"), /No matching models/);
    assert.deepEqual(r.calls().slice(callsBeforeBogus), [
      ["send", "--json", "t9", "/model bogus/nope"],
      ["keys", "--json", "t9", "esc"],
    ], "closes unexpectedly opened picker without triggering /reload");
    writeFileSync(join(r.d, "screen.txt"), IDLE_SCREEN);
    await r.adapter.setThinking("low");
    assert.deepEqual(r.calls().at(-1), ["send", "--json", "t9", "/thinking low"]);
    await assert.rejects(r.adapter.setThinking("bogus"), /Unknown thinking level/);

    // Extension confirm dialog while blocked
    writeFileSync(join(r.d, "screen.txt"), [
      RULE,
      " Delete cache?",
      " This removes /tmp/cache.",
      " → Yes",
      "   No",
      " ↑↓ navigate  enter select  escape/ctrl+c cancel",
      RULE,
      "/proj",
      "0.0%/1.0M (auto)                                  (inapse-local) qwen4-35b-a3b • low",
    ].join("\n"));
    r.events.length = 0;
    r.status("blocked");
    await until("confirm ask", () => r.events.some((e) => e.type === "ask"));
    const ask = (r.events.find((e) => e.type === "ask") as any).ask;
    assert.equal(ask.kind, "confirm");
    assert.equal(ask.title, "Delete cache?");
    r.adapter.answer(ask.id, { confirmed: false });
    await until("down + enter sent", () => r.calls().some((c) => c[0] === "keys" && c.includes("down") && c.includes("enter")));
    r.status("idle");
    writeFileSync(join(r.d, "screen.txt"), IDLE_SCREEN);

    // Fork queued message into sibling Pi terminal tab
    assert.equal(r.adapter.canForkQueued(), true);
    const plan = await r.adapter.planForkToTab({ text: "Explore idea B", images: [], imagePaths: [] });
    assert.equal(plan.kind, "terminal");
    if (plan.kind === "terminal") {
      assert.equal(plan.name, "pi");
      assert.equal(plan.nativeFork, true);
      const sessIdx = plan.argv.indexOf("--session");
      assert.ok(sessIdx >= 0);
      const forkedPath = plan.argv[sessIdx + 1]!;
      assert.ok(existsSync(forkedPath));
      const header = JSON.parse(readFileSync(forkedPath, "utf8").split("\n")[0]!);
      assert.equal(header.parentSession, s1);
      assert.equal(plan.argv.at(-1), "Explore idea B");
    }

    // /tree branch jump inside the same file triggers reload
    r.events.length = 0;
    r.write(s1, [
      { type: "message", id: "e8", parentId: "e2", timestamp: "2026-12-08T10:00:08Z", message: { role: "user", content: "Branched!", timestamp: 8000 } },
    ]);
    await until("branch reload", () => r.events.some((e) => e.type === "session" && (e as any).reload === true));
    const branchHist = await r.adapter.history();
    assert.deepEqual(branchHist.filter((e) => e.type === "user_message").map((e: any) => e.text), ["Hello Pi", "Branched!"]);

    // /new or /resume updates herdr-chat.session label -> adapter switches & reloads
    r.events.length = 0;
    r.write(s2, [
      { type: "session", version: 3, id: "22222222-2222-4222-8222-222222222222", timestamp: "2026-12-08T10:10:00Z", cwd: r.cwd },
      { type: "message", id: "n1", parentId: null, timestamp: "2026-12-08T10:10:01Z", message: { role: "user", content: "Brand new session", timestamp: 9000 } },
    ]);
    r.setLabel(s2);
    await until("switched to s2", () => r.events.some((e) => e.type === "session" && (e as any).file === s2 && (e as any).reload === true));
    const s2Hist = await r.adapter.history();
    assert.deepEqual(s2Hist.filter((e) => e.type === "user_message").map((e: any) => e.text), ["Brand new session"]);

    // Abort forwards hc interrupt
    r.adapter.abort();
    await until("interrupt called", () => r.calls().some((c) => c[0] === "interrupt"));

    // Pi quits back to shell: notice emitted, sends refused, terminal stays live
    r.events.length = 0;
    r.setRunning(false);
    r.event({ method: "event", params: { type: "foreground", terminal: "t9", data: { pid: 1234, name: "fish", argv: ["fish"] } } });
    await until("quit notice", () => r.events.some((e) => e.type === "notice" && /Pi quit/.test((e as any).text)));
    await assert.rejects(r.adapter.prompt({ id: "u-dead", text: "hi", images: [], mode: "steer", busy: false }), /Pi isn't running/);
    assert.equal(r.adapter.alive, true);
  } finally {
    r.done();
  }
});

test("Chat in terminal-view mode does not create a .herdr-chat.lock file for Pi's session", async () => {
  const r = rig();
  try {
    const s1 = r.sessionFile("2026-12-08T10-00-00Z_33333333-3333-4333-8333-333333333333.jsonl");
    r.setLabel(s1);
    r.write(s1, [
      { type: "session", version: 3, id: "33333333-3333-4333-8333-333333333333", timestamp: "2026-12-08T10:00:00Z", cwd: r.cwd },
    ]);
    r.event({
      terminals: [{
        address: "t9", state: "live",
        labels: { "herdr-chat.session": s1 },
        foreground: { pid: 9999, name: "pi", argv: ["/usr/sbin/pi"] },
        status: { app: "pi", state: "idle" },
      }],
    });
    let recordedSession: string | null = null;
    const chat = new Chat({
      chat: "tv-pi-1", cwd: r.cwd, session: null, adapter: r.adapter, terminal: "t-host", view: "t9",
      log: () => {}, imageDir: join(r.d, "images"), attachments: new Attachments(join(r.d, "att")),
      stateDir: r.d, appHome: r.d, hcCommand: r.hc,
      onSessionFile: (f) => { recordedSession = f; },
    });
    chat.start(null);
    await chat.whenReady(1500);
    assert.equal(recordedSession, s1, "registry callback still receives the session file");
    assert.equal(existsSync(lockPath(s1)), false, "terminal view must never take a writer lock on Pi's session");
    assert.ok(chat.state.commands.some((c) => c.name === "reload"), "Pi terminal view exposes /reload in slash menu");
    await assert.rejects(chat.setModel("bogus", "nope"), /No matching models/);
    assert.ok(
      chat.snapshotData().items.some((it) => it.kind === "notice" && it.level === "warning" && /Couldn't switch model to bogus\/nope/.test(it.text)),
      "failed model switch leaves a visible warning notice in the timeline",
    );
    await chat.stopAgent();
  } finally {
    r.done();
  }
});

test("Chat queue_send_now on Pi terminal view interrupts and submits restored editor text, falls back to resend, preserves held follow-ups, and disables while blocked", async () => {
  const prevWait = process.env.HERDR_CHAT_SEND_NOW_WAIT_MS;
  process.env.HERDR_CHAT_SEND_NOW_WAIT_MS = "400";
  const r = rig();
  try {
    const s1 = r.sessionFile("2026-12-08T10-20-00Z_44444444-4444-4444-8444-444444444444.jsonl");
    r.setLabel(s1);
    r.write(s1, [
      { type: "session", version: 3, id: "44444444-4444-4444-8444-444444444444", timestamp: "2026-12-08T10:20:00Z", cwd: r.cwd },
      { type: "message", id: "e1", parentId: null, timestamp: "2026-12-08T10:20:01Z", message: { role: "user", content: "Run a long build", timestamp: 1000 } },
    ]);
    r.event({
      terminals: [{
        address: "t9", state: "live",
        labels: { "herdr-chat.session": s1 },
        foreground: { pid: 9999, name: "pi", argv: ["/usr/sbin/pi"] },
        status: { app: "pi", state: "working" },
      }],
    });
    const chat = new Chat({
      chat: "tv-pi-send-now", cwd: r.cwd, session: null, adapter: r.adapter, terminal: "t-host", view: "t9",
      log: () => {}, imageDir: join(r.d, "images"), attachments: new Attachments(join(r.d, "att")),
      stateDir: r.d, appHome: r.d, hcCommand: r.hc,
    });
    chat.start(null);
    await chat.whenReady(2500);

    // Nothing queued -> no-op `{ sent: false }`.
    assert.deepEqual(await chat.op("queue_send_now", {}), { sent: false });

    // Queue a held Follow-up and a Steer while Pi is working.
    await chat.op("send", { text: "Then run e2e", mode: "followUp" });
    await chat.op("send", { text: "Stop and fix lint first" });
    await until(
      "steering queued with steeringSendNow",
      () =>
        chat.state.queue.steering[0] === "Stop and fix lint first"
        && chat.state.queue.steeringSendNow === true
        && chat.state.queue.followUp[0] === "Then run e2e",
    );

    // Simulate Pi TUI's Esc restoring the queued steer into its editor and transitioning to idle right after interrupt.
    const RESTORED_SCREEN = [
      RULE,
      "Stop and fix lint first",
      RULE,
      "/proj",
      "0.0%/1.0M (auto)                                  (inapse-local) qwen4-35b-a3b • high",
    ].join("\n");
    writeFileSync(join(r.d, "screen.txt"), RESTORED_SCREEN);
    const sendPromise = chat.op("queue_send_now", {});
    await until("interrupt issued", () => r.calls().some((c) => c[0] === "interrupt"));
    r.status("idle");
    assert.deepEqual(await sendPromise, { sent: true });
    assert.equal(chat.state.queue.steering.length, 0, "steer lane clears immediately");
    assert.equal(chat.state.queue.steeringSendNow, undefined);
    assert.deepEqual(chat.state.queue.followUp, ["Then run e2e"], "held follow-up stays queued across internal interrupt");
    assert.equal(chat.state.phase, "working", "chat stays seamlessly in working phase");
    assert.deepEqual(r.calls().slice(-2), [
      ["interrupt", "--json", "t9"],
      ["keys", "--json", "t9", "enter"],
    ]);

    // Pi resumes on the submitted steer, writes echo + answer, then settles -> held follow-up drains!
    r.status("working");
    await new Promise((res) => setTimeout(res, 50));
    r.write(s1, [
      { type: "message", id: "e2", parentId: "e1", timestamp: "2026-12-08T10:20:02Z", message: { role: "user", content: "Stop and fix lint first", timestamp: 2000 } },
      { type: "message", id: "e3", parentId: "e2", timestamp: "2026-12-08T10:20:03Z", message: { role: "assistant", provider: "inapse-local", model: "qwen4-35b-a3b", content: [{ type: "text", text: "Lint fixed." }], stopReason: "stop", timestamp: 3000 } },
    ]);
    await until("steer echoed", () => chat.snapshotData().items.some((i: any) => i.kind === "user" && i.text === "Stop and fix lint first" && i.source === "queued"));
    writeFileSync(join(r.d, "screen.txt"), IDLE_SCREEN);
    r.status("done");
    await until("held follow-up drained after steered turn", () => r.calls().some((c) => c[0] === "send" && c[3] === "Then run e2e"));
    assert.ok(
      !chat.snapshotData().items.some((i: any) => i.kind === "notice" && /on its own/.test(i.text)),
      "no bogus autonomous notice",
    );

    // Fallback when editor is empty after interrupt: re-sends the un-echoed steer text via `hc send`.
    r.status("working");
    await until("working for fallback steer", () => chat.state.phase === "working");
    await new Promise((res) => setTimeout(res, 50));
    await chat.op("send", { text: "Switch to vitest" });
    await until("second steer queued", () => chat.state.queue.steering[0] === "Switch to vitest" && chat.state.queue.steeringSendNow === true);
    writeFileSync(join(r.d, "screen.txt"), IDLE_SCREEN);
    const beforeFallback = r.calls().length;
    const p2 = chat.op("queue_send_now", {});
    await until("second interrupt issued", () => r.calls().slice(beforeFallback).some((c) => c[0] === "interrupt"));
    r.status("idle");
    assert.deepEqual(await p2, { sent: true });
    assert.deepEqual(r.calls().slice(beforeFallback), [
      ["interrupt", "--json", "t9"],
      ["send", "--json", "t9", "Switch to vitest"],
    ]);

    // While blocked on a dialog, steeringSendNow turns off and queue_send_now refuses.
    r.status("working");
    await new Promise((res) => setTimeout(res, 50));
    await chat.op("send", { text: "Wait for confirmation" });
    await until("third steer queued", () => chat.state.queue.steering[0] === "Wait for confirmation" && chat.state.queue.steeringSendNow === true);
    r.status("blocked");
    await until("blocked clears steeringSendNow", () => !chat.state.queue.steeringSendNow);
    await assert.rejects(chat.op("queue_send_now", {}), /can't send queued messages immediately/);
    r.status("working");
    await until("working restores steeringSendNow", () => chat.state.queue.steeringSendNow === true);

    await chat.stopAgent();
  } finally {
    if (prevWait === undefined) delete process.env.HERDR_CHAT_SEND_NOW_WAIT_MS;
    else process.env.HERDR_CHAT_SEND_NOW_WAIT_MS = prevWait;
    r.done();
  }
});
