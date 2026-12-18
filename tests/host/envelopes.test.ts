import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isSystemEnvelope, parseTaskNotificationMeta, taskNotificationCause } from "../../host/envelopes.ts";
import { OriginStore, cleanVia, originHash } from "../../host/origins.ts";
import { promptText, describeSession } from "../../host/providers/claude/sessions.ts";
import { historyOf, forkPointsOf } from "../../host/providers/claude/history.ts";
import { TranscriptFollower } from "../../host/providers/claude/follow.ts";
import { ClaudeMapper } from "../../host/providers/claude/mapper.ts";
import { Chat } from "../../host/chat.ts";
import { Attachments } from "../../host/attachments.ts";
import type { AdapterHost, Capabilities, NormalizedEvent, ProviderAdapter, StartInfo } from "../../host/providers/types.ts";
import { NO_TOOLS } from "../../host/tools.ts";
// @ts-expect-error: a mod's plain JavaScript, with no declarations (it loads as is in the app)
import { formatCodexRepliesText, isSystemItem, parseCodexQuestionReply, parseHcNotice, parseHerdrNews, parseHerdrSetting, parseSystemEnvelope, parseTaskNotification, provenanceLabel } from "../../herdr-app/mods/chat/envelopes.js";
// @ts-expect-error: a mod's plain JavaScript, with no declarations (it loads as is in the app)
import { isAgentOutputItem } from "../../herdr-app/mods/chat/selcopy.js";

const SAMPLE_CMD_NOTIF = `<task-notification>
<task-id>bx6c76740</task-id>
<tool-use-id>toolu_01Qvuuo1TTqMXrrYFWXrHNSc</tool-use-id>
<output-file>/tmp/claude-1000/-home-noc-code-kaze/1866f97e-42d4-44c5-a4b5-a4b91817754d/tasks/bx6c76740.output</output-file>
<status>completed</status>
<summary>Background command "Integrate The Tiger River into master" completed (exit code 0)</summary>
</task-notification>`;

const SAMPLE_AGENT_NOTIF = `<task-notification>
<task-id>a860906bc15cbe1c2</task-id>
<tool-use-id>toolu_agent_1</tool-use-id>
<output-file>/tmp/claude-1000/-home-noc-code-kaze/sess/tasks/a860906bc15cbe1c2.output</output-file>
<status>completed</status>
<summary>Agent "Chat view background tasks" finished</summary>
<note>A task-notification fires each time this agent stops.</note>
<result>Implemented the strip cleanly.</result>
<usage><subagent_tokens>18240</subagent_tokens><tool_uses>9</tool_uses><duration_ms>48000</duration_ms></usage>
<worktree><worktreeBranch>feat/bg-strip</worktreeBranch></worktree>
</task-notification>`;

const SAMPLE_MONITOR_NOTIF = `<task-notification>
<task-id>b063a8jlg</task-id>
<tool-use-id>toolu_mon_1</tool-use-id>
<output-file>/tmp/claude-1000/-home-noc-code-omachill/sess/tasks/b063a8jlg.output</output-file>
<status>completed</status>
<summary>Monitor "bot comments on PR #12668" stream ended</summary>
<event>COMMENT by github-actions: &lt;!-- ok --&gt; All checks passed</event>
</task-notification>`;

test("envelopes: task-notification parsing (command, agent, monitor, failed, orphan, artifact)", () => {
  assert.equal(isSystemEnvelope(SAMPLE_CMD_NOTIF), true);
  assert.equal(isSystemEnvelope('<hc from="t242">Report body</hc>'), false);
  assert.equal(isSystemEnvelope("<hc>t2v9 demo exited (exit 0).</hc>"), true);

  const cmd = parseTaskNotification(SAMPLE_CMD_NOTIF, { command: "git merge tiger-river", durationMs: 342_000, producer: "session-task" });
  assert.ok(cmd);
  assert.equal(cmd.kind, "command");
  assert.equal(cmd.kindLabel, "Background command");
  assert.equal(cmd.title, "Integrate The Tiger River into master");
  assert.equal(cmd.tone, "ok");
  assert.equal(cmd.statusLabel, "exit 0");
  assert.equal(cmd.command, "git merge tiger-river");
  assert.equal(cmd.outputFile, "/tmp/claude-1000/-home-noc-code-kaze/1866f97e-42d4-44c5-a4b5-a4b91817754d/tasks/bx6c76740.output");
  assert.deepEqual(cmd.stats, ["5m42s"]);
  assert.equal(cmd.hasDetails, true);

  const failed = parseTaskNotification(SAMPLE_CMD_NOTIF.replace("exit code 0", "exit code -1"));
  assert.ok(failed);
  assert.equal(failed.tone, "error");
  assert.equal(failed.statusLabel, "exit -1");

  const ag = parseTaskNotification(SAMPLE_AGENT_NOTIF);
  assert.ok(ag);
  assert.equal(ag.kind, "agent");
  assert.equal(ag.kindLabel, "Background agent");
  assert.equal(ag.title, "Chat view background tasks");
  assert.equal(ag.tone, "ok");
  assert.equal(ag.statusLabel, "completed");
  assert.equal(ag.worktreeBranch, "feat/bg-strip");
  assert.equal(ag.body, "Implemented the strip cleanly.");
  assert.equal(ag.note, "A task-notification fires each time this agent stops.");
  assert.deepEqual(ag.stats, ["48s", "18k tok", "9 tools"]);

  const mon = parseTaskNotification(SAMPLE_MONITOR_NOTIF);
  assert.ok(mon);
  assert.equal(mon.kind, "monitor");
  assert.equal(mon.body, "COMMENT by github-actions: <!-- ok --> All checks passed");

  const orphan = parseTaskNotification(`<task-notification>
<task-id>bshr3n7fm</task-id>
<task-id>__orphan_summary__:shell</task-id>
<status>stopped</status>
<summary>Background shell command didn't finish before the previous session ended</summary>
<note>No completion record was found.</note>
</task-notification>`);
  assert.ok(orphan);
  assert.equal(orphan.kind, "orphan");
  assert.equal(orphan.tone, "warn");
  assert.equal(orphan.taskId, "bshr3n7fm");

  const art = parseTaskNotification(`<task-notification>
<task-type>artifact-auto-react</task-type>
<summary>1 artifact auto-reply subscription paused by the interrupt</summary>
The user's interrupt paused it and the watch is kept.
</task-notification>`);
  assert.ok(art);
  assert.equal(art.kind, "artifact");
  assert.equal(art.statusLabel, "paused");
  assert.equal(art.note, "The user's interrupt paused it and the watch is kept.");
});

test("envelopes: bare <hc>, <herdr-news>, <herdr-setting>, Codex question replies, and provenance labels", () => {
  const hc = parseHcNotice("<hc>t2v9 demo exited (exit 0). Last lines:\nhello\nRead: hc read t2v9</hc>");
  assert.ok(hc);
  assert.equal(hc.terminalToken, "t2v9");
  assert.equal(hc.tone, "ok");
  assert.equal(hc.statusLabel, "exit 0");
  assert.equal(hc.title, "demo exited");
  assert.equal(hc.body, "hello\nRead: hc read t2v9");
  assert.equal(parseHcNotice('<hc from="t242">Agent report</hc>'), null);

  const news = parseHerdrNews(
    '<herdr-news task="SHEP-1" event="needs-you">"Task A" needs you</herdr-news>\n<herdr-news task="SHEP-2" event="needs-you">"Task B" needs you</herdr-news>',
  );
  assert.ok(news);
  assert.equal(news.kindLabel, "Shepherdr");
  assert.equal(news.badge, "SHEP-1");
  assert.equal(news.tone, "warn");
  assert.deepEqual(news.stats, ["+1 more"]);

  const setting = parseHerdrSetting('<herdr-setting name="suggestions" value="on" scope="everywhere">Suggested replies is now on.</herdr-setting>');
  assert.ok(setting);
  assert.equal(setting.title, "suggestions → on");
  assert.deepEqual(setting.stats, ["everywhere"]);

  const qa = parseCodexQuestionReply('<send_user_message_question_reply>\n[{"question":"Which model?","answer":"Use local qwen4","questionItemId":"q1"}]\n</send_user_message_question_reply>');
  assert.deepEqual(qa, [{ question: "Which model?", answer: "Use local qwen4" }]);
  assert.equal(formatCodexRepliesText(qa), "Use local qwen4");

  assert.equal(provenanceLabel({ kind: "user", source: "external", via: "OmaRelay" }, { isTerminalView: true }), "from OmaRelay");
  assert.equal(provenanceLabel({ kind: "user", source: "composer", via: "suggestion accepted" }, { isTerminalView: true }), "suggestion accepted");
  assert.equal(provenanceLabel({ kind: "user", source: "external" }, { isTerminalView: true }), "from terminal");
  assert.equal(provenanceLabel({ kind: "user", source: "external" }, { isTerminalView: false }), "from outside");
  assert.equal(provenanceLabel({ kind: "user", source: "composer" }, { isTerminalView: true }), null);

  const sysItem = { kind: "user", source: "system", text: SAMPLE_CMD_NOTIF };
  assert.equal(isSystemItem(sysItem), true);
  assert.ok(parseSystemEnvelope(sysItem));
  assert.equal(isAgentOutputItem(sysItem), true);
  assert.equal(isAgentOutputItem({ kind: "user", source: "composer", text: "hi" }), false);
});

test("claude: <command-message> before <command-name>, task-notification enrichment in history + follow + mapper", () => {
  assert.equal(
    promptText({
      type: "user",
      message: { content: "<command-message>impeccable</command-message>\n<command-name>/impeccable</command-name>\n<command-args>doctor</command-args>" },
    }),
    "/impeccable doctor",
  );

  const dir = mkdtempSync(join(tmpdir(), "herdr-chat-env-"));
  try {
    const sessPath = join(dir, "sess1.jsonl");
    const subDir = join(dir, "sess1", "subagents");
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(subDir, "agent-a860906bc15cbe1c2.meta.json"), JSON.stringify({ agentType: "Explore", worktreeBranch: "feat/bg-strip" }));

    const t0 = "2026-12-17T04:15:42.000Z";
    const t1 = "2026-12-17T04:21:24.000Z";
    const recs = [
      {
        uuid: "u0", parentUuid: null, type: "user", timestamp: t0,
        origin: { kind: "human" }, promptSource: "typed",
        message: { role: "user", content: "Merge the tiger river branch" },
      },
      {
        uuid: "a0", parentUuid: "u0", type: "assistant", timestamp: t0,
        message: {
          id: "m0", role: "assistant", stop_reason: "tool_use",
          content: [{ type: "tool_use", id: "toolu_01Qvuuo1TTqMXrrYFWXrHNSc", name: "Bash", input: { command: "git merge tiger-river", description: "Integrate The Tiger River into master" } }],
        },
      },
      {
        uuid: "u1", parentUuid: "a0", type: "user", timestamp: t1,
        origin: { kind: "task-notification", producer: "session-task", runId: "r1" },
        promptSource: "system", turnOrigin: "task_notification",
        message: { role: "user", content: SAMPLE_CMD_NOTIF },
      },
      {
        uuid: "u2", parentUuid: "u1", type: "user", timestamp: t1,
        origin: { kind: "human" }, promptSource: "suggestion_accepted",
        message: { role: "user", content: "Push it" },
      },
    ];
    writeFileSync(sessPath, recs.map((r) => JSON.stringify(r)).join("\n") + "\n");

    const hist = historyOf(recs, sessPath);
    const notifEv = hist.find((e) => e.type === "user_message" && e.text.includes("bx6c76740"));
    assert.ok(notifEv && notifEv.type === "user_message");
    assert.equal(notifEv.source, "system");
    assert.equal(notifEv.taskNotification?.kind, "command");
    assert.equal(notifEv.taskNotification?.command, "git merge tiger-river");
    assert.equal(notifEv.taskNotification?.durationMs, Date.parse(t1) - Date.parse(t0));
    assert.equal(notifEv.taskNotification?.producer, "session-task");

    const suggEv = hist.find((e) => e.type === "user_message" && e.text === "Push it");
    assert.ok(suggEv && suggEv.type === "user_message");
    assert.equal(suggEv.via, "suggestion accepted");

    // Fork points skip system notifications.
    const forks = forkPointsOf(recs);
    assert.deepEqual(forks.map((f) => f.text), ["Merge the tiger river branch", "Push it"]);

    // Live TranscriptFollower primed with earlier tool_use enriches the incoming notification.
    const follower = new TranscriptFollower(sessPath);
    follower.prime(recs.slice(0, 2));
    const liveEvs = follower.feed(recs[2]!);
    const liveNotif = liveEvs.find((e) => e.type === "user_message");
    assert.ok(liveNotif && liveNotif.type === "user_message");
    assert.equal(liveNotif.source, "system");
    assert.equal(liveNotif.taskNotification?.command, "git merge tiger-river");
    assert.equal(liveNotif.taskNotification?.durationMs, Date.parse(t1) - Date.parse(t0));

    // describeSession skips leading task-notification for firstMessage.
    const notifFirst = join(dir, "notif-first.jsonl");
    writeFileSync(notifFirst, [recs[2], recs[0]].map((r) => JSON.stringify(r)).join("\n") + "\n");
    assert.equal(describeSession(notifFirst)?.firstMessage, "Merge the tiger river branch");

    // ClaudeMapper (native SDK mode) emits source: "system" + enriched taskNotification + specific run_cause.
    const mapper = new ClaudeMapper();
    mapper.map({ type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "toolu_01Qvuuo1TTqMXrrYFWXrHNSc", name: "Bash", input: { command: "git merge tiger-river" } }] } });
    const replayEvs = mapper.map({ type: "user", isReplay: true, message: { content: SAMPLE_CMD_NOTIF } });
    assert.equal(replayEvs[0]?.type, "run_cause");
    assert.equal(replayEvs[0]?.type === "run_cause" ? replayEvs[0].text : "", taskNotificationCause(parseTaskNotificationMeta(SAMPLE_CMD_NOTIF)!));
    const mUser = replayEvs[1];
    assert.ok(mUser && mUser.type === "user_message");
    assert.equal(mUser.source, "system");
    assert.equal(mUser.taskNotification?.command, "git merge tiger-river");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("OriginStore: zero-secret disk persistence, cross-process reload, time window, and Chat note_origin/send via", async () => {
  const dir = mkdtempSync(join(tmpdir(), "herdr-chat-origins-"));
  try {
    const secretPrompt = "SUPER_SECRET_DEPLOY_TOKEN_42";
    const s1 = new OriginStore(dir);
    const now = Date.now();
    assert.equal(cleanVia("  OmaRelay\nwidget  "), "OmaRelay widget");
    assert.equal(s1.record(secretPrompt, "OmaRelay", "t42", now), true);

    const diskRaw = readFileSync(join(dir, "origins.json"), "utf8");
    assert.equal(diskRaw.includes(secretPrompt), false);
    assert.equal(diskRaw.includes(originHash(secretPrompt)), true);

    // Another instance picks up disk entries cleanly and honors terminal scoping + history window.
    const s2 = new OriginStore(dir);
    assert.equal(s2.lookup(secretPrompt, { terminal: "t42", live: true }), "OmaRelay");
    assert.equal(s2.lookup(secretPrompt, { terminal: "t99", live: true }), undefined);
    assert.equal(s2.lookup(secretPrompt, { terminal: "t42", ts: now + 30_000, live: false }), "OmaRelay");
    assert.equal(s2.lookup(secretPrompt, { terminal: "t42", ts: now - 10 * 60_000, live: false }), undefined);

    // End-to-end Chat test: note_origin + external event + terminal fallback + send({ via }).
    let hostRef: AdapterHost | null = null;
    const caps: Capabilities = {
      steer: false, followUp: false, thinkingLevels: [], permissions: false, permissionModes: [],
      extensionUi: false, compact: false, compactInstructions: false, rename: false, fork: false,
      images: false, cost: false, tui: false,
    };
    const fakeAdapter: ProviderAdapter = {
      id: "claude", name: "Claude Code", capabilities: caps, tools: NO_TOOLS, alive: true,
      async start(_s, host): Promise<StartInfo> { hostRef = host; return { streaming: false, hasHistory: false }; },
      async dispose() {},
      kill() {},
      async prompt() { return { disposition: "started" as const }; },
      async clearQueue() { return []; },
      abort() {},
      answer() {},
      async history() { return []; },
      async listModels() { return []; },
      async commands() { return []; },
      tuiCommand() { return ["claude"]; },
      async setModel() {},
      async setThinking() {},
      async setPermissionMode() {},
      async compact() {},
      async usage() { return { contextTokens: null, contextWindow: null, percent: null, cost: null }; },
      sessions: { kind: "agent" as const, list: async () => [] },
      async newSession() {},
      async switchSession() {},
      async setName() {},
    };

    const chat = new Chat({
      chat: "c-test", cwd: dir, session: null, adapter: fakeAdapter, terminal: "t1", view: "t42",
      stateDir: dir, attachments: new Attachments(join(dir, "att")), log: () => {},
    });
    chat.start(null);
    await chat.whenReady(500);

    // 1. Caller notes origin before sending via hc send -> external echo gets via="OmaRelay".
    await chat.op("note_origin", { text: "Check the deploy status", via: "OmaRelay" });
    hostRef!.emit({ type: "user_message", text: "Check the deploy status", images: 0, source: "external" });

    // 2. Untagged external message in terminal-view mode gets via="terminal".
    hostRef!.emit({ type: "user_message", text: "Typed straight in TUI", images: 0, source: "external" });

    // 3. System task-notification gets source="system" + taskNotification metadata.
    hostRef!.emit({ type: "user_message", text: SAMPLE_CMD_NOTIF, images: 0, source: "external" });

    // 4. op("send") with via="Glance" tags the user item immediately.
    await chat.op("send", { text: "Run tests please", mode: "auto", via: "Glance" });

    const users = chat.timeline.items.filter((i) => i.kind === "user");
    assert.equal(users.length, 4);
    assert.equal(users[0]?.via, "OmaRelay");
    assert.equal(users[1]?.via, "terminal");
    assert.equal(users[2]?.source, "system");
    assert.equal(users[2]?.taskNotification?.taskId, "bx6c76740");
    assert.equal(users[3]?.via, "Glance");
    hostRef!.emit({ type: "run_settled", aborted: false });
    await chat.shutdown();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
