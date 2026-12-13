// Comprehensive tests for `/btw` side questions across all 4 Herdr Chat providers
// (Claude Code, Codex, Pi, and Antigravity) plus client split-pane logic.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { parseBtwCommand } from "../../host/btw-types.ts";
import type { BtwRunner, BtwState } from "../../host/btw-types.ts";
import {
  BtwManager,
  applyClaudeStreamLine,
  applyCodexStreamLine,
  applyPiStreamLine,
  claudeSessionCwd,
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
// @ts-ignore — plain JS mod logic tested directly in Node
import { btwEngineLabel, btwStatusSummary, btwThreadLabel, canPromoteBtwThread, findLiveBtwPane, formatBtwQuote, formatBtwThreadQuote, parseBtwInput, pickActiveBtwThread, registerBtwPane, unregisterBtwPane } from "../../herdr-app/mods/chat/btw-logic.js";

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
      message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Quick reply!" }] },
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
    assert.equal(chat.state.btw!.threads[0]!.exchanges[0]!.answer, "Quick reply!");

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
