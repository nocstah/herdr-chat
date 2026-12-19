// Comprehensive tests for `/btw` side questions across all 4 Herdr Chat providers
// (Claude Code, Codex, Pi, and Antigravity) plus client split-pane logic.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { parseBtwCommand } from "../../host/btw-types.ts";
import type { BtwContext, BtwRunner, BtwRunnerResult, BtwState } from "../../host/btw-types.ts";
import {
  BtwManager,
  applyClaudeStreamLine,
  applyCodexStreamLine,
  applyPiStreamLine,
  claudeSessionCwd,
  defaultStreamRunner,
} from "../../host/btw.ts";
import {
  AgyBtwManager,
  parseAgyAnnotations,
  sideTranscriptPath,
  annotationsPath,
} from "../../host/providers/antigravity/btw.ts";
import { parseModelsOutput } from "../../host/providers/antigravity/models.ts";
import { Chat } from "../../host/chat.ts";
import { Attachments } from "../../host/attachments.ts";
import type { ProviderAdapter } from "../../host/providers/types.ts";
import { HERDR_HOOK_ENV, idle } from "./harness.ts";
import { startClaude } from "../fake-claude/host.ts";
// @ts-ignore — plain JS mod logic tested directly in Node
import { btwEngineLabel, btwStatusSummary, btwThreadLabel, canPromoteBtwThread, findLiveBtwPane, formatBtwQuote, formatBtwSelectionQuote, formatBtwThreadQuote, parseBtwInput, pickActiveBtwThread, registerBtwPane, summarizeBtwTools, unregisterBtwPane } from "../../herdr-app/mods/chat/btw-logic.js";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(pred: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await wait(20);
  }
  assert.fail("timed out waiting for condition");
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

// ---------------------------------------------------------------- shared parsing & client logic

test("parseBtwCommand & client btw-logic helpers handle parsing, quoting, and pane registry", () => {
  assert.deepEqual(parseBtwCommand("/btw"), { question: "" });
  assert.deepEqual(parseBtwCommand("  /btw   why is port 3000 used? "), { question: "why is port 3000 used?" });
  assert.deepEqual(parseBtwCommand("/BTW line1\nline2"), { question: "line1\nline2" });
  assert.equal(parseBtwCommand("/btw-extra foo"), null);
  assert.equal(parseBtwCommand("hello /btw"), null);

  assert.deepEqual(parseBtwInput("/btw check auth"), { question: "check auth" });
  assert.equal(parseBtwInput("/btw2 nope"), null);

  const q = formatBtwQuote({ question: "Where is auth?", answer: "In `auth.ts`.\nLine 42." });
  assert.equal(q, "> **Side question:** Where is auth?\n>\n> In `auth.ts`.\n> Line 42.");

  const thread = {
    id: "t1",
    sideId: "11111111-2222-3333-4444-555555555555",
    title: "Where is auth?",
    via: "agent",
    exchanges: [
      { id: "e1", question: "Where is auth?", state: "answered", answer: "In auth.ts" },
      { id: "e2", question: "Any tests?", state: "answered", answer: "Yes, auth.test.ts" },
    ],
  };
  assert.match(formatBtwThreadQuote(thread), /In auth\.ts[\s\S]*Yes, auth\.test\.ts/);
  assert.equal(btwThreadLabel(thread, 10), "Where is…");
  assert.equal(canPromoteBtwThread(thread), true);
  assert.equal(canPromoteBtwThread({ ...thread, promoted: true }), false);
  assert.equal(canPromoteBtwThread({ ...thread, sideId: null }), false);
  assert.equal(btwEngineLabel("claude"), "Claude fork · read-only");
  assert.equal(btwEngineLabel("codex"), "Codex fork · read-only");
  assert.equal(btwEngineLabel("pi"), "Pi fork · read-only");
  assert.equal(btwEngineLabel("antigravity", "summary"), "Summary copy · read-only");

  assert.deepEqual(btwStatusSummary({ threads: [thread], activeId: "t1" }), { total: 1, asking: 0, answered: 1, errors: 0 });
  assert.equal(pickActiveBtwThread({ threads: [thread], activeId: "t1" })?.id, "t1");

  const livePanes = [{ pane: "p2", tab: "tb1" }, { pane: "p9", tab: "tb2" }];
  let map = registerBtwPane({ staleChat: { pane: "p-dead", tab: "tb0", btwId: "old" } }, "c1", { pane: "p2", tab: "tb1", btwId: "b1" }, livePanes);
  assert.equal(map.staleChat, undefined);
  assert.equal(findLiveBtwPane(map, "c1", livePanes)?.pane, "p2");
  assert.equal(findLiveBtwPane(map, "c1", []), null);
  map = unregisterBtwPane(map, "c1", "b1", livePanes);
  assert.equal(findLiveBtwPane(map, "c1", livePanes), null);

  assert.equal(
    formatBtwSelectionQuote("line one\nline two", "What does auth do?"),
    "> **From /btw (What does auth do?):**\n> line one\n> line two",
  );
  assert.equal(formatBtwSelectionQuote("   "), "");

  assert.equal(summarizeBtwTools([]), null);
  assert.deepEqual(
    summarizeBtwTools([
      { id: "1", name: "view_file", title: "Read a.ts", status: "done" },
      { id: "2", name: "read_file", title: "Read b.ts", status: "done" },
    ]),
    { total: 2, running: 0, done: 2, errors: 0, activeTitle: null, label: "Read 2 files" },
  );
  assert.deepEqual(
    summarizeBtwTools([
      { id: "1", name: "grep", title: "Search foo", status: "done" },
      { id: "2", name: "bash", title: "Run tests", status: "running" },
    ]),
    { total: 2, running: 1, done: 1, errors: 0, activeTitle: "Run tests", label: "Run tests (1/2)" },
  );
});

// ---------------------------------------------------------------- Claude Code /btw

test("BtwManager (Claude): forks read-only, streams tools/text, follows up, cleans up, and promotes", async () => {
  const dir = makeTempDir("herdr-btw-claude-");
  const home = join(dir, "home");
  const cfgDir = join(home, ".claude");
  const projDir = join(cfgDir, "projects", "-workspace-demo");
  const realCwd = join(dir, "repo");
  mkdirSync(projDir, { recursive: true });
  mkdirSync(realCwd, { recursive: true });

  const parentId = "aaaaaaaa-1111-2222-3333-444444444444";
  const parentFile = join(projDir, `${parentId}.jsonl`);
  writeFileSync(parentFile, JSON.stringify({ type: "user", cwd: realCwd, message: { role: "user", content: "hi" } }) + "\n");
  assert.equal(claudeSessionCwd(parentFile), realCwd);

  const calls: Array<{ cmd: string; args: string[]; cwd: string; env?: Record<string, string>; stdin?: string }> = [];
  const ids = [
    "bbbbbbbb-1111-2222-3333-444444444444",
    "cccccccc-1111-2222-3333-444444444444",
  ];
  let latest: BtwState | null = null;

  const runner: BtwRunner = async (cmd, args, opts) => {
    calls.push({ cmd, args, cwd: opts.cwd, env: opts.env, stdin: opts.stdin });
    const sidIdx = args.indexOf("--session-id");
    const sid = sidIdx >= 0 ? args[sidIdx + 1]! : args[args.indexOf("--resume") + 1]!;
    const outFile = join(projDir, `${sid}.jsonl`);
    writeFileSync(outFile, '{"type":"assistant"}\n');
    mkdirSync(join(projDir, sid), { recursive: true });

    const lines = [
      JSON.stringify({ type: "stream_event", event: { type: "content_block_start", content_block: { type: "tool_use", id: "tu1", name: "Read", input: { file_path: "src/app.ts" } } } }),
      JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "Checking app.ts" } } }),
      JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu1", is_error: false }] } }),
      JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "It listens on " } } }),
      JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "port 8080." } } }),
      JSON.stringify({ type: "assistant", message: { model: "claude-sonnet-4-6", content: [{ type: "text", text: "It listens on port 8080." }] } }),
      JSON.stringify({ type: "result", is_error: false, result: "It listens on port 8080." }),
    ];
    for (const l of lines) opts.onStdoutLine?.(l);
    return { stdout: lines.join("\n"), stderr: "", exitCode: 0, timedOut: false, aborted: false };
  };

  const mgr = new BtwManager({
    getContext: () => ({
      provider: "claude",
      command: "claude",
      cwd: join(dir, "other"),
      sessionFile: parentFile,
      model: "sonnet",
      thinking: "high",
      terminalView: false,
    }),
    onChange: (st) => { latest = st; },
    log: () => {},
    runner,
    home,
    newId: () => ids.shift()!,
  });

  try {
    const t1 = await mgr.ask("Which port does it listen on?");
    await waitUntil(() => latest?.threads[0]?.exchanges[0]?.state === "answered");

    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.cwd, realCwd);
    assert.equal(calls[0]!.env?.CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1");
    assert.ok(calls[0]!.args.includes("--fork-session"));
    assert.ok(calls[0]!.args.includes("--tools"));
    assert.equal(calls[0]!.args[calls[0]!.args.indexOf("--tools") + 1], "Read,Grep,Glob");
    assert.equal(calls[0]!.args[calls[0]!.args.indexOf("--resume") + 1], parentId);
    assert.equal(latest!.threads[0]!.exchanges[0]!.answer, "It listens on port 8080.");
    assert.equal(latest!.threads[0]!.exchanges[0]!.tools[0]!.status, "done");
    assert.equal(latest!.threads[0]!.exchanges[0]!.thinking, "Checking app.ts");

    // Follow-up reuses the forked session id without --fork-session.
    await mgr.follow(t1.id, "Is TLS enabled?");
    await waitUntil(() => latest?.threads[0]?.exchanges[1]?.state === "answered");
    assert.equal(calls.length, 2);
    assert.equal(calls[1]!.args.includes("--fork-session"), false);
    assert.equal(calls[1]!.args[calls[1]!.args.indexOf("--resume") + 1], "bbbbbbbb-1111-2222-3333-444444444444");

    // Second thread gets promoted; closing all discards thread 1's copy while preserving thread 2's!
    const t2 = await mgr.ask("Check database schema");
    await waitUntil(() => latest?.threads[1]?.exchanges[0]?.state === "answered");
    const plan = await mgr.promote(t2.id);
    assert.equal(plan.kind, "chat");
    if (plan.kind === "chat") {
      assert.equal(plan.provider, "claude");
      assert.equal(plan.session, join(projDir, "cccccccc-1111-2222-3333-444444444444.jsonl"));
    }

    await mgr.closeAll();
    assert.equal(latest, null);
    assert.equal(existsSync(join(projDir, "bbbbbbbb-1111-2222-3333-444444444444.jsonl")), false);
    assert.equal(existsSync(join(projDir, "bbbbbbbb-1111-2222-3333-444444444444")), false);
    assert.equal(existsSync(join(projDir, "cccccccc-1111-2222-3333-444444444444.jsonl")), true);
    assert.equal(existsSync(parentFile), true);
  } finally {
    mgr.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- Codex /btw

test("BtwManager (Codex): forks read-only thread, follows up, deletes ephemeral copy on close, preserves promoted", async () => {
  const dir = makeTempDir("herdr-btw-codex-");
  const codexHome = join(dir, ".codex");
  const sessDir = join(codexHome, "sessions");
  mkdirSync(sessDir, { recursive: true });

  const parentThread = "11111111-aaaa-bbbb-cccc-222222222222";
  const copy1 = "33333333-aaaa-bbbb-cccc-444444444444";
  const copy2 = "55555555-aaaa-bbbb-cccc-666666666666";
  let forkIdx = 0;
  const calls: Array<{ args: string[]; env?: Record<string, string> }> = [];
  let latest: BtwState | null = null;

  const runner: BtwRunner = async (_cmd, args, opts) => {
    calls.push({ args, env: opts.env });
    if (args[0] === "delete") {
      return { stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false };
    }
    const isFork = args.includes("fork");
    const tid = isFork ? (forkIdx++ === 0 ? copy1 : copy2) : copy1;
    writeFileSync(join(sessDir, `rollout-2026-${tid}.jsonl`), "{}\n");
    const lines = [
      JSON.stringify({ type: "thread.started", thread_id: tid }),
      JSON.stringify({ type: "item.started", item: { id: "cmd1", type: "command_execution", command: "rg TODO" } }),
      JSON.stringify({ type: "item.completed", item: { id: "cmd1", type: "command_execution", command: "rg TODO", exit_code: 0 } }),
      JSON.stringify({ type: "item.completed", item: { id: "msg1", type: "agent_message", text: "Found 2 TODOs." } }),
    ];
    for (const l of lines) opts.onStdoutLine?.(l);
    return { stdout: lines.join("\n"), stderr: "", exitCode: 0, timedOut: false, aborted: false };
  };

  const mgr = new BtwManager({
    getContext: () => ({
      provider: "codex",
      command: "codex",
      cwd: dir,
      sessionFile: join(sessDir, `rollout-2026-${parentThread}.jsonl`),
      sessionId: parentThread,
      configDir: codexHome,
      model: "gpt-5.4",
      thinking: "medium",
      terminalView: true,
    }),
    onChange: (st) => { latest = st; },
    log: () => {},
    runner,
    home: dir,
  });

  try {
    const t1 = await mgr.ask("Any TODOs?");
    await waitUntil(() => latest?.threads[0]?.exchanges[0]?.state === "answered");
    assert.deepEqual(calls[0]!.args.slice(0, 5), ["exec", "--json", "--skip-git-repo-check", "-s", "read-only"]);
    assert.ok(calls[0]!.args.includes("fork"));
    assert.ok(calls[0]!.args.includes(parentThread));
    assert.equal(latest!.threads[0]!.exchanges[0]!.answer, "Found 2 TODOs.");
    assert.equal(latest!.threads[0]!.exchanges[0]!.tools.length, 1);

    await mgr.follow(t1.id, "Which files?");
    await waitUntil(() => latest?.threads[0]?.exchanges[1]?.state === "answered");
    assert.ok(calls[1]!.args.includes("resume"));
    assert.ok(calls[1]!.args.includes(copy1));

    const t2 = await mgr.ask("Promote me");
    await waitUntil(() => latest?.threads[1]?.exchanges[0]?.state === "answered");
    const plan = await mgr.promote(t2.id);
    assert.equal(plan.kind, "terminal");
    if (plan.kind === "terminal") {
      assert.deepEqual(plan.argv.slice(0, 3), ["codex", "resume", "--no-daemon"]);
      assert.equal(plan.argv.at(-1), copy2);
    }

    await mgr.closeAll();
    const deleteCalls = calls.filter((c) => c.args[0] === "delete");
    assert.equal(deleteCalls.length, 1);
    assert.deepEqual(deleteCalls[0]!.args, ["delete", "--force", copy1]);
  } finally {
    mgr.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- Pi /btw

test("BtwManager (Pi): forks into scratch dir with read-only tools, cleans up scratch, copies into real sessions on promote", async () => {
  const dir = makeTempDir("herdr-btw-pi-");
  const realSessions = join(dir, "pi-sessions");
  const scratchRoot = join(dir, "scratch");
  mkdirSync(realSessions, { recursive: true });
  mkdirSync(scratchRoot, { recursive: true });
  const parentSession = join(realSessions, "2026-12-12_parent.jsonl");
  writeFileSync(parentSession, '{"type":"session","version":3,"id":"p0"}\n');

  const calls: Array<{ args: string[] }> = [];
  let latest: BtwState | null = null;

  const runner: BtwRunner = async (_cmd, args, opts) => {
    calls.push({ args });
    const sd = args[args.indexOf("--session-dir") + 1]!;
    const outFile = join(sd, "2026-12-12_copy.jsonl");
    if (!existsSync(outFile)) writeFileSync(outFile, '{"type":"session","version":3,"id":"c1"}\n');
    const lines = [
      JSON.stringify({ type: "tool_execution_start", toolCallId: "pt1", toolName: "grep", args: { pattern: "init" } }),
      JSON.stringify({ type: "tool_execution_end", toolCallId: "pt1", toolName: "grep", isError: false }),
      JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Found in main.ts." } }),
      JSON.stringify({ type: "message_end", message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-4-6", stopReason: "stop", content: [{ type: "text", text: "Found in main.ts." }] } }),
    ];
    for (const l of lines) opts.onStdoutLine?.(l);
    return { stdout: lines.join("\n"), stderr: "", exitCode: 0, timedOut: false, aborted: false };
  };

  const mgr = new BtwManager({
    getContext: () => ({
      provider: "pi",
      command: "pi",
      cwd: dir,
      sessionFile: parentSession,
      model: "anthropic/claude-sonnet-4-6",
      thinking: "low",
      terminalView: false,
    }),
    onChange: (st) => { latest = st; },
    log: () => {},
    runner,
    scratchRoot,
  });

  try {
    const t1 = await mgr.ask("Where is init?");
    await waitUntil(() => latest?.threads[0]?.exchanges[0]?.state === "answered");
    assert.ok(calls[0]!.args.includes("--fork"));
    assert.equal(calls[0]!.args[calls[0]!.args.indexOf("--tools") + 1], "read,grep,find,ls");
    assert.ok(calls[0]!.args.includes("--no-extensions"));
    assert.equal(latest!.threads[0]!.exchanges[0]!.answer, "Found in main.ts.");
    assert.equal(latest!.threads[0]!.exchanges[0]!.tools[0]!.status, "done");

    // Follow-up uses --session <copyFile> inside same scratchDir.
    await mgr.follow(t1.id, "What line?");
    await waitUntil(() => latest?.threads[0]?.exchanges[1]?.state === "answered");
    assert.ok(calls[1]!.args.includes("--session"));
    assert.equal(calls[1]!.args.includes("--fork"), false);

    // Promote copies the scratch session JSONL into Pi's real sessions folder and removes scratchDir.
    const plan = await mgr.promote(t1.id);
    assert.equal(plan.kind, "chat");
    if (plan.kind === "chat") {
      assert.equal(plan.provider, "pi");
      assert.equal(dirname(plan.session!), realSessions);
      assert.equal(existsSync(plan.session!), true);
    }

    // Second ephemeral thread gets removed cleanly on closeAll().
    await mgr.ask("Ephemeral question");
    await waitUntil(() => latest?.threads[1]?.exchanges[0]?.state === "answered");
    await mgr.closeAll();
    assert.equal(readdirSync(scratchRoot).length, 0);
  } finally {
    mgr.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- Antigravity native /btw

test("AgyBtwManager: native TUI /btw syncs annotations + transcript, supports blocked fallback, cleanup, and promote", async () => {
  const dir = makeTempDir("herdr-btw-agy-");
  const dataDir = join(dir, "agy-data");
  const mainConv = "aaaaaaaa-0000-0000-0000-000000000001";
  const nativeSide = "bbbbbbbb-0000-0000-0000-000000000002";
  const summarySide = "cccccccc-0000-0000-0000-000000000003";
  const mainTranscript = sideTranscriptPath(dataDir, mainConv);
  mkdirSync(dirname(mainTranscript), { recursive: true });
  mkdirSync(dirname(annotationsPath(dataDir, mainConv)), { recursive: true });
  writeFileSync(mainTranscript, JSON.stringify({ type: "USER_INPUT", content: "Build feature X" }) + "\n");

  const parsedAnn = parseAgyAnnotations(`side_question_cascade_ids: "${nativeSide}"\nside_question_titles { key: "${nativeSide}" value: "Quick check" }\n`);
  assert.deepEqual(parsedAnn.sideIds, [nativeSide]);
  assert.equal(parsedAnn.titles[nativeSide], "Quick check");

  let canSend = true;
  const cleaned: string[] = [];
  let latest: BtwState | null = null;
  const catalog = parseModelsOutput("gemini-4-neon-high  Gemini 4 Neon (High)\n");

  const mgr = new AgyBtwManager({
    cwd: dir,
    command: "agy",
    log: () => {},
    catalog: () => catalog,
    onChange: (st) => { latest = st; },
    canSendTui: () => canSend,
    sendTui: async (line) => {
      assert.match(line, /^\/btw /);
      writeFileSync(annotationsPath(dataDir, mainConv), `side_question_cascade_ids: "${nativeSide}"\n`);
      const sidePath = sideTranscriptPath(dataDir, nativeSide);
      mkdirSync(dirname(sidePath), { recursive: true });
      writeFileSync(
        sidePath,
        [
          JSON.stringify({ type: "USER_INPUT", content: "What does X return?", timestamp: "2026-12-12T00:00:01Z" }),
          JSON.stringify({ type: "PLANNER_RESPONSE", content: "X returns a Promise<number>.", model: "gemini-4-neon-high", timestamp: "2026-12-12T00:00:02Z" }),
        ].join("\n") + "\n",
      );
    },
    runner: async (_cmd, args) => {
      if (args[0] === "conversations" && args[1] === "clean") {
        cleaned.push(args[3]!);
        return { stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false };
      }
      const brainDir = join(dataDir, "brain", summarySide);
      mkdirSync(brainDir, { recursive: true });
      return {
        stdout: JSON.stringify({ status: "SUCCESS", conversation_id: summarySide, response: "Summary fallback answer." }),
        stderr: "",
        exitCode: 0,
        timedOut: false,
        aborted: false,
      };
    },
    pollMs: 25,
    openTimeoutMs: 500,
  });

  try {
    mgr.bind(dataDir, mainConv, mainTranscript);
    const t1 = await mgr.ask("What does X return?");
    await waitUntil(() => latest?.threads[0]?.exchanges[0]?.state === "answered");
    assert.equal(latest!.threads[0]!.sideId, nativeSide);
    assert.equal(latest!.threads[0]!.exchanges[0]!.answer, "X returns a Promise<number>.");

    const promoted = await mgr.promote(t1.id);
    assert.equal(promoted.kind, "terminal");
    if (promoted.kind === "terminal") {
      assert.deepEqual(promoted.argv, ["agy", "--conversation", nativeSide]);
    }

    // Blocked TUI falls back to summary `agy -p` and cleans it up on closeAll().
    canSend = false;
    await mgr.ask("Blocked question");
    await waitUntil(() => latest?.threads[1]?.exchanges[0]?.state === "answered");
    assert.equal(latest!.threads[1]!.via, "summary");
    assert.equal(latest!.threads[1]!.exchanges[0]!.answer, "Summary fallback answer.");

    await mgr.closeAll();
    assert.equal(latest, null);
    assert.deepEqual(cleaned, [summarySide]);
  } finally {
    mgr.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AgyBtwManager: syncFromDisk racing tryNativeTuiBtw binds single thread without duplicate or fallback", async () => {
  const dir = makeTempDir("herdr-btw-agy-race-");
  const dataDir = join(dir, "agy-data");
  const mainConv = "11111111-0000-0000-0000-000000000001";
  const nativeSide = "22222222-0000-0000-0000-000000000002";
  const mainTranscript = sideTranscriptPath(dataDir, mainConv);
  mkdirSync(dirname(mainTranscript), { recursive: true });
  mkdirSync(dirname(annotationsPath(dataDir, mainConv)), { recursive: true });
  writeFileSync(mainTranscript, JSON.stringify({ type: "USER_INPUT", content: "Main task" }) + "\n");

  let runnerCalled = 0;
  let latest: BtwState | null = null;
  let mgr!: AgyBtwManager;

  mgr = new AgyBtwManager({
    cwd: dir,
    command: "agy",
    log: () => {},
    catalog: () => [],
    onChange: (st) => { latest = st; },
    canSendTui: () => true,
    sendTui: async () => {
      // Simulate Antigravity writing annotations AND syncFromDisk() polling BEFORE tryNativeTuiBtw's loop runs!
      writeFileSync(annotationsPath(dataDir, mainConv), `side_question_cascade_ids: "${nativeSide}"\n`);
      const sidePath = sideTranscriptPath(dataDir, nativeSide);
      mkdirSync(dirname(sidePath), { recursive: true });
      writeFileSync(
        sidePath,
        [
          JSON.stringify({ type: "USER_INPUT", content: "Any new mods?", created_at: "2026-12-13T00:00:01Z" }),
          JSON.stringify({ type: "PLANNER_RESPONSE", content: "Yes, two new mods.", created_at: "2026-12-13T00:00:02Z" }),
        ].join("\n") + "\n",
      );
      mgr.syncFromDisk();
    },
    runner: async () => {
      runnerCalled++;
      return { stdout: "", stderr: "", exitCode: 1, timedOut: false, aborted: false };
    },
    pollMs: 20,
    openTimeoutMs: 300,
  });

  try {
    mgr.bind(dataDir, mainConv, mainTranscript);
    await mgr.ask("Any new mods?");
    await waitUntil(() => latest?.threads[0]?.exchanges[0]?.state === "answered");
    await wait(80);
    assert.equal(latest!.threads.length, 1, "must not spawn a duplicate second thread");
    assert.equal(latest!.threads[0]!.sideId, nativeSide);
    assert.equal(latest!.threads[0]!.via, "agent");
    assert.equal(latest!.threads[0]!.exchanges[0]!.answer, "Yes, two new mods.");
    assert.equal(runnerCalled, 0, "must not fall back to agy -p summary");
  } finally {
    mgr.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AgyBtwManager: summary fallback live-tails new brain transcript for tools & thinking before exit", async () => {
  const dir = makeTempDir("herdr-btw-agy-tail-");
  const dataDir = join(dir, "agy-data");
  const mainConv = "33333333-0000-0000-0000-000000000001";
  const summarySide = "44444444-0000-0000-0000-000000000002";
  const mainTranscript = sideTranscriptPath(dataDir, mainConv);
  mkdirSync(dirname(mainTranscript), { recursive: true });
  mkdirSync(dirname(annotationsPath(dataDir, mainConv)), { recursive: true });
  writeFileSync(mainTranscript, JSON.stringify({ type: "USER_INPUT", content: "Main task" }) + "\n");

  const snapshots: BtwState[] = [];
  let releaseRunner!: () => void;
  const runnerHold = new Promise<void>((r) => { releaseRunner = r; });

  const mgr = new AgyBtwManager({
    cwd: dir,
    command: "agy",
    log: () => {},
    catalog: () => [],
    onChange: (st) => { if (st) snapshots.push(st); },
    canSendTui: () => false,
    sendTui: async () => {},
    runner: async (_cmd, args) => {
      if (args[0] === "conversations" && args[1] === "clean") {
        return { stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false };
      }
      const pIdx = args.indexOf("-p");
      const prompt = pIdx >= 0 ? args[pIdx + 1]! : "";
      const sidePath = sideTranscriptPath(dataDir, summarySide);
      mkdirSync(dirname(sidePath), { recursive: true });
      writeFileSync(
        sidePath,
        [
          JSON.stringify({ type: "USER_INPUT", content: prompt, created_at: "2026-12-13T00:00:01Z" }),
          JSON.stringify({
            type: "PLANNER_RESPONSE",
            thinking: "Inspecting mods directory",
            tool_calls: [{ id: "tc1", name: "list_dir", args: JSON.stringify({ DirectoryPath: dir }) }],
            created_at: "2026-12-13T00:00:02Z",
          }),
        ].join("\n") + "\n",
      );
      await runnerHold;
      return {
        stdout: JSON.stringify({ status: "SUCCESS", conversation_id: summarySide, response: "Found 3 mods." }),
        stderr: "",
        exitCode: 0,
        timedOut: false,
        aborted: false,
      };
    },
    pollMs: 25,
  });

  try {
    mgr.bind(dataDir, mainConv, mainTranscript);
    await mgr.ask("Which mods exist?");
    await waitUntil(() => snapshots.some((s) => s.threads[0]?.exchanges[0]?.state === "asking" && s.threads[0].exchanges[0].tools.length > 0));
    const live = snapshots.find((s) => s.threads[0]?.exchanges[0]?.state === "asking" && s.threads[0].exchanges[0].tools.length > 0)!;
    assert.equal(live.threads[0]!.exchanges[0]!.thinking, "Inspecting mods directory");
    assert.equal(live.threads[0]!.exchanges[0]!.tools[0]!.status, "running");

    releaseRunner();
    await waitUntil(() => snapshots.at(-1)?.threads[0]?.exchanges[0]?.state === "answered");
    assert.equal(snapshots.at(-1)!.threads[0]!.exchanges[0]!.answer, "Found 3 mods.");
  } finally {
    releaseRunner();
    mgr.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- Chat WS ops end-to-end

test("Chat.op dispatches btw_ask, btw_select, btw_promote, and btw_pane_closed", async () => {
  const dir = makeTempDir("herdr-btw-chatop-");
  const scratchRoot = join(dir, "scratch");
  mkdirSync(scratchRoot, { recursive: true });
  const fakeSession = join(dir, "parent.jsonl");
  writeFileSync(fakeSession, '{"type":"session","version":3,"id":"p"}\n');

  const adapter: ProviderAdapter = {
    id: "pi",
    name: "Pi",
    capabilities: {
      steer: true, followUp: true, thinkingLevels: [], permissions: false, permissionModes: [],
      extensionUi: false, compact: false, compactInstructions: false, rename: false, fork: false,
      images: false, cost: false, tui: false,
    },
    tools: { names: {} },
    alive: true,
    sessions: { kind: "files", files: () => [], describe: () => null },
    start: async () => ({ streaming: false, hasHistory: false }),
    dispose: async () => {},
    kill: () => {},
    prompt: async () => ({ disposition: "handled" }),
    clearQueue: async () => [],
    abort: () => {},
    answer: () => {},
    history: async () => [],
    listModels: async () => [],
    commands: async () => [],
    usage: async () => ({ contextTokens: null, contextWindow: null, percent: null, cost: null }),
    tuiCommand: () => [],
    setModel: async () => {},
    setThinking: async () => {},
    setPermissionMode: async () => {},
    compact: async () => {},
    newSession: async () => {},
    switchSession: async () => {},
    setName: async () => {},
    btwContext: () => ({
      provider: "pi",
      command: "pi",
      cwd: dir,
      sessionFile: fakeSession,
      terminalView: false,
    }),
  };

  const runner: BtwRunner = async (_cmd, args, opts) => {
    const sd = args[args.indexOf("--session-dir") + 1]!;
    writeFileSync(join(sd, "copy.jsonl"), '{"type":"session","version":3,"id":"c"}\n');
    const line = JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Quick reply!\n\n```ts\nconst x = 1;\n```" }],
      },
    });
    opts.onStdoutLine?.(line);
    return { stdout: line, stderr: "", exitCode: 0, timedOut: false, aborted: false };
  };

  const chat = new Chat({
    chat: "c-btw-test",
    cwd: dir,
    session: fakeSession,
    adapter,
    terminal: null,
    attachments: new Attachments(join(dir, "att")),
    log: () => {},
    btwRunner: runner,
  });

  try {
    assert.ok(chat.state.commands.some((c) => c.name === "btw" && c.source === "builtin" && c.handler === "client"));
    const asked = (await chat.op("btw_ask", { question: "Hello side?" })) as any;
    assert.ok(asked.thread?.id);
    await waitUntil(() => chat.state.btw?.threads[0]?.exchanges[0]?.state === "answered");
    const ex0 = chat.state.btw!.threads[0]!.exchanges[0]!;
    assert.equal(ex0.answer, "Quick reply!\n\n```ts\nconst x = 1;\n```");
    assert.ok(Array.isArray(ex0.blocks) && ex0.blocks.some((b) => b.type === "code" && b.lang === "ts"), "Chat must enrich /btw answers with host-highlighted blocks");

    await chat.op("btw_select", { thread: asked.thread.id });
    assert.equal(chat.state.btw!.activeId, asked.thread.id);

    const closed = (await chat.op("btw_pane_closed", {})) as any;
    assert.equal(closed.btw, null);
    assert.equal(chat.state.btw, null);
  } finally {
    await chat.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- stream parser edge cases

test("Stream parsers handle partial/error/non-JSON lines gracefully", () => {
  const stC = { answer: "", finalAnswer: null, thinking: "", tools: [], model: null, error: null, threadId: null };
  assert.equal(applyClaudeStreamLine("not json", stC, "/tmp"), false);
  assert.equal(applyClaudeStreamLine(JSON.stringify({ type: "result", is_error: true, result: "Rate limited" }), stC, "/tmp"), true);
  assert.equal(stC.error, "Rate limited");

  const stX = { answer: "", finalAnswer: null, thinking: "", tools: [], model: null, error: null, threadId: null };
  assert.equal(applyCodexStreamLine(JSON.stringify({ type: "turn.failed", error: { message: "Auth expired" } }), stX, "/tmp"), true);
  assert.equal(stX.error, "Auth expired");

  const stP = { answer: "", finalAnswer: null, thinking: "", tools: [], model: null, error: null, threadId: null };
  assert.equal(applyPiStreamLine(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "No API key" } }), stP, "/tmp"), true);
  assert.equal(stP.error, "No API key");
});

// ---------------------------------------------------------------- hardening: one test per defect

const exited = (over: Partial<BtwRunnerResult> = {}): BtwRunnerResult => ({ stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false, ...over });
/** Settles when the run is stopped: until then the runner call is "still answering". */
const stopped = (signal: AbortSignal | undefined) => new Promise<void>((r) => signal!.addEventListener("abort", () => r(), { once: true }));
const claudeResult = (text: string) => JSON.stringify({ type: "result", is_error: false, result: text });
const codexAnswer = (text: string) => JSON.stringify({ type: "item.completed", item: { id: "msg", type: "agent_message", text } });
const piAnswer = (text: string) => JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] } });
const TOO_MANY = "Wait for a side question to finish first (4 are running).";
const MOVED = "This side question moved to its own tab.";
const HOOK_VARS = ["HERDR_CHAT_HOST", "HERDR_PANE_ID", "HERDR_SOCKET_PATH", "HERDR_ENV"] as const;

/** Runs `work` with Herdr's hook variables set, as a host started from a Herdr pane has them. */
async function withHookEnv(work: () => Promise<void>): Promise<void> {
  const before = HOOK_VARS.map((k) => process.env[k]);
  delete process.env.HERDR_CHAT_HOST;
  Object.assign(process.env, HERDR_HOOK_ENV);
  try {
    await work();
  } finally {
    HOOK_VARS.forEach((k, i) => (before[i] === undefined ? delete process.env[k] : (process.env[k] = before[i])));
  }
}

/** A Claude Code config dir under a throwaway home, with one conversation in it. */
function claudeFixture(prefix: string) {
  const dir = makeTempDir(prefix);
  const home = join(dir, "home");
  const projDir = join(home, ".claude", "projects", "-workspace-demo");
  mkdirSync(projDir, { recursive: true });
  const parentId = "aaaaaaaa-1111-2222-3333-444444444444";
  const parentFile = join(projDir, `${parentId}.jsonl`);
  writeFileSync(parentFile, JSON.stringify({ type: "user", cwd: dir, message: { role: "user", content: "hi" } }) + "\n");
  const context = (): BtwContext => ({ provider: "claude", command: "claude", cwd: dir, sessionFile: parentFile, terminalView: false });
  return { dir, home, projDir, parentId, parentFile, context };
}

/** An Antigravity data dir with a main conversation: `annotate` lists its side conversations, `side` writes one's transcript. */
function agyFixture(prefix: string) {
  const dir = makeTempDir(prefix);
  const dataDir = join(dir, "agy-data");
  const mainConv = "aaaaaaaa-0000-0000-0000-00000000000a";
  const mainTranscript = sideTranscriptPath(dataDir, mainConv);
  mkdirSync(dirname(mainTranscript), { recursive: true });
  mkdirSync(dirname(annotationsPath(dataDir, mainConv)), { recursive: true });
  writeFileSync(mainTranscript, JSON.stringify({ type: "USER_INPUT", content: "Main task" }) + "\n");
  const annotate = (ids: string[]) => writeFileSync(annotationsPath(dataDir, mainConv), ids.map((id) => `side_question_cascade_ids: "${id}"\n`).join(""));
  const side = (id: string, records: object[]) => {
    const path = sideTranscriptPath(dataDir, id);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
    return path;
  };
  return { dir, dataDir, mainConv, mainTranscript, annotate, side };
}
const asked = (content: string) => ({ type: "USER_INPUT", content });
const replied = (content: string) => ({ type: "PLANNER_RESPONSE", content });
const sideId = (n: number) => `${String(n).repeat(8)}-0000-0000-0000-000000000000`;
/** An executable stand-in for `agy`, as a shell script. */
function agyScript(dir: string, body: string): string {
  const path = join(dir, "agy");
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

// ---- 1. the host's exit

test("host exit: the host deletes its /btw copies as it ends, the one still answering too; the side agent runs without Herdr's hook variables", async () => {
  const h = await startClaude({
    name: "btw-exit",
    scenario: { turns: [{ match: "slow side", steps: [{ text: "Reading first." }, { tool: "Read", input: { file_path: "notes.txt" }, durationMs: 60_000 }, { text: "Done." }] }] },
    env: HERDR_HOOK_ENV,
  });
  try {
    const c = h.client;
    await c.waitFor(idle, 10_000, "started");
    await c.req("send", { text: "Remember the pelican" });
    await c.waitFor((x) => idle(x) && x.items.some((i) => i.kind === "assistant" && !i.streaming), 10_000, "the main turn");
    const parent = basename(c.state.sessionFile);
    const sessions = () => readdirSync(dirname(c.state.sessionFile)).filter((f) => f.endsWith(".jsonl")).sort();
    assert.deepEqual(sessions(), [parent]);

    await c.req("btw_ask", { question: "What did I ask?" });
    await c.waitFor((x) => x.state.btw?.threads[0]?.exchanges[0]?.state === "answered", 10_000, "the first side answer");
    await c.req("btw_ask", { question: "A slow side question" });
    await c.waitFor((x) => x.state.btw?.threads[1]?.exchanges[0]?.answer.length > 0, 10_000, "the second side answer streams");
    assert.equal(c.state.btw.threads[1].exchanges[0].state, "asking");
    const copies: string[] = c.state.btw.threads.map((t: any) => `${t.sideId}.jsonl`);
    assert.deepEqual(sessions(), [parent, ...copies].sort(), "both copies are on disk");

    // The side agent is Claude Code's fork, without the main chat's MCP servers and without Herdr's hook variables.
    const forks = h.inputs().filter((r) => r.type === "_start" && r.argv.includes("--fork-session"));
    assert.equal(forks.length, 2);
    for (const f of forks) {
      assert.ok(f.argv.includes("--strict-mcp-config"), "--strict-mcp-config");
      assert.deepEqual(HOOK_VARS.map((k) => f.env[k]), [null, null, null, null], "Herdr's hook variables stripped, and not marked as the chat's agent");
    }

    await h.stop();
    assert.equal(h.exitCode, 0);
    assert.deepEqual(sessions(), [parent], "the host's exit left no copy behind");
  } finally {
    await h.stop();
  }
});

test("BtwManager (Codex): the copy is on its thread as soon as Codex names it, and dispose() settles once it is deleted", async () => {
  const dir = makeTempDir("herdr-btw-codex-early-");
  const codexHome = join(dir, ".codex");
  const sessDir = join(codexHome, "sessions");
  mkdirSync(sessDir, { recursive: true });
  const parent = "11111111-aaaa-bbbb-cccc-222222222222";
  const copy = "33333333-aaaa-bbbb-cccc-444444444444";
  const deletes: string[][] = [];

  const runner: BtwRunner = async (_cmd, args, opts) => {
    if (args[0] === "delete") {
      deletes.push(args);
      return exited();
    }
    writeFileSync(join(sessDir, `rollout-2026-${copy}.jsonl`), "{}\n");
    opts.onStdoutLine?.(JSON.stringify({ type: "thread.started", thread_id: copy }));
    opts.onStdoutLine?.(JSON.stringify({ type: "item.started", item: { id: "cmd1", type: "command_execution", command: "rg TODO" } }));
    // Still answering when the host ends; the process takes a moment to die.
    await stopped(opts.signal);
    await wait(30);
    return exited({ exitCode: null, aborted: true });
  };
  const mgr = new BtwManager({
    getContext: () => ({ provider: "codex", command: "codex", cwd: dir, sessionFile: null, sessionId: parent, configDir: codexHome, terminalView: true }),
    onChange: () => {},
    log: () => {},
    runner,
    home: dir,
  });

  try {
    await mgr.ask("Any TODOs?");
    await waitUntil(() => mgr.snapshot()?.threads[0]?.sideId === copy);
    assert.equal(mgr.snapshot()!.threads[0]!.exchanges[0]!.state, "asking", "known while Codex still answers");

    await mgr.dispose();
    assert.deepEqual(deletes, [["delete", "--force", copy]]);
  } finally {
    await mgr.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 3. the side agent's environment and tools

test("side agents run without Herdr's hook variables (both runners), and Claude Code's without MCP servers", async () => {
  const fx = claudeFixture("herdr-btw-env-");
  const argv: string[][] = [];
  const mgr = new BtwManager({
    getContext: fx.context,
    onChange: () => {},
    log: () => {},
    runner: async (_cmd, args, opts) => {
      argv.push(args);
      const at = args.indexOf("--session-id");
      if (at >= 0) writeFileSync(join(fx.projDir, `${args[at + 1]}.jsonl`), "{}\n");
      opts.onStdoutLine?.(claudeResult("Yes."));
      return exited();
    },
    home: fx.home,
  });
  const agy = new AgyBtwManager({
    cwd: fx.dir,
    command: agyScript(fx.dir, `printf '{"status":"SUCCESS","response":"%s"}' "\${HERDR_CHAT_HOST:-none} \${HERDR_PANE_ID:-none} \${HERDR_SOCKET_PATH:-none} \${HERDR_ENV:-none}"`),
    log: () => {},
    catalog: () => [],
    onChange: () => {},
    canSendTui: () => false,
    sendTui: async () => {},
  });

  try {
    await withHookEnv(async () => {
      const res = await defaultStreamRunner("sh", ["-c", 'echo "${HERDR_CHAT_HOST:-none} ${HERDR_PANE_ID:-none} ${HERDR_SOCKET_PATH:-none} ${HERDR_ENV:-none} $BTW_EXTRA"'], {
        cwd: fx.dir,
        env: { BTW_EXTRA: "kept" },
        timeoutMs: 5000,
      });
      assert.equal(res.stdout.trim(), "none none none none kept");

      await agy.ask("Which variables?");
      await waitUntil(() => agy.snapshot()?.threads[0]?.exchanges[0]?.state !== "asking");
      assert.equal(agy.snapshot()!.threads[0]!.exchanges[0]!.answer, "none none none none");
    });

    const t = await mgr.ask("Is it up?");
    await waitUntil(() => mgr.snapshot()?.threads[0]?.exchanges[0]?.state === "answered");
    await mgr.follow(t.id, "Still?");
    await waitUntil(() => mgr.snapshot()?.threads[0]?.exchanges[1]?.state === "answered");
    assert.equal(argv.length, 2);
    for (const args of argv) assert.ok(args.includes("--strict-mcp-config"), args.join(" "));
  } finally {
    agy.dispose();
    await mgr.dispose();
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

// ---- 4. Codex: the copy's `since` across a follow-up

test("BtwManager (Codex): the copy is still deleted after a follow-up asked more than the clock slack later", async () => {
  const dir = makeTempDir("herdr-btw-codex-since-");
  const codexHome = join(dir, ".codex");
  const sessDir = join(codexHome, "sessions");
  mkdirSync(sessDir, { recursive: true });
  const parent = "11111111-aaaa-bbbb-cccc-222222222222";
  const copy = "33333333-aaaa-bbbb-cccc-444444444444";
  const calls: string[][] = [];

  const mgr = new BtwManager({
    getContext: () => ({ provider: "codex", command: "codex", cwd: dir, sessionFile: null, sessionId: parent, configDir: codexHome, terminalView: true }),
    onChange: () => {},
    log: () => {},
    runner: async (_cmd, args, opts) => {
      calls.push(args);
      if (args[0] === "delete") return exited();
      writeFileSync(join(sessDir, `rollout-2026-${copy}.jsonl`), "{}\n");
      opts.onStdoutLine?.(JSON.stringify({ type: "thread.started", thread_id: copy }));
      opts.onStdoutLine?.(codexAnswer("Two."));
      return exited();
    },
    home: dir,
  });

  try {
    const t = await mgr.ask("How many?");
    await waitUntil(() => mgr.snapshot()?.threads[0]?.exchanges[0]?.state === "answered");
    await wait(2200); // the copy is now older than the 2 s slack a turn allows its own files
    await mgr.follow(t.id, "Which ones?");
    await waitUntil(() => mgr.snapshot()?.threads[0]?.exchanges[1]?.state === "answered");
    assert.deepEqual(calls[1]!.slice(-3), ["resume", copy, "-"]);

    await mgr.closeAll();
    assert.deepEqual(calls.filter((a) => a[0] === "delete"), [["delete", "--force", copy]]);
  } finally {
    await mgr.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("BtwManager (Codex): a cancelled follow-up keeps its thread's copy, which the next follow-up resumes", async () => {
  const dir = makeTempDir("herdr-btw-codex-cancel-");
  const codexHome = join(dir, ".codex");
  const sessDir = join(codexHome, "sessions");
  mkdirSync(sessDir, { recursive: true });
  const parent = "11111111-aaaa-bbbb-cccc-222222222222";
  const copy = "33333333-aaaa-bbbb-cccc-444444444444";
  const calls: string[][] = [];
  let hang = false;

  const mgr = new BtwManager({
    getContext: () => ({ provider: "codex", command: "codex", cwd: dir, sessionFile: null, sessionId: parent, configDir: codexHome, terminalView: true }),
    onChange: () => {},
    log: () => {},
    runner: async (_cmd, args, opts) => {
      calls.push(args);
      if (args[0] === "delete") return exited();
      writeFileSync(join(sessDir, `rollout-2026-${copy}.jsonl`), "{}\n");
      opts.onStdoutLine?.(JSON.stringify({ type: "thread.started", thread_id: copy }));
      if (hang) {
        await stopped(opts.signal);
        return exited({ exitCode: null, aborted: true });
      }
      opts.onStdoutLine?.(codexAnswer("Two."));
      return exited();
    },
    home: dir,
  });

  try {
    const t = await mgr.ask("How many?");
    await waitUntil(() => mgr.snapshot()?.threads[0]?.exchanges[0]?.state === "answered");
    hang = true;
    await mgr.follow(t.id, "Which ones?");
    await waitUntil(() => calls.length === 2);
    await mgr.cancel(t.id);
    await wait(50);
    assert.equal(mgr.snapshot()!.threads[0]!.exchanges[1]!.error, "Canceled.");
    assert.deepEqual(calls.filter((a) => a[0] === "delete"), [], "the thread is still open: its copy stays");

    hang = false;
    await mgr.follow(t.id, "Which files?");
    await waitUntil(() => mgr.snapshot()?.threads[0]?.exchanges[2]?.state === "answered");
    assert.deepEqual(calls.at(-1)!.slice(-3), ["resume", copy, "-"]);
    await mgr.closeAll();
    assert.deepEqual(calls.filter((a) => a[0] === "delete"), [["delete", "--force", copy]]);
  } finally {
    await mgr.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 6. an agent that dies mid-answer

test("BtwManager: an agent that dies mid-answer ends as an error that keeps what it had written", async () => {
  const fx = claudeFixture("herdr-btw-crash-");
  const exits: Array<number | null> = [null, 1];
  const mgr = new BtwManager({
    getContext: fx.context,
    onChange: () => {},
    log: () => {},
    runner: async (_cmd, args, opts) => {
      writeFileSync(join(fx.projDir, `${args[args.indexOf("--session-id") + 1]}.jsonl`), "{}\n");
      opts.onStdoutLine?.(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "The port is" } } }));
      return exited({ exitCode: exits.shift() ?? null, stderr: "Killed" });
    },
    home: fx.home,
  });

  try {
    await mgr.ask("Which port?");
    await waitUntil(() => mgr.snapshot()?.threads[0]?.exchanges[0]?.state !== "asking");
    const killed = mgr.snapshot()!.threads[0]!.exchanges[0]!;
    assert.deepEqual([killed.state, killed.answer, killed.error], ["error", "The port is", "Claude Code stopped before it finished answering (it was killed)."]);

    await mgr.ask("And the host?");
    await waitUntil(() => mgr.snapshot()?.threads[1]?.exchanges[0]?.state !== "asking");
    const failed = mgr.snapshot()!.threads[1]!.exchanges[0]!;
    assert.deepEqual([failed.state, failed.answer, failed.error], ["error", "The port is", "Claude Code stopped before it finished answering (exit code 1)."]);
  } finally {
    await mgr.dispose();
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

// ---- 7. a follow-up on a thread that moved to its own tab

test("follow() refuses a thread that was promoted to its own tab (both managers)", async () => {
  const fx = claudeFixture("herdr-btw-promoted-");
  let runs = 0;
  const mgr = new BtwManager({
    getContext: fx.context,
    onChange: () => {},
    log: () => {},
    runner: async (_cmd, args, opts) => {
      runs++;
      writeFileSync(join(fx.projDir, `${args[args.indexOf("--session-id") + 1]}.jsonl`), "{}\n");
      opts.onStdoutLine?.(claudeResult("Yes."));
      return exited();
    },
    home: fx.home,
  });
  const ax = agyFixture("herdr-btw-agy-promoted-");
  let agyRuns = 0;
  const agy = new AgyBtwManager({
    cwd: ax.dir,
    command: "agy",
    log: () => {},
    catalog: () => [],
    onChange: () => {},
    canSendTui: () => true,
    sendTui: async () => {
      ax.annotate([sideId(1)]);
      ax.side(sideId(1), [asked("Is it up?"), replied("Yes.")]);
    },
    runner: async () => {
      agyRuns++;
      return exited({ stdout: JSON.stringify({ status: "SUCCESS", response: "More." }) });
    },
    pollMs: 20,
    openTimeoutMs: 500,
  });

  try {
    const t = await mgr.ask("Is it up?");
    await waitUntil(() => mgr.snapshot()?.threads[0]?.exchanges[0]?.state === "answered");
    await mgr.promote(t.id);
    await assert.rejects(mgr.follow(t.id, "And now?"), { message: MOVED });
    assert.equal(runs, 1, "no second fork of the main conversation");
    assert.equal(mgr.snapshot()!.threads[0]!.exchanges.length, 1);

    agy.bind(ax.dataDir, ax.mainConv, ax.mainTranscript);
    const a = await agy.ask("Is it up?");
    await waitUntil(() => agy.snapshot()?.threads[0]?.exchanges[0]?.state === "answered");
    await agy.promote(a.id);
    await assert.rejects(agy.follow(a.id, "And now?"), { message: MOVED });
    assert.equal(agyRuns, 0, "nothing written into the conversation the new tab has open");
  } finally {
    agy.dispose();
    await mgr.dispose();
    rmSync(fx.dir, { recursive: true, force: true });
    rmSync(ax.dir, { recursive: true, force: true });
  }
});

// ---- 9. a failed first question, and no conversation to fork

test("BtwManager (Claude): a first question that failed before a copy existed does not poison the thread", async () => {
  const fx = claudeFixture("herdr-btw-poison-");
  const calls: Array<{ args: string[]; stdin?: string }> = [];
  const ids = ["bbbbbbbb-1111-2222-3333-444444444444", "cccccccc-1111-2222-3333-444444444444"];
  const mgr = new BtwManager({
    getContext: fx.context,
    onChange: () => {},
    log: () => {},
    runner: async (_cmd, args, opts) => {
      calls.push({ args, stdin: opts.stdin });
      // The first run fails before Claude Code wrote its copy (not signed in, say).
      if (calls.length === 1) return exited({ exitCode: 1, stderr: "Not logged in" });
      const at = args.indexOf("--session-id");
      if (at >= 0) writeFileSync(join(fx.projDir, `${args[at + 1]}.jsonl`), "{}\n");
      opts.onStdoutLine?.(claudeResult("It is."));
      return exited();
    },
    home: fx.home,
    newId: () => ids.shift()!,
  });
  const flag = (i: number, name: string) => calls[i]!.args[calls[i]!.args.indexOf(name) + 1];

  try {
    const t = await mgr.ask("Is it up?");
    await waitUntil(() => mgr.snapshot()?.threads[0]?.exchanges[0]?.state === "error");
    assert.equal(mgr.snapshot()!.threads[0]!.exchanges[0]!.error, "Not logged in");
    assert.equal(mgr.snapshot()!.threads[0]!.sideId, null, "there is no copy to resume or promote");

    // The follow-up forks the conversation again, asked as a first question.
    await mgr.follow(t.id, "Is it up now?");
    await waitUntil(() => mgr.snapshot()?.threads[0]?.exchanges[1]?.state === "answered");
    assert.ok(calls[1]!.args.includes("--fork-session"));
    assert.deepEqual([flag(1, "--resume"), flag(1, "--session-id")], [fx.parentId, "cccccccc-1111-2222-3333-444444444444"]);
    assert.match(calls[1]!.stdin!, /^Side question /);

    // Now there is a copy: the next follow-up resumes it, and closing deletes it.
    await mgr.follow(t.id, "And tomorrow?");
    await waitUntil(() => mgr.snapshot()?.threads[0]?.exchanges[2]?.state === "answered");
    assert.equal(calls[2]!.args.includes("--fork-session"), false);
    assert.equal(flag(2, "--resume"), "cccccccc-1111-2222-3333-444444444444");
    assert.match(calls[2]!.stdin!, /^Follow-up side question /);
    await mgr.closeAll();
    assert.deepEqual(readdirSync(fx.projDir), [basename(fx.parentFile)]);
  } finally {
    await mgr.dispose();
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("BtwManager (Pi): a follow-up forks the conversation when the scratch folder holds no copy", async () => {
  const dir = makeTempDir("herdr-btw-pi-nocopy-");
  const scratchRoot = join(dir, "scratch");
  mkdirSync(scratchRoot, { recursive: true });
  const parentSession = join(dir, "2026-12-12_parent.jsonl");
  writeFileSync(parentSession, '{"type":"session","version":3,"id":"p0"}\n');
  const calls: string[][] = [];
  const mgr = new BtwManager({
    getContext: () => ({ provider: "pi", command: "pi", cwd: dir, sessionFile: parentSession, terminalView: false }),
    onChange: () => {},
    log: () => {},
    runner: async (_cmd, args, opts) => {
      calls.push(args);
      // The first run fails before Pi wrote its copy.
      if (calls.length === 1) return exited({ exitCode: 1, stderr: "No API key" });
      writeFileSync(join(args[args.indexOf("--session-dir") + 1]!, "2026-12-12_copy.jsonl"), '{"type":"session","version":3,"id":"c1"}\n');
      opts.onStdoutLine?.(piAnswer("In main.ts."));
      return exited();
    },
    scratchRoot,
  });

  try {
    const t = await mgr.ask("Where is init?");
    await waitUntil(() => mgr.snapshot()?.threads[0]?.exchanges[0]?.state === "error");
    await mgr.follow(t.id, "Where is init?");
    await waitUntil(() => mgr.snapshot()?.threads[0]?.exchanges[1]?.state === "answered");
    assert.equal(calls[1]![calls[1]!.indexOf("--fork") + 1], parentSession, "it knows the conversation");
    assert.equal(calls[1]!.includes("--session"), false);
    assert.match(calls[1]!.at(-1)!, /^Side question /);
    await mgr.closeAll();
    assert.deepEqual(readdirSync(scratchRoot), []);
  } finally {
    await mgr.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("BtwManager: a chat with no conversation yet has its side question asked without a fork", async () => {
  const dir = makeTempDir("herdr-btw-noparent-");
  const scratchRoot = join(dir, "scratch");
  mkdirSync(scratchRoot, { recursive: true });
  let ctx: BtwContext = { provider: "claude", command: "claude", cwd: dir, sessionFile: join(dir, "aaaaaaaa-1111-2222-3333-444444444444.jsonl") };
  const calls: Array<{ args: string[]; stdin?: string }> = [];
  const mgr = new BtwManager({
    getContext: () => ctx,
    onChange: () => {},
    log: () => {},
    runner: async (_cmd, args, opts) => {
      calls.push({ args, stdin: opts.stdin });
      return exited();
    },
    home: dir,
    scratchRoot,
  });
  const asked = async (): Promise<{ args: string[]; stdin?: string }> => {
    const before = calls.length;
    await mgr.ask("Anything?");
    await waitUntil(() => calls.length > before);
    return calls[before]!;
  };

  try {
    // Claude Code: a session file that is not written yet (a chat without a first message). Nothing to resume.
    const claude = await asked();
    assert.equal(claude.args.includes("--resume") || claude.args.includes("--fork-session"), false);
    assert.ok(claude.args.includes("--session-id"), "still a copy of its own, deleted with the thread");
    assert.match(claude.stdin!, /^Side question /);
    // Pi: no session file.
    ctx = { provider: "pi", command: "pi", cwd: dir, sessionFile: null };
    const pi = await asked();
    assert.equal(pi.args.includes("--fork") || pi.args.includes("--session"), false);
    assert.match(pi.args.at(-1)!, /^Side question /);
    // Codex: no thread yet.
    ctx = { provider: "codex", command: "codex", cwd: dir, sessionFile: null, sessionId: null };
    const codex = await asked();
    assert.equal(codex.args.includes("fork") || codex.args.includes("resume"), false);
    assert.match(codex.stdin!, /^Side question /);
    assert.equal(mgr.snapshot()!.threads.length, 3);
  } finally {
    await mgr.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 10. a copy closed while its run still goes, and a delete that fails

test("BtwManager (Claude): a copy closed while a follow-up still runs is deleted once that run has ended", async () => {
  const fx = claudeFixture("herdr-btw-late-");
  const copyId = "bbbbbbbb-1111-2222-3333-444444444444";
  const copyFile = join(fx.projDir, `${copyId}.jsonl`);
  let lateWrite = false;
  const mgr = new BtwManager({
    getContext: fx.context,
    onChange: () => {},
    log: () => {},
    runner: async (_cmd, args, opts) => {
      if (args.includes("--fork-session")) {
        writeFileSync(copyFile, "{}\n");
        opts.onStdoutLine?.(claudeResult("First."));
        return exited();
      }
      // The follow-up is stopped part-way: as it ends, the agent writes its session once more.
      await stopped(opts.signal);
      await wait(40);
      writeFileSync(copyFile, "{}\n{}\n");
      lateWrite = true;
      return exited({ exitCode: null, aborted: true });
    },
    home: fx.home,
    newId: () => copyId,
  });

  try {
    const t = await mgr.ask("One?");
    await waitUntil(() => mgr.snapshot()?.threads[0]?.exchanges[0]?.state === "answered");
    await mgr.follow(t.id, "Two?");
    await mgr.close(t.id);
    await waitUntil(() => lateWrite);
    await wait(50);
    assert.equal(existsSync(copyFile), false, "the agent's last write did not put the copy back");
  } finally {
    await mgr.dispose();
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("BtwManager (Codex): a `codex delete` that fails is logged", async () => {
  const dir = makeTempDir("herdr-btw-codex-delfail-");
  const codexHome = join(dir, ".codex");
  const sessDir = join(codexHome, "sessions");
  mkdirSync(sessDir, { recursive: true });
  const copy = "33333333-aaaa-bbbb-cccc-444444444444";
  const logs: string[] = [];
  const mgr = new BtwManager({
    getContext: () => ({ provider: "codex", command: "codex", cwd: dir, sessionFile: null, sessionId: "11111111-aaaa-bbbb-cccc-222222222222", configDir: codexHome, terminalView: true }),
    onChange: () => {},
    log: (msg) => logs.push(msg),
    runner: async (_cmd, args, opts) => {
      if (args[0] === "delete") return exited({ exitCode: 1, stderr: "error: session is in use" });
      writeFileSync(join(sessDir, `rollout-2026-${copy}.jsonl`), "{}\n");
      opts.onStdoutLine?.(JSON.stringify({ type: "thread.started", thread_id: copy }));
      opts.onStdoutLine?.(codexAnswer("Two."));
      return exited();
    },
    home: dir,
  });

  try {
    await mgr.ask("How many?");
    await waitUntil(() => mgr.snapshot()?.threads[0]?.exchanges[0]?.state === "answered");
    await mgr.closeAll();
    assert.deepEqual(logs, [`btw cleanup (codex): delete ${copy} failed: exit=1`]);
  } finally {
    await mgr.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 11. an agent that will not end

test("runners stop waiting for an agent that will not end: one whose child holds the pipes, one that ignores SIGTERM", async () => {
  const dir = makeTempDir("herdr-btw-stuck-");
  const agy = new AgyBtwManager({
    cwd: dir,
    command: agyScript(dir, "trap '' TERM\nexec sleep 8"),
    log: () => {},
    catalog: () => [],
    onChange: () => {},
    canSendTui: () => false,
    sendTui: async () => {},
    answerTimeoutMs: 300,
  });

  try {
    // The agent is gone after SIGTERM, but a process it started keeps its stdout open for 7 s more.
    let t0 = Date.now();
    const res = await defaultStreamRunner("sh", ["-c", "sleep 7 & echo hi; exec sleep 60"], { cwd: dir, timeoutMs: 300 });
    assert.ok(Date.now() - t0 < 4500, `the runner settled after ${Date.now() - t0} ms`);
    assert.deepEqual([res.stdout, res.timedOut, res.exitCode], ["hi\n", true, null]);

    // Antigravity's fallback: `agy -p` that ignores SIGTERM gets SIGKILL.
    t0 = Date.now();
    await agy.ask("Still there?");
    await waitUntil(() => agy.snapshot()?.threads[0]?.exchanges[0]?.state === "error", 4500);
    assert.ok(Date.now() - t0 < 4500);
    assert.equal(agy.snapshot()!.threads[0]!.exchanges[0]!.error, "Antigravity did not answer in time.");
  } finally {
    agy.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 12. many questions at once, and a long stderr

test("no more than four side questions answer at once (both managers); Antigravity's stderr is shown cut to 400 characters", async () => {
  const dir = makeTempDir("herdr-btw-cap-");
  const scratchRoot = join(dir, "scratch");
  mkdirSync(scratchRoot, { recursive: true });
  const parentSession = join(dir, "2026-12-12_parent.jsonl");
  writeFileSync(parentSession, '{"type":"session","version":3,"id":"p0"}\n');
  const gates: Array<() => void> = [];
  const mgr = new BtwManager({
    getContext: () => ({ provider: "pi", command: "pi", cwd: dir, sessionFile: parentSession, terminalView: false }),
    onChange: () => {},
    log: () => {},
    runner: async (_cmd, args, opts) => {
      writeFileSync(join(args[args.indexOf("--session-dir") + 1]!, "2026-12-12_copy.jsonl"), '{"type":"session","version":3,"id":"c1"}\n');
      await new Promise<void>((r) => gates.push(r));
      opts.onStdoutLine?.(piAnswer("Done."));
      return exited();
    },
    scratchRoot,
  });
  const agyGates: Array<(res: BtwRunnerResult) => void> = [];
  const agy = new AgyBtwManager({
    cwd: dir,
    command: "agy",
    log: () => {},
    catalog: () => [],
    onChange: () => {},
    canSendTui: () => false,
    sendTui: async () => {},
    runner: () => new Promise<BtwRunnerResult>((r) => agyGates.push(r)),
  });

  try {
    const first = await mgr.ask("Question 1");
    for (const n of [2, 3, 4]) await mgr.ask(`Question ${n}`);
    await assert.rejects(mgr.ask("Question 5"), { message: TOO_MANY });
    assert.equal(mgr.snapshot()!.threads.length, 4, "the refused question made no thread");

    // One finishes: there is room for one more, and then a follow-up is refused as a new question is.
    gates.shift()!();
    await waitUntil(() => mgr.snapshot()?.threads[0]?.exchanges[0]?.state === "answered");
    await mgr.ask("Question 5");
    await assert.rejects(mgr.follow(first.id, "And then?"), { message: TOO_MANY });
    assert.equal(mgr.snapshot()!.threads[0]!.exchanges.length, 1);

    const agyFirst = await agy.ask("Question 1");
    for (const n of [2, 3, 4]) await agy.ask(`Question ${n}`);
    await assert.rejects(agy.ask("Question 5"), { message: TOO_MANY });
    assert.equal(agy.snapshot()!.threads.length, 4);
    agyGates.shift()!(exited({ exitCode: 1, stderr: "x".repeat(5000) }));
    await waitUntil(() => agy.snapshot()?.threads[0]?.exchanges[0]?.state === "error");
    assert.equal(agy.snapshot()!.threads[0]!.exchanges[0]!.error, "x".repeat(400));
    await agy.ask("Question 5");
    await assert.rejects(agy.follow(agyFirst.id, "And then?"), { message: TOO_MANY });
  } finally {
    for (const open of gates.splice(0)) open();
    for (const open of agyGates.splice(0)) open(exited({ exitCode: 1 }));
    agy.dispose();
    await mgr.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 2. Antigravity: a question the host settles itself

test("AgyBtwManager: a native question that stalls ends as an error, which later syncs keep until the transcript answers", async () => {
  const fx = agyFixture("herdr-btw-agy-stall-");
  const mgr = new AgyBtwManager({
    cwd: fx.dir,
    command: "agy",
    log: () => {},
    catalog: () => [],
    onChange: () => {},
    canSendTui: () => true,
    sendTui: async () => {
      fx.annotate([sideId(1)]);
      fx.side(sideId(1), [asked("Is it stuck?")]);
    },
    runner: async () => exited({ exitCode: 1 }),
    pollMs: 20,
    openTimeoutMs: 500,
    answerTimeoutMs: 300,
  });
  const exchange = () => mgr.snapshot()?.threads[0]?.exchanges[0];

  try {
    mgr.bind(fx.dataDir, fx.mainConv, fx.mainTranscript);
    await mgr.ask("Is it stuck?");
    await waitUntil(() => mgr.snapshot()?.threads[0]?.sideId === sideId(1));
    await waitUntil(() => exchange()?.state === "error", 3000);
    assert.equal(exchange()!.error, "Antigravity did not finish the side question in time.");

    // The adapter's poll reads the transcript again: still unanswered there, the timeout stands.
    fx.side(sideId(1), [asked("Is it stuck?"), { type: "PLANNER_RESPONSE", status: "RUNNING", tool_calls: [{ id: "t1", name: "list_dir", args: "{}" }] }]);
    mgr.syncFromDisk();
    assert.equal(exchange()!.state, "error");
    // An answer that arrives after all is shown.
    fx.side(sideId(1), [asked("Is it stuck?"), replied("It was only slow.")]);
    mgr.syncFromDisk();
    assert.deepEqual([exchange()!.state, exchange()!.answer, exchange()!.error], ["answered", "It was only slow.", null]);
  } finally {
    mgr.dispose();
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("AgyBtwManager: a fallback answer that fails or times out ends as an error, also once its transcript was synced", async () => {
  const fx = agyFixture("herdr-btw-agy-fallback-");
  const results = [exited({ exitCode: 1, stderr: "quota exceeded" }), exited({ exitCode: null, timedOut: true })];
  let n = 0;
  let mgr!: AgyBtwManager;
  mgr = new AgyBtwManager({
    cwd: fx.dir,
    command: "agy",
    log: () => {},
    catalog: () => [],
    onChange: () => {},
    canSendTui: () => false,
    sendTui: async () => {},
    runner: async (_cmd, args) => {
      if (args[0] === "conversations") return exited();
      // `agy -p` starts its conversation; the host finds its transcript, and the adapter's poll syncs it.
      const id = sideId(++n);
      fx.side(id, [asked(args[args.indexOf("-p") + 1]!)]);
      await waitUntil(() => mgr.snapshot()?.threads.some((t) => t.sideId === id) ?? false);
      mgr.syncFromDisk();
      return results.shift()!;
    },
    pollMs: 20,
  });
  const last = (thread: number) => mgr.snapshot()?.threads[thread]?.exchanges.at(-1);

  try {
    mgr.bind(fx.dataDir, fx.mainConv, fx.mainTranscript);
    await mgr.ask("Over quota?");
    await waitUntil(() => last(0)?.state === "error");
    assert.equal(last(0)!.error, "quota exceeded");
    await mgr.ask("Too slow?");
    await waitUntil(() => last(1)?.state === "error");
    assert.equal(last(1)!.error, "Antigravity did not answer in time.");
    mgr.syncFromDisk({ force: true });
    assert.deepEqual([last(0)!.state, last(1)!.state], ["error", "error"]);
  } finally {
    mgr.dispose();
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("AgyBtwManager: closing after a native question was answered sends no key to the TUI; one still asking gets Esc", async () => {
  const fx = agyFixture("herdr-btw-agy-esc-");
  const keys: string[] = [];
  let sent = 0;
  const mgr = new AgyBtwManager({
    cwd: fx.dir,
    command: "agy",
    log: () => {},
    catalog: () => [],
    onChange: () => {},
    canSendTui: () => true,
    sendTui: async () => {
      sent++;
      if (sent === 1) {
        fx.annotate([sideId(1)]);
        fx.side(sideId(1), [asked("First?"), replied("Yes.")]);
      } else if (sent === 2) {
        fx.annotate([sideId(1), sideId(2)]);
        fx.side(sideId(2), [asked("Second?"), replied("Also yes.")]);
      }
    },
    cancelTui: async () => {
      keys.push("esc");
    },
    runner: async () => exited({ exitCode: 1 }),
    pollMs: 20,
    openTimeoutMs: 2000,
  });

  try {
    mgr.bind(fx.dataDir, fx.mainConv, fx.mainTranscript);
    const t = await mgr.ask("First?");
    await waitUntil(() => mgr.snapshot()?.threads[0]?.exchanges[0]?.state === "answered");
    await mgr.close(t.id);
    await mgr.ask("Second?");
    await waitUntil(() => mgr.snapshot()?.threads[0]?.exchanges[0]?.state === "answered");
    await mgr.closeAll();
    assert.deepEqual(keys, [], "the TUI is done with both: Esc would act on whatever it shows now");

    await mgr.ask("Third?");
    await waitUntil(() => sent === 3);
    await mgr.closeAll();
    assert.deepEqual(keys, ["esc"]);
  } finally {
    mgr.dispose();
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

// ---- 8. Antigravity: a stopped question's late conversation, and what a loaded conversation shows

test("AgyBtwManager: a native question stopped before its side conversation is known does not come back as a thread", async () => {
  const fx = agyFixture("herdr-btw-agy-ghost-");
  let sent = 0;
  const mgr = new AgyBtwManager({
    cwd: fx.dir,
    command: "agy",
    log: () => {},
    catalog: () => [],
    onChange: () => {},
    canSendTui: () => true,
    sendTui: async () => {
      sent++; // Antigravity takes the line, and is slow to name the side conversation
    },
    runner: async () => exited({ exitCode: 1 }),
    pollMs: 20,
    openTimeoutMs: 2000,
  });
  const shown = () => mgr.snapshot()?.threads.map((t) => t.sideId) ?? [];

  try {
    mgr.bind(fx.dataDir, fx.mainConv, fx.mainTranscript);
    const t = await mgr.ask("Why is it slow?");
    await waitUntil(() => sent === 1);
    await mgr.cancel(t.id);
    assert.deepEqual(shown(), []);
    // The side conversation shows up after all, answered.
    fx.side(sideId(1), [asked("Why is it slow?"), replied("Because.")]);
    fx.annotate([sideId(1)]);
    mgr.syncFromDisk();
    assert.deepEqual(shown(), [], "the question the person stopped stays closed");

    // The same with no transcript yet, which then arrives.
    const u = await mgr.ask("And now?");
    await waitUntil(() => sent === 2);
    await mgr.cancel(u.id);
    await wait(30);
    fx.annotate([sideId(1), sideId(2)]);
    mgr.syncFromDisk();
    fx.side(sideId(2), [asked("And now?"), replied("Still.")]);
    mgr.syncFromDisk();
    assert.deepEqual(shown(), []);

    // A question asked in the TUI afterwards is shown as before.
    fx.side(sideId(3), [asked("Typed in the TUI"), replied("Seen.")]);
    fx.annotate([sideId(1), sideId(2), sideId(3)]);
    mgr.syncFromDisk();
    assert.deepEqual(shown(), [sideId(3)]);
  } finally {
    mgr.dispose();
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("AgyBtwManager: on load, a question left unanswered long ago is an error and one without a transcript is not shown", async () => {
  const fx = agyFixture("herdr-btw-agy-load-");
  const old = new Date(Date.now() - 600_000);
  // 1: asked ten minutes ago and never answered (the agent was stopped). 2: no transcript. 3: answered.
  utimesSync(fx.side(sideId(1), [{ ...asked("Left hanging?"), created_at: old.toISOString() }]), old, old);
  fx.side(sideId(3), [asked("Answered?"), replied("Yes.")]);
  fx.annotate([sideId(1), sideId(2), sideId(3)]);
  const mgr = new AgyBtwManager({
    cwd: fx.dir,
    command: "agy",
    log: () => {},
    catalog: () => [],
    onChange: () => {},
    canSendTui: () => false,
    sendTui: async () => {},
    runner: async (_cmd, args) => (args[0] === "conversations" ? exited() : exited({ stdout: JSON.stringify({ status: "SUCCESS", conversation_id: sideId(1), response: "Answered now." }) })),
    pollMs: 20,
  });

  try {
    mgr.bind(fx.dataDir, fx.mainConv, fx.mainTranscript);
    const threads = mgr.snapshot()!.threads;
    assert.deepEqual(threads.map((t) => [t.sideId, t.exchanges.map((e) => e.state)]), [[sideId(1), ["error"]], [sideId(3), ["answered"]]]);
    assert.equal(threads[0]!.exchanges[0]!.error, "This side question was not finished.");

    // Not asking any more, the thread takes a follow-up.
    await mgr.follow(sideId(1), "Again?");
    await waitUntil(() => mgr.snapshot()?.threads[0]?.exchanges[1]?.state === "answered");
    assert.equal(mgr.snapshot()!.threads[0]!.exchanges[1]!.answer, "Answered now.");
  } finally {
    mgr.dispose();
    rmSync(fx.dir, { recursive: true, force: true });
  }
});
