// Forking a queued Steer / Follow-up message into a sibling tab (`queue_fork`,
// chrome.js queueChips Fork button, terminal adapters, and Pi/Claude hosts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { startHost, idle } from "./harness.ts";
import { startClaude } from "../fake-claude/host.ts";
import { Chat } from "../../host/chat.ts";
import { Attachments } from "../../host/attachments.ts";
import { ClaudeTerminalAdapter } from "../../host/providers/claude/terminal.ts";
import { CodexTerminalAdapter } from "../../host/providers/codex/terminal.ts";
import { AntigravityTerminalAdapter } from "../../host/providers/antigravity/terminal.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

function mockNode(tag: string) {
  const node: any = { tag, nodeId: null, kids: [], tooltipText: null, onClick: null };
  const proxy: any = new Proxy(node, {
    get(target, prop) {
      if (prop === "id") return (v: string) => { target.nodeId = v; return proxy; };
      if (prop === "tooltip") return (v: string) => { target.tooltipText = v; return proxy; };
      if (prop === "on_click") return (fn: any) => { target.onClick = fn; return proxy; };
      if (prop === "child") return (c: any) => { if (c != null) target.kids.push(c); return proxy; };
      if (prop === "children") return (cs: any[]) => { for (const c of cs ?? []) if (c != null) target.kids.push(c); return proxy; };
      if (prop === "when") return (cond: any, fn: any) => (cond ? fn(proxy) : proxy);
      if (prop in target) return target[prop];
      return () => proxy;
    },
  });
  return proxy;
}

function findById(root: any, id: string): any {
  if (!root || typeof root !== "object") return null;
  if (root.nodeId === id) return root;
  for (const c of root.kids ?? []) {
    const hit = findById(c, id);
    if (hit) return hit;
  }
  return null;
}

function collectText(root: any): string {
  if (typeof root === "string") return root;
  if (!root || typeof root !== "object") return "";
  return (root.kids ?? []).map(collectText).join(" ");
}

test("chrome.js queueChips renders Fork button on forkable message rows, hides on commands/sub-agents, and triggers queue:fork:<id>", async () => {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "gpui-kit" || specifier === "gpui-base" || specifier === "herdr") {
        return { url: `queue-fork-mock:${specifier}`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "queue-fork-mock:gpui-kit") {
        return {
          format: "module",
          source: `
            const mk = ${mockNode.toString()};
            export const div = () => mk("div");
            export const svg = () => mk("svg");
            export const image = () => mk("image");
          `,
          shortCircuit: true,
        };
      }
      if (url === "queue-fork-mock:gpui-base") {
        return {
          format: "module",
          source: `
            const mk = ${mockNode.toString()};
            export const h_flex = () => mk("h_flex");
            export const v_flex = () => mk("v_flex");
            export const Popover = () => mk("Popover");
            export const Scrollbar = () => mk("Scrollbar");
            export const TextView = () => mk("TextView");
            export const Input = () => mk("Input");
            export const InputState = { new: () => ({}) };
          `,
          shortCircuit: true,
        };
      }
      if (url === "queue-fork-mock:herdr") {
        return {
          format: "module",
          source: `
            export const appHome = () => "/tmp";
            export const home = () => "/tmp";
            export const settings = () => ({});
            export const readTextFile = async () => null;
            export const shared = () => null;
            export const keys = () => [];
            export const window = () => ({ platform: "linux" });
          `,
          shortCircuit: true,
        };
      }
      return nextLoad(url, context);
    },
  });

  try {
    const modUrl = new URL("../../herdr-app/mods/chat/chrome.js", import.meta.url).href + `?t=${Date.now()}`;
    const { queueChips }: any = await import(modUrl);
    const controls: string[] = [];
    const t = { foreground: "#fff", dim: "#888", hover: "#333", ansi4: "#4488ff", ansi3: "#ffaa00", border: "#444" };
    const s = {
      queue: {
        steering: ["spin off task", "locked tui steer"],
        steeringIds: ["s1", "s2"],
        steeringRemovable: [true, false],
        steeringSendNow: true,
        followUp: ["after run msg", "!git status", "npm test"],
        followUpIds: ["f1", "f2", "f3"],
        followUpRemovable: [true, true, true],
        followUpKinds: ["message", "bang", "tab"],
        forkable: true,
        forkNative: true,
      },
    };
    const v = {
      sub: false,
      queueForkingId: null as string | null,
      upQueuedId: () => "f1",
      control: (cmd: string) => controls.push(cmd),
    };

    const tree = queueChips(v, s, t);
    const steerFork = findById(tree, "queued-fork-steer-0");
    assert.ok(steerFork, "removable steer row gets a Fork button");
    assert.match(steerFork.tooltipText, /Fork conversation to a new tab/);
    assert.equal(findById(tree, "queued-fork-steer-1"), null, "non-removable steer row has no Fork button");

    const fuFork = findById(tree, "queued-fork-followUp-0");
    assert.ok(fuFork, "removable follow-up message row gets a Fork button");
    assert.equal(findById(tree, "queued-fork-followUp-1"), null, "queued !bang command has no Fork button");
    assert.equal(findById(tree, "queued-fork-followUp-2"), null, "queued new-tab command has no Fork button");

    let stopped = false;
    steerFork.onClick({}, { stop_propagation: () => { stopped = true; } });
    assert.equal(stopped, true);
    assert.deepEqual(controls, ["queue:fork:s1"]);

    // Non-native fork (Antigravity) shows honest transcript-link tooltip.
    const agyTree = queueChips(v, { queue: { ...s.queue, forkNative: false } }, t);
    assert.match(findById(agyTree, "queued-fork-steer-0").tooltipText, /linked to this transcript/);

    // In-flight forking state renders "Forking…" and disables clicking.
    const busyTree = queueChips({ ...v, queueForkingId: "s1" }, s, t);
    const busyBtn = findById(busyTree, "queued-fork-steer-0");
    assert.match(collectText(busyBtn), /Forking…/);
    assert.equal(busyBtn.onClick, null);

    // Sub-agents never expose Fork on queue rows.
    const subTree = queueChips({ ...v, sub: true }, s, t);
    assert.equal(findById(subTree, "queued-fork-steer-0"), null);
  } finally {
    hooks.deregister();
  }
});

test("terminal adapters build exact fork-to-tab CLI plans (Claude, Codex, Antigravity)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "herdr-chat-qfork-"));
  try {
    // ClaudeTerminalAdapter
    const claude: any = new ClaudeTerminalAdapter({ cwd: "/repo/a", command: "claude", args: [], terminal: "t1", hc: "hc", log: () => {} });
    assert.equal(claude.canForkQueued(), false, "no session file yet -> not forkable");
    claude.file = "/home/u/.claude/projects/-repo-a/11111111-2222-3333-4444-555555555555.jsonl";
    claude.model = "claude-opus-4-6";
    claude.effort = "high";
    claude.mode = "acceptEdits";
    assert.equal(claude.canForkQueued(), true);
    const claudePlan = await claude.planForkToTab({ text: "investigate bug", images: [], imagePaths: [] });
    assert.deepEqual(claudePlan, {
      kind: "terminal",
      argv: [
        "claude", "--resume", "11111111-2222-3333-4444-555555555555", "--fork-session",
        "--model", "claude-opus-4-6", "--effort", "high", "--permission-mode", "acceptEdits",
        "investigate bug",
      ],
      folder: "/repo/a",
      name: "claude",
      nativeFork: true,
    });

    // CodexTerminalAdapter
    const codex: any = new CodexTerminalAdapter({ cwd: "/repo/b", command: "codex", args: [], terminal: "t2", hc: "hc", log: () => {} });
    assert.equal(codex.canForkQueued(), false, "no thread yet -> not forkable");
    codex.thread = "01999999-aaaa-bbbb-cccc-dddddddddddd";
    codex.modelNow = "gpt-5.4";
    codex.effortNow = "high";
    assert.equal(codex.canForkQueued(), true);
    const codexPlan = await codex.planForkToTab({ text: "check tests", images: [], imagePaths: [] });
    assert.deepEqual(codexPlan, {
      kind: "terminal",
      argv: [
        "codex", "fork", "--no-daemon",
        "-m", "gpt-5.4", "-c", 'model_reasoning_effort="high"',
        "01999999-aaaa-bbbb-cccc-dddddddddddd",
        "check tests",
      ],
      folder: "/repo/b",
      name: "codex",
      nativeFork: true,
    });

    // AntigravityTerminalAdapter
    const agy: any = new AntigravityTerminalAdapter({ cwd: "/repo/c", command: "agy", args: [], terminal: "t3", hc: "hc", log: () => {} });
    agy.conversationId = "conv-abc";
    agy.file = "/home/u/.gemini/antigravity-cli/brain/conv-abc/.system_generated/logs/transcript.jsonl";
    agy.modelNow = "gemini-3-pro";
    agy.effortNow = "high";
    agy.modeNow = "plan";
    assert.equal(agy.canForkQueued(), true);
    const agyPlan = await agy.planForkToTab({ text: "try another approach", images: [], imagePaths: [] });
    assert.equal(agyPlan.kind, "terminal");
    assert.equal(agyPlan.nativeFork, false);
    assert.equal(agyPlan.folder, "/repo/c");
    assert.equal(agyPlan.name, "antigravity");
    assert.deepEqual(agyPlan.argv.slice(0, 8), ["agy", "--model", "gemini-3-pro", "--effort", "high", "--mode", "plan", "-i"]);
    assert.match(agyPlan.argv[8]!, /conv-abc/);
    assert.match(agyPlan.argv[8]!, /transcript\.jsonl/);
    assert.match(agyPlan.argv[8]!, /try another approach$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("host flow (pi): queue_fork clones session file without disturbing running turn and pops the queued steer", async () => {
  const SCENARIO = {
    prompts: [
      { match: "^first$", steps: [{ assistant: { text: "first done" } }] },
      {
        match: "^slow",
        steps: [
          { assistant: { text: "Working.", tools: [{ name: "bash", args: { command: "sleep 2" } }] } },
          { tool: { name: "bash", duration: 2000, output: "done\n" } },
          { assistant: { text: "Slow finished." } },
        ],
      },
    ],
  };
  const h = await startHost({ name: "q-fork-pi", scenario: SCENARIO, speed: 1 });
  try {
    const c = h.client;
    await c.waitFor(idle, 10_000);
    await c.req("send", { text: "first" });
    await c.waitFor((x) => idle(x) && x.items.some((i: any) => i.kind === "assistant" && i.text === "first done" && !i.streaming), 10_000);
    const origSession = c.state.sessionFile;
    assert.ok(origSession && existsSync(origSession));

    await c.req("send", { text: "slow task" });
    await c.waitFor((x) => x.items.some((i: any) => i.kind === "tool" && i.status === "running"), 5000, "tool running");

    await c.req("send", { text: "forked side quest" });
    await c.waitFor((x) => x.state.queue.steering.length === 1 && x.state.queue.forkable === true, 3000, "steer queued and forkable");
    assert.equal(c.state.queue.forkNative, true);
    const msgId = c.state.queue.steeringIds[0];

    const plan = await c.req("queue_fork", { message: msgId });
    assert.equal(plan.kind, "chat");
    assert.equal(plan.provider, "pi");
    assert.equal(plan.text, "forked side quest");
    assert.equal(plan.nativeFork, true);
    assert.ok(plan.session && plan.session !== origSession && existsSync(plan.session), "created distinct forked session file");

    const lines = readFileSync(plan.session, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(lines[0].type, "session");
    assert.equal(lines[0].parentSession, origSession);
    assert.ok(lines.some((l) => l.type === "message"), "cloned prior conversation entries");

    // Steer was popped cleanly, so the running turn finishes without executing "forked side quest".
    await c.waitFor((x) => x.state.queue.steering.length === 0, 2000, "steer popped");
    await c.waitFor((x) => idle(x) && x.items.some((i: any) => i.kind === "assistant" && i.text === "Slow finished." && !i.streaming), 10_000);
    const users = c.items.filter((i: any) => i.kind === "user").map((i: any) => i.text);
    assert.deepEqual(users, ["first", "slow task"]);
  } finally {
    await h.stop();
  }
});

test("host flow (claude): queue_fork returns forkFrom plan and pops the queued message", async () => {
  const SCENARIO = {
    prompts: [
      { match: "^hello$", steps: [{ text: "hi there" }] },
      {
        match: "^work",
        steps: [
          { tool: { name: "Bash", input: { command: "sleep 2" }, output: "ok", ms: 2000 } },
          { text: "work done" },
        ],
      },
    ],
  };
  const h = await startClaude({ name: "q-fork-claude", scenario: SCENARIO, speed: 1 });
  try {
    const c = h.client;
    await c.waitFor(idle, 10_000);
    await c.req("send", { text: "hello" });
    await c.waitFor((x) => idle(x) && x.items.some((i: any) => i.kind === "assistant" && !i.streaming), 10_000);
    const origFile = c.state.sessionFile;
    assert.ok(origFile && existsSync(origFile));

    await c.req("send", { text: "work now" });
    await c.waitFor((x) => x.state.phase === "working", 5000);
    await c.req("send", { text: "branch off", mode: "followUp" });
    await c.waitFor((x) => x.state.queue.followUp.length === 1 && x.state.queue.forkable === true, 3000);
    const id = c.state.queue.followUpIds[0];

    const plan = await c.req("queue_fork", { message: id });
    assert.equal(plan.kind, "chat");
    assert.equal(plan.provider, "claude");
    assert.equal(plan.forkFrom, origFile);
    assert.equal(plan.text, "branch off");
    assert.equal(plan.nativeFork, true);
    await c.waitFor((x) => x.state.queue.followUp.length === 0, 2000);
  } finally {
    await h.stop();
  }
});

test("Chat.queueFork restores the queued message when planForkToTab throws", async () => {
  const dir = mkdtempSync(join(tmpdir(), "herdr-chat-qfork-err-"));
  try {
    let host: any = null;
    const adapter: any = {
      id: "claude",
      name: "Claude Code",
      tools: {},
      capabilities: { steer: true, followUp: true, thinkingLevels: [], permissions: false, permissionModes: [], extensionUi: false, compact: false, compactInstructions: false, rename: false, fork: false, images: false, cost: false, tui: false },
      sessions: { kind: "files", files: () => [], describe: () => null },
      alive: true,
      nativeForkToTab: true,
      start: async (_s: any, h: any) => { host = h; return { streaming: false, hasHistory: false }; },
      history: async () => [],
      commands: async () => [],
      prompt: async () => ({ disposition: "started" }),
      clearQueue: async () => [],
      canForkQueued: () => true,
      planForkToTab: async () => { throw new Error("disk full"); },
      abort: () => {},
      answer: () => {},
      dispose: async () => {},
      kill: () => {},
      listModels: async () => [],
      usage: async () => ({}),
      setModel: async () => {},
      setThinking: async () => {},
      setPermissionMode: async () => {},
      compact: async () => {},
      newSession: async () => {},
      switchSession: async () => {},
      setName: async () => {},
    };
    const chat = new Chat({
      chat: "c-err",
      cwd: dir,
      session: null,
      adapter,
      terminal: null,
      attachments: new Attachments(join(dir, "att")),
      log: () => {},
    });
    chat.start(null);
    await chat.whenReady(5000);
    // Simulate active turn so followUp is held.
    host.emit({ type: "run_started" });
    await chat.send({ text: "keep me safe", mode: "followUp" });
    const id = chat.state.queue.followUpIds![0]!;
    await assert.rejects(() => chat.queueFork(id), /disk full/);
    assert.deepEqual(chat.state.queue.followUp, ["keep me safe"], "message restored after failed fork");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
