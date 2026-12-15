// Reopening the pre-fork (original) session in a background sibling Herdr tab:
// pure tab.new argument builder (herdr-app/mods/chat/fork-original.js) and Chat.fork({ keepOriginal }) notices.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-ignore JS mod helper without .d.ts
import { buildOriginalTabCommand } from "../../herdr-app/mods/chat/fork-original.js";
import { Chat } from "../../host/chat.ts";
import { Attachments } from "../../host/attachments.ts";

test("buildOriginalTabCommand: terminal plan opens unfocused sibling tab in same space and wakes FirstFace", () => {
  const cmd = buildOriginalTabCommand(
    { kind: "terminal", argv: ["/usr/sbin/agy", "--conversation", "b07b41a5-9602-4e15-9cd5-18563d99da07"], folder: "/proj", name: "antigravity" },
    { space: "sp1", tabName: "Team Chat MCP", fallbackCwd: "/fallback", fallbackProvider: "antigravity" },
  );
  assert.deepEqual(cmd, {
    wake: true,
    args: {
      name: "Team Chat MCP",
      space: "sp1",
      folder: "/proj",
      argv: ["/usr/sbin/agy", "--conversation", "b07b41a5-9602-4e15-9cd5-18563d99da07"],
      focus: false,
    },
  });
});

test("buildOriginalTabCommand: terminal plan falls back to plan name and fallback cwd when tabName/folder absent", () => {
  const cmd = buildOriginalTabCommand(
    { kind: "terminal", argv: ["claude", "--resume", "s-1"], name: "claude" },
    { space: null, tabName: "   ", fallbackCwd: "/repo", fallbackProvider: "claude" },
  );
  assert.deepEqual(cmd, {
    wake: true,
    args: {
      name: "claude",
      folder: "/repo",
      argv: ["claude", "--resume", "s-1"],
      focus: false,
    },
  });
});

test("buildOriginalTabCommand: chat plan opens unfocused chat mod tab with original session and hostEnv", () => {
  const cmd = buildOriginalTabCommand(
    { kind: "chat", provider: "codex", cwd: "/repo", session: "/sessions/orig.jsonl" },
    { space: "sp2", tabName: "API refactor", mod: "chat", chatId: "c-deadbeef", hostEnv: { FOO: "1" } },
  );
  assert.deepEqual(cmd, {
    wake: false,
    args: {
      name: "API refactor",
      space: "sp2",
      mod: "chat",
      focus: false,
      props: {
        chat: "c-deadbeef",
        provider: "codex",
        cwd: "/repo",
        session: "/sessions/orig.jsonl",
        hostEnv: { FOO: "1" },
      },
    },
  });
});

test("buildOriginalTabCommand: returns null on missing or malformed plans", () => {
  assert.equal(buildOriginalTabCommand(null, {}), null);
  assert.equal(buildOriginalTabCommand({ kind: "terminal", argv: [] }, {}), null);
  assert.equal(buildOriginalTabCommand({ kind: "chat", provider: "pi", cwd: "/p", session: "   " }, {}), null);
});

test("Chat.fork: propagates original plan and switches info notice by keepOriginal", async () => {
  const dir = mkdtempSync(join(tmpdir(), "herdr-chat-fork-orig-"));
  try {
    const original = { kind: "terminal" as const, argv: ["agy", "--conversation", "orig-1"], folder: dir, name: "antigravity" };
    const adapter: any = {
      id: "antigravity", name: "Antigravity", tools: {},
      capabilities: { steer: true, followUp: true, thinkingLevels: [], permissions: true, permissionModes: [], extensionUi: false, compact: false, compactInstructions: false, rename: false, fork: true, images: true, cost: false, tui: false },
      sessions: { kind: "files", files: () => [], describe: () => null },
      alive: true,
      start: async () => ({ streaming: false, hasHistory: false }),
      history: async () => [],
      commands: async () => [],
      prompt: async () => ({ disposition: "handled" }),
      forkPoints: async () => [{ id: "1", text: "Retry this" }],
      fork: async () => ({ text: "Retry this", original }),
      clearQueue: async () => [], abort: () => {}, answer: () => {}, dispose: async () => {}, kill: () => {},
      listModels: async () => [], usage: async () => ({}), setModel: async () => {}, setThinking: async () => {}, setPermissionMode: async () => {},
      compact: async () => {}, newSession: async () => {}, switchSession: async () => {}, setName: async () => {},
    };
    const chat = new Chat({ chat: "tv-fo", cwd: dir, session: null, adapter, terminal: null, view: "t5", attachments: new Attachments(join(dir, "att")), log: () => {} } as any);
    chat.start(null);
    await chat.whenReady(5000);

    const resKeep = await chat.fork("1", { keepOriginal: true });
    assert.deepEqual(resKeep, { text: "Retry this", original });
    const notices1 = chat.timeline.items.filter((i: any) => i.kind === "notice").map((i: any) => i.text);
    assert.match(notices1.at(-1) ?? "", /Original reopened in a background tab/);

    const resReplace = await chat.fork("1", { keepOriginal: false });
    assert.deepEqual(resReplace, { text: "Retry this", original });
    const notices2 = chat.timeline.items.filter((i: any) => i.kind === "notice").map((i: any) => i.text);
    assert.match(notices2.at(-1) ?? "", /original is unchanged \(\/resume\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
