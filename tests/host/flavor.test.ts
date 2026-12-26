// Terminal color flavor helpers (herdr-app/mods/chat/flavor.js):
// palette derivation, inline code decoration, structured markdown chunking,
// pipe table parsing, and tool verb splitting.
import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error a plain JS module of the mod's
import { isDarkBg, themeSig, flavorPalette, decorateInlineCode, inlineCodeRanges, findMatchRanges, mdChunks, parseStepsBlock, parseTableRow, splitToolVerb, toolVerb, stripHeading, parseInlineSpans, picturesAsLinks } from "../../herdr-app/mods/chat/flavor.js";
// @ts-expect-error a plain JS module of the mod's
import { formatForChat } from "../../herdr-app/mods/chat/chat-copy.js";
import { splitBlocks } from "../../host/blocks.ts";
import { CODEX_PERMISSION_MODES } from "../../host/providers/codex/adapter.ts";

const DARK = {
  background: "#1e1222",
  foreground: "#eeeeef",
  muted: "#9c96a0",
  dim: "#6c6472",
  border: "#ffffff18",
  accent: "#f1a3f0",
  ansi1: "#f69088",
  ansi2: "#69be7d",
  ansi3: "#cea655",
  ansi4: "#7faeed",
  ansi5: "#e191d1",
  ansi6: "#4cbbbe",
};

const LIGHT = {
  background: "#f2f2f7",
  foreground: "#1b1b1e",
  muted: "#636366",
  dim: "#8e8e93",
  border: "#00000017",
  accent: "#3e6b96",
  ansi1: "#ff3b30",
  ansi2: "#34c759",
  ansi3: "#ff9500",
  ansi4: "#007aff",
  ansi5: "#af52de",
  ansi6: "#32ade6",
};

test("isDarkBg and flavorPalette adapt cleanly to dark and light themes", () => {
  assert.equal(isDarkBg(DARK.background), true);
  assert.equal(isDarkBg(LIGHT.background), false);
  assert.equal(isDarkBg(null), true);

  const d = flavorPalette(DARK);
  assert.equal(d.dark, true);
  assert.equal(d.heading(1), DARK.ansi4);
  assert.equal(d.heading(2), DARK.ansi6);
  assert.equal(d.heading(3), DARK.ansi5);
  assert.equal(d.heading(4), DARK.ansi3);
  assert.equal(d.heading(5), DARK.ansi2);
  assert.equal(d.heading(6), DARK.muted);
  assert.match(d.codeBg, /^#cea655[0-9a-f]{2}$/);
  assert.equal(d.tool("bash"), DARK.ansi3);
  assert.equal(d.tool("read"), DARK.ansi4);
  assert.equal(d.tool("edit"), DARK.ansi5);
  assert.equal(d.tool("write"), DARK.ansi2);
  assert.equal(d.tool("search"), DARK.ansi6);
  assert.equal(d.mode("auto"), DARK.ansi2);
  assert.equal(d.mode("plan"), DARK.ansi5);
  assert.equal(d.mode("accept-edits"), DARK.ansi4);
  assert.equal(d.mode("default"), null);

  const l = flavorPalette(LIGHT);
  assert.equal(l.dark, false);
  assert.equal(l.heading(1), LIGHT.ansi4);
  assert.equal(l.heading(2), LIGHT.ansi4); // darker high-contrast blue on light bg
  assert.equal(l.heading(3), LIGHT.ansi5);
  assert.match(l.codeBg, /^#ff9500[0-9a-f]{2}$/);
  assert.notEqual(themeSig(DARK), themeSig(LIGHT));
});

test("a theme's own prose colours replace the ANSI ones in prose only, and change the theme fingerprint", () => {
  const INK = { ...LIGHT, background: "#f7f7f6", foreground: "#111111", accent: "#1e3a44",
    prose_heading: "#111111", prose_subheading: "#1e3a44", prose_mark: "#1e3a44",
    prose_code: "#1111110f", prose_table: "#e6e6e2", prose_thinking: "#5f5f5d" };
  const f = flavorPalette(INK);
  assert.equal(f.heading(1), "#111111");
  assert.equal(f.heading(2), "#111111");
  for (const level of [3, 4, 5]) assert.equal(f.heading(level), "#1e3a44");
  assert.equal(f.heading(6), INK.muted);
  assert.equal(f.tableHead, "#111111");
  assert.equal(f.tableHeadBg, "#e6e6e2");
  assert.equal(f.codeBg, "#1111110f");
  for (const k of ["bullet", "bulletSub", "bulletDeep", "ordered", "quoteBar", "langTag"]) assert.equal(f[k], "#1e3a44", k);
  assert.match(f.hr, /^#1e3a44[0-9a-f]{2}$/);
  assert.match(f.codeBorder, /^#1e3a44[0-9a-f]{2}$/);
  assert.equal(f.thinking, "#5f5f5d");
  assert.match(f.thinkingRail, /^#5f5f5d[0-9a-f]{2}$/);
  // Tool rows, modes and callouts keep the terminal's colours.
  assert.equal(f.tool("read"), INK.ansi4);
  assert.equal(f.tool("edit"), INK.ansi5);
  assert.equal(f.callout("warning").color, INK.ansi3);
  // One name alone changes only its own roles; a value that isn't a colour is ignored.
  const one = flavorPalette({ ...LIGHT, prose_heading: "#111111", prose_mark: "blue" });
  assert.equal(one.heading(1), "#111111");
  assert.equal(one.heading(3), LIGHT.ansi5);
  assert.equal(one.bullet, LIGHT.ansi4);
  assert.notEqual(themeSig(INK), themeSig({ ...INK, prose_heading: "#000000" }));
  assert.equal(themeSig(LIGHT), themeSig({ ...LIGHT }));
});

test("decorateInlineCode wraps standalone inline code spans without breaking links, fences or marks", () => {
  const c = "#cea65538";
  assert.equal(decorateInlineCode("Run `npm test` now.", c), `Run <mark color="${c}">\`npm test\`</mark> now.`);
  assert.equal(decorateInlineCode("Use ``foo ` bar`` and `x`.", c), `Use <mark color="${c}">\`\`foo \` bar\`\`</mark> and <mark color="${c}">\`x\`</mark>.`);
  // Already-linked code spans (from linkPaths) and markdown links stay untouched.
  const linked = "See [`src/a.ts:10`](herdr-chat-file:src%2Fa.ts%3A10) and [docs `x`](https://example.com) and `flag`.";
  assert.equal(
    decorateInlineCode(linked, c),
    `See [\`src/a.ts:10\`](herdr-chat-file:src%2Fa.ts%3A10) and [docs \`x\`](https://example.com) and <mark color="${c}">\`flag\`</mark>.`,
  );
  // Existing <mark>, fenced blocks, and 4-space indented code are never touched.
  const complex = [
    `<mark color="#11223344">\`keep\`</mark>`,
    "```ts",
    "const s = `template`;",
    "```",
    "    indented `code`",
    "Normal `ok`.",
  ].join("\n");
  assert.equal(
    decorateInlineCode(complex, c),
    [
      `<mark color="#11223344">\`keep\`</mark>`,
      "```ts",
      "const s = `template`;",
      "```",
      "    indented `code`",
      `Normal <mark color="${c}">\`ok\`</mark>.`,
    ].join("\n"),
  );
  // Invalid color or empty code leaves input untouched.
  assert.equal(decorateInlineCode("Run `x`", "not-a-color"), "Run `x`");
  assert.equal(decorateInlineCode("Empty `` ticks", c), "Empty `` ticks");
});

test("inlineCodeRanges and findMatchRanges return exact UTF-16 ranges for TextView.highlight_range", () => {
  const md = [
    "Run `npm test` and ``a ` b`` now.",
    "See [`src/a.ts`](herdr-chat-file:src%2Fa.ts) and `flag`.",
    "```ts",
    "const s = `template`;",
    "```",
    "    indented `code`",
    "Emoji 😀 `ok`.",
  ].join("\n");
  const codeSlices = inlineCodeRanges(md).map((r: { start: number; end: number }) => md.slice(r.start, r.end));
  assert.deepEqual(codeSlices, ["`npm test`", "``a ` b``", "`flag`", "`ok`"]);

  const matches = findMatchRanges("Alpha beta ALPHA and alpha!", "alpha");
  assert.deepEqual(matches.map((r: { start: number; end: number }) => "Alpha beta ALPHA and alpha!".slice(r.start, r.end)), ["Alpha", "ALPHA", "alpha"]);
  assert.deepEqual(findMatchRanges("nothing here", "  "), []);
});

test("mdChunks classifies headings, hrs, blockquotes, GitHub callouts, tables, lists and prose", () => {
  const doc = [
    "# Title",
    "",
    "Intro paragraph.",
    "",
    "---",
    "",
    "> Plain quote line 1",
    "> Plain quote line 2",
    "",
    "> [!TIP]",
    "> Helpful hint with `code`.",
    "",
    "| Name | Value |",
    "| :--- | ---: |",
    "| `a \\| b` | 42 |",
    "| two | 99 |",
    "",
    "- First item",
    "  - Nested bullet",
    "- [x] Done task",
    "- [ ] Open task",
    "",
    "1. Step one",
    "2. Step two",
  ].join("\n");

  const chunks = mdChunks(doc);
  assert.deepEqual(
    chunks.map((x: any) => x.kind),
    ["heading", "prose", "hr", "blockquote", "callout", "table", "list", "list"],
  );
  assert.equal(chunks[0].level, 1);
  assert.equal(chunks[0].heading, true);
  assert.equal(chunks[3].body, "Plain quote line 1\nPlain quote line 2");
  assert.equal(chunks[4].alert, "tip");
  assert.equal(chunks[4].body, "Helpful hint with `code`.");
  assert.deepEqual(chunks[5].headers, ["Name", "Value"]);
  assert.deepEqual(chunks[5].aligns, ["left", "right"]);
  assert.deepEqual(chunks[5].rows, [["`a \\| b`", "42"], ["two", "99"]]);
  assert.equal(chunks[6].items.length, 4);
  assert.equal(chunks[6].items[0].depth, 0);
  assert.equal(chunks[6].items[1].depth, 1);
  assert.equal(chunks[6].items[2].checked, true);
  assert.equal(chunks[6].items[3].checked, false);
  assert.equal(chunks[7].items[0].ordered, true);
  assert.equal(chunks[7].items[0].marker, "1.");
});

test("mdChunks keeps setext underlines, reference links and fenced-list blocks as prose", () => {
  const setext = "Heading\n---";
  assert.deepEqual(mdChunks(setext).map((x: any) => x.kind), ["prose"]);

  const refdef = "See [docs][1].\n\n[1]: https://example.com";
  assert.deepEqual(mdChunks(refdef), [{ kind: "prose", text: refdef, heading: false }]);

  const fencedList = "- item\n  ```sh\n  echo hi\n  ```";
  assert.deepEqual(mdChunks(fencedList).map((x: any) => x.kind), ["prose"]);
});

test("parseTableRow handles escaped pipes and inline code pipes", () => {
  assert.deepEqual(parseTableRow("| `a | b` | c \\| d | plain |"), ["`a | b`", "c | d", "plain"]);
});

test("splitToolVerb extracts leading semantic tool verbs", () => {
  assert.deepEqual(splitToolVerb("$ git status"), { verb: "$", rest: "git status" });
  assert.deepEqual(splitToolVerb("Grep foo in src/"), { verb: "Grep", rest: "foo in src/" });
  assert.deepEqual(splitToolVerb("Fetch https://example.com"), { verb: "Fetch", rest: "https://example.com" });
  assert.equal(splitToolVerb("mcp server · query"), null);
});

test("every provider's permission modes get a color of their own, on dark and light; Manual and custom stay plain", () => {
  const claude = ["default", "acceptEdits", "plan", "auto", "bypassPermissions", "dontAsk"];
  const codex = CODEX_PERMISSION_MODES.map((m: { id: string }) => m.id);
  const antigravity = ["default", "accept-edits", "auto", "plan"];
  assert.deepEqual(codex, ["untrusted", "read-only", "auto", "auto-review", "full", "plan"], "the Codex list this test covers");
  for (const [name, t] of [["dark", DARK], ["light", LIGHT]] as const) {
    const f = flavorPalette(t);
    for (const id of [...claude, ...codex, ...antigravity]) {
      if (id === "default") assert.equal(f.mode(id), null, `${name}: Manual is plain`);
      else assert.match(f.mode(id) ?? "", /^#[0-9a-f]{6}$/, `${name}: ${id} has a color`);
    }
    assert.equal(f.mode("custom"), null, `${name}: a Codex configuration of your own is plain`);
    // Within one provider's picker, each mode its own color (Auto-review is Auto with a reviewer: Auto's green).
    for (const [p, ids] of [["claude", claude], ["codex", codex.filter((id: string) => id !== "auto-review")], ["antigravity", antigravity]] as const) {
      const colors = ids.filter((id) => id !== "default").map((id) => f.mode(id));
      assert.equal(new Set(colors).size, colors.length, `${name}/${p}: ${colors.join(" ")}`);
    }
    assert.equal(f.mode("auto-review"), f.mode("auto"));
    assert.equal(f.mode("full"), t.ansi1, "no sandbox, no approvals: red, as bypassPermissions");
    assert.equal(f.mode("bypassPermissions"), t.ansi1);
    assert.equal(f.mode("untrusted"), t.ansi3);
  }
  assert.equal(flavorPalette(DARK).mode("read-only"), DARK.ansi6);
  assert.equal(flavorPalette(LIGHT).mode("read-only"), LIGHT.ansi4, "cyan is too faint on a light background");
});

test("a REPL row is REPL and its description, whatever word the description starts with", () => {
  const script = { type: "script", code: "await $`npm test`" };
  assert.deepEqual(toolVerb("Run the tests", script), { verb: "REPL", rest: "Run the tests", kind: "script" });
  assert.deepEqual(toolVerb("Read flavor.js reference implementation", script), { verb: "REPL", rest: "Read flavor.js reference implementation", kind: "script" });
  assert.deepEqual(toolVerb("REPL", script), { verb: "REPL", rest: "", kind: "script" }, "no description: the name alone");
  assert.deepEqual(toolVerb("", script), { verb: "REPL", rest: "", kind: "script" });
  // A tool that really is Read keeps its verb and its own color.
  assert.deepEqual(toolVerb("Read src/a.ts", { type: "read" }), { verb: "Read", rest: "src/a.ts", kind: "read" });
  assert.deepEqual(toolVerb("$ git status", { type: "bash" }), { verb: "$", rest: "git status", kind: "bash" });
  assert.equal(toolVerb("mcp server · query", { type: "generic" }), null);
});

test("a Poll's Waiting row has the wait color, with what it waits for after it", () => {
  const poll = { type: "generic", tool: "Poll" };
  assert.deepEqual(toolVerb("Waiting", poll), { verb: "Waiting", rest: "", kind: "wait" });
  assert.deepEqual(toolVerb("Waiting for #12 Run the tests, #13 Build", poll), { verb: "Waiting", rest: "for #12 Run the tests, #13 Build", kind: "wait" });
  assert.equal(flavorPalette(DARK).tool("wait"), DARK.ansi6);
  assert.equal(flavorPalette(LIGHT).tool("wait"), LIGHT.ansi4);
  assert.notEqual(flavorPalette(DARK).tool("wait"), flavorPalette(DARK).tool("script"), "a wait and the script it waits for read apart");
  assert.notEqual(flavorPalette(DARK).tool("wait"), flavorPalette(DARK).tool("generic"));
});

test("toolVerb infers semantic tool kind from verb alone for activity drawer rows", () => {
  assert.deepEqual(toolVerb("$ git status"), { verb: "$", rest: "git status", kind: "bash" });
  assert.deepEqual(toolVerb("Read src/app.ts"), { verb: "Read", rest: "src/app.ts", kind: "read" });
  assert.deepEqual(toolVerb("Edit src/app.ts"), { verb: "Edit", rest: "src/app.ts", kind: "edit" });
  assert.deepEqual(toolVerb("Write src/new.ts"), { verb: "Write", rest: "src/new.ts", kind: "write" });
  assert.deepEqual(toolVerb("Grep flavor"), { verb: "Grep", rest: "flavor", kind: "search" });
  assert.deepEqual(toolVerb("Fetch https://example.com"), { verb: "Fetch", rest: "https://example.com", kind: "web" });
  assert.deepEqual(toolVerb("Agent explore"), { verb: "Agent", rest: "explore", kind: "agent" });
});

test("stripHeading and parseInlineSpans keep inline code, emphasis and clickable links for colored headings", () => {
  assert.equal(stripHeading("### 1. Left-pane `← →` arrows ###"), "1. Left-pane `← →` arrows");
  assert.equal(stripHeading("# Title"), "Title");
  assert.deepEqual(parseInlineSpans("1. See [`rich.js`](file:///rich.js) and `flavor.js` **now**"), [
    { text: "1. See " },
    { url: "file:///rich.js", text: "rich.js", code: true },
    { text: " and " },
    { text: "flavor.js", code: true },
    { text: " " },
    { bold: true, text: "now" },
  ]);
  assert.deepEqual(parseInlineSpans("Plain *em* and ~~old~~"), [
    { text: "Plain " },
    { italic: true, text: "em" },
    { text: " and " },
    { strike: true, text: "old" },
  ]);
  assert.deepEqual(parseInlineSpans("Use _italic_, ***both***, and keep snake_case_name literal"), [
    { text: "Use " },
    { italic: true, text: "italic" },
    { text: ", " },
    { bold: true, italic: true, text: "both" },
    { text: ", and keep snake_case_name literal" },
  ]);
});

test("picturesAsLinks: a picture left in prose shows as a link with its words; code spans keep theirs", () => {
  assert.equal(picturesAsLinks("see ![shot](/tmp/a.png) here"), "see [shot](/tmp/a.png) here");
  assert.equal(picturesAsLinks("![](/tmp/b.png)"), "[picture](/tmp/b.png)");
  assert.equal(picturesAsLinks("`![kept](/c.png)` but ![y](/y.png)"), "`![kept](/c.png)` but [y](/y.png)");
  assert.equal(picturesAsLinks("[a link](u) and !important"), "[a link](u) and !important");
});

test("mdChunks parses omp colon-fenced callouts (all 6 kinds, titles, nested fences, embedded code)", () => {
  const kinds = ["note", "tip", "important", "warning", "caution", "insight"] as const;
  const f = flavorPalette(DARK);
  const icons = new Set(kinds.map((k) => f.callout(k).icon));
  assert.equal(icons.size, 6, "every callout kind gets its own icon");
  for (const k of kinds) {
    const c = f.callout(k);
    assert.ok(c.color && c.bg && c.border && c.badgeBg && c.label);
  }

  const doc = [
    "Intro.",
    ":::note Heads up",
    "Restart `omp` once.",
    ":::",
    "",
    "::::warning Outer warning",
    "Watch out:",
    ":::insight Inner insight",
    "Nested detail with `code`.",
    ":::",
    "::::",
    "",
    ":::tip With fence",
    "```md",
    ":::",
    "```",
    "Still inside tip.",
    ":::",
  ].join("\n");

  const chunks = mdChunks(doc);
  assert.deepEqual(chunks.map((c: any) => c.kind), ["prose", "callout", "callout", "callout"]);
  assert.equal(chunks[1].alert, "note");
  assert.equal(chunks[1].title, "Heads up");
  assert.equal(chunks[1].body, "Restart `omp` once.");

  assert.equal(chunks[2].alert, "warning");
  assert.equal(chunks[2].title, "Outer warning");
  const inner = mdChunks(chunks[2].body);
  assert.deepEqual(inner.map((c: any) => c.kind), ["prose", "callout"]);
  assert.equal(inner[1].alert, "insight");
  assert.equal(inner[1].title, "Inner insight");
  assert.equal(inner[1].body, "Nested detail with `code`.");

  assert.equal(chunks[3].alert, "tip");
  assert.equal(chunks[3].title, "With fence");
  assert.ok(chunks[3].body.includes("Still inside tip."));

  // splitBlocks keeps balanced colon containers intact even with embedded backtick fences
  const split = splitBlocks(doc, false);
  assert.equal(split.length, 1);
  assert.equal(split[0]?.type, "markdown");

  // formatForChat strips raw ::: fences cleanly
  const copied = formatForChat(":::note Heads up\nRestart `omp`.\n:::");
  assert.equal(copied.includes(":::"), false);
  assert.ok(copied.includes("Note — Heads up"));
});

test("mdChunks & parseStepsBlock parse omp :::steps blocks (titles, ✓/✗/○, continuations)", () => {
  const doc = [
    ":::steps Verification",
    "- ✓ `npm run typecheck` — 0 errors",
    "  extra detail line",
    "- ✗ `bun test` — 1 failure",
    "- ○ Manual live check pending",
    ":::",
    "",
    ":::steps",
    "✓ Bare checkmark item",
    "○ Bare pending item",
    ":::",
  ].join("\n");

  const chunks = mdChunks(doc);
  assert.deepEqual(chunks.map((c: any) => c.kind), ["steps", "steps"]);
  assert.equal(chunks[0].title, "Verification");
  assert.deepEqual(chunks[0].items, [
    { status: "done", text: "`npm run typecheck` — 0 errors\nextra detail line" },
    { status: "fail", text: "`bun test` — 1 failure" },
    { status: "pending", text: "Manual live check pending" },
  ]);
  assert.equal(chunks[1].title, null);
  assert.deepEqual(chunks[1].items, [
    { status: "done", text: "Bare checkmark item" },
    { status: "pending", text: "Bare pending item" },
  ]);
  assert.deepEqual(parseStepsBlock(["- [x] Done", "- [ ] Todo"]), [
    { status: "done", text: "Done" },
    { status: "pending", text: "Todo" },
  ]);
});
