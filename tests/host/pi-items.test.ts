import { test } from "node:test";
import assert from "node:assert/strict";
import { activeBranchEntries, PiSessionFollower } from "../../host/providers/pi/items.ts";

test("activeBranchEntries walks from the active leaf back to root and drops abandoned /tree branches", () => {
  const entries = [
    { type: "session", version: 3, id: "s1", timestamp: "2026-12-08T10:00:00Z", cwd: "/app" },
    { type: "message", id: "e1", parentId: null, timestamp: "2026-12-08T10:00:01Z", message: { role: "user", content: "first", timestamp: 1 } },
    { type: "message", id: "e2", parentId: "e1", timestamp: "2026-12-08T10:00:02Z", message: { role: "assistant", content: [{ type: "text", text: "old branch" }], stopReason: "stop", timestamp: 2 } },
    // User branched back to e1 via /tree:
    { type: "branch_summary", id: "e3", parentId: "e1", fromId: "e2", summary: "Abandoned", timestamp: "2026-12-08T10:00:03Z" },
    { type: "message", id: "e4", parentId: "e3", timestamp: "2026-12-08T10:00:04Z", message: { role: "user", content: "second attempt", timestamp: 4 } },
  ];
  const { header, branch, leafId } = activeBranchEntries(entries);
  assert.equal(header?.id, "s1");
  assert.equal(leafId, "e4");
  assert.deepEqual(branch.map((e) => e.id), ["e1", "e3", "e4"]);
});

test("PiSessionFollower maps messages, tools, bash, compaction, model/thinking, usage, and detects live branching", () => {
  const f = new PiSessionFollower({
    lookupModel: (p, id) => (p === "inapse-local" && id === "qwen4-35b-a3b"
      ? { provider: p, id, name: "Qwen4", contextWindow: 1_000_000, maxTokens: 1_000_000, reasoning: true, images: true }
      : null),
  });

  const ev1 = f.feed({ type: "model_change", id: "m1", parentId: null, provider: "inapse-local", modelId: "qwen4-35b-a3b", timestamp: "2026-12-08T10:00:00Z" });
  assert.equal(ev1[0]?.type, "model");
  assert.equal((ev1[0] as any).model.contextWindow, 1_000_000);

  const ev2 = f.feed({ type: "thinking_level_change", id: "t1", parentId: "m1", thinkingLevel: "high", timestamp: "2026-12-08T10:00:01Z" });
  assert.deepEqual(ev2, [{ type: "thinking", level: "high" }]);

  const ev3 = f.feed({ type: "message", id: "u1", parentId: "t1", timestamp: "2026-12-08T10:00:02Z", message: { role: "user", content: "Run tests", timestamp: 2000 } });
  assert.equal(ev3[0]?.type, "user_message");
  assert.equal((ev3[0] as any).text, "Run tests");

  const ev4 = f.feed({
    type: "message", id: "a1", parentId: "u1", timestamp: "2026-12-08T10:00:03Z",
    message: {
      role: "assistant", provider: "inapse-local", model: "qwen4-35b-a3b", stopReason: "toolUse",
      content: [{ type: "thinking", thinking: "checking" }, { type: "toolCall", id: "tc1", name: "bash", arguments: { command: "pnpm test" } }],
      usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, totalTokens: 1200, cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 } },
      timestamp: 3000,
    },
  });
  assert.deepEqual(ev4.map((e) => e.type), ["assistant_end", "tool_started"]);
  assert.equal(f.turn, "open");

  const ev5 = f.feed({
    type: "message", id: "tr1", parentId: "a1", timestamp: "2026-12-08T10:00:04Z",
    message: { role: "toolResult", toolCallId: "tc1", toolName: "bash", content: [{ type: "text", text: "all pass" }], isError: false, durationMs: 420, timestamp: 4000 },
  });
  assert.equal(ev5[0]?.type, "tool_ended");
  assert.equal((ev5[0] as any).output, "all pass");

  const ev6 = f.feed({
    type: "message", id: "b1", parentId: "tr1", timestamp: "2026-12-08T10:00:05Z",
    message: { role: "bashExecution", command: "ls", output: "README.md\n", exitCode: 0, cancelled: false, timestamp: 5000 },
  });
  assert.deepEqual(ev6.map((e) => e.type), ["tool_call", "tool_ended"]);

  const ev7 = f.feed({ type: "compaction", id: "c1", parentId: "b1", summary: "sum", firstKeptEntryId: "b1", tokensBefore: 50000, timestamp: "2026-12-08T10:00:06Z" });
  assert.equal(ev7[0]?.type, "notice");
  assert.match((ev7[0] as any).text, /50k tokens/);

  const ev8 = f.feed({ type: "session_info", id: "si1", parentId: "c1", name: "Fix tests", timestamp: "2026-12-08T10:00:07Z" });
  assert.deepEqual(ev8, [{ type: "session", name: "Fix tests" }]);

  assert.equal(f.usage().contextTokens, 1200);
  assert.equal(f.usage().contextWindow, 1_000_000);
  assert.equal(f.usage().cost, 0.03);

  // Branching live (parentId jumps back to u1 instead of si1) sets `branched = true`:
  assert.equal(f.branched, false);
  f.feed({ type: "message", id: "u2", parentId: "u1", timestamp: "2026-12-08T10:00:08Z", message: { role: "user", content: "new branch", timestamp: 8000 } });
  assert.equal(f.branched, true);
});
