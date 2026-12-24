// The flip key on a sub-agent chat's own terminal (mods/new-chat/hosted.js): its chat, not a view of the terminal.
import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error plain JS module of the mod
import { hostedChat, hostedDialog } from "../../herdr-app/mods/new-chat/hosted.js";

const labels = { "herdr-chat.chat": "c-1", "herdr-chat.role": "subagent", "herdr-chat.provider": "claude" };
const sub = { address: "t7", state: "live", labels, argv: ["sh", "-c", "'/x/current/bin/herdr-chat-subagent' --provider claude"] };

test("a sub-agent chat's terminal is its chat's: the dialog Open as chat opens", () => {
  assert.deepEqual(hostedChat(sub), { chat: "c-1", provider: "claude" });
  assert.deepEqual(hostedDialog(hostedChat(sub), "t7"), { mod: "chat", kind: "dialog", width: 0.8, height: 0.8, props: { chat: "c-1", peek: "t7", provider: "claude" } });
});

test("every other terminal flips as before: an agent's TUI, a chat's own host, an ended one, the shell restored in a host's place", () => {
  assert.equal(hostedChat({ address: "t1", state: "live", labels: {}, argv: ["claude"] }), null);
  assert.equal(hostedChat({ address: "t1", state: "live", argv: ["claude"] }), null);
  assert.equal(hostedChat({ ...sub, labels: { ...labels, "herdr-chat.role": "host" } }), null);
  assert.equal(hostedChat({ ...sub, state: "finished" }), null);
  assert.equal(hostedChat({ ...sub, argv: ["/usr/bin/fish", "-l"] }), null);
  assert.equal(hostedChat(undefined), null);
});
