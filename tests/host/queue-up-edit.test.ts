// Arrow Up edits a queued message before it executes instead of recalling sent history
// (herdr-app/mods/chat/queue-logic.js, store.js, chrome.js, and real host queue_edit).
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { startHost, idle, sleep } from "./harness.ts";
import {
  editableQueuedItems,
  pickEditableQueuedForUp,
  resolveComposerUp,
  resolveEmptyComposerEnter,
  trackQueueOrder,
  // @ts-expect-error plain JS module of the mod
} from "../../herdr-app/mods/chat/queue-logic.js";

test("editableQueuedItems filters out non-removable rows, missing ids, and queued new-tab runs", () => {
  assert.deepEqual(editableQueuedItems(null), []);
  assert.deepEqual(editableQueuedItems({ steering: [], followUp: [] }), []);

  const queue = {
    steering: ["locked steer", "editable steer", "no id steer"],
    steeringIds: ["s1", "s2", null],
    steeringRemovable: [false, true, true],
    followUp: ["new tab run", "!git status", "editable fu", "locked fu"],
    followUpIds: ["f1", "f2", "f3", "f4"],
    followUpRemovable: [true, true, true, false],
    followUpKinds: ["tab", "bang", "message", "message"],
  };
  assert.deepEqual(editableQueuedItems(queue), [
    { id: "s2", lane: "steer", text: "editable steer", kind: "message" },
    { id: "f2", lane: "followUp", text: "!git status", kind: "bang" },
    { id: "f3", lane: "followUp", text: "editable fu", kind: "message" },
  ]);
});

test("trackQueueOrder + pickEditableQueuedForUp pick the most recently queued editable message across lanes", () => {
  // 1. Fresh snapshot with both lanes: bottom-most visual row (follow-up) wins.
  const snap = {
    steering: ["steer 1", "steer 2"],
    steeringIds: ["s1", "s2"],
    steeringRemovable: [true, true],
    followUp: ["fu 1"],
    followUpIds: ["f1"],
    followUpRemovable: [true],
  };
  let order = trackQueueOrder([], snap, { reset: true });
  assert.deepEqual(order, ["s1", "s2", "f1"]);
  assert.equal(pickEditableQueuedForUp(snap, order)?.id, "f1");

  // 2. User then queues a new steer while follow-up is already waiting: the new steer wins.
  const withNewSteer = {
    ...snap,
    steering: ["steer 1", "steer 2", "steer 3"],
    steeringIds: ["s1", "s2", "s3"],
    steeringRemovable: [true, true, true],
  };
  order = trackQueueOrder(order, withNewSteer);
  assert.deepEqual(order, ["s1", "s2", "f1", "s3"]);
  assert.deepEqual(pickEditableQueuedForUp(withNewSteer, order), {
    id: "s3",
    lane: "steer",
    text: "steer 3",
    kind: "message",
  });

  // 3. User edits/removes steer 3: next Arrow Up falls back to f1 (previous most-recent).
  order = trackQueueOrder(order, snap);
  assert.deepEqual(order, ["s1", "s2", "f1"]);
  assert.equal(pickEditableQueuedForUp(snap, order)?.id, "f1");

  // 4. Follow-up lane only has a queued new-tab command: Arrow Up skips it and edits steer 2.
  const tabAndSteer = {
    steering: ["steer 1", "steer 2"],
    steeringIds: ["s1", "s2"],
    steeringRemovable: [true, true],
    followUp: ["npm test"],
    followUpIds: ["t1"],
    followUpRemovable: [true],
    followUpKinds: ["tab"],
  };
  order = trackQueueOrder([], tabAndSteer, { reset: true });
  assert.deepEqual(order, ["s1", "s2"]);
  assert.equal(pickEditableQueuedForUp(tabAndSteer, order)?.id, "s2");

  // 5. Non-removable steer (Codex / Claude TUI) with no editable follow-up returns null.
  const nonEditableOnly = {
    steering: ["already in tui"],
    steeringIds: ["s1"],
    steeringRemovable: [false],
    followUp: ["npm test"],
    followUpIds: ["t1"],
    followUpRemovable: [true],
    followUpKinds: ["tab"],
  };
  assert.equal(pickEditableQueuedForUp(nonEditableOnly, []), null);
});

test("resolveComposerUp chooses edit_queued on empty composer, noop while in flight, and recall otherwise", () => {
  const queue = {
    steering: ["fix the typo"],
    steeringIds: ["q1"],
    steeringRemovable: [true],
    followUp: [],
  };

  // Empty composer + editable queued message -> edit queued instead of recalling sent history.
  assert.deepEqual(
    resolveComposerUp({ value: "", chips: [], history: null, queueEditing: false, queue, order: ["q1"] }),
    { kind: "edit_queued", item: { id: "q1", lane: "steer", text: "fix the typo", kind: "message" } },
  );

  // Whitespace-only composer counts as empty (matching composer.context()).
  assert.equal(
    resolveComposerUp({ value: "   ", chips: [], history: null, queueEditing: false, queue, order: ["q1"] }).kind,
    "edit_queued",
  );

  // Double-pressing Up while queue_edit is in flight does nothing (never falls back to history).
  assert.deepEqual(
    resolveComposerUp({ value: "", chips: [], history: null, queueEditing: true, queue, order: ["q1"] }),
    { kind: "noop" },
  );

  // Already browsing sent history: keep walking sent history instead of clobbering with queue.
  assert.deepEqual(
    resolveComposerUp({
      value: "previous sent prompt",
      chips: [],
      history: { list: ["previous sent prompt"], i: 0, text: "previous sent prompt", draft: "" },
      queueEditing: false,
      queue,
      order: ["q1"],
    }),
    { kind: "recall" },
  );

  // Attached chips in composer -> not empty.
  assert.deepEqual(
    resolveComposerUp({ value: "", chips: [{ kind: "image", path: "/tmp/a.png" }], history: null, queueEditing: false, queue, order: ["q1"] }),
    { kind: "recall" },
  );

  // Empty queue -> falls back to recalling sent prompts.
  assert.deepEqual(
    resolveComposerUp({ value: "", chips: [], history: null, queueEditing: false, queue: { steering: [], followUp: [] }, order: [] }),
    { kind: "recall" },
  );
});

test("resolveEmptyComposerEnter triggers send_now on empty Enter when steering can send immediately", () => {
  const sendableQueue = {
    steering: ["check foo first"],
    steeringIds: ["s1"],
    steeringRemovable: [true],
    steeringSendNow: true,
    followUp: [],
  };

  // Empty composer + sendable queued steer -> send immediately on Enter.
  assert.deepEqual(
    resolveEmptyComposerEnter({ mode: "auto", value: "", chips: [], queue: sendableQueue }),
    { kind: "send_now" },
  );

  // Whitespace-only composer also counts as empty.
  assert.deepEqual(
    resolveEmptyComposerEnter({ mode: "auto", value: "   \n", chips: [], queue: sendableQueue }),
    { kind: "send_now" },
  );

  // Alt+Enter (followUp mode) on empty composer does NOT trigger send_now.
  assert.deepEqual(
    resolveEmptyComposerEnter({ mode: "followUp", value: "", chips: [], queue: sendableQueue }),
    { kind: "noop" },
  );

  // Typed text or attached chips -> noop (normal send handles them).
  assert.deepEqual(
    resolveEmptyComposerEnter({ mode: "auto", value: "another steer", chips: [], queue: sendableQueue }),
    { kind: "noop" },
  );
  assert.deepEqual(
    resolveEmptyComposerEnter({ mode: "auto", value: "", chips: [{ kind: "image", path: "/tmp/a.png" }], queue: sendableQueue }),
    { kind: "noop" },
  );

  // Non-sendable steering lane (e.g. Codex/Pi) or empty steering lane (even with followUp queued) -> noop.
  assert.deepEqual(
    resolveEmptyComposerEnter({ mode: "auto", value: "", chips: [], queue: { ...sendableQueue, steeringSendNow: false } }),
    { kind: "noop" },
  );
  assert.deepEqual(
    resolveEmptyComposerEnter({
      mode: "auto",
      value: "",
      chips: [],
      queue: { steering: [], followUp: ["after this run"], followUpIds: ["f1"], followUpRemovable: [true], steeringSendNow: true },
    }),
    { kind: "noop" },
  );

  // Dialog, picker, menu, history recall, emptied queued edit, or in-flight send-now -> noop.
  assert.deepEqual(
    resolveEmptyComposerEnter({ mode: "auto", value: "", chips: [], dialog: { id: "d1" }, queue: sendableQueue }),
    { kind: "noop" },
  );
  assert.deepEqual(
    resolveEmptyComposerEnter({ mode: "auto", value: "", chips: [], picker: { kind: "model" }, queue: sendableQueue }),
    { kind: "noop" },
  );
  assert.deepEqual(
    resolveEmptyComposerEnter({ mode: "auto", value: "", chips: [], menu: { kind: "slash", items: [{}] }, queue: sendableQueue }),
    { kind: "noop" },
  );
  assert.deepEqual(
    resolveEmptyComposerEnter({ mode: "auto", value: "", chips: [], history: { list: ["old"], i: 0, text: "" }, queue: sendableQueue }),
    { kind: "noop" },
  );
  assert.deepEqual(
    resolveEmptyComposerEnter({ mode: "auto", value: "", chips: [], editingQueued: true, queue: sendableQueue }),
    { kind: "noop" },
  );
  assert.deepEqual(
    resolveEmptyComposerEnter({ mode: "auto", value: "", chips: [], sendingNow: true, queue: sendableQueue }),
    { kind: "noop" },
  );
});

test("Store tracks queueOrder across snapshot and patches and exposes editableQueuedForUp", async () => {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "gpui-kit" || specifier === "gpui-base" || specifier === "herdr") {
        return { url: `queue-up-mock:${specifier}`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "queue-up-mock:gpui-kit") return { format: "module", source: "export const div = () => ({}); export const image = () => ({}); export const svg = () => ({});", shortCircuit: true };
      if (url === "queue-up-mock:gpui-base") return { format: "module", source: "export const h_flex = () => ({});", shortCircuit: true };
      if (url === "queue-up-mock:herdr") return { format: "module", source: "export const appHome = () => '/tmp'; export const settings = () => ({});", shortCircuit: true };
      return nextLoad(url, context);
    },
  });

  try {
    const modUrl = new URL("../../herdr-app/mods/chat/store.js", import.meta.url).href + `?t=${Date.now()}`;
    const { Store }: any = await import(modUrl);
    const store = new Store();

    store.snapshot({
      seq: 1,
      state: {
        phase: "working",
        queue: {
          steering: [],
          followUp: ["after run"],
          followUpIds: ["f1"],
          followUpRemovable: [true],
        },
      },
      items: [{ id: "u1", kind: "user", source: "composer", text: "first sent" }],
    });
    assert.deepEqual(store.sentPrompts(), ["first sent"]);
    assert.equal(store.editableQueuedForUp()?.id, "f1");

    // Patch adds a steer after the follow-up -> Arrow Up should now target the steer.
    assert.equal(
      store.patch({
        seq: 2,
        state: {
          queue: {
            steering: ["quick steer"],
            steeringIds: ["s1"],
            steeringRemovable: [true],
            followUp: ["after run"],
            followUpIds: ["f1"],
            followUpRemovable: [true],
          },
        },
      }),
      true,
    );
    assert.equal(store.editableQueuedForUp()?.id, "s1");

    // Patch clears the steer -> Arrow Up targets the remaining follow-up.
    assert.equal(
      store.patch({
        seq: 3,
        state: {
          queue: {
            steering: [],
            followUp: ["after run"],
            followUpIds: ["f1"],
            followUpRemovable: [true],
          },
        },
      }),
      true,
    );
    assert.equal(store.editableQueuedForUp()?.id, "f1");

    // Patch empties queue -> Arrow Up falls back to sent history.
    assert.equal(store.patch({ seq: 4, state: { queue: { steering: [], followUp: [] } } }), true);
    assert.equal(store.editableQueuedForUp(), null);
  } finally {
    hooks.deregister();
  }
});

test("host flow (pi): Arrow Up picks queued message, queue_edit removes it before execution, and re-sending executes edited text", async () => {
  const SCENARIO = {
    prompts: [
      {
        match: "^work",
        once: false,
        steps: [
          { assistant: { text: "Working.", tools: [{ name: "bash", args: { command: "sleep 2" } }] } },
          { tool: { name: "bash", duration: 2000, output: "done\n" } },
          { assistant: { text: "Worked." } },
        ],
      },
    ],
  };
  const h = await startHost({ name: "q-up-edit", scenario: SCENARIO, speed: 1 });
  try {
    const c = h.client;
    await c.waitFor(idle, 10_000);
    await c.req("send", { text: "work slowly" });
    await c.waitFor((x) => x.items.some((i: any) => i.kind === "tool" && i.status === "running"), 5000, "tool running");

    // Queue a follow-up first, then a steer.
    await c.req("send", { text: "follow up typo", mode: "followUp" });
    await c.waitFor((x) => x.state.queue.followUp.length === 1, 2000, "follow-up queued");
    let order = trackQueueOrder([], c.state.queue, { reset: true });

    await c.req("send", { text: "steer typo" });
    await c.waitFor((x) => x.state.queue.steering.length === 1, 2000, "steer queued");
    order = trackQueueOrder(order, c.state.queue);

    // Arrow Up on empty composer picks the most recently queued message ("steer typo").
    const firstUp = resolveComposerUp({ value: "", chips: [], history: null, queueEditing: false, queue: c.state.queue, order });
    assert.equal(firstUp.kind, "edit_queued");
    assert.equal(firstUp.item.lane, "steer");
    assert.equal(firstUp.item.text, "steer typo");

    const editedSteer = await c.req("queue_edit", { message: firstUp.item.id });
    assert.equal(editedSteer.text, "steer typo");
    await c.waitFor((x) => x.state.queue.steering.length === 0, 2000, "steer removed before execution");
    order = trackQueueOrder(order, c.state.queue);

    // Next Arrow Up on empty composer picks the remaining queued follow-up ("follow up typo").
    const secondUp = resolveComposerUp({ value: "", chips: [], history: null, queueEditing: false, queue: c.state.queue, order });
    assert.equal(secondUp.kind, "edit_queued");
    assert.equal(secondUp.item.lane, "followUp");
    assert.equal(secondUp.item.text, "follow up typo");

    const editedFu = await c.req("queue_edit", { message: secondUp.item.id });
    assert.equal(editedFu.text, "follow up typo");
    await c.waitFor((x) => x.state.queue.followUp.length === 0, 2000, "follow-up removed before execution");

    // Re-queue the edited version only; the original typos must never execute.
    await c.req("send", { text: "follow up fixed", mode: "followUp" });
    await c.waitFor(
      (x) => idle(x) && x.items.some((i: any) => i.kind === "assistant" && /^ok: follow up fixed/.test(i.text) && !i.streaming),
      10_000,
      "edited follow-up executed",
    );
    await sleep(250);
    const userTexts = c.items.filter((i: any) => i.kind === "user").map((i: any) => i.text);
    assert.deepEqual(userTexts, ["work slowly", "follow up fixed"]);
  } finally {
    await h.stop();
  }
});
