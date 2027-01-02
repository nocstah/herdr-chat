// Antigravity CLI's transcript records and tools (items.ts, tools.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgyTranscriptFollower, extractUserText, parseAgySteps } from "../../host/providers/antigravity/items.ts";
import { agyConversationDbPath, decodeAgyDbStep, warningFromDbErrorRecord } from "../../host/providers/antigravity/db.ts";
import { AGY_BG_LINGER_MS, AgyBackgroundTracker } from "../../host/providers/antigravity/background.ts";
import { ANTIGRAVITY_TOOLS, cleanToolOutput, decodeToolArgs } from "../../host/providers/antigravity/tools.ts";
import { applyResult, presentTool } from "../../host/tools.ts";

test("extractUserText strips Antigravity XML wrappers and metadata", () => {
  const raw = `<USER_REQUEST>
Fix the login bug
and add a test
</USER_REQUEST>
<ADDITIONAL_METADATA>
The current local time is: 2026-11-23T06:15:32+07:00.
</ADDITIONAL_METADATA>
<USER_SETTINGS_CHANGE>
The user changed setting \`Model Selection\` from None to Gemini 4 Neon (XHigh).
</USER_SETTINGS_CHANGE>`;
  assert.equal(extractUserText(raw), "Fix the login bug\nand add a test");
  assert.equal(extractUserText("plain prompt\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>"), "plain prompt");
});

test("decodeToolArgs unwraps JSON-encoded values and leaves plain values alone", () => {
  assert.deepEqual(
    decodeToolArgs({
      CommandLine: '"ls -la /tmp"',
      WaitMsBeforeAsync: "5000",
      BypassSandbox: "true",
      StartLine: "10",
      Plain: "already plain",
      Nested: '{"a":1}',
      Truncated: '"python3 - <<\'PY\'\\nprint(\\"hi\\")\\\n<truncated 147 bytes>',
    }),
    {
      CommandLine: "ls -la /tmp",
      WaitMsBeforeAsync: 5000,
      BypassSandbox: true,
      StartLine: 10,
      Plain: "already plain",
      Nested: { a: 1 },
      Truncated: "python3 - <<'PY'\nprint(\"hi\")\n<truncated 147 bytes>",
    },
  );
});

test("ANTIGRAVITY_TOOLS presents commands, reads, edits with diffs, writes, searches, subagents and exit codes", () => {
  const cmd = presentTool(ANTIGRAVITY_TOOLS, "run_command", { CommandLine: "npm test", toolSummary: "Run tests" }, "/proj");
  assert.equal(cmd.title, "$ npm test");
  assert.deepEqual(cmd.detail, { type: "bash", command: "npm test" });
  const out0 = cleanToolOutput("Created At: 2026-11-23T06:15:38+07:00\nCompleted At: 2026-11-23T06:15:40+07:00\nCreated At: 2026-11-23T06:15:38+07:00\nCompleted At: 2026-11-23T06:15:40+07:00\nCommand exited with code 0.\n\nCommand output:\nok\n");
  assert.equal(out0, "Command exited with code 0.\n\nCommand output:\nok\n");
  assert.equal((applyResult(ANTIGRAVITY_TOOLS, "run_command", cmd.detail, null, false, out0, "/proj") as any).exitCode, 0);
  const out2 = "Command exited with code 2.\n\nCommand output:\nfailed\n";
  assert.equal((applyResult(ANTIGRAVITY_TOOLS, "run_command", cmd.detail, null, true, out2, "/proj") as any).exitCode, 2);

  const rd = presentTool(ANTIGRAVITY_TOOLS, "read_file", { Path: "/proj/src/app.ts", StartLine: 10, EndLine: 25 }, "/proj");
  assert.equal(rd.title, "Read src/app.ts:10-25");
  assert.deepEqual(rd.detail, { type: "read", path: "/proj/src/app.ts", offset: 10, limit: 16 });

  const ed = presentTool(ANTIGRAVITY_TOOLS, "edit_file", { Path: "/proj/src/app.ts", Target: "const a = 1;", Replacement: "const a = 2;" }, "/proj");
  assert.equal(ed.title, "Edit src/app.ts");
  assert.equal(ed.detail.type, "edit");
  assert.match((ed.detail as any).diff, /-const a = 1;\n\+const a = 2;/);

  const wr = presentTool(ANTIGRAVITY_TOOLS, "write_file", { Path: "/proj/new.txt", Content: "hello" }, "/proj");
  assert.equal(wr.title, "Write new.txt");
  assert.deepEqual(wr.detail, { type: "write", path: "/proj/new.txt", bytes: 5 });

  const ag = presentTool(ANTIGRAVITY_TOOLS, "invoke_subagent", { TypeName: "research", Role: "Codebase Explorer", Prompt: "Scan files" }, "/proj");
  assert.equal(ag.title, "Agent Codebase Explorer");
  assert.deepEqual(ag.detail, { type: "agent", description: "Scan files", agentType: "research" });
});

test("AgyTranscriptFollower maps a full turn, pairs tool calls across history->live, and deduplicates steps", () => {
  const f = new AgyTranscriptFollower({ history: true });
  const ev0 = f.feed({
    step_index: 0,
    type: "USER_INPUT",
    status: "DONE",
    created_at: "2026-11-22T23:15:32Z",
    content: "<USER_REQUEST>\nCheck status\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>",
  });
  assert.deepEqual(ev0.map((e) => [e.type, (e as any).text, (e as any).source]), [["user_message", "Check status", "composer"]]);

  const ev1 = f.feed({
    step_index: 1,
    type: "PLANNER_RESPONSE",
    status: "DONE",
    created_at: "2026-11-22T23:15:33Z",
    model: "gemini-4-neon-xhigh",
    input_tokens: 9000,
    cache_read_tokens: 1500,
    output_tokens: 200,
    thinking: "Checking git status.",
    tool_calls: [
      { name: "run_command", args: { CommandLine: '"git status"', WaitMsBeforeAsync: "5000" } },
      { name: "read_file", args: { Path: '"/proj/README.md"' } },
    ],
  });
  assert.ok(ev1.some((e) => e.type === "model" && (e as any).model.id === "gemini-4-neon" && (e as any).model.name === "Gemini 4 Neon"));
  assert.ok(ev1.some((e) => e.type === "thinking" && (e as any).level === "xhigh"));
  assert.equal(ev1.filter((e) => e.type === "tool_call").length, 2);
  assert.equal(f.usage().contextTokens, 10500);
  assert.equal(f.turn, "running");

  // First tool finishes during history replay.
  const ev2 = f.feed({
    step_index: 2,
    type: "GENERIC",
    status: "DONE",
    created_at: "2026-11-22T23:15:34Z",
    content: "Created At: 2026-11-23T06:15:34+07:00\nCompleted At: 2026-11-23T06:15:34+07:00\nCommand exited with code 0.\n\nCommand output:\nclean\n",
  });
  assert.equal(ev2.length, 1);
  assert.equal(ev2[0]!.type, "tool_ended");
  assert.equal((ev2[0] as any).callId, "agy-1-0");
  assert.equal((ev2[0] as any).name, "run_command");
  assert.equal((ev2[0] as any).isError, false);

  // Transition to live while second tool call is still in-flight!
  f.setLive();
  // Re-feeding an already-seen step produces nothing.
  assert.deepEqual(f.feed({ step_index: 2, type: "GENERIC", status: "DONE", content: "dup" }), []);

  // Second tool finishes live with an error.
  const ev3 = f.feed({
    step_index: 3,
    type: "GENERIC",
    status: "ERROR",
    error: "permission denied by user",
    content: "permission denied by user",
  });
  assert.equal(ev3.length, 1);
  assert.equal((ev3[0] as any).callId, "agy-1-1");
  assert.equal((ev3[0] as any).name, "read_file");
  assert.equal((ev3[0] as any).isError, true);
  assert.equal((ev3[0] as any).declined, true);

  // Error notice + internal system reminder (skipped) + background task notice.
  const evErr = f.feed({ step_index: 4, type: "ERROR_MESSAGE", status: "DONE", error: "API error (attempt 1): UNAVAILABLE (code 503)" });
  assert.equal(evErr[0]!.type, "notice");
  assert.deepEqual(f.feed({ step_index: 5, type: "SYSTEM_MESSAGE", status: "DONE", content: "<SYSTEM_MESSAGE>\nReminder: work efficiently.\n</SYSTEM_MESSAGE>" }), []);
  const evBg = f.feed({ step_index: 6, type: "SYSTEM_MESSAGE", status: "DONE", content: 'Task id "abc/task-12" finished with result:\nok' });
  assert.equal(evBg[0]!.type, "notice");
  assert.equal((evBg[0] as any).level, "info");
  assert.equal((evBg[0] as any).source, "notify");
  assert.match((evBg[0] as any).text, /task-12 finished/);

  // Final assistant answer closes the turn.
  const evFinal = f.feed({
    step_index: 7,
    type: "PLANNER_RESPONSE",
    status: "DONE",
    model: "gemini-4-neon-xhigh",
    input_tokens: 11000,
    cache_read_tokens: 2000,
    output_tokens: 50,
    content: "All clean.",
  });
  assert.equal(f.turn, "ended");
  assert.ok(evFinal.some((e) => e.type === "assistant_end" && (e as any).stopReason === "stop"));

  // User-initiated `!` shell command (SHELL_EXEC): ignored while RUNNING, then shown as a standalone you-bash card.
  assert.deepEqual(f.feed({ step_index: 8, type: "SHELL_EXEC", status: "RUNNING", command: "echo hi" }), []);
  const evShell = f.feed({ step_index: 8, type: "SHELL_EXEC", status: "DONE", command: "echo hi", exit_code: 0, output: "hi\n" });
  assert.equal(evShell.length, 2);
  assert.equal(evShell[0]!.type, "tool_call");
  assert.equal((evShell[0] as any).callId, "you-bash-8");
  assert.equal((evShell[0] as any).name, "run_command");
  assert.deepEqual((evShell[0] as any).args, { CommandLine: "echo hi" });
  assert.equal(evShell[1]!.type, "tool_ended");
  assert.equal((evShell[1] as any).isError, false);
  assert.match((evShell[1] as any).output, /Command exited with code 0/);
  assert.match((evShell[1] as any).output, /hi/);

  const evShellFail = f.feed({ step_index: 9, type: "SHELL_EXEC", status: "DONE", command: "false", exit_code: 1, error_message: "failed" });
  assert.equal((evShellFail[1] as any).isError, true);
  assert.match((evShellFail[1] as any).output, /Command exited with code 1/);
});

test("AgyTranscriptFollower maps update_steps to plan events, preserves parallel FIFO pairing, and marks CANCELED tools as errors", () => {
  assert.deepEqual(
    parseAgySteps({
      steps: [
        { title: "Step 1", status: "done" },
        { title: "Step 2", status: "in_progress" },
        { title: "Step 3", status: "skipped" },
        { title: "Step 4", status: "failed" },
        { title: "Step 5", status: "pending" },
      ],
    }),
    [
      { text: "Step 1", status: "completed" },
      { text: "Step 2", status: "in_progress" },
      { text: "Step 3", status: "skipped" },
      { text: "Step 4", status: "failed" },
      { text: "Step 5", status: "pending" },
    ],
  );
  assert.deepEqual(parseAgySteps({ steps: [] }), []);
  assert.equal(parseAgySteps({ notSteps: true }), null);

  const f = new AgyTranscriptFollower({ history: true });
  f.feed({ step_index: 0, type: "USER_INPUT", status: "DONE", content: "<USER_REQUEST>\nBuild feature\n</USER_REQUEST>" });

  // Parallel update_steps + run_command: emits plan (no update_steps tool card), keeps run_command FIFO-aligned.
  const ev1 = f.feed({
    step_index: 1,
    type: "PLANNER_RESPONSE",
    status: "DONE",
    created_at: "2026-12-07T00:50:00Z",
    tool_calls: [
      {
        name: "update_steps",
        args: {
          steps: JSON.stringify([
            { title: "Implement helpers", status: "done" },
            { title: "Run tests", status: "in_progress" },
            { title: "Install package", status: "pending" },
          ]),
        },
      },
      { name: "run_command", args: { CommandLine: '"npm test"' } },
    ],
  });
  assert.equal(ev1.filter((e) => e.type === "tool_call").length, 1);
  assert.equal((ev1.find((e) => e.type === "tool_call") as any).name, "run_command");
  const planEv = ev1.find((e) => e.type === "plan") as any;
  assert.ok(planEv);
  assert.deepEqual(planEv.steps, [
    { text: "Implement helpers", status: "completed" },
    { text: "Run tests", status: "in_progress" },
    { text: "Install package", status: "pending" },
  ]);
  assert.equal(f.turn, "running");

  // First GENERIC belongs to update_steps ("OK") -> consumed silently without emitting tool_ended.
  assert.deepEqual(f.feed({ step_index: 2, type: "GENERIC", status: "DONE", content: "Created At: 2026-12-07T07:50:01+07:00\nOK" }), []);

  // Second GENERIC belongs to run_command and was CANCELED -> paired with agy-1-1 and marked isError.
  const ev3 = f.feed({ step_index: 3, type: "GENERIC", status: "CANCELED", content: "Created At: 2026-12-07T07:50:02+07:00\nStep was canceled" });
  assert.equal(ev3.length, 1);
  assert.equal(ev3[0]!.type, "tool_ended");
  assert.equal((ev3[0] as any).callId, "agy-1-1");
  assert.equal((ev3[0] as any).name, "run_command");
  assert.equal((ev3[0] as any).isError, true);

  // Solo update_steps call still keeps turn running and emits plan.
  const ev4 = f.feed({
    step_index: 4,
    type: "PLANNER_RESPONSE",
    status: "DONE",
    tool_calls: [{ name: "update_steps", args: { steps: JSON.stringify([{ title: "Implement helpers", status: "done" }]) } }],
  });
  assert.equal(ev4.filter((e) => e.type === "tool_call").length, 0);
  assert.equal(ev4.filter((e) => e.type === "plan").length, 1);
  assert.equal(f.turn, "running");
  assert.deepEqual(f.feed({ step_index: 5, type: "GENERIC", status: "DONE", content: "OK" }), []);

  // Multi-edit edit_file Edits array diff presentation.
  const multiEd = presentTool(
    ANTIGRAVITY_TOOLS,
    "edit_file",
    { Path: "/proj/src/a.ts", Edits: [{ Target: "const x = 1;", Replacement: "const x = 2;" }] },
    "/proj",
  );
  assert.equal(multiEd.title, "Edit src/a.ts");
  assert.match((multiEd.detail as any).diff, /-const x = 1;\n\+const x = 2;/);

  // Swarm tools get readable titles instead of raw snake_case names.
  assert.equal(presentTool(ANTIGRAVITY_TOOLS, "swarm", { action: "add", name: "api-1" }, "/proj").title, "Swarm add @api-1");
  assert.equal(presentTool(ANTIGRAVITY_TOOLS, "swarm", { action: "title", title: "Metrics rollout" }, "/proj").title, "Swarm title: Metrics rollout");
  assert.equal(presentTool(ANTIGRAVITY_TOOLS, "swarm", { action: "kill", name: "api-1" }, "/proj").title, "Swarm stop @api-1");
  assert.equal(presentTool(ANTIGRAVITY_TOOLS, "swarm", { action: "model", name: "api-1", model: "gemini-4-neon" }, "/proj").title, "Swarm model @api-1 → gemini-4-neon");
  assert.equal(presentTool(ANTIGRAVITY_TOOLS, "swarm_wait", { mode: "mentions" }, "/proj").title, "Waiting for swarm @mentions");
  assert.equal(presentTool(ANTIGRAVITY_TOOLS, "swarm_wait", { mode: "anything" }, "/proj").title, "Waiting for any swarm board message");
  assert.equal(presentTool(ANTIGRAVITY_TOOLS, "read_board", { since: 12, channel: "ui" }, "/proj").title, "Read board #ui after #12");
  assert.equal(presentTool(ANTIGRAVITY_TOOLS, "post_message", { message: "@api-1 please verify tests" }, "/proj").title, "Post to board: @api-1 please verify tests");

  // Live swarm board wakeup SYSTEM_MESSAGE emits run_cause and resumes turn; history ignores it.
  const liveFollower = new AgyTranscriptFollower();
  const wakeEv = liveFollower.feed({
    step_index: 6,
    type: "SYSTEM_MESSAGE",
    status: "DONE",
    content: "[Message] sender=swarm content=[swarm] new board message #14 from @api-1",
  });
  assert.deepEqual(wakeEv, [{ type: "run_cause", text: "Swarm board message #14" }]);
  assert.equal(liveFollower.turn, "running");

  const histFollower = new AgyTranscriptFollower({ history: true });
  assert.deepEqual(
    histFollower.feed({
      step_index: 0,
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      content: "[Message] content=[board] the latest message is #15",
    }),
    [],
  );
});

test("AgyBackgroundTracker tracks start, live logs, fail/cancel/finish, screen sync, stale drop, and linger pruning", () => {
  const d = mkdtempSync(join(tmpdir(), "herdr-chat-agy-bg-"));
  try {
    const log1 = join(d, "task-10.log");
    writeFileSync(log1, "line 1\n\x1b[32mcompiling widgets\x1b[0m\n");
    const tr = new AgyBackgroundTracker();
    const t0 = 1_700_000_000_000;

    // 1. Background task launched from GENERIC status=RUNNING.
    assert.equal(
      tr.observeRecord(
        {
          type: "GENERIC",
          status: "RUNNING",
          created_at: new Date(t0).toISOString(),
          content: `Created At: 2026-12-07T07:50:00+07:00\nTool is running as a background task with task id: conv-1/task-10\nTask Description: npm run check\nTask logs are available at: file://${log1}`,
        },
        { name: "run_command", args: { CommandLine: "npm run check" } },
        t0,
      ),
      true,
    );
    const snap1 = tr.snapshot(t0 + 1000);
    assert.ok(snap1);
    assert.equal(snap1.shells, 1);
    assert.equal(snap1.tasks[0]!.id, "task-10");
    assert.equal(snap1.tasks[0]!.activity, "compiling widgets");
    const det1 = tr.detail("task-10");
    assert.ok(det1 && det1.outputFile === log1 && det1.output?.includes("compiling widgets"));

    // 2. Non-zero exit in SYSTEM_MESSAGE marks task failed and lingers until AGY_BG_LINGER_MS.
    assert.equal(
      tr.observeRecord(
        {
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          created_at: new Date(t0 + 2000).toISOString(),
          content: 'Task id "conv-1/task-10" finished with result:\nCommand exited with code 2.\n',
        },
        null,
        t0 + 2000,
      ),
      true,
    );
    const snapFail = tr.snapshot(t0 + 3000);
    assert.ok(snapFail);
    assert.equal(snapFail.shells, 0);
    assert.equal(snapFail.tasks[0]!.state, "failed");
    assert.equal(tr.snapshot(t0 + 2000 + AGY_BG_LINGER_MS + 1), null);

    // 3. manage_task cancel marks a running task stopped.
    tr.observeRecord(
      {
        type: "GENERIC",
        status: "RUNNING",
        created_at: new Date(t0 + 20_000).toISOString(),
        content: "Tool is running as a background task with task id: conv-1/task-11\nTask Description: sleep 60",
      },
      { name: "run_command", args: { CommandLine: "sleep 60" } },
      t0 + 20_000,
    );
    tr.observeRecord({ type: "GENERIC", status: "DONE", created_at: new Date(t0 + 21_000).toISOString(), content: 'Task "conv-1/task-11" cancelled.' }, null, t0 + 21_000);
    assert.equal(tr.snapshot(t0 + 21_500)?.tasks[0]?.state, "stopped");

    // 4. Orphaned running task from old history is dropped immediately when idle main screen reports 0 tasks.
    const tr2 = new AgyBackgroundTracker();
    tr2.observeRecord(
      {
        type: "GENERIC",
        status: "RUNNING",
        created_at: new Date(t0).toISOString(),
        content: "Tool is running as a background task with task id: conv-1/task-old\nTask Description: old job",
      },
      null,
      t0,
    );
    tr2.syncScreen({ atMainScreen: true, statusTaskCount: null, tasks: [] }, t0 + 10_000, { dropStale: true });
    assert.equal(tr2.snapshot(t0 + 10_000), null);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

function pbVarint(n: number): Buffer {
  const bytes: number[] = [];
  let v = n;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function pbTag(field: number, wire: number): Buffer {
  return pbVarint(field * 8 + wire);
}

function pbVarField(field: number, val: number): Buffer {
  return Buffer.concat([pbTag(field, 0), pbVarint(val)]);
}

function pbBytesField(field: number, data: Buffer | string): Buffer {
  const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  return Buffer.concat([pbTag(field, 2), pbVarint(buf.length), buf]);
}

test("decodeAgyDbStep and AgyTranscriptFollower surface DB-only fatal errors (with verification links), stopped steps, checkpoints, and bg failures", () => {
  assert.equal(
    agyConversationDbPath("/tmp/agy/brain/11111111-2222-3333-4444-555555555555/.system_generated/logs/transcript.jsonl"),
    "/tmp/agy/conversations/11111111-2222-3333-4444-555555555555.db",
  );

  // Synthetic protobuf payload for fatal step_type=17 Verification Required (HTTP 403 VALIDATION_REQUIRED).
  const tsMsg = Buffer.concat([pbVarField(1, 1_760_000_000), pbVarField(2, 250_000_000)]);
  const metaMsg = pbBytesField(1, tsMsg);
  const errInfoJson = JSON.stringify({
    "@type": "type.googleapis.com/google.rpc.ErrorInfo",
    reason: "VALIDATION_REQUIRED",
    domain: "cloudcode-pa.googleapis.com",
    metadata: {
      validation_error_message: "Verify your account to continue.",
      validation_url_link_text: "Verify your account",
      validation_url: "https://example.test/verify?flow=1",
      validation_learn_more_link_text: "Learn more",
      validation_learn_more_url: "https://example.test/help",
    },
  });
  const errDetails = Buffer.concat([
    pbBytesField(1, "Verification Required"),
    pbBytesField(2, "PERMISSION_DENIED (code 403): Verify your account to continue."),
    pbBytesField(6, "00000000-1111-2222-3333-444444444444-42"),
    pbVarField(7, 403),
    pbBytesField(10, errInfoJson),
  ]);
  const verifyPayload = Buffer.concat([
    pbVarField(1, 17),
    pbVarField(4, 3),
    pbBytesField(5, metaMsg),
    pbBytesField(24, Buffer.concat([pbBytesField(3, errDetails), pbVarField(5, 1)])),
  ]);

  const decodedVerify = decodeAgyDbStep({ idx: 42, stepType: 17, status: 3, payload: new Uint8Array(verifyPayload) });
  assert.ok(decodedVerify);
  assert.equal(decodedVerify.type, "ERROR_MESSAGE");
  assert.equal(decodedVerify.fatal, true);
  assert.equal(decodedVerify.title, "Verification Required");
  assert.equal(decodedVerify.error, "PERMISSION_DENIED (code 403): Verify your account to continue.");
  assert.equal(decodedVerify.error_id, "00000000-1111-2222-3333-444444444444-42");
  assert.deepEqual(decodedVerify.links, [
    { label: "Verify your account", url: "https://example.test/verify?flow=1" },
    { label: "Learn more", url: "https://example.test/help" },
  ]);

  const warn = warningFromDbErrorRecord(decodedVerify);
  assert.ok(warn);
  assert.equal(warn.title, "Verification Required");
  assert.equal(warn.errorId, "00000000-1111-2222-3333-444444444444-42");
  assert.equal(warn.links?.length, 2);

  // Feed pending tool call followed by fatal DB error -> settles pending tool and emits assistant error with clickable links.
  const f = new AgyTranscriptFollower({ history: true });
  f.feed({ step_index: 40, type: "USER_INPUT", status: "DONE", content: "<USER_REQUEST>\nFix checks\n</USER_REQUEST>" });
  f.feed({
    step_index: 41,
    type: "PLANNER_RESPONSE",
    status: "DONE",
    tool_calls: [{ name: "run_command", args: { CommandLine: '"npm test"' } }],
  });
  const fatalEvs = f.feed(decodedVerify);
  assert.equal(fatalEvs[0]?.type, "tool_ended");
  assert.equal((fatalEvs[0] as any).isError, true);
  const endEv = fatalEvs.find((e) => e.type === "assistant_end") as any;
  assert.ok(endEv);
  assert.equal(endEv.stopReason, "error");
  assert.match(endEv.error, /Verification Required — PERMISSION_DENIED \(code 403\): Verify your account to continue\./);
  assert.match(endEv.error, /00000000-1111-2222-3333-444444444444-42/);
  assert.match(endEv.content[0].text, /\[Verify your account\]\(https:\/\/example\.test\/verify\?flow=1\)/);
  assert.equal(f.turn, "ended");

  // Stopped DB-only PLANNER_RESPONSE (step_type=15, status=6) and refused GENERIC (step_type=132, status=7).
  const stoppedPlannerPayload = Buffer.concat([
    pbVarField(1, 15),
    pbVarField(4, 6),
    pbBytesField(5, metaMsg),
    pbBytesField(20, Buffer.concat([pbBytesField(1, "Partial reply"), pbBytesField(3, "Partial thought")])),
  ]);
  const decodedStopped = decodeAgyDbStep({ idx: 50, stepType: 15, status: 6, payload: new Uint8Array(stoppedPlannerPayload) });
  assert.ok(decodedStopped);
  const stoppedEvs = f.feed(decodedStopped);
  const stoppedEnd = stoppedEvs.find((e) => e.type === "assistant_end") as any;
  assert.equal(stoppedEnd?.stopReason, "aborted");

  const refusedToolPayload = Buffer.concat([
    pbVarField(1, 132),
    pbVarField(4, 7),
    pbBytesField(5, metaMsg),
  ]);
  const decodedRefused = decodeAgyDbStep({ idx: 52, stepType: 132, status: 7, payload: new Uint8Array(refusedToolPayload) });
  assert.ok(decodedRefused);
  f.feed({
    step_index: 51,
    type: "PLANNER_RESPONSE",
    status: "DONE",
    tool_calls: [{ name: "run_command", args: { CommandLine: '"rm -rf build"' } }],
  });
  const refusedEvs = f.feed(decodedRefused);
  assert.equal(refusedEvs[0]?.type, "tool_ended");
  assert.equal((refusedEvs[0] as any).declined, true);

  // CHECKPOINT emits visible compaction notice, and failed background task emits error level.
  const chkEvs = f.feed({ step_index: 53, type: "CHECKPOINT", status: "DONE", content: "# Resuming from a compaction" });
  assert.equal(chkEvs[0]?.type, "notice");
  assert.equal((chkEvs[0] as any).source, "compaction");
  const bgFail = f.feed({ step_index: 54, type: "SYSTEM_MESSAGE", status: "DONE", content: 'Task id "conv/t99" failed with result:\nboom' });
  assert.equal((bgFail[0] as any).level, "error");
  assert.equal((bgFail[0] as any).source, "host");
  const bgCancel = f.feed({ step_index: 55, type: "SYSTEM_MESSAGE", status: "DONE", content: 'Task id "conv/t100" was canceled with result:\ncanceled' });
  assert.equal((bgCancel[0] as any).level, "warning");
  assert.equal((bgCancel[0] as any).source, "host");
});

test("AgyBackgroundTracker and AgyTranscriptFollower track non-swarm subagents, steps detail, and report wakeups", () => {
  const d = mkdtempSync(join(tmpdir(), "herdr-chat-agy-sub-"));
  try {
    const subId = "b3502b2a-acd6-4b8e-94ac-10c4d7ea1bd8";
    const subLog = join(d, "sub-transcript.jsonl");
    writeFileSync(
      subLog,
      [
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "run_command", args: { CommandLine: JSON.stringify("wpctl status"), toolSummary: JSON.stringify("Check PipeWire status") } }],
        }),
        JSON.stringify({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "Found 120 Hz hum and low mic gain.",
        }),
      ].join("\n") + "\n",
    );

    const tr = new AgyBackgroundTracker();
    const t0 = 1_700_000_000_000;
    const started = tr.observeRecord(
      {
        step_index: 235,
        type: "GENERIC",
        status: "DONE",
        created_at: new Date(t0).toISOString(),
        content: [
          "Created the following subagent:",
          JSON.stringify({ conversationId: subId, logAbsoluteUri: `file://${subLog}` }),
        ].join("\n"),
      },
      { name: "invoke_subagent", args: { TypeName: "self", Role: "Audio & STT Investigator" } },
      t0,
    );
    assert.equal(started, true);
    assert.equal(tr.hasRunning(t0 + 100), true);
    assert.equal(tr.taskTitle(subId), "Audio & STT Investigator");

    const snap1 = tr.snapshot(t0 + 100)!;
    assert.equal(snap1.shells, 0);
    assert.equal(snap1.monitors, 0);
    assert.equal(snap1.tasks.length, 1);
    assert.equal(snap1.tasks[0]?.kind, "agent");
    assert.equal(snap1.tasks[0]?.name, "self");
    assert.equal(snap1.tasks[0]?.title, "Audio & STT Investigator");

    // Screen sync with 0 shell tasks must NOT expire the running subagent.
    assert.equal(tr.syncScreen({ atMainScreen: true, statusTaskCount: null, tasks: [] }, t0 + 10_000), false);
    assert.equal(tr.hasRunning(t0 + 10_000), true);

    // Non-swarm screen row updates live activity cleanly.
    const subChanged = tr.syncScreenSubagents(
      {
        title: null,
        done: false,
        summary: null,
        posts: null,
        agents: [{
          name: "self: Audio & STT Investigator",
          swarmWorker: false,
          label: "self: Audio & STT Investigator",
          status: "working",
          activity: "· Gemini Neon  Inspecting PipeWire nodes...",
          elapsed: "1m20s",
        }],
      },
      true,
      false,
      1,
      t0 + 12_000,
    );
    assert.equal(subChanged, true);
    assert.equal(tr.snapshot(t0 + 12_000)?.tasks[0]?.activity, "Gemini Neon Inspecting PipeWire nodes...");

    // Detail view reads recent tool/text steps from the subagent transcript.
    const det = tr.detail(subId)!;
    assert.equal(det.kind, "agent");
    assert.equal(det.outputFile, subLog);
    assert.equal(det.steps.length, 2);
    assert.equal(det.steps[0]?.kind, "tool");
    assert.equal(det.steps[1]?.kind, "text");
    assert.match(det.steps[1]!.text, /120 Hz hum/);

    // Subagent completion SYSTEM_MESSAGE marks it done and triggers live run_cause in AgyTranscriptFollower.
    const msgContent = `<SYSTEM_MESSAGE>\n[Message] timestamp=2027-01-02T12:42:10Z sender=${subId} priority=MESSAGE_PRIORITY_HIGH content=Diagnosis complete\n</SYSTEM_MESSAGE>`;
    assert.equal(
      tr.observeRecord({ step_index: 237, type: "SYSTEM_MESSAGE", status: "DONE", created_at: new Date(t0 + 20_000).toISOString(), content: msgContent }, null, t0 + 20_000),
      true,
    );
    assert.equal(tr.hasRunning(t0 + 20_100), false);
    assert.equal(tr.snapshot(t0 + 20_100)?.tasks[0]?.state, "done");
    // A stale screen frame right after SYSTEM_MESSAGE completion must NOT flicker the subagent back to running or duplicate it.
    assert.equal(
      tr.syncScreenSubagents(
        {
          title: null,
          done: false,
          summary: null,
          posts: null,
          agents: [{
            name: "self: Audio & STT Investigator",
            swarmWorker: false,
            label: "self: Audio & STT Investigator",
            status: "working",
            activity: "· Gemini Neon  Finishing...",
            elapsed: "1m30s",
          }],
        },
        true,
        false,
        1,
        t0 + 20_200,
      ),
      false,
    );
    assert.equal(tr.snapshot(t0 + 20_200)?.tasks.length, 1);
    assert.equal(tr.snapshot(t0 + 20_200)?.tasks[0]?.state, "done");
    assert.equal(tr.snapshot(t0 + 20_000 + AGY_BG_LINGER_MS + 1), null);

    // Follow-up send_message reactivates the subagent, and manage_subagents kill_all stops it.
    assert.equal(
      tr.observeRecord(
        { step_index: 240, type: "GENERIC", status: "DONE", created_at: new Date(t0 + 30_000).toISOString(), content: "Sent message." },
        { name: "send_message", args: { Recipient: subId, Message: "Apply fixes" } },
        t0 + 30_000,
      ),
      true,
    );
    assert.equal(tr.hasRunning(t0 + 30_100), true);
    assert.equal(
      tr.observeRecord(
        { step_index: 241, type: "GENERIC", status: "DONE", created_at: new Date(t0 + 31_000).toISOString(), content: "Killed." },
        { name: "manage_subagents", args: { Action: "kill_all" } },
        t0 + 31_000,
      ),
      true,
    );
    assert.equal(tr.snapshot(t0 + 31_100)?.tasks[0]?.state, "stopped");

    const liveFollower = new AgyTranscriptFollower();
    const wakeEv = liveFollower.feed({ step_index: 237, type: "SYSTEM_MESSAGE", status: "DONE", content: msgContent });
    assert.deepEqual(wakeEv, [{ type: "run_cause", text: "Subagent b3502b2a reported back." }]);
    assert.equal(liveFollower.turn, "running");

    const histFollower = new AgyTranscriptFollower({ history: true });
    assert.deepEqual(histFollower.feed({ step_index: 237, type: "SYSTEM_MESSAGE", status: "DONE", content: msgContent }), []);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});
