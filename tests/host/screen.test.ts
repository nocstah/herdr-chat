// Claude Code's dialogs read from its screen (host/providers/claude/screen.ts),
// on screens written in the shapes Claude Code 2.1.330 draws, and the terminal
// view's cards and answers (keys) against a fake hc.
import { test } from "node:test";
import assert from "node:assert/strict";
import { movesTo, promptKey, readClaudeSendNowKeys, readPrompt, readRestingPrompt } from "../../host/providers/claude/screen.ts";

const RULE = "─".repeat(78);
const DASH = "╌".repeat(78);
const FOOT = `${"─".repeat(60)} tidy-up ─`;

export const SCREENS = {
  bash: [
    "● Bash(rm -rf build/)", "  ⎿  Waiting…", "", RULE,
    " Bash command",
    ' Tip: auto mode handles these prompts for you — choose "switch to auto mode" below',
    " Remove the build folder", DASH, " rm -rf build/", DASH,
    " Do you want to proceed?",
    " ❯ 1. Yes",
    "   2. Yes, and always allow access to /tmp/demo from this project",
    "   3. Yes, and switch to auto mode · auto mode handles these prompts for you",
    "   4. No", "", " Esc to cancel · Tab to amend", FOOT,
  ].join("\n"),
  edit: [
    "● Write(notes.txt)", "", RULE, " Overwrite file", " notes.txt", DASH,
    "  1  first", "  2 -second", "  2 +second line", DASH,
    " Do you want to overwrite notes.txt?",
    " ❯ 1. Yes",
    "   2. Yes, and switch to accept edits (auto-approve file edits and common file",
    "      commands) for this session (shift+tab)",
    "   3. No", "", " Esc to cancel · Tab to amend", FOOT,
  ].join("\n"),
  plan: [
    "● Updated plan", "  ⎿  /plan to preview", "", RULE, " Ready to code?", " Here is Claude's plan:", DASH,
    " Plan: tidy the notes", " - Sort the lines", " - Drop the blank ones", DASH, RULE,
    " Claude has written up a plan and is ready to execute. Would you like to proceed?",
    " ❯ 1. Yes, and use auto mode",
    "   2. Yes, manually approve edits",
    "   3. Tell Claude what to change",
    "      shift+tab to approve with this feedback", "",
    " ctrl+g to edit in vim · ~/.claude/plans/tidy-the-notes.md",
  ].join("\n"),
  one: [
    "❯ Ask me about the fruit", RULE, " ☐ Fruit", "", "Which fruit?", "",
    "❯ 1. Apple", "     Crisp and sweet", "  2. Pear", "  3. Type something.", RULE,
    "  4. Chat about this", "", "Enter to select · ↑/↓ to navigate · Esc to cancel", FOOT,
  ].join("\n"),
  tabs: [
    RULE, "←  ☒ Colour  ☐ Pages  ✔ Submit  →", "", "Which pages need it?", "",
    "  1. [✔] Home", "❯ 2. [ ] About", "  3. [ ] Contact", "  4. [ ] Type something", "     Submit", RULE,
    "  5. Chat about this", "", "Enter to select · Tab/Arrow keys to navigate · Esc to cancel", FOOT,
  ].join("\n"),
  review: [
    RULE, "←  ☒ Colour  ☒ Pages  ✔ Submit  →", "", "Review your answers", "",
    " ● Which colour for the header?", "   → Blue", " ● Which pages need it?", "   → Home, Contact", "",
    "❯ 1. Submit answers", "  2. Cancel", FOOT,
  ].join("\n"),
  trust: [
    RULE, " Accessing workspace:", "", " /tmp/demo", "", " Quick safety check: is this a project you trust?", "",
    " ❯ No, exit", "   Yes, I trust this folder", "", " Enter to confirm · Esc to cancel",
  ].join("\n"),
  switchModel: [
    "● Pick it with /model.", "", "✻ Cogitated for 20s · done 3:13 PM", "▔".repeat(78),
    "  Switch model?", "  Your next response will be slower and use more tokens", "",
    "  This conversation is cached for the current model. Switching to Opus 5.6 means the full",
    "  history gets re-read.", "",
    "  ❯ 1. Yes, switch to Opus 5.6", "    2. No, go back", "", "  enter to confirm · esc to cancel",
  ].join("\n"),
  idle: ["● Done. Three steps:", "  1. Sort", "  2. Dedupe", "", RULE, "❯ ", RULE, "  ⏸ manual mode on · ? for shortcuts"].join("\n"),
};

test("/model's \"Switch model?\" at rest: its own words only, and never one a reply quotes", () => {
  for (const p of [readPrompt(SCREENS.switchModel)!, readRestingPrompt(SCREENS.switchModel)!]) {
    assert.equal(p.kind, "confirm");
    if (p.kind !== "confirm") return;
    assert.equal(p.title, "Switch model?");
    assert.match(p.body, /^Your next response will be slower.*\n.*Switching to Opus 5\.6 means the full\nhistory gets re-read\.$/);
    assert.deepEqual(p.rows.map((r) => [r.label, r.selected]), [["Yes, switch to Opus 5.6", true], ["No, go back", false]]);
  }
  // Quoted in a reply: the prompt is under it.
  assert.equal(readRestingPrompt(`${SCREENS.switchModel}\n${RULE}\n❯ \n${RULE}`), null);
  assert.equal(readRestingPrompt(SCREENS.idle), null);
  assert.equal(readRestingPrompt(SCREENS.bash), null);
});

test("a tool's permission prompt: its title, what it runs as code, its rows", () => {
  const p = readPrompt(SCREENS.bash)!;
  assert.equal(p.kind, "permission");
  if (p.kind !== "permission") return;
  assert.equal(p.title, "Bash command");
  assert.equal(p.question, "Do you want to proceed?");
  assert.equal(p.body, "Remove the build folder\n```\nrm -rf build/\n```", "the tip left out");
  assert.deepEqual(p.rows.map((r) => r.label), ["Yes", "Yes, and always allow access to /tmp/demo from this project", "Yes, and switch to auto mode · auto mode handles these prompts for you", "No"]);
  assert.deepEqual(movesTo(p, p.rows[3]!), ["down", "down", "down"]);
});

test("an edit's prompt keeps its diff, and a wrapped row is one label", () => {
  const p = readPrompt(SCREENS.edit)!;
  assert.equal(p.kind, "permission");
  if (p.kind !== "permission") return;
  assert.equal(p.title, "Overwrite file");
  assert.match(p.body, /^notes\.txt\n```\n 1  first\n 2 -second\n 2 \+second line\n```$/);
  assert.equal(p.rows[1]!.label, "Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab)");
});

test("a plan's approval: the plan in its box, its file, the row that takes what to change", () => {
  const p = readPrompt(SCREENS.plan)!;
  assert.equal(p.kind, "plan");
  if (p.kind !== "plan") return;
  assert.equal(p.body, "Plan: tidy the notes\n- Sort the lines\n- Drop the blank ones");
  assert.equal(p.planFile, "~/.claude/plans/tidy-the-notes.md");
  assert.deepEqual(p.rows.map((r) => [r.label, r.input ?? false]), [["Yes, and use auto mode", false], ["Yes, manually approve edits", false], ["Tell Claude what to change", true]]);
  assert.equal(p.rows[2]!.description, "shift+tab to approve with this feedback");
});

test("one question: its chip, its options with descriptions, Type something, not Chat about this", () => {
  const p = readPrompt(SCREENS.one)!;
  assert.equal(p.kind, "question");
  if (p.kind !== "question") return;
  assert.equal(p.header, "Fruit");
  assert.equal(p.question, "Which fruit?");
  assert.deepEqual(p.rows.map((r) => [r.label, r.description ?? null]), [["Apple", "Crisp and sweet"], ["Pear", null], ["Type something.", null]]);
  assert.equal(p.other, p.rows[2]);
  assert.equal(p.multi, false);
});

// Options with previews (Claude Code 2.1.332, read off its screen): the box beside the options shows the cursor's option.
export const beside = (left: string, right = "") => (right ? `${left.padEnd(34)}${right}` : left);
export const BOX = (rows: string[]) => {
  const w = Math.max(...rows.map((r) => r.length)) + 2;
  return [`┌${"─".repeat(w)}┐`, ...rows.map((r) => `│ ${r.padEnd(w - 2)} │`), `└${"─".repeat(w)}┘`];
};
export const previewScreen = (left: string[], box: string[], question = ["│ Force-push and reply in each of the three review threads?"]) => {
  const rows = Math.max(left.length, box.length);
  return [
    RULE, " ☐ PR #15774", "", ...question, "",
    ...Array.from({ length: rows }, (_, i) => beside(left[i] ?? "", box[i] ?? "")).map((l) => l.replace(/\s+$/, "")),
    "", beside("", "Notes: press n to add notes"), "", RULE,
    "  Chat about this", "", "Enter to select · ↑/↓ to navigate · n to add notes · Esc to cancel",
  ].join("\n");
};
export const REPLY = ["Force-push the rebased branch to PR #15774.", "Then reply in each of the three review threads", "  with the commit that addresses the comment.", "", "Resolve each thread once its reply is posted."];
export const LEFT = ["❯ 1. Push and reply", "    (Recommended)", "  2. Push only", "  3. P1 fix only"];

test("a question with previews: the box beside the options isn't part of them, and its text is the cursor's option's", () => {
  const p = readPrompt(previewScreen(LEFT, BOX(REPLY)))!;
  assert.equal(p.kind, "question");
  if (p.kind !== "question") return;
  assert.equal(p.header, "PR #15774");
  assert.equal(p.question, "Force-push and reply in each of the three review threads?", "the bar before it left out");
  assert.deepEqual(p.rows.map((r) => [r.label, r.description ?? null]), [["Push and reply (Recommended)", null], ["Push only", null], ["P1 fix only", null]]);
  assert.equal(p.rows[0]!.preview, REPLY.join("\n"));
  assert.equal(p.rows[1]!.preview, undefined);
  assert.equal(p.other, null, "no Type something beside previews");
  assert.deepEqual(movesTo(p, p.rows[2]!), ["down", "down"]);
  // The cursor on another option shows its preview: the same dialog.
  const moved = readPrompt(previewScreen(LEFT.map((l) => l.replace("❯ 1.", "  1.").replace("  2.", "❯ 2.")), BOX(["Leave the three review threads as they are."])))!;
  assert.equal(promptKey(moved), promptKey(p));
  if (moved.kind === "question") assert.deepEqual(moved.rows.map((r) => r.preview ?? null), [null, "Leave the three review threads as they are.", null]);
});

test("a question with previews: a wrapped question, more options than the box is tall, notes beside an option", () => {
  const left = ["❯ 1. Alpha", "  2. Beta", "  3. Gamma", "  4. Delta", "  5. Epsilon with a label", "     that wraps"];
  const box = BOX(["one", "two"]);
  const screen = previewScreen(left, box, ["│ PR #15774: I fixed the P1 and did both test suggestions. Force-push (lease on", "│ d8dc1359d) and reply?"])
    .replace(`\n\n${beside("", "Notes: press n to add notes")}\n`, "\n")
    .replace("     that wraps", beside("     that wraps", "Notes: press n to add notes"));
  const p = readPrompt(screen)!;
  assert.equal(p.kind, "question");
  if (p.kind !== "question") return;
  assert.equal(p.question, "PR #15774: I fixed the P1 and did both test suggestions. Force-push (lease on d8dc1359d) and reply?");
  assert.deepEqual(p.rows.map((r) => r.label), ["Alpha", "Beta", "Gamma", "Delta", "Epsilon with a label that wraps"]);
  assert.equal(p.rows[0]!.preview, "one\ntwo");
});

test("a question with previews, as Claude Code 2.1.332 draws it", () => {
  const screen = [
    RULE, " ☐ PR #15774", "",
    "│ Force-push and reply in each of the three review threads? This is a long question so it wraps onto a second line when the terminal is narrow enough.",
    "",
    "❯ 1. Push and reply               ┌──────────────────────────────────────────────────┐",
    "    (Recommended)                 │ Force-push the rebased branch to PR #15774.      │",
    "  2. Push only                    │ Then reply in each of the three review threads   │",
    "  3. P1 fix only                  │   with the commit that addresses the comment.    │",
    "                                  │                                                  │",
    "                                  │ Resolve each thread once its reply is posted.    │",
    "                                  │   Reviewers can reopen any that still need work. │",
    "                                  └──────────────────────────────────────────────────┘",
    "", "                                  Notes: press n to add notes", "", RULE,
    "  Chat about this", "", "Enter to select · ↑/↓ to navigate · n to add notes · Esc to cancel",
  ].join("\n");
  const p = readPrompt(screen)!;
  assert.equal(p.kind, "question");
  if (p.kind !== "question") return;
  assert.match(p.question, /^Force-push and reply .* narrow enough\.$/);
  assert.deepEqual(p.rows.map((r) => r.label), ["Push and reply (Recommended)", "Push only", "P1 fix only"]);
  assert.equal(p.rows[0]!.preview, [
    "Force-push the rebased branch to PR #15774.", "Then reply in each of the three review threads", "  with the commit that addresses the comment.",
    "", "Resolve each thread once its reply is posted.", "  Reviewers can reopen any that still need work.",
  ].join("\n"));
});

test("a multiple choice among tabs: its boxes, its Submit row, the cursor's stop", () => {
  const p = readPrompt(SCREENS.tabs)!;
  assert.equal(p.kind, "question");
  if (p.kind !== "question") return;
  assert.deepEqual(p.tabs, [{ label: "Colour", answered: true }, { label: "Pages", answered: false }]);
  assert.equal(p.multi, true);
  assert.deepEqual(p.rows.map((r) => [r.label, r.checked]), [["Home", true], ["About", false], ["Contact", false], ["Type something", false]]);
  assert.equal(p.submit?.stop, 4);
  assert.deepEqual(movesTo(p, p.submit!), ["down", "down", "down"]);
  assert.deepEqual(movesTo(p, p.rows[0]!), ["up"]);
  // Moving the cursor or ticking a box doesn't make it another dialog.
  const moved = readPrompt(SCREENS.tabs.replace("  1. [✔] Home", "❯ 1. [ ] Home").replace("❯ 2. [ ] About", "  2. [ ] About"))!;
  assert.equal(promptKey(moved), promptKey(p));
});

test("a multiple choice before the last question: its Next row submits it", () => {
  // Claude Code labels the button Next until the last question (2.1.332).
  const screen = SCREENS.tabs
    .replace("←  ☒ Colour  ☐ Pages  ✔ Submit  →", "←  ☒ Colour  ☐ Pages  ☐ Size  ✔ Submit  →")
    .replace("     Submit", "     Next");
  const p = readPrompt(screen)!;
  assert.equal(p.kind, "question");
  if (p.kind !== "question") return;
  assert.equal(p.submit?.stop, 4);
  assert.equal(p.other?.label, "Type something");
  assert.deepEqual(movesTo(p, p.submit!), ["down", "down", "down"]);
});

test("the review of the answers, and a confirm menu's plain rows", () => {
  const r = readPrompt(SCREENS.review)!;
  assert.equal(r.kind, "review");
  if (r.kind === "review") assert.deepEqual(r.answers, [{ question: "Which colour for the header?", answer: "Blue" }, { question: "Which pages need it?", answer: "Home, Contact" }]);
  const c = readPrompt(SCREENS.trust)!;
  assert.equal(c.kind, "confirm");
  if (c.kind !== "confirm") return;
  assert.equal(c.title, "Accessing workspace:");
  assert.deepEqual(c.rows.map((x) => [x.label, x.selected]), [["No, exit", true], ["Yes, I trust this folder", false]]);
});

test("no dialog: a numbered list in an answer isn't one", () => {
  assert.equal(readPrompt(SCREENS.idle), null);
  assert.equal(readPrompt(""), null);
});

test("readClaudeSendNowKeys parses keyboard hints and ignores mouse-only hints", () => {
  const screen = (hint: string) => [
    "● Running tests…",
    `  ⎿  Queued · ${hint}`,
    RULE,
    "❯ ",
    RULE,
  ].join("\n");
  assert.deepEqual(readClaudeSendNowKeys(screen("ctrl+x ctrl+s send now")), ["ctrl+x", "ctrl+s"]);
  assert.deepEqual(readClaudeSendNowKeys(screen("ctrl+enter send now")), ["ctrl+enter"]);
  assert.deepEqual(readClaudeSendNowKeys(screen("meta+m send now")), ["alt+m"]);
  assert.equal(readClaudeSendNowKeys(screen("click to send now")), null);
  assert.equal(readClaudeSendNowKeys(SCREENS.idle), null);
});

test("Claude Code 2.1.340 AskUserQuestion: Ask · Header, Space to toggle, 40-col hints, Next/Submit, drafted rows, and Submit review", () => {
  const single = [
    "● Two ways to fix it.",
    "",
    RULE,
    "  Ask · Fix",
    "",
    "  Which fix do you want?",
    "",
    "  ❯ 1. Patch",
    "       Add the missing trailing newline",
    "    2. Rewrite",
    "       Regenerate the file from scratch",
    "    3. Type something else",
    "",
    "  ↑/↓ to navigate · Enter to select · Esc to cancel",
    FOOT,
  ].join("\n");
  const p1 = readPrompt(single)!;
  assert.equal(p1.kind, "question");
  if (p1.kind === "question") {
    assert.equal(p1.header, "Fix");
    assert.equal(p1.question, "Which fix do you want?");
    assert.equal(p1.multi, false);
    assert.equal(p1.other, p1.rows[2]);
    assert.equal(p1.other?.input, true);
    assert.deepEqual(p1.rows.map((r) => [r.label, r.description ?? null]), [
      ["Patch", "Add the missing trailing newline"],
      ["Rewrite", "Regenerate the file from scratch"],
      ["Type something else", null],
    ]);
  }
  // 40-column hint drops "↑/↓ to navigate", and a drafted custom row keeps the same promptKey.
  const narrow = single.replace("↑/↓ to navigate · Enter to select · Esc to cancel", "Enter to select · Esc to cancel");
  assert.equal(promptKey(readPrompt(narrow)!), promptKey(p1));
  const drafted = single
    .replace("  ❯ 1. Patch", "    1. Patch")
    .replace("    3. Type something else", "  ❯ 3. Keep as is")
    .replace("Enter to select", "Enter to submit · ctrl+g to edit in Vim");
  const pDraft = readPrompt(drafted)!;
  assert.equal(promptKey(pDraft), promptKey(p1));
  if (pDraft.kind === "question") assert.equal(pDraft.other?.label, "Keep as is");

  // Multi-select tab with Next button and Space-to-toggle hint.
  const multiTab = [
    RULE,
    "  Ask  Features ✔   Theme   Submit",
    "",
    "  Which features?",
    "",
    "    1. [✔] Logs",
    "           Structured logs",
    "  ❯ 2. [ ] Caching",
    "           Response cache",
    "    3. [ ] Type something else",
    "       Next",
    "",
    "  ↑/↓ to navigate · ←/→ to switch · Space to toggle · Esc to cancel",
    FOOT,
  ].join("\n");
  const pm = readPrompt(multiTab)!;
  assert.equal(pm.kind, "question");
  if (pm.kind === "question") {
    assert.deepEqual(pm.tabs, [{ label: "Features", answered: true }, { label: "Theme", answered: false }]);
    assert.equal(pm.multi, true);
    assert.equal(pm.other?.label, "Type something else");
    assert.equal(pm.submit?.stop, 3);
    assert.deepEqual(movesTo(pm, pm.submit!), ["down", "down"]);
  }

  // 2.1.340 Submit review tab (shares the question hint, so it must parse as review rather than question).
  const review21340 = [
    RULE,
    "  Ask  Features ✔   Theme ✔   Submit",
    "",
    "  Features:  Logs, Metrics",
    "  Theme:     Light",
    "",
    "  ❯ 1. Submit answers",
    "    2. Cancel",
    "",
    "  ↑/↓ to navigate · ←/→ to switch · Enter to select · Esc to cancel",
    FOOT,
  ].join("\n");
  const pr = readPrompt(review21340)!;
  assert.equal(pr.kind, "review");
  if (pr.kind === "review") {
    assert.deepEqual(pr.answers, [
      { question: "Features", answer: "Logs, Metrics" },
      { question: "Theme", answer: "Light" },
    ]);
    assert.deepEqual(pr.rows.map((r) => r.label), ["Submit answers", "Cancel"]);
  }
});

test("Claude Code 2.1.341: the cursor on the row that takes text names the person's editor in the hint ($EDITOR, not always Vim)", () => {
  // As 2.1.341 draws it with EDITOR=omarchy-launch-editor: a single choice, the second of two questions.
  const rows = (cursorOn: number, last = "Type something else") => [
    "  Ask  Fruit ✔   Name   Submit",
    "",
    "  Which name should we use?",
    ...[["Alpha", "First letter"], ["Beta", "Second letter"], ["Gamma", "Third letter"], [last, null]].flatMap(([label, note], i) => [
      `  ${i === cursorOn ? "❯" : " "} ${i + 1}. ${label}`,
      ...(note ? [`       ${note}`] : []),
    ]),
    "",
  ];
  const onAlpha = readPrompt([RULE, ...rows(0), "  ↑/↓ to navigate · ←/→ to switch · enter to select · esc to cancel"].join("\n"))!;
  assert.equal(onAlpha.kind, "question");
  for (const hint of [
    "  ↑/↓ to navigate · enter to submit · ctrl+g to edit in Omarchy-launch-editor · esc to cancel",
    "  ↑/↓ to navigate · enter to submit · ctrl+g to edit in Visual Studio Code · esc to cancel",
  ]) {
    const onOther = readPrompt([RULE, ...rows(3), hint].join("\n"))!;
    assert.equal(onOther?.kind, "question", hint);
    if (onOther.kind !== "question" || onAlpha.kind !== "question") continue;
    assert.equal(onOther.stops.find((r) => r.selected)?.stop, onOther.other?.stop, "the cursor reads as on the Type row");
    assert.equal(promptKey(onOther), promptKey(onAlpha), "the same dialog as before the move");
  }
  // What was typed so far, the cursor still on it.
  const drafted = readPrompt([RULE, ...rows(3, "Delta custom"), "  ↑/↓ to navigate · enter to submit · ctrl+g to edit in Omarchy-launch-editor · esc to cancel"].join("\n"))!;
  assert.equal(promptKey(drafted), promptKey(onAlpha));
  if (drafted.kind === "question") assert.equal(drafted.other?.label, "Delta custom");

  // A multiple choice's text row: "enter to confirm", and a 60-column pane wraps the hint under the editor's name.
  const multi = (hint: string[]) => [
    RULE,
    "  Ask · Tools",
    "",
    "  Which tools?",
    "    1. [✔] Hammer",
    "           Nails",
    "    2. [ ] Saw",
    "           Cuts",
    "  ❯ 3. [ ] Type something else",
    "       Submit",
    "",
    ...hint,
  ].join("\n");
  for (const hint of [
    ["  ↑/↓ to navigate · enter to confirm · ctrl+g to edit in Omarchy-launch-editor · esc to cancel"],
    ["  enter to confirm · ctrl+g to edit in", "  Omarchy-launch-editor · esc to cancel"],
  ]) {
    const pm = readPrompt(multi(hint))!;
    assert.equal(pm?.kind, "question", hint.join(" / "));
    if (pm.kind !== "question") continue;
    assert.equal(pm.multi, true);
    assert.equal(pm.other?.label, "Type something else");
    assert.equal(pm.stops.find((r) => r.selected)?.stop, pm.other?.stop);
    assert.equal(pm.submit?.stop, 3);
  }
});

test("Claude Code 2.1.35x │-guttered permission prompt: fenced code, scrolled-off fallback, and embedded backticks", () => {
  const guttered = [
    RULE,
    " Bash command",
    " │ S=/tmp/scratch; python3 - <<'E'",
    " │   const hash = argon2Sync(\"argon2id\", { memory: 64 });",
    " │   return `$argon2id$v=19$m=64$${b64(hash)}`;",
    " │",
    " │ E",
    "",
    " Claude Code can't be sure it read this command the way the shell will, so it can't rule out a dangerous removal.",
    "",
    " Do you want to proceed?",
    " ❯ 1. Yes",
    "   2. No",
    "",
    " Esc to cancel · Tab to amend",
    FOOT,
  ].join("\n");
  const p = readPrompt(guttered)!;
  assert.equal(p.kind, "permission");
  if (p.kind !== "permission") return;
  assert.equal(p.clipped, undefined);
  assert.equal(p.title, "Bash command");
  assert.equal(p.question, "Do you want to proceed?");
  assert.equal(
    p.body,
    [
      "```",
      "S=/tmp/scratch; python3 - <<'E'",
      "  const hash = argon2Sync(\"argon2id\", { memory: 64 });",
      "  return `$argon2id$v=19$m=64$${b64(hash)}`;",
      "",
      "E",
      "```",
      "",
      "Claude Code can't be sure it read this command the way the shell will, so it can't rule out a dangerous removal.",
    ].join("\n"),
  );
  assert.deepEqual(p.rows.map((r) => r.label), ["Yes", "No"]);

  // Scrolled off row 0 (no top rule, no "Bash command" header): never promote a │ code line to the dialog title.
  const clipped = [
    " │ ('import { createHash } from \"node:crypto\";', 'import { argon2Sync } from \"node:crypto\";'),",
    " │ ('const CONCURRENCY = 8;', 'const CONCURRENCY = 12;'),",
    " │   const nonce = randomBytes(16);",
    "",
    " Do you want to proceed?",
    " ❯ 1. Yes",
    "   2. No",
    "",
    " Esc to cancel · Tab to amend",
  ].join("\n");
  const pc = readPrompt(clipped)!;
  assert.equal(pc.kind, "permission");
  if (pc.kind !== "permission") return;
  assert.equal(pc.clipped, true);
  assert.equal(pc.title, "Do you want to proceed?");
  assert.match(pc.body, /^```\n\('import \{ createHash \}/);
  assert.ok(pc.body.includes("  const nonce = randomBytes(16);"));

  // Embedded triple backticks inside a │-guttered command use a 4-backtick fence so Markdown doesn't break.
  const nestedTicks = [
    RULE,
    " Bash command",
    " │ cat <<'EOF'",
    " │ ```ts",
    " │ const x = 1;",
    " │ ```",
    " │ EOF",
    " Do you want to proceed?",
    " ❯ 1. Yes",
    "   2. No",
    "",
    " Esc to cancel",
  ].join("\n");
  const pn = readPrompt(nestedTicks)!;
  assert.equal(pn.kind, "permission");
  if (pn.kind !== "permission") return;
  assert.equal(pn.question, "Do you want to proceed?", "questionAbove stops at │ gutter even with no blank line");
  assert.ok(pn.body.startsWith("````\n") && pn.body.endsWith("\n````"), pn.body);

  // Scrolled-off classic ╌-delimited command (opening ╌ above row 0): keep code fenced and avoid using code as title.
  const clippedDash = [
    "   const a = 1;",
    "   const b = 2;",
    DASH,
    " Do you want to proceed?",
    " ❯ 1. Yes",
    "   2. No",
    "",
    " Esc to cancel",
  ].join("\n");
  const pd = readPrompt(clippedDash)!;
  assert.equal(pd.kind, "permission");
  if (pd.kind !== "permission") return;
  assert.equal(pd.clipped, true);
  assert.equal(pd.title, "Do you want to proceed?");
  assert.equal(pd.body, "```\n  const a = 1;\n  const b = 2;\n```");
});

test("promptKey ignores ticking auto-deny countdowns in prose/options while keeping distinct commands separate", () => {
  const make = (cmd: string, warning: string, question: string, noLabel = "No") => readPrompt([
    RULE,
    " Bash command",
    ` │ ${cmd}`,
    "",
    ` ${warning}`,
    "",
    ` ${question}`,
    " ❯ 1. Yes",
    `   2. ${noLabel}`,
    "",
    " Esc to cancel · Tab to amend",
  ].join("\n"))!;

  const base = make("python3 patch.py", "Auto-denying in 2m", "Do you want to proceed? (1m 59s)");
  const tick1 = make("python3 patch.py", "Auto-denying in 1m 42s", "Do you want to proceed? (1m 42s)");
  const tick2 = make("python3 patch.py", "Auto-denying in 59s", "Do you want to proceed? (59s)");
  const tick3 = make("python3 patch.py", "Auto-denying in 0:08", "Do you want to proceed? (0:08)");
  assert.equal(promptKey(tick1), promptKey(base));
  assert.equal(promptKey(tick2), promptKey(base));
  assert.equal(promptKey(tick3), promptKey(base));

  const rowTimerA = make("python3 patch.py", "Safety check", "Do you want to proceed?", "No (42s left)");
  const rowTimerB = make("python3 patch.py", "Safety check", "Do you want to proceed?", "No (1m 5s left)");
  assert.equal(promptKey(rowTimerB), promptKey(rowTimerA));

  // Durations inside the fenced command itself MUST keep distinct promptKeys.
  const sleep5 = make("sleep 5s", "Run command", "Do you want to proceed?");
  const sleep10 = make("sleep 10s", "Run command", "Do you want to proceed?");
  assert.notEqual(promptKey(sleep5), promptKey(sleep10));
});
