// Arrow Up edits a queued message before it executes instead of recalling sent history
// (herdr-app/mods/chat/queue-logic.js, store.js, chrome.js, and real host queue_edit).
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { startHost, idle, sleep } from "./harness.ts";
import {
  beginEditingQueued,
  discardEditingQueued,
  editableQueuedItems,
  editingQueuedCopy,
  pickEditableQueuedForUp,
  queuePreview,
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

const CHAINABLE_MOCK_KIT = `
  function mk(kind) {
    const node = { _kind: kind, _id: null, _children: [], _texts: [], _handlers: {}, _props: {} };
    const proxy = new Proxy(node, {
      get(target, prop) {
        if (prop in target) return target[prop];
        if (prop === "id") return (v) => { target._id = v; return proxy; };
        if (prop === "child") return (c) => {
          if (typeof c === "string" || typeof c === "number") target._texts.push(String(c));
          else if (c != null) target._children.push(c);
          return proxy;
        };
        if (prop === "children") return (arr) => {
          for (const c of arr ?? []) {
            if (typeof c === "string" || typeof c === "number") target._texts.push(String(c));
            else if (c != null) target._children.push(c);
          }
          return proxy;
        };
        if (prop === "when") return (cond, fn) => (cond ? fn(proxy) : proxy);
        if (prop === "hover") return (fn) => { fn(mk("hover")); return proxy; };
        if (prop === "on_click") return (fn) => { target._handlers.click = fn; return proxy; };
        if (prop === "on_mouse_down") return (btn, fn) => { target._handlers["down:" + btn] = fn; return proxy; };
        if (prop === "tooltip") return (v) => { target._props.tooltip = v; return proxy; };
        return () => proxy;
      },
    });
    return proxy;
  }
  export class View {}
  export const div = () => mk("div");
  export const svg = () => mk("svg");
  export const image = () => mk("image");
`;

test("Store tracks queueOrder across snapshot and patches and exposes editableQueuedForUp", async () => {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "gpui-kit" || specifier === "gpui-base" || specifier === "herdr") {
        return { url: `queue-up-mock:${specifier}`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "queue-up-mock:gpui-kit") return { format: "module", source: CHAINABLE_MOCK_KIT, shortCircuit: true };
      if (url === "queue-up-mock:gpui-base") return { format: "module", source: "import { div } from 'gpui-kit'; export const v_flex = () => div(); export const h_flex = () => div(); export const Popover = { new: () => div() }; export const Scrollbar = { new: () => div(), horizontal: () => div(), vertical: () => div() }; export const TextView = { new: () => div(), markdown: () => div() };", shortCircuit: true };
      if (url === "queue-up-mock:herdr") return { format: "module", source: "export const appHome = () => '/tmp'; export const settings = () => ({}); export const readTextFile = async () => ''; export const window = () => ({ platform: 'linux' }); export const shared = () => null;", shortCircuit: true };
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

test("beginEditingQueued + discardEditingQueued delete edited queued messages while preserving prior drafts and detaching edit chips", () => {
  // 1. Empty composer -> edit queued steer with image -> delete clears text and returns edit chips to detach.
  const imgChip = { kind: "image", path: "/tmp/att/a.png" };
  const extraChip = { kind: "file", path: "/tmp/att/voice.wav", audio: true };
  const started = beginEditingQueued(null, { lane: "steer", currentValue: "", currentChips: [], editText: "check logs" });
  assert.equal(started.mergedText, "check logs");
  assert.deepEqual(started.editingQueued, { lane: "steer", count: 1, priorText: "", priorChips: [] });

  const discarded = discardEditingQueued(started.editingQueued, "check logs edited", [imgChip, extraChip]);
  assert.equal(discarded.nextText, "");
  assert.deepEqual(discarded.keptChips, []);
  assert.deepEqual(discarded.removedChips, [imgChip, extraChip]);
  assert.equal(discarded.label, "Deleted queued steer");

  // 2. Pre-existing draft + chip in composer -> edit follow-up -> delete restores prior draft & prior chip only.
  const priorChip = { kind: "image", path: "/tmp/att/prior.png" };
  const queuedChip = { kind: "image", path: "/tmp/att/queued.png" };
  const withPrior = beginEditingQueued(null, {
    lane: "followUp",
    currentValue: "unrelated draft  ",
    currentChips: [priorChip],
    editText: "follow up item",
  });
  assert.equal(withPrior.mergedText, "unrelated draft\n\nfollow up item");

  const discardedPrior = discardEditingQueued(
    withPrior.editingQueued,
    "unrelated draft\n\nfollow up item modified",
    [priorChip, queuedChip],
  );
  assert.equal(discardedPrior.nextText, "unrelated draft");
  assert.deepEqual(discardedPrior.keptChips, [priorChip]);
  assert.deepEqual(discardedPrior.removedChips, [queuedChip]);
  assert.equal(discardedPrior.label, "Deleted queued follow-up");

  // 3. If user overwrote the whole composer including prior draft, delete clears the box cleanly.
  const replacedAll = discardEditingQueued(withPrior.editingQueued, "completely replaced", [priorChip, queuedChip]);
  assert.equal(replacedAll.nextText, "");
  assert.deepEqual(replacedAll.keptChips, [priorChip]);
  assert.deepEqual(replacedAll.removedChips, [queuedChip]);

  // 4. Pulling a second queued message into an active edit increments count and keeps original prior draft/chips.
  const second = beginEditingQueued(withPrior.editingQueued, {
    lane: "steer",
    currentValue: withPrior.mergedText,
    currentChips: [priorChip, queuedChip],
    editText: "second queued",
  });
  assert.equal(second.editingQueued.count, 2);
  assert.equal(second.editingQueued.priorText, "unrelated draft");
  assert.deepEqual(second.editingQueued.priorChips, [priorChip]);
  const secondChip = { kind: "image", path: "/tmp/att/second.png" };
  const discardedBoth = discardEditingQueued(second.editingQueued, second.mergedText, [priorChip, queuedChip, secondChip]);
  assert.equal(discardedBoth.nextText, "unrelated draft");
  assert.deepEqual(discardedBoth.keptChips, [priorChip]);
  assert.deepEqual(discardedBoth.removedChips, [queuedChip, secondChip]);
  assert.equal(discardedBoth.label, "Deleted queued messages");

  // 5. Pulling a new queued message after manually emptying the prior edit starts a fresh edit session.
  const afterEmpty = beginEditingQueued(withPrior.editingQueued, {
    lane: "followUp",
    currentValue: "   ",
    currentChips: [],
    editText: "fresh follow-up",
  });
  assert.equal(afterEmpty.mergedText, "fresh follow-up");
  assert.deepEqual(afterEmpty.editingQueued, { lane: "followUp", count: 1, priorText: "", priorChips: [] });
});

test("editingQueuedCopy reflects lane, working state, multi-edit count, and emptied edits", () => {
  assert.deepEqual(editingQueuedCopy({ lane: "steer", count: 1 }, { working: true, empty: false, enterLabel: "Enter" }), {
    title: "Editing queued steer",
    hint: "Enter steers",
    lane: "steer",
    count: 1,
  });
  assert.deepEqual(editingQueuedCopy({ lane: "followUp", count: 1 }, { working: true, empty: false, enterLabel: "Enter" }), {
    title: "Editing queued follow-up",
    hint: "Enter queues again",
    lane: "followUp",
    count: 1,
  });
  assert.deepEqual(editingQueuedCopy({ lane: "followUp", count: 1 }, { working: false, empty: false, enterLabel: "Enter" }), {
    title: "Editing queued follow-up",
    hint: "Enter sends",
    lane: "followUp",
    count: 1,
  });
  assert.deepEqual(editingQueuedCopy({ lane: "steer", count: 1 }, { working: true, empty: true, enterLabel: "Enter" }), {
    title: "Editing queued steer",
    hint: "Empty · Enter deletes",
    lane: "steer",
    count: 1,
  });
  assert.deepEqual(editingQueuedCopy({ lane: "steer", count: 2 }, { working: true, empty: false, enterLabel: "Enter" }), {
    title: "Editing queued messages",
    hint: "Enter steers",
    lane: "steer",
    count: 2,
  });
});

test("editingQueuedBar renders Delete button and triggers queue:edit-delete control on click", async () => {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "gpui-kit" || specifier === "gpui-base" || specifier === "herdr") {
        return { url: `queue-up-mock:${specifier}`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "queue-up-mock:gpui-kit") return { format: "module", source: CHAINABLE_MOCK_KIT, shortCircuit: true };
      if (url === "queue-up-mock:gpui-base") return { format: "module", source: "import { div } from 'gpui-kit'; export const v_flex = () => div(); export const h_flex = () => div(); export const Popover = { new: () => div() }; export const Scrollbar = { new: () => div(), horizontal: () => div(), vertical: () => div() }; export const TextView = { new: () => div(), markdown: () => div() };", shortCircuit: true };
      if (url === "queue-up-mock:herdr") return { format: "module", source: "export const appHome = () => '/tmp'; export const settings = () => ({}); export const readTextFile = async () => ''; export const window = () => ({ platform: 'linux' }); export const shared = () => null;", shortCircuit: true };
      return nextLoad(url, context);
    },
  });

  try {
    const modUrl = new URL("../../herdr-app/mods/chat/chrome.js", import.meta.url).href + `?t=${Date.now()}`;
    const { editingQueuedBar }: any = await import(modUrl);
    const theme = { ansi1: "#e06c75", ansi3: "#e5c07b", ansi4: "#61afef", dim: "#777777", foreground: "#ffffff", hover: "#333333" };

    // Not editing -> no bar rendered.
    assert.equal(editingQueuedBar({ editingQueued: null, composer: { value: "", chips: [] } }, theme), null);

    // Active edit -> bar renders with Delete control wired to queue:edit-delete.
    const controls: string[] = [];
    const view = {
      editingQueued: { lane: "followUp", count: 1, priorText: "", priorChips: [] },
      composer: { value: "run tests next", chips: [] },
      control: (what: string) => controls.push(what),
    };
    const bar = editingQueuedBar(view, theme, { compact: true, working: true });
    assert.equal(bar._id, "composer-edit-bar");

    const findById = (node: any, targetId: string): any => {
      if (!node || typeof node !== "object") return null;
      if (node._id === targetId) return node;
      for (const ch of node._children ?? []) {
        const hit = findById(ch, targetId);
        if (hit) return hit;
      }
      return null;
    };
    const collectTexts = (node: any): string[] => {
      if (!node || typeof node !== "object") return [];
      return [...(node._texts ?? []), ...(node._children ?? []).flatMap(collectTexts)];
    };
    const del = findById(bar, "composer-edit-delete");
    assert.ok(del, "Delete button should render inside composer-edit-bar");
    assert.ok(collectTexts(bar).some((t) => t.includes("Editing queued follow-up")));
    assert.ok(collectTexts(del).includes("Delete"));
    let stopped = false;
    del._handlers.click({}, { stop_propagation: () => { stopped = true; } });
    assert.equal(stopped, true);
    assert.deepEqual(controls, ["queue:edit-delete"]);

    // When emptied, hint tells the user Enter deletes it too.
    const emptyBar = editingQueuedBar(
      { editingQueued: { lane: "steer", count: 1, priorText: "", priorChips: [] }, composer: { value: "  ", chips: [] }, control: () => {} },
      theme,
      { compact: true, working: true },
    );
    assert.ok(collectTexts(emptyBar).some((t) => t.includes("Empty · Enter deletes")));
  } finally {
    hooks.deregister();
  }
});

test("host flow (pi): deleting a queued message after pulling it for edit detaches its image and never executes it", async () => {
  const { existsSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const SCENARIO = {
    prompts: [
      {
        match: "^work",
        once: false,
        steps: [
          { assistant: { text: "Working.", tools: [{ name: "bash", args: { command: "sleep 1" } }] } },
          { tool: { name: "bash", duration: 1000, output: "done\n" } },
          { assistant: { text: "Worked." } },
        ],
      },
    ],
  };
  const h = await startHost({ name: "q-edit-delete", scenario: SCENARIO, speed: 1 });
  try {
    const c = h.client;
    await c.waitFor(idle, 10_000);
    await c.req("send", { text: "work slowly" });
    await c.waitFor((x) => x.items.some((i: any) => i.kind === "tool" && i.status === "running"), 5000, "tool running");

    // Attach a 1x1 PNG and queue a follow-up with it.
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    const own = join(h.dir, "queued-edit-delete.png");
    writeFileSync(own, png);
    const attached = await c.req("attach_image", { path: own });
    assert.ok(attached.path && existsSync(attached.path), "attached image file should exist");

    await c.req("send", { text: "delete me while editing", images: [attached.path], mode: "followUp" });
    await c.waitFor((x) => x.state.queue.followUp.length === 1, 2000, "follow-up queued");

    // Pull it into composer for editing, then delete it (detach its image and do not re-send).
    const editId = c.state.queue.followUpIds[0];
    const pulled = await c.req("queue_edit", { message: editId });
    assert.equal(pulled.text, "delete me while editing");
    assert.deepEqual(pulled.images, [attached.path]);
    await c.waitFor((x) => x.state.queue.followUp.length === 0, 2000, "queue emptied on edit");

    const { editingQueued } = beginEditingQueued(null, { lane: "followUp", currentValue: "", currentChips: [], editText: pulled.text });
    const chips = pulled.images.map((path: string) => ({ kind: "image", path }));
    const deleted = discardEditingQueued(editingQueued, pulled.text, chips);
    assert.equal(deleted.nextText, "");
    assert.equal(deleted.removedChips.length, 1);
    for (const ch of deleted.removedChips) {
      await c.req("detach_image", { path: ch.path });
    }
    assert.equal(existsSync(attached.path), false, "detached image copy should be cleaned up");

    // Wait for the running turn to finish and confirm the deleted queued message never ran.
    await c.waitFor(idle, 10_000, "idle after initial turn");
    await sleep(250);
    const userTexts = c.items.filter((i: any) => i.kind === "user").map((i: any) => i.text);
    assert.deepEqual(userTexts, ["work slowly"]);
  } finally {
    await h.stop();
  }
});

test("queuePreview: a queued row's first lines, and whether some of the message stays out of sight", () => {
  assert.deepEqual(queuePreview("and add a test"), { lines: ["and add a test"], total: 1, long: false });
  assert.deepEqual(queuePreview("one\r\n\n  two\t2\n"), { lines: ["one", "  two  2"], total: 3, long: false });
  assert.deepEqual(queuePreview("a\nb\nc\n\nd"), { lines: ["a", "b", "c"], total: 5, long: true });
  assert.equal(queuePreview("x".repeat(80), { cols: 79 }).long, true);
  assert.equal(queuePreview("x".repeat(79), { cols: 79 }).long, false);
  assert.equal(queuePreview("x".repeat(5000)).lines[0].length, 600);
  assert.deepEqual(queuePreview(""), { lines: [], total: 1, long: false });
});
