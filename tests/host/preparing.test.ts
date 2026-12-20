// Startup preparing state (herdr-app/mods/chat/preparing.js) and FirstFace wake wiring.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
// @ts-expect-error: a mod's plain JavaScript, with no declarations (it loads as is in the app)
import { instantLaunch, matchesStartupDraft, startupStatus, COVER_MAX_AGE_MS, COVER_SHARED, COVER_UNPLACED_AGE_MS, ESCAPE_HATCH_MS, READY_SHARED, isChatPreparing, isCoveredByLauncher, preparingProgress } from "../../herdr-app/mods/chat/preparing.js";

test("isChatPreparing: true only during initial load before first snapshot and non-error states", () => {
  assert.equal(isChatPreparing({ loaded: false, connStatus: "connecting", phase: "starting" }), true);
  assert.equal(isChatPreparing({ loaded: false, connStatus: "starting", phase: "starting" }), true);
  assert.equal(isChatPreparing({ loaded: false, connStatus: "connected", phase: "starting" }), true);
  assert.equal(isChatPreparing({ loaded: false, connStatus: "reconnecting", phase: "starting" }), true);

  // Once the first snapshot arrived, never revert to preparing (even if reconnecting later)
  assert.equal(isChatPreparing({ loaded: true, connStatus: "connected", phase: "idle" }), false);
  assert.equal(isChatPreparing({ loaded: true, connStatus: "reconnecting", phase: "idle" }), false);

  // Actionable failure / stopped / ended / conflict / handoff states bypass preparing immediately
  assert.equal(isChatPreparing({ loaded: false, connStatus: "failed", phase: "starting" }), false);
  assert.equal(isChatPreparing({ loaded: false, connStatus: "stopped", phase: "starting" }), false);
  assert.equal(isChatPreparing({ loaded: false, connStatus: "connected", phase: "exited" }), false);
  assert.equal(isChatPreparing({ loaded: false, connStatus: "connected", phase: "error" }), false);
  assert.equal(isChatPreparing({ loaded: false, connStatus: "connected", phase: "handoff" }), false);
  assert.equal(isChatPreparing({ loaded: false, connStatus: "connected", phase: "conflict" }), false);
  assert.equal(isChatPreparing({ loaded: false, connStatus: "connecting", sharedEnded: true }), false);
});

test("preparingProgress: advances monotonically across startup stages and exposes Show terminal escape hatch", () => {
  const s1 = preparingProgress({ connStatus: "connecting", hasPlace: false, isView: true, providerName: "Claude Code", elapsedMs: 100 });
  assert.equal(s1.label, "Preparing Claude Code…");
  assert.equal(s1.showTerminal, false);
  assert.equal(s1.detail, null);

  const s2 = preparingProgress({ connStatus: "starting", hasPlace: true, isView: true, providerName: "Claude Code", elapsedMs: 300, prevProgress: s1.progress });
  assert.equal(s2.label, "Attaching to Claude Code…");
  assert.ok(s2.progress > s1.progress, `expected ${s2.progress} > ${s1.progress}`);

  const s2Direct = preparingProgress({ connStatus: "starting", hasPlace: true, isView: false, providerName: "Pi", elapsedMs: 300 });
  assert.equal(s2Direct.label, "Starting Pi…");

  const s3 = preparingProgress({ connStatus: "connecting", hasPlace: true, isView: true, providerName: "Claude Code", elapsedMs: 500, prevProgress: s2.progress });
  assert.equal(s3.label, "Connecting to Claude Code…");
  assert.ok(s3.progress >= s2.progress);

  const s4 = preparingProgress({ connStatus: "connected", hasPlace: true, isView: true, providerName: "Claude Code", elapsedMs: 700, prevProgress: s3.progress });
  assert.equal(s4.label, "Loading session…");
  assert.ok(s4.progress >= s3.progress);
  assert.ok(s4.progress <= 0.95);

  // Never moves backward even if status briefly drops back to an earlier stage
  const noBackslide = preparingProgress({ connStatus: "connecting", hasPlace: false, isView: true, providerName: "Claude Code", elapsedMs: 800, prevProgress: s4.progress });
  assert.ok(noBackslide.progress >= s4.progress);

  // Escape hatch appears after ESCAPE_HATCH_MS only for terminal-backed views
  const slowView = preparingProgress({ connStatus: "starting", hasPlace: true, isView: true, providerName: "Codex", elapsedMs: ESCAPE_HATCH_MS + 100 });
  assert.equal(slowView.showTerminal, true);
  assert.ok(typeof slowView.detail === "string" && slowView.detail.length > 0);

  const slowDirect = preparingProgress({ connStatus: "starting", hasPlace: true, isView: false, providerName: "Pi", elapsedMs: ESCAPE_HATCH_MS + 100 });
  assert.equal(slowDirect.showTerminal, false);
  assert.equal(slowDirect.detail, null);

  // Shared guest chats show shared-chat labels, offline/reconnect stages, and slow diagnostic hint
  const sharedConn = preparingProgress({ connStatus: "connecting", isShared: true, elapsedMs: 200 });
  assert.equal(sharedConn.label, "Connecting to shared chat…");
  assert.equal(sharedConn.detail, null);
  const sharedSlow = preparingProgress({ connStatus: "connecting", isShared: true, elapsedMs: 4000 });
  assert.match(sharedSlow.detail ?? "", /log|cancel/i);
  const sharedOff = preparingProgress({ connStatus: "connecting", isShared: true, sharedPhase: "host_offline", sharedHostName: "Box", elapsedMs: 500 });
  assert.equal(sharedOff.label, "Waiting for Box…");
  const sharedReconn = preparingProgress({ connStatus: "connecting", isShared: true, sharedPhase: "relay_reconnecting", elapsedMs: 500 });
  assert.equal(sharedReconn.label, "Reconnecting to Team Chat relay…");
  const sharedLoad = preparingProgress({ connStatus: "connected", isShared: true, elapsedMs: 400 });
  assert.equal(sharedLoad.label, "Loading shared chat…");
});

test("isCoveredByLauncher: matches active cover by pane, tab, or fresh unplaced provider and rejects stale covers", () => {
  const now = 1_800_000_000_000;
  assert.equal(isCoveredByLauncher(null, { paneId: "p1", tabId: "tb1", providerId: "claude", now }), false);
  assert.equal(isCoveredByLauncher({ paneId: "p1", tabId: "tb1", agentKey: "claude", at: now - 500 }, { paneId: "p1", tabId: "tb1", providerId: "claude", now }), true);
  assert.equal(isCoveredByLauncher({ paneId: null, tabId: "tb1", agentKey: "claude", at: now - 500 }, { paneId: "p1", tabId: "tb1", providerId: "claude", now }), true);
  // Different tab/pane does not get hidden
  assert.equal(isCoveredByLauncher({ paneId: "p2", tabId: "tb2", agentKey: "claude", at: now - 500 }, { paneId: "p1", tabId: "tb1", providerId: "claude", now }), false);
  // Before lookupPlace resolves, match freshly launched provider only within COVER_UNPLACED_AGE_MS
  assert.equal(isCoveredByLauncher({ paneId: null, tabId: null, agentKey: "claude", at: now - 1000 }, { paneId: null, tabId: null, providerId: "claude", now }), true);
  assert.equal(isCoveredByLauncher({ paneId: null, tabId: null, agentKey: "codex", at: now - 1000 }, { paneId: null, tabId: null, providerId: "claude", now }), false);
  assert.equal(isCoveredByLauncher({ paneId: null, tabId: null, agentKey: "claude", at: now - COVER_UNPLACED_AGE_MS - 100 }, { paneId: null, tabId: null, providerId: "claude", now }), false);
  // Stale cover past COVER_MAX_AGE_MS is ignored even if paneId matches
  assert.equal(isCoveredByLauncher({ paneId: "p1", tabId: "tb1", agentKey: "claude", at: now - COVER_MAX_AGE_MS - 100 }, { paneId: "p1", tabId: "tb1", providerId: "claude", now }), false);
});

test("chat/main.js and new-chat/main.js wire preparing view, readiness broadcast, and FirstFace wake", () => {
  const chatSrc = readFileSync(new URL("../../herdr-app/mods/chat/main.js", import.meta.url), "utf8");
  const newChatSrc = readFileSync(new URL("../../herdr-app/mods/new-chat/main.js", import.meta.url), "utf8");
  assert.equal(READY_SHARED, "herdr-chat.ready");
  assert.equal(COVER_SHARED, "inapse-spaces.chat-preparing");
  assert.match(chatSrc, /preparingState\(this, t, prep\)/);
  assert.match(chatSrc, /chat-preparing-covered/);
  assert.match(chatSrc, /this\.publishReady\(/);
  assert.match(newChatSrc, /this\.firstFace\.wake\(cx\)/);
  assert.match(newChatSrc, /c === "wake" \|\| c\.startsWith\("wake:"\)/);
});

test("local + launch accepts only a fresh matching terminal and waits for both host and agent", () => {
  const request = { space: "sp1", tab: "tb1", terminal: "t2", provider: "codex", chat: "tv-new", at: 100 };
  const launch = instantLaunch(request, "t2", "codex", "tv-new", 200);
  assert.equal(instantLaunch(request, "t1", "codex", "tv-new", 200), null);
  assert.equal(instantLaunch(request, "t2", "pi", "tv-new", 200), null);
  assert.equal(instantLaunch(request, "t2", "codex", "tv-remote", 200), null);
  assert.equal(instantLaunch(request, "t2", "codex", "tv-new", 99), null);
  assert.equal(instantLaunch(request, "t2", "codex", "tv-new", 99999), null);
  const terminal = { address: "t2", program: { key: "codex" }, state: "live", status: "idle" };
  const snapshot = { now: 200, place: { space: "sp1", tab: "tb1" }, terminal, loaded: true, connection: "connected", state: { phase: "idle" } };
  const status = (changes: object) => startupStatus(launch, { ...snapshot, ...changes });
  assert.equal(status({}), "ready");
  for (const changes of [{ loaded: false }, { connection: "starting" }, { place: null }, { terminal: null },
    { state: { phase: "starting" } }, { terminal: { ...terminal, status: "working" } }]) assert.equal(status(changes), "waiting");
  for (const changes of [{ connection: "reconnecting" }, { connection: "failed" }, { place: { space: "sp1", tab: "tb2" } },
    { state: { provider: "pi", phase: "idle" } }, { terminal: { ...terminal, report: { app: "pi" } } },
    { terminal: { ...terminal, program: { key: "claude" }, report: { app: "codex" } } },
    { terminal: { ...terminal, state: "ended" } }, { terminal: { ...terminal, address: "t1" } },
    { terminal: { ...terminal, program: { key: "pi" } } }, { state: { phase: "exited" } }]) assert.equal(status(changes), "failed");
  assert.equal(status({ terminal: { ...terminal, status: "blocked" } }), "blocked");
  assert.equal(status({ face: "terminal" }), "blocked");
  assert.equal(startupStatus({ ...launch, paired: true }, { ...snapshot, place: null }), "failed");
  assert.equal(startupStatus({ ...launch, paired: true }, { ...snapshot, terminal: null }), "failed");
  assert.equal(startupStatus({ ...launch, created: 90 }, { ...snapshot, terminal: { ...terminal, created_ms: 110 } }), "failed");
  assert.equal(status({ state: { phase: "idle", dialog: {} } }), "blocked");
  assert.equal(status({ terminal: { ...terminal, status: null }, now: 11000 }), "manual");
  assert.equal(status({ loaded: false, now: 31000 }), "timeout");
  for (const [provider, key] of [["pi", "pi"], ["antigravity", "agy"], ["claude", "claude-code"]]) {
    assert.equal(startupStatus({ ...launch, provider }, { ...snapshot, terminal: { ...terminal, program: { key } } }), "ready");
  }
});

test("early Enter never submits edited, canceled, or expired text or changed attachments", () => {
  const chip = {};
  const launch = { at: 100, queued: { text: "sample", chips: [chip] } };
  const composer = { value: "sample", chips: [chip] };
  assert.equal(matchesStartupDraft(launch, composer, 200), true);
  assert.equal(matchesStartupDraft(launch, { ...composer, value: "changed" }, 200), false);
  assert.equal(matchesStartupDraft(launch, { ...composer, chips: [{}] }, 200), false);
  assert.equal(matchesStartupDraft(launch, composer, 30100), false);
  assert.equal(matchesStartupDraft(launch, composer, 99), false);
  assert.equal(matchesStartupDraft({ ...launch, queued: null }, composer, 200), false);
});
