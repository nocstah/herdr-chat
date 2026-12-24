// The reply style setting: Full and Clean in the chat's picker, the saved default, and values saved by older versions.
import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error standalone JavaScript mod
import { DEFAULT_REPLY_STYLE, REPLY_STYLES, REPLY_STYLE_SHARED, normalizeReplyStyle, styleLabel, styleOptions } from "../../herdr-app/mods/chat/reply-style.js";
// @ts-expect-error standalone JavaScript mod
import * as launcher from "../../herdr-app/mods/new-chat/first-face.js";

test("the picker offers Full, Clean and the default, and marks the one in use", () => {
  const rows = (override: string | null, fallback: string) => styleOptions(override, fallback).map((x: any) => [x.value, x.label, x.current]);
  assert.deepEqual(rows(null, "clean"), [["full", "Full", false], ["clean", "Clean", false], ["default", "Use default", true]]);
  assert.deepEqual(rows("clean", "full"), [["full", "Full", false], ["clean", "Clean", true], ["default", "Use default", false]]);
  assert.equal(styleOptions(null, "clean").at(-1).detail, "Clean");
  assert.equal(styleLabel("full"), "Full");
});

test("the chat view and the launcher agree on the styles and on what a saved value means", () => {
  assert.deepEqual(launcher.REPLY_STYLES, REPLY_STYLES.map((r: any) => r.value));
  assert.equal(launcher.DEFAULT_REPLY_STYLE, DEFAULT_REPLY_STYLE);
  assert.equal(launcher.REPLY_STYLE_SHARED, REPLY_STYLE_SHARED);
  // Plain and Simple are gone: a computer that saved one of them gets Clean.
  for (const [saved, want] of [["full", "full"], ["clean", "clean"], ["plain", "clean"], ["simple", "clean"], ["Clean", "full"], ["other", "full"], [undefined, "full"], [null, "full"], [7, "full"]]) {
    assert.equal(normalizeReplyStyle(saved), want, String(saved));
    assert.equal(launcher.replyStyleOf({ display: { replyStyle: saved } }), want, String(saved));
  }
  assert.equal(launcher.replyStyleOf(null), "full");
  assert.equal(launcher.replyStyleOf({}), "full");
});

test("saving a style keeps the other settings", () => {
  const prev = { claude: { face: "chat" }, display: { fontSize: 14 } };
  assert.deepEqual(launcher.withReplyStyle(prev, "clean"), { claude: { face: "chat" }, display: { fontSize: 14, replyStyle: "clean" } });
  assert.deepEqual(prev, { claude: { face: "chat" }, display: { fontSize: 14 } });
});
