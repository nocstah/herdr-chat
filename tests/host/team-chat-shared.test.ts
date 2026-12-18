import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Timeline } from "../../host/timeline.ts";
import {
  SHARED_PANES,
  buildSharedPaneEntry,
  formatSharedDiagnostics,
  mergeSharedPaneMap,
  nextSharedStatus,
  removeSharedPaneEntry,
  resolveSharedConnState,
  unwrapTeammate,
  // @ts-expect-error plain JS mod helper
} from "../../herdr-app/mods/chat/teammate.js";
import {
  SHARED_DIAL_TIMEOUT_MS,
  SHARED_MISSING_TIMEOUT_MS,
  evaluateSharedEnsureHost,
  // @ts-expect-error plain JS mod helper
} from "../../herdr-app/mods/chat/connection-logic.js";

describe("Team Chat Sharing support in herdr-chat", () => {
  it("records teammate user items cleanly in Timeline", () => {
    const tl = new Timeline("/tmp/demo", null);
    const item = tl.addUser("[teammate: Maya]\nCheck retry logic", 0, "teammate", "Maya", 12345);
    assert.equal(item.kind, "user");
    assert.equal(item.source, "teammate");
    assert.equal(item.from, "Maya");
    assert.equal(tl.items.length, 1);
  });

  it("unwraps [teammate: Name] envelopes and ignores plain messages", () => {
    assert.deepEqual(unwrapTeammate("[teammate: Maya]\nLook at line 12\nline 13"), {
      author: "Maya",
      text: "Look at line 12\nline 13",
    });
    assert.deepEqual(unwrapTeammate("Just a normal prompt"), {
      author: null,
      text: "Just a normal prompt",
    });
    assert.deepEqual(unwrapTeammate("<hc from=\"t7\">report</hc>"), {
      author: null,
      text: "<hc from=\"t7\">report</hc>",
    });
  });

  it("tracks joined shared-chat status transitions (working -> done in background -> idle when seen)", () => {
    const t0 = nextSharedStatus(null, { working: true, shown: false, now: 1000 });
    assert.equal(t0.status, "working");
    assert.equal(t0.statusAt, 1000);

    // Finishes while tab is in background -> done, new statusAt
    const t1 = nextSharedStatus(t0, { working: false, shown: false, now: 5000 });
    assert.equal(t1.status, "done");
    assert.equal(t1.statusAt, 5000);

    // Focusing the tab clears done -> idle without resetting statusAt
    const t2 = nextSharedStatus(t1, { working: false, shown: true, now: 9000 });
    assert.equal(t2.status, "idle");
    assert.equal(t2.statusAt, 5000);

    // Host approval wait -> blocked
    const t3 = nextSharedStatus(t2, { blocked: true, shown: false, now: 12000 });
    assert.equal(t3.status, "blocked");
    assert.equal(t3.statusAt, 12000);

    // Share ended -> idle
    const t4 = nextSharedStatus(t3, { ended: true, shown: false, now: 15000 });
    assert.equal(t4.status, "idle");
    assert.equal(t4.statusKey, "ended");
  });

  it("builds strictly non-secret herdr-chat.shared entries and prunes stale panes", () => {
    assert.equal(SHARED_PANES, "herdr-chat.shared");
    const entry = buildSharedPaneEntry({
      chat: "shared-abc123",
      pane: "p-shared",
      tab: "tb-shared",
      space: "sp-kaze",
      meta: {
        shareId: "secret-share-id",
        roomId: "secret-room-id",
        hostName: "Box",
        sessionTitle: "There are some issues here",
        provider: "claude",
        providerName: "Claude Code",
        role: "collaborate",
        viewerName: "Noc",
        participants: [
          { id: "host", name: "Box", role: "host" },
          { id: "g1", name: "Noc", role: "collaborate" },
        ],
        expiresAt: 1900000000000,
        hostApproval: { method: "permission", title: "Bash", toolTitle: "rm -rf /secret" },
      },
      status: "blocked",
      statusAt: 2000,
      joinedAt: 1000,
    });
    assert.equal(entry.hostName, "Box");
    assert.equal(entry.title, "There are some issues here");
    assert.equal(entry.role, "collaborate");
    assert.equal(entry.participants, 2);
    assert.equal(entry.hostApproval, true);
    // Zero secret or sensitive fields leak into shared state
    const serialized = JSON.stringify(entry);
    assert.equal(serialized.includes("secret-share-id"), false);
    assert.equal(serialized.includes("secret-room-id"), false);
    assert.equal(serialized.includes("rm -rf"), false);
    assert.equal(serialized.includes("Noc"), false);

    const m1 = mergeSharedPaneMap({ "p-gone": { pane: "p-gone" } }, entry, new Set(["p-shared"]));
    assert.equal(m1.changed, true);
    assert.deepEqual(Object.keys(m1.next), ["p-shared"]);

    // Identical re-publish is a no-op
    const m2 = mergeSharedPaneMap(m1.next, entry, new Set(["p-shared"]));
    assert.equal(m2.changed, false);

    // Close removes the pane cleanly
    const r1 = removeSharedPaneEntry(m2.next, "p-shared");
    assert.equal(r1.changed, true);
    assert.deepEqual(r1.next, {});
  });

  it("evaluates shared connection timeouts, expiry, host_offline, and ended status so tabs never hang at 72%", () => {
    const now = 1_800_000_000_000;

    // 1. Expired share (e.g. tab survived overnight restart) stops immediately on first tick
    const exp = evaluateSharedEnsureHost({
      connects: 0,
      hasRegistry: false,
      elapsedMs: 100,
      expiresAt: now - 3_600_000,
      now,
    });
    assert.equal(exp.status, "stopped");
    assert.equal(exp.reason, "expired");
    assert.equal(exp.stopRetries, true);
    assert.equal(exp.retryable, false);

    // 2. Persisted bridge ended status surfaces exact host_disconnected reason immediately
    const endedHost = evaluateSharedEnsureHost({
      connects: 0,
      hasRegistry: false,
      elapsedMs: 150,
      sharedStatus: { state: "ended", endedReason: "host_disconnected", endedMessage: "The host computer went offline." },
      now,
    });
    assert.equal(endedHost.status, "stopped");
    assert.equal(endedHost.reason, "host_disconnected");
    assert.match(endedHost.error, /host computer went offline/i);
    assert.equal(endedHost.stopRetries, true);

    // 3. Missing registry transitions to failed after SHARED_MISSING_TIMEOUT_MS instead of spinning forever
    const waiting = evaluateSharedEnsureHost({ connects: 0, hasRegistry: false, elapsedMs: 1500, now });
    assert.equal(waiting.status, "connecting");
    assert.equal(waiting.stopRetries, false);

    const timedOut = evaluateSharedEnsureHost({ connects: 0, hasRegistry: false, elapsedMs: SHARED_MISSING_TIMEOUT_MS + 100, now });
    assert.equal(timedOut.status, "failed");
    assert.equal(timedOut.reason, "bridge_gone");
    assert.equal(timedOut.stopRetries, true);

    // 4. Unresponsive registry transitions to failed after SHARED_DIAL_TIMEOUT_MS with dial error
    const refused = evaluateSharedEnsureHost({
      connects: 0,
      hasRegistry: true,
      wsPort: 45123,
      elapsedMs: SHARED_DIAL_TIMEOUT_MS + 100,
      lastDialError: "ECONNREFUSED",
      now,
    });
    assert.equal(refused.status, "failed");
    assert.equal(refused.reason, "bridge_unresponsive");
    assert.match(refused.error, /ECONNREFUSED/);

    // 5. Fresh host_offline bridge status stays connecting/reconnecting with clear message
    const offline = evaluateSharedEnsureHost({
      connects: 1,
      hasRegistry: true,
      elapsedMs: 20_000,
      sharedStatus: { state: "host_offline", lastError: "Host computer is offline.", updatedAt: now - 3000 },
      now,
    });
    assert.equal(offline.status, "reconnecting");
    assert.equal(offline.reason, "host_offline");
    assert.equal(offline.stopRetries, false);
  });

  it("resolves shared connection states and formats non-secret diagnostics cleanly", () => {
    const now = 1_800_000_000_000;
    const expired = resolveSharedConnState({
      connStatus: "connecting",
      loaded: false,
      meta: { expiresAt: now - 600_000 },
      now,
    });
    assert.equal(expired.ended, true);
    assert.equal(expired.endedReason, "expired");
    assert.equal(expired.connState, "ended");

    const hostOff = resolveSharedConnState({
      connStatus: "connected",
      loaded: true,
      meta: { connectionState: "host_offline", connectionDetail: "Host disconnected — waiting…" },
      now,
    });
    assert.equal(hostOff.connState, "host_offline");
    assert.equal(hostOff.ended, false);

    const entry = buildSharedPaneEntry({
      chat: "shared-1234567890ab",
      pane: "p-conn",
      meta: { hostName: "Box", sessionTitle: "Debug", provider: "antigravity" },
      connState: "connecting",
      connDetail: "Dialing https://relay.example/s/abc#SECRETKEY12345678901234567890",
      loaded: false,
    });
    assert.equal(entry.connState, "connecting");
    assert.equal(entry.loaded, false);
    assert.equal(JSON.stringify(entry).includes("SECRETKEY"), false, "redacts #fragments from connDetail");

    const diag = formatSharedDiagnostics({
      chat: "shared-1234567890ab",
      hostName: "Box",
      providerName: "Antigravity",
      title: "Debug",
      connStatus: "failed",
      connState: "failed",
      endedReason: "bridge_gone",
      expiresAt: now - 7_200_000,
      loaded: false,
      elapsedMs: 9000,
      logLines: ["10:00:01.000 shared registry missing"],
      sharedStatus: { state: "ended", relayHost: "relay.ts.net:10000", events: [{ at: now - 1000, level: "warn", event: "host_offline", detail: "grace 60s" }] },
      now,
    });
    const joined = diag.join("\n");
    assert.match(joined, /Host: Box/);
    assert.match(joined, /expired 2h ago/);
    assert.match(joined, /host_offline: grace 60s/);
    assert.match(joined, /shared registry missing/);
  });
});
