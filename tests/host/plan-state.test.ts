import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error plain JS mod file (no .d.ts)
import { defaultPlanOpen, nextPlanOpen, planStripState, samePlan } from "../../herdr-app/mods/chat/plan-logic.js";

test("defaultPlanOpen expands by default for Antigravity, Codex and omp", () => {
  assert.equal(defaultPlanOpen("antigravity"), true);
  assert.equal(defaultPlanOpen("claude"), false);
  assert.equal(defaultPlanOpen("codex"), true);
  assert.equal(defaultPlanOpen("omp"), true);
  assert.equal(defaultPlanOpen("pi"), false);
  assert.equal(defaultPlanOpen(null), false);
  assert.equal(defaultPlanOpen(undefined), false);
});

test("samePlan matches plans sharing at least one step text and rejects empty or null plans", () => {
  const p1 = { steps: [{ text: "Read code", status: "in_progress" }, { text: "Write tests", status: "pending" }] };
  const p1Updated = { steps: [{ text: "Read code", status: "completed" }, { text: "Write tests", status: "in_progress" }] };
  const p2 = { steps: [{ text: "Deploy build", status: "pending" }] };

  assert.equal(samePlan(p1, p1Updated), true);
  assert.equal(samePlan(p1, p2), false);
  assert.equal(samePlan(null, p1), false);
  assert.equal(samePlan(p1, null), false);
  assert.equal(samePlan({ steps: [] }, { steps: [] }), false);
});

test("nextPlanOpen in Antigravity starts expanded, honors collapsing on updates, and re-expands for a new plan", () => {
  const step1 = {
    steps: [
      { text: "Inspect chat view", status: "in_progress" },
      { text: "Add unit tests", status: "pending" },
    ],
  };
  const step2 = {
    steps: [
      { text: "Inspect chat view", status: "completed" },
      { text: "Add unit tests", status: "in_progress" },
    ],
  };
  const finished = {
    steps: [
      { text: "Inspect chat view", status: "completed" },
      { text: "Add unit tests", status: "completed" },
    ],
  };
  const nextList = {
    steps: [{ text: "Start fresh task", status: "in_progress" }],
  };

  // No plan yet
  let open = nextPlanOpen(null, null, false, "antigravity");
  assert.equal(open, false);

  // First plan arrives -> expanded by default
  open = nextPlanOpen(null, step1, open, "antigravity");
  assert.equal(open, true);

  // User collapses the steps area
  open = false;

  // Same plan advances -> stays collapsed
  open = nextPlanOpen(step1, step2, open, "antigravity");
  assert.equal(open, false);

  // Unrelated state patch with same plan -> stays collapsed
  open = nextPlanOpen(step2, step2, open, "antigravity");
  assert.equal(open, false);

  // Same plan finishes -> stays collapsed
  open = nextPlanOpen(step2, finished, open, "antigravity");
  assert.equal(open, false);

  // User re-expands manually -> stays expanded across resync of same plan
  open = true;
  open = nextPlanOpen(finished, finished, open, "antigravity");
  assert.equal(open, true);

  // Plan clears on next user message -> closes
  open = nextPlanOpen(finished, null, open, "antigravity");
  assert.equal(open, false);

  // Brand-new plan arrives -> starts expanded again
  open = nextPlanOpen(null, nextList, open, "antigravity");
  assert.equal(open, true);

  // Replaced directly with a different plan even after collapsing -> starts expanded
  open = nextPlanOpen(step1, nextList, false, "antigravity");
  assert.equal(open, true);
});

test("Codex opens each new plan and keeps the user's choice across updates", () => {
  const plan = { steps: [{ text: "Build" }] };
  const update = { steps: [{ text: "Build", status: "completed" }] };
  assert.equal(nextPlanOpen(null, plan, false, "codex"), true);
  assert.equal(nextPlanOpen(plan, update, false, "codex"), false);
  assert.equal(nextPlanOpen(update, { steps: [{ text: "Deploy" }] }, false, "codex"), true);
});

test("nextPlanOpen keeps Claude and Pi plans collapsed by default while preserving manual open", () => {
  const p1 = { steps: [{ text: "Step A", status: "in_progress" }] };
  const p1Done = { steps: [{ text: "Step A", status: "completed" }] };
  const p2 = { steps: [{ text: "Step B", status: "in_progress" }] };

  for (const provider of ["claude", "pi"]) {
    let open = nextPlanOpen(null, p1, false, provider);
    assert.equal(open, false, `${provider} starts closed`);

    // User opens manually -> stays open for same plan updates
    open = true;
    open = nextPlanOpen(p1, p1Done, open, provider);
    assert.equal(open, true, `${provider} stays open on same plan`);

    // New plan -> resets to closed
    open = nextPlanOpen(p1Done, p2, open, provider);
    assert.equal(open, false, `${provider} resets closed on new plan`);
  }
});

test("planStripState distinguishes active, waiting, idle, failed, and finished checklists", () => {
  const running = { done: 5, total: 6, completed: 5, skipped: 0, failed: 0, finished: false };
  assert.deepEqual(planStripState(running, { working: true, blocked: false }), {
    idle: false, waiting: false, countLabel: "5/6", barTone: "active",
  });
  assert.deepEqual(planStripState(running, { working: false, blocked: true }), {
    idle: false, waiting: true, countLabel: "5/6 · waiting", barTone: "waiting",
  });
  assert.deepEqual(planStripState(running, { working: false, blocked: false }), {
    idle: true, waiting: false, countLabel: "5/6 · idle", barTone: "idle",
  });
  const withFail = { done: 4, total: 6, completed: 4, skipped: 0, failed: 1, finished: false };
  assert.deepEqual(planStripState(withFail, { working: false, blocked: false }), {
    idle: true, waiting: false, countLabel: "4/6 · idle", barTone: "failed",
  });
  const finished = { done: 6, total: 6, completed: 6, skipped: 0, failed: 0, finished: true };
  assert.deepEqual(planStripState(finished, { working: false, blocked: false }), {
    idle: false, waiting: false, countLabel: "6/6 done", barTone: "done",
  });
});
