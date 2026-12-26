// Comprehensive unit & integration tests for the Oh My Pi (`omp`) provider:
// - bind.ts: isOmpTui, PTY terminal-sessions binding, extension runtime snapshot, argv, newest
// - tools.ts: edit @@:open/find/rep/before/after unified diff synthesis, read inline selectors, eval, task, bash services
// - ask-html.ts: HTML <form> controls (radio, checkbox, select, text, number, textarea) and <booldeck> swipe cards
// - items.ts: Pi v3 tree + omp extensions (title, model_change, tool_execution_start + intent, phased todo, TPS, pending asks)
// - screen.ts & subagents.ts: footer/spinner/draft/overlay/prompt parsing and asyncJobs merging
// - terminal.ts: OmpTerminalAdapter live binding, phased plan, HTML ask card, mode/TPS statuses, background jobs, setModel/setThinking
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bindOmpSession,
  isOmpTui,
  ompSessionSlug,
  readExtensionRuntimeSnapshot,
  readTerminalSessionBinding,
  type OmpBindIO,
} from "../../host/providers/omp/bind.ts";
import { OMP_TOOLS, parseOmpEditInput, parseOmpReadPath } from "../../host/providers/omp/tools.ts";
import { parseOmpAskHtml, resolveOmpAskPayload } from "../../host/providers/omp/ask-html.ts";
import { activeBranchEntries, extractOmpTodoPlan, OmpSessionFollower } from "../../host/providers/omp/items.ts";
import {
  formatOmpReportMarkdown,
  isOmpChromeLine,
  ompAtPrompt,
  ompComposerDraft,
  ompHasOverlay,
  readOmpCommandFeedback,
  readOmpCommandReport,
  readOmpFooter,
  readOmpPrompt,
  readOmpWorkingStatus,
} from "../../host/providers/omp/screen.ts";
import { findCatalogModel, resolveOmpBilling } from "../../host/providers/omp/models.ts";
// @ts-expect-error plain JS mod helper
import { shouldVisitTerminalForSlash } from "../../herdr-app/mods/chat/slash-policy.js";
import { OmpSubagentTracker } from "../../host/providers/omp/subagents.ts";
import { OmpTerminalAdapter } from "../../host/providers/omp/terminal.ts";
import { presentTool } from "../../host/tools.ts";
import type { AdapterHost, NormalizedEvent } from "../../host/providers/types.ts";

// ---------------------------------------------------------------- bind.ts

test("isOmpTui accepts interactive omp and rejects headless modes & subcommands", () => {
  assert.equal(isOmpTui(["omp"]), true);
  assert.equal(isOmpTui(["/usr/sbin/omp", "--model", "gemini-4-neon", "--thinking", "high"]), true);
  assert.equal(isOmpTui(["omp", "--restore", "abc"]), true);
  assert.equal(isOmpTui(["omp", "--mode", "rpc"]), false);
  assert.equal(isOmpTui(["omp", "--mode=rpc-ui"]), false);
  assert.equal(isOmpTui(["omp", "-p", "hello"]), false);
  assert.equal(isOmpTui(["omp", "agents", "unpack"]), false);
  assert.equal(isOmpTui(["omp", "--version"]), false);
  assert.equal(isOmpTui(["pi"]), false);
});

test("bindOmpSession prefers snapshot > label > terminal-sessions/<pts> > argv > newest", () => {
  const home = "/home/dev";
  const runtimeDir = "/run/user/1000";
  const ptySession = `${home}/.omp/agent/sessions/-code-app/2026-12-25T04-00-00-000Z_11111111-2222-3333-4444-555555555555.jsonl`;
  const snapSession = `${home}/.omp/agent/sessions/-code-app/2026-12-25T05-00-00-000Z_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl`;
  const files: Record<string, string> = {
    [`${home}/.omp/agent/terminal-sessions/pts-51`]: `/home/dev/code/app\n${ptySession}\nfresh\n`,
  };
  const makeIo = (extraFiles: Record<string, string> = {}): OmpBindIO => {
    const all = { ...files, ...extraFiles };
    return {
      home: () => home,
      runtimeDir: () => runtimeDir,
      argv: (pid) => (pid === 42 ? ["omp", "--thinking", "high"] : ["bash"]),
      env: () => null,
      cwd: () => "/home/dev/code/app",
      ptyName: () => "pts/51",
      children: (pid) => (pid === 10 ? [42] : []),
      startedAt: () => 1_700_000_000_000,
      listDir: () => [],
      stat: () => null,
      exists: (p) => p in all || p === ptySession || p === snapSession,
      readText: (p) => all[p] ?? null,
    };
  };

  // Native PTY binding works without any extension or label
  const bPty = bindOmpSession(10, "/home/dev/code/app", "t7", null, makeIo());
  assert.ok(bPty.path !== null);
  assert.equal(bPty.how, "pty");
  assert.equal(bPty.path, ptySession);
  assert.equal(bPty.id, "11111111-2222-3333-4444-555555555555");

  // Terminal label beats PTY binding
  const bLabel = bindOmpSession(10, "/home/dev/code/app", "t7", snapSession, makeIo());
  assert.ok(bLabel.path !== null);
  assert.equal(bLabel.how, "label");
  assert.equal(bLabel.path, snapSession);

  // Live extension runtime snapshot beats both label and PTY
  const snapFile = `${runtimeDir}/herdr-chat-omp/t7.json`;
  const snapJson = JSON.stringify({
    version: 1,
    pid: 42,
    terminal: "t7",
    sessionFile: snapSession,
    sessionId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    modes: { planModeEnabled: true, fastModeEnabled: true },
    asyncJobs: [],
    pendingApprovals: [],
    updatedAt: Date.now(),
  });
  const bSnap = bindOmpSession(10, "/home/dev/code/app", "t7", ptySession, makeIo({ [snapFile]: snapJson }));
  assert.ok(bSnap.path !== null);
  assert.equal(bSnap.how, "snapshot");
  assert.equal(bSnap.path, snapSession);
  const parsedSnap = readExtensionRuntimeSnapshot("t7", 42, makeIo({ [snapFile]: snapJson }));
  assert.equal(parsedSnap?.modes?.planModeEnabled, true);

  // Helper checks
  assert.equal(ompSessionSlug("/home/dev/code/app", home), "-code-app");
  assert.deepEqual(readTerminalSessionBinding(`${home}/.omp/agent`, "pts/51", makeIo()), {
    cwd: "/home/dev/code/app",
    sessionFile: ptySession,
  });
});

// ---------------------------------------------------------------- tools.ts

test("parseOmpEditInput synthesizes unified diffs for rep, before, after, and multi-file edits", () => {
  const AT = "\x40\x40:";
  const dsl = [
    `${AT}open src/a.ts`,
    `${AT}find`,
    "const x = 1;",
    `${AT}rep`,
    "const x = 2;",
    `${AT}open src/b.ts`,
    `${AT}find`,
    "export function hi() {",
    `${AT}after`,
    "  log();",
  ].join("\n");
  const res = parseOmpEditInput(dsl);
  assert.deepEqual(res.files, ["src/a.ts", "src/b.ts"]);
  assert.ok(res.diff?.includes("--- src/a.ts\n+++ src/a.ts\n"));
  assert.ok(res.diff?.includes("-const x = 1;\n+const x = 2;\n"));
  assert.ok(res.diff?.includes("--- src/b.ts\n+++ src/b.ts\n"));
  assert.ok(res.diff?.includes(" export function hi() {\n+  log();\n"));

  const presented = presentTool(OMP_TOOLS, "edit", { input: dsl, i: "Updating a and b" }, "/repo");
  assert.equal(presented.title, "Edit src/a.ts (+1)");
  assert.equal(presented.detail.type, "edit");
});

test("OMP_TOOLS presents read selectors, eval cells, task waves, named bash services, and todo ops", () => {
  assert.deepEqual(parseOmpReadPath("src/foo.ts:50-120:raw"), { path: "src/foo.ts", range: ":50-120:raw" });
  assert.deepEqual(parseOmpReadPath("https://example.com/a:b"), { path: "https://example.com/a:b", range: "" });

  const ev = presentTool(OMP_TOOLS, "eval", { language: "py", code: "print(1+1)", title: "Quick math" }, "/repo");
  assert.equal(ev.title, "Eval [py] Quick math");
  assert.deepEqual(ev.detail, { type: "script", code: "print(1+1)", lang: "py" });

  const tk = presentTool(OMP_TOOLS, "task", {
    context: "goal",
    tasks: [
      { name: "AuditA", agent: "scout", task: "a", solutionSpace: "narrow" },
      { name: "AuditB", agent: "scout", task: "b", solutionSpace: "narrow" },
    ],
  }, "/repo");
  assert.equal(tk.title, "Task 2 subagents (AuditA, AuditB)");
  assert.equal(tk.detail.type, "agent");

  const svc = presentTool(OMP_TOOLS, "bash", { command: "pnpm dev", name: "web-dev" }, "/repo");
  assert.equal(svc.title, "$ [web-dev] pnpm dev");
});

// ---------------------------------------------------------------- ask-html.ts

test("parseOmpAskHtml parses multi-control HTML forms with context, radios, checkboxes, select, and number inputs", () => {
  const html = `
<form>
  <p>Sessions live in memory and are lost on restart.</p>
  <fieldset>
    <legend>Session store</legend>
    <label><input type="radio" name="store" value="sqlite" checked> SQLite: one file, no new service</label>
    <label><input type="radio" name="store" value="redis"> Redis: shared across instances</label>
  </fieldset>
  <fieldset>
    <legend>Features</legend>
    <label><input type="checkbox" name="feats" value="metrics" checked> Metrics</label>
    <label><input type="checkbox" name="feats" value="tracing"> Tracing</label>
  </fieldset>
  <label>Session lifetime (days) <input type="number" name="ttl_days" value="30" min="1"></label>
</form>`;

  const parsed = parseOmpAskHtml(html);
  assert.ok(parsed);
  assert.equal(parsed.isBooldeck, false);
  assert.equal(parsed.questions.length, 3);

  const [qStore, qFeats, qTtl] = parsed.questions;
  assert.equal(qStore!.id, "store");
  assert.equal(qStore!.inputType, "radio");
  assert.equal(qStore!.allowOther, true);
  assert.equal(qStore!.options[0]!.value, "sqlite");
  assert.equal(qStore!.options[0]!.recommended, true);
  assert.equal(qStore!.context, "Sessions live in memory and are lost on restart.");

  assert.equal(qFeats!.id, "feats");
  assert.equal(qFeats!.inputType, "checkbox");
  assert.equal(qFeats!.multiSelect, true);

  assert.equal(qTtl!.id, "ttl_days");
  assert.equal(qTtl!.inputType, "number");
  assert.equal(qTtl!.defaultValue, "30");

  const resolved = resolveOmpAskPayload(parsed.questions, {
    store: "SQLite: one file, no new service",
    feats: ["Metrics", "Tracing"],
    ttl_days: "45",
  });
  assert.deepEqual(resolved.data, { store: "sqlite", feats: ["metrics", "tracing"], ttl_days: 45 });
});

test("parseOmpAskHtml parses <booldeck> swipe triage cards with mermaid, images, labels, and notes", () => {
  const html = `
<form>
  <p>Which findings should I fix?</p>
  <booldeck yes="Fix" no="Ignore">
    <card name="n_plus_one">
      <pre class="mermaid">flowchart LR
  orders --> q1</pre>
      <p>N+1 queries in /orders</p>
    </card>
    <card name="stale_badge">
      <img src="shots/badge.png" alt="Badge after logout">
      <p>Badge count lags after logout</p>
    </card>
  </booldeck>
</form>`;

  const parsed = parseOmpAskHtml(html);
  assert.ok(parsed);
  assert.equal(parsed.isBooldeck, true);
  assert.equal(parsed.title, "Which findings should I fix?");
  const q = parsed.questions[0]!;
  assert.equal(q.inputType, "booldeck");
  assert.equal(q.booldeck?.yesLabel, "Fix");
  assert.equal(q.booldeck?.noLabel, "Ignore");
  assert.equal(q.booldeck?.cards.length, 2);
  assert.equal(q.booldeck?.cards[0]!.mermaid, "flowchart LR\n  orders --> q1");
  assert.equal(q.booldeck?.cards[1]!.image, "shots/badge.png");

  const resolved = resolveOmpAskPayload(
    parsed.questions,
    { n_plus_one: true, stale_badge: false },
    { n_plus_one: "Batch with WHERE id IN (...)" },
  );
  assert.deepEqual(resolved.data, { n_plus_one: true, stale_badge: false });
  assert.deepEqual(resolved.notes, { n_plus_one: "Batch with WHERE id IN (...)" });
});

// ---------------------------------------------------------------- items.ts

test("OmpSessionFollower parses title, model_change, tool_execution_start intents, phased todos, TPS, and pending asks", () => {
  const follower = new OmpSessionFollower();
  const evs: NormalizedEvent[] = [];
  const push = (r: Record<string, unknown>) => evs.push(...follower.feed(r));

  push({ type: "title", v: 1, title: "OMP: Build chat view" });
  push({ type: "session", version: 3, id: "sess-1", cwd: "/repo" });
  push({ type: "model_change", id: "e1", parentId: null, model: "google/gemini-4-neon" });
  push({ type: "thinking_level_change", id: "e2", parentId: "e1", thinkingLevel: "high" });
  push({
    type: "custom",
    customType: "tool_execution_start",
    id: "e3",
    parentId: "e2",
    data: { toolCallId: "c1", toolName: "glob", args: { path: "*" }, intent: "Listing top-level files" },
  });
  push({
    type: "message",
    id: "e4",
    parentId: "e3",
    message: {
      role: "assistant",
      provider: "google",
      model: "gemini-4-neon",
      duration: 3000,
      ttft: 1000,
      usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } },
      content: [{ type: "toolCall", id: "c1", name: "glob", arguments: { path: "*" } }],
      stopReason: "toolUse",
    },
  });
  push({
    type: "message",
    id: "e5",
    parentId: "e4",
    message: {
      role: "toolResult",
      toolCallId: "c2",
      toolName: "todo",
      isError: false,
      content: [{ type: "text", text: "ok" }],
      details: {
        op: "init",
        phases: [
          { name: "Investigate", tasks: [{ content: "Read config", status: "completed" }] },
          { name: "Implement", tasks: [{ content: "Patch parser", status: "in_progress" }] },
        ],
      },
    },
  });
  push({
    type: "custom",
    customType: "tool_execution_start",
    id: "e6",
    parentId: "e5",
    data: {
      toolCallId: "c3",
      toolName: "ask",
      intent: "Pick backend",
      args: { html: '<form><fieldset><legend>DB</legend><label><input type="radio" name="db" value="pg"> Postgres</label></fieldset></form>' },
    },
  });

  assert.equal(follower.sessionName, "OMP: Build chat view");
  assert.deepEqual(follower.model, { provider: "google", id: "gemini-4-neon" });
  assert.equal(follower.thinking, "high");
  assert.equal(follower.tokensPerSecond, 100);
  assert.ok(evs.some((e) => e.type === "tool_label" && e.callId === "c1" && e.label === "Listing top-level files"));

  const planEv = evs.find((e) => e.type === "plan");
  assert.ok(planEv && planEv.type === "plan");
  assert.equal(planEv.steps.length, 2);
  assert.equal(planEv.phases?.length, 2);
  assert.equal(planEv.phases?.[0]?.name, "Investigate");
  assert.equal(planEv.phases?.[1]?.steps[0]?.status, "in_progress");

  assert.equal(follower.pendingAsks.size, 1);
  assert.equal(follower.pendingAsks.get("c3")?.intent, "Pick backend");

  // Completing the ask clears pendingAsks
  push({
    type: "message",
    id: "e7",
    parentId: "e6",
    message: { role: "toolResult", toolCallId: "c3", toolName: "ask", isError: false, content: [{ type: "text", text: '{"db":"pg"}' }] },
  });
  assert.equal(follower.pendingAsks.size, 0);

  // Auxiliary `model_usage` side-branch entries must NOT trigger false branch reloads or truncate history
  push({ type: "model_usage", id: "mu1", parentId: "e1", usage: { total: 50 } });
  push({
    type: "message",
    id: "e8",
    parentId: "e7",
    message: { role: "user", content: [{ type: "text", text: "follow up" }] },
  });
  assert.equal(follower.branched, false);

  const treeRes = activeBranchEntries([
    { type: "session", id: "s1" },
    { type: "model_change", id: "a", parentId: null },
    { type: "message", id: "b", parentId: "a", message: { role: "user", content: "hi" } },
    { type: "message", id: "c", parentId: "b", message: { role: "assistant", content: "yo" } },
    // Trailing side-branch `model_usage` attached to earlier node `a` must not hide `b` and `c`
    { type: "model_usage", id: "mu_tail", parentId: "a" },
  ]);
  assert.equal(treeRes.leafId, "c");
  assert.deepEqual(treeRes.branch.map((e) => e.id), ["a", "b", "c"]);

      // Standalone extractOmpTodoPlan check
      assert.equal(extractOmpTodoPlan(null), null);
});

test("OmpSessionFollower & OmpTerminalAdapter stop ticking $ cost on OAuth turns and surface monthly allowance", async () => {
  const follower = new OmpSessionFollower({
    classifyBilling: (p) => (p === "google-ai-ultra" ? "oauth" : "api"),
  });
  const apiEvs = follower.feed({
    type: "message",
    id: "t1",
    parentId: null,
    message: {
      role: "assistant",
      provider: "google",
      model: "gemini-4-neon",
      content: [{ type: "text", text: "api turn" }],
      usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0.5 } },
    },
  });
  const oauthEvs = follower.feed({
    type: "message",
    id: "t2",
    parentId: "t1",
    message: {
      role: "assistant",
      provider: "google-ai-ultra",
      model: "gemini-4-neon",
      content: [{ type: "text", text: "oauth turn" }],
      usage: { input: 2000, output: 200, cacheRead: 0, cacheWrite: 0, cost: { total: 0.25 } },
    },
  });

  const apiEnd = apiEvs.find((e) => e.type === "assistant_end");
  const oauthEnd = oauthEvs.find((e) => e.type === "assistant_end");
  assert.ok(apiEnd && apiEnd.type === "assistant_end" && apiEnd.usage?.cost === 0.5);
  assert.ok(oauthEnd && oauthEnd.type === "assistant_end" && oauthEnd.usage?.cost === null);
  assert.equal(follower.apiSpend(), 0.5);
  assert.equal(follower.nonApiTurnCount, 1);

  // Full adapter check: switching to google-ai-ultra clears footer usage.cost and shows monthly allowance + frozen prior API spend
  const tmp = mkdtempSync(join(tmpdir(), "herdr-omp-oauth-"));
  try {
    const ptsDir = join(tmp, ".omp", "agent", "terminal-sessions");
    mkdirSync(ptsDir, { recursive: true });
    const sessionFile = join(tmp, "oauth.jsonl");
    writeFileSync(
      sessionFile,
      [
        JSON.stringify({ type: "session", version: 3, id: "oauth-sess", cwd: tmp }),
        JSON.stringify({ type: "model_change", id: "m1", parentId: null, model: "google/gemini-4-neon" }),
        JSON.stringify({
          type: "message",
          id: "m2",
          parentId: "m1",
          message: {
            role: "assistant",
            provider: "google",
            model: "gemini-4-neon",
            content: [{ type: "text", text: "on api" }],
            usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0.5 } },
          },
        }),
        JSON.stringify({ type: "model_change", id: "m3", parentId: "m2", model: "google-ai-ultra/gemini-4-neon" }),
        JSON.stringify({
          type: "message",
          id: "m4",
          parentId: "m3",
          message: {
            role: "assistant",
            provider: "google-ai-ultra",
            model: "gemini-4-neon",
            content: [{ type: "text", text: "on oauth" }],
            usage: { input: 2000, output: 200, cacheRead: 0, cacheWrite: 0, cost: { total: 0.35 } },
          },
        }),
      ].join("\n") + "\n",
    );
    writeFileSync(join(ptsDir, "pts-5"), `${tmp}\n${sessionFile}\n`);

    const fakeHc = join(tmp, "fake-hc.mjs");
    writeFileSync(
      fakeHc,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "events") {
  console.log(JSON.stringify({
    terminals: [{
      address: "t2",
      state: "live",
      labels: {},
      foreground: { pid: 4444, name: "omp", argv: ["omp"] },
      status: { app: "omp", state: "idle" }
    }]
  }));
  process.stdin.resume();
} else if (args[0] === "get") {
  console.log(JSON.stringify({ labels: {} }));
} else if (args[0] === "read") {
  console.log(JSON.stringify({ text: " ⡆ 5s > ◒ Gemini 4 Neon > 📁 ~/repo > $10.39 ▶───12%───┃───1M─◀" }));
} else {
  console.log("{}");
}
`,
    );
    chmodSync(fakeHc, 0o755);

    const io: OmpBindIO = {
      home: () => tmp,
      runtimeDir: () => tmp,
      argv: (pid) => (pid === 4444 ? ["omp"] : []),
      env: () => null,
      cwd: () => tmp,
      ptyName: () => "pts/5",
      children: () => [],
      startedAt: () => Date.now() - 1000,
      listDir: () => [],
      stat: () => null,
      exists: (p) => p === sessionFile,
      readText: (p) => {
        try { return readFileSync(p, "utf8"); } catch { return null; }
      },
    };

    const emitted: NormalizedEvent[] = [];
    const host: AdapterHost = {
      emit: (ev) => emitted.push(ev),
      log: () => {},
      running: false,
      working: false,
    };
    const adapter = new OmpTerminalAdapter({
      cwd: tmp,
      command: "omp",
      args: [],
      log: () => {},
      terminal: "t2",
      hc: fakeHc,
      io,
      loadAuth: () => [{ provider: "google-ai-ultra", credentialType: "oauth", disabledCause: null }],
      loadAllowance: () => ({ provider: "google-ai-ultra", label: "Monthly allowance", windowLabel: "monthly", usedFraction: 0.0, status: "ok", resetsAt: null }),
      loadCatalog: async () => ({ models: [], commands: [] }),
    });
    try {
      await adapter.start(null, host);
      await adapter.history();
      const u = await adapter.usage();
      // Active model is OAuth -> footer $ counter is cleared (null), NOT $10.39!
      assert.equal(u.cost, null);
      const billingEvs = emitted.filter((e) => e.type === "status" && e.key === "omp:billing");
      const lastBilling = billingEvs[billingEvs.length - 1];
      assert.ok(lastBilling && lastBilling.type === "status");
      assert.equal(lastBilling.text, "Google AI Ultra · OAuth · 0% monthly · prior API $0.50");
    } finally {
      adapter.dispose();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- screen.ts & subagents.ts

test("screen.ts parses real omp powerline footer, strips status/progress chrome from working status, and handles wrapped bars", () => {
  // Real wide omp TUI screen
  const wide = [
    "  ⎋ Reading chrome.js footer model/usage/cost/billing rendering                         💬 OMP: Build chat view for OMP",
    " ⡆ 46s > ◒ Gemini 4 Neon > 📁 ~/code/inapse-spaces > ⑂ main *132 ?26 > $6.48 ▶───40%───┃───1M─◀ ⚙️ 2",
    "╰─",
  ].join("\n");

  const fw = readOmpFooter(wide);
  assert.equal(fw.model, "Gemini 4 Neon");
  assert.equal(fw.thinking, "high");
  assert.equal(fw.cost, 6.48);
  assert.equal(fw.contextPercent, 40);
  assert.equal(fw.contextWindow, 1_048_576);
  assert.equal(fw.activeJobs, 2);
  assert.equal(fw.title, "OMP: Build chat view for OMP");
  assert.equal(readOmpWorkingStatus(wide), "Reading chrome.js footer model/usage/cost/billing rendering");

  // Real narrow/wrapped omp status bar + context-meter lines ONLY (no genuine activity line)
  const wrappedChromeOnly = [
    "2s > ◐ Gemini 4 Neon > 📁 ~/code/inapse-spaces > ⑂ main *131 ?26 > $6.14",
    "▶───39%───",
    "───|───1M───",
    "⡆ 12s",
    "╰─",
  ].join("\n");

  const fn = readOmpFooter(wrappedChromeOnly);
  assert.equal(fn.model, "Gemini 4 Neon");
  assert.equal(fn.thinking, "high");
  assert.equal(fn.cost, 6.14);
  assert.equal(fn.contextPercent, 39);
  assert.equal(fn.contextWindow, 1_048_576);
  // Status bar, progress bars, and timer ticks must NEVER leak as working activity
  assert.equal(readOmpWorkingStatus(wrappedChromeOnly), null);
  assert.equal(isOmpChromeLine("2s > ◐ Gemini 4 Neon > 📁 ~/code/inapse-spaces > ⑂ main *131 ?26 > $6.14"), true);
  assert.equal(isOmpChromeLine("▶───39%───"), true);
  assert.equal(isOmpChromeLine("───|───1M───"), true);
  assert.equal(isOmpChromeLine("46s"), true);
  assert.equal(isOmpChromeLine("Reading chrome.js footer"), false);

  // Classic fallback footer + spinner + draft + prompts
  const scr = [
    "⠋ Auditing herdr-chat providers…",
    "────────────────────────",
    "› Fix the bug",
    "────────────────────────",
    "google/gemini-4-neon · high · PLAN · FAST · 92.4 tok/s",
  ].join("\n");
  const f = readOmpFooter(scr);
  assert.equal(f.model, "google/gemini-4-neon");
  assert.equal(f.thinking, "high");
  assert.deepEqual(f.modes, ["PLAN", "FAST"]);
  assert.equal(f.tps, 92.4);
  assert.equal(readOmpWorkingStatus(scr), "Auditing herdr-chat providers…");
  assert.equal(ompAtPrompt(scr), true);
  assert.equal(ompComposerDraft(scr), "Fix the bug");
  assert.equal(ompHasOverlay("Select session\n  1. Fix auth"), true);

  const sel = readOmpPrompt("Pick an action:\n▸ Apply patch\n  Cancel");
  assert.deepEqual(sel, { kind: "select", title: "Pick an action:", options: ["Apply patch", "Cancel"], selected: 0 });
  const cfm = readOmpPrompt("Delete branch? [y/N]");
  assert.equal(cfm?.kind, "confirm");
});

test("models.ts resolves API credits vs OAuth vs Local billing and matches models by display name", () => {
  const auth = [{ provider: "google-ai-ultra", credentialType: "oauth", disabledCause: null }];
  assert.deepEqual(resolveOmpBilling("google", auth, { GEMINI_API_KEY: "test" }), {
    kind: "api",
    label: "Google · API credits",
  });
  assert.deepEqual(resolveOmpBilling("google-ai-ultra", auth, {}), {
    kind: "oauth",
    label: "Google AI Ultra · OAuth",
  });
  assert.deepEqual(resolveOmpBilling("ollama", [], {}), {
    kind: "local",
    label: "Ollama · Local",
  });

  const catalog = [
    {
      provider: "google",
      id: "gemini-4-neon",
      name: "Gemini 4 Neon",
      reasoning: true,
      contextWindow: 1_048_576,
      input: ["text", "image"],
      thinkingLevels: ["auto", "low", "medium", "high", "xhigh"],
      persistent: false,
    },
  ];
  assert.equal(findCatalogModel(catalog, null, "Gemini 4 Neon")?.id, "gemini-4-neon");
  assert.equal(findCatalogModel(catalog, "google", "gemini-4-neon")?.name, "Gemini 4 Neon");
});

test("slash-policy keeps omp toggles (/advisor, /advisor status, /fast, /slow, /extended-context, etc.) in Chat View and flips only for interactive TUI screens", () => {
  // /advisor toggles, status & dump stay in Chat View; only configure opens the interactive TUI editor
  assert.equal(shouldVisitTerminalForSlash("omp", "advisor", ""), false);
  assert.equal(shouldVisitTerminalForSlash("omp", "advisor", "on"), false);
  assert.equal(shouldVisitTerminalForSlash("omp", "advisor", "off"), false);
  assert.equal(shouldVisitTerminalForSlash("omp", "advisor", "status"), false);
  assert.equal(shouldVisitTerminalForSlash("omp", "advisor", "dump raw"), false);
  assert.equal(shouldVisitTerminalForSlash("omp", "advisor", "configure"), true);

  // Other omp mode toggles & session actions stay in Chat View
  for (const cmd of ["fast", "slow", "ultrafast", "plan", "loop", "extended-context", "computer", "prewalk", "fresh", "shake", "commit", "retry", "handoff"]) {
    assert.equal(shouldVisitTerminalForSlash("omp", cmd, ""), false, `omp /${cmd} stays in place`);
  }

  // Arg-bearing commands stay in Chat View with args, open TUI when bare
  assert.equal(shouldVisitTerminalForSlash("omp", "switch", "google-ai-ultra/gemini-4-neon"), false);
  assert.equal(shouldVisitTerminalForSlash("omp", "switch", ""), true);
  assert.equal(shouldVisitTerminalForSlash("omp", "model", "google/gemini-4-neon"), false);
  assert.equal(shouldVisitTerminalForSlash("omp", "model", ""), true);
  assert.equal(shouldVisitTerminalForSlash("omp", "effort", "xhigh"), false);

  // Interactive TUI screens still visit terminal
  for (const cmd of ["resume", "tree", "settings", "mcp", "usage", "stats", "perf"]) {
    assert.equal(shouldVisitTerminalForSlash("omp", cmd, ""), true, `omp /${cmd} opens TUI`);
  }

  // Non-omp providers keep existing policy unchanged
  assert.equal(shouldVisitTerminalForSlash("claude", "plan", ""), false);
  assert.equal(shouldVisitTerminalForSlash("claude", "usage", ""), true);
  assert.equal(shouldVisitTerminalForSlash("claude", "model", "opus"), false);
  assert.equal(shouldVisitTerminalForSlash("claude", "model", ""), true);
});

test("readOmpCommandReport extracts omp.report boxes (Advisor Status, scrollable reports) and formats clean Markdown", () => {
  const advisorScreen = [
    "╭─ Advisor Status ─────────────────────────────────────────────╮",
    "│                                                              │",
    "│ ● default [running]                                          │",
    "│                                                              │",
    "│ Provider                                                     │",
    "│ Model: anthropic/claude-opus-5-6                             │",
    "│                                                              │",
    "│ Context                                                      │",
    "│ Tokens: 12,400 / 200,000 (6%)                                │",
    "│                                                              │",
    "│ Esc to close                                                 │",
    "╰──────────────────────────────────────────────────────────────╯",
    " ⡆ 0s > ◐ Gemini 4 Neon > 📁 ~/repo > ⑂ main > $0.00",
  ].join("\n");

  const rep = readOmpCommandReport(advisorScreen);
  assert.ok(rep);
  assert.equal(rep.title, "Advisor Status");
  assert.equal(rep.scrollable, false);
  assert.ok(rep.body.includes("● default [running]"));
  assert.ok(rep.body.includes("Model: anthropic/claude-opus-5-6"));
  assert.equal(rep.body.includes("Esc to close"), false);

  const md = formatOmpReportMarkdown(rep.body);
  assert.ok(md.includes("**Provider**  "));
  assert.ok(md.includes("**Model:** anthropic/claude-opus-5-6"));
  assert.ok(md.includes("**Tokens:** 12,400 / 200,000 (6%)"));

  // Scrollable report strips scrollbar glyphs
  const scrolledScreen = [
    "┌─ Advisor Status (2 advisors) ──────────────┐",
    "│ ● fast [running]                          █│",
    "│ Model: openai/gpt-6-luna                  ││",
    "│                                            │",
    "│ PgUp/PgDn scroll · Esc to close            │",
    "└────────────────────────────────────────────┘",
  ].join("\n");
  const srep = readOmpCommandReport(scrolledScreen);
  assert.ok(srep);
  assert.equal(srep.scrollable, true);
  assert.equal(srep.body, "● fast [running]\nModel: openai/gpt-6-luna");

  // Regular box without close hint is ignored
  const plainBox = [
    "╭─ Example ────────────╮",
    "│ hello world          │",
    "╰──────────────────────╯",
  ].join("\n");
  assert.equal(readOmpCommandReport(plainBox), null);
});

test("readOmpCommandFeedback extracts TUI status/warning lines from /advisor toggles across scrolling and repeats", () => {
  const before = [
    "Assistant finished the edit.",
    "All checks passed.",
    "",
    "╭──────────────────────────────────────────────────────╮",
    "│                                                      │",
    "╰──────────────────────────────────────────────────────╯",
    " 0s > ◐ Gemini 4 Neon > 📁 ~/repo > ⑂ main > $0.00",
  ].join("\n");

  const afterNoModel = [
    "Assistant finished the edit.",
    "All checks passed.",
    "",
    "Advisor setting enabled, but no model is assigned to the 'advisor' role.",
    "",
    "╭──────────────────────────────────────────────────────╮",
    "│                                                      │",
    "╰──────────────────────────────────────────────────────╯",
    " 0s > ◐ Gemini 4 Neon > 📁 ~/repo > ⑂ main > $0.00",
  ].join("\n");

  const fb1 = readOmpCommandFeedback(before, afterNoModel, "/advisor");
  assert.deepEqual(fb1, {
    level: "warning",
    text: "Advisor setting enabled, but no model is assigned to the 'advisor' role.",
  });

  // Unchanged screen returns null
  assert.equal(readOmpCommandFeedback(afterNoModel, afterNoModel, "/advisor"), null);

  // Scrolled up by 1 line + identical repeat toggle still captures the new line
  const afterScrolled = [
    "All checks passed.",
    "",
    "Advisor setting enabled, but no model is assigned to the 'advisor' role.",
    "",
    "Advisor disabled.",
    " 0s > ◐ Gemini 4 Neon > 📁 ~/repo > ⑂ main > $0.00",
    "╰─",
  ].join("\n");
  const fb2 = readOmpCommandFeedback(afterNoModel, afterScrolled, "/advisor off");
  assert.deepEqual(fb2, { level: "info", text: "Advisor disabled." });

  // Rule-delimited composer with placeholder text is skipped cleanly
  const beforeRule = [
    "Done editing.",
    "────────────────────────────────────────────",
    "› Ask anything…",
    "────────────────────────────────────────────",
    " 0s > ◐ Gemini 4 Neon > 📁 ~/repo > ⑂ main > $0.00",
  ].join("\n");
  const afterRule = [
    "Done editing.",
    "",
    "Advisor enabled.",
    "────────────────────────────────────────────",
    "› Ask anything…",
    "────────────────────────────────────────────",
    " 0s > ◐ Gemini 4 Neon > 📁 ~/repo > ⑂ main > $0.00",
  ].join("\n");
  assert.deepEqual(readOmpCommandFeedback(beforeRule, afterRule, "/advisor on"), {
    level: "info",
    text: "Advisor enabled.",
  });
});

test("OmpSubagentTracker merges extension asyncJobs with JSONL tasks and exposes detail/stop", () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-sub-"));
  try {
    const logPath = join(dir, "job.log");
    writeFileSync(logPath, "line 1\nline 2\n");
    const tracker = new OmpSubagentTracker();
    tracker.updateFromExtension([
      {
        id: "scout-1",
        kind: "agent",
        name: "ExploreCode",
        title: "Scan providers",
        activity: "Grep host/providers",
        state: "running",
        startedAt: 1000,
        endedAt: null,
        outputFile: logPath,
        tokens: 1200,
        stoppable: true,
      },
    ]);
    const snap = tracker.snapshot(new Map(), 2000);
    assert.equal(snap.changed, true);
    assert.equal(snap.background?.tasks.length, 1);
    assert.equal(snap.background?.tasks[0]?.name, "ExploreCode");
    assert.equal(tracker.isStoppable("scout-1"), true);

    const detail = tracker.detail("scout-1", new Map());
    assert.equal(detail?.output, "line 1\nline 2\n");
    assert.equal(detail?.stoppable, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- terminal.ts integration

test("OmpTerminalAdapter binds via PTY, replays phased todos, surfaces HTML ask card & mode pills", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-term-"));
  try {
    const home = join(dir, "home");
    const runtime = join(dir, "run");
    const sessDir = join(home, ".omp", "agent", "sessions", "-repo");
    const ptsDir = join(home, ".omp", "agent", "terminal-sessions");
    mkdirSync(sessDir, { recursive: true });
    mkdirSync(ptsDir, { recursive: true });
    mkdirSync(join(runtime, "herdr-chat-omp"), { recursive: true });

    const sessPath = join(sessDir, "2026-12-25T05-00-00-000Z_12345678-1234-1234-1234-1234567890ab.jsonl");
    const lines = [
      JSON.stringify({ type: "title", v: 1, title: "OMP Demo" }),
      JSON.stringify({ type: "session", version: 3, id: "12345678-1234-1234-1234-1234567890ab", cwd: "/repo" }),
      JSON.stringify({ type: "model_change", id: "m1", parentId: null, model: "google/gemini-4-neon" }),
      JSON.stringify({ type: "thinking_level_change", id: "m1b", parentId: "m1", thinkingLevel: "high" }),
      JSON.stringify({
        type: "message",
        id: "m2",
        parentId: "m1b",
        message: {
          role: "toolResult",
          toolCallId: "t1",
          toolName: "todo",
          isError: false,
          content: [{ type: "text", text: "ok" }],
          details: {
            op: "init",
            phases: [{ name: "Phase 1", tasks: [{ content: "Build omp view", status: "in_progress" }] }],
          },
        },
      }),
      JSON.stringify({
        type: "custom",
        customType: "tool_execution_start",
        id: "m3",
        parentId: "m2",
        data: {
          toolCallId: "ask-1",
          toolName: "ask",
          intent: "Choose mode",
          args: { html: '<form><fieldset><legend>Mode</legend><label><input type="radio" name="m" value="fast" checked> Fast</label></fieldset></form>' },
        },
      }),
    ];
    writeFileSync(sessPath, lines.join("\n") + "\n");
    writeFileSync(join(ptsDir, "pts-9"), `/repo\n${sessPath}\n`);
    writeFileSync(
      join(runtime, "herdr-chat-omp", "t9.json"),
      JSON.stringify({
        version: 1,
        pid: 900,
        terminal: "t9",
        sessionFile: sessPath,
        sessionId: "12345678-1234-1234-1234-1234567890ab",
        modes: { planModeEnabled: true, advisorEnabled: true },
        asyncJobs: [],
        pendingApprovals: [],
        updatedAt: Date.now(),
      }),
    );

    // Minimal fake hc script
    const hcBin = join(dir, "fake-hc");
    const sentLog = join(dir, "sent.log");
    const reportFlag = join(dir, "advisor-report.flag");
    const toastFlag = join(dir, "advisor-toast.flag");
    writeFileSync(
      hcBin,
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const flag = ${JSON.stringify(reportFlag)};
const toast = ${JSON.stringify(toastFlag)};
if (args[0] === "events") {
  console.log(JSON.stringify({
    terminals: [{
      address: "t9",
      state: "live",
      labels: { "herdr-chat-omp.version": "1" },
      foreground: { pid: 900, name: "omp", argv: ["omp"] },
      status: { app: "omp", state: "idle" }
    }]
  }));
  process.stdin.resume();
} else if (args[0] === "get") {
  console.log(JSON.stringify({ labels: { "herdr-chat-omp.version": "1" } }));
} else if (args[0] === "read") {
  const lines = [
    "Previous assistant reply.",
    "Ready for next step.",
    ...(fs.existsSync(toast) ? [fs.readFileSync(toast, "utf8")] : []),
    "  ⎋ Inspecting session state                       💬 OMP Demo",
    " ⡆ 14s > ◒ Gemini 4 Neon > 📁 ~/repo > ⑂ main > $6.48 ▶───40%───┃───1M─◀ ⚙️ 1",
    "╰─",
  ];
  if (fs.existsSync(flag)) {
    lines.unshift(
      "╭─ Advisor Status ───────────────────────────────╮",
      "│                                                │",
      "│ Advisor is disabled.                           │",
      "│                                                │",
      "│ Esc to close                                   │",
      "╰────────────────────────────────────────────────╯",
    );
  }
  console.log(JSON.stringify({ text: lines.join("\\n") }));
} else {
  if (args[0] === "send" && args.includes("/advisor status")) fs.writeFileSync(flag, "1");
  if (args[0] === "send" && args.includes("/advisor on")) {
    fs.writeFileSync(toast, "Advisor setting enabled, but no model is assigned to the 'advisor' role.");
  }
  if (args[0] === "keys" && args.includes("Escape")) try { fs.unlinkSync(flag); } catch {}
  fs.appendFileSync(${JSON.stringify(sentLog)}, JSON.stringify(args) + "\\n");
}
`,
    );
    chmodSync(hcBin, 0o755);

    const io: OmpBindIO = {
      home: () => home,
      runtimeDir: () => runtime,
      argv: (pid) => (pid === 900 ? ["omp"] : []),
      env: () => null,
      cwd: () => "/repo",
      ptyName: () => "pts/9",
      children: () => [],
      startedAt: () => Date.now() - 1000,
      listDir: () => [],
      stat: () => null,
      exists: (p) => p === sessPath,
      readText: (p) => {
        try { return readFileSync(p, "utf8"); } catch { return null; }
      },
    };

    const emitted: NormalizedEvent[] = [];
    const host: AdapterHost = {
      emit: (ev) => emitted.push(ev),
      log: () => {},
      running: false,
      working: false,
    };

    const adapter = new OmpTerminalAdapter({
      cwd: "/repo",
      command: "omp",
      args: [],
      log: () => {},
      terminal: "t9",
      hc: hcBin,
      io,
      loadAuth: () => [{ provider: "google-ai-ultra", credentialType: "oauth", disabledCause: null }],
      loadCatalog: async () => ({
        models: [
          {
            provider: "google",
            id: "gemini-4-neon",
            name: "Gemini 4 Neon",
            reasoning: true,
            contextWindow: 1_048_576,
            input: ["text", "image"],
            thinkingLevels: ["auto", "low", "medium", "high", "xhigh"],
            persistent: false,
          },
        ],
        commands: [{ name: "plan", description: "Toggle plan mode", source: "extension" }],
      }),
    });

    try {
      const info = await adapter.start(null, host);
      assert.equal(info.hasHistory, true);
      const hist = await adapter.history();

      // history() emits model, thinking, session name, and billing directly to host (not dropped in timeline!)
      const modelEv = emitted.find((e) => e.type === "model");
      assert.ok(modelEv && modelEv.type === "model");
      assert.equal(modelEv.model.name, "Gemini 4 Neon");
      assert.equal(modelEv.model.provider, "google");
      const thinkEv = emitted.find((e) => e.type === "thinking");
      assert.ok(thinkEv && thinkEv.type === "thinking" && thinkEv.level === "high");
      const nameEv = emitted.find((e) => e.type === "session" && e.name === "OMP Demo");
      assert.ok(nameEv);
      const billingEv = emitted.find((e) => e.type === "status" && e.key === "omp:billing");
      assert.ok(billingEv && billingEv.type === "status" && billingEv.text === "Google · API credits");
      assert.equal(hist.some((e) => e.type === "model" || e.type === "thinking" || e.type === "session"), false);

      // Usage merges real omp footer cost, percent, and 1M context window
      const u = await adapter.usage();
      assert.equal(u.cost, 6.48);
      assert.equal(u.percent, 40);
      assert.equal(u.contextWindow, 1_048_576);

      // Activity never contains status bar or progress bar chrome
      const badActivity = emitted.find((e) => e.type === "activity_text" && e.text && (e.text.includes("$6.48") || e.text.includes("40%")));
      assert.equal(badActivity, undefined);

      // Phased todo emitted in history
      const plan = hist.find((e) => e.type === "plan");
      assert.ok(plan && plan.type === "plan");
      assert.equal(plan.phases?.[0]?.name, "Phase 1");

      // Mode pills surfaced via status event
      const modeEv = emitted.find((e) => e.type === "status" && e.key === "omp:modes");
      assert.ok(modeEv && modeEv.type === "status" && modeEv.text?.includes("PLAN") && modeEv.text?.includes("ADVISOR"));

      // Live pending HTML `ask` surfaced immediately as structured questions dialog
      const askEv = emitted.find((e) => e.type === "ask");
      assert.ok(askEv && askEv.type === "ask" && askEv.ask.kind === "questions");
      assert.equal(askEv.ask.questions[0]?.id, "m");
      assert.equal(askEv.ask.questions[0]?.inputType, "radio");

      // Dismiss active ask then test slash & ! commands return handled (no orphan user message)
      adapter.answer(askEv.ask.id, { cancelled: true });
      const slashRes = await adapter.prompt({ id: "p1", text: "/plan", images: [], mode: "auto", busy: false });
      assert.equal(slashRes.disposition, "handled");
      const advStatusRes = await adapter.prompt({ id: "p1b", text: "/advisor status", images: [], mode: "auto", busy: false });
      assert.equal(advStatusRes.disposition, "handled");
      await new Promise((r) => setTimeout(r, 450));
      const reportEv = emitted.find((e) => e.type === "custom" && e.customType === "Advisor Status");
      assert.ok(reportEv && reportEv.type === "custom");
      assert.equal(reportEv.text, "Advisor is disabled.");

      // /advisor on captures inline TUI status/warning notice and surfaces ADVISOR (no model) pill
      const advOnRes = await adapter.prompt({ id: "p1c", text: "/advisor on", images: [], mode: "auto", busy: false });
      assert.equal(advOnRes.disposition, "handled");
      await new Promise((r) => setTimeout(r, 450));
      const warnNotice = emitted.find(
        (e) => e.type === "notice" && e.level === "warning" && e.text.includes("no model is assigned"),
      );
      assert.ok(warnNotice, "expected advisor warning notice in Chat View");
      const advMode = [...emitted].reverse().find((e) => e.type === "status" && e.key === "omp:modes");
      assert.ok(advMode && advMode.type === "status" && advMode.text?.includes("ADVISOR (no model)"));

      const bangRes = await adapter.prompt({ id: "p2", text: "!git status", images: [], mode: "auto", busy: false });
      assert.equal(bangRes.disposition, "handled");

      // Model & effort setters send omp slash commands
      await adapter.setModel("google", "gemini-4-neon");
      await adapter.setThinking("xhigh");
      const sent = readFileSync(sentLog, "utf8");
      assert.ok(sent.includes("/model google/gemini-4-neon"));
      assert.ok(sent.includes("/effort xhigh"));
      assert.ok(sent.includes("/plan"));
      assert.ok(sent.includes("/advisor status"));
      assert.ok(sent.includes("Escape"));
      assert.ok(sent.includes("!git status"));
    } finally {
      await adapter.dispose();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
