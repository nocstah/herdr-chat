import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error plain JS mod file (no .d.ts)
import { groupVerificationBlocks, normalizeSectionTitle, verificationHasIssues, verificationOpen } from "../../herdr-app/mods/chat/verification.js";
// @ts-expect-error plain JS mod file (no .d.ts)
import { checkEvidence } from "../../herdr-app/mods/chat/evidence.js";

test("groupVerificationBlocks preserves untouched block keys when no Verification section exists", () => {
  const blocks = [
    { type: "markdown", text: "### Changes\n- Updated scrollbar." },
    { type: "code", lang: "ts", code: "const x = 1;", open: false },
    { type: "markdown", text: "All done." },
  ];
  const entries = groupVerificationBlocks(blocks);
  assert.equal(entries.length, 3);
  assert.deepEqual(
    entries.map((e: any) => [e.kind, e.keySuffix, e.block.type]),
    [
      ["block", "0", "markdown"],
      ["block", "1", "code"],
      ["block", "2", "markdown"],
    ],
  );
});

test("groupVerificationBlocks splits a single markdown block into before, collapsed Verification, and after", () => {
  const md = [
    "### Changes",
    "- Fixed Paddock scroll container.",
    "",
    "### Verification",
    "- `bun test paddock.test.ts` — 46 pass, 0 fail.",
    "- `unittest test_installer.py` — 2 pass, 0 fail.",
    "",
    "### Next steps",
    "Run `inapse-spaces repair`.",
  ].join("\n");

  const entries = groupVerificationBlocks([{ type: "markdown", text: md }]);
  assert.equal(entries.length, 3);
  assert.equal(entries[0].kind, "block");
  assert.equal(entries[0].block.text, "### Changes\n- Fixed Paddock scroll container.");
  assert.equal(entries[1].kind, "verification");
  assert.equal(entries[1].title, "Verification");
  assert.equal(entries[1].hasIssues, false);
  assert.equal(entries[1].itemCount, 2);
  assert.equal(entries[2].kind, "block");
  assert.equal(entries[2].block.text, "### Next steps\nRun `inapse-spaces repair`.");
});

test("groupVerificationBlocks groups multi-block Verification spanning markdown and code cards", () => {
  const blocks = [
    { type: "markdown", text: "Fixed it.\n\n### Verification\nRan:" },
    { type: "code", lang: "bash", code: "bun test\n# 12 passed, 0 failed", open: false },
    { type: "markdown", text: "All green.\n\n---\nReady to merge." },
  ];
  const entries = groupVerificationBlocks(blocks);
  assert.equal(entries.length, 3);
  assert.equal(entries[0].block.text, "Fixed it.");
  assert.equal(entries[1].kind, "verification");
  assert.equal(entries[1].hasIssues, false);
  assert.deepEqual(
    entries[1].blocks.map((x: any) => x.block.type),
    ["markdown", "code", "markdown"],
  );
  assert.equal(entries[2].kind, "block");
  assert.equal(entries[2].block.text, "---\nReady to merge.");
});

test("verificationHasIssues auto-expands failed/skipped/unrun checks without false positives on 0 fail or test names", () => {
  assert.equal(verificationHasIssues("- 46 pass, 0 fail\n- error-handling.test.ts passed, 0 errors, 0 skipped"), false);
  assert.equal(verificationHasIssues("- Fixed failing scrollbar test — 12 passed, no failures"), false);
  assert.equal(verificationHasIssues("- Failed: 0"), false);

  assert.equal(verificationHasIssues("- 46 pass, 1 fail"), true);
  assert.equal(verificationHasIssues("- Build failed with exit code 1"), true);
  assert.equal(verificationHasIssues("- Browser test could not run because server was stopped"), true);
  assert.equal(verificationHasIssues("- Android check was skipped"), true);
  assert.equal(verificationHasIssues("- Physical phone check: not verified"), true);
  assert.equal(verificationHasIssues("FAIL tests/auth.test.ts"), true);
  assert.equal(verificationHasIssues("- ❌ Lint"), true);
});

test("verificationOpen collapses passing by default, auto-expands issues, honors manual XOR toggle, and opens on Find match", () => {
  const passing = { hasIssues: false, searchText: "Verification\n46 pass, 0 fail" };
  const failing = { hasIssues: true, searchText: "Verification\n1 failed in auth" };
  const expanded = new Set<string>();

  assert.equal(verificationOpen(passing, expanded, "verif:m1:0"), false);
  assert.equal(verificationOpen(failing, expanded, "verif:m2:0"), true);

  // Manual toggle flips both passing (open) and failing (closed)
  expanded.add("verif:m1:0");
  expanded.add("verif:m2:0");
  assert.equal(verificationOpen(passing, expanded, "verif:m1:0"), true);
  assert.equal(verificationOpen(failing, expanded, "verif:m2:0"), false);

  // Find query matching text inside a collapsed section auto-opens it
  expanded.clear();
  assert.equal(verificationOpen(passing, expanded, "verif:m1:0", "46 pass"), true);
  assert.equal(verificationOpen(passing, expanded, "verif:m1:0", "unrelated"), false);
});

test("bold **Verification** headings and nested subheadings work, while fenced headings and prose titles are ignored", () => {
  assert.equal(normalizeSectionTitle("✅ Verification:"), "Verification");

  const boldEntries = groupVerificationBlocks([
    { type: "markdown", text: "Done.\n\n**Verification:**\n- `npm test` passed\n\n**Notes**\nNo restart needed." },
  ]);
  assert.equal(boldEntries.length, 3);
  assert.equal(boldEntries[1].kind, "verification");
  assert.equal(boldEntries[1].hasIssues, false);
  assert.equal(boldEntries[2].block.text, "**Notes**\nNo restart needed.");

  const fencedEntries = groupVerificationBlocks([
    { type: "markdown", text: "```md\n### Verification\n- inside fence\n```" },
  ]);
  assert.equal(fencedEntries.length, 1);
  assert.equal(fencedEntries[0].kind, "block");

  const proseHeadingEntries = groupVerificationBlocks([
    { type: "markdown", text: "### Testing the new flow yourself\nClick the arrow." },
  ]);
  assert.equal(proseHeadingEntries.length, 1);
  assert.equal(proseHeadingEntries[0].kind, "block");
});

test("a checks section that doesn't clearly pass is never ticked and stays open, and a question after it stays outside the fold", () => {
  const results = [
    "Tests were skipped.", "Tests not run.", "No tests were run.", "3 skipped.", "1 fail, 24 pass.",
    "Browser tests timed out.", "Build failed.", "2 tests failed.", "Unable to run tests.", "Not verified.",
    "Tests are pending.", "I haven't checked this yet.", "Checks blocked by an outage.", "ยังไม่ได้ทดสอบ",
    "No se ejecutaron las pruebas.", "I didn't run tests.", "Run these after a restart.", "0 passed.", "未测试", "12 passed, 1 skipped.",
  ];
  const decision = "Should I deploy to `staging` or production?";
  for (const section of ["Verification", "Tests", "Checks", "Test results", "Testing"]) {
    for (const result of results) {
      const text = `Waiting.\n\n## ${section}\n${result}\n\n${decision}`;
      const entries = groupVerificationBlocks([{ type: "markdown", text }]);
      const fold = entries.find((e: any) => e.kind === "verification");
      assert.ok(fold, text);
      assert.equal(fold.confirmed, false, text);
      assert.equal(verificationOpen(fold, null, "k"), true, text);
      assert.ok(fold.blocks.some((x: any) => x.block.text.includes(result)), text);
      assert.ok(entries.some((e: any) => e.kind === "block" && e.block.text.includes(decision)), text);
    }
  }
  const passed = groupVerificationBlocks([{ type: "markdown", text: "Done.\n\n## Tests\n- 3 passed, 0 failed." }])[1];
  assert.deepEqual([passed.confirmed, passed.hasIssues, verificationOpen(passed, null, "k")], [true, false, false]);
});

test("checkEvidence: partial results, qualifications and quoted successes are never a pass", () => {
  assert.equal(checkEvidence("## Tests\n- 3 passed, 0 failed.").status, "passed");
  assert.equal(checkEvidence("## Tests\n- 3 passed, 1 skipped.").status, "partial");
  assert.equal(checkEvidence("The build failed.\n## Tests\n- 3 passed.").status, "failed");
  assert.equal(checkEvidence("## Checks\nNot run.").status, "unverified");
  assert.equal(checkEvidence("## Checks\nRun these tomorrow.").status, "unknown");
  for (const result of [
    "8 passed out of 10.", "8 passed (out of 10).", "8 passed, 2 ignored.",
    "Tests passed. CI is running.", "9 passed.\n## Failed tests",
    "8 of 10 tests passed.", "0/12 passed.", "3 passed, 2 cancelled.", "10 passed, 1 canceled.",
    "Tests passed locally, but CI is still running.", "I can't say the tests passed.", "Tests might have passed.",
    "9 passed.\n## Browser tests not run", "5 passed.\n## Integration checks cancelled",
    "Tests passed, except the manual checks.", "> All tests passed.", "Tests passed. CI pending.",
  ]) assert.notEqual(checkEvidence("Updated.\n## Verification\n" + result).status, "passed", result);
  for (const result of ["8/8 tests passed.", "8 passed out of 8.", "8 passed, 0 ignored.", "3 passed, 0 cancelled."]) {
    assert.equal(checkEvidence(result).status, "passed", result);
  }
});
