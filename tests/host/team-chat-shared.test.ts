import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Timeline } from "../../host/timeline.ts";
// @ts-expect-error plain JS mod helper
import { unwrapTeammate } from "../../herdr-app/mods/chat/teammate.js";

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
});
