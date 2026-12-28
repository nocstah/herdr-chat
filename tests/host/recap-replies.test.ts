// Recap quick-answer bar above the herdr-chat composer (herdr-app/mods/chat/recap-replies.js, recap-replies-logic.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import {
  DEFAULT_RECAP_FOOTER,
  DEFAULT_RECAP_REPLIES,
  FROZEN_IDLE_MS,
  LONG_AWAY_MS,
  MAX_RECAP_REPLIES,
  READ_RECAP_SCRIPT,
  RECAP_FOOTER_SHARED,
  RECAP_HEADS_SHARED,
  RECAP_REFRESH_REQ_SHARED,
  RECAP_REPLIES_SHARED,
  STALE_REPLY_AGE_MS,
  captureUserBaseline,
  computeRecapDelta,
  effectiveReentryOf,
  extractRecapBrief,
  extractRecapReplyCard,
  footerDismissKeyOf,
  formatGitDiff,
  formatGitSummary,
  formatReentryBadge,
  hasUserMovedOn,
  isAgedOrReentryBrief,
  isAgentOrSpaceSnoozed,
  isColdReentryBrief,
  mergeReplyIntoDraft,
  normalizeRecapFooterMode,
  recapShortcutHint,
  resolveActivityAutoCollapse,
  resolvePlanAutoCollapse,
  resolveRecapDigitShortcut,
  resolveRecapFooterState,
  seenSnapshotOf,
  shouldFetchRecapReplies,
  visibleRecapReplyCard,
  // @ts-expect-error plain JS mod helper tested directly in Node
} from "../../herdr-app/mods/chat/recap-replies-logic.js";
import {
  DEFAULT_RECAP_FOOTER as FIRST_FACE_DEFAULT_RECAP_FOOTER,
  DEFAULT_RECAP_REPLIES as FIRST_FACE_DEFAULT_RECAP_REPLIES,
  RECAP_FOOTER_SHARED as FIRST_FACE_RECAP_FOOTER_SHARED,
  RECAP_REPLIES_SHARED as FIRST_FACE_RECAP_REPLIES_SHARED,
  recapFooterOf,
  recapRepliesOf,
  withRecapFooter,
  withRecapReplies,
  // @ts-expect-error plain JS mod helper tested directly in Node
} from "../../herdr-app/mods/new-chat/first-face.js";

const here = dirname(fileURLToPath(import.meta.url));
const viewSrcPath = resolve(here, "../../herdr-app/mods/chat/recap-replies.js");
const mainSrcPath = resolve(here, "../../herdr-app/mods/chat/main.js");
const cardsSrcPath = resolve(here, "../../herdr-app/mods/chat/cards.js");
const timelineSrcPath = resolve(here, "../../herdr-app/mods/chat/timeline.js");
const composerSrcPath = resolve(here, "../../herdr-app/mods/chat/composer.js");
const shortcutsSrcPath = resolve(here, "../../herdr-app/mods/chat/shortcuts.js");
const storeSrcPath = resolve(here, "../../herdr-app/mods/chat/store.js");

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
  assert.deepEqual(withRecapReplies({ updates: { check: false }, display: { replyStyle: "clean" } }, false), {
    updates: { check: false },
    display: { replyStyle: "clean", recapReplies: false },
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
  assert.match(mainSrc, /this\.composer\.recapCard = Boolean\(recapShortcutsArmed && !this\.recapReplies\?\.sending\)/);
  assert.ok(
    mainSrc.indexOf("this.composer.recapCard = Boolean(") < mainSrc.indexOf("this.composer.view("),
    "composer.recapCard must be updated before composer.view() computes key_context()",
  );
  assert.match(mainSrc, /if \(hit === "miss"\) this\.composer\.typeText\(String\(n\)\);/);
  assert.match(mainSrc, /this\.recapReplies\?\.activeCard\(this\.recapFlags\(\)\)/);
  assert.match(mainSrc, /recapRepliesEnabled\(/);
  assert.match(mainSrc, /recapFooterMode\(/);
  assert.match(mainSrc, /this\.recapReplies\?\.footerView\(/);
  assert.match(mainSrc, /typeof parsed\?\.display\?\.recapReplies === "boolean" \? parsed\.display\.recapReplies : DEFAULT_RECAP_REPLIES/);
  assert.match(mainSrc, /normalizeRecapFooterMode\(parsed\?\.display\?\.recapFooter\)/);
  assert.match(mainSrc, /sendQuickReply\(/);
  assert.match(mainSrc, /prefillQuickReply\(/);
  assert.match(mainSrc, /what\.startsWith\("recap:"\)/);

  const cardsSrc = readFileSync(cardsSrcPath, "utf8");
  const timelineSrc = readFileSync(timelineSrcPath, "utf8");
  assert.match(cardsSrc, /if \(r\.kind === "recap"\) return c\.recapFooterEl \?\? null;/);
  assert.match(timelineSrc, /recap:\s*\d+/);
  assert.match(viewSrc, /recap-footer-compact/);
  assert.match(viewSrc, /recap-footer-card/);
  assert.match(viewSrc, /recap-footer-refresh/);
  assert.match(viewSrc, /recap-footer-dock-btn/);
  assert.match(viewSrc, /inapse-spaces\.recap-panel/);
});

test("recapFooter settings helpers and extractRecapBrief parse full recaps, git stats, wrap-up readiness, and early fallbacks", () => {
  assert.equal(DEFAULT_RECAP_FOOTER, "smart");
  assert.equal(FIRST_FACE_DEFAULT_RECAP_FOOTER, "smart");
  assert.equal(RECAP_FOOTER_SHARED, "herdr-chat.recap-footer");
  assert.equal(FIRST_FACE_RECAP_FOOTER_SHARED, RECAP_FOOTER_SHARED);
  assert.equal(RECAP_REFRESH_REQ_SHARED, "inapse-spaces.recap-refresh-req");

  assert.equal(normalizeRecapFooterMode(undefined), "smart");
  assert.equal(normalizeRecapFooterMode("invalid"), "smart");
  assert.equal(normalizeRecapFooterMode("compact"), "compact");
  assert.equal(recapFooterOf(null), "smart");
  assert.equal(recapFooterOf({ display: { recapFooter: "expanded" } }), "expanded");
  assert.equal(recapFooterOf({ display: { recapFooter: "bogus" } }), "smart");
  assert.deepEqual(withRecapFooter({ display: { recapReplies: true } }, "compact"), {
    display: { recapReplies: true, recapFooter: "compact" },
  });

  assert.equal(formatGitSummary({ branch: "main", ahead: 2, changed: 3 }), "main +2 · 3 changed");
  assert.deepEqual(formatGitDiff({ added: 42, deleted: 7 }), { added: 42, deleted: 7, text: "+42 −7" });

  const fullPayload = {
    tabs: [
      {
        terminal: "t9",
        recapAt: 1700000099000,
        fresh: true,
        busy: false,
        pending: false,
        model: "qwen3-coder:30b",
        git: { branch: "feat/recap", ahead: 1, changed: 2, added: 55, deleted: 12 },
        tasksDone: 3,
        tasksTotal: 4,
        askedPending: 1,
        recap: {
          title: "In-stream End-of-Turn Recap prototype",
          kind: "build",
          origin: "Prototype end-of-turn recap inside Chat view",
          goal: "Show a calm recap card when a turn finishes",
          done: ["Added footerView()", "Wired timeline synthetic row", "Added Smart density"],
          now: "Ready to run tests and install live.",
          needsYou: "Should we enable Smart mode by default?",
          next: "Run test suite and install into Herdr",
          wrapStatus: "commit",
          wrapUp: "2 files uncommitted on feat/recap",
        },
      },
    ],
  };

  const brief = extractRecapBrief(fullPayload, "t9");
  assert.ok(brief);
  assert.equal(brief.title, "In-stream End-of-Turn Recap prototype");
  assert.equal(brief.kind, "build");
  assert.equal(brief.hasModelRecap, true);
  assert.deepEqual(brief.done, ["Added footerView()", "Wired timeline synthetic row", "Added Smart density"]);
  assert.equal(brief.now, "Ready to run tests and install live.");
  assert.equal(brief.needsYou, "Should we enable Smart mode by default?");
  assert.equal(brief.gitText, "feat/recap +1 · 2 changed");
  assert.deepEqual(brief.gitDiff, { added: 55, deleted: 12, text: "+55 −12" });
  assert.equal(brief.wrapStatus, "commit");
  assert.equal(brief.tasksDone, 3);
  assert.equal(brief.tasksTotal, 4);
  assert.equal(brief.askedPending, 1);

  // Early-only fallback without model recap yet
  const earlyBrief = extractRecapBrief(
    {
      tabs: [
        {
          terminal: "t2",
          early: { title: "Fix crash on startup", kind: "fix", at: 5000 },
          first: "Why is startup crashing?",
        },
      ],
    },
    "t2",
  );
  assert.ok(earlyBrief);
  assert.equal(earlyBrief.title, "Fix crash on startup");
  assert.equal(earlyBrief.kind, "fix");
  assert.equal(earlyBrief.hasModelRecap, false);
  assert.equal(extractRecapBrief(fullPayload, "missing"), null);
});

test("seenSnapshotOf, computeRecapDelta, and resolveRecapFooterState implement Smart away-vs-live density, manual toggle, and single-surface reply embedding", () => {
  const prevBrief = {
    title: "Build recap card",
    done: ["Added settings"],
    now: "Working on footer.",
    needsYou: null,
    next: null,
    fresh: true,
    stale: false,
    hasModelRecap: true,
    busy: false,
  };
  const nextBrief = {
    ...prevBrief,
    done: ["Added settings", "Wired timeline row", "Added unit tests"],
    now: "Waiting for your go-ahead.",
    needsYou: "Install live now?",
  };
  const seen = seenSnapshotOf(prevBrief);
  assert.deepEqual(computeRecapDelta(nextBrief, null), { newCount: 0, newDone: new Set(), nowNew: false });
  const delta = computeRecapDelta(nextBrief, seen);
  assert.equal(delta.newCount, 2); // 2 new done items (does not double-count nowNew when newDone already exists)
  assert.equal(delta.newDone.has("Wired timeline row"), true);
  assert.equal(delta.newDone.has("Added settings"), false);
  assert.equal(delta.nowNew, true);
  const nowOnlyDelta = computeRecapDelta({ ...prevBrief, now: "Waiting on you now." }, seen);
  assert.equal(nowOnlyDelta.newCount, 1);
  assert.equal(nowOnlyDelta.nowNew, true);

  const replyCard = {
    terminal: "t9",
    recapAt: 1000,
    fresh: true,
    needsYou: "Install live now?",
    replies: ["Yes, install", "Hold off"],
  };
  const base = {
    mode: /** @type {"smart" | "expanded" | "compact" | "off"} */ ("smart"),
    brief: nextBrief,
    replyCard,
    working: false,
    sub: false,
    readOnly: false,
    userMovedOn: false,
    awayDuringTurn: false,
    openedIdle: false,
    plainMode: false,
    colW: 720,
    viewH: 640,
    newCount: 0,
    manualState: /** @type {"expanded" | "compact" | null} */ (null),
    updating: false,
  };

  // Hidden when off, working, subagent, readOnly, or userMovedOn
  assert.equal(resolveRecapFooterState({ ...base, mode: "off" }).visible, false);
  assert.equal(resolveRecapFooterState({ ...base, working: true }).visible, false);
  assert.equal(resolveRecapFooterState({ ...base, sub: true }).visible, false);
  assert.equal(resolveRecapFooterState({ ...base, readOnly: true }).visible, false);
  assert.equal(resolveRecapFooterState({ ...base, userMovedOn: true }).visible, false);

  // Smart mode: normal pane (watched finish live OR returning) -> expanded Briefing Card, embedding replies cleanly
  const live = resolveRecapFooterState(base);
  assert.deepEqual(live, { visible: true, layout: "expanded", embedsReplies: true, showNow: true, updating: false, isColdReentry: false });

  // Smart mode: away during turn -> expanded Briefing Card, embedding replies cleanly
  const away = resolveRecapFooterState({ ...base, awayDuringTurn: true });
  assert.equal(away.layout, "expanded");
  assert.equal(away.embedsReplies, true);
  assert.equal(away.showNow, true);

  // Smart mode: returned to idle tab (openedIdle) or new progress -> expanded
  assert.equal(resolveRecapFooterState({ ...base, openedIdle: true }).layout, "expanded");
  assert.equal(resolveRecapFooterState({ ...base, newCount: 2 }).layout, "expanded");

  // Smart mode: Clean replies or a narrow/short split pane compacts to 1 line (sticky bar handles replies)
  const clean = resolveRecapFooterState({ ...base, awayDuringTurn: true, plainMode: true });
  assert.equal(clean.layout, "compact");
  assert.equal(clean.embedsReplies, false);
  assert.equal(resolveRecapFooterState({ ...base, awayDuringTurn: true, colW: 360 }).layout, "compact");
  assert.equal(resolveRecapFooterState({ ...base, awayDuringTurn: true, viewH: 300 }).layout, "compact");

  // Explicit modes and manual toggle
  assert.equal(resolveRecapFooterState({ ...base, mode: "expanded" }).layout, "expanded");
  assert.equal(resolveRecapFooterState({ ...base, mode: "compact", awayDuringTurn: true }).layout, "compact");
  assert.equal(resolveRecapFooterState({ ...base, mode: "compact", manualState: "expanded" }).layout, "expanded");
  assert.equal(resolveRecapFooterState({ ...base, mode: "expanded", manualState: "compact" }).layout, "compact");

  // Deduplicates `now` when identical to embedded `needsYou`
  const sameNow = resolveRecapFooterState({
    ...base,
    awayDuringTurn: true,
    brief: { ...nextBrief, now: "Install live now?" },
  });
  assert.equal(sameNow.embedsReplies, true);
  assert.equal(sameNow.showNow, false);

  // Dismissed (`×`) hides footer completely; loadingReentry shows loading strip while brief is absent
  assert.equal(resolveRecapFooterState({ ...base, awayDuringTurn: true, dismissed: true }).visible, false);
  assert.deepEqual(
    resolveRecapFooterState({ ...base, brief: null, replyCard: null, loadingReentry: true }),
    { visible: true, layout: "loading", embedsReplies: false, showNow: false, updating: true, isColdReentry: true },
  );
  assert.equal(resolveRecapFooterState({ ...base, brief: null, replyCard: null, loadingReentry: true, dismissed: true }).visible, false);

  // Cold re-entry triggers (long away >= 30m, thawed, unsnoozed, unarchived, resumed) auto-expand in Smart mode
  const longAway = resolveRecapFooterState({ ...base, awayLong: true, reentryKind: "away" });
  assert.equal(longAway.layout, "expanded");
  assert.equal(longAway.isColdReentry, false);
  const thawed = resolveRecapFooterState({ ...base, reentryKind: "thawed" });
  assert.equal(thawed.layout, "expanded");
  assert.equal(thawed.isColdReentry, true);
  // Explicit Compact mode stays 1-line even on re-entry
  assert.equal(resolveRecapFooterState({ ...base, mode: "compact", reentryKind: "unarchived" }).layout, "compact");
});

test("cold re-entry parsing, stale-reply safety guard, snooze helper, and Ctrl+O activity auto-collapse", () => {
  const now = 1_800_000_000_000;
  const twelveDaysAgo = now - 12 * 86_400_000;
  const brief = extractRecapBrief(
    {
      space: "sp1",
      on: true,
      tabs: [
        {
          terminal: "t42",
          recapAt: twelveDaysAgo,
          at: twelveDaysAgo,
          fresh: true,
          current: true,
          git: { branch: "main", ahead: 0, behind: 0, changed: 1 },
          reentry: {
            kind: "unarchived",
            at: twelveDaysAgo,
            dossierId: "s-claude-abc123",
            looseEnds: ["Verify webhook retries", "Update docs"],
            decisionsCount: 3,
            wasBranch: "feat/billing",
          },
          recap: {
            title: "Billing webhook retry queue",
            kind: "build",
            now: "Paused before staging deploy.",
            needsYou: "Deploy to staging now?",
            replies: ["Yes, deploy", "Hold off"],
            done: ["Added retry queue"],
          },
        },
      ],
    },
    "t42",
  );
  assert.ok(brief);
  assert.equal(brief.fresh, false); // cold re-entry never arms instant-send replies
  assert.deepEqual(brief.branchDrift, { was: "feat/billing", now: "main" });
  assert.equal(brief.reentry?.dossierId, "s-claude-abc123");
  assert.deepEqual(brief.reentry?.looseEnds, ["Verify webhook retries", "Update docs"]);
  assert.equal(formatReentryBadge(brief.reentry, now), "Unarchived · 12d ago");
  assert.equal(formatReentryBadge({ kind: "thawed", at: now - 2 * 86_400_000 }, now), "Thawed · idle 2d");
  assert.equal(formatReentryBadge({ kind: "away", at: now - 3 * 3600_000 }, now), "Welcome back · 3h");
  assert.equal(isColdReentryBrief(brief, null), true);
  assert.equal(isColdReentryBrief({ reentry: null }, { kind: "resumed", at: now }), true);
  assert.equal(isColdReentryBrief({ reentry: null }, { kind: "thawed", at: now }), false);
  assert.equal(isColdReentryBrief({ reentry: null }, { kind: "unsnoozed", at: now }), false);
  assert.equal(isAgedOrReentryBrief(brief, null, now), true);
  assert.equal(
    isAgedOrReentryBrief({ recapAt: now - STALE_REPLY_AGE_MS - 1000, sessionAt: 0, at: 0, reentry: null }, null, now),
    true,
  );
  assert.equal(
    isAgedOrReentryBrief({ recapAt: now - 10_000, sessionAt: now - 10_000, at: now - 10_000, reentry: null }, null, now),
    false,
  );
  assert.equal(
    isAgedOrReentryBrief({ recapAt: now - 10_000, sessionAt: now - 10_000, at: now - 10_000, reentry: null }, { kind: "unsnoozed", at: now - 5_000 }, now),
    false,
  );
  // extractRecapReplyCard marks cold re-entry tabs non-fresh even if upstream passed fresh: true
  const reCard = extractRecapReplyCard(
    {
      tabs: [
        {
          terminal: "t42",
          recapAt: twelveDaysAgo,
          fresh: true,
          reentry: { kind: "unarchived", at: twelveDaysAgo },
          recap: { needsYou: "Deploy to staging now?", replies: ["Yes, deploy", "Hold off"] },
        },
      ],
    },
    "t42",
  );
  assert.equal(reCard?.fresh, false);
  assert.equal(effectiveReentryOf({ reentry: null }, { kind: "thawed", at: 123 })?.kind, "thawed");
  assert.equal(footerDismissKeyOf(brief, brief.reentry), `${twelveDaysAgo}:unarchived:${twelveDaysAgo}`);

  // visibleRecapReplyCard disarms completely on coldReentry/footerDismissed, while aged live sessions
  // keep clickable reply buttons with 1–4 keyboard shortcuts disarmed (matching the lower-bar Recap popup)
  const activeCard = { terminal: "t42", recapAt: now - 1000, fresh: true, needsYou: "Continue?", replies: ["Yes", "Hold off"] };
  const baseVis = {
    enabled: true,
    card: activeCard,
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
  const liveVis = visibleRecapReplyCard(baseVis);
  assert.ok(liveVis);
  assert.notEqual(liveVis.shortcuts, false);
  assert.deepEqual(resolveRecapDigitShortcut(liveVis, 1), { kind: "reply", index: 0, reply: "Yes" });
  const agedVis = visibleRecapReplyCard({ ...baseVis, shortcutsDisarmed: true });
  assert.ok(agedVis);
  assert.equal(agedVis.shortcuts, false);
  assert.deepEqual(resolveRecapDigitShortcut(agedVis, 1), { kind: "miss" });
  assert.equal(recapShortcutHint(2, { shortcuts: false }), "Click to reply · Shift+click edit · Esc dismiss");
  assert.equal(visibleRecapReplyCard({ ...baseVis, coldReentry: true }), null);
  assert.equal(visibleRecapReplyCard({ ...baseVis, footerDismissed: true }), null);

  // Snooze helper checks agent and space snooze entries
  const snooze = { agents: { t1: { until: now + 60_000, at: now - 5000 } }, spaces: { sp2: { until: null, at: now - 9000 } } };
  assert.deepEqual(isAgentOrSpaceSnoozed(snooze, "t1", "sp1", now), { snoozed: true, at: now - 5000 });
  assert.deepEqual(isAgentOrSpaceSnoozed(snooze, "t9", "sp2", now), { snoozed: true, at: now - 9000 });
  assert.deepEqual(isAgentOrSpaceSnoozed(snooze, "t9", "sp1", now), { snoozed: false, at: 0 });
  assert.equal(LONG_AWAY_MS, 30 * 60_000);
  assert.equal(FROZEN_IDLE_MS, 24 * 3600_000);

  // Ctrl+O activity auto-collapse state machine
  // 1. Turn finishes & Recap shows while Ctrl+O was open -> auto-collapses and remembers restoreOnWork
  const s1 = resolveActivityAutoCollapse({
    supportsActivity: true,
    working: false,
    recapVisible: true,
    activityOpen: true,
    pinnedForRecap: false,
    restoreOnWork: false,
  });
  assert.deepEqual(s1, { activityOpen: false, pinnedForRecap: false, restoreOnWork: true, changed: true });
  // 2. User clicks × to dismiss Recap -> activity stays collapsed (doesn't jump back open), restoreOnWork preserved
  const s2 = resolveActivityAutoCollapse({
    supportsActivity: true,
    working: false,
    recapVisible: false,
    activityOpen: false,
    pinnedForRecap: false,
    restoreOnWork: true,
  });
  assert.deepEqual(s2, { activityOpen: false, pinnedForRecap: false, restoreOnWork: true, changed: false });
  // 3. Next turn starts working -> auto-restores Ctrl+O activity drawer
  const s3 = resolveActivityAutoCollapse({
    supportsActivity: true,
    working: true,
    recapVisible: false,
    activityOpen: false,
    pinnedForRecap: false,
    restoreOnWork: true,
  });
  assert.deepEqual(s3, { activityOpen: true, pinnedForRecap: false, restoreOnWork: false, changed: true });
  // 4. User explicitly opens Ctrl+O while Recap is showing (pinnedForRecap: true) -> stays open!
  const s4 = resolveActivityAutoCollapse({
    supportsActivity: true,
    working: false,
    recapVisible: true,
    activityOpen: true,
    pinnedForRecap: true,
    restoreOnWork: false,
  });
  assert.deepEqual(s4, { activityOpen: true, pinnedForRecap: true, restoreOnWork: false, changed: false });
  // 5. User manually closed Ctrl+O while working (restoreOnWork: false) -> never auto-reopens
  const s5 = resolveActivityAutoCollapse({
    supportsActivity: true,
    working: true,
    recapVisible: false,
    activityOpen: false,
    pinnedForRecap: false,
    restoreOnWork: false,
  });
  assert.deepEqual(s5, { activityOpen: false, pinnedForRecap: false, restoreOnWork: false, changed: false });

  // Static wiring checks in recap-replies.js and main.js
  const viewSrc = readFileSync(viewSrcPath, "utf8");
  const mainSrc = readFileSync(mainSrcPath, "utf8");
  assert.match(viewSrc, /recap-footer-dismiss/);
  assert.match(viewSrc, /recap-footer-loading/);
  assert.match(viewSrc, /recap-footer-reentry/);
  assert.match(viewSrc, /recap-footer-loose/);
  assert.match(viewSrc, /recap-footer-branch-drift/);
  assert.match(viewSrc, /recap-footer-dossier-btn/);
  assert.match(viewSrc, /recap-footer-past-ask/);
  assert.match(mainSrc, /resolveActivityAutoCollapse\(/);
  assert.match(mainSrc, /resolvePlanAutoCollapse\(/);
  assert.match(mainSrc, /noteSessionSwitch\?\.\(/);
  assert.match(mainSrc, /noteFork\?\.\(/);

  // Plan checklist auto-collapse state machine (mirrors Ctrl+O, restoring on work only while unfinished)
  // 1. Finished plan (6/6 done) when Recap shows -> collapses to 1-line bar, does NOT re-expand on next turn
  const pDone = resolvePlanAutoCollapse({
    hasPlan: true,
    planFinished: true,
    working: false,
    recapVisible: true,
    planOpen: true,
    pinnedForRecap: false,
    restoreOnWork: false,
  });
  assert.deepEqual(pDone, { planOpen: false, pinnedForRecap: false, restoreOnWork: false, changed: true });
  assert.deepEqual(
    resolvePlanAutoCollapse({
      hasPlan: true,
      planFinished: true,
      working: true,
      recapVisible: false,
      planOpen: false,
      pinnedForRecap: false,
      restoreOnWork: false,
    }),
    { planOpen: false, pinnedForRecap: false, restoreOnWork: false, changed: false },
  );
  // 2. Unfinished plan (3/6) when Recap shows -> collapses to 1-line bar, stays collapsed on × dismiss, restores on next working turn
  const pMid = resolvePlanAutoCollapse({
    hasPlan: true,
    planFinished: false,
    working: false,
    recapVisible: true,
    planOpen: true,
    pinnedForRecap: false,
    restoreOnWork: false,
  });
  assert.deepEqual(pMid, { planOpen: false, pinnedForRecap: false, restoreOnWork: true, changed: true });
  assert.deepEqual(
    resolvePlanAutoCollapse({
      hasPlan: true,
      planFinished: false,
      working: false,
      recapVisible: false,
      planOpen: false,
      pinnedForRecap: false,
      restoreOnWork: true,
    }),
    { planOpen: false, pinnedForRecap: false, restoreOnWork: true, changed: false },
  );
  assert.deepEqual(
    resolvePlanAutoCollapse({
      hasPlan: true,
      planFinished: false,
      working: true,
      recapVisible: false,
      planOpen: false,
      pinnedForRecap: false,
      restoreOnWork: true,
    }),
    { planOpen: true, pinnedForRecap: false, restoreOnWork: false, changed: true },
  );
  // 3. Explicit click on plan strip while Recap is showing (pinnedForRecap: true) stays expanded
  assert.deepEqual(
    resolvePlanAutoCollapse({
      hasPlan: true,
      planFinished: true,
      working: false,
      recapVisible: true,
      planOpen: true,
      pinnedForRecap: true,
      restoreOnWork: false,
    }),
    { planOpen: true, pinnedForRecap: true, restoreOnWork: false, changed: false },
  );
});

test("captureUserBaseline / hasUserMovedOn ignore scroll-up older history prepends and front trims while detecting real new user turns", () => {
  const mkStore = (items: Array<{ id: string; kind: string }>, loaded = true) => {
    const store = {
      loaded,
      snapshots: loaded ? 1 : 0,
      liveUserSeq: 0,
      items: [...items],
      index: new Map(items.map((it, i) => [it.id, i])),
      prepend(older: Array<{ id: string; kind: string }>) {
        const known = new Set(this.items.map((it) => it.id));
        this.items = [...older.filter((it) => !known.has(it.id)), ...this.items];
        this.index = new Map(this.items.map((it, i) => [it.id, i]));
      },
      trim(dropCount: number) {
        this.items = this.items.slice(dropCount);
        this.index = new Map(this.items.map((it, i) => [it.id, i]));
      },
      patch(upsert: Array<{ id: string; kind: string }>) {
        for (const it of upsert) {
          const i = this.index.get(it.id);
          if (i === undefined) {
            this.index.set(it.id, this.items.length);
            this.items.push(it);
            if (it.kind === "user") this.liveUserSeq++;
          } else {
            this.items[i] = it;
          }
        }
      },
      snapshot(nextItems: Array<{ id: string; kind: string }>) {
        this.items = [...nextItems];
        this.index = new Map(this.items.map((it, i) => [it.id, i]));
        this.snapshots++;
        this.loaded = true;
      },
    };
    return store;
  };

  // 1. Scrolling up pages older history containing earlier user turns -> Recap + NEEDS YOU must NOT disappear
  const store = mkStore([
    { id: "u-3", kind: "user" },
    { id: "a-3", kind: "assistant" },
  ]);
  const base = captureUserBaseline(store);
  assert.equal(hasUserMovedOn(base, store, 0), false);
  store.prepend([
    { id: "u-1", kind: "user" },
    { id: "a-1", kind: "assistant" },
    { id: "u-2", kind: "user" },
    { id: "a-2", kind: "assistant" },
  ]);
  assert.equal(hasUserMovedOn(base, store, 0), false);

  // 2. Huge tool run where all prior user messages were trimmed before recap loaded, then scrolling up prepends them back
  const trimmedStore = mkStore([
    { id: "t-201", kind: "tool" },
    { id: "a-last", kind: "assistant" },
  ]);
  const trimmedBase = captureUserBaseline(trimmedStore);
  assert.equal(trimmedBase.lastUserId, null);
  trimmedStore.prepend([
    { id: "u-1", kind: "user" },
    { id: "t-1", kind: "tool" },
  ]);
  assert.equal(hasUserMovedOn(trimmedBase, trimmedStore, 0), false);

  // 3. Scrolling back down trims oldest items; updating an existing user or assistant item does not trigger,
  //    but a real new user message appended via patch DOES trigger even when total count is lower than before
  store.trim(3);
  assert.equal(hasUserMovedOn(base, store, 0), false);
  store.patch([{ id: "a-3", kind: "assistant" }]);
  store.patch([{ id: "u-3", kind: "user" }]);
  assert.equal(hasUserMovedOn(base, store, 0), false);
  assert.equal(hasUserMovedOn(base, store, 1), true); // inflight send hides immediately
  assert.equal(hasUserMovedOn(base, store, 0), false); // rejected send restores visibility
  store.patch([{ id: "u-4", kind: "user" }]);
  assert.equal(hasUserMovedOn(base, store, 0), true); // real new user turn hides recap

  // 4. Reconnect snapshot with identical tail stays visible; snapshot with a newer user message after tail hides recap
  const reconStore = mkStore([
    { id: "u-3", kind: "user" },
    { id: "a-3", kind: "assistant" },
  ]);
  const reconBase = captureUserBaseline(reconStore);
  reconStore.snapshot([
    { id: "u-2", kind: "user" },
    { id: "a-2", kind: "assistant" },
    { id: "u-3", kind: "user" },
    { id: "a-3", kind: "assistant" },
  ]);
  assert.equal(hasUserMovedOn(reconBase, reconStore, 0), false);
  reconStore.snapshot([
    { id: "u-3", kind: "user" },
    { id: "a-3", kind: "assistant" },
    { id: "u-4", kind: "user" },
  ]);
  assert.equal(hasUserMovedOn(reconBase, reconStore, 0), true);

  // 5. Cold-tab baseline captured before store.loaded does not false-trigger when initial snapshot arrives
  const coldStore = mkStore([], false);
  const coldBase = captureUserBaseline(coldStore);
  coldStore.snapshot([
    { id: "u-1", kind: "user" },
    { id: "a-1", kind: "assistant" },
  ]);
  assert.equal(hasUserMovedOn(coldBase, coldStore, 0), false);

  // 6. Static wiring checks across store.js, recap-replies.js, and main.js
  const storeSrc = readFileSync(storeSrcPath, "utf8");
  const viewSrc = readFileSync(viewSrcPath, "utf8");
  const mainSrc = readFileSync(mainSrcPath, "utf8");
  assert.match(storeSrc, /this\.liveUserSeq = 0/);
  assert.match(storeSrc, /if \(it\?\.kind === "user"\) this\.liveUserSeq\+\+/);
  assert.match(viewSrc, /captureUserBaseline\(/);
  assert.match(viewSrc, /hasUserMovedOn\(/);
  assert.match(viewSrc, /keepExisting/);
  assert.match(mainSrc, /clearOsc\(recapRowId\)/);
});

test("herdr-app/mods JS files have zero undeclared identifiers and renderChat avoids synchronous host FFI & hasActivity ReferenceError", () => {
  const modsRoot = resolve(here, "../../herdr-app/mods");
  const modFiles: string[] = [];
  for (const entry of readdirSync(modsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = join(modsRoot, entry.name);
    for (const f of readdirSync(dir)) {
      if (f.endsWith(".js")) modFiles.push(join(dir, f));
    }
  }
  assert.ok(modFiles.length > 0, "expected JS mod files");
  const program = ts.createProgram(modFiles, {
    allowJs: true,
    checkJs: true,
    noEmit: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    skipLibCheck: true,
  });
  const allowedGlobals = new Set([
    "localStorage",
    "TextDecoder",
    "TextEncoder",
    "AbortController",
    "URL",
    "console",
    "setTimeout",
    "clearTimeout",
  ]);
  const undeclared = ts
    .getPreEmitDiagnostics(program)
    .filter((d) => d.code === 2304 || d.code === 2552)
    .map((d) => {
      const msg = ts.flattenDiagnosticMessageText(d.messageText, " ");
      const m = /Cannot find name '([^']+)'/.exec(msg);
      if (m && allowedGlobals.has(m[1]!)) return null;
      const pos = d.file && d.start != null ? d.file.getLineAndCharacterOfPosition(d.start) : null;
      return `${d.file?.fileName ?? "?"}:${pos ? pos.line + 1 : 0} ${msg}`;
    })
    .filter(Boolean);
  assert.deepEqual(undeclared, [], `undeclared identifiers in herdr-app/mods JS:\n${undeclared.join("\n")}`);

  // Verify renderChat defines hasActivity before resolveActivityAutoCollapse, keeps retainedSessionSig
  // out of renderChat, caches barSwitch() layout walks outside render, and fast-bails linkSessionText.
  const mainSrc = readFileSync(mainSrcPath, "utf8");
  const renderStart = mainSrc.indexOf("\n  renderChat(cx) {");
  const renderEnd = mainSrc.indexOf("\n  // The terminal view's floating switch", renderStart);
  assert.ok(renderStart > 0 && renderEnd > renderStart, "located renderChat body");
  const renderBody = mainSrc.slice(renderStart, renderEnd);
  assert.match(renderBody, /const hasActivity = this\.supportsActivity\(\);/);
  assert.match(renderBody, /c\.activityOpen = hasActivity && this\.activityOpen;/);
  assert.doesNotMatch(renderBody, /this\.retainedSessionSig\(/);
  assert.match(renderBody, /estH:\s*recapEstH/);
  assert.match(mainSrc, /refreshBarSwitch\(/);
  assert.match(mainSrc, /cachedSessionIndex\(/);
  assert.match(mainSrc, /if \(this\.sharedChat \|\| !text \|\| !extractSessionTokens\(text\)\.length\) return text;/);
});
