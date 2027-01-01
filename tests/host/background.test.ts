// What a Claude Code session runs in the background, read from its files as the TUI's agents panel shows it
// (host/providers/claude/background.ts), and the strip's words (herdr-app/mods/chat/background.js). A made-up session:
// every transcript, journal, script and answer here is test text.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackgroundPoller, BackgroundWatch, LINGER_MS, activityOf, usageTokens } from "../../host/providers/claude/background.ts";
// @ts-expect-error a plain JS module of the mod's
import { BG_BAR_W, BG_ELAPSED_W, BG_NAME_MAX, BG_TOKENS_W, bgAlignsProgressRow, bgBarSegments, bgDetailCanCopy, bgDetailCopyText, bgDetailLines, bgElapsed, bgFoldedRollup, bgNameMaxWidth, bgProgressNameWidth, bgPruneNameWidths, bgRatioWidth, bgRowLayout, bgRows, bgStripWidth, bgSummary, bgTicking, bgTokens } from "../../herdr-app/mods/chat/background.js";

type Rec = Record<string, any>;
const T0 = 1_800_000_000_000;
const iso = (ms: number) => new Date(ms).toISOString();
const json = (o: unknown) => JSON.stringify(o) + "\n";
const SECRET = "an answer no panel may show";

function session() {
  const root = mkdtempSync(join(tmpdir(), "herdr-chat-bg-"));
  const file = join(root, "5e1f0c2a-0000-4000-8000-0000000000aa.jsonl");
  const dir = file.replace(/\.jsonl$/, "");
  const sub = join(dir, "subagents");
  mkdirSync(sub, { recursive: true });
  writeFileSync(file, json({ type: "user", uuid: "u0", timestamp: iso(T0), message: { role: "user", content: "Run the made-up suites" } }));
  const usage = (n: number) => ({ input_tokens: n, cache_creation_input_tokens: 1000, cache_read_input_tokens: 2000, output_tokens: 500 });
  const agentLog = (path: string, at: number, calls: { name: string; input: Rec; tokens: number }[]) => {
    writeFileSync(path, json({ type: "user", uuid: "a0", timestamp: iso(at), isSidechain: true, message: { role: "user", content: "a made-up task" } }));
    calls.forEach((c, i) => appendFileSync(path, json({ type: "assistant", uuid: `a${i + 1}`, timestamp: iso(at + (i + 1) * 1000), isSidechain: true,
      message: { id: `m${i}`, model: "claude-opus-5-5", role: "assistant", content: [{ type: "tool_use", id: `t${i}`, name: c.name, input: c.input }], usage: usage(c.tokens) } })));
  };
  const s = {
    root, file, dir,
    append: (r: Rec) => appendFileSync(file, json(r)),
    agent(id: string, meta: Rec, at: number, calls: { name: string; input: Rec; tokens: number }[]) {
      writeFileSync(join(sub, `agent-${id}.meta.json`), JSON.stringify({ agentType: "general-purpose", requestShape: "background", isBuiltIn: true, ...meta }));
      agentLog(join(sub, `agent-${id}.jsonl`), at, calls);
    },
    meta(id: string, meta: Rec) {
      writeFileSync(join(sub, `agent-${id}.meta.json`), JSON.stringify({ agentType: "general-purpose", requestShape: "background", ...meta }));
    },
    run(runId: string, name: string, at: number) {
      mkdirSync(join(sub, "workflows", runId), { recursive: true });
      writeFileSync(join(sub, "workflows", runId, "journal.jsonl"), json({ type: "launched" }));
      mkdirSync(join(dir, "workflows", "scripts"), { recursive: true });
      const script = join(dir, "workflows", "scripts", `${name}-${runId}.js`);
      writeFileSync(script, "export const meta = { name: 'made up' };\n");
      utimesSync(script, new Date(at), new Date(at));
    },
    started(runId: string, agentId: string, label: string, at: number, tokens: number) {
      appendFileSync(join(sub, "workflows", runId, "journal.jsonl"), json({ type: "started", key: `Phase:${label}`, agentId, label, phase: "Phase" }));
      agentLog(join(sub, "workflows", runId, `agent-${agentId}.jsonl`), at, [{ name: "Bash", input: { command: "make test", description: `Run ${label}` }, tokens }]);
    },
    answered(runId: string, agentId: string) {
      appendFileSync(join(sub, "workflows", runId, "journal.jsonl"), json({ type: "result", key: "k", agentId, result: { summary: SECRET }, toolsUsed: ["Bash"] }));
    },
    failed(runId: string, agentId: string) {
      appendFileSync(join(sub, "workflows", runId, "journal.jsonl"), json({ type: "failed", key: "k", agentId }));
    },
    ended(runId: string, taskId: string, at: number) {
      writeFileSync(join(dir, "workflows", `${runId}.json`), JSON.stringify({ runId, timestamp: iso(at), taskId, script: "made up", result: { summary: SECRET } }));
    },
    notify(id: string, status: string, where: "queue" | "attachment" | "user" = "queue") {
      const body = `<task-notification>\n<task-id>${id}</task-id>\n<status>${status}</status>\n<summary>made up</summary>\n<result>${SECRET}</result>\n</task-notification>`;
      if (where === "queue") s.append({ type: "queue-operation", operation: "enqueue", timestamp: iso(T0), content: body });
      else if (where === "attachment") s.append({ type: "attachment", uuid: `n${id}`, timestamp: iso(T0), attachment: { type: "queued_command", prompt: body, commandMode: "task-notification" } });
      else s.append({ type: "user", uuid: `n${id}`, timestamp: iso(T0), message: { role: "user", content: body } });
    },
    done: () => rmSync(root, { recursive: true, force: true }),
  };
  return s;
}

test("a background agent: its type, task, worktree, what it does now, its time and tokens, as the TUI's row has them", () => {
  const s = session();
  try {
    s.agent("a1", { description: "Check the made-up suites", worktreePath: "/tmp/wt", worktreeBranch: "agent-a1" }, T0 + 2000, [
      { name: "Read", input: { file_path: "/tmp/demo/a.ts" }, tokens: 10_000 },
      { name: "Bash", input: { command: "npm test\nmore", description: "Run the made-up tests" }, tokens: 40_000 },
    ]);
    // A foreground agent (inline in the transcript, not on the panel) and one from before this process started.
    s.agent("a2", { requestShape: "foreground", description: "inline" }, T0 + 2000, [{ name: "Read", input: {}, tokens: 5 }]);
    s.agent("a3", { description: "from an earlier process" }, T0 - 3_600_000, [{ name: "Read", input: {}, tokens: 5 }]);
    const w = new BackgroundWatch(s.file, T0);
    const b = w.read(T0 + 60_000)!;
    assert.equal(b.tasks.length, 1);
    assert.deepEqual(b.tasks[0], {
      id: "a1", kind: "agent", name: "general-purpose", title: "Check the made-up suites", activity: "Bash · Run the made-up tests",
      worktree: "agent-a1", state: "running", startedAt: T0 + 2000, endedAt: null, done: null, failed: null, total: null,
      tokens: 40_000 + 1000 + 2000 + 500,
    });
    assert.deepEqual([b.shells, b.monitors], [0, 0]);
  } finally {
    s.done();
  }
});

test("an agent's end: marked done or failed for a moment, then gone; one already over at the first look never shows", () => {
  const s = session();
  try {
    s.agent("a1", { description: "one" }, T0 + 1000, [{ name: "Bash", input: { command: "true" }, tokens: 100 }]);
    s.agent("a2", { description: "two" }, T0 + 1000, [{ name: "Bash", input: { command: "true" }, tokens: 100 }]);
    s.agent("old", { description: "over before", finished: true }, T0 + 1000, [{ name: "Bash", input: { command: "true" }, tokens: 100 }]);
    const w = new BackgroundWatch(s.file, T0);
    assert.deepEqual(w.read(T0 + 5000)!.tasks.map((t) => [t.id, t.state]), [["a1", "running"], ["a2", "running"]]);
    s.meta("a1", { description: "one", finished: true });
    s.notify("a2", "failed", "attachment");
    const ended = w.read(T0 + 9000)!;
    assert.deepEqual(ended.tasks.map((t) => [t.id, t.state, t.endedAt, t.activity]), [["a1", "done", T0 + 9000, null], ["a2", "failed", T0 + 9000, null]]);
    assert.equal(w.read(T0 + 9000 + LINGER_MS + 1), null);
    assert.ok(!JSON.stringify(ended).includes(SECRET), "a notification's result is never read out");
  } finally {
    s.done();
  }
});

test("a workflow run: its name and start from its script, done/total from its journal, tokens summed over its agents, its end", () => {
  const s = session();
  try {
    s.run("wf_0a1b2c3d-001", "made-up-gates", T0 + 1000);
    s.started("wf_0a1b2c3d-001", "w1", "core suite", T0 + 2000, 100_000);
    s.started("wf_0a1b2c3d-001", "w2", "browser suite", T0 + 2000, 200_000);
    s.started("wf_0a1b2c3d-001", "w3", "review", T0 + 3000, 1_000);
    s.answered("wf_0a1b2c3d-001", "w1");
    s.failed("wf_0a1b2c3d-001", "w2");
    // The launch's result names its task (what the end's notification names).
    s.append({ type: "user", uuid: "l1", timestamp: iso(T0 + 1000), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_w", content: "launched" }] },
      toolUseResult: { status: "async_launched", taskId: "wtask1", runId: "wf_0a1b2c3d-001", workflowName: "made-up-gates", summary: "made up" } });
    const w = new BackgroundWatch(s.file, T0);
    const t = w.read(T0 + 642_000)!.tasks[0]!;
    const per = 1000 + 2000 + 500;
    assert.deepEqual(t, {
      id: "wf_0a1b2c3d-001", kind: "workflow", name: "made-up-gates", title: null, activity: "review", worktree: null, state: "running",
      startedAt: T0 + 1000, endedAt: null, done: 1, failed: 1, total: 3, tokens: 100_000 + 200_000 + 1_000 + 3 * per,
    });
    s.answered("wf_0a1b2c3d-001", "w3");
    s.notify("wtask1", "killed");
    const end = w.read(T0 + 650_000)!.tasks[0]!;
    assert.deepEqual([end.state, end.done, end.total, end.activity], ["stopped", 2, 3, null]);
    assert.ok(!JSON.stringify(end).includes(SECRET), "a result row's answer is never read out");
    // Ended by its end file alone (no notification yet): done.
    s.run("wf_0a1b2c3d-002", "second", T0 + 700_000);
    s.started("wf_0a1b2c3d-002", "x1", "only", T0 + 700_000, 10);
    assert.equal(w.read(T0 + 701_000)!.tasks.find((x) => x.id === "wf_0a1b2c3d-002")!.state, "running");
    s.answered("wf_0a1b2c3d-002", "x1");
    s.ended("wf_0a1b2c3d-002", "wtask2", T0 + 702_000);
    assert.equal(w.read(T0 + 702_000)!.tasks.find((x) => x.id === "wf_0a1b2c3d-002")!.state, "done");
  } finally {
    s.done();
  }
});

test("shells and monitors are counted while they run; a notification, a TaskStop or a monitor's timeout ends one", () => {
  const s = session();
  try {
    const result = (id: string, tur: Rec, at = T0 + 1000) => s.append({ type: "user", uuid: `r${id}`, timestamp: iso(at), message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] }, toolUseResult: tur });
    result("t1", { stdout: "", stderr: "", interrupted: false, backgroundTaskId: "b1" });
    result("t2", { stdout: "", stderr: "", interrupted: false, backgroundTaskId: "b2" });
    result("t3", { taskId: "m1", timeoutMs: 60_000, persistent: false });
    result("t4", { taskId: "m2", timeoutMs: 60_000, persistent: true });
    result("t5", { stdout: "", backgroundTaskId: "b0" }, T0 - 600_000); // an earlier process's
    const w = new BackgroundWatch(s.file, T0);
    assert.deepEqual(((b) => [b.shells, b.monitors])(w.read(T0 + 2000)!), [2, 2]);
    s.notify("b1", "completed", "user");
    result("t6", { task_id: "b2", task_type: "local_bash", message: "stopped", command: "sleep 99" });
    const b = w.read(T0 + 120_000)!;
    assert.deepEqual([b.shells, b.monitors, b.tasks.length], [0, 1, 0]);
    s.notify("m2", "completed");
    assert.equal(w.read(T0 + 121_000), null, "nothing left: null");
  } finally {
    s.done();
  }
});

test("Code Mode: work a REPL script started leaves the same files, and its ends come through the queue", () => {
  const s = session();
  try {
    // No launch record in the transcript at all: the files alone.
    s.agent("c1", { description: "from a script", enclosingToolUseId: "toolu_repl" }, T0 + 1000, [{ name: "Grep", input: { pattern: "made-up" }, tokens: 1 }]);
    s.run("wf_0a1b2c3d-009", "script-run", T0 + 1000);
    s.started("wf_0a1b2c3d-009", "c2", "phase one", T0 + 1000, 1);
    s.append({ type: "queue-operation", operation: "enqueue", timestamp: iso(T0), content: '<event kind="repl-eval">made up</event>' });
    const w = new BackgroundWatch(s.file, T0);
    assert.deepEqual(w.read(T0 + 2000)!.tasks.map((t) => [t.kind, t.name, t.activity]), [["workflow", "script-run", "phase one"], ["agent", "general-purpose", "Grep · made-up"]]);
    s.notify("c1", "completed");
    assert.equal(w.read(T0 + 3000)!.tasks.find((t) => t.id === "c1")!.state, "done");
  } finally {
    s.done();
  }
});

test("the poller reports a change of what shows, not of the time it was read", async () => {
  const s = session();
  try {
    const got: unknown[] = [];
    const p = new BackgroundPoller((b) => got.push(b), 60_000);
    s.agent("a1", { description: "one" }, Date.now(), [{ name: "Bash", input: { command: "true" }, tokens: 100 }]);
    p.follow(s.file, Date.now() - 1000);
    p.look();
    p.look();
    assert.equal(got.length, 1);
    s.agent("a1", { description: "one" }, Date.now(), [{ name: "Bash", input: { command: "true" }, tokens: 100 }, { name: "Read", input: { file_path: "/x" }, tokens: 200 }]);
    p.look();
    assert.equal(got.length, 2);
    p.stop();
    assert.equal(got.at(-1), null, "stopped: nothing runs");
  } finally {
    s.done();
  }
});

test("a tool call's activity and a call's tokens, as the TUI counts them", () => {
  assert.equal(activityOf("Bash", { command: "a\nb" }), "Bash · a");
  assert.equal(activityOf("Edit", { file_path: "/x/y.ts" }), "Edit · /x/y.ts");
  assert.equal(activityOf("StructuredOutput", { answer: SECRET }), null);
  assert.equal(activityOf("TodoWrite", {}), "TodoWrite");
  assert.equal(activityOf("Bash", { command: "x".repeat(400) })!.length, "Bash · ".length + 160);
  assert.equal(usageTokens({ input_tokens: 1, cache_creation_input_tokens: 2, cache_read_input_tokens: 3, output_tokens: 4 }), 10);
  assert.equal(usageTokens(null), null);
});

test("the strip's words: the TUI's times and token counts, the footer's heading, each row", () => {
  assert.deepEqual([bgElapsed(45_000), bgElapsed(642_000), bgElapsed(3_720_000), bgElapsed(183_600_000)], ["45s", "10m42s", "1h02m", "2d03h"]);
  assert.deepEqual([bgTokens(950), bgTokens(303_000), bgTokens(1_234_567), bgTokens(0), bgTokens(null)], ["950", "303.0k", "1.2m", null, null]);
  const b = {
    at: T0 + 642_000, shells: 1, monitors: 0, tasks: [
      { id: "w", kind: "workflow", name: "made-up-gates", title: null, activity: "review", worktree: null, state: "running", startedAt: T0, endedAt: null, done: 0, failed: 0, total: 1, tokens: 303_000 },
      { id: "a", kind: "agent", name: "general-purpose", title: "Check things", activity: "Bash · npm test", worktree: "agent-a", state: "running", startedAt: T0 + 600_000, endedAt: null, done: null, failed: null, total: null, tokens: null },
      { id: "z", kind: "agent", name: "Explore", title: "Look", activity: "Read · x", worktree: null, state: "failed", startedAt: T0, endedAt: T0 + 30_000, done: null, failed: null, total: null, tokens: 1500 },
    ],
  };
  assert.equal(bgSummary(b), "2 background tasks · 1 shell");
  assert.equal(bgSummary({ ...b, tasks: [b.tasks[1]] }), "1 background agent · 1 shell");
  assert.equal(bgSummary({ ...b, shells: 0, tasks: [b.tasks[2]] }), "1 background task ended");
  const rows = bgRows(b, b.at);
  assert.deepEqual(rows.map((r: any) => r.meta), ["0/1 · 10m42s · ↓ 303.0k tokens", "42s", "failed · 30s · ↓ 1.5k tokens"]);
  assert.deepEqual(rows.map((r: any) => [r.title, r.activity, r.worktree, r.progress]), [["", "review", null, 0], ["Check things", "Bash · npm test", "agent-a", null], ["Look", "", null, null]]);
  assert.equal(bgTicking(b), true);
  assert.equal(bgTicking({ ...b, tasks: [b.tasks[2]] }), false);
});

test("workflow detail exposes cached phase, running tool activity and startedAt without leaking results, and reports failed/stopped states accurately", () => {
  const s = session();
  try {
    s.run("wf_detail_1", "ship-check", T0 + 1000);
    s.started("wf_detail_1", "a1", "core", T0 + 2000, 50_000);
    s.started("wf_detail_1", "a2", "lint", T0 + 3000, 20_000);
    s.answered("wf_detail_1", "a1");
    s.append({ type: "user", uuid: "ld1", timestamp: iso(T0 + 1000), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_d1", content: "launched" }] },
      toolUseResult: { status: "async_launched", taskId: "wtask_d1", runId: "wf_detail_1", workflowName: "ship-check", summary: "made up" } });

    const w = new BackgroundWatch(s.file, T0);
    assert.ok(w.read(T0 + 10_000));
    const live = w.detail("wf_detail_1")!;
    assert.equal(live.kind, "workflow");
    assert.equal(live.state, "running");
    assert.equal(live.title, "ship-check");
    assert.deepEqual(live.agents, [
      { label: "core", state: "done", phase: "Phase" },
      { label: "lint", state: "running", phase: "Phase", activity: "Bash · Run lint", startedAt: T0 + 3000 },
    ]);
    assert.ok(!JSON.stringify(live).includes(SECRET), "workflow detail never exposes raw answers");

    // Failed run reports state "failed" in detail() rather than hardcoding "done".
    s.run("wf_detail_2", "broken-run", T0 + 4000);
    s.started("wf_detail_2", "b1", "only", T0 + 4500, 1000);
    assert.ok(w.read(T0 + 12_000));
    s.failed("wf_detail_2", "b1");
    s.ended("wf_detail_2", "wtask_d2", T0 + 13_000);
    assert.ok(w.read(T0 + 13_000));
    assert.equal(w.detail("wf_detail_2")!.state, "failed");

    // Stopped/killed run reports state "stopped" and strips live activity/startedAt from unfinished journal agents.
    s.notify("wtask_d1", "killed");
    assert.ok(w.read(T0 + 14_000));
    const stopped = w.detail("wf_detail_1")!;
    assert.equal(stopped.state, "stopped");
    assert.deepEqual(stopped.agents, [
      { label: "core", state: "done", phase: "Phase" },
      { label: "lint", state: "stopped", phase: "Phase" },
    ]);
  } finally {
    s.done();
  }
});

test("bgBarSegments, bgFoldedRollup, bgStripWidth, bgRowLayout, bgPruneNameWidths, and bgDetailCopyText handle edge cases", () => {
  // Bar segments clamp finite counts, floor fractional totals before checking >0, and reject null/zero totals.
  assert.equal(bgBarSegments(0, 0, 0), null);
  assert.equal(bgBarSegments(0, 0, 0.5), null);
  assert.equal(bgBarSegments(1, 0, null), null);
  assert.equal(bgBarSegments(1, 0, NaN), null);
  const fracRow = bgRows({ at: T0 + 1000, shells: 0, monitors: 0, tasks: [{ id: "wf0", kind: "workflow", name: "frac", title: null, activity: null, worktree: null, state: "running", startedAt: T0, endedAt: null, done: 0, failed: 0, total: 0.5, tokens: null }] }, T0 + 1000)[0];
  assert.equal(fracRow.total, null);
  assert.equal(fracRow.ratio, null);
  assert.equal(fracRow.progress, null);
  assert.equal(bgFoldedRollup({ at: T0 + 1000, shells: 0, monitors: 0, tasks: [{ id: "wf0", kind: "workflow", name: "frac", title: null, activity: null, worktree: null, state: "running", startedAt: T0, endedAt: null, done: 0, failed: 0, total: 0.5, tokens: null }] }), null);
  assert.deepEqual(bgBarSegments(4, 0, 5, 48), { doneW: 38, failedW: 0, done: 4, failed: 0, total: 5 });
  assert.deepEqual(bgBarSegments(2, 1, 5, 48), { doneW: 19, failedW: 10, done: 2, failed: 1, total: 5 });
  assert.deepEqual(bgBarSegments(0, 1, 1, 48), { doneW: 0, failedW: 48, done: 0, failed: 1, total: 1 });
  assert.deepEqual(bgBarSegments(4, 9, 5, 48), { doneW: 38, failedW: 10, done: 4, failed: 1, total: 5 });
  assert.deepEqual(bgBarSegments(-2, -1, 5, 48), { doneW: 0, failedW: 0, done: 0, failed: 0, total: 5 });

  // Strip width matches main.js pad() choice (checked before zoom division) across the 600px threshold.
  assert.equal(bgStripWidth({ width: 660, pad: () => 24 }, 1.5), 392);
  assert.equal(bgStripWidth({ width: 660 }, 1.5), 392);
  assert.equal(bgStripWidth({ width: 540, pad: () => 12 }, 1.5), 336);
  assert.equal(bgStripWidth({ width: 1500, pad: () => 24 }, 1.5), 752);
  assert.equal(bgStripWidth({ width: 0 }, 1.5), 0);

  // bgNameMaxWidth scales without an unsafe floor.
  assert.equal(bgNameMaxWidth(0), BG_NAME_MAX);
  assert.equal(bgNameMaxWidth(752), BG_NAME_MAX);
  assert.equal(bgNameMaxWidth(392), 109);
  assert.equal(bgNameMaxWidth(100), 28);

  const mkWf = (id: string, name: string, done: number, total: number, failed = 0, tokens: number | null = null, state = "running") => ({
    id, kind: "workflow", name, title: null, activity: "step", worktree: null, state,
    startedAt: T0, endedAt: state === "running" ? null : T0 + 5000, done, failed, total, tokens,
  });
  const mkAgent = (id: string, name: string, title: string, tokens: number | null = null) => ({
    id, kind: "agent", name, title, activity: "Bash · test", worktree: null, state: "running",
    startedAt: T0, endedAt: null, done: null, failed: null, total: null, tokens,
  });

  // Folded rollup: sums running workflows + failures + known tokens; omits ambiguous ratio when any running workflow lacks total.
  assert.deepEqual(
    bgFoldedRollup({
      at: T0 + 5000, shells: 0, monitors: 0,
      tasks: [mkWf("w1", "a", 4, 5, 1, 1_000_000), mkWf("w2", "b", 1, 2, 0, 186_700), mkWf("w3", "c", 0, 1, 0, null)],
    }),
    { ratio: "5/8", failed: 1, tokens: "↓ 1.2m" },
  );
  assert.deepEqual(
    bgFoldedRollup({
      at: T0 + 5000, shells: 0, monitors: 0,
      tasks: [mkWf("w1", "a", 1, 2, 0, 50_000), mkWf("w2", "b", 0, 0, 0, null)],
    }),
    { ratio: null, failed: 0, tokens: "↓ 50.0k" },
  );
  assert.equal(bgFoldedRollup({ at: T0 + 5000, shells: 0, monitors: 0, tasks: [mkWf("w1", "a", 1, 1, 0, 50_000, "done")] }), null);

  // Responsive layout breakpoints at 752 / 460 / 392 / 336 / 290 / 250 / 200 px.
  const stacked = bgRows({
    at: T0 + 1000, shells: 0, monitors: 0,
    tasks: [
      mkWf("w1", "next-level-world", 4, 5, 0, 1_000_000),
      mkWf("w2", "next-level-port-world", 1, 2, 1, 186_700),
      mkWf("w3", "next-level-hud-build", 0, 1, 0, null),
      mkAgent("a1", "an-unrelated-agent-name-that-is-much-longer", "work"),
    ],
  }, T0 + 1000);
  const measured = new Map<string, number>([
    ["next-level-world", 89.7],
    ["next-level-port-world", 117.0],
    ["next-level-hud-build", 111.0],
  ]);
  const l752 = bgRowLayout(stacked, { stripW: 752, nameWidths: measured });
  assert.equal(l752.maxNameW, 180);
  assert.equal(l752.nameColW, 118);
  assert.equal(l752.showTokens, true);
  assert.equal(l752.showActivity, true);
  assert.equal(l752.showElapsed, true);
  assert.equal(l752.showBar, true);
  assert.equal(l752.ratioW, bgRatioWidth(stacked));

  const l392 = bgRowLayout(stacked, { stripW: 392, nameWidths: measured });
  assert.equal(l392.maxNameW, 109);
  assert.equal(l392.nameColW, 109);
  assert.equal(l392.showTokens, false);
  assert.equal(l392.showActivity, true);
  assert.equal(l392.showBar, true);

  const l336 = bgRowLayout(stacked, { stripW: 336, nameWidths: measured });
  assert.equal(l336.showTokens, false);
  assert.equal(l336.showActivity, false);
  assert.equal(l336.showElapsed, true);
  assert.equal(l336.showBar, true);
  assert.ok(l336.nameColW === 118, "when activity is hidden at 336px, full 118px name fits without overflow");

  const l200 = bgRowLayout(stacked, { stripW: 200, nameWidths: measured });
  assert.equal(l200.showTokens, false);
  assert.equal(l200.showActivity, false);
  assert.equal(l200.showElapsed, false);
  assert.equal(l200.showBar, false);
  assert.ok(12 + 7 + l200.maxNameW + 7 + l200.ratioW + 7 <= 200 - 26, "200px row budget fits inside stripW - 26");

  // At 340px with failed + stopped workflow rows, redundant state text drops before failure text so row never overflows.
  const tightFailed = bgRows({
    at: T0 + 5000, shells: 0, monitors: 0,
    tasks: [
      mkWf("w1", "next-level-world", 1, 3, 1, null, "stopped"),
      mkWf("w2", "next-level-hud", 1, 3, 0, null, "running"),
    ],
  }, T0 + 5000);
  const l340 = bgRowLayout(tightFailed, { stripW: 340, nameWidths: new Map([["next-level-world", 95], ["next-level-hud", 90]]) });
  assert.equal(l340.showStateText, false, "redundant state text drops at tight 340px width");
  assert.equal(l340.showFailedText, false, "failure text also drops when 340px cannot fit it alongside activity, falling back to red ratio");

  // Lone workflow, workflow+agent, and zero-total pairs do not reserve a shared column.
  const lone = bgRows({ at: T0 + 1000, shells: 0, monitors: 0, tasks: [mkWf("w1", "next-level-world", 1, 2)] }, T0 + 1000);
  assert.equal(bgProgressNameWidth(lone), null);
  const oneWithAgent = bgRows({ at: T0 + 1000, shells: 0, monitors: 0, tasks: [mkWf("w1", "next-level-world", 1, 2), mkAgent("a1", "very-long-agent-type-name", "work")] }, T0 + 1000);
  assert.equal(bgProgressNameWidth(oneWithAgent), null);
  assert.equal(bgAlignsProgressRow(oneWithAgent[0]), true);
  assert.equal(bgAlignsProgressRow(oneWithAgent[1]), false);
  const noBars = bgRows({ at: T0 + 1000, shells: 0, monitors: 0, tasks: [mkWf("w1", "alpha", 0, 0), mkWf("w2", "beta", 0, 0)] }, T0 + 1000);
  assert.equal(bgProgressNameWidth(noBars), null);

  // Pruning 65+ past names never evicts currently visible widest workflow.
  const bigCache = new Map<string, number>();
  bigCache.set("next-level-port-world", 154);
  for (let i = 0; i < 70; i++) bigCache.set(`old-wf-${i}`, 80);
  bgPruneNameWidths(bigCache, stacked, 64);
  assert.equal(bigCache.size, 64);
  assert.equal(bigCache.get("next-level-port-world"), 154);

  // CJK labels estimate wider than ASCII and respect cap.
  const cjk = bgRows({
    at: T0 + 1000, shells: 0, monitors: 0,
    tasks: [mkWf("c1", "构建", 1, 2), mkWf("c2", "构建与集成验证工作流", 0, 2)],
  }, T0 + 1000);
  const cjkEst = bgProgressNameWidth(cjk)!;
  assert.ok(cjkEst >= 100 && cjkEst <= BG_NAME_MAX);

  // Detail lines & Copy text formatting (including optional fields from newer hosts and omission on older hosts).
  const wfDetail = {
    id: "w1", kind: "workflow", state: "running",
    agents: [
      { label: "core", state: "done", phase: "Build" },
      { label: "lint", state: "running", phase: "Verify", activity: "Bash · npm run lint", startedAt: T0 },
    ],
  };
  const dLines = bgDetailLines(wfDetail, 12, T0 + 65_000);
  assert.deepEqual(dLines, [
    { kind: "done", text: "core", phase: "Build" },
    { kind: "running", text: "lint", phase: "Verify", activity: "Bash · npm run lint", elapsed: "1m05s" },
  ]);
  assert.equal(
    bgDetailCopyText(wfDetail, T0 + 65_000),
    "[done] Build · core\n[running] Verify · lint — Bash · npm run lint — 1m05s",
  );
  // Ended parent workflow suppresses live activity/elapsed and [running] even if older host left an agent "running".
  const stoppedWfDetail = { ...wfDetail, state: "stopped" };
  assert.deepEqual(bgDetailLines(stoppedWfDetail, 12, T0 + 65_000), [
    { kind: "done", text: "core", phase: "Build" },
    { kind: "stopped", text: "lint", phase: "Verify" },
  ]);
  assert.equal(bgDetailCopyText(stoppedWfDetail, T0 + 65_000), "[done] Build · core\n[stopped] Verify · lint");

  // OMP workflow fallback: empty agents[] falls back to populated steps or output for both display and Copy.
  const ompSteps = { id: "o1", kind: "workflow", state: "running", agents: [], steps: [{ kind: "text", text: "building target" }], output: "raw line\n" };
  assert.deepEqual(bgDetailLines(ompSteps, 12), [{ kind: "text", text: "building target" }]);
  assert.equal(bgDetailCanCopy(ompSteps), true);
  assert.equal(bgDetailCopyText(ompSteps), "building target");
  const ompOut = { id: "o2", kind: "workflow", state: "running", agents: [], steps: [], output: "out1\nout2\n" };
  assert.deepEqual(bgDetailLines(ompOut, 12), [{ kind: "output", text: "out1" }, { kind: "output", text: "out2" }]);
  assert.equal(bgDetailCanCopy(ompOut), true);
  assert.equal(bgDetailCopyText(ompOut), "out1\nout2");
  assert.equal(bgDetailCanCopy({ id: "o3", kind: "workflow", state: "running", agents: [], steps: [], output: "" }), false);

  assert.equal(bgDetailCopyText({ kind: "shell", title: "make test", output: "ok\n" }), "$ make test\nok");
  assert.equal(bgDetailCanCopy({ kind: "shell", title: "make test", output: "" }), true);
  assert.equal(bgDetailCanCopy({ kind: "shell", title: "", output: "\n\n\n" }), false);
  assert.equal(bgDetailCanCopy({ error: "It has ended" }), false);
  assert.equal(bgDetailCopyText({ error: "It has ended" }), "");
});

function makeBgChromeHarness(initialZoom = 1) {
  const gpuiKitSrc = `
    export class View {}
    function node(tag) {
      const n = { tag, kids: [], calls: [], handlers: {}, idVal: null, texts: [] };
      const p = new Proxy(n, {
        get(t, prop) {
          if (prop in t) return t[prop];
          if (prop === "id") return (v) => { t.idVal = v; t.calls.push(["id", [v]]); return p; };
          if (prop === "child") return (c) => {
            if (typeof c === "string" || typeof c === "number") t.texts.push(String(c));
            else if (c != null) t.kids.push(c);
            return p;
          };
          if (prop === "children") return (cs) => {
            for (const c of cs ?? []) {
              if (typeof c === "string" || typeof c === "number") t.texts.push(String(c));
              else if (c != null) t.kids.push(c);
            }
            return p;
          };
          if (prop === "when") return (on, fn) => (on ? fn(p) : p);
          if (prop === "hover") return (fn) => { fn(node("hover")); t.calls.push(["hover", []]); return p; };
          if (typeof prop === "string" && prop.startsWith("on_")) return (...a) => { t.handlers[prop] = a.at(-1); t.calls.push([prop, a]); return p; };
          return (...a) => { t.calls.push([prop, a]); return p; };
        },
      });
      return p;
    }
    export const div = () => node("div");
    export const image = () => node("image");
    export const svg = () => node("svg");
  `;
  const gpuiBaseSrc = `
    import { div } from "gpui-kit";
    export const v_flex = () => div();
    export const h_flex = () => div();
    export const Popover = { new: () => div() };
    export const Scrollbar = {
      horizontal: (id) => { const n = div(); n.calls.push(["Scrollbar.horizontal", [id]]); return n; },
      vertical: (id) => { const n = div(); n.calls.push(["Scrollbar.vertical", [id]]); return n; },
    };
    export const TextView = { markdown: (...a) => { const n = div(); n.calls.push(["TextView.markdown", a]); return n; } };
  `;
  const herdrSrc = `
    export const appHome = () => "/tmp/herdr-test-home";
    export const readTextFile = async () => null;
    export const settings = () => ({ zoom: globalThis.__TEST_BG_ZOOM__ ?? 1 });
    export const theme = () => ({
      foreground: "#ffffff", muted: "#aaaaaa", dim: "#777777", border: "#333333",
      background: "#111111", surface: "#181818", raised: "#202020", hover: "#2a2a2a",
      accent: "#88aaff", ansi1: "#ff5555", ansi2: "#55ff55", ansi4: "#5599ff",
      blocked: "#ffaa00", working: "#88aaff",
    });
  `;
  (globalThis as any).__TEST_BG_ZOOM__ = initialZoom;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "gpui-kit" || specifier === "gpui-base" || specifier === "herdr") {
        return { url: "bg-mock:" + specifier, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "bg-mock:gpui-kit") return { format: "module", source: gpuiKitSrc, shortCircuit: true };
      if (url === "bg-mock:gpui-base") return { format: "module", source: gpuiBaseSrc, shortCircuit: true };
      if (url === "bg-mock:herdr") return { format: "module", source: herdrSrc, shortCircuit: true };
      return nextLoad(url, context);
    },
  });
  return {
    setZoom(z: number) { (globalThis as any).__TEST_BG_ZOOM__ = z; },
    deregister() {
      hooks.deregister();
      delete (globalThis as any).__TEST_BG_ZOOM__;
    },
  };
}

function findById(root: any, id: string): any {
  if (!root || typeof root !== "object") return null;
  if (root.idVal === id) return root;
  for (const k of root.kids ?? []) {
    const hit = findById(k, id);
    if (hit) return hit;
  }
  return null;
}

function findNodes(root: any, pred: (n: any) => boolean, out: any[] = []): any[] {
  if (!root || typeof root !== "object") return out;
  if (pred(root)) out.push(root);
  for (const k of root.kids ?? []) findNodes(k, pred, out);
  return out;
}

function callArg(node: any, name: string): any {
  const hit = (node?.calls ?? []).find((c: any[]) => c[0] === name);
  return hit ? hit[1][0] : undefined;
}

function collectText(node: any): string {
  if (!node || typeof node !== "object") return "";
  return [...(node.texts ?? []), ...(node.kids ?? []).map(collectText)].join(" ").trim();
}

test("chrome.js backgroundStrip aligns bars/ratios/stats, coalesces notifies, handles zoom/rename/fold/detail/scrollbar/Codex", async () => {
  const h = makeBgChromeHarness(1.5);
  try {
    const mod: any = await import(new URL("../../herdr-app/mods/chat/chrome.js", import.meta.url).href + `?t=${Date.now()}bg`);
    const { backgroundStrip } = mod;
    const t = {
      foreground: "#ffffff", muted: "#aaaaaa", dim: "#777777", border: "#333333",
      background: "#111111", surface: "#181818", raised: "#202020", hover: "#2a2a2a",
      accent: "#3b82f6", ansi1: "#ff5555", ansi2: "#55ff55", ansi4: "#5599ff",
      blocked: "#ffaa00", working: "#88aaff",
    };
    const controls: string[] = [];
    const v: any = {
      width: 1500, // 1000 logical px at 1.5x zoom -> stripW 752
      pad() { return this.width && this.width < 600 ? 12 : 24; },
      bgClosed: false,
      bgOpenId: null,
      bgDetail: null,
      copiedAt: new Map(),
      providerId: () => "claude",
      store: { working: () => true },
      control: (what: string) => controls.push(what),
    };
    const s = {
      background: {
        at: T0 + 59_000, shells: 0, monitors: 0,
        tasks: [
          { id: "w1", kind: "workflow", name: "next-level-world", title: null, activity: "composite tuning", worktree: null, state: "running", startedAt: T0, endedAt: null, done: 4, failed: 0, total: 5, tokens: 1_000_000 },
          { id: "w2", kind: "workflow", name: "next-level-port-world", title: null, activity: "port: Board", worktree: null, state: "running", startedAt: T0 + 1000, endedAt: null, done: 1, failed: 1, total: 3, tokens: 186_700 },
          { id: "w3", kind: "workflow", name: "next-level-hud-build", title: null, activity: "kit", worktree: null, state: "running", startedAt: T0 + 2000, endedAt: null, done: 0, failed: 0, total: 1, tokens: null },
          { id: "a1", kind: "agent", name: "Explore", title: "Inspect layout", activity: "Read · chrome.js", worktree: null, state: "running", startedAt: T0 + 3000, endedAt: null, done: null, failed: null, total: null, tokens: null },
        ],
      },
    };

    // Frame 1: aligned name column, stacked done+failed segments, paired ratio, aligned elapsed/tokens slots, paired Scrollbar.vertical.
    const tree1 = backgroundStrip(v, s, t);
    const cols1 = ["w1", "w2", "w3"].map((id) => callArg(findById(tree1, `bg-name-col-${id}`), "w"));
    assert.equal(cols1[0], cols1[1]);
    assert.equal(cols1[1], cols1[2]);
    assert.equal(findById(tree1, "bg-name-col-a1"), null, "agent row stays outside workflow name column");
    assert.equal(callArg(findById(tree1, "bg-bar-done-w2"), "w"), 16);
    assert.equal(callArg(findById(tree1, "bg-bar-failed-w2"), "w"), 16);
    assert.equal(collectText(findById(tree1, "bg-failed-w2")), "1 failed");
    assert.equal(collectText(findById(tree1, "bg-ratio-w2")), "1/3");
    assert.equal(callArg(findById(tree1, "bg-elapsed-w1"), "w"), BG_ELAPSED_W);
    assert.equal(callArg(findById(tree1, "bg-tokens-w3"), "w"), BG_TOKENS_W, "blank token slot reserves column when sibling has tokens");
    assert.equal(collectText(findById(tree1, "bg-tokens-w3")), "");
    assert.ok(findNodes(tree1, (n) => callArg(n, "Scrollbar.vertical") === "bg-rows").length === 1);

    // Coalesced single notify even when multiple rows report wider/tighter sizes in the same layout pass.
    let notifies = 0;
    const cx = { notify: () => { notifies++; } };
    const lbl1 = findById(tree1, "bg-name:w1:next-level-world");
    const lbl2 = findById(tree1, "bg-name:w2:next-level-port-world");
    const lbl3 = findById(tree1, "bg-name:w3:next-level-hud-build");
    lbl1.handlers.on_size_change({ width: 89.7 * 1.5, height: 18 * 1.5 }, cx);
    lbl2.handlers.on_size_change({ width: 117.0 * 1.5, height: 18 * 1.5 }, cx);
    lbl3.handlers.on_size_change({ width: 128.0 * 1.5, height: 18 * 1.5 }, cx);
    assert.equal(notifies, 1, "multiple width changes in one pass coalesce into a single notify");
    assert.equal(v.bgNameWidths.get("next-level-hud-build"), 128.0, "trailing rows still record their widths while notify is pending");

    // Frame 2 picks up ALL recorded widths at once (129) and settles with 0 further notifies; stale frame-1 callbacks are ignored.
    const tree2 = backgroundStrip(v, s, t);
    assert.deepEqual(["w1", "w2", "w3"].map((id) => callArg(findById(tree2, `bg-name-col-${id}`), "w")), [129, 129, 129]);
    lbl2.handlers.on_size_change({ width: 170 * 1.5, height: 18 * 1.5 }, cx);
    assert.equal(notifies, 1, "obsolete frame-1 callback is ignored");
    findById(tree2, "bg-name:w1:next-level-world").handlers.on_size_change({ width: 89.7 * 1.5, height: 18 * 1.5 }, cx);
    findById(tree2, "bg-name:w2:next-level-port-world").handlers.on_size_change({ width: 117.0 * 1.5, height: 18 * 1.5 }, cx);
    findById(tree2, "bg-name:w3:next-level-hud-build").handlers.on_size_change({ width: 128.0 * 1.5, height: 18 * 1.5 }, cx);
    assert.equal(notifies, 1, "settled measurements trigger no extra redraws");

    // Stable 59s -> 1m00s tick keeps identical column widths.
    const tickTree = backgroundStrip(v, { background: { ...s.background, at: T0 + 60_000 } }, t);
    assert.equal(callArg(findById(tickTree, "bg-elapsed-w1"), "w"), BG_ELAPSED_W);
    assert.equal(collectText(findById(tickTree, "bg-elapsed-w1")), "1m00s");

    // Rename under the same task id creates a new element id so GPUI re-measures.
    const renamed = { background: { ...s.background, tasks: s.background.tasks.map((x) => (x.id === "w3" ? { ...x, name: "next-level-hud-v2" } : x)) } };
    const renamedTree = backgroundStrip(v, renamed, t);
    assert.ok(findById(renamedTree, "bg-name:w3:next-level-hud-v2"));
    assert.equal(findById(renamedTree, "bg-name:w3:next-level-hud-build"), null);

    // 660px at 1.5x zoom uses pad()=24 -> stripW=392 -> maxNameW=109, tokens hidden, activity shown; widening restores 129.
    v.width = 660;
    const tree660 = backgroundStrip(v, s, t);
    assert.deepEqual(["w1", "w2", "w3"].map((id) => callArg(findById(tree660, `bg-name-col-${id}`), "w")), [109, 109, 109]);
    assert.equal(findById(tree660, "bg-tokens-w1"), null);
    findById(tree660, "bg-name:w3:next-level-hud-build").handlers.on_size_change({ width: 109 * 1.5, height: 18 * 1.5 }, cx);
    v.width = 1500;
    const treeRestored = backgroundStrip(v, s, t);
    assert.deepEqual(["w1", "w2", "w3"].map((id) => callArg(findById(treeRestored, `bg-name-col-${id}`), "w")), [129, 129, 129]);

    // Ultra-narrow 200px logical (width=300 at 1.5x zoom, pad=12 -> stripW=176): drops bar & elapsed, tints ratio red for failed,
    // keeps name+ratio (with truncate), gives untitled shells a text fallback, and uses compact icon actions + capped command in detail.
    v.width = 300;
    const treeTiny = backgroundStrip(v, s, t);
    assert.equal(findById(treeTiny, "bg-bar-w2"), null);
    assert.equal(findById(treeTiny, "bg-elapsed-w2"), null);
    assert.equal(findById(treeTiny, "bg-failed-w2"), null);
    assert.equal(callArg(findById(treeTiny, "bg-ratio-w2"), "text_color"), t.ansi1);
    assert.ok(findById(treeTiny, "bg-ratio-w2").calls.some((c: any[]) => c[0] === "truncate"), "long ratios never wrap");

    // Untitled shell falls back to activity/name at <340px so it never renders bare icons.
    const untitledShell = {
      background: {
        at: T0 + 5000, shells: 1, monitors: 0,
        tasks: [{ id: "sh1", kind: "shell", name: "shell", title: null, activity: "linking app", worktree: null, state: "running", startedAt: T0, endedAt: null, done: null, failed: null, total: null, tokens: null }],
      },
    };
    v.bgOpenId = "sh1";
    v.bgDetail = { id: "sh1", kind: "shell", state: "running", title: "line1\nline2\nline3\nline4\nline5", output: "ok\n", cut: true, outputFile: "/tmp/out", stoppable: true };
    const tinyShellTree = backgroundStrip(v, untitledShell, t);
    assert.equal(collectText(findById(tinyShellTree, "bg-title-sh1")), "linking app");
    assert.equal(callArg(findById(tinyShellTree, "bg-cmd-sh1"), "max_h"), 68, "multiline detail command is height-capped");
    assert.equal(callArg(findById(tinyShellTree, "bg-stop-sh1"), "w"), 24, "narrow detail uses compact icon actions");
    assert.equal(callArg(findById(tinyShellTree, "bg-copy-sh1"), "w"), 24);
    assert.equal(callArg(findById(tinyShellTree, "bg-file-sh1"), "w"), 24);
    assert.equal(callArg(findById(tinyShellTree, "bg-close-sh1"), "w"), 24);

    // Folded header below 250px preserves a compact failure cue (`· 1!`) while omitting ratio & tokens.
    v.bgClosed = true;
    const tinyFolded = backgroundStrip(v, s, t);
    assert.equal(findById(tinyFolded, "bg-rollup-ratio"), null);
    assert.equal(findById(tinyFolded, "bg-rollup-tokens"), null);
    assert.equal(collectText(findById(tinyFolded, "bg-rollup-failed")), "· 1!");

    // Folding invalidates previous frame's layout callbacks.
    const prevNotifiesBeforeFoldCb = notifies;
    lbl2.handlers.on_size_change({ width: 175 * 1.5, height: 18 * 1.5 }, cx);
    assert.equal(notifies, prevNotifiesBeforeFoldCb, "folded render invalidates prior on_size_change callbacks");

    // Open detail at normal width renders phase/activity/elapsed and Copy action; folding skips building hidden rows/detail and shows rollup.
    v.bgClosed = false;
    v.width = 1500;
    v.bgOpenId = "w2";
    v.bgDetail = {
      id: "w2", kind: "workflow", state: "running",
      agents: [{ label: "Board", state: "running", phase: "Port", activity: "Edit · board.ts", startedAt: T0 + 10_000 }],
    };
    const openTree = backgroundStrip(v, s, t);
    const agentLine = collectText(findById(openTree, "bgl-0"));
    assert.ok(agentLine.includes("Port") && agentLine.includes("Board") && agentLine.includes("Edit · board.ts"));
    const copyBtn = findById(openTree, "bg-copy-w2");
    assert.ok(copyBtn);
    copyBtn.handlers.on_click({}, cx);
    assert.equal(controls.at(-1), "bg:copy:w2");

    v.bgClosed = true;
    const foldedTree = backgroundStrip(v, s, t);
    assert.equal(findById(foldedTree, "bg-rows"), null, "folded strip skips hidden rows and detail");
    assert.equal(findById(foldedTree, "bg-open-w2"), null);
    assert.equal(collectText(findById(foldedTree, "bg-rollup-ratio")), "· 5/9");
    assert.equal(collectText(findById(foldedTree, "bg-rollup-failed")), "· 1 failed");
    assert.equal(collectText(findById(foldedTree, "bg-rollup-tokens")), "· ↓ 1.2m");

    // O(1) measurement cost on 100 capped labels (not O(N^2) Map.get calls) with 0 notifies.
    v.bgClosed = false;
    v.bgOpenId = null;
    v.bgNameWidths = new Map();
    const manyTasks = Array.from({ length: 100 }, (_, i) => ({
      id: `m${i}`, kind: "workflow", name: `very-long-capped-workflow-name-number-${String(i).padStart(3, "0")}`,
      title: null, activity: "step", worktree: null, state: "running", startedAt: T0, endedAt: null, done: 1, failed: 0, total: 2, tokens: null,
    }));
    const manyTree = backgroundStrip(v, { background: { at: T0 + 1000, shells: 0, monitors: 0, tasks: manyTasks } }, t);
    let mapGets = 0;
    const origGet = v.bgNameWidths.get.bind(v.bgNameWidths);
    v.bgNameWidths.get = (k: string) => { mapGets++; return origGet(k); };
    const beforeMany = notifies;
    for (const tk of manyTasks) {
      findById(manyTree, `bg-name:${tk.id}:${tk.name}`).handlers.on_size_change({ width: 180 * 1.5, height: 18 * 1.5 }, cx);
    }
    assert.equal(notifies, beforeMany, "100 capped labels trigger 0 notifies");
    assert.ok(mapGets <= 200, `expected O(N) Map.get calls, got ${mapGets}`);

    // Lone workflow skips on_size_change observation and name-column wrapper.
    const loneTree = backgroundStrip(v, { background: { ...s.background, tasks: [s.background.tasks[0]] } }, t);
    assert.equal(findById(loneTree, "bg-name-col-w1"), null);
    assert.equal(findNodes(loneTree, (n) => Boolean(n.handlers?.on_size_change)).length, 0);

    // Codex count-only strip stays intact.
    v.providerId = () => "codex";
    const codexTree = backgroundStrip(v, { background: { at: T0, shells: 2, monitors: 0, tasks: [] } }, t);
    assert.ok(collectText(findById(codexTree, "bg-strip")).includes("2 background terminals"));
  } finally {
    h.deregister();
  }
});

test("main.js bgOpen/bgFetch handles immediate close notify, rapid A->B switch, reopen stale guard, Unknown op suppression, and copy without leaking output", async () => {
  const gpuiKitSrc = `
    export class View {}
    const n = () => new Proxy({}, { get: () => () => n() });
    export const div = n; export const image = n; export const svg = n;
  `;
  const gpuiBaseSrc = `
    const n = () => new Proxy({}, { get: () => () => n() });
    export const v_flex = n; export const h_flex = n;
    export const Input = { new: n }; export const InputState = { new: n };
    export const Textarea = { new: n }; export const TextareaState = { new: n };
    export const Popover = { new: n }; export const Popup = { new: n };
    export const ScrollHandle = { new: () => ({ scroll_to_item() {}, release() {} }) };
    export const Scrollbar = { horizontal: n, vertical: n };
    export const TextView = { markdown: n };
  `;
  const gpuiFpsSrc = `export const fps_monitor = () => ({});`;
  const websocketSrc = `export class WebSocket { constructor() {} close() {} send() {} }`;
  const herdrSrc = `
    export const agents = () => [];
    export const appHome = () => "/tmp/herdr-test-home";
    export const closeOverlay = () => {};
    export const exec = async () => ({ code: 0, stdout: "", stderr: "" });
    export const focused = () => ({ pane: "p1", tab: "tb1", space: "s1" });
    export const hc = async () => ({ code: 0, stdout: "", stderr: "" });
    export const home = () => "/tmp/herdr-test-home";
    export const keys = () => [];
    export const layout = () => ({});
    export const machines = () => [];
    export const nextCommand = () => new Promise(() => {});
    export const notify = () => {};
    export const open = () => {};
    export const openOverlay = () => "ov1";
    export const panes = () => [{ pane: "p1", tab: "tb1" }];
    export const platform = () => "linux";
    export const props = () => ({ chat: "c-test", cwd: "/tmp/proj" });
    export const readTextFile = async () => null;
    export const registerModUi = () => {};
    export const run = () => {};
    export const setShared = () => {};
    export const settings = () => ({ zoom: 1, dark: true });
    export const shared = () => undefined;
    export const spaces = () => [{ id: "s1", tabs: [{ id: "tb1" }] }];
    export const terminals = () => [];
    export const theme = () => ({ foreground: "#fff", muted: "#aaa", dim: "#777", border: "#333", background: "#111", surface: "#181818", raised: "#202020", hover: "#2a2a2a", accent: "#3b82f6", ansi1: "#f55", ansi2: "#5f5", blocked: "#fa0", working: "#8af" });
    export const updates = () => null;
    export const watchFolder = () => new Promise(() => {});
    export const window = () => ({ active: true, visible: true });
    export const windows = () => [];
    export const writeTextFile = async () => {};
  `;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "gpui-kit" || specifier === "gpui-base" || specifier === "gpui-fps" || specifier === "websocket" || specifier === "herdr") {
        return { url: "bg-main-mock:" + specifier, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "bg-main-mock:gpui-kit") return { format: "module", source: gpuiKitSrc, shortCircuit: true };
      if (url === "bg-main-mock:gpui-base") return { format: "module", source: gpuiBaseSrc, shortCircuit: true };
      if (url === "bg-main-mock:gpui-fps") return { format: "module", source: gpuiFpsSrc, shortCircuit: true };
      if (url === "bg-main-mock:websocket") return { format: "module", source: websocketSrc, shortCircuit: true };
      if (url === "bg-main-mock:herdr") return { format: "module", source: herdrSrc, shortCircuit: true };
      return nextLoad(url, context);
    },
  });
  try {
    const mod: any = await import(new URL("../../herdr-app/mods/chat/main.js", import.meta.url).href + `?t=${Date.now()}bgm`);
    const proto = (mod.default ?? mod.HerdrChat).prototype;

    const pending: { task: string; resolve: (v: any) => void; reject: (e: any) => void }[] = [];
    const reqs: string[] = [];
    let notifies = 0;
    let clipboard = "";
    const spawned: Promise<void>[] = [];
    const cx: any = {
      notify() { notifies++; },
      write_to_clipboard(text: string) { clipboard = text; },
      spawn(fn: (cx: any) => Promise<void>) { spawned.push(Promise.resolve().then(() => fn(cx))); },
    };
    const inst: any = Object.create(proto);
    let visiblePane: any = { pane: "p1", tab: "tb1", zoomed: false };
    let allPanes: any[] = [visiblePane];
    let curWin: any = { visible: true, active: true };
    let curFocus: any = { pane: "p1", tab: "tb1" };
    Object.assign(inst, {
      bgOpenId: null,
      bgDetail: null,
      bgClosed: false,
      bgFetching: false,
      bgFetchQueued: false,
      bgDetailUnsupportedConn: null,
      bgOpenGen: 0,
      bgFetchReqGen: 0,
      bgSkew: 0,
      peekMode: false,
      popoutMode: false,
      viewAttach: null,
      face: "chat",
      copiedAt: new Map(),
      _copiedVer: 0,
      debug: { mark() {} },
      flash() {},
      myPane: () => visiblePane,
      _snapPanes: () => allPanes,
      _snapWindow: () => curWin,
      _snapFocused: () => curFocus,
      conn: {
        connects: 1,
        req(op: string, args: any) {
          assert.equal(op, "background_detail");
          reqs.push(args.task);
          return new Promise((resolve, reject) => pending.push({ task: args.task, resolve, reject }));
        },
      },
    });
    const flush = async () => {
      for (let i = 0; i < 6; i++) await Promise.resolve();
    };

    // 0. Visibility gate: peek overlay without a pane IS visible; zoomed sibling pane or hidden window is NOT visible.
    assert.equal(inst.bgIsVisible(), true);
    visiblePane = null;
    inst.peekMode = true;
    assert.equal(inst.bgIsVisible(), true, "peek overlay polls even without a pane");
    inst.peekMode = false;
    visiblePane = { pane: "p1", tab: "tb1", zoomed: false };
    allPanes = [visiblePane, { pane: "p2", tab: "tb1", zoomed: true }];
    assert.equal(inst.bgIsVisible(), false, "zoomed sibling pane suppresses background polling");
    allPanes = [visiblePane];

    // 1. Open A, then rapidly switch to B while A is in flight: A's late reply is ignored and B is queued & applied.
    inst.bgOpen("A", cx);
    assert.equal(inst.bgOpenId, "A");
    assert.equal(notifies, 1, "open notifies immediately");
    await flush();
    assert.deepEqual(reqs, ["A"]);

    inst.bgOpen("B", cx);
    assert.equal(inst.bgOpenId, "B");
    assert.equal(notifies, 2, "switch notifies immediately");
    pending.shift()!.resolve({ detail: { id: "A", kind: "shell", state: "running", output: "stale-A" } });
    await flush();
    assert.deepEqual(reqs, ["A", "B"], "queued B fetch starts immediately after A finishes");
    assert.equal(inst.bgDetail, null, "stale A reply was not applied while B is open");
    pending.shift()!.resolve({ detail: { id: "B", kind: "shell", state: "running", title: "echo secret-out", output: "line-B\n" } });
    await flush();
    assert.equal(inst.bgDetail?.id, "B");

    // 2. Copy detail copies text to clipboard and does NOT store output text in lastCopy.
    inst.copy("bg-detail:B", bgDetailCopyText(inst.bgDetail), cx);
    assert.equal(clipboard, "$ echo secret-out\nline-B");
    assert.equal(inst.lastCopy.text, undefined, "copied output text is not stored in debug metadata");

    // 3. Close B notifies immediately; close + reopen ignores stale reply.
    const beforeClose = notifies;
    inst.bgOpen("B", cx);
    assert.equal(inst.bgOpenId, null);
    assert.equal(inst.bgDetail, null);
    assert.equal(notifies, beforeClose + 1, "closing an open row notifies immediately");

    inst.bgOpen("A", cx);
    await flush();
    inst.bgOpen("A", cx); // close while in flight
    inst.bgOpen("A", cx); // reopen before first finishes
    pending.shift()!.resolve({ detail: { id: "A", kind: "shell", state: "running", output: "stale-A-1" } });
    await flush();
    assert.equal(inst.bgDetail, null, "reopen rejects stale A-1 response and queues fresh A-2");
    assert.deepEqual(reqs, ["A", "B", "A", "A"]);
    pending.shift()!.resolve({ detail: { id: "A", kind: "shell", state: "running", output: "fresh-A-2" } });
    await flush();
    assert.equal(inst.bgDetail?.output, "fresh-A-2");

    // 4. Older-host race: C->D then C rejects Unknown op -> D immediately gets the unsupported message (never hangs on Reading…).
    inst.bgOpen("C", cx);
    await flush();
    inst.bgOpen("D", cx);
    assert.equal(inst.bgDetail, null);
    pending.shift()!.reject(new Error("Unknown op background_detail"));
    await flush();
    assert.equal(inst.bgDetailUnsupportedForConn(), true);
    assert.deepEqual(inst.bgDetail, { id: "D", error: "Restart the chat to see this" });
    const reqCountBefore = reqs.length;
    inst.bgFetch(cx);
    inst.bgOpen("E", cx);
    await flush();
    assert.equal(reqs.length, reqCountBefore, "Unknown op suppresses further fetches on same connection");
    assert.equal(inst.bgDetail?.error, "Restart the chat to see this");

    // Same-connection snapshot on an older host preserves the unsupported note instead of hanging on "Reading…".
    const snapInst: any = Object.create(proto);
    const snapState: any = { sessionFile: "/tmp/s1.jsonl", cwd: "/tmp/proj", background: { at: T0, shells: 0, monitors: 0, tasks: [{ id: "E" }] } };
    Object.assign(snapInst, {
      store: { loaded: true, state: snapState, snapshot(rec: any) { snapState.background = rec.state.background; } },
      conn: { connects: 1 },
      bgOpenId: "E",
      bgDetail: { id: "E", error: "Restart the chat to see this" },
      bgDetailUnsupportedConn: 1,
      bgOpenGen: 1,
      bgFetchReqGen: 1,
      bgFetching: false,
      bgFetchQueued: false,
      cwd: "/tmp/proj",
      full: new Set(),
      lazyResolved: new Set(),
      lazyState: new Map(),
      lazyWanted: new Set(),
      lazyRetries: new Map(),
      sharedChat: null,
      sessionIdx: {},
      afterState() {},
      syncGallery() {},
      scheduleLazyFlush() {},
      syncCode() {},
      publishReady() {},
      isSharedReadOnly: () => false,
    });
    snapInst.onRecord({ t: "snapshot", state: { background: { at: T0 + 1000, shells: 0, monitors: 0, tasks: [{ id: "E" }] } } }, cx);
    assert.equal(snapInst.bgOpenId, "E");
    assert.deepEqual(snapInst.bgDetail, { id: "E", error: "Restart the chat to see this" });

    // Reconnect (new conn.connects) clears unsupported state automatically.
    inst.conn.connects = 2;
    assert.equal(inst.bgDetailUnsupportedForConn(), false);

    // 5. Snapshot isolation + finally guard: old in-flight request finishing after snapshot replacement cannot clear newer request.
    inst.bgOpen("X", cx);
    await flush();
    const preSnapPending = pending.shift()!;
    // Simulate snapshot replacement invalidating in-flight request and opening a reused task ID "X".
    inst.bgOpenGen++;
    inst.bgFetchReqGen++;
    inst.bgFetching = false;
    inst.bgFetchQueued = false;
    inst.bgDetail = null;
    inst.bgFetch(cx);
    await flush();
    const postSnapPending = pending.shift()!;
    assert.equal(inst.bgFetching, true);
    preSnapPending.resolve({ detail: { id: "X", kind: "shell", state: "running", output: "old-session-X" } });
    await flush();
    assert.equal(inst.bgDetail, null, "pre-snapshot reply for reused ID is ignored");
    assert.equal(inst.bgFetching, true, "pre-snapshot finally must not clear newer request's bgFetching");
    postSnapPending.resolve({ detail: { id: "X", kind: "shell", state: "running", output: "new-session-X" } });
    await flush();
    assert.equal(inst.bgDetail?.output, "new-session-X");
    assert.equal(inst.bgFetching, false);

    // 6. Queued retry skips if strip became hidden/folded before the prior request finished.
    inst.bgOpen("Y", cx);
    await flush();
    inst.bgOpen("Z", cx);
    inst.bgClosed = true; // folded before Y completes
    const reqsBeforeHide = reqs.length;
    pending.shift()!.resolve({ detail: { id: "Y", kind: "shell", state: "running", output: "y" } });
    await flush();
    assert.equal(reqs.length, reqsBeforeHide, "queued retry does not fire while hidden/folded");
    inst.bgClosed = false;
    inst.bgFetch(cx);
    await flush();
    assert.equal(reqs.length, reqsBeforeHide + 1);
    pending.shift()!.resolve({ detail: { id: "Z", kind: "workflow", state: "running", agents: [] } });
    await flush();
    assert.equal(inst.bgDetail?.id, "Z");
    // 7. Full _tickBody runs cleanly with no background tasks and with a folded strip (unrelated timers keep ticking).
    const tickInst: any = Object.create(proto);
    let tickNotifies = 0;
    const tickCx: any = { notify() { tickNotifies++; }, spawn() {} };
    Object.assign(tickInst, {
      place: { pane: "p1", tab: "tb1" },
      launch: null,
      store: { loaded: true, working: () => true, state: { background: null, dialog: null, dialogsPending: 0 } },
      conn: { status: "connected", connects: 1 },
      memory: { observe() {} },
      debug: { mark() {} },
      copiedAt: new Map(),
      code: { version: 0, wanted: new Set() },
      sub: null,
      sharedChat: null,
      viewAttach: null,
      peekMode: false,
      popoutMode: false,
      bgClosed: true,
      bgOpenId: null,
      bgDetail: null,
      bgDetailUnsupportedConn: null,
      bgOpenGen: 0,
      bgSecond: 0,
      lastSec: 0,
      sweptAt: Date.now(),
      checkStartup() {},
      publishUnsent() {},
      _snapFocused: () => ({ pane: "p1", tab: "tb1" }),
      _snapWindow: () => ({ active: true, visible: true }),
      _snapPanes: () => [{ pane: "p1", tab: "tb1", zoomed: false }],
      _snapTerminals: () => [],
      _outsideTab: () => false,
      myPane: () => ({ pane: "p1", tab: "tb1", zoomed: false }),
      findPlace: () => true,
      applyZoom() {},
      renameTab() {},
      healHost: () => false,
      updateTick: () => false,
      keepHostHidden() {},
      redirectFocus: () => false,
      consumeBtwQuote: () => false,
      consumeGalleryJump: () => false,
      consumeGalleryQuote: () => false,
      consumeGalleryToggle: () => false,
      checkBtwPaneClosed: () => false,
      publishShows() {},
      publishReady() {},
      markSeen() {},
      syncTheme() {},
      sessionIndex() {},
      retainedSessionSig: () => "",
      hasRetainedSessionCandidates: () => false,
      sessionIdx: {},
      seenSessionSig: "",
      replacing: () => false,
    });
    tickInst._tickBody(tickCx);
    assert.equal(tickNotifies, 1, "full _tickBody completes and notifies for working elapsed timer even with no background tasks / folded strip");
    assert.ok(tickInst.lastSec > 0);
  } finally {
    hooks.deregister();
  }
});
