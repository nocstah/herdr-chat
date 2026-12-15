// Unit tests for:
// 1. Retained unsent/rejected messages (unsent.js helpers + late Chat sink sendRejected).
// 2. Activity log timer collapsing & real command enrichment (chat.ts mergeActivityLog,
//    antigravity/screen.ts readAgyRunningCommand, and live AntigravityTerminalAdapter polling).
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Chat, activityElapsed, activityStem, backfillActivityThinking, mergeActivityLog, settleActivityLog } from "../../host/chat.ts";
import type { ActivityEntry } from "../../host/chat.ts";
import type { AdapterHost, NormalizedEvent, ProviderAdapter } from "../../host/providers/types.ts";
import { Attachments } from "../../host/attachments.ts";
import { AntigravityTerminalAdapter } from "../../host/providers/antigravity/terminal.ts";
import { ANTIGRAVITY_TOOLS } from "../../host/providers/antigravity/tools.ts";
import { transcriptPath } from "../../host/providers/antigravity/bind.ts";
import type { AgyBindIO } from "../../host/providers/antigravity/bind.ts";
import { readAgyRunningCommand } from "../../host/providers/antigravity/screen.ts";
import {
  thinkingOpen,
  thinkingPreview,
  // @ts-expect-error plain JS module of the mod
} from "../../herdr-app/mods/chat/rows.js";
import {
  cleanRejectionReason,
  failedSendSummary,
  mergeDraftIntoComposer,
  removeFailedSend,
  retainFailedSend,
  // @ts-expect-error plain JS module of the mod
} from "../../herdr-app/mods/chat/unsent.js";

const CONV_ID = "11111111-1111-4111-8111-111111111111";

const until = async (what: string, fn: () => boolean, ms = 4000) => {
  for (const t0 = Date.now(); !fn(); await new Promise((r) => setTimeout(r, 20))) {
    if (Date.now() - t0 > ms) throw new Error(`timed out: ${what}`);
  }
};

test("unsent.js retains rejected drafts with chips, merges back into composer, and formats clean previews", () => {
  assert.equal(
    cleanRejectionReason("send: Antigravity rejected the message: Antigravity is asking something: answer its card above the composer first, then send."),
    "Antigravity is asking something: answer its card above the composer first, then send.",
  );

  const draft = {
    id: "s-1",
    rawText: "Please deploy after checking the diff.\nLine 2\nLine 3\nLine 4\nLine 5",
    text: "Please deploy after checking the diff.\nLine 2\nLine 3\nLine 4\nLine 5",
    chips: [
      { kind: "paste", id: "p1", text: "big log", mode: "file", path: "/tmp/p1.txt" },
      { kind: "image", path: "/tmp/shot.png", label: "shot.png" },
    ],
    images: ["/tmp/shot.png"],
    files: [],
    pastes: [{ kind: "paste", id: "p1", text: "big log", mode: "file", path: "/tmp/p1.txt" }],
    mode: "auto",
  };

  let list = retainFailedSend([], draft, "Antigravity is asking something: answer its card above the composer first, then send.");
  assert.equal(list.length, 1);
  assert.equal(list[0].id, "s-1");
  assert.equal(list[0].chips.length, 2);

  // Re-failing the same draft id updates reason in place without duplicating it.
  list = retainFailedSend(list, draft, "Still waiting on dialog");
  assert.equal(list.length, 1);
  assert.equal(list[0].reason, "Still waiting on dialog");

  const summary = failedSendSummary(list[0]);
  assert.equal(summary.truncated, true);
  assert.match(summary.preview, /Line 4…$/);
  assert.deepEqual(summary.attachments, ["1 paste", "1 image"]);

  // Editing into a composer that already has a partial draft preserves both text and chips.
  const merged = mergeDraftIntoComposer("Wait also check", [{ kind: "file", path: "/tmp/a.ts" }], list[0]);
  assert.equal(merged.text, `Wait also check\n\n${draft.rawText}`);
  assert.equal(merged.chips.length, 3);

  assert.deepEqual(removeFailedSend(list, "s-1"), []);
});

test("mergeActivityLog collapses ticking elapsed timers, preserves timer resets, and pairs command updates onto tool rows", () => {
  assert.deepEqual(activityElapsed("Running command... 12s"), { label: "12s", seconds: 12 });
  assert.deepEqual(activityElapsed("$ npm test · 1m 5s"), { label: "1m 5s", seconds: 65 });
  assert.equal(activityStem("Running command... 12s"), "Running command");
  assert.equal(activityStem("$ git push origin main · 7s"), "$ git push origin main");

  // Generic "Running command... 7s -> 8s -> 16s" collapses to 1 row, then 16s -> 1s appends a new row.
  let log: ActivityEntry[] = [];
  for (const s of [7, 8, 9, 16]) {
    log = mergeActivityLog(log, `Running command... ${s}s`, "status", 1000 + s * 1000) ?? log;
  }
  assert.equal(log.length, 1);
  assert.equal(log[0]!.text, "Running command... 16s");
  assert.equal(log[0]!.ts, 8000); // kept original start timestamp

  log = mergeActivityLog(log, "Running command... 1s", "status", 20000) ?? log;
  assert.equal(log.length, 2);
  assert.equal(log[1]!.text, "Running command... 1s");

  // Tool row `$ git push origin main` absorbs ticking status updates into ONE tool row.
  let toolLog: ActivityEntry[] = [];
  toolLog = mergeActivityLog(toolLog, "$ git push origin main", "tool", 5000) ?? toolLog;
  toolLog = mergeActivityLog(toolLog, "$ git push origin main · Push OmaRelay · 1s", "status", 6000) ?? toolLog;
  toolLog = mergeActivityLog(toolLog, "$ git push origin main · Push OmaRelay · 9s", "status", 14000) ?? toolLog;
  assert.equal(toolLog.length, 1);
  assert.equal(toolLog[0]!.kind, "tool");
  assert.equal(toolLog[0]!.text, "$ git push origin main · Push OmaRelay · 9s");
  assert.equal(toolLog[0]!.ts, 5000);

  // Generic "Running command... 4s" also folds into a preceding `$ ...` tool row cleanly.
  let genericFold: ActivityEntry[] = [];
  genericFold = mergeActivityLog(genericFold, "$ npm run build", "tool", 1000) ?? genericFold;
  genericFold = mergeActivityLog(genericFold, "Running command... 4s", "status", 5000) ?? genericFold;
  genericFold = mergeActivityLog(genericFold, "Running command... 11s", "status", 12000) ?? genericFold;
  assert.equal(genericFold.length, 1);
  assert.equal(genericFold[0]!.kind, "tool");
  assert.equal(genericFold[0]!.text, "$ npm run build · 11s");

  // Reverse order: if screen poll recorded "Running command... 2s" right before tool_started arrived, tool upgrades it in place.
  let reverseOrder: ActivityEntry[] = [];
  reverseOrder = mergeActivityLog(reverseOrder, "Running command... 2s", "status", 1000) ?? reverseOrder;
  reverseOrder = mergeActivityLog(reverseOrder, "$ pnpm test", "tool", 1200) ?? reverseOrder;
  assert.equal(reverseOrder.length, 1);
  assert.equal(reverseOrder[0]!.kind, "tool");
  assert.equal(reverseOrder[0]!.text, "$ pnpm test · 2s");

  // Generic "Working..." / "Loading..." placeholders: allowed initially (collapsing ticks), replaced when real work arrives,
  // and suppressed once substantive entries exist so finished sessions don't end with "Working..." or "Loading...".
  let workLog: ActivityEntry[] = [];
  workLog = mergeActivityLog(workLog, "Loading...", "status", 500) ?? workLog;
  workLog = mergeActivityLog(workLog, "Loading... 2s", "status", 2500) ?? workLog;
  assert.equal(workLog.length, 1);
  assert.equal(workLog[0]!.text, "Loading... 2s");
  workLog = mergeActivityLog(workLog, "Working...", "status", 3000) ?? workLog;
  workLog = mergeActivityLog(workLog, "Working... 3s", "status", 4000) ?? workLog;
  assert.equal(workLog.length, 1);
  assert.equal(workLog[0]!.text, "Working... 3s");
  workLog = mergeActivityLog(workLog, "Workspace check reveals cleanup...", "status", 5000) ?? workLog;
  assert.equal(workLog.length, 1);
  assert.equal(workLog[0]!.text, "Workspace check reveals cleanup...");
  assert.equal(mergeActivityLog(workLog, "Working...", "status", 8000), null);
  assert.equal(mergeActivityLog(workLog, "Working… 2s", "status", 10000), null);
  assert.equal(mergeActivityLog(workLog, "Loading...", "status", 11000), null);
  assert.equal(mergeActivityLog(workLog, "Loading… 1s", "status", 12000), null);

  // settleActivityLog strips trailing generic in-progress placeholders while preserving real work.
  const settled = settleActivityLog([
    { text: "$ git status", ts: 1000, kind: "tool" },
    { text: "Workspace check reveals cleanup...", ts: 2000, kind: "status" },
    { text: "Running command... 1s", ts: 3000, kind: "status" },
    { text: "Working...", ts: 4000, kind: "status" },
    { text: "Loading... 2s", ts: 5000, kind: "status" },
  ]);
  assert.deepEqual(settled.map((e) => e.text), ["$ git status", "Workspace check reveals cleanup..."]);
  assert.deepEqual(settleActivityLog([{ text: "Working...", ts: 1000, kind: "status" }]), []);
  assert.deepEqual(settleActivityLog([{ text: "Loading...", ts: 1000, kind: "status" }]), []);
  assert.deepEqual(settleActivityLog([{ text: "1/3 steps · Loading… 2s", ts: 1000, kind: "status" }]), []);
  assert.deepEqual(settleActivityLog([{ text: "Thinking... 2s", ts: 1000, kind: "status" }]), []);

  // Step-prefixed Antigravity status lines (`3/5 steps · ...`) collapse ticks, pair cleanly onto `$ ...` tool rows, and settle.
  let stepTool: ActivityEntry[] = [];
  stepTool = mergeActivityLog(stepTool, "$ npm test", "tool", 1000) ?? stepTool;
  stepTool = mergeActivityLog(stepTool, "3/5 steps · $ npm test · Run tests · 4s", "status", 5000) ?? stepTool;
  stepTool = mergeActivityLog(stepTool, "3/5 steps · $ npm test · Run tests · 9s", "status", 10000) ?? stepTool;
  assert.equal(stepTool.length, 1);
  assert.equal(stepTool[0]!.kind, "tool");
  assert.equal(stepTool[0]!.text, "$ npm test · Run tests · 9s");

  let stepGeneric: ActivityEntry[] = [];
  stepGeneric = mergeActivityLog(stepGeneric, "$ npm run build", "tool", 1000) ?? stepGeneric;
  stepGeneric = mergeActivityLog(stepGeneric, "3/5 steps · Running command... 5s", "status", 6000) ?? stepGeneric;
  assert.equal(stepGeneric.length, 1);
  assert.equal(stepGeneric[0]!.text, "$ npm run build · 5s");

  assert.deepEqual(settleActivityLog([
    { text: "3/5 steps · Checking type definitions... 6s", ts: 1000, kind: "status" },
    { text: "3/5 steps · Working... 2s", ts: 3000, kind: "status" },
    { text: "3/5 steps · Running command... 1s", ts: 4000, kind: "status" },
  ]).map((e) => e.text), ["3/5 steps · Checking type definitions... 6s"]);

  // Swarm worker `@worker · ...` updates collapse generic states & streaming growth in place, keeping distinct workers separate.
  let swarmLog: ActivityEntry[] = [];
  swarmLog = mergeActivityLog(swarmLog, "@backend · Generating", "status", 1000) ?? swarmLog;
  swarmLog = mergeActivityLog(swarmLog, "@backend · Checking schema", "status", 2000) ?? swarmLog;
  swarmLog = mergeActivityLog(swarmLog, "@backend · Checking schema and routes", "status", 3000) ?? swarmLog;
  swarmLog = mergeActivityLog(swarmLog, "@verifier · Running tests", "status", 4000) ?? swarmLog;
  assert.deepEqual(swarmLog.map((e) => e.text), [
    "@backend · Checking schema and routes",
    "@verifier · Running tests",
  ]);
});

test("readAgyRunningCommand extracts active command above spinner and ignores completed Ran lines", () => {
  const active = [
    "● Ran (git status) (ctrl+o to expand)",
    "○ Running (npm run build && npm test)",
    "⣯  Running command... 4s",
    "────────────────────────────────────",
    ">",
    "────────────────────────────────────",
    "esc to cancel        auto · Gemini 4 Neon · xhigh",
  ].join("\n");
  assert.equal(readAgyRunningCommand(active), "npm run build && npm test");

  const completedOnly = [
    "● Ran (git status) (ctrl+o to expand)",
    "⣯  Running command... 4s",
    "────────────────────────────────────",
    ">",
    "────────────────────────────────────",
    "esc to cancel        auto · Gemini 4 Neon · xhigh",
  ].join("\n");
  assert.equal(readAgyRunningCommand(completedOnly), null);
});

test("Antigravity enriches 'Running command... Ns' from pending run_command tool call and collapses ticks into one tool entry", async () => {
  const prevPoll = process.env.HERDR_CHAT_WORK_STATUS_MS;
  const prevTail = process.env.HERDR_CHAT_TAIL_MS;
  process.env.HERDR_CHAT_WORK_STATUS_MS = "35";
  process.env.HERDR_CHAT_TAIL_MS = "35";
  const d = mkdtempSync(join(tmpdir(), "herdr-chat-cmd-activity-"));
  const dataDir = join(d, "agy-data");
  const hc = join(d, "hc");
  const fakeHc = `#!/usr/bin/env node
const fs = require("fs");
const dir = ${JSON.stringify(d)};
const [cmd] = process.argv.slice(2);
if (cmd === "events") {
  let at = 0;
  const pump = () => {
    let s = "";
    try { s = fs.readFileSync(dir + "/events.jsonl", "utf8"); } catch {}
    if (s.length > at) { process.stdout.write(s.slice(at)); at = s.length; }
  };
  pump();
  setInterval(pump, 15);
} else if (cmd === "read") {
  let text = "";
  try { text = fs.readFileSync(dir + "/screen.txt", "utf8"); } catch {}
  process.stdout.write(JSON.stringify({ complete: true, how: "screen", text }) + "\\n");
} else {
  process.stdout.write("{}\\n");
}
`;
  writeFileSync(hc, fakeHc);
  chmodSync(hc, 0o755);

  const cmdScreen = (sec: number) => [
    `⣯ Running command... ${sec}s`,
    "────────────────────────────────────",
    ">",
    "────────────────────────────────────",
    "esc to cancel        auto · Gemini 4 Neon · xhigh",
  ].join("\n");

  const trFile = transcriptPath(dataDir, CONV_ID);
  mkdirSync(dirname(trFile), { recursive: true });
  writeFileSync(
    trFile,
    [
      { step_index: 0, type: "USER_INPUT", status: "DONE", content: "<USER_REQUEST>\nPush changes\n</USER_REQUEST>" },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{
          name: "run_command",
          args: {
            CommandLine: JSON.stringify("git push origin main"),
            toolSummary: JSON.stringify("Push OmaRelay main branch"),
          },
        }],
      },
    ].map((x) => JSON.stringify(x)).join("\n") + "\n",
  );
  writeFileSync(join(d, "screen.txt"), cmdScreen(7));
  writeFileSync(
    join(d, "events.jsonl"),
    JSON.stringify({
      terminals: [{ address: "t5", state: "live", foreground: { pid: 4000, name: "fish", argv: ["fish", "-ic", "agy"] }, status: { app: "antigravity", state: "working" } }],
    }) + "\n",
  );

  const io: AgyBindIO = {
    tree: (pid) => (pid === 4000 ? [4000, 4001] : [pid]),
    argv: (pid) => (pid === 4000 ? ["fish", "-ic", "agy"] : ["agy"]),
    cwd: () => d,
    env: (_p, n) => (n === "ANTIGRAVITY_CLI_DATA_DIR" ? dataDir : null),
    openFiles: (pids) => (pids.includes(4001) ? [join(dataDir, "presence", `${CONV_ID}.lock`)] : []),
    exists: existsSync,
    mtime: () => Date.now(),
  };

  const adapter = new AntigravityTerminalAdapter({ cwd: d, command: "agy", args: [], log: () => {}, terminal: "t5", hc, io, fetchModels: async () => [] });
  const chat = new Chat({
    chat: "c-cmd-act",
    cwd: d,
    session: null,
    adapter,
    terminal: null,
    attachments: new Attachments(join(d, "att")),
    view: "t5",
    log: () => {},
  });

  try {
    chat.start(null);
    await chat.whenReady(5000);

    await until("enriched command activity recorded", () =>
      chat.state.activityLog.some((e) => e.text.includes("$ git push origin main") && e.text.includes("Push OmaRelay main branch") && e.text.includes("7s")),
    );

    // Tick 8s -> 15s: MUST collapse into the same single entry instead of spamming rows.
    writeFileSync(join(d, "screen.txt"), cmdScreen(8));
    await until("updated to 8s", () => chat.state.activityLog.some((e) => e.text.includes("8s")));
    writeFileSync(join(d, "screen.txt"), cmdScreen(15));
    await until("updated to 15s", () => chat.state.activityLog.some((e) => e.text.includes("15s")));

    assert.equal(chat.state.activityLog.length, 1);
    assert.equal(chat.state.activityLog[0]!.text, "$ git push origin main · Push OmaRelay main branch · 15s");

    await chat.shutdown();
  } finally {
    if (prevPoll === undefined) delete process.env.HERDR_CHAT_WORK_STATUS_MS;
    else process.env.HERDR_CHAT_WORK_STATUS_MS = prevPoll;
    if (prevTail === undefined) delete process.env.HERDR_CHAT_TAIL_MS;
    else process.env.HERDR_CHAT_TAIL_MS = prevTail;
    adapter.kill();
    rmSync(d, { recursive: true, force: true });
  }
});

test("backfillActivityThinking upgrades truncated thinking entries and resists lagging screen polls", () => {
  const fullSingle =
    "Hypothesis shifts to frontend input component behavior where the 6-digit string construction might suffer corruption or retention issues during rapid typing sequences. Examining bundle chunks to isolate the OTP input handler.";

  // Single-paragraph truncated spinner line with elapsed timer.
  const upgradedSingle = backfillActivityThinking(
    [
      {
        text: "Hypothesis shifts to frontend input component behavior where the 6-digit string construction might suffer corruption or retention issues during rapid typing sequences. Examining bundle ... 12s",
        ts: 1000,
        kind: "status",
      },
    ],
    fullSingle,
  );
  assert.ok(upgradedSingle);
  assert.equal(upgradedSingle.length, 1);
  assert.equal(upgradedSingle[0]!.ts, 1000);
  assert.equal(upgradedSingle[0]!.text, `${fullSingle} · 12s`);

  // A lagging TUI screen poll showing the old truncated prefix must NOT downgrade or duplicate the upgraded row.
  const ticked = mergeActivityLog(
    upgradedSingle,
    "Hypothesis shifts to frontend input component behavior where the 6-digit string construction might suffer corruption or retention issues during rapid typing sequences. Examining bundle ... 13s",
    "status",
    14000,
  );
  assert.ok(ticked);
  assert.equal(ticked.length, 1);
  assert.equal(ticked[0]!.text, `${fullSingle} · 13s`);
  assert.equal(ticked[0]!.ts, 1000);

  // Step prefix + trailing tool/status race: earlier thinking row upgrades in place while later rows stay intact.
  const raceLog = backfillActivityThinking(
    [
      { text: "3/5 steps · Hypothesis shifts to frontend input component behavior where the 6-digit string ... 9s", ts: 2000, kind: "status" },
      { text: "$ rg -n otp src/", ts: 11000, kind: "tool" },
      { text: "@backend · Checking OTP input... 4s", ts: 12000, kind: "status" },
    ],
    `**Analysis** ${fullSingle}`,
  );
  assert.ok(raceLog);
  assert.equal(raceLog.length, 3);
  assert.equal(raceLog[0]!.text, `3/5 steps · Analysis ${fullSingle} · 9s`);
  assert.equal(raceLog[1]!.text, "$ rg -n otp src/");
  assert.equal(raceLog[2]!.text, "@backend · Checking OTP input... 4s");

  // Multi-paragraph thinking captured as two distinct spinner rows expands each row to its own paragraph.
  const multi = backfillActivityThinking(
    [
      { text: "First paragraph investigates keyboard event batching ... 4s", ts: 1000, kind: "status" },
      { text: "Second paragraph checks React controlled state updates ... 11s", ts: 5000, kind: "status" },
    ],
    "First paragraph investigates keyboard event batching under rapid bursts.\n\nSecond paragraph checks React controlled state updates during paste and typing.",
  );
  assert.ok(multi);
  assert.equal(multi.length, 2);
  assert.equal(multi[0]!.text, "First paragraph investigates keyboard event batching under rapid bursts. · 4s");
  assert.equal(multi[1]!.text, "Second paragraph checks React controlled state updates during paste and typing. · 11s");

  // Middle-ellipsized status line also resolves to the full thought.
  const mid = backfillActivityThinking(
    [{ text: "Visual inspection ... types, an... 7s", ts: 3000, kind: "status" }],
    "Visual inspection of the compiled bundle confirms input types, and event handlers reset state.",
  );
  assert.ok(mid);
  assert.equal(mid[0]!.text, "Visual inspection of the compiled bundle confirms input types, and event handlers reset state. · 7s");
});

test("Antigravity backfills truncated live thinking status in activityLog and activityText when transcript step lands", async () => {
  const prevPoll = process.env.HERDR_CHAT_WORK_STATUS_MS;
  const prevTail = process.env.HERDR_CHAT_TAIL_MS;
  process.env.HERDR_CHAT_WORK_STATUS_MS = "35";
  process.env.HERDR_CHAT_TAIL_MS = "35";
  const d = mkdtempSync(join(tmpdir(), "herdr-chat-think-backfill-"));
  const dataDir = join(d, "agy-data");
  const hc = join(d, "hc");
  const fakeHc = `#!/usr/bin/env node
const fs = require("fs");
const dir = ${JSON.stringify(d)};
const [cmd] = process.argv.slice(2);
if (cmd === "events") {
  let at = 0;
  const pump = () => {
    let s = "";
    try { s = fs.readFileSync(dir + "/events.jsonl", "utf8"); } catch {}
    if (s.length > at) { process.stdout.write(s.slice(at)); at = s.length; }
  };
  pump();
  setInterval(pump, 15);
} else if (cmd === "read") {
  let text = "";
  try { text = fs.readFileSync(dir + "/screen.txt", "utf8"); } catch {}
  process.stdout.write(JSON.stringify({ complete: true, how: "screen", text }) + "\\n");
} else {
  process.stdout.write("{}\\n");
}
`;
  writeFileSync(hc, fakeHc);
  chmodSync(hc, 0o755);

  const truncatedPrefix =
    "Hypothesis shifts to frontend input component behavior where the 6-digit string construction might suffer corruption or retention issues during rapid typing sequences. Examining bundle";
  const fullThought = `${truncatedPrefix} chunks to isolate the controlled OTP input handler.`;
  const thinkScreen = (sec: number) => [
    `⠋ ${truncatedPrefix} ... ${sec}s`,
    "────────────────────────────────────",
    ">",
    "────────────────────────────────────",
    "esc to cancel        auto · Gemini 4 Neon · xhigh",
  ].join("\n");

  const trFile = transcriptPath(dataDir, CONV_ID);
  mkdirSync(dirname(trFile), { recursive: true });
  const initialLines = [
    { step_index: 0, type: "USER_INPUT", status: "DONE", content: "<USER_REQUEST>\nDebug OTP input\n</USER_REQUEST>" },
  ];
  writeFileSync(trFile, initialLines.map((x) => JSON.stringify(x)).join("\n") + "\n");
  writeFileSync(join(d, "screen.txt"), thinkScreen(12));
  writeFileSync(
    join(d, "events.jsonl"),
    JSON.stringify({
      terminals: [{ address: "t5", state: "live", foreground: { pid: 4000, name: "fish", argv: ["fish", "-ic", "agy"] }, status: { app: "antigravity", state: "working" } }],
    }) + "\n",
  );

  const io: AgyBindIO = {
    tree: (pid) => (pid === 4000 ? [4000, 4001] : [pid]),
    argv: (pid) => (pid === 4000 ? ["fish", "-ic", "agy"] : ["agy"]),
    cwd: () => d,
    env: (_p, n) => (n === "ANTIGRAVITY_CLI_DATA_DIR" ? dataDir : null),
    openFiles: (pids) => (pids.includes(4001) ? [join(dataDir, "presence", `${CONV_ID}.lock`)] : []),
    exists: existsSync,
    mtime: () => Date.now(),
  };

  const adapter = new AntigravityTerminalAdapter({ cwd: d, command: "agy", args: [], log: () => {}, terminal: "t5", hc, io, fetchModels: async () => [] });
  const chat = new Chat({
    chat: "c-think-bf",
    cwd: d,
    session: null,
    adapter,
    terminal: null,
    attachments: new Attachments(join(d, "att")),
    view: "t5",
    log: () => {},
  });

  try {
    chat.start(null);
    await chat.whenReady(5000);

    await until("truncated live thought recorded", () =>
      chat.state.activityLog.some((e) => e.text === `${truncatedPrefix} ... 12s`),
    );

    // Step completes and writes the full thinking summary to transcript.jsonl.
    writeFileSync(
      trFile,
      [
        ...initialLines,
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          thinking: `${fullThought}\n\n`,
          content: "Found the root cause in the OTP handler.",
        },
      ].map((x) => JSON.stringify(x)).join("\n") + "\n",
    );

    await until("activityLog backfilled with full thought", () =>
      chat.state.activityLog.some((e) => e.text === `${fullThought} · 12s`),
    );
    assert.equal(chat.state.activityLog.length, 1);
    assert.equal(chat.state.activityText, `${fullThought} · 12s`);

    // Lagging screen poll ticks 12s -> 13s while keeping the full text intact.
    writeFileSync(join(d, "screen.txt"), thinkScreen(13));
    await until("elapsed ticked without downgrading", () =>
      chat.state.activityLog.some((e) => e.text === `${fullThought} · 13s`),
    );
    assert.equal(chat.state.activityLog.length, 1);
    assert.equal(chat.state.activityText, `${fullThought} · 13s`);

    await chat.shutdown();
  } finally {
    if (prevPoll === undefined) delete process.env.HERDR_CHAT_WORK_STATUS_MS;
    else process.env.HERDR_CHAT_WORK_STATUS_MS = prevPoll;
    if (prevTail === undefined) delete process.env.HERDR_CHAT_TAIL_MS;
    else process.env.HERDR_CHAT_TAIL_MS = prevTail;
    adapter.kill();
    rmSync(d, { recursive: true, force: true });
  }
});

test("thinking cards default open once populated, collapse on toggle, and activity row wraps without truncate", () => {
  const expanded = new Set<string>();
  assert.equal(thinkingOpen({ id: "t1", text: "" }, expanded), false);
  assert.equal(thinkingOpen({ id: "t1", text: "Full reasoning text." }, expanded), true);

  // Clicking toggles the item into `expanded` (meaning folded for default-open thinking cards).
  expanded.add("t1");
  assert.equal(thinkingOpen({ id: "t1", text: "Full reasoning text." }, expanded), false);
  // Active Find match forces a manually collapsed thinking card back open.
  assert.equal(thinkingOpen({ id: "t1", text: "Full reasoning text." }, expanded, "t1", "reasoning"), true);

  const preview = thinkingPreview("**Hypothesis** " + "a".repeat(260));
  assert.ok(preview && preview.startsWith("Hypothesis ") && preview.endsWith("…") && preview.length <= 240);

  const cardsSrc = readFileSync(new URL("../../herdr-app/mods/chat/cards.js", import.meta.url), "utf8");
  const actSection = cardsSrc.slice(cardsSrc.indexOf("function activity(c)"), cardsSrc.indexOf("function notice(it, c)"));
  assert.equal(actSection.includes(".truncate()"), false, "bottom live activity row must wrap instead of truncating");
});

test("Chat preserves the previous turn's substantive activityLog across short tool-less turns, rollbacks, and clears on session change", async () => {
  const d = mkdtempSync(join(tmpdir(), "herdr-chat-act-preserve-"));
  let host!: AdapterHost;
  let promptMode: "started" | "handled" = "started";
  let lastPromptId = "";

  const adapter: ProviderAdapter = {
    id: "antigravity",
    name: "Antigravity",
    capabilities: {
      steer: true,
      followUp: true,
      thinkingLevels: [],
      permissions: false,
      permissionModes: [],
      extensionUi: false,
      compact: false,
      compactInstructions: false,
      rename: false,
      fork: false,
      images: false,
      cost: false,
      tui: false,
    },
    tools: ANTIGRAVITY_TOOLS,
    alive: true,
    async start(_session, h) {
      host = h;
      h.emit({ type: "session", file: join(d, "s1.jsonl"), id: "s1" });
      return { streaming: false, hasHistory: false };
    },
    async dispose() {},
    kill() {},
    async prompt(p) {
      lastPromptId = p.id;
      return { disposition: promptMode };
    },
    async clearQueue() { return []; },
    abort() {},
    answer() {},
    async history() { return []; },
    sessions: { kind: "files", files: () => [], describe: () => null },
    async listModels() { return []; },
    async commands() { return []; },
    async usage() { return { contextTokens: 0, contextWindow: 0, percent: 0, cost: 0, turns: 0 }; },
    tuiCommand() { return ["agy"]; },
    async setModel() {},
    async setThinking() {},
    async setPermissionMode() {},
    async compact() {},
    async newSession() {},
    async switchSession() {},
    async setName() {},
  };

  const emit = (ev: NormalizedEvent) => host.emit(ev);
  const logTexts = () => chat.state.activityLog.map((e) => e.text);

  const chat = new Chat({
    chat: "c-act-preserve",
    cwd: d,
    session: null,
    adapter,
    terminal: null,
    attachments: new Attachments(join(d, "att")),
    log: () => {},
  });

  try {
    chat.start(null);
    await chat.whenReady(5000);

    // Turn 1: real work + trailing "Loading..." placeholder settles cleanly.
    await chat.send({ text: "Run hardening tests" });
    emit({ type: "run_started" });
    emit({ type: "activity_text", text: "Loading..." });
    emit({ type: "activity_text", text: "Checking automations hardening..." });
    emit({ type: "tool_started", callId: "tc-1", name: "run_command", args: { CommandLine: "bun test" } });
    emit({ type: "tool_ended", callId: "tc-1", name: "run_command", output: "ok", isError: false });
    emit({ type: "activity_text", text: "Loading... 1s" });
    emit({ type: "run_settled", aborted: false });
    assert.deepEqual(logTexts(), [
      "Checking automations hardening...",
      "$ bun test",
    ]);

    // Turn 2 (sent via ChatView): short conversational reply with only "Loading..." clears live log while working,
    // then restores Turn 1's substantive activityLog on settle instead of wiping it to empty or "Loading...".
    await chat.send({ text: "Running the smoke tests now" });
    assert.deepEqual(logTexts(), []);
    emit({ type: "run_started" });
    emit({ type: "activity_text", text: "Loading..." });
    assert.deepEqual(logTexts(), ["Loading..."]);
    emit({ type: "assistant_start" });
    emit({ type: "assistant_block_start", index: 0, kind: "text" });
    emit({ type: "assistant_delta", index: 0, kind: "text", delta: "Sounds good — let me know what you see!" });
    emit({ type: "assistant_end", content: [{ type: "text", text: "Sounds good — let me know what you see!" }], stopReason: "stop" });
    emit({ type: "run_settled", aborted: false });
    assert.deepEqual(logTexts(), [
      "Checking automations hardening...",
      "$ bun test",
    ]);

    // Turn 3 (started directly from CLI without Chat.send): also preserves Turn 1's activityLog if only generic placeholders appeared.
    emit({ type: "run_started" });
    assert.deepEqual(logTexts(), []);
    emit({ type: "activity_text", text: "Loading..." });
    emit({ type: "activity_text", text: "Working... 2s" });
    emit({ type: "run_settled", aborted: false });
    assert.deepEqual(logTexts(), [
      "Checking automations hardening...",
      "$ bun test",
    ]);

    // Optimistic send rolled back via "handled" (e.g., slash command without a run) restores Turn 1's activityLog.
    promptMode = "handled";
    await chat.send({ text: "/status" });
    assert.equal(chat.state.phase, "idle");
    assert.deepEqual(logTexts(), [
      "Checking automations hardening...",
      "$ bun test",
    ]);

    // Optimistic send rolled back via late send_failed also restores Turn 1's activityLog.
    promptMode = "started";
    await chat.send({ text: "Will be rejected" });
    assert.deepEqual(logTexts(), []);
    emit({ type: "send_failed", clientId: lastPromptId, reason: "TUI busy" });
    assert.equal(chat.state.phase, "idle");
    assert.deepEqual(logTexts(), [
      "Checking automations hardening...",
      "$ bun test",
    ]);

    // Turn 4: new substantive work replaces the stashed log; a subsequent tool-less Turn 5 restores Turn 4's log.
    await chat.send({ text: "Check git status" });
    emit({ type: "run_started" });
    emit({ type: "tool_started", callId: "tc-2", name: "run_command", args: { CommandLine: "git status" } });
    emit({ type: "tool_ended", callId: "tc-2", name: "run_command", output: "clean", isError: false });
    emit({ type: "run_settled", aborted: false });
    assert.deepEqual(logTexts(), ["$ git status"]);

    await chat.send({ text: "Thanks!" });
    emit({ type: "run_started" });
    emit({ type: "activity_text", text: "Loading..." });
    emit({ type: "run_settled", aborted: false });
    assert.deepEqual(logTexts(), ["$ git status"]);

    // Starting a new session clears the stashed log so no prior-session entries leak into the fresh session.
    await chat.newSession();
    assert.deepEqual(logTexts(), []);
    await chat.send({ text: "Hi" });
    emit({ type: "run_started" });
    emit({ type: "activity_text", text: "Loading..." });
    emit({ type: "run_settled", aborted: false });
    assert.deepEqual(logTexts(), []);

    await chat.shutdown();
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});
