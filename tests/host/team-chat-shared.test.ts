import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Timeline } from "../../host/timeline.ts";
// @ts-expect-error plain JS mod helper
import {
  SHARED_PANES,
  buildSharedPaneEntry,
  mergeSharedPaneMap,
  nextSharedStatus,
  removeSharedPaneEntry,
  unwrapTeammate,
} from "../../herdr-app/mods/chat/teammate.js";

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
});
