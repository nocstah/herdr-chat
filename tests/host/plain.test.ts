// Plain mode (Tier 1 deterministic pruning, timeline folding, first-face replyStyle,
// host PlainSimplifier LIFO queue, Renderer plain blocks, and /plain /full builtins).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PlainSimplifier, needsPlainRewrite, resolveAgentctl } from "../../host/plain.ts";
import { Renderer } from "../../host/render.ts";
import { builtins, parseBuiltin } from "../../host/commands.ts";
import type { AssistantItem, PlainSummary } from "../../host/timeline.ts";
// @ts-expect-error plain JS mod files (no .d.ts)
import { normalizeReplyStyle, pruneMarkdown, plainDisplayOf, scrubInlineTech } from "../../herdr-app/mods/chat/plain-prune.js";
// @ts-expect-error plain JS mod files (no .d.ts)
import { buildRows, groupCards, isIntermediateAssistant } from "../../herdr-app/mods/chat/rows.js";
// @ts-expect-error plain JS mod files (no .d.ts)
import { DEFAULT_REPLY_STYLE, REPLY_STYLE_SHARED, replyStyleOf, withReplyStyle } from "../../herdr-app/mods/new-chat/first-face.js";

test("scrubInlineTech strips file:// links and relative file paths while keeping web links and prose", () => {
  assert.equal(
    scrubInlineTech("Updated the theme switcher ([cards.js](file:///home/me/code/cards.js#L10-L20)) to stay calm."),
    "Updated the theme switcher to stay calm.",
  );
  assert.equal(
    scrubInlineTech("Added validation in src/auth/login.ts:42 and kept https://example.com/docs intact."),
    "Added validation and kept https://example.com/docs intact.",
  );
  assert.equal(
    scrubInlineTech("See [the guide](https://example.com/guide) for details."),
    "See [the guide](https://example.com/guide) for details.",
  );
});

test("pruneMarkdown folds Verification/Files changed, preserves ! commands, mermaid SVGs, images, and catches failures", () => {
  const hostMermaid = { type: "mermaid", source: "graph LR\n  A --> B", open: false, svg: "/app/cache/m1.svg" };
  const hostImage = { type: "image", alt: "Preview", src: "/tmp/shot.png", path: "/app/cache/img1.png", size: { w: 400, h: 300 } };
  const raw = [
    "## What changed",
    "- Added a Plain mode toggle ([chrome.js](file:///code/chrome.js#L100)).",
    "- Kept sidebar navigation working.",
    "",
    "```ts",
    "const x = 1;",
    "```",
    "",
    "```mermaid",
    "graph LR",
    "  A --> B",
    "```",
    "",
    "![Preview](/tmp/shot.png)",
    "",
    "## Files changed",
    "- `src/a.ts`",
    "- `src/b.ts`",
    "",
    "## Verification",
    "- `bun test` — 42 passed, 0 failed.",
    "```bash",
    "! pnpm build",
    "```",
  ].join("\n");

  const res = pruneMarkdown(raw, [hostMermaid, hostImage]);
  assert.equal(res.changed, true);
  assert.equal(res.hasIssues, false);
  assert.equal(res.verified, "Checked and working.");
  assert.ok(!res.text.includes("file:///code/chrome.js"));
  assert.ok(!res.text.includes("Files changed"));
  assert.ok(!res.text.includes("const x = 1;"));
  assert.ok(res.text.includes("Added a Plain mode toggle"));
  // Preserved host-rendered Mermaid SVG, host-rendered image, and runnable ! command from inside Verification
  assert.ok(res.blocks.some((b: any) => b.type === "mermaid" && b.svg === "/app/cache/m1.svg"));
  assert.ok(res.blocks.some((b: any) => b.type === "image" && b.path === "/app/cache/img1.png"));
  assert.ok(res.blocks.some((b: any) => b.type === "code" && b.code === "! pnpm build"));

  // Failure detection in Verification section
  const failing = pruneMarkdown("Updated the build.\n\n## Verification\n- 2 tests failed (exit code 1).");
  assert.equal(failing.hasIssues, true);
  assert.match(failing.verified ?? "", /failed/i);
});

test("plainDisplayOf chooses full, ready plain, or instant Tier 1 pruned display", () => {
  const item = {
    id: "a1",
    kind: "assistant",
    text: "Updated login in src/login.ts.\n\n## Verification\n- 10 passed.",
    blocks: [{ type: "markdown", text: "Updated login in src/login.ts.\n\n## Verification\n- 10 passed." }],
    streaming: false,
    plain: {
      state: "ready",
      text: "Updated the login screen so sign-in works reliably.",
      blocks: [{ type: "markdown", text: "Updated the login screen so sign-in works reliably." }],
      verified: "Checked and working.",
      hasIssues: false,
      model: "qwen3.5:4b",
    },
  };

  assert.equal(plainDisplayOf(item, { plainMode: false }).mode, "full");
  assert.equal(plainDisplayOf(item, { plainMode: false }).canToggle, false);

  const ready = plainDisplayOf(item, { plainMode: true });
  assert.equal(ready.mode, "plain");
  assert.equal(ready.status, "ready");
  assert.equal(ready.keyPrefix, "plain:");
  assert.equal(ready.verified, "Checked and working.");
  assert.equal(ready.canToggle, true);

  // Per-message Show full override
  const raw = plainDisplayOf(item, { plainMode: true, showRaw: true });
  assert.equal(raw.mode, "full");
  assert.equal(raw.canToggle, true);
  assert.equal(raw.text, item.text);

  // Pending falls back to instant Tier 1 pruning
  const pending = plainDisplayOf({ ...item, plain: { state: "pending" } }, { plainMode: true });
  assert.equal(pending.mode, "plain");
  assert.equal(pending.status, "pending");
  assert.equal(pending.keyPrefix, "pruned:");
  assert.equal(pending.verified, "Checked and working.");
  assert.ok(!pending.text.includes("src/login.ts"));
});

test("rows.js in Plain mode folds intermediate narration, hides settled thinking, wraps lone tools, and hides peeks", () => {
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
  // Closed work groups hide live tool peeks in Plain mode
  assert.deepEqual(groupCards(plainRows[1], false, plainRows.children, true), []);
  assert.equal(groupCards(plainRows[1], false, plainRows.children, false).length, 1);

  // Settled thinking-only turn is omitted in Plain mode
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

test("first-face replyStyleOf and withReplyStyle default to full and keep other settings intact", () => {
  assert.equal(DEFAULT_REPLY_STYLE, "full");
  assert.equal(REPLY_STYLE_SHARED, "herdr-chat.reply-style");
  assert.equal(normalizeReplyStyle("plain"), "plain");
  assert.equal(normalizeReplyStyle("other"), "full");
  assert.equal(replyStyleOf(null), "full");
  assert.equal(replyStyleOf({}), "full");
  assert.equal(replyStyleOf({ display: { replyStyle: "plain" } }), "plain");
  assert.equal(replyStyleOf({ display: { replyStyle: "Plain" } }), "full");

  const prev = { claude: { face: "chat" }, display: { fontSize: 14 } };
  assert.deepEqual(withReplyStyle(prev, "plain"), {
    claude: { face: "chat" },
    display: { fontSize: 14, replyStyle: "plain" },
  });
  assert.deepEqual(prev, { claude: { face: "chat" }, display: { fontSize: 14 } });
});

test("needsPlainRewrite and resolveAgentctl", () => {
  assert.equal(needsPlainRewrite("Sounds good!"), false);
  assert.equal(needsPlainRewrite("Fixed [app.ts](file:///app.ts)."), true);
  assert.equal(needsPlainRewrite("Updated `a` and `b`."), true);
  assert.equal(needsPlainRewrite("## Verification\nAll green."), true);

  const dir = mkdtempSync(join(tmpdir(), "hc-plain-"));
  try {
    mkdirSync(join(dir, "mods", "inapse-spaces"), { recursive: true });
    writeFileSync(join(dir, "mods", "inapse-spaces", "config.json"), JSON.stringify({ agentctl: "/custom/agentctl" }));
    assert.equal(resolveAgentctl(dir, { HOME: dir }), "/custom/agentctl");
    assert.equal(resolveAgentctl(dir, { HOME: dir, HERDR_CHAT_AGENTCTL: "/env/agentctl" }), "/env/agentctl");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PlainSimplifier serializes 1-at-a-time LIFO, deduplicates, and falls back cleanly", async () => {
  const updates: Array<{ id: string; summary: PlainSummary }> = [];
  const started: string[] = [];
  const gates = new Map<string, () => void>();

  const simplifier = new PlainSimplifier({
    onUpdate: (id, summary) => updates.push({ id, summary }),
    runner: async (job) => {
      started.push(job.itemId);
      await new Promise<void>((resolve) => gates.set(job.itemId, resolve));
      if (job.itemId === "a2") return { ok: false, reason: "Recap model unreachable." };
      return { ok: true, markdown: `Plain for ${job.itemId}`, verified: "Checked and working.", hasIssues: false, model: "test-model" };
    },
  });

  const techText = "Updated `foo` and `bar` in src/app.ts.\n\n## Verification\n- 10 passed.";
  // Short conversational text settles immediately without invoking the runner
  assert.equal(simplifier.enqueue({ itemId: "short", text: "Sure!" }), true);
  assert.deepEqual(started, []);
  assert.equal(updates.at(-1)?.summary.state, "ready");
  assert.equal(updates.at(-1)?.summary.text, "Sure!");

  // Enqueue 3 jobs: a1 starts immediately, then a3 should preempt a2 (LIFO newest-first)
  assert.equal(simplifier.enqueue({ itemId: "a1", text: techText }), true);
  assert.equal(simplifier.enqueue({ itemId: "a2", text: techText }), true);
  assert.equal(simplifier.enqueue({ itemId: "a3", text: techText }), true);
  // Duplicate enqueue for same item+text is ignored
  assert.equal(simplifier.enqueue({ itemId: "a3", text: techText }), false);

  await new Promise((r) => setImmediate(r));
  assert.deepEqual(started, ["a1"]);

  gates.get("a1")!();
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(started, ["a1", "a3"]);

  gates.get("a3")!();
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(started, ["a1", "a3", "a2"]);

  gates.get("a2")!();
  await new Promise((r) => setTimeout(r, 15));

  const finalById = new Map<string, PlainSummary>();
  for (const u of updates) finalById.set(u.id, u.summary);
  assert.equal(finalById.get("a1")?.state, "ready");
  assert.equal(finalById.get("a1")?.text, "Plain for a1");
  assert.equal(finalById.get("a3")?.state, "ready");
  assert.equal(finalById.get("a2")?.state, "fallback");
  assert.equal(finalById.get("a2")?.reason, "Recap model unreachable.");
});

test("Renderer prepares item.plain.blocks alongside item.blocks and /plain /full are registered builtins", () => {
  const dir = mkdtempSync(join(tmpdir(), "hc-render-plain-"));
  try {
    const r = new Renderer(dir);
    const it: AssistantItem = {
      id: "a1",
      kind: "assistant",
      ts: 1,
      text: "Raw text\n```ts\nconst a = 1;\n```",
      streaming: false,
      plain: {
        state: "ready",
        text: "Updated the app.\n\n```bash\n! pnpm dev\n```",
        verified: "Checked and working.",
        hasIssues: false,
      },
    };
    r.prepare(it);
    assert.ok(it.blocks && it.blocks.length >= 2);
    assert.ok(it.plain?.blocks && it.plain.blocks.length === 2);
    assert.equal(it.plain?.blocks?.[0]?.type, "markdown");
    assert.equal(it.plain?.blocks?.[1]?.type, "code");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const list = builtins({
    name: "Antigravity",
    capabilities: {
      steer: false, followUp: false, thinkingLevels: [], permissions: false, permissionModes: [],
      extensionUi: false, compact: false, compactInstructions: false, rename: false, fork: false,
      images: false, cost: false, tui: false,
    },
    utility: () => null,
    tuiCommands: [],
  });
  const names = list.map((c) => c.name);
  assert.ok(names.includes("plain"));
  assert.ok(names.includes("full"));
  assert.equal(parseBuiltin("/plain", list)?.name, "plain");
  assert.equal(parseBuiltin("/full", list)?.name, "full");
});

test("Plain view colored verification boxes, pending pill, and error rows constrain width and wrap text", async () => {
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
    export const TextView = new Proxy({}, { get: () => () => div() });
  `;
  const herdrSrc = `
    export const appHome = () => "/tmp/herdr-test-home";
    export const settings = () => ({});
  `;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "gpui-kit" || specifier === "gpui-base" || specifier === "herdr") {
        return { url: "plain-cards-mock:" + specifier, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "plain-cards-mock:gpui-kit") return { format: "module", source: gpuiKitSrc, shortCircuit: true };
      if (url === "plain-cards-mock:gpui-base") return { format: "module", source: gpuiBaseSrc, shortCircuit: true };
      if (url === "plain-cards-mock:herdr") return { format: "module", source: herdrSrc, shortCircuit: true };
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

    const longVerif = "Unit checks passed, but the browser integration test could not run because the local preview server was stopped — click Show full for details.";
    const readyTree = row({
      id: "a-verif",
      kind: "item",
      gap: 0,
      slot: true,
      item: {
        id: "a-verif",
        kind: "assistant",
        ts: 1_700_000_000_000,
        text: "Fixed the crash in src/app.ts.\n\n## Verification\n- 1 failed",
        streaming: false,
        plain: {
          state: "ready",
          text: "Fixed the crash when exporting an empty table.",
          blocks: [{ type: "markdown", text: "Fixed the crash when exporting an empty table." }],
          verified: longVerif,
          hasIssues: true,
        },
      },
    }, ctx);

    const verifBox = findNode(readyTree, (n) => hasCall(n, "id", "plain-verif-a-verif"));
    assert.ok(verifBox, "renders plain-verif colored box");
    assert.ok(hasCall(verifBox, "max_w_full"), "plain-verif constrains width to container");
    assert.ok(hasCall(verifBox, "min_w", 0), "plain-verif allows shrinking to 0");
    assert.ok(hasCall(verifBox, "overflow_hidden"), "plain-verif clips any unbreakable token");
    assert.ok(hasCall(verifBox, "items_start"), "plain-verif aligns icon to first wrapped line");

    const verifText = findNode(verifBox, (n) => (n.kids ?? []).includes(longVerif));
    assert.ok(verifText, "contains verification text node");
    assert.ok(hasCall(verifText, "whitespace_normal"), "verification text wraps across lines");
    assert.ok(hasCall(verifText, "min_w", 0), "verification text can shrink below intrinsic width");
    assert.ok(hasCall(verifText, "flex_shrink_1"), "verification text shrinks inside flex row");

    const statusRow = findParent(readyTree, verifBox);
    assert.ok(statusRow, "finds status row around plain-verif");
    assert.ok(hasCall(statusRow, "w_full"), "status row spans column width");
    assert.ok(hasCall(statusRow, "min_w", 0), "status row has min_w(0)");
    assert.ok(hasCall(statusRow, "flex_wrap"), "status row wraps pills cleanly");

    const pendingTree = row({
      id: "a-pend",
      kind: "item",
      gap: 0,
      slot: true,
      item: {
        id: "a-pend",
        kind: "assistant",
        ts: 1_700_000_000_000,
        text: "Updated src/app.ts.\n\n## Verification\n- 10 passed",
        streaming: false,
        stopReason: "error",
        error: "A very long error message returned by the upstream provider that must wrap cleanly inside the view area.",
        plain: { state: "pending" },
      },
    }, ctx);

    const pendingPill = findNode(pendingTree, (n) => hasCall(n, "id", "plain-pending-a-pend"));
    assert.ok(pendingPill, "renders plain-pending pill");
    assert.ok(hasCall(pendingPill, "max_w_full"), "plain-pending constrains width");
    assert.ok(hasCall(pendingPill, "min_w", 0), "plain-pending has min_w(0)");

    const errText = findNode(pendingTree, (n) => (n.kids ?? []).some((k: unknown) => typeof k === "string" && k.includes("upstream provider")));
    assert.ok(errText, "renders assistant error text");
    assert.ok(hasCall(errText, "whitespace_normal"), "error text wraps");
    assert.ok(hasCall(errText, "flex_1") && hasCall(errText, "min_w", 0), "error text shrinks inside flex row");
  } finally {
    hooks.deregister();
  }
});
