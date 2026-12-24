// The Clean reply style: the work and play-by-play behind an answer folded into one line, the answer itself as in Full.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { Timeline, type Item } from "../../host/timeline.ts";
import { TranscriptFollower } from "../../host/providers/claude/follow.ts";
import { historyOf } from "../../host/providers/claude/history.ts";
import { ClaudeMapper } from "../../host/providers/claude/mapper.ts";
import { CLAUDE_TOOLS } from "../../host/providers/claude/tools.ts";
// @ts-expect-error plain JS mod files (no .d.ts)
import { buildRows, groupCards, isIntermediateAssistant, narrationLine, plainProgress, substantive } from "../../herdr-app/mods/chat/rows.js";

test("rows.js in Clean folds intermediate narration, hides settled thinking, wraps lone tools, and hides peeks", () => {
  const items = [
    { id: "u1", kind: "user", ts: 1000, text: "Fix the header" },
    { id: "th1", kind: "thinking", ts: 1100, text: "thinking...", streaming: false, durationMs: 500 },
    { id: "a-mid", kind: "assistant", ts: 1200, text: "Let me check the files first.", streaming: false, stopReason: "toolUse" },
    { id: "t1", kind: "tool", ts: 1300, toolCallId: "tc1", name: "read", title: "Read a.ts", status: "running", detail: { type: "read", path: "a.ts" } },
    { id: "u-bang", kind: "tool", ts: 1400, toolCallId: "you-1", name: "bash", title: "$ ls", status: "done", detail: { type: "bash", command: "ls" } },
    { id: "t2", kind: "tool", ts: 1500, toolCallId: "tc2", name: "edit", title: "Edit a.ts", status: "done", durationMs: 1200, detail: { type: "edit", path: "a.ts" } },
    { id: "a-final", kind: "assistant", ts: 3000, text: "Header fixed.", streaming: false, stopReason: "stop", model: "claude", durationMs: 2000 },
  ];

  assert.equal(isIntermediateAssistant(items, 2), true);
  assert.equal(isIntermediateAssistant(items, 6), false);

  const plainRows = buildRows(items, { phase: "idle" }, { plainMode: true });
  // Expect: user u1, folded work group (th1 + a-mid + t1), user's ! card u-bang, folded single-tool group (t2), final assistant a-final
  assert.deepEqual(
    plainRows.map((r: any) => `${r.kind}:${r.id}`),
    ["item:u1", "group:g-th1", "item:u-bang", "group:g-t2", "item:a-final"],
  );
  // Closed work groups hide live tool peeks in Clean
  assert.deepEqual(groupCards(plainRows[1], false, plainRows.children, true), []);
  assert.equal(groupCards(plainRows[1], false, plainRows.children, false).length, 1);

  // Settled thinking-only turn is omitted in Clean
  const thinkOnly = buildRows(
    [
      { id: "u1", kind: "user", ts: 1, text: "Hi" },
      { id: "th", kind: "thinking", ts: 2, text: "hmm", streaming: false },
      { id: "a", kind: "assistant", ts: 3, text: "Hello!", streaming: false },
    ],
    { phase: "idle" },
    { plainMode: true },
  );
  assert.deepEqual(thinkOnly.map((r: any) => r.id), ["u1", "a"]);
});

test("Clean draws a reply just as Full does, wraps its error, and says a failed step without the red", async () => {
  const gpuiKitSrc = `
    function node(kind) {
      const n = { kind, calls: [], kids: [] };
      const p = new Proxy(n, {
        get(t, prop) {
          if (prop in t) return t[prop];
          if (prop === "child") return (c) => { if (c != null) t.kids.push(c); return p; };
          if (prop === "children") return (cs) => { for (const c of cs ?? []) if (c != null) t.kids.push(c); return p; };
          if (prop === "when") return (on, fn) => (on ? fn(p) : p);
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
    export const TextView = new Proxy({}, {
      get: () => (id, text) => div().id(id).child(String(text ?? "").replace(/\\\\([\\\\\`*_{}[\\]()#+\\-.!~|<>])/g, "$1")),
    });
  `;
  const herdrSrc = `
    export const appHome = () => "/tmp/herdr-test-home";
    export const settings = () => ({});
  `;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "gpui-kit" || specifier === "gpui-base" || specifier === "herdr") {
        return { url: "clean-cards-mock:" + specifier, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "clean-cards-mock:gpui-kit") return { format: "module", source: gpuiKitSrc, shortCircuit: true };
      if (url === "clean-cards-mock:gpui-base") return { format: "module", source: gpuiBaseSrc, shortCircuit: true };
      if (url === "clean-cards-mock:herdr") return { format: "module", source: herdrSrc, shortCircuit: true };
      return nextLoad(url, context);
    },
  });
  try {
    const cardsUrl = new URL("../../herdr-app/mods/chat/cards.js", import.meta.url).href + "?t=" + Date.now();
    const { row } = await import(cardsUrl);
    const hasCall = (n: any, name: string, ...args: unknown[]) =>
      n?.calls?.some(([k, a]: [string, unknown[]]) => k === name && (args.length === 0 || JSON.stringify(a) === JSON.stringify(args)));
    const findNode = (n: any, pred: (x: any) => boolean): any => {
      if (!n || typeof n !== "object") return null;
      if (pred(n)) return n;
      for (const k of n.kids ?? []) {
        const hit = findNode(k, pred);
        if (hit) return hit;
      }
      return null;
    };
    const findParent = (n: any, target: any): any => {
      if (!n || typeof n !== "object") return null;
      if ((n.kids ?? []).includes(target)) return n;
      for (const k of n.kids ?? []) {
        const hit = findParent(k, target);
        if (hit) return hit;
      }
      return null;
    };

    const t = {
      background: "#1e1222", foreground: "#eeeeef", muted: "#9c96a0", dim: "#6c6472",
      border: "#ffffff18", accent: "#f1a3f0", hover: "#ffffff10", surface: "#241828",
      ansi1: "#f69088", ansi2: "#69be7d", ansi3: "#cea655", ansi4: "#7faeed", ansi5: "#e191d1", ansi6: "#4cbbbe",
      blocked: "#f0a050", working: "#7faeed",
    };
    const ctx: any = {
      t, mono: "JetBrains Mono", expanded: new Set(), full: new Map(), cwd: "/tmp", colW: 420, now: 1_700_000_000_000,
      line: "#ffffff12", codeBg: "#241828", plainMode: true, plainStep: null, children: new Map(), hover: null,
      toggle: () => {}, copy: () => {}, copied: () => false, modelName: (m: string) => m, setHover: () => {},
    };

    /** What was drawn, functions left out, to compare two drawings. */
    const drawn = (n: any): unknown => (n && typeof n === "object" && n.calls
      ? [n.kind, n.calls.map(([k, a]: [string, unknown[]]) => [k, a.map((x) => (typeof x === "function" ? "fn" : x))]), n.kids.map(drawn)] : n);
    const reply = {
      id: "a1", kind: "assistant", ts: 1_700_000_000_000, streaming: false, stopReason: "stop",
      text: "Fixed the crash in `src/app.ts`.\n\n## Verification\n- 1 failed\n\nWhich one first?",
      blocks: [
        { type: "markdown", text: "Fixed the crash in `src/app.ts`.\n\n## Verification\n- 1 failed\n\nWhich one first?" },
        { type: "code", lang: "bash", code: "! make demo", open: false },
      ],
    };
    const shown = (item: any, plainMode: boolean, footer: any = null) => row({ id: item.id, kind: "item", gap: 0, slot: true, item, footer }, { ...ctx, plainMode });
    for (const item of [reply, { ...reply, blocks: undefined }, { ...reply, stopReason: "length" }]) {
      assert.deepEqual(drawn(shown(item, true)), drawn(shown(item, false)));
      assert.ok(findNode(shown(item, true), (n) => (n.kids ?? []).some((k: unknown) => typeof k === "string" && k.includes("Which one first?"))));
    }
    // The run's footer (model, time, tokens) is Full's.
    const footer = { model: "demo-model", ms: 2000, output: 10, input: 5 };
    const foot = (plainMode: boolean) => findNode(shown(reply, plainMode, footer), (n) => hasCall(n, "id", "foot-a1"));
    assert.ok(foot(false));
    assert.equal(foot(true), null);

    const errorTree = shown({ ...reply, stopReason: "error", error: "A very long error message returned by the upstream provider that must wrap cleanly inside the view area." }, true);
    const errTextView = findNode(errorTree, (n) => (n.kids ?? []).some((k: unknown) => typeof k === "string" && k.includes("upstream provider")));
    assert.ok(errTextView, "renders assistant error text");
    assert.ok(hasCall(errTextView, "selectable", true), "assistant error text is selectable");
    const errText = findParent(errorTree, errTextView);
    assert.ok(hasCall(errText, "whitespace_normal"), "error text wraps");
    assert.ok(hasCall(errText, "flex_1") && hasCall(errText, "min_w", 0), "error text shrinks inside flex row");

    // A step that failed on the way: the work line says so, in red only in Full.
    const work = { id: "g-w", kind: "group", gap: 0, items: [{ id: "w", kind: "tool", ts: 1, name: "Bash", title: "grep x", status: "error", detail: { type: "bash", command: "grep x" } }] };
    for (const [plainMode, words, color] of [[true, "· 1 step failed", t.dim], [false, "· 1 failed", t.ansi1]] as const) {
      const said = findNode(row(work, { ...ctx, plainMode, groupOpen: () => false, groupAnim: () => null }), (n) => (n.kids ?? []).includes(words));
      assert.ok(said && hasCall(said, "text_color", color), words);
    }
  } finally {
    hooks.deregister();
  }
});

// ---------------------------------------------------------------- Clean and Claude Code's timelines
// Made-up sessions in Claude Code's own record shapes (one transcript record per content block, each carrying its
// message's stop reason, as 2.1.330 writes them), driven through the adapter's real readers: the history
// (history.ts), the terminal view's follower (follow.ts) and the live stream (mapper.ts). Every text is test text.

type Rec = Record<string, any>;
const FILE = "/tmp/clean-test/-tmp-demo/5e1f0c2a-0000-4000-8000-0000000000p1.jsonl";
const ANSWER_1 = "Fixed: the header title now wraps on narrow windows instead of running under the buttons.";
const ANSWER_2 = "The other session's report needs nothing more from this change.";

/** Records with a parent chain (the history's active branch), a timestamp each. */
function chain() {
  let n = 0;
  const base = () => ({ parentUuid: n ? `r${n}` : null, uuid: `r${++n}`, timestamp: `2026-11-30T09:00:${String(n).padStart(2, "0")}.000Z`, sessionId: "s", cwd: "/tmp/demo" });
  const prompt = (text: string, extra: Rec = {}) => ({ ...base(), type: "user", message: { role: "user", content: text }, ...extra });
  const asst = (id: string, block: Rec, stop: string) => ({ ...base(), type: "assistant", message: { id, model: "claude-opus-5-5", role: "assistant", content: [block], stop_reason: stop, usage: { input_tokens: 9, output_tokens: 4 } } });
  const result = (id: string, content: unknown, extra: Rec = {}) => ({ ...base(), type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] }, ...extra });
  const system = (subtype: string) => ({ ...base(), type: "system", subtype });
  return { base, prompt, asst, result, system };
}

/** sig("narration"): a thinking block's signature naming it Code Mode's narration (mapper.ts isNarration). */
function sig(kind: string): string {
  const k = [...Buffer.from(kind)], inner = [0x08, 0x14, 0x42, k.length, ...k], mid = [0x0a, inner.length, ...inner];
  return Buffer.from([0x08, 0x04, 0x12, mid.length, ...mid]).toString("base64");
}

/**
 * A fix with play-by-play, its answer; then another Claude session's message wakes the agent. Claude Code writes that
 * message as an `isMeta` user record (origin "peer"), which is no prompt of the person's: the follow-up's Bash comes
 * with no user item before it, and its own answer after.
 */
function peerWakeSession(): Rec[] {
  const { prompt, asst, result, system } = chain();
  return [
    prompt("Fix the header overflow"),
    asst("m1", { type: "thinking", thinking: "Look at the header first.", signature: sig("thinking") }, "tool_use"),
    asst("m1", { type: "text", text: "Let me look at the header styles in `src/header.css` first." }, "tool_use"),
    asst("m1", { type: "tool_use", id: "toolu_read", name: "Read", input: { file_path: "/tmp/demo/src/header.css" } }, "tool_use"),
    result("toolu_read", "1\t.title { white-space: nowrap }", { toolUseResult: { type: "text", file: { filePath: "/tmp/demo/src/header.css", content: ".title {}" } } }),
    asst("m2", { type: "text", text: "I'll let the title wrap instead." }, "tool_use"),
    asst("m2", { type: "tool_use", id: "toolu_edit", name: "Edit", input: { file_path: "/tmp/demo/src/header.css", old_string: "nowrap", new_string: "normal" } }, "tool_use"),
    result("toolu_edit", "The file was updated."),
    asst("m3", { type: "text", text: ANSWER_1 }, "end_turn"),
    system("turn_duration"),
    prompt("Another Claude session sent a message: the build on main is green.", { isMeta: true, origin: { kind: "peer" } }),
    asst("m4", { type: "tool_use", id: "toolu_bash", name: "Bash", input: { command: "git log -1" } }, "tool_use"),
    result("toolu_bash", "abc123 made-up commit"),
    asst("m5", { type: "text", text: ANSWER_2 }, "end_turn"),
  ];
}

/**
 * Code Mode: narration Claude Code writes as thinking (its signature says "narration"), a REPL script and a Poll, the
 * answer; then a script it left running settles after the turn and wakes the agent through the session's queue and an
 * attachment (no user record), and it checks again and answers again.
 */
function codeModeWakeSession(): Rec[] {
  const { base, prompt, asst, result } = chain();
  const ended = (n: number) => `<event kind="repl-eval" eval="${n}" ms="12" status="settled">\n<result>a made-up result</result>\n</event>`;
  return [
    prompt("Run the made-up suite and the slow build"),
    asst("c1", { type: "thinking", thinking: "Starting the suite and the slow build.", signature: sig("narration") }, "tool_use"),
    asst("c1", { type: "tool_use", id: "toolu_repl", name: "REPL", input: { code: "await $`make test`", description: "Run the made-up suite" } }, "tool_use"),
    asst("c1", { type: "tool_use", id: "toolu_poll", name: "Poll", input: {} }, "tool_use"),
    result("toolu_repl", "(dispatched #7)"),
    result("toolu_poll", ended(7)),
    asst("c2", { type: "text", text: "The made-up suite passed; the slow build is still running and I'll report when it ends." }, "end_turn"),
    { type: "queue-operation", operation: "enqueue", timestamp: "2026-11-30T09:01:00.000Z", content: ended(8) },
    { ...base(), type: "attachment", attachment: { type: "poll_events", envelopes: [ended(8)] } },
    asst("c3", { type: "thinking", thinking: "The slow build ended; checking its log.", signature: sig("narration") }, "tool_use"),
    asst("c3", { type: "tool_use", id: "toolu_poll2", name: "Poll", input: {} }, "tool_use"),
    result("toolu_poll2", "(no pending events)"),
    asst("c4", { type: "text", text: "The slow build finished too, with no warnings." }, "end_turn"),
  ];
}

const rowIds = (items: Item[], phase = "idle") =>
  (buildRows(items, { phase }, { plainMode: true }) as any[]).map((r) => (r.kind === "item" ? `${r.item.kind}:${r.item.text ?? r.item.name}` : r.kind));

const answerRows = (items: Item[], phase = "idle") => (buildRows(items, { phase }, { plainMode: true }) as any[])
  .filter((r) => r.kind === "item" && r.item.kind === "assistant").map((r) => r.item.text);

test("Clean: a finished answer stays when another session wakes Claude with no prompt (history and terminal view)", () => {
  const recs = peerWakeSession();
  const hist = new Timeline("/tmp/demo", null, CLAUDE_TOOLS);
  hist.load(historyOf(recs, FILE));
  assert.equal(hist.items.filter((i) => i.kind === "user").length, 1, "the peer's message is no prompt of the person's");
  assert.deepEqual(rowIds(hist.items), [
    "user:Fix the header overflow", "group", `assistant:${ANSWER_1}`, "group", `assistant:${ANSWER_2}`,
  ]);

  // The terminal view follows the same records as Claude Code writes them: the first answer, once it lands, is never
  // folded away again, whatever comes after it.
  const live = new Timeline("/tmp/demo", null, CLAUDE_TOOLS);
  const f = new TranscriptFollower(FILE);
  live.apply({ type: "run_started" });
  let landed = false;
  for (const r of recs) {
    for (const ev of f.feed(r)) live.apply(ev);
    landed ||= live.items.some((i) => i.kind === "assistant" && i.text === ANSWER_1);
    if (landed) assert.ok(answerRows(live.items, "working").includes(ANSWER_1), `after ${r.uuid}`);
  }
  for (const ev of f.close()) live.apply(ev);
  assert.deepEqual(answerRows(live.items), [ANSWER_1, ANSWER_2]);
  // Play-by-play stays in the work group, as before.
  const groups = (buildRows(live.items, { phase: "idle" }, { plainMode: true }) as any[]).filter((r) => r.kind === "group");
  assert.ok(groups[0].items.some((x: any) => x.kind === "assistant" && /header styles/.test(x.text)));
});

test("Clean: Code Mode's narration folds with its REPL and Poll; a script settling after the answer doesn't take the answer", () => {
  const recs = codeModeWakeSession();
  const hist = new Timeline("/tmp/demo", null, CLAUDE_TOOLS);
  hist.load(historyOf(recs, FILE));
  const want = ["The made-up suite passed; the slow build is still running and I'll report when it ends.", "The slow build finished too, with no warnings."];
  assert.deepEqual(answerRows(hist.items), want);
  const live = new Timeline("/tmp/demo", null, CLAUDE_TOOLS);
  const f = new TranscriptFollower(FILE);
  for (const r of recs) for (const ev of f.feed(r)) live.apply(ev);
  for (const ev of f.close()) live.apply(ev);
  assert.deepEqual(answerRows(live.items), want);
  // Narration (thinking with a narration signature) is the agent's text, folded as play-by-play.
  const rows = buildRows(live.items, { phase: "idle" }, { plainMode: true }) as any[];
  assert.ok(rows.find((r) => r.kind === "group").items.some((x: any) => x.kind === "assistant" && x.text === "Starting the suite and the slow build."));
});

test("Clean: the live stream (claude -p): an autonomous turn with no replayed prompt leaves the earlier answer alone", () => {
  const m = new ClaudeMapper();
  const tl = new Timeline("/tmp/demo", null, CLAUDE_TOOLS);
  const feed = (rec: Rec) => { for (const ev of m.map(rec)) tl.apply(ev); };
  const se = (event: Rec) => feed({ type: "stream_event", event });
  const message = (id: string, blocks: Rec[], stop: string) => {
    se({ type: "message_start", message: { id, model: "claude-opus-5-5", usage: { input_tokens: 5 } } });
    blocks.forEach((b, index) => {
      se({ type: "content_block_start", index, content_block: b.type === "tool_use" ? { type: "tool_use", id: b.id, name: b.name, input: {} } : { type: b.type, text: "" } });
      if (b.type === "text") se({ type: "content_block_delta", index, delta: { type: "text_delta", text: b.text } });
      feed({ type: "assistant", message: { id, model: "claude-opus-5-5", role: "assistant", content: [b] } });
      se({ type: "content_block_stop", index });
    });
    se({ type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: 3 } });
    se({ type: "message_stop" });
  };
  tl.apply({ type: "user_message", text: "Fix the header overflow", images: 0, source: "composer" });
  message("m1", [{ type: "text", text: "Let me check the header first." }, { type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "/tmp/demo/a.css" } }], "tool_use");
  feed({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "x" }] } });
  // Streaming: the answer shows as it comes (no tool after it), never folded mid-sentence.
  se({ type: "message_start", message: { id: "m2", model: "claude-opus-5-5" } });
  se({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
  se({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Fixed: the header" } });
  assert.deepEqual(answerRows(tl.items, "working"), ["Fixed: the header"]);
  assert.equal(plainProgress(tl.items), "Writing");
  se({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: ANSWER_1.slice("Fixed: the header".length) } });
  feed({ type: "assistant", message: { id: "m2", model: "claude-opus-5-5", role: "assistant", content: [{ type: "text", text: ANSWER_1 }] } });
  se({ type: "content_block_stop", index: 0 });
  se({ type: "message_delta", delta: { stop_reason: "end_turn" } });
  se({ type: "message_stop" });
  feed({ type: "result", subtype: "success", is_error: false, result: ANSWER_1 });
  // A background task wakes it with no prompt replayed: more tools, then a second answer.
  message("m3", [{ type: "tool_use", id: "toolu_2", name: "Bash", input: { command: "make check" } }], "tool_use");
  assert.deepEqual(answerRows(tl.items, "working"), [ANSWER_1]);
  assert.equal(plainProgress(tl.items), "Running a command");
  feed({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_2", content: "ok" }] } });
  message("m4", [{ type: "text", text: ANSWER_2 }], "end_turn");
  assert.deepEqual(answerRows(tl.items), [ANSWER_1, ANSWER_2]);
});

test("Clean keeps words for the person mid-turn: before a question or a plan, a command to run, a heading or a list", () => {
  const u = { id: "u1", kind: "user", ts: 1, text: "Plan the login fix" };
  const tool = (id: string, name: string, status = "done") => ({ id, kind: "tool", ts: 3, toolCallId: `tc-${id}`, name, title: name, status, detail: { type: "generic", tool: name } });
  const ask = [u,
    { id: "a1", kind: "assistant", ts: 2, text: "There are two ways to fix this: retry the request, or refresh the token first.", streaming: false, stopReason: "toolUse" },
    tool("q", "AskUserQuestion"),
    { id: "a2", kind: "assistant", ts: 4, text: "Going with the token refresh.", streaming: false, stopReason: "stop" }];
  assert.deepEqual(answerRows(ask as any), ["There are two ways to fix this: retry the request, or refresh the token first.", "Going with the token refresh."]);
  const plan = [u, { id: "a1", kind: "assistant", ts: 2, text: "Here is how I'd do it.", streaming: false, stopReason: "toolUse" }, tool("p", "ExitPlanMode")];
  assert.equal(isIntermediateAssistant(plan, 1, { working: true }), false);
  const run = "Restart the helper so it picks this up:\n\n```\n! systemctl --user restart demo-helper\n```\n\nI'll keep checking the logs meanwhile.";
  const bang = [u, { id: "a1", kind: "assistant", ts: 2, text: run, streaming: false, stopReason: "toolUse" }, tool("b", "Bash"),
    { id: "a2", kind: "assistant", ts: 4, text: "The logs are clean.", streaming: false, stopReason: "stop" }];
  assert.deepEqual(answerRows(bang as any), [run, "The logs are clean."]);
  assert.equal(substantive("## What changed\nThe title wraps."), true);
  assert.equal(substantive("- one\n- two\n- three"), true);
  assert.equal(substantive("Should I release it?"), true);
  assert.equal(substantive("Let me check the files first."), false);
  assert.equal(substantive("x".repeat(600)), true);
  assert.equal(substantive("![shot](/tmp/a.png)"), true);
});

test("Clean: an interrupted run's last words show once it stops; while it works they are the progress line", () => {
  const items = [
    { id: "u1", kind: "user", ts: 1, text: "Tidy the logs" },
    { id: "a1", kind: "assistant", ts: 2, text: "Now I'll trim the **old** entries in `logs/app.log` before archiving.", streaming: false, stopReason: "toolUse" },
    { id: "t1", kind: "tool", ts: 3, toolCallId: "tc1", name: "Bash", title: "rm old", status: "running", detail: { type: "bash", command: "rm old" } },
  ] as any[];
  assert.deepEqual(rowIds(items, "working"), ["user:Tidy the logs", "group", "activity"]);
  assert.equal(plainProgress(items), "Now I'll trim the old entries in logs/app.log before archiving.");
  items[2] = { ...items[2], status: "error" };
  items.push({ id: "a2", kind: "assistant", ts: 4, text: "", streaming: false, stopReason: "aborted", error: "Interrupted" });
  assert.deepEqual(answerRows(items), ["Now I'll trim the **old** entries in `logs/app.log` before archiving.", ""]);
});

test("plainProgress and narrationLine: the agent's own sentence whole, else a step's kind, never its command or tool name", () => {
  assert.equal(narrationLine("Let me check `src/header.css` and [the guide](https://example.com) first. Then more."), "Let me check src/header.css and the guide first.");
  assert.equal(narrationLine("I'll set **MAX_TRIES** in `net/retry.ts:40` to 3."), "I'll set MAX_TRIES in net/retry.ts:40 to 3.");
  assert.equal(narrationLine("```bash\nls\n```"), "");
  assert.equal(narrationLine("a".repeat(300)).length, 120);
  const base = [{ id: "u", kind: "user", ts: 1, text: "Go" }];
  const t = (status: string, detail: any, name = "Bash") => ({ id: `t-${name}`, kind: "tool", ts: 2, toolCallId: `tc-${name}`, name, title: "npm test --watch=false", status, detail });
  assert.equal(plainProgress([...base, t("running", { type: "bash", command: "npm test" })]), "Running a command");
  assert.equal(plainProgress([...base, t("running", { type: "read", path: "/x" }, "Read")]), "Reading files");
  assert.equal(plainProgress([...base, t("running", { type: "generic", tool: "Poll" }, "Poll")]), "Waiting for a script");
  assert.equal(plainProgress([...base, t("running", { type: "generic", tool: "mcp" }, "mcp__x__y")]), "Working");
  assert.equal(plainProgress([...base, t("done", { type: "bash", command: "x" })]), null);
  // The person's own `!` command is no step of the agent's.
  assert.equal(plainProgress([...base, { ...t("running", { type: "bash", command: "ls" }), toolCallId: "you-bash-1" }]), null);
  assert.equal(plainProgress([]), null);
});
