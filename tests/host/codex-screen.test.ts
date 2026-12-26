// Codex's dialogs as the terminal view reads them (host/providers/codex/screen.ts).
// The screens are Codex 0.171's own snapshot tests (codex-rs/tui, Apache-2.0), laid
// under a bit of conversation and the composer's last lines as a terminal shows them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { codexAtPrompt, codexHooksOverlayOpen, codexMovesTo, codexPromptKey, codexQueuedCollapsed, readCodexActivity, readCodexPrompt, readCodexStatusBar, readCodexWorkingStatus, stripCodexSidebar } from "../../host/providers/codex/screen.ts";

const above = "› run the tests\n\n• I'll run them now.\n\n";

test("a command's approval: its title, what it runs, each row's shortcut", () => {
  const p = readCodexPrompt(`${above}
  Would you like to run the following command?

  Reason: this is a test reason such as one that would be produced by the model

  $ echo hello world


› 1. Yes, proceed (y)
  2. Yes, and don't ask again for commands that start with \`echo hello world\` (p)
  3. No, and tell Codex what to do differently (esc)

  Press enter to confirm or esc to cancel
`);
  assert.ok(p && p.kind === "approval");
  assert.equal(p.title, "Would you like to run the following command?");
  assert.equal(p.body, "Reason: this is a test reason such as one that would be produced by the model\n$ echo hello world");
  assert.deepEqual(p.rows.map((r) => [r.n, r.label, r.key, r.selected]), [
    [1, "Yes, proceed", "y", true],
    [2, "Yes, and don't ask again for commands that start with `echo hello world`", "p", false],
    [3, "No, and tell Codex what to do differently", "esc", false],
  ]);
  assert.deepEqual(codexMovesTo(p, p.rows[2]!), ["down", "down"]);
});

test("edits, network access and permissions approvals", () => {
  const patch = readCodexPrompt(`

  Would you like to make the following edits?

  Description: The model wants to apply changes
  Destination: /tmp/project/README.md


› 1. Yes, proceed (y)
  2. Yes, and don't ask again for these files (a)
  3. No, and tell Codex what to do differently (esc)

  Press enter to confirm or esc to cancel`);
  assert.ok(patch?.kind === "approval");
  assert.equal(patch.body, "Description: The model wants to apply changes\nDestination: /tmp/project/README.md");
  assert.deepEqual(patch.rows.map((r) => r.key), ["y", "a", "esc"]);

  const net = readCodexPrompt(`
  Do you want to approve network access to "example.com"?

  Reason: network request blocked



› 1. Yes, just this once (y)
  2. Yes, and allow this host for this conversation (a)
  3. Yes, and allow this host in the future (p)
  4. No, and tell Codex what to do differently (esc)

  Press enter to confirm or esc to cancel`);
  assert.ok(net?.kind === "approval");
  assert.equal(net.title, 'Do you want to approve network access to "example.com"?');
  assert.deepEqual(net.rows.map((r) => r.key), ["y", "a", "p", "esc"]);

  const perm = readCodexPrompt(`
  Would you like to grant these permissions?

  Reason: need workspace access

  Permission rule: network; read \`/tmp/readme.txt\`; write \`/tmp/out.txt\`


› 1. Yes, grant these permissions for this turn (y)
  2. Yes, grant for this turn with strict auto review (r)
  3. Yes, grant these permissions for this session (a)
  4. No, continue without permissions (d)

  Press enter to confirm or esc to cancel`);
  assert.ok(perm?.kind === "approval");
  assert.deepEqual(perm.rows.map((r) => r.key), ["y", "r", "a", "d"]);
});

test("a question with options and None of the above; a free-form one; the plan's implement list", () => {
  const q = readCodexPrompt(`${above}
  Question 1/2 (2 unanswered)
  Choose an option.

  › 1. Option 1           First choice.
    2. Option 2           Second choice.
    3. Option 3           Third choice.
    4. None of the above  Optionally, add details in notes (tab)

  tab to add notes | enter to submit answer | ←/→ to navigate questions | esc to interrupt`);
  assert.ok(q?.kind === "question");
  assert.equal(q.progress, "Question 1/2 (2 unanswered)");
  assert.equal(q.question, "Choose an option.");
  assert.deepEqual(q.rows.map((r) => [r.label, r.description]), [["Option 1", "First choice."], ["Option 2", "Second choice."], ["Option 3", "Third choice."]]);
  assert.equal(q.other?.label, "None of the above");
  assert.equal(q.freeform, null);

  const free = readCodexPrompt(`
  Question 1/1 (1 unanswered)
  Share details.

  › Type your answer (optional)



  enter to submit answer | esc to interrupt`);
  assert.ok(free?.kind === "question");
  assert.equal(free.question, "Share details.");
  assert.equal(free.rows.length, 0);
  assert.equal(free.freeform?.input, true);
  assert.equal(free.freeform?.selected, true);

  const plan = readCodexPrompt(`  Implement this plan?


› 1. Yes, implement this plan          Switch to Default and start coding
  2. Yes, clear context and implement  Fresh thread with this plan
  3. No, stay in Plan mode             Continue planning with the model

  enter select · esc back`);
  assert.ok(plan?.kind === "choice");
  assert.deepEqual(plan.rows.map((r) => [r.label, r.description]), [
    ["Yes, implement this plan", "Switch to Default and start coding"],
    ["Yes, clear context and implement", "Fresh thread with this plan"],
    ["No, stay in Plan mode", "Continue planning with the model"],
  ]);
});

test("an MCP server's form; nothing on a plain screen; the same dialog keeps its key while the cursor moves", () => {
  const mcp = readCodexPrompt(`
  Field 1/1
  Allow Calendar to create an event

  Calendar: primary
  Title: Roadmap review

  › 1. Allow   Run the tool and continue
    2. Cancel  Cancel this tool call




  enter to submit | esc to cancel`);
  assert.ok(mcp?.kind === "choice");
  assert.equal(mcp.title, "Field 1/1");
  assert.match(mcp.body, /^Allow Calendar to create an event\nCalendar: primary/);
  assert.deepEqual(mcp.rows.map((r) => r.label), ["Allow", "Cancel"]);

  assert.equal(readCodexPrompt(`${above}› Ask Codex to do anything\n\n  ? for shortcuts            100% context left`), null);

  const a = readCodexPrompt("  Would you like to run the following command?\n\n  $ ls\n\n› 1. Yes, proceed (y)\n  2. No, and tell Codex what to do differently (esc)\n\n  Press enter to confirm or esc to cancel");
  const b = readCodexPrompt("  Would you like to run the following command?\n\n  $ ls\n\n  1. Yes, proceed (y)\n› 2. No, and tell Codex what to do differently (esc)\n\n  Press enter to confirm or esc to cancel");
  assert.ok(a && b);
  assert.equal(codexPromptKey(a), codexPromptKey(b));
  assert.equal(b.stops.find((r) => r.selected)?.stop, 1);
});

test("a long row wraps onto the next line and stays one row", () => {
  const p = readCodexPrompt(`  Would you like to run the following command?

  $ npm test

› 1. Yes, proceed (y)
  2. Yes, and don't ask again for commands that start with \`npm test --
     workspace=packages/one\` (p)
  3. No, and tell Codex what to do differently (esc)

  Press enter to confirm or esc to cancel`);
  assert.ok(p?.kind === "approval");
  assert.equal(p.rows.length, 3);
  assert.equal(p.rows[1]!.label, "Yes, and don't ask again for commands that start with `npm test -- workspace=packages/one`");
  assert.equal(p.rows[1]!.key, "p");
});

test("Codex 0.177+ approvals, wrapped titles, sidebar stripping, working status, footer, Ultra prompt, and queued queue", () => {
  const appTool = readCodexPrompt(`
  Approve app tool call?

  Server: workspace
  Tool: browser_navigate

› 1. Yes, proceed (y)
  2. No, and tell Codex what to do differently (esc)

  Press enter to confirm or esc to cancel`);
  assert.ok(appTool?.kind === "approval");
  assert.equal(appTool.title, "Approve app tool call?");
  assert.deepEqual(appTool.rows.map((r) => r.key), ["y", "esc"]);

  const wrapped = readCodexPrompt(`
  Would you like to run the following
  command?

  $ echo hi

› 1. Yes, proceed (y)
  2. No, and tell Codex what to do differently (esc)

  Press enter to confirm or esc to cancel`);
  assert.ok(wrapped?.kind === "approval");
  assert.equal(wrapped.title, "Would you like to run the following command?");

  // Live working status: headline + elapsed + non-Tip detail (shell-unwrapped), ignoring `└ Tip:`.
  assert.equal(
    readCodexWorkingStatus(`
• Reviewing approval request (1m 17s • esc to interrupt)
  └ MCP workspace.browser_navigate

› Ask Codex to do anything`),
    "Reviewing approval request: MCP workspace.browser_navigate · 1m 17s",
  );
  assert.equal(
    readCodexWorkingStatus(`
• Reviewing approval request (5m 14s • esc to interrupt)
  └ /usr/sbin/bash -lc 'npm test'
  └ Tip: Use /status to see the current model.

› Ask Codex to do anything`),
    "Reviewing approval request: npm test · 5m 14s",
  );
  assert.equal(
    readCodexWorkingStatus(`
• Preparing generator files (2m 07s • esc to interrupt)
  └ Tip: Use /status to see the current model.

› Ask Codex to do anything`),
    "Preparing generator files · 2m 07s",
  );

  // Right-hand file preview sidebar (`│` at fixed column) is stripped before parsing.
  const pad = (l: string, r = "") => `${l.padEnd(76, " ")}│${r}`;
  const withSidebar = [
    pad("  • Working through the analysis", " demo.mp4 ×"),
    pad(""),
    pad("  Would you like to run the following command?", " No preview available"),
    pad(""),
    pad("  $ echo ok"),
    pad(""),
    pad("› 1. Yes, proceed (y)"),
    pad("  2. No, and tell Codex what to do differently (esc)"),
    pad(""),
    pad("  Press enter to confirm or esc to cancel", " ^x s focus sidebar"),
  ].join("\n");
  assert.equal(stripCodexSidebar(withSidebar).includes("│"), false);
  const sideApproval = readCodexPrompt(withSidebar);
  assert.ok(sideApproval?.kind === "approval");
  assert.equal(sideApproval.title, "Would you like to run the following command?");
  assert.deepEqual(sideApproval.rows.map((r) => [r.label, r.key]), [
    ["Yes, proceed", "y"],
    ["No, and tell Codex what to do differently", "esc"],
  ]);

  // Status bar model/effort and Ultra `»` prompt with sidebar open.
  const idleSidebar = [
    pad("  • Done."),
    pad(""),
    pad(""),
    pad(""),
    pad(""),
    pad("» Ask Codex to do anything"),
    pad(""),
    pad("  GPT-6-Astra ultra fast · ~/code/app · Thread title"),
    pad("  ← for agents · ? for shortcuts", " ^x s focus sidebar"),
  ].join("\n");
  assert.equal(codexAtPrompt(idleSidebar), true);
  assert.deepEqual(readCodexStatusBar(idleSidebar), { modelLabel: "GPT-6-Astra", effort: "ultra", tier: "Fast" });

  // Collapsed queued async question allows typing; open async question overlay does not.
  const collapsedQueue = [
    "• Working (46s • esc to interrupt)",
    "",
    "• Queued follow-up inputs",
    "  ? 1 question",
    "    shift+← to answer",
    "",
    "› Ask Codex to do anything",
    "  GPT-6-Astra xhigh fast · ~/code/app",
  ].join("\n");
  assert.equal(codexAtPrompt(collapsedQueue), true);
  assert.equal(codexQueuedCollapsed(collapsedQueue), true);
  assert.equal(codexQueuedCollapsed("› Ask Codex to do anything"), false);

  const openQueue = [
    "• Queued follow-up inputs",
    "  Which color?",
    "  › 1. Red",
    "    2. Other",
    "  enter submit   ctrl+] skip   alt+↓ main prompt",
  ].join("\n");
  assert.equal(codexAtPrompt(openQueue), false);
  assert.equal(codexQueuedCollapsed(openQueue), false);
  assert.equal(codexAtPrompt("Browsing transcript · ↑↓/jk scroll · esc back"), false);
  assert.equal(codexAtPrompt("reverse-i-search: test"), false);
});

test("the left Command Center and right preview frame the Codex conversation", () => {
  const frame = (lines: string[], preview = false) => lines.map((line, i) => {
    const last = i === lines.length - 1;
    const left = i === 0 ? "  Command Center" : last ? "  ^x a focus Command Center" : "";
    const right = last ? " ^x s focus sidebar" : " › file preview";
    return left.padEnd(36) + "│ " + (preview ? line.padEnd(82) + "│" + right : line);
  }).join("\n");
  const main = [
    "• Queued follow-up inputs", "  ? 1 question", "    shift+← to answer", "",
    "› Ask Codex to do anything", "", "  GPT-6 high fast · ~/project", "  ← for agents · ? for shortcuts",
  ];
  assert.equal(codexAtPrompt("Example layout\n  ^x a focus Command Center  │ › example"), false);
  const compact = frame(main.slice(-4)).replace("  Command Center".padEnd(36), "  Command Center 文".padEnd(35));
  assert.equal(codexAtPrompt(compact), true);
  for (const preview of [false, true]) {
    const ready = frame(main, preview);
    assert.equal(codexAtPrompt(ready), true);
    assert.equal(codexQueuedCollapsed(ready), true);
    assert.deepEqual(readCodexStatusBar(ready), { modelLabel: "GPT-6", effort: "high", tier: "Fast" });

    const approval = frame([
      "› Earlier prompt", "  Would you like to run the following command?", "", "  $ echo ok", "",
      "› 1. Yes, proceed (y)", "  2. No (esc)", "", "  Press enter to confirm or esc to cancel",
    ], preview);
    assert.equal(codexAtPrompt(approval), false);
    assert.equal(readCodexPrompt(approval)?.kind, "approval");
    assert.equal(codexAtPrompt(frame([...main, "  enter submit   ctrl+] skip   alt+↓ main prompt"], preview)), false);
  }
});

test("the compact live tool, timer, terminal count and tier survive a tall or wrapped composer", () => {
  const prompt = "› Ask Codex to do anything\n  GPT-6.3-Astra xhigh flex · ~/sample · 60% context left";
  const status = "• Working (1m 12s • esc to interrupt)";
  const group = "▸ 3 tool calls · Running npm test" + "\n".repeat(28);
  const hints = " · 1 background terminal running · /ps to view · /stop to close";
  const screen = group + status + hints + "\n  └ Tip: Try a shortcut\n\n" + prompt;
  assert.deepEqual(readCodexActivity(screen), { text: "3 tool calls · Running npm test · 1m 12s", shells: 1, tip: "Try a shortcut" });
  assert.equal(readCodexWorkingStatus("▸ Calling a tool\n" + status + "\n" + prompt), "Calling a tool · 1m 12s");
  assert.deepEqual(readCodexStatusBar(screen), { modelLabel: "GPT-6.3-Astra", effort: "xhigh", tier: "Flex" });
  assert.deepEqual(readCodexActivity(status + "\n  · 2 background terminals running · /ps to view\n" + prompt), { text: "Working · 1m 12s", shells: 2 });
  assert.deepEqual(readCodexActivity("1 background terminal running · /ps to view\n\n" + prompt), { text: null, shells: 1 });
  assert.deepEqual(readCodexActivity("• 2 background terminals running earlier.\n\n" + prompt), { text: null, shells: 0 });
  assert.equal(readCodexActivity(status + "\n  · 2 background terminals running\n" + prompt).shells, 2);
  assert.equal(readCodexWorkingStatus("▸ 3 tool calls · Ran npm test\n" + status + "\n" + prompt), "Working · 1m 12s");
  assert.equal(readCodexWorkingStatus(group + "• Checking the layout (8s • esc to interrupt)" + hints + "\n" + prompt), "Checking the layout · 3 tool calls · Running npm test · 8s");
  assert.equal(readCodexWorkingStatus(group + "• Finished\n" + status + "\n" + prompt), "Working · 1m 12s");
  assert.equal(readCodexStatusBar("› Ask Codex\n   60% context left"), null);
});

test("Codex 0.177.4 Folder access / Trust this folder dialog parses as an approval and blocks prompt detection", () => {
  const trust = [
    "  Folder access",
    "  /tmp/sample/work",
    "",
    "  Trust this folder? Codex can read, edit, and run files here, subject to your permission settings.",
    "  Your trust decision will be saved.",
    "",
    "› 1. Trust and continue",
    "  2. Back to Agent Command Center",
    "",
    "  enter continue · esc back · ^c quit",
  ].join("\n");
  const p = readCodexPrompt(trust);
  assert.ok(p && p.kind === "approval", `parsed: ${JSON.stringify(p)}`);
  assert.equal(p.title, "Folder access");
  assert.match(p.body, /\/tmp\/sample\/work/);
  assert.match(p.body, /Trust this folder\?/);
  assert.deepEqual(p.rows.map((r) => [r.n, r.label, r.selected]), [
    [1, "Trust and continue", true],
    [2, "Back to Agent Command Center", false],
  ]);
  assert.equal(codexAtPrompt(trust), false);
});

test("Persistent sleep is taken only from Codex's live footer", () => {
  const screen = ["• Working (2m 15s • esc to interrupt)", "", "› Ask Codex to do anything",
    "  GPT-6.3-Astra persistent fast · /fixture", "  ? for shortcuts      ∞ Sleeping"].join("\n");
  assert.deepEqual(readCodexStatusBar(screen), { modelLabel: "GPT-6.3-Astra", effort: "persistent", tier: "Fast" });
  assert.equal(readCodexWorkingStatus(screen), "∞ Sleeping");
  assert.equal(readCodexWorkingStatus(screen.replace("∞ Sleeping", "∞ Persistent (2m 15s)")), "Working · 2m 15s");
  assert.equal(readCodexWorkingStatus(screen.replace("persistent fast", "high")), "Working · 2m 15s");
  assert.equal(readCodexWorkingStatus(screen + "\n› next\n  GPT-6.3-Astra high · /fixture"), "Working · 2m 15s");
});

test("Codex 0.179 Hooks need review dialog and /hooks overlays parse and block prompt detection", () => {
  const hooksReview = [
    "",
    "  Hooks need review",
    "  2 hooks are new or changed.",
    "  Hooks can run outside the sandbox after you trust them.",
    "",
    "",
    "› 1. Review hooks",
    "  2. Trust all and continue",
    "  3. Continue without trusting (hooks won't run)",
    "",
    "  enter confirm · esc skip",
  ].join("\n");
  const p = readCodexPrompt(hooksReview);
  assert.ok(p && p.kind === "approval", `parsed: ${JSON.stringify(p)}`);
  assert.equal(p.title, "Hooks need review");
  assert.equal(p.body, "2 hooks are new or changed.\nHooks can run outside the sandbox after you trust them.");
  assert.deepEqual(p.rows.map((r) => [r.n, r.label, r.key, r.selected]), [
    [1, "Review hooks", undefined, true],
    [2, "Trust all and continue", undefined, false],
    [3, "Continue without trusting (hooks won't run)", undefined, false],
  ]);
  assert.deepEqual(codexMovesTo(p, p.rows[1]!), ["down"]);
  assert.deepEqual(codexMovesTo(p, p.rows[2]!), ["down", "down"]);
  assert.equal(codexAtPrompt(hooksReview), false);

  // Single hook and narrow-pane wrapped third row.
  const wrapped = [
    "  Hooks need review",
    "  1 hook is new or changed.",
    "  Hooks can run outside the sandbox after you trust them.",
    "",
    "  1. Review hooks",
    "› 2. Trust all and continue",
    "  3. Continue without trusting (hooks",
    "     won't run)",
    "",
    "  enter confirm · esc skip",
  ].join("\n");
  const pw = readCodexPrompt(wrapped);
  assert.ok(pw && pw.kind === "approval");
  assert.equal(pw.rows[2]!.label, "Continue without trusting (hooks won't run)");
  assert.equal(pw.rows[1]!.selected, true);
  assert.deepEqual(codexMovesTo(pw, pw.rows[0]!), ["up"]);
  assert.deepEqual(codexMovesTo(pw, pw.rows[2]!), ["down"]);

  // Interactive /hooks manager (needs review & all trusted) and per-event detail screen.
  const hooksTable = [
    "  Hooks",
    "  Lifecycle hooks from config and enabled plugins.",
    "",
    "  ⚠ 2 hooks need review before they can run.",
    "",
    "  Event                 Installed   Active      Review      Description",
    "",
    "› PostToolUse           1           0           1           After a tool execute",
    "  SessionStart          1           0           1           When a new session s",
    "↓",
    "",
    "  t trust all · enter review · esc close",
  ].join("\n");
  assert.equal(codexHooksOverlayOpen(hooksTable), true);
  assert.equal(codexAtPrompt(hooksTable), false);

  const hooksTrusted = hooksTable
    .replace("  ⚠ 2 hooks need review before they can run.\n", "")
    .replace("t trust all · enter review · esc close", "enter details · esc close");
  assert.equal(codexHooksOverlayOpen(hooksTrusted), true);
  assert.equal(codexAtPrompt(hooksTrusted), false);

  const hookDetail = [
    "  PostToolUse hooks",
    "  1 hook needs review before it can run.",
    "",
    "› [!]  1  Unnamed hook · new",
    "",
    "  Event     PostToolUse",
    "  Command   echo post",
    "",
    "  t trust · esc back",
  ].join("\n");
  assert.equal(codexHooksOverlayOpen(hookDetail), true);
  assert.equal(codexAtPrompt(hookDetail), false);

  // Composer with `? / esc close` shortcuts hint stays at prompt and is not a hooks overlay.
  const shortcutsComposer = "› Ask Codex to do anything\n  GPT-6-Sol default fast · /proj\n  ? / esc close";
  assert.equal(codexHooksOverlayOpen(shortcutsComposer), false);
  assert.equal(codexAtPrompt(shortcutsComposer), true);
});

test("transcript prose and quoted hints above Codex's live composer do not look like an open dialog", () => {
  const proseAbovePrompt = [
    "  My recommendation:",
    "",
    "  1. Press Esc to close Wrap Up. Leave every chat open.",
    "  2. Let me combine and test everything in a separate working copy.",
    "",
    "  Your original files stay untouched. I'll show you the results before committing or pushing anything.",
    "",
    "  Shall we proceed that way?",
    "",
    "",
    "› Ask Codex to do anything",
    "",
    "  GPT-6.3 Astra persistent fast · ~/code/inapse-spaces · Analyze wrap-up system",
    "  ← for agents · ? for shortcuts                                                              ∞ Persistent",
  ].join("\n");
  assert.equal(codexAtPrompt(proseAbovePrompt), true);

  // Quoted approval/hooks/overlay text above a live composer is transcript, not an open overlay.
  const quotedApproval = [
    "  Would you like to run the following command?",
    "  $ echo hi",
    "› 1. Yes, proceed (y)",
    "  Press enter to confirm or esc to cancel",
    "",
    "› Ask Codex to do anything",
    "  GPT-6.3 Astra persistent fast · ~/proj",
  ].join("\n");
  assert.equal(readCodexPrompt(quotedApproval), null);
  assert.equal(codexAtPrompt(quotedApproval), true);

  const quotedHooks = [
    "  t trust all · enter review · esc close",
    "",
    "› Ask Codex to do anything",
    "  GPT-6.3 Astra persistent fast · ~/proj",
  ].join("\n");
  assert.equal(codexHooksOverlayOpen(quotedHooks), false);
  assert.equal(codexAtPrompt(quotedHooks), true);

  const workingBelowNumberedList = [
    "  Do you want to continue?",
    "  1. First option",
    "  2. Second option",
    "",
    "• Working (12s • esc to interrupt)",
    "",
    "› Ask Codex to do anything",
    "  GPT-6.3 Astra persistent fast · ~/proj",
  ].join("\n");
  assert.equal(readCodexPrompt(workingBelowNumberedList), null);
  assert.equal(codexAtPrompt(workingBelowNumberedList), true);

  // An expanded queued async-question card sitting directly above the live composer still blocks prompt sends.
  const expandedQueueAbovePrompt = [
    "• Queued follow-up inputs",
    "  Which color?",
    "  › 1. Red",
    "    2. Other",
    "  enter submit   ctrl+] skip   alt+↓ main prompt",
    "",
    "› Ask Codex to do anything",
    "  GPT-6.3 Astra persistent fast · ~/proj",
  ].join("\n");
  assert.equal(codexAtPrompt(expandedQueueAbovePrompt), false);

  // Overlays below an earlier user prompt in the transcript still block prompt detection.
  assert.equal(codexAtPrompt("› previous prompt\n\n• Done.\n\nreverse-i-search: test"), false);
  assert.equal(codexAtPrompt("› previous prompt\n\n• Done.\n\nBrowsing transcript · ↑↓/jk scroll · esc back"), false);
});
