// Recap quick-answer bar above the herdr-chat composer (herdr-app/mods/chat/recap-replies.js, recap-replies-logic.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_RECAP_REPLIES,
  MAX_RECAP_REPLIES,
  READ_RECAP_SCRIPT,
  RECAP_HEADS_SHARED,
  RECAP_REPLIES_SHARED,
  extractRecapReplyCard,
  mergeReplyIntoDraft,
  recapShortcutHint,
  resolveRecapDigitShortcut,
  shouldFetchRecapReplies,
  visibleRecapReplyCard,
  // @ts-expect-error plain JS mod helper tested directly in Node
} from "../../herdr-app/mods/chat/recap-replies-logic.js";
import {
  DEFAULT_RECAP_REPLIES as FIRST_FACE_DEFAULT_RECAP_REPLIES,
  RECAP_REPLIES_SHARED as FIRST_FACE_RECAP_REPLIES_SHARED,
  recapRepliesOf,
  withRecapReplies,
  // @ts-expect-error plain JS mod helper tested directly in Node
} from "../../herdr-app/mods/new-chat/first-face.js";

const here = dirname(fileURLToPath(import.meta.url));
const viewSrcPath = resolve(here, "../../herdr-app/mods/chat/recap-replies.js");
const mainSrcPath = resolve(here, "../../herdr-app/mods/chat/main.js");
const composerSrcPath = resolve(here, "../../herdr-app/mods/chat/composer.js");
const shortcutsSrcPath = resolve(here, "../../herdr-app/mods/chat/shortcuts.js");

test("extractRecapReplyCard parses up to 4 clean predefined answers, drops slash/bang commands and duplicates, and preserves freshness", () => {
  const payload = {
    space: "sp1",
    on: true,
    tabs: [
      {
        terminal: "t9",
        recapAt: 1700000012345,
        fresh: true,
        recap: {
          needsYou: "Do both mascot previews look good to proceed with the 16 animation batches?",
          replies: [
            "Yes, proceed with both",
            "  Redo   Amber Badger ",
            "yes, proceed with both",
            "/clear",
            "!rm -rf dist",
            "Redo Cobalt Heron",
            "Hold off for now",
            "Extra fifth item",
          ],
        },
      },
    ],
  };

  assert.equal(MAX_RECAP_REPLIES, 4);
  const card = extractRecapReplyCard(payload, "t9");
  assert.deepEqual(card, {
    terminal: "t9",
    recapAt: 1700000012345,
    fresh: true,
    needsYou: "Do both mascot previews look good to proceed with the 16 animation batches?",
    replies: ["Yes, proceed with both", "Redo Amber Badger", "Redo Cobalt Heron", "Hold off for now"],
  });

  assert.equal(extractRecapReplyCard(payload, "t-missing"), null);
  assert.equal(
    extractRecapReplyCard({ tabs: [{ terminal: "t9", recapAt: 100, fresh: true, recap: { needsYou: null, replies: ["Yes"] } }] }, "t9"),
    null,
  );
  assert.equal(
    extractRecapReplyCard({ tabs: [{ terminal: "t9", recapAt: 100, fresh: true, recap: { needsYou: "Proceed?", replies: [] } }] }, "t9"),
    null,
  );
});

test("shouldFetchRecapReplies defaults on, tracks inapse-spaces.recap-heads stamps + seq moves without looping when enabled, respects explicit opt-out, and falls back to settled turns", () => {
  assert.equal(RECAP_HEADS_SHARED, "inapse-spaces.recap-heads");
  assert.equal(DEFAULT_RECAP_REPLIES, true);
  assert.equal(FIRST_FACE_DEFAULT_RECAP_REPLIES, true);
  assert.equal(RECAP_REPLIES_SHARED, "herdr-chat.recap-replies");
  assert.equal(FIRST_FACE_RECAP_REPLIES_SHARED, RECAP_REPLIES_SHARED);

  // Settings helpers default to on, respect explicit false, and preserve sibling display fields
  assert.equal(recapRepliesOf(null), true);
  assert.equal(recapRepliesOf({}), true);
  assert.equal(recapRepliesOf({ display: { recapReplies: false } }), false);
  assert.equal(recapRepliesOf({ display: { recapReplies: true } }), true);
  assert.equal(recapRepliesOf({ display: { recapReplies: "yes" } }), true);
  assert.deepEqual(withRecapReplies({ updates: { check: false }, display: { replyStyle: "plain" } }, false), {
    updates: { check: false },
    display: { replyStyle: "plain", recapReplies: false },
  });

  // Enabled by default when omitted; never fetches when explicitly false
  assert.equal(
    shouldFetchRecapReplies({
      addr: "t9",
      space: "sp1",
      bareSpace: "sp1",
      stamp: 500,
      seq: 3,
      working: false,
      hasInapseHeads: true,
      settledTurns: 1,
      loaded: null,
      reading: false,
      triedKey: null,
    }).fetch,
    true,
  );
  assert.equal(
    shouldFetchRecapReplies({
      enabled: false,
      addr: "t9",
      space: "sp1",
      bareSpace: "sp1",
      stamp: 500,
      seq: 3,
      working: false,
      hasInapseHeads: true,
      settledTurns: 1,
      loaded: null,
      reading: false,
      triedKey: null,
    }).fetch,
    false,
  );

  // Never fetch while working, reading, or given an invalid space ID
  assert.equal(
    shouldFetchRecapReplies({
      enabled: true,
      addr: "t9",
      space: "sp1",
      bareSpace: "sp1",
      stamp: 500,
      seq: 3,
      working: true,
      hasInapseHeads: true,
      settledTurns: 1,
      loaded: null,
      reading: false,
      triedKey: null,
    }).fetch,
    false,
  );
  assert.equal(
    shouldFetchRecapReplies({
      enabled: true,
      addr: "t9",
      space: "../bad",
      bareSpace: "../bad",
      stamp: 500,
      seq: 3,
      working: false,
      hasInapseHeads: true,
      settledTurns: 1,
      loaded: null,
      reading: false,
      triedKey: null,
    }).fetch,
    false,
  );

  // Initial read when recap-heads publishes a stamp
  const first = shouldFetchRecapReplies({
    enabled: true,
    addr: "t9",
    space: "sp1",
    bareSpace: "sp1",
    stamp: 500,
    seq: 3,
    working: false,
    hasInapseHeads: true,
    settledTurns: 1,
    loaded: null,
    reading: false,
    triedKey: null,
  });
  assert.equal(first.fetch, true);
  assert.equal(first.key, "sp1|t9|s:500");

  // Same stamp and same seq does not re-fetch
  const loadedWithReplies = { addr: "t9", space: "sp1", stamp: 500, seq: 3, settledTurns: 1, hasReplies: true };
  assert.equal(
    shouldFetchRecapReplies({
      enabled: true,
      addr: "t9",
      space: "sp1",
      bareSpace: "sp1",
      stamp: 500,
      seq: 3,
      working: false,
      hasInapseHeads: true,
      settledTurns: 1,
      loaded: loadedWithReplies,
      reading: false,
      triedKey: first.key,
    }).fetch,
    false,
  );

  // When replies are shown and agent seq advances, re-fetches once to check freshness
  const seqMoved = shouldFetchRecapReplies({
    enabled: true,
    addr: "t9",
    space: "sp1",
    bareSpace: "sp1",
    stamp: 500,
    seq: 4,
    working: false,
    hasInapseHeads: true,
    settledTurns: 1,
    loaded: loadedWithReplies,
    reading: false,
    triedKey: first.key,
  });
  assert.equal(seqMoved.fetch, true);
  assert.equal(seqMoved.key, "sp1|t9|s:500|q:4");

  // Fallback without inapse-spaces.recap-heads: fetches once per settled turn
  const fallback = shouldFetchRecapReplies({
    enabled: true,
    addr: "t9",
    space: "sp1",
    bareSpace: "sp1",
    stamp: null,
    seq: 4,
    working: false,
    hasInapseHeads: false,
    settledTurns: 2,
    loaded: { addr: "t9", space: "sp1", stamp: null, seq: 4, settledTurns: 1, hasReplies: false },
    reading: false,
    triedKey: null,
  });
  assert.equal(fallback.fetch, true);
  assert.equal(fallback.key, "sp1|t9|t:2|q:4");
});

test("visibleRecapReplyCard defaults on, respects explicit opt-out, and steps aside for dialogs, approvals, quota cards, ! run cards, blocked terminals, working turns, dismiss, sent, and user messages", () => {
  const card = {
    terminal: "t9",
    recapAt: 1700000012345,
    fresh: true,
    needsYou: "Proceed with both heroes?",
    replies: ["Yes, proceed with both", "Hold off"],
  };
  const base = {
    enabled: true,
    card,
    working: false,
    hasDialog: false,
    hasSharedApproval: false,
    hasQuotaCard: false,
    hasRunAsk: false,
    readOnly: false,
    sub: false,
    agentBlocked: false,
    dismissedAt: null,
    sentAt: null,
    userMovedOn: false,
  };

  assert.equal(visibleRecapReplyCard({ ...base, enabled: false }), null);
  assert.equal(visibleRecapReplyCard({ ...base, enabled: undefined }), card);
  assert.equal(visibleRecapReplyCard(base), card);
  assert.equal(visibleRecapReplyCard({ ...base, card: { ...card, fresh: false } }), null);
  assert.equal(visibleRecapReplyCard({ ...base, working: true }), null);
  assert.equal(visibleRecapReplyCard({ ...base, hasDialog: true }), null);
  assert.equal(visibleRecapReplyCard({ ...base, hasSharedApproval: true }), null);
  assert.equal(visibleRecapReplyCard({ ...base, hasQuotaCard: true }), null);
  assert.equal(visibleRecapReplyCard({ ...base, hasRunAsk: true }), null);
  assert.equal(visibleRecapReplyCard({ ...base, readOnly: true }), null);
  assert.equal(visibleRecapReplyCard({ ...base, sub: true }), null);
  assert.equal(visibleRecapReplyCard({ ...base, agentBlocked: true }), null);
  assert.equal(visibleRecapReplyCard({ ...base, userMovedOn: true }), null);
  assert.equal(visibleRecapReplyCard({ ...base, dismissedAt: card.recapAt }), null);
  assert.equal(visibleRecapReplyCard({ ...base, sentAt: card.recapAt }), null);
  assert.equal(visibleRecapReplyCard({ ...base, dismissedAt: card.recapAt - 1 }), card);
});

test("mergeReplyIntoDraft and READ_RECAP_SCRIPT resolve agentctl safely via config.json without shell interpolation", () => {
  assert.equal(mergeReplyIntoDraft("", "Yes, proceed with both"), "Yes, proceed with both");
  assert.equal(mergeReplyIntoDraft("   ", "Redo Amber Badger"), "Redo Amber Badger");
  assert.equal(mergeReplyIntoDraft("Sounds good — ", "proceed with both"), "Sounds good — proceed with both");

  const dir = mkdtempSync(join(tmpdir(), "herdr-chat-recap-"));
  try {
    const appHome = join(dir, "app");
    const modDir = join(appHome, "mods", "inapse-spaces");
    mkdirSync(modDir, { recursive: true });
    const fakeCtl = join(dir, "fake-agentctl");
    writeFileSync(
      fakeCtl,
      '#!/bin/sh\nprintf \'{"argv":%s}\\n\' "$(printf \'["%s","%s","%s","%s","%s"]\' "$1" "$2" "$3" "$4" "$5")"\n',
    );
    chmodSync(fakeCtl, 0o755);
    writeFileSync(join(modDir, "config.json"), JSON.stringify({ agentctl: fakeCtl }));

    const out = execFileSync("/bin/sh", ["-c", READ_RECAP_SCRIPT, "sh", "sp_demo-1"], {
      env: { ...process.env, HERDR_APP_HOME: appHome, HOME: dir },
      encoding: "utf8",
    });
    assert.deepEqual(JSON.parse(out), {
      argv: ["recap", "list", "--space", "sp_demo-1", "--json"],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveRecapDigitShortcut and recapShortcutHint handle 1-4 numeric shortcuts and out-of-range/busy guards", () => {
  const card = {
    replies: ["Yes, proceed with both", "Hold off"],
  };
  assert.deepEqual(resolveRecapDigitShortcut(card, 1), { kind: "reply", index: 0, reply: "Yes, proceed with both" });
  assert.deepEqual(resolveRecapDigitShortcut(card, 2), { kind: "reply", index: 1, reply: "Hold off" });
  assert.deepEqual(resolveRecapDigitShortcut(card, 3), { kind: "miss" });
  assert.deepEqual(resolveRecapDigitShortcut(card, 0), { kind: "miss" });
  assert.deepEqual(resolveRecapDigitShortcut(card, 5), { kind: "miss" });
  assert.deepEqual(resolveRecapDigitShortcut(card, 1, { busy: true }), { kind: "busy" });
  assert.deepEqual(resolveRecapDigitShortcut(null, 1), { kind: "miss" });

  assert.equal(recapShortcutHint(0), "");
  assert.equal(recapShortcutHint(1), "1 reply · Shift+click edit · Esc dismiss (with the composer empty)");
  assert.equal(recapShortcutHint(3), "1–3 reply · Shift+click edit · Esc dismiss (with the composer empty)");
  assert.equal(recapShortcutHint(9), "1–4 reply · Shift+click edit · Esc dismiss (with the composer empty)");
});

test("herdr-chat main.js, composer.js, shortcuts.js, and recap-replies.js wire 1-4 numeric shortcuts, badges, and empty-composer guards", () => {
  const viewSrc = readFileSync(viewSrcPath, "utf8");
  const mainSrc = readFileSync(mainSrcPath, "utf8");
  const composerSrc = readFileSync(composerSrcPath, "utf8");
  const shortcutsSrc = readFileSync(shortcutsSrcPath, "utf8");
  assert.match(viewSrc, /recap-reply-bar/);
  assert.match(viewSrc, /\.rounded\(9\)\s*\n\s*\.border_l_3\(\)\s*\n\s*\.border_color\(t\.blocked\)/);
  assert.doesNotMatch(viewSrc, /div\(\)\.w\(3\)\.flex_none\(\)\.bg\(t\.blocked\)/);
  assert.match(viewSrc, /recap-reply-send-/);
  assert.match(viewSrc, /recap-reply-key-/);
  assert.match(viewSrc, /recap-reply-hint/);
  assert.match(viewSrc, /recap-reply-edit-/);
  assert.match(viewSrc, /recap-reply-dismiss/);
  assert.match(composerSrc, /"HerdrChatRecap"/);
  assert.match(composerSrc, /context:\s*"HerdrChatRecap > Input"/);
  assert.match(composerSrc, /if \(this\.recapCard && empty\) return "HerdrChatRecap";/);
  assert.match(shortcutsSrc, /"HerdrChatRecap"/);
  assert.match(shortcutsSrc, /"HerdrChatRecap > Input"/);
  assert.match(mainSrc, /this\.recapReplies = new RecapReplies\(this\)/);
  assert.match(mainSrc, /this\.recapReplies\?\.sync\(cx\)/);
  assert.match(mainSrc, /this\.composer\.recapCard = Boolean\(recapReplyCard && !this\.recapReplies\?\.sending\)/);
  assert.ok(
    mainSrc.indexOf("this.composer.recapCard = Boolean(") < mainSrc.indexOf("this.composer.view("),
    "composer.recapCard must be updated before composer.view() computes key_context()",
  );
  assert.match(mainSrc, /if \(hit === "miss"\) this\.composer\.typeText\(String\(n\)\);/);
  assert.match(mainSrc, /this\.recapReplies\?\.activeCard\(this\.recapFlags\(\)\)/);
  assert.match(mainSrc, /recapRepliesEnabled\(/);
  assert.match(mainSrc, /typeof parsed\?\.display\?\.recapReplies === "boolean" \? parsed\.display\.recapReplies : DEFAULT_RECAP_REPLIES/);
  assert.match(mainSrc, /sendQuickReply\(/);
  assert.match(mainSrc, /prefillQuickReply\(/);
  assert.match(mainSrc, /what\.startsWith\("recap:"\)/);
});
