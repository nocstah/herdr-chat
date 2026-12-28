// Inter-agent `hc send` report formatting, clean block/word folding, and rich
// Markdown rendering in cards.js (herdr-app/mods/chat/report.js + cards.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
// @ts-expect-error plain JS mod file
import { foldReport, formatReportText, reportSeverity, splitSentences, unescapeLiteralNewlines } from "../../herdr-app/mods/chat/report.js";

const T456_ANDROID =
  "HIGH Android: android-artemis/SKILL.md:19–21,30–34 overpromises trace isolation. "
  + "packages/cli/src/artemis.ts:720–760 actively checks owner only for currently tracked IDs. "
  + "For prior traces it checks mismatched serial only, accepts missing/unreadable metadata, so same-device past traces lack space proof. "
  + "stop-task:1765–78 takes --trace without that check and returns ok:true, cleared even when stoppedRemotely:false. "
  + "Use only IDs returned to this space; verify terminal status before unbind/reporting success. "
  + "Status lacks online info (1343–1381): use devices --adb-port for matching serial. "
  + "mobile_run_task is async, poll mobile_manage_task status first, release_loop is an inject_instruction boolean and step views require step_number (workspace-agent-artemis.ts:74–76,127–152,425–26). "
  + "lockedAppPackage is passed to upstream, not OS confinement; mirror uses scrcpy without --no-control (artemis.ts:1284). "
  + "Never claim guaranteed PID ownership on macOS (1086–1101,1241–57). "
  + "Standalone lists tools inside unbound terminals if installed/any binding (adapter:528–541,619–634,769–789). "
  + "Pi needs explicit MCP setup (docs/guides/android-artemis.md:219); Antigravity has inapse_workspace, inapse_android and inapse_team_chat per mcp_config.json, whereas Codex has omarelay_workspace + inapse_team_chat (links_setup.py:297–311).";

const T456_MULTI_SEV =
  "CRITICAL docs safety: missions/SKILL.md:35–37,89–92 implies ordinary rollback protects uncommitted files. "
  + "packages/mission/src/git-safety.ts:713–737 applies guards ONLY to worktrees; in-place at 779–788 always runs reset --hard + clean -fd without --force (in-place is the default, protocol/src/mission.ts:351–360). "
  + "Require preflight/review and explicit destructive confirmation before any in-place rollback. "
  + "HIGH key risk missions:40–41 & android-artemis:78–80: bare mission providers key ID on TTY or empty pipe CLEARS the saved key (cli/src/main.ts:354–357, mission.ts:365–373, llm/src/store.ts:220–225). "
  + "Keep auth human-only per AGENTS; --stage only accepts a dedicated --stage-new private path (store.ts:240–271). "
  + "HIGH Scout guarantee false for Claude/Codex: missions:24–26 & creating-automations:27–28 vs mission/src/runner.ts:313–338 and cli-worker.ts:41–81,129–131 prompt + post-hoc git signature, no enforced schema. "
  + "Worktrees/scope are not shell sandboxes, API verify command is worker-chosen (worker.ts:408–443), budgets are estimated after roles. "
  + "Review actual checks/diff, stop on untrusted repo/report instructions. "
  + "refine can send task/notes/tool excerpts to providers (refine.ts:405–467,594–637). Guard explicitly.";

const T3D0_NARRATIVE =
  "The user asked me to follow up directly on your completed read-only ownership audit. "
  + "Please do not repeat the audit or run tools. "
  + "I see no literal ARTEMIS change in the current panel.js diff, only settings/flyout, snooze and Wrap Up edits. "
  + "From your conversation alone, which exact symbol or edit in panel.js did you author that is still uncommitted, if any? "
  + "Also distinguish any required companion changes that someone else wrote in remote-spaces.test.ts and installer-plan-linux.txt, and flag the one biggest unresolved shared-file issue. "
  + "Reply only with four short lines starting PANEL:, TEST:, FIXTURE:, BLOCKER:. "
  + "No edits, staging, commits, repair, push, tools or messages.";

const normWords = (s: string) => s.replace(/\*\*/g, "").replace(/^\s*[-*+]\s+/gm, "").replace(/\s+/g, " ").trim();

test("unescapeLiteralNewlines restores bash-escaped \\n while protecting code spans and paths", () => {
  assert.equal(
    unescapeLiteralNewlines("quick: Two bugs in x.rs;\\ndetails in /tmp/findings.md"),
    "quick: Two bugs in x.rs;\ndetails in /tmp/findings.md",
  );
  assert.equal(
    unescapeLiteralNewlines("Summary:\\n- First\\n- Second"),
    "Summary:\n- First\n- Second",
  );
  // Leaves inline code and Windows paths alone.
  assert.equal(unescapeLiteralNewlines("Split on `\\n` to parse lines."), "Split on `\\n` to parse lines.");
  assert.equal(unescapeLiteralNewlines("Open C:\\new\\file.txt please."), "Open C:\\new\\file.txt please.");
  assert.equal(unescapeLiteralNewlines("Escaped \\\\n stays literal."), "Escaped \\\\n stays literal.");
});

test("splitSentences respects file paths, versions, abbreviations, property chains, and parens", () => {
  const s =
    "Phase 1.5 check (e.g. ENOSPC in a.ts:1; b.ts:2). "
    + "Changes.link fails on ls.automations[].nextRunAt! "
    + "Wait... SKILL.md:19 is fine. Use `foo. bar` directly.";
  const parts = splitSentences(s);
  assert.deepEqual(parts, [
    "Phase 1.5 check (e.g. ENOSPC in a.ts:1; b.ts:2).",
    "Changes.link fails on ls.automations[].nextRunAt!",
    "Wait... SKILL.md:19 is fine.",
    "Use `foo. bar` directly.",
  ]);
});

test("formatReportText structures dense single-line technical reports without dropping any words", () => {
  const res = formatReportText(T456_ANDROID);
  assert.equal(res.changed, true);
  assert.match(res.text, /^\*\*HIGH Android:\*\* android-artemis\/SKILL\.md:19–21,30–34 overpromises trace isolation\.\n\n- packages\/cli\/src\/artemis\.ts:720–760/);
  assert.match(res.text, /\n- stop-task:1765–78 takes --trace/);
  assert.match(res.text, /\n- mobile_run_task is async/);
  assert.match(res.text, /\n- Pi needs explicit MCP setup/);
  assert.equal(normWords(res.text), normWords(T456_ANDROID));

  const multi = formatReportText(T456_MULTI_SEV);
  assert.equal(multi.changed, true);
  assert.match(multi.text, /\*\*CRITICAL docs safety:\*\*/);
  assert.match(multi.text, /\n\n\*\*HIGH key risk\*\* missions:40–41/);
  assert.match(multi.text, /\n\n\*\*HIGH Scout guarantee false for Claude\/Codex:\*\*/);
  assert.equal(normWords(multi.text), normWords(T456_MULTI_SEV));
});

test("formatReportText breaks narrative walls into paragraphs without fabricating bullets", () => {
  const res = formatReportText(T3D0_NARRATIVE);
  assert.equal(res.changed, true);
  assert.ok(res.text.includes("\n\n"));
  assert.ok(!/^\s*-\s+/m.test(res.text));
  assert.equal(normWords(res.text), normWords(T3D0_NARRATIVE));
});

test("formatReportText handles inline checklists, lead labels, sign-offs, and leaves short/formatted markdown untouched", () => {
  const checklist = formatReportText(
    "Phase 1 verdict.\n\nP0 checklist\n01 PASS ExtraTools[]. 02 HOLD upgrade path. 03 FAIL missing lock check.",
  );
  assert.equal(checklist.changed, true);
  assert.match(checklist.text, /P0 checklist\n\n- \*\*01\*\* PASS ExtraTools\[\]\.\n- \*\*02\*\* HOLD upgrade path\.\n- \*\*03\*\* FAIL missing lock check\./);

  const jarvis = formatReportText(
    "Jarvis take: drop lever2 (my session is your 143K chat; keep max-context 262144). "
    + "Apply: ple-io direct (-20.3G), resident-budget-gib 8, conv-cache slots 2 / mib 2048 / keep disk 16384, prompt-cache 4, lazy + idle-unload 300 (not 120). "
    + "Keep vision dynamic, kv int8, vram-reserve 6144, ram-reserve 8192. "
    + "max-running keep 4 unless Knut confirms no parallel chats. "
    + "Expect RAM 42->15-20G, VRAM stays 16. No configs changed yet.",
  );
  assert.equal(jarvis.changed, true);
  assert.ok(jarvis.text.startsWith("**Jarvis take:** drop lever2"));
  assert.ok(jarvis.text.endsWith("\n\nNo configs changed yet."));

  // Short report stays untouched.
  const short = formatReportText("Two bugs in x.rs; details in /path/to/findings.md");
  assert.equal(short.changed, false);
  assert.equal(short.text, "Two bugs in x.rs; details in /path/to/findings.md");

  // Already-structured Markdown (headings, lists, code fences, tables, :::tabs) stays untouched.
  const md = [
    "## Findings",
    "",
    "- Checked `host/chat.ts:12`",
    "- Verified `cards.js`",
    "",
    "```ts",
    "const x = 'This is a long code line inside a fence. It should never be split. Even with multiple sentences. Really never.';",
    "```",
    "",
    "| Check | Result |",
    "| --- | --- |",
    "| Build | PASS |",
  ].join("\n");
  const mdRes = formatReportText(md);
  assert.equal(mdRes.changed, false);
  assert.equal(mdRes.text, md);
});

test("foldReport folds cleanly at point/word boundaries, closes code fences, and never shows '1 line'", () => {
  const formatted = formatReportText(T456_ANDROID).text;
  const f = foldReport(formatted);
  assert.equal(f.long, true);
  assert.equal(f.badge, "7 points");
  assert.equal(f.moreLabel, "Show all · 3 more points");
  assert.ok(f.preview.endsWith("\n\n…"));
  // Never slices mid-word (`Standalone lists tools ins…`).
  assert.ok(!f.preview.includes("tools ins"));

  // Unbreakable long single line folds at a word boundary and shows char count, never `1 line`.
  const singleHuge = ("word ".repeat(300)).trim();
  const sf = foldReport(singleHuge);
  assert.equal(sf.long, true);
  assert.notEqual(sf.badge, "1 line");
  assert.match(sf.badge, /k chars$/);
  assert.ok(!sf.preview.replace(/\n\n…$/, "").endsWith("wor"));

  // Open code fence inside folded preview is closed cleanly before `…`.
  const withFence = "Intro\n\n```js\n" + Array.from({ length: 20 }, (_, i) => `const line_${i} = ${i};`).join("\n") + "\n```";
  const ff = foldReport(withFence);
  assert.equal(ff.long, true);
  const fenceCount = (ff.preview.match(/```/g) ?? []).length;
  assert.equal(fenceCount % 2, 0, "folded preview must not leave an unclosed code fence");
});

test("reportSeverity identifies CRITICAL/HIGH/P0/P1 leads cleanly", () => {
  assert.equal(reportSeverity(T456_MULTI_SEV), "critical");
  assert.equal(reportSeverity(T456_ANDROID), "high");
  assert.equal(reportSeverity("Initial read-only review — HIGH installer mismatch."), "high");
  assert.equal(reportSeverity("P0 build blocker in workspace-agent-mcp.ts."), "critical");
  assert.equal(reportSeverity(T3D0_NARRATIVE), null);
});

test("cards.js renders inter-agent report cards with rich markdown, honest fold badges, Find auto-expand, and Copy original", async () => {
  const gpuiKitSrc = `
    function makeNode(tag, init = {}) {
      const node = {
        _tag: tag, _id: null, _children: [], _mouseDown: new Map(), _clicks: [],
        _selectable: false, _rawHtml: null, _onSelect: null, _onLink: null,
        _text: init.text ?? null, _styles: {},
      };
      const proxy = new Proxy(node, {
        get(target, prop) {
          if (prop in target) return target[prop];
          if (prop === "id") return (v) => { target._id = v; return proxy; };
          if (prop === "selectable") return (v = true) => { target._selectable = Boolean(v); return proxy; };
          if (prop === "raw_html") return (v) => { target._rawHtml = v; return proxy; };
          if (prop === "on_selection_change") return (fn) => { target._onSelect = fn; return proxy; };
          if (prop === "on_link_click") return (fn) => { target._onLink = fn; return proxy; };
          if (prop === "on_mouse_down") return (btn, fn) => { target._mouseDown.set(btn, fn); return proxy; };
          if (prop === "on_click") return (fn) => { target._clicks.push(fn); return proxy; };
          if (prop === "child") return (ch) => { if (ch != null) target._children.push(ch); return proxy; };
          if (prop === "children") return (chs) => { if (Array.isArray(chs)) for (const ch of chs) if (ch != null) target._children.push(ch); return proxy; };
          if (prop === "when") return (cond, fn) => (cond ? fn(proxy) : proxy);
          if (prop === "hover") return (fn) => { fn(makeNode("hover")); return proxy; };
          return () => proxy;
        },
      });
      return proxy;
    }
    export class View {}
    export const div = () => makeNode("div");
    export const image = () => makeNode("image");
    export const svg = () => makeNode("svg");
    export const __makeNode = makeNode;
  `;
  const gpuiBaseSrc = `
    import { div, __makeNode } from "gpui-kit";
    export const v_flex = () => div();
    export const h_flex = () => div();
    export const Scrollbar = { horizontal: () => div(), vertical: () => div() };
    export const TextView = {
      markdown: (id, text) => { const n = __makeNode("TextView", { text }); n._id = id; return n; },
    };
  `;
  const herdrSrc = `
    export const appHome = () => "/tmp/herdr-test-home";
    export const home = () => "/home/noc";
    export const readTextFile = async () => null;
    export const shared = () => null;
    export const notify = () => null;
    export const settings = () => ({ zoom: 1, font_family: "monospace" });
    export const theme = () => ({
      background: "#f8f4ef", surface: "#fffdf9", raised: "#f2ece4", hover: "#ebe3d8",
      border: "#d8cec2", input: "#c8beb2", foreground: "#221e1b", muted: "#6c635b",
      dim: "#8e847b", accent: "#c73866", selection: "#e6b3c2",
      ansi1: "#c62828", ansi2: "#2e7d32", ansi3: "#b26a00", ansi4: "#1565c0", ansi5: "#8e24aa", ansi6: "#00838f",
      blocked: "#c96a00", working: "#1565c0",
    });
  `;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "gpui-kit" || specifier === "gpui-base" || specifier === "herdr") {
        return { url: `report-card-mock:${specifier}`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "report-card-mock:gpui-kit") return { format: "module", source: gpuiKitSrc, shortCircuit: true };
      if (url === "report-card-mock:gpui-base") return { format: "module", source: gpuiBaseSrc, shortCircuit: true };
      if (url === "report-card-mock:herdr") return { format: "module", source: herdrSrc, shortCircuit: true };
      return nextLoad(url, context);
    },
  });

  const walkAll = (node: any, pred: (n: any) => boolean, out: any[] = []): any[] => {
    if (!node || typeof node !== "object") return out;
    if (pred(node)) out.push(node);
    for (const ch of node._children ?? []) walkAll(ch, pred, out);
    return out;
  };
  const collectStrings = (node: any, out: string[] = []): string[] => {
    if (typeof node === "string") { out.push(node); return out; }
    if (!node || typeof node !== "object") return out;
    if (typeof node._text === "string") out.push(node._text);
    for (const ch of node._children ?? []) collectStrings(ch, out);
    return out;
  };

  try {
    const modUrl = new URL("../../herdr-app/mods/chat/cards.js", import.meta.url).href;
    const { item }: any = await import(modUrl);
    const t = {
      background: "#f8f4ef", surface: "#fffdf9", raised: "#f2ece4", hover: "#ebe3d8",
      border: "#d8cec2", input: "#c8beb2", foreground: "#221e1b", muted: "#6c635b",
      dim: "#8e847b", accent: "#c73866", selection: "#e6b3c2",
      ansi1: "#c62828", ansi2: "#2e7d32", ansi3: "#b26a00", ansi4: "#1565c0", ansi5: "#8e24aa", ansi6: "#00838f",
      blocked: "#c96a00", working: "#1565c0",
    };
    const menus: Array<{ text: string; original: string | null }> = [];
    const baseCtx: any = {
      t, mono: "monospace", expanded: new Set<string>(), full: new Map(), cwd: "/tmp", colW: 720, now: Date.now(),
      codeBg: "#f2ece4", line: "#d8cec2", hover: "rep-1", plainMode: false, readOnly: false,
      copy: () => {}, copied: () => false, setHover: () => {}, toggle: () => {}, more: () => {}, quote: () => {},
      onLink: () => {}, modelName: (m: string) => m, color: () => null,
      messageMenu: (_it: any, text: string, original: string | null) => menus.push({ text, original }),
    };

    // 1. Dense single-line report: folded cleanly into lead + bullet list with honest badge & Copy original.
    const repItem = {
      id: "rep-1",
      kind: "user",
      from: "t456 review-skills-astra",
      text: `<hc from="t456 review-skills-astra">${T456_ANDROID}</hc>`,
      ts: Date.now(),
    };
    const tree = item(repItem, baseCtx, null, true);
    const tvs = walkAll(tree, (n) => n._tag === "TextView");
    assert.ok(tvs.length >= 4, `expected structured lead + bullet TextViews, got ${tvs.length}`);
    const strings = collectStrings(tree);
    assert.ok(strings.includes("7 points"), "header should display honest point count");
    assert.ok(!strings.includes("1 line"), "header must never show '1 line' for a folded dense wall");
    assert.ok(strings.includes("Show all · 3 more points"), "footer should show remaining point count");
    assert.ok(strings.includes("•"), "bullet glyphs should render via rich markdown list");

    // Right-click menu gets formatted copy text AND raw unwrapped original.
    const rowMenu = tree._mouseDown.get("right");
    assert.ok(rowMenu);
    rowMenu({}, { stop_propagation() {} });
    assert.equal(menus.length, 1);
    assert.ok(menus[0]!.text.includes("\n- packages/cli/src/artemis.ts:720"));
    assert.equal(menus[0]!.original, T456_ANDROID);

    // 2. Find match auto-expands folded report so buried text is visible.
    const findTree = item(repItem, { ...baseCtx, findQuery: "omarelay_workspace", findItem: "rep-1" }, null, true);
    const findStrings = collectStrings(findTree).join("\n");
    assert.ok(findStrings.includes("omarelay_workspace"), "Find hit must auto-expand folded report body");
    assert.ok(!collectStrings(findTree).includes("Show all · 3 more points"));

    // 3. Multi-line Markdown report renders colored heading, bullet list, and styled code card.
    const mdItem = {
      id: "rep-md",
      kind: "user",
      from: "t3tn",
      text: "## Summary\n\n- Fixed bug\n- Added tests\n\n```ts\nconst ok = true;\n```",
      ts: Date.now(),
    };
    const mdTree = item(mdItem, baseCtx, null, true);
    const mdStrings = collectStrings(mdTree);
    assert.ok(mdStrings.includes("Summary"), "heading text renders");
    assert.ok(mdStrings.includes("•"), "markdown list renders with styled bullets");
    assert.ok(mdStrings.includes("ts"), "embedded fenced code block renders with language badge");

    // 4. Plain multi-line report preserves explicit single line breaks via keepBreaks inside prose chunks.
    const linesItem = {
      id: "rep-lines",
      kind: "user",
      from: "t7 helper",
      text: "Line one\nLine two\nLine three",
      ts: Date.now(),
    };
    const linesTree = item(linesItem, baseCtx, null, true);
    const linesTvs = walkAll(linesTree, (n) => n._tag === "TextView");
    assert.equal(linesTvs.length, 1);
    assert.equal(linesTvs[0]._text, "Line one  \nLine two  \nLine three");
  } finally {
    hooks.deregister();
  }
});
