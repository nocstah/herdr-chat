// Native TextView selection state, quoting, and message context menu (herdr-app/mods/chat/selcopy.js).
import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error a plain JS module of the mod's
import { activityMenuItems, activityRowIds, formatActivityLog, messageMenuItems, selectionForQuote, updateSelection, visibleActivityEntries } from "../../herdr-app/mods/chat/selcopy.js";

const plainText = (s: string) =>
  s.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[*_`~#>|•]/g, " ").replace(/^\s*[-+]\s+/gm, " ")
    .replace(/\s+/g, " ").trim().toLowerCase();

test("updateSelection tracks active TextView selection, extracts Markdown slice, and ignores clears from other views", () => {
  const src = "See **important** and `code` here.";
  const start = src.indexOf("**important**");
  const end = start + "**important**".length;
  const s1 = updateSelection(null, "md-1-0", { text: "important", range: { start, end }, position: { x: 120, y: 240 } }, { itemId: "m1", source: src });
  assert.deepEqual(s1, {
    viewId: "md-1-0",
    itemId: "m1",
    text: "important",
    markdown: "**important**",
    range: { start, end },
    position: { x: 120, y: 240 },
  });

  // A null/clear from a different TextView must not wipe out the newer selection.
  assert.deepEqual(updateSelection(s1, "md-0-0", null), s1);
  // Clearing the owning TextView clears it.
  assert.equal(updateSelection(s1, "md-1-0", null), null);
  // Out-of-bounds range falls back cleanly to markdown: null while keeping plain text.
  const s2 = updateSelection(null, "md-2-0", { text: "hello", range: { start: 0, end: 999 } }, { itemId: "m2", source: "hi" });
  assert.equal(s2.markdown, null);
  assert.equal(s2.text, "hello");
});

test("selectionForQuote prefers live selection on the target message, then clipboard substring, else null", () => {
  const whole = "First line with **bold words** and more details here.";
  const sel = updateSelection(null, "md-a-0", { text: "bold words", range: { start: 16, end: 30 } }, { itemId: "a1", source: whole });
  assert.deepEqual(selectionForQuote(sel, "a1", whole, "unrelated clipboard", plainText), {
    body: "**bold words**",
    source: "selection",
  });
  // Selection from another message does not bleed into a different message's Quote.
  assert.equal(selectionForQuote(sel, "a2", whole, "unrelated clipboard", plainText), null);
  // Falls back to clipboard snippet matching the message when no live selection exists.
  assert.deepEqual(selectionForQuote(null, "a1", whole, "bold words and more", plainText), {
    body: "bold words and more",
    source: "clipboard",
  });
});

test("messageMenuItems: Copy for the selection (its start in the label), then Copy message; none without either", () => {
  const items = messageMenuItems("Alpha  beta\ngamma delta epsilon zeta eta theta", "The whole answer.");
  assert.deepEqual(items.map((i: { id: string }) => i.id), ["copy", "copy-message"]);
  assert.equal(items[0].label, "Copy “Alpha beta gamma delta epsi…”");
  assert.equal(items[0].text, "Alpha  beta\ngamma delta epsilon zeta eta theta");
  assert.equal(items[1].text, "The whole answer.");
  assert.deepEqual(messageMenuItems(null, "x").map((i: { id: string }) => i.id), ["copy-message"]);
  assert.deepEqual(messageMenuItems(null, ""), []);
});

test("activityMenuItems, formatActivityLog, and activityRowIds support Activity drawer selection and copy", () => {
  const items = activityMenuItems(
    "/home/noc/code/kaze/themes/sakura/NOTICE.txt",
    "Read /home/noc/code/kaze/themes/sakura/NOTICE.txt",
    "16:09:49  Read /a\n16:10:01  Read /home/noc/code/kaze/themes/sakura/NOTICE.txt",
  );
  assert.deepEqual(items.map((i: { id: string }) => i.id), ["copy", "copy-entry", "copy-all"]);
  assert.equal(items[0].label, "Copy “/home/noc/code/kaze/themes/…”");
  assert.equal(items[0].text, "/home/noc/code/kaze/themes/sakura/NOTICE.txt");
  assert.equal(items[1].label, "Copy entry");
  assert.equal(items[2].label, "Copy all activity");

  // Single-entry activity log omits redundant Copy all.
  assert.deepEqual(activityMenuItems(null, "Running command... 1s", null).map((i: { id: string }) => i.id), ["copy-entry"]);
  assert.deepEqual(activityMenuItems(null, "Running command... 1s", "Running command... 1s").map((i: { id: string }) => i.id), ["copy-entry"]);

  // Activity selection never bleeds into an assistant message's Quote.
  const actSel = updateSelection(null, "act-md-1000-0", { text: "notice.txt" }, { itemId: "activity" });
  assert.equal(selectionForQuote(actSel, "a1", "Full answer mentioning notice.txt", "", plainText), null);

  // formatActivityLog formats HH:MM:SS + text and skips blank entries.
  const t1 = new Date(2026, 10, 29, 16, 9, 49).getTime();
  const t2 = new Date(2026, 10, 29, 16, 10, 1).getTime();
  assert.equal(
    formatActivityLog([
      { ts: t1, text: "Read /a/b.toml" },
      { ts: t1, text: "   " },
      { ts: t2, text: "$ grep -rn foo ." },
    ]),
    "16:09:49  Read /a/b.toml\n16:10:01  $ grep -rn foo .",
  );
  assert.equal(formatActivityLog([]), "");

  // activityRowIds gives unique IDs for same-ms timestamps and stays stable when oldest entries rotate out.
  const initial = [{ ts: 1000 }, { ts: 2000 }, { ts: 2000 }, { ts: 3000 }];
  const ids1 = activityRowIds(initial);
  assert.deepEqual(ids1, ["act-md-1000-0", "act-md-2000-0", "act-md-2000-1", "act-md-3000-0"]);
  const rotated = [...initial.slice(1), { ts: 4000 }];
  const ids2 = activityRowIds(rotated);
  assert.deepEqual(ids2.slice(0, 3), ids1.slice(1));

  // visibleActivityEntries keeps trailing placeholders while working, and strips them once settled.
  const logWithTail = [
    { ts: 1000, kind: "tool", text: "Read /a/b.toml" },
    { ts: 2000, kind: "status", text: "Workspace check complete" },
    { ts: 3000, kind: "status", text: "Working..." },
  ];
  assert.equal(visibleActivityEntries(logWithTail, true).length, 3);
  assert.deepEqual(visibleActivityEntries(logWithTail, false).map((e: { text: string }) => e.text), [
    "Read /a/b.toml",
    "Workspace check complete",
  ]);
  assert.deepEqual(visibleActivityEntries([{ ts: 1000, kind: "status", text: "Working... 4s" }], false), []);
});
