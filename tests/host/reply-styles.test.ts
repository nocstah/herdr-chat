import { test } from "node:test";
import assert from "node:assert/strict";
import { idle, startHost } from "./harness.ts";
import { Chat } from "../../host/chat.ts";
import { Timeline, type PlainSummary } from "../../host/timeline.ts";
import { PlainSimplifier, substantive, type SimplifyRunner } from "../../host/plain.ts";
// @ts-expect-error standalone JavaScript mod
import { plainDisplayOf, displayedText, styleOptions, usesRewrite } from "../../herdr-app/mods/chat/plain-prune.js";
// @ts-expect-error standalone JavaScript mod
import { replyStyleOf, withReplyStyle } from "../../herdr-app/mods/new-chat/first-face.js";
// @ts-expect-error standalone JavaScript mod
import { checkEvidence } from "../../herdr-app/mods/chat/plain-policy.js";

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const raw = "Improved sync in src/sync.ts.\n\n## Verification\n- 12 passed.";
const summary = { state: "ready", text: "The app saves faster because only your edits are sent.", simpleText: "Saving is faster." };

test("style settings, local cleanup, shared summary and per-message original", () => {
  const item = { text: raw, plain: summary };
  const choices = styleOptions(null, "plain");
  assert.deepEqual(choices.map((x: any) => x.value), ["full", "clean", "plain", "simple", "default"]);
  assert.equal(choices[4].current, true);
  for (const style of ["full", "clean", "plain", "simple"]) {
    assert.equal(replyStyleOf(withReplyStyle({}, style)), style);
    assert.equal(usesRewrite(style), ["plain", "simple"].includes(style));
    assert.equal(plainDisplayOf(item, { style, showRaw: true }).text, raw);
  }
  assert.equal(plainDisplayOf(item, { style: "full" }).text, raw);
  assert.equal(plainDisplayOf(item, { style: "clean" }).text, "Improved sync.");
  assert.equal(plainDisplayOf(item, { style: "plain" }).text, summary.text);
  assert.equal(plainDisplayOf(item, { style: "simple" }).text, summary.simpleText);
  assert.equal(plainDisplayOf({ text: raw, plain: { state: "pending" } }, { style: "clean" }).status, null);
  assert.equal(plainDisplayOf({ text: raw, plain: { state: "ready", literal: true } }, { style: "simple" }).text, raw);
});

test("100 synthetic replies preserve decisions through cleanup and never infer success from missing evidence", () => {
  const results = [
    "Tests were skipped.", "Tests not run.", "No tests were run.", "3 skipped.", "1 fail, 24 pass.",
    "Browser tests timed out.", "Build failed.", "2 tests failed.", "Unable to run tests.", "Not verified.",
    "Tests are pending.", "I haven't checked this yet.", "Checks blocked by an outage.", "ยังไม่ได้ทดสอบ",
    "No se ejecutaron las pruebas.", "I didn't run tests.", "Run these after a restart.", "0 passed.", "未测试", "12 passed, 1 skipped.",
  ];
  for (const section of ["Verification", "Tests", "Checks", "Test results", "Testing"]) {
    for (const result of results) {
      const decision = "Should I deploy to `staging` or production?";
      const text = "Waiting.\n\n## " + section + "\n" + result + "\n\n" + decision;
      for (const style of ["clean", "plain", "simple"]) {
        for (const state of ["pending", "fallback"]) {
          const d = plainDisplayOf({ text, plain: { state } }, { style });
          assert.ok(d.text.includes(decision), text);
          assert.ok(d.text.includes(result), text);
          assert.ok(!d.verified || d.hasIssues, text);
          assert.ok(!displayedText(d).includes("Updates applied."), text);
        }
      }
    }
  }
  assert.equal(checkEvidence("## Tests\n- 3 passed, 0 failed.").status, "passed");
  assert.equal(checkEvidence("## Tests\n- 3 passed, 1 skipped.").status, "partial");
  assert.equal(checkEvidence("The build failed.\n## Tests\n- 3 passed.").status, "failed");
  assert.equal(checkEvidence("## Checks\nNot run.").status, "unverified");
  assert.equal(checkEvidence("## Checks\nRun these tomorrow.").status, "unknown");
});

test("guarded copy includes the source failure even when a model incorrectly claimed success", () => {
  for (const style of ["clean", "plain", "simple"]) {
    const d = plainDisplayOf({ text: "Done.\n## Tests\n1 failed.", plain: { ...summary, verified: "All tests passed." } }, { style });
    assert.ok(d.hasIssues);
    assert.match(displayedText(d), /failed/);
    assert.doesNotMatch(displayedText(d), /passed/);
  }
});

test("files, inline commands, mixed blocks and previews survive offline cleanup", () => {
  const text = "Report [download](file:///tmp/report.pdf)\nRun `! cat src/report.txt` here.\n## Tests\n- 2 passed\n\nOpen http://localhost:4040/\n```sh\n# laptop only\n! echo ok\n```";
  const d = plainDisplayOf({ text }, { style: "clean" });
  for (const s of ["file:///tmp/report.pdf", "`! cat src/report.txt`", "http://localhost:4040/", "# laptop only\n! echo ok"]) assert.ok(d.text.includes(s));
});

test("Clean preserves a requested script, downloadable paths and choices before a decision", () => {
  for (const line of [
    "Here's your script.\n```py\nprint('hello')\n```",
    "Download the report at out/report.pdf",
    "Run ! cat src/log.ts",
    "Read https://example.com/help/src/app.js",
    "## Technical details\n- Wait a day\n- Release now\nWhich do you prefer?",
    "## Build output\nBuild failed.",
  ]) {
    const d = plainDisplayOf({ text: "Summary.\n" + line }, { style: "clean" });
    assert.ok(d.text.replace(/\n\n/g, "\n").includes(line.replace(/^## .+\n/, "")), d.text);
  }
  assert.ok(substantive("Should I release it?"));
});

function host(runner: SimplifyRunner) {
  const chat = Object.create(Chat.prototype);
  chat.state = { phase: "idle" };
  chat.adapter = { id: "codex" };
  chat.schedule = () => {};
  chat.timeline = new Timeline("/tmp");
  chat.plain = new PlainSimplifier({ runner, onUpdate: (id, value) => chat.applyPlainSummary(id, value) });
  for (let i = 1; i <= 10; i++) chat.timeline.add({ id: String(i), kind: "assistant", text: raw, streaming: false, stopReason: "stop" });
  return chat;
}

test("history prioritizes newest, host blocks disabled work and retries a changed space", async () => {
  const order: string[] = [];
  const chat = host(async job => { order.push(job.itemId); return { ok: true, markdown: "Saved.", simpleMarkdown: "Done." }; });
  chat.setPlainMode(false, "a");
  assert.equal(chat.simplifyItem("2", "a", true).queued, false);
  chat.setPlainMode(true, "a");
  await tick();
  assert.deepEqual(order, ["10", "9", "8", "7", "6", "5", "4", "3"]);
  assert.equal(chat.timeline.get("10").plain.simpleText, "Done.");
  chat.setPlainMode(true, "a");
  await tick();
  assert.equal(order.length, 8);
  chat.setPlainMode(true, "b");
  await tick();
  assert.equal(order.length, 16);
  chat.timeline.get("10").text = "A different answer in src/main.ts.";
  chat.setPlainMode(true, "b");
  await tick();
  assert.equal(order.length, 17);
  chat.setPlainMode(false, "b");
  assert.equal(chat.timeline.get("10").plain, undefined);
});

test("reset clears pending history beyond the backfill and discards late completions", async () => {
  let done!: () => void;
  const chat = host(() => new Promise(resolve => { done = () => resolve({ ok: true, markdown: "stale" }); }));
  chat.setPlainMode(true, "a");
  chat.simplifyItem("1", "a");
  assert.equal(chat.timeline.get("1").plain.state, "pending");
  chat.setPlainMode(false, "a");
  done(); await tick();
  for (const it of chat.timeline.items) assert.equal(it.plain, undefined);
});

test("explicit retry replaces a failed request and literal answers never leave the host", async () => {
  const states: PlainSummary[] = [];
  let count = 0;
  const queue = new PlainSimplifier({
    runner: async () => ++count === 1 ? { ok: false } : { ok: true, markdown: "Saved." },
    onUpdate: (_, s) => states.push(s),
  });
  const job = { itemId: "1", text: raw };
  queue.enqueue(job); await tick();
  assert.equal(states.at(-1)?.state, "fallback");
  queue.enqueue({ ...job, force: true }); await tick();
  assert.equal(states.at(-1)?.text, "Saved.");
  queue.enqueue({ ...job, userPrompt: "Draft an email" });
  assert.equal(states.at(-1)?.literal, true);
  assert.equal(count, 2);
});

test("partial results, qualifications and quoted successes are never green", () => {
  for (const result of [
    "8 passed out of 10.", "8 passed (out of 10).", "8 passed, 2 ignored.",
    "Tests passed. CI is running.", "9 passed.\n## Failed tests",
    "8 of 10 tests passed.", "0/12 passed.", "3 passed, 2 cancelled.", "10 passed, 1 canceled.",
    "Tests passed locally, but CI is still running.", "I can't say the tests passed.", "Tests might have passed.",
    "9 passed.\n## Browser tests not run", "5 passed.\n## Integration checks cancelled",
    "Tests passed, except the manual checks.", "> All tests passed.", "Tests passed. CI pending.",
  ]) {
    const text = "Updated.\n## Verification\n" + result;
    const clean = plainDisplayOf({ text }, { style: "clean" });
    assert.notEqual(checkEvidence(text).status, "passed", result);
    assert.ok(clean.text.includes(result), result);
  }
  assert.equal(checkEvidence("8/8 tests passed.").label, "8 passed.");
  assert.equal(checkEvidence("8 passed out of 8.").label, "8 passed.");
  assert.equal(checkEvidence("8 passed, 0 ignored.").label, "8 passed.");
  assert.equal(checkEvidence("3 passed, 0 cancelled.").status, "passed");
});

test("unknown space, interrupted answers, out-of-scope retries and old prompts stay local", async () => {
  const sent: string[] = [];
  const chat = host(async job => { sent.push(job.itemId); return { ok: false }; });
  for (const value of [null, undefined, "", " ", "x/y", "x".repeat(129)]) {
    assert.equal(chat.setPlainMode(true, value).enabled, false);
  }
  assert.equal(sent.length, 0);
  chat.timeline.get("10").stopReason = "length";
  chat.timeline.get("9").stopReason = "aborted";
  chat.timeline.get("8").error = "Stopped";
  chat.setPlainMode(true, "a");
  await tick();
  assert.ok(sent.every(id => Number(id) < 8));
  for (const space of [null, undefined, "", "b"]) assert.equal(chat.simplifyItem("7", space, true).queued, false);
  chat.timeline.add({ id: "u1", kind: "user", text: "Earlier question", source: "composer" });
  chat.timeline.add({ id: "u2", kind: "user", text: "", source: "composer" });
  assert.equal(chat.precedingUserPrompt(chat.timeline.items.length), undefined);
  chat.timeline.add({ id: "u3", kind: "user", text: "App metadata", source: "system" });
  assert.equal(chat.precedingUserPrompt(chat.timeline.items.length), undefined);
});

test("changed and removed messages do not receive queued or late results", async () => {
  let finish!: () => void;
  const live = new Set(["one", "two", "three"]);
  const ran: string[] = [], ready: string[] = [];
  const q = new PlainSimplifier({
    isCurrent: job => live.has(job.itemId),
    runner: async job => {
      ran.push(job.itemId);
      if (job.itemId === "one") await new Promise<void>(resolve => { finish = resolve; });
      return { ok: true, markdown: "Done." };
    },
    onUpdate: (id, value) => { if (value.state === "ready") ready.push(id); },
  });
  for (const id of live) q.enqueue({ itemId: id, text: raw, history: true });
  live.delete("one"); live.delete("two");
  finish(); await tick();
  assert.deepEqual(ran, ["one", "three"]);
  assert.deepEqual(ready, ["three"]);
});

test("last requesting window disconnects and cancels the host rewrite subscription", async () => {
  const h = await startHost({ name: "style-scope", scenario: { default: [{ assistant: { text: raw } }] },
    env: { HERDR_CHAT_AGENTCTL: "/nonexistent/disposable-agentctl" } });
  try {
    const c = h.client;
    await c.waitFor(idle, 10000);
    const first = await h.connect("mod");
    const second = await h.connect("mod");
    for (const view of [first, second]) await view.req("set_plain_mode", { enabled: true, space: "test" });
    await c.req("set_plain_mode", { enabled: false, space: "test" });
    first.close();
    await c.req("send", { text: "What's new?" });
    const answer = () => h.items("assistant").at(-1);
    await c.waitFor(() => answer()?.plain?.state === "fallback", 5000, "fallback");
    assert.equal((await c.req("simplify_item", { space: "test", item: answer().id, force: true })).queued, false);
    second.close();
    await c.waitFor(() => !answer()?.plain, 5000, "subscription cleared");
  } finally { await h.stop(); }
});

test("interrupted replies and literal nested code keep their original text in every style", () => {
  const code = "Here is the example.\n````md\n```sh\n! echo sample\n```\n````";
  const blocks = [{ type: "code", code: "```sh\n! echo sample\n```", lang: "md", open: false }];
  for (const style of ["clean", "plain", "simple"]) {
    const d = plainDisplayOf({ text: code, blocks }, { style });
    assert.equal(d.text, code);
    assert.equal(d.blocks, blocks);
    for (const stopReason of ["aborted", "length", "error"]) {
      const item = { text: raw, plain: summary, stopReason: "stop" };
      plainDisplayOf(item, { style });
      item.stopReason = stopReason;
      const original = plainDisplayOf(item, { style });
      assert.equal(original.text, raw);
      assert.equal(original.verified, null);
    }
  }
});
