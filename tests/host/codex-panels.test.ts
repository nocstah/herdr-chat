import { test } from "node:test";
import assert from "node:assert/strict";
import { CodexPanels } from "../../host/providers/codex/panels.ts";
import { computeSwarmGraph } from "../../host/providers/antigravity/swarm.ts";
const record = (item: object) => ({ type: "event_msg", payload: { type: "item_completed", item } });

test("Codex panels use public agent reports, not unrelated items or raw reasoning", () => {
  const p = new CodexPanels("root");
  p.feed(record({ type: "Reasoning", id: "r", raw_content: ["unused"] }));
  assert.equal(p.snapshot(), null);
  p.feed(record({ type: "CollabAgentToolCall", id: "s", tool: "spawn_agent", receiver_thread_ids: ["one"],
    model: "sample", prompt: "Check formatting", agents_states: { one: { status: "running" } } }));
  assert.equal(p.snapshot()?.counts.workers_working, 1);
  const snap = p.snapshot()!;
  const graph = computeSwarmGraph(snap);
  assert.equal(graph.nodes.length, 2);
  assert.ok(graph.edges.some(e => e.from === "coordinator" && e.to === "worker-1"));
  assert.equal(p.member("worker-1")?.events[0]?.text, "Check formatting");
  assert.match(p.request({ action: "post", target: "worker-1", message: "Only source" }), /worker-1.*one.*\n\nOnly source/);
  assert.throws(() => p.request({ action: "post", target: "somebody", message: "abc" }));
  assert.equal(p.request({ action: "post", target: "coordinator", message: "! ls" }).startsWith("!"), false);
  p.feed(record({ type: "SubAgentActivity", id: "end", agent_thread_id: "one", agent_path: "/root/check", kind: "completed" }));
  assert.equal(p.snapshot()?.done, true);
  assert.equal(snap.members[1]!.activity, "Working");
  assert.equal(p.snapshot()?.counts.workers_total, 1);
  assert.ok(!JSON.stringify(p.snapshot()).includes("unused"));
  for (let i = 0; i < 124; i++) p.feed(record({ type: "CollabAgentToolCall", id: String(i), tool: "send_input", receiver_thread_ids: ["one"], prompt: "hello" }));
  assert.equal(p.snapshot()?.messages.length, 120);
  assert.equal(p.snapshot()?.messages_truncated, true);
});

test("Codex reviews are scoped to an exact document revision and survive replay", () => {
  const p = new CodexPanels("session");
  const plan = record({ type: "AgentMessage", id: "p", content: [{ type: "Text", text: "<proposed_plan>\nFirst plan\n</proposed_plan>" }] });
  p.feed(plan);
  const name = p.artifacts()[0]!.name;
  assert.equal(p.read(name)?.content, "First plan");
  const approval = p.review({ action: "approve", artifact: name });
  const q = new CodexPanels("session");
  q.feed(plan);
  q.feed(record({ type: "UserMessage", id: "u", content: [{ type: "text", text: approval }] }));
  assert.equal(q.read(name)?.status, "approved");
  q.feed(record({ type: "ExitedReviewMode", id: "rv", review: "No issues found." }));
  q.feed(record({ type: "FileChange", id: "file", changes: {
    "docs/report.md": { type: "add", content: "Summary" }, "private.txt": { type: "add", content: "unused" },
  } }));
  assert.equal(q.artifacts().length, 3);
  assert.equal(q.read("private.txt"), null);
  assert.equal(q.read(q.artifacts()[2]!.name)?.content, "Summary");
  q.feed(record({ type: "Plan", id: "new", text: "x".repeat(150000) }));
  assert.equal(q.read(name), null);
  assert.throws(() => q.review({ action: "approve", artifact: name }), /current/);
  assert.throws(() => q.review({ action: "approve", artifact: q.artifacts().at(-1)!.name }), /truncated/);
  assert.throws(() => q.review({ action: "approve_all" }));
});
