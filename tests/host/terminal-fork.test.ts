// /fork in the terminal view (host/providers/claude/terminal.ts): the chat forks Claude Code's TUI the way a
// person would there, /branch then /rewind to before the message, each step read back from its screen. Here
// against a fake `hc` that plays that TUI: its registry entry, its transcript copy at /branch, /rewind's list
// and choices, /clear, /resume and Ctrl+U in its input. No Herdr, no Claude Code.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ClaudeTerminalAdapter, rewindLabel, sameRow, sameText } from "../../host/providers/claude/terminal.ts";
import { promptInput, readRewindChoices, readRewindList } from "../../host/providers/claude/screen.ts";
import { sessionPath } from "../../host/providers/claude/sessions.ts";
import { builtins, parseBuiltin } from "../../host/commands.ts";
import type { NormalizedEvent } from "../../host/providers/types.ts";

process.env.HERDR_CHAT_SESSION_MS ??= "200";
type Rec = Record<string, any>;

// The TUI's state lives in tui.json: what it shows (its prompt, /rewind's list or its choices), the rows of
// that list (oldest first, as Claude Code lists the person's messages), the input, and where its
// registry entry and transcripts are.
const FAKE_HC = (dir: string) => `#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const dir = ${JSON.stringify(dir)};
const [cmd, ...rest] = process.argv.slice(2);
const load = () => JSON.parse(fs.readFileSync(dir + "/tui.json", "utf8"));
const save = (s) => fs.writeFileSync(dir + "/tui.json", JSON.stringify(s));
const log = () => fs.appendFileSync(dir + "/calls.jsonl", JSON.stringify([cmd, ...rest]) + "\\n");
const move = (s, id) => {
  const reg = JSON.parse(fs.readFileSync(s.registry, "utf8"));
  reg.sessionId = id;
  fs.writeFileSync(s.registry, JSON.stringify(reg));
  s.session = id;
};
const label = (t) => { const l = t.split("\\n")[0]; return l.length > 40 ? l.slice(0, 40) + "…" : t.includes("\\n") ? l + "…" : l; };
const CHOICES = ["Restore conversation", "Summarize from here", "Never mind"];
function screen(s) {
  const out = ["● earlier work", ""];
  if (s.mode === "list") {
    out.push("  Rewind", "  Restore the code and/or conversation to the point before…");
    s.rows.forEach((r, i) => out.push((i === s.at ? "  ❯ " : "    ") + label(r), "    No code changes"));
    out.push((s.at === s.rows.length ? "  ❯ " : "    ") + "(current)", "  ↑/↓ to navigate · enter to continue · esc to cancel");
  } else if (s.mode === "choices") {
    out.push("  Rewind", "  Restore to the point before you sent this message:");
    for (const l of s.rows[s.at].split("\\n")) out.push("  │ " + l);
    out.push("  │ (2m ago)", "  The conversation goes back to before this message.");
    CHOICES.forEach((c, i) => out.push((i === s.choice ? "  ❯ " : "    ") + (i + 1) + ". " + c));
    out.push("  enter to confirm · esc to go back");
  } else {
    out.push("─".repeat(40));
    const lines = s.input.split("\\n");
    out.push("❯ " + lines[0], ...lines.slice(1).map((l) => "  " + l));
    out.push("─".repeat(40), "  Opus 5.5 · ctx 4%");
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
  if (text === "/branch") {
    const from = path.join(s.project, s.session + ".jsonl");
    const lines = fs.readFileSync(from, "utf8").split("\\n").filter(Boolean).map((l) => {
      const r = JSON.parse(l);
      return JSON.stringify({ ...r, sessionId: s.branchId, ...(r.uuid ? { forkedFrom: { sessionId: s.session, messageUuid: r.uuid } } : {}) });
    });
    lines.push(JSON.stringify({ type: "custom-title", customTitle: "copy (Branch)", sessionId: s.branchId }));
    fs.writeFileSync(path.join(s.project, s.branchId + ".jsonl"), lines.join("\\n") + "\\n");
    move(s, s.branchId);
  } else if (text === "/rewind") {
    s.mode = "list";
    s.at = s.rows.length;
  } else if (text === "/clear") {
    move(s, s.clearId);
    s.rows = [];
  } else if (text.startsWith("/resume ")) {
    move(s, text.slice(8));
    s.rows = s.originalRows;
  }
  save(s);
  process.stdout.write("{}\\n");
} else if (cmd === "keys") {
  log();
  const s = load();
  for (const k of rest.slice(2)) {
    const lastEsc = s.lastEsc;
    s.lastEsc = k === "esc" && s.mode === "prompt" && !lastEsc;
    if (s.mode === "list") {
      if (k === "up") s.at = Math.max(0, s.at - 1);
      else if (k === "down") s.at = Math.min(s.rows.length, s.at + 1);
      else if (k === "esc") s.mode = "prompt";
      else if (k === "enter" && s.at < s.rows.length) { s.mode = "choices"; s.choice = s.firstChoice ?? 0; }
    } else if (s.mode === "choices") {
      if (k === "up") s.choice = Math.max(0, s.choice - 1);
      else if (k === "down") s.choice = Math.min(CHOICES.length - 1, s.choice + 1);
      else if (k === "esc") s.mode = "list";
      else if (k === "enter") {
        if (CHOICES[s.choice] === "Restore conversation") { s.input = s.rows[s.at]; s.rows = s.rows.slice(0, s.at); s.restored = s.input; }
        s.mode = "prompt";
      }
    } else if (k === "esc" && lastEsc && !s.input && !s.noDoubleEsc) {
      s.mode = "list";
      s.at = s.rows.length;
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

const S1 = "11111111-1111-4111-8111-111111111111";
const BRANCH = "33333333-3333-4333-8333-333333333333";
const CLEAR = "44444444-4444-4444-8444-444444444444";

/** `started`: the folder the session was started in, when it was resumed from another one (its transcripts stay in that project). */
function rig(rows: string[], extra: Rec = {}, started = "proj") {
  const d = mkdtempSync(join(tmpdir(), "herdr-chat-tvf-"));
  const cfg = join(d, "claude");
  const cwd = join(d, "proj");
  mkdirSync(join(cfg, "sessions"), { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const hc = join(d, "hc");
  writeFileSync(hc, FAKE_HC(d));
  chmodSync(hc, 0o755);
  writeFileSync(join(d, "events.jsonl"), "");
  const tui = spawn("sleep", ["60"], { env: { ...process.env, CLAUDE_CONFIG_DIR: cfg }, stdio: "ignore" });
  const pid = tui.pid!;
  const registry = join(cfg, "sessions", `${pid}.json`);
  writeFileSync(registry, JSON.stringify({ pid, sessionId: S1, cwd, status: "idle", kind: "interactive" }));
  const transcript = (id: string) => sessionPath(join(d, started), id, cfg);
  mkdirSync(dirname(transcript(S1)), { recursive: true });
  writeFileSync(join(d, "tui.json"), JSON.stringify({
    mode: "prompt", input: "", rows, originalRows: rows, session: S1, registry, project: dirname(transcript(S1)), branchId: BRANCH, clearId: CLEAR, ...extra,
  }));
  const write = (id: string, recs: Rec[]) => appendFileSync(transcript(id), recs.map((r) => JSON.stringify(r) + "\n").join(""));
  const event = (m: Rec) => appendFileSync(join(d, "events.jsonl"), JSON.stringify(m) + "\n");
  const tuiState = () => JSON.parse(readFileSync(join(d, "tui.json"), "utf8"));
  const calls = () => (existsSync(join(d, "calls.jsonl")) ? readFileSync(join(d, "calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  const events: NormalizedEvent[] = [];
  const host = { emit: (ev: NormalizedEvent) => events.push(ev), log: () => {}, running: false, working: false };
  const adapter = new ClaudeTerminalAdapter({ cwd, command: "claude", args: [], log: () => {}, terminal: "t9", hc });
  const startIdle = async (state = "idle") => {
    event({ terminals: [{ address: "t9", state: "live", foreground: { pid, name: "claude", argv: ["claude"] }, status: { app: "claude", state } }] });
    await adapter.start(null, host);
    await adapter.history();
  };
  const done = () => {
    adapter.kill();
    tui.kill();
    rmSync(d, { recursive: true, force: true });
  };
  return { d, cwd, pid, transcript, write, event, tuiState, calls, events, host, adapter, startIdle, done };
}

let n = 0;
const rec = (o: Rec, parent: string | null): Rec => ({ parentUuid: parent, uuid: `u${++n}`, timestamp: new Date(1_800_000_000_000 + n * 1000).toISOString(), ...o });
const prompt = (text: string, parent: string | null) => rec({ type: "user", message: { role: "user", content: text } }, parent);
const answer = (text: string, parent: string | null) =>
  rec({ type: "assistant", message: { id: `m${n}`, model: "claude-opus-5-5", role: "assistant", content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 3 } } }, parent);

/** A conversation: each prompt then its answer, chained. */
function conversation(prompts: string[]): { recs: Rec[]; p: Rec[]; a: Rec[] } {
  const recs: Rec[] = [];
  const p: Rec[] = [];
  const a: Rec[] = [];
  let parent: string | null = null;
  for (const t of prompts) {
    const pr = prompt(t, parent);
    const an = answer(`done: ${t.split("\n")[0]}`, pr.uuid);
    recs.push(pr, an);
    p.push(pr);
    a.push(an);
    parent = an.uuid;
  }
  return { recs, p, a };
}

const userTexts = (evs: NormalizedEvent[]) => evs.filter((e) => e.type === "user_message").map((e: any) => e.text);
const sent = (calls: any[][]) => calls.filter((c) => c[0] === "send").map((c) => c[c.length - 1]);

test("matching /rewind's rows: a label, a row cut with …, and the quote of a wrapped message", () => {
  assert.equal(rewindLabel("\n  Fix   the bug\nand more"), "Fix the bug");
  assert.ok(sameRow("Fix the bug", "Fix the bug"));
  assert.ok(sameRow("Fix the b…", "Fix the bug in upload.ts"));
  assert.ok(!sameRow("Fix the b", "Fix the bug in upload.ts"), "a row that isn't cut is the whole line");
  assert.ok(!sameRow("(current)", "Fix the bug"));
  assert.ok(sameText("Reply with just: three. This line is deli\nberately long\nsecond line", "Reply with just: three. This line is deliberately long\nsecond line"));
  assert.ok(!sameText("Try again", "Try again later"));
  assert.ok(sameText("Try again…", "Try again later"));
  assert.ok(sameText("Wait… what about\nthe tests", "Wait… what about the tests"), "a message's own … is its words");
});

test("the screen readers: /rewind's list, its choices, and the input under the rule", () => {
  const list = ["  Rewind", "  Restore the code and/or conversation to the point before…", "    one", "    ⚠ No code restore", "  ❯ two", "    No code changes", "    (current)", "  ↑/↓ to navigate · enter to continue · esc to cancel"].join("\n");
  assert.deepEqual({ ...readRewindList(list)!, drawn: undefined }, { selected: "two", at: 4, drawn: undefined });
  assert.equal(readRewindChoices(list), null);
  const choices = ["❯ two", "  Rewind", "  Restore to the point before you sent this message:", "  │ two", "  │ lines", "  │ (1h ago)", "  ❯ 1. Restore conversation", "    2. Never mind", "  enter to confirm · esc to go back"].join("\n");
  assert.deepEqual(readRewindChoices(choices), { quote: "two\nlines", rows: [{ n: 1, label: "Restore conversation", selected: true }, { n: 2, label: "Never mind", selected: false }] });
  assert.equal(readRewindList(choices), null);
  const at = ["● done", "────────────── title (Branch) ─", "❯ first line", "  second", "──────────────", "  Opus"].join("\n");
  assert.equal(promptInput(at), "first line\nsecond");
  assert.equal(promptInput(at.replace("❯ first line\n  second", "❯")), "");
  assert.equal(promptInput(list), null);
});

test("/fork in the terminal view: /branch, /rewind to before the message (a same-looking later one stepped over), its history cut there, the input cleared", async () => {
  const long = "Rewrite the uploader so that large files stream in chunks\nand retry on failure";
  const c = conversation(["Fix the bug", "Try again", long, "Run the tests", "Try again"]);
  // The TUI's list also has a `!` command the chat's points leave out.
  const r = rig(["Fix the bug", "Try again", "! ls", long, "Run the tests", "Try again"]);
  try {
    r.write(S1, c.recs);
    await r.startIdle();
    const points = await r.adapter.forkPoints!();
    assert.deepEqual(points.map((p) => p.text), ["Fix the bug", "Try again", long, "Run the tests", "Try again"]);

    // The first "Try again" (the second is the same row: stepped over).
    const out = await r.adapter.fork!(c.p[1]!.uuid);
    assert.deepEqual(out, { text: "Try again" });
    assert.deepEqual(sent(r.calls()), ["/branch"], "/rewind opened with Esc Esc");
    const tui = r.tuiState();
    assert.equal(tui.session, BRANCH);
    assert.equal(tui.restored, "Try again", "Restore conversation on the right row");
    assert.deepEqual(tui.rows, ["Fix the bug"]);
    assert.equal(tui.input, "", "the message left the TUI's input (the composer has it)");

    // The chat followed to the copy; its history ends at the answer before the message.
    const sess = r.events.filter((e) => e.type === "session").at(-1) as any;
    assert.equal(sess.file, r.transcript(BRANCH));
    assert.equal(sess.reload, true);
    const hist = await r.adapter.history();
    assert.deepEqual(userTexts(hist), ["Fix the bug"]);
    assert.deepEqual((await r.adapter.forkPoints!()).map((p) => p.text), ["Fix the bug"]);

    // Claude Code notes the /branch command at the copy's end (after the copied records, maybe late): still cut.
    r.write(BRANCH, [prompt("<command-name>/branch</command-name>\n<command-args></command-args>", c.a[4]!.uuid)]);
    assert.deepEqual(userTexts(await r.adapter.history()), ["Fix the bug"]);
    // The next prompt on the branch ends the cut: the transcript shows the branch itself.
    r.write(BRANCH, [prompt("Try something else", c.a[0]!.uuid)]);
    assert.deepEqual(userTexts(await r.adapter.history()), ["Fix the bug", "Try something else"]);
    // The original is as it was.
    assert.equal(readFileSync(r.transcript(S1), "utf8").trim().split("\n").length, c.recs.length);
  } finally {
    r.done();
  }
});

test("/fork in the terminal view: a session resumed from another folder than it was started in", async () => {
  const c = conversation(["Fix the bug", "Try again"]);
  const r = rig(["Fix the bug", "Try again"], {}, "home");
  try {
    r.write(S1, c.recs);
    await r.startIdle();
    assert.deepEqual(await r.adapter.fork!(c.p[1]!.uuid), { text: "Try again" });
    assert.equal((r.events.filter((e) => e.type === "session").at(-1) as any).file, r.transcript(BRANCH));
    assert.deepEqual(userTexts(await r.adapter.history()), ["Fix the bug"]);
  } finally {
    r.done();
  }
});

test("/fork in the terminal view: a many-line message, and one that only starts like it checked by /rewind's quote", async () => {
  const a = "Rewrite the uploader so that large files stream in chunks\nand retry on failure";
  // Its row is cut where a's is: the same on the screen, another message.
  const b = "Rewrite the uploader so that large files are fine as they are";
  const c = conversation(["Look at the uploader", a, "ok", b]);
  // Its Esc Esc doesn't open /rewind here (rebound keys): typed instead.
  const r = rig(["Look at the uploader", a, "ok", b], { firstChoice: 2, noDoubleEsc: true });
  try {
    r.write(S1, c.recs);
    await r.startIdle();
    assert.deepEqual(await r.adapter.fork!(c.p[1]!.uuid), { text: a });
    const tui = r.tuiState();
    assert.equal(tui.restored, a, "b's row looks the same; its quote doesn't match, so on up to a");
    assert.equal(tui.input, "", "two lines cleared");
    const keys = r.calls().filter((x) => x[0] === "keys").map((x) => x.slice(3).join(" "));
    assert.ok(keys.includes("esc"), "back to the list from b's choices");
    assert.ok(keys.includes("up up"), "the cursor from Never mind up to Restore conversation");
    assert.deepEqual(sent(r.calls()), ["/branch", "/rewind"]);
  } finally {
    r.done();
  }
});

test("/fork in the terminal view: before the first message is /clear; refused while it works or with text in its input", async () => {
  const c = conversation(["Fix the bug", "Try again"]);
  const r = rig(["Fix the bug", "Try again"]);
  try {
    r.write(S1, c.recs);
    await r.startIdle();
    r.event({ method: "event", params: { type: "status", terminal: "t9", data: { status: { app: "claude", state: "working" } } } });
    await new Promise((res) => setTimeout(res, 150));
    await assert.rejects(r.adapter.fork!(c.p[1]!.uuid), /working/);
    assert.deepEqual(sent(r.calls()), []);
    r.event({ method: "event", params: { type: "status", terminal: "t9", data: { status: { app: "claude", state: "idle" } } } });
    await new Promise((res) => setTimeout(res, 150));
    // Text in its input: /clear typed after it would send both.
    writeFileSync(join(r.d, "tui.json"), JSON.stringify({ ...r.tuiState(), input: "half a thought" }));
    await assert.rejects(r.adapter.fork!(c.p[0]!.uuid), /Claude Code's input has text in its terminal: send or clear it there first/);
    assert.deepEqual(sent(r.calls()), []);
    writeFileSync(join(r.d, "tui.json"), JSON.stringify({ ...r.tuiState(), input: "" }));
    assert.deepEqual(await r.adapter.fork!(c.p[0]!.uuid), { text: "Fix the bug" });
    assert.deepEqual(sent(r.calls()), ["/clear"]);
    assert.equal(r.tuiState().session, CLEAR);
    assert.equal((r.events.filter((e) => e.type === "session").at(-1) as any).file, r.transcript(CLEAR));
  } finally {
    r.done();
  }
});

test("/fork in the terminal view: a message /rewind doesn't list goes back to the original session, nothing restored", async () => {
  const c = conversation(["Fix the bug", "Try again", "Run the tests"]);
  const r = rig(["Fix the bug", "Run the tests"]);
  try {
    r.write(S1, c.recs);
    await r.startIdle();
    await assert.rejects(r.adapter.fork!(c.p[1]!.uuid), /Couldn't fork in Claude Code's terminal: that message isn't in its \/rewind list\. It's on this session as before/);
    assert.deepEqual(sent(r.calls()), ["/branch", `/resume ${S1}`]);
    const tui = r.tuiState();
    assert.equal(tui.session, S1);
    assert.equal(tui.mode, "prompt");
    assert.equal(tui.restored, undefined);
    assert.equal((r.events.filter((e) => e.type === "session").at(-1) as any).file, r.transcript(S1));
    assert.deepEqual(userTexts(await r.adapter.history()), ["Fix the bug", "Try again", "Run the tests"]);
  } finally {
    r.done();
  }
});

test("/fork <task> is the agent's own where it says so: the built-in takes [task]", () => {
  const caps = {
    steer: true, followUp: true, thinkingLevels: [], permissions: true, permissionModes: [], extensionUi: false,
    compact: false, compactInstructions: false, rename: false, fork: true, images: true, cost: false, tui: false,
  };
  const ctx = { name: "Claude Code", capabilities: caps, utility: () => null, tuiCommands: [] };
  const plain = builtins(ctx).find((b) => b.name === "fork")!;
  assert.equal(plain.args, undefined);
  const own = builtins({ ...ctx, forkTask: true }).find((b) => b.name === "fork")!;
  assert.equal(own.args, "[task]");
  assert.match(own.description, /Claude Code works on it in a copy, in the background/);
  assert.deepEqual(parseBuiltin("/fork fix the flaky test", [own]), { name: "fork", rest: "fix the flaky test", command: own });
  assert.equal(new ClaudeTerminalAdapter({ cwd: "/", command: "claude", args: [], log: () => {}, terminal: "t1", hc: "hc" }).agentForkTask, true);
});

test("the chat in a terminal view: /fork in its menu (with [task]), /fork <task> typed to the agent, no run stopped to fork", async () => {
  const { Chat } = await import("../../host/chat.ts");
  const { Attachments } = await import("../../host/attachments.ts");
  const dir = mkdtempSync(join(tmpdir(), "herdr-chat-tvf-chat-"));
  try {
    let host: any = null;
    const prompts: string[] = [];
    let aborted = 0;
    const adapter: any = {
      id: "claude", name: "Claude Code", tools: {},
      capabilities: { steer: true, followUp: true, thinkingLevels: [], permissions: true, permissionModes: [], extensionUi: false, compact: false, compactInstructions: false, rename: false, fork: true, images: true, cost: false, tui: false },
      sessions: { kind: "files", files: () => [], describe: () => null },
      alive: true, agentForkTask: true,
      start: async (_s: any, h: any) => { host = h; return { streaming: false, hasHistory: false }; },
      history: async () => [],
      commands: async () => [{ name: "rewind", description: "Go back", source: "extension" }],
      prompt: async (p: any) => { prompts.push(p.text); return { disposition: "handled" }; },
      forkPoints: async () => [{ id: "u1", text: "Fix the bug" }],
      fork: async () => { throw new Error("Claude Code is working: fork once it's done (or stop it first)."); },
      clearQueue: async () => [], abort: () => { aborted++; }, answer: () => {}, dispose: async () => {}, kill: () => {},
      listModels: async () => [], usage: async () => ({}), setModel: async () => {}, setThinking: async () => {}, setPermissionMode: async () => {},
      compact: async () => {}, newSession: async () => {}, switchSession: async () => {}, setName: async () => {},
    };
    const chat = new Chat({ chat: "tv-f", cwd: dir, session: null, adapter, terminal: null, view: "t9", attachments: new Attachments(join(dir, "att")), log: () => {} } as any);
    chat.start(null);
    await chat.whenReady(5000);
    await new Promise((r) => setTimeout(r, 50));
    const fork = chat.state.commands.find((c: any) => c.name === "fork");
    assert.ok(fork, "the view's menu has /fork");
    assert.equal(fork.args, "[task]");
    assert.equal(fork.handler, "client");
    await chat.send({ text: "/fork fix the flaky upload test" });
    assert.deepEqual(prompts, ["/fork fix the flaky upload test"], "Claude Code's own /fork <task>, as typed");
    // While Claude Code works, the fork is refused by the agent: the person's run isn't stopped for it.
    host.emit({ type: "run_started" });
    await assert.rejects(() => chat.fork("u1"), /working/);
    assert.equal(aborted, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
