// Pure state, parsing and visibility logic for Recap predefined-answer buttons above the herdr-chat composer.
// Kept free of Herdr/GPUI runtime imports so Node host unit tests (`tests/host/recap-replies.test.ts`) exercise it directly.

export const RECAP_HEADS_SHARED = "inapse-spaces.recap-heads";
export const RECAP_REPLIES_SHARED = "herdr-chat.recap-replies";
export const RECAP_FOOTER_SHARED = "herdr-chat.recap-footer";
export const RECAP_REFRESH_REQ_SHARED = "inapse-spaces.recap-refresh-req";
export const DEFAULT_RECAP_REPLIES = true;
export const DEFAULT_RECAP_FOOTER = "smart";
export const RECAP_FOOTER_MODES = ["smart", "expanded", "compact", "off"];
export const SPACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
export const MAX_RECAP_REPLIES = 4;
export const MAX_RECAP_DONE = 5;

/** Normalizes `display.recapFooter` to one of the four valid modes (defaults to `"smart"`). */
/** @param {any} raw @returns {"smart" | "expanded" | "compact" | "off"} */
export function normalizeRecapFooterMode(raw) {
  return RECAP_FOOTER_MODES.includes(raw) ? raw : DEFAULT_RECAP_FOOTER;
}

/** Work kind labels and theme token keys (mirroring Inapse Spaces' brief.js KINDS). */
export const RECAP_KINDS = {
  build: { word: "Building", colorKey: "ansi4" },
  fix: { word: "Fixing", colorKey: "ansi1" },
  test: { word: "Testing", colorKey: "ansi3" },
  review: { word: "Reviewing", colorKey: "ansi5" },
  research: { word: "Researching", colorKey: "ansi6" },
  plan: { word: "Planning", colorKey: "ansi3" },
  ship: { word: "Shipping", colorKey: "ansi2" },
  setup: { word: "Setting up", colorKey: "muted" },
};

/** Infers work kind from title/goal/origin when the tab only has free/early lines yet. */
/** @param {...(string | null | undefined)} texts @returns {keyof typeof RECAP_KINDS} */
export function guessRecapKind(...texts) {
  const s = texts.filter((x) => typeof x === "string" && x.trim()).join(" ").toLowerCase();
  if (!s) return "build";
  if (/\b(fix|bug|crash|error|broken|fail|regress|flaky|debug)\b/.test(s)) return "fix";
  if (/\b(test|spec|verify|qa|smoke|coverage|assert)\b/.test(s)) return "test";
  if (/\b(review|audit|critique|pr\b|diff|inspect)\b/.test(s)) return "review";
  if (/\b(research|investigat|compar|explor|analyz|understand|why\b|how\b)\b/.test(s)) return "research";
  if (/\b(plan|design|architect|roadmap|proposal|rfc|spec out)\b/.test(s)) return "plan";
  if (/\b(ship|release|deploy|publish|merge|package|tag)\b/.test(s)) return "ship";
  if (/\b(setup|config|install|dotfile|keybind|hook|env|setup|migrat)\b/.test(s)) return "setup";
  return "build";
}

/** Concise git status summary from `tab.git`, or `null` when absent. */
/** @param {any} git */
export function formatGitSummary(git) {
  if (!git || typeof git !== "object") return null;
  const parts = [];
  if (typeof git.branch === "string" && git.branch.trim()) parts.push(git.branch.trim());
  if (typeof git.ahead === "number" && git.ahead > 0) parts.push(`+${Math.trunc(git.ahead)}`);
  if (typeof git.behind === "number" && git.behind > 0) parts.push(`−${Math.trunc(git.behind)}`);
  const tail = git.changed
    ? ` · ${git.changed} changed`
    : git.noUpstream && !git.ahead
      ? " · unpushed"
      : "";
  const out = parts.join(" ") + tail;
  return out || null;
}

/** Optional diff line counts (`+added`, `−deleted`) from `tab.git`, or `null`. */
/** @param {any} git */
export function formatGitDiff(git) {
  const added = typeof git?.added === "number" && git.added > 0 ? Math.trunc(git.added) : 0;
  const deleted = typeof git?.deleted === "number" && git.deleted > 0 ? Math.trunc(git.deleted) : 0;
  if (!added && !deleted) return null;
  const parts = [];
  if (added) parts.push(`+${added}`);
  if (deleted) parts.push(`−${deleted}`);
  return { added, deleted, text: parts.join(" ") };
}

/** Human-readable relative age (`just now`, `2m ago`, `1h ago`). */
/** @param {number} at @param {number} [now] */
export function formatRecapAge(at, now = Date.now()) {
  if (!Number.isFinite(at) || at <= 0) return "";
  const sec = Math.max(0, Math.round((now - at) / 1000));
  if (sec < 45) return "just now";
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.round(hr / 24)}d ago`;
}

/**
 * Shell snippet run via `exec("/bin/sh", ["-c", READ_RECAP_SCRIPT, "sh", bareSpace], machine ? { on: machine } : {})`.
 * Resolves `agentctl` from `<HERDR_APP_HOME>/mods/inapse-spaces/config.json`, `~/.local/bin/agentctl`, or `PATH`,
 * and prints `agentctl recap list --space <bareSpace> --json` without logging or writing shared state.
 */
export const READ_RECAP_SCRIPT = [
  'space=$1',
  'app_home="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"',
  'cfg="$app_home/mods/inapse-spaces/config.json"',
  'ctl=""',
  'if [ -f "$cfg" ]; then',
  '  ctl=$(sed -nE \'s/.*"agentctl"[[:space:]]*:[[:space:]]*"([^"]+)".*/\\1/p\' "$cfg" | head -n 1)',
  'fi',
  'if [ -z "$ctl" ] || [ ! -x "$ctl" ]; then',
  '  if [ -x "$HOME/.local/bin/agentctl" ]; then ctl="$HOME/.local/bin/agentctl"',
  '  elif command -v agentctl >/dev/null 2>&1; then ctl="agentctl"',
  '  else exit 3; fi',
  'fi',
  'exec "$ctl" recap list --space "$space" --json',
].join("\n");

/**
 * Extracts the Recap quick-answer card payload for `bareTerminal` from `agentctl recap list --json`,
 * or returns `null` when the tab has no question or no predefined answers.
 * @param {any} listPayload
 * @param {string | null | undefined} bareTerminal
 */
export function extractRecapReplyCard(listPayload, bareTerminal) {
  if (!bareTerminal || !listPayload || typeof listPayload !== "object" || !Array.isArray(listPayload.tabs)) {
    return null;
  }
  const tab = listPayload.tabs.find((/** @type {any} */ x) => x && typeof x === "object" && x.terminal === bareTerminal);
  if (!tab || !tab.recap || typeof tab.recap !== "object") return null;
  const needsYou = typeof tab.recap.needsYou === "string" ? tab.recap.needsYou.trim() : "";
  if (!needsYou) return null;
  const rawReplies = Array.isArray(tab.recap.replies) ? tab.recap.replies : [];
  /** @type {string[]} */
  const replies = [];
  for (const item of rawReplies) {
    if (typeof item !== "string") continue;
    const cleaned = item.replace(/\s+/g, " ").trim();
    if (!cleaned || cleaned.length > 80 || /^[!/]/.test(cleaned)) continue;
    if (replies.some((r) => r.toLowerCase() === cleaned.toLowerCase())) continue;
    replies.push(cleaned);
    if (replies.length === MAX_RECAP_REPLIES) break;
  }
  if (replies.length === 0) return null;
  const recapAt = typeof tab.recapAt === "number" && Number.isFinite(tab.recapAt) ? tab.recapAt : 0;
  if (recapAt <= 0) return null;
  return {
    terminal: bareTerminal,
    recapAt,
    fresh: tab.fresh === true,
    needsYou: needsYou.slice(0, 320),
    replies,
  };
}

/**
 * Extracts the full structured End-of-Turn Recap Briefing for `bareTerminal` from `agentctl recap list --json`,
 * or `null` when the tab has no title or model recap yet. Never logs or leaks raw secrets.
 * @param {any} listPayload
 * @param {string | null | undefined} bareTerminal
 */
export function extractRecapBrief(listPayload, bareTerminal) {
  if (!bareTerminal || !listPayload || typeof listPayload !== "object" || !Array.isArray(listPayload.tabs)) {
    return null;
  }
  const tab = listPayload.tabs.find((/** @type {any} */ x) => x && typeof x === "object" && x.terminal === bareTerminal);
  if (!tab) return null;
  const r = tab.recap && typeof tab.recap === "object" ? tab.recap : null;
  const e = r ? null : (tab.early && typeof tab.early === "object" ? tab.early : null);
  const cut = (/** @type {any} */ s, n = 420) => {
    if (typeof s !== "string") return null;
    const t = s.replace(/\s+/g, " ").trim();
    if (!t) return null;
    return t.length > n ? `${t.slice(0, n - 1)}…` : t;
  };
  const title = cut(r?.title || e?.title || tab.title, 120);
  if (!title) return null;

  const needsYou = cut(r?.needsYou, 320);
  const rawReplies = needsYou && Array.isArray(r?.replies) ? r.replies : [];
  /** @type {string[]} */
  const replies = [];
  for (const item of rawReplies) {
    if (typeof item !== "string") continue;
    const cleaned = item.replace(/\s+/g, " ").trim();
    if (!cleaned || cleaned.length > 80 || /^[!/]/.test(cleaned)) continue;
    if (replies.some((x) => x.toLowerCase() === cleaned.toLowerCase())) continue;
    replies.push(cleaned);
    if (replies.length === MAX_RECAP_REPLIES) break;
  }

  const done = (Array.isArray(r?.done) ? r.done : [])
    .map((/** @type {any} */ d) => cut(d, 220))
    .filter(Boolean)
    .slice(0, MAX_RECAP_DONE);

  const origin = cut(r?.origin, 180);
  const began = cut(tab.first, 200);
  const now = cut(r?.now, 360);
  const next = cut(r?.next, 260);
  const goal = cut(r?.goal, 260);
  const wrapStatus = typeof r?.wrapStatus === "string" ? r.wrapStatus.trim() : "";
  const wrapUp = cut(r?.wrapUp, 180);

  const rawKind = typeof r?.kind === "string" && r.kind in RECAP_KINDS
    ? r.kind
    : (typeof e?.kind === "string" && e.kind in RECAP_KINDS ? e.kind : "");
  const kind = /** @type {keyof typeof RECAP_KINDS} */ (rawKind || guessRecapKind(title, goal, origin, began));

  const recapAt = typeof tab.recapAt === "number" && Number.isFinite(tab.recapAt) ? tab.recapAt : 0;
  const earlyAt = typeof e?.at === "number" && Number.isFinite(e.at) ? e.at : 0;
  const at = recapAt || earlyAt || (typeof tab.at === "number" && Number.isFinite(tab.at) ? tab.at : 0);
  const stale = tab.current === false || (tab.current !== true && replies.length > 0 && tab.fresh === false);
  const tasksTotal = typeof tab.tasksTotal === "number" && tab.tasksTotal > 0 ? Math.trunc(tab.tasksTotal) : 0;
  const tasksDone = tasksTotal > 0 && typeof tab.tasksDone === "number"
    ? Math.max(0, Math.min(tasksTotal, Math.trunc(tab.tasksDone)))
    : 0;

  return {
    terminal: bareTerminal,
    hasModelRecap: Boolean(r && recapAt > 0),
    early: Boolean(e),
    recapAt,
    at,
    fresh: tab.fresh === true,
    current: tab.current === true,
    stale,
    pending: tab.pending === true,
    busy: tab.busy === true,
    kind,
    title,
    origin,
    began,
    now,
    needsYou,
    next,
    done,
    goal,
    wrapStatus,
    wrapUp,
    replies,
    git: tab.git && typeof tab.git === "object" ? tab.git : null,
    gitText: formatGitSummary(tab.git),
    gitDiff: formatGitDiff(tab.git),
    tasksDone,
    tasksTotal,
    askedPending: typeof tab.askedPending === "number" && tab.askedPending > 0 ? Math.trunc(tab.askedPending) : 0,
    model: r && typeof tab.model === "string" && tab.model.trim() ? tab.model.trim() : null,
    ms: typeof tab.ms === "number" && Number.isFinite(tab.ms) ? tab.ms : 0,
    error: cut(tab.error, 200),
  };
}

/** Captures a lightweight snapshot of `brief` when focus leaves a chat pane (for "N new" badges on return). */
/** @param {ReturnType<typeof extractRecapBrief>} brief */
export function seenSnapshotOf(brief) {
  if (!brief) return null;
  return {
    recapAt: brief.recapAt,
    now: brief.now ?? "",
    done: Array.isArray(brief.done) ? [...brief.done] : [],
  };
}

/** Computes how many `done` / `now` lines arrived since `seen` (when the user last left the chat pane). */
/** @param {ReturnType<typeof extractRecapBrief>} brief @param {ReturnType<typeof seenSnapshotOf>} seen */
export function computeRecapDelta(brief, seen) {
  /** @type {Set<string>} */
  const newDone = new Set();
  if (!brief || !seen) return { nowNew: false, newDone, newCount: 0 };
  const prevDone = new Set(seen.done ?? []);
  for (const d of brief.done ?? []) {
    if (!prevDone.has(d)) newDone.add(d);
  }
  const nowNew = Boolean(brief.now && seen.now && brief.now !== seen.now);
  const newCount = newDone.size + (nowNew && newDone.size === 0 ? 1 : 0);
  return { nowNew, newDone, newCount };
}

/**
 * Resolves whether and how the in-stream End-of-Turn Recap Card should render at the bottom of an idle Chat View.
 * Smart density defaults:
 * - Narrow/short split panes (`colW < 420` or `viewH < 340`) -> compact 1-line bar (click to expand).
 * - Plain mode -> compact 1-line bar (avoids repeating the plain-English reply directly above).
 * - Returning to an idle tab (`awayDuringTurn`, `openedIdle`, or `newCount > 0`) -> expanded Briefing Card.
 * - Watched turn settle live -> compact 1-line bar (click to expand).
 * @param {{
 *   mode?: string,
 *   brief: ReturnType<typeof extractRecapBrief>,
 *   replyCard: ReturnType<typeof extractRecapReplyCard>,
 *   working: boolean,
 *   sub: boolean,
 *   readOnly: boolean,
 *   userMovedOn: boolean,
 *   awayDuringTurn: boolean,
 *   openedIdle: boolean,
 *   plainMode: boolean,
 *   colW: number,
 *   viewH: number,
 *   newCount: number,
 *   manualState: "expanded" | "compact" | null,
 *   updating: boolean,
 * }} opts
 */
export function resolveRecapFooterState(opts) {
  const mode = normalizeRecapFooterMode(opts.mode);
  const hidden = { visible: false, layout: /** @type {"compact" | "expanded"} */ ("compact"), embedsReplies: false, showNow: false, updating: false };
  if (mode === "off" || opts.working || opts.sub || opts.readOnly || opts.userMovedOn || !opts.brief) {
    return hidden;
  }
  // Only render once there is real briefing substance (a model recap, or free lines with now/done/git/needsYou).
  const b = opts.brief;
  if (!b.hasModelRecap && !b.now && !b.done?.length && !b.needsYou && !b.gitText) {
    return hidden;
  }

  /** @type {"expanded" | "compact"} */
  let layout;
  if (opts.manualState === "expanded" || opts.manualState === "compact") {
    layout = opts.manualState;
  } else if (mode === "expanded") {
    layout = "expanded";
  } else if (mode === "compact") {
    layout = "compact";
  } else {
    // Smart adaptive density
    const tightPane = (opts.colW > 0 && opts.colW < 420) || (opts.viewH > 0 && opts.viewH < 340);
    if (tightPane) layout = "compact";
    else if (opts.plainMode) layout = "compact";
    else if (opts.awayDuringTurn || opts.openedIdle || opts.newCount > 0) layout = "expanded";
    else layout = "compact";
  }

  const embedsReplies = Boolean(layout === "expanded" && opts.replyCard);
  const norm = (/** @type {string | null | undefined} */ s) =>
    typeof s === "string" ? s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim() : "";
  const shownNeeds = embedsReplies ? opts.replyCard?.needsYou : (b.needsYou && b.fresh && !b.stale ? b.needsYou : null);
  const nowRepeatsNeeds = Boolean(b.now && shownNeeds && norm(b.now) === norm(shownNeeds));
  const showNow = Boolean(
    b.now && !nowRepeatsNeeds && (!opts.plainMode || opts.manualState === "expanded" || (!b.done?.length && !b.gitDiff && !b.wrapUp)),
  );
  return {
    visible: true,
    layout,
    embedsReplies,
    showNow,
    updating: Boolean(opts.updating),
  };
}

/**
 * Decides whether `RecapReplies` should spawn a read of `agentctl recap list` for the current chat target.
 * Deduplicates by `(space, addr, stamp|settledTurns, seqWhenReplies)` so renders never loop.
 * @param {{
 *   enabled?: boolean,
 *   addr: string | null,
 *   space: string | null,
 *   bareSpace: string | null,
 *   stamp: number | null,
 *   seq: number,
 *   working: boolean,
 *   hasInapseHeads: boolean,
 *   settledTurns: number,
 *   loaded: { addr: string | null, space: string | null, stamp: number | null, seq: number, settledTurns: number, hasReplies: boolean } | null,
 *   reading: boolean,
 *   triedKey: string | null,
 * }} opts
 */
export function shouldFetchRecapReplies(opts) {
  const {
    enabled = DEFAULT_RECAP_REPLIES,
    addr,
    space,
    bareSpace,
    stamp,
    seq,
    working,
    hasInapseHeads,
    settledTurns,
    loaded,
    reading,
    triedKey,
  } = opts;
  if (!enabled || reading || working || !addr || !space || !bareSpace || !SPACE_ID_RE.test(bareSpace)) {
    return { fetch: false, key: null };
  }
  if (hasInapseHeads) {
    if (typeof stamp !== "number" || stamp <= 0) return { fetch: false, key: null };
    const sameTarget = Boolean(loaded && loaded.addr === addr && loaded.space === space);
    const hasReplies = Boolean(sameTarget && loaded?.hasReplies);
    if (sameTarget && loaded?.stamp === stamp && (!hasReplies || loaded?.seq === seq)) {
      return { fetch: false, key: null };
    }
    const key = `${space}|${addr}|s:${stamp}${hasReplies ? `|q:${seq}` : ""}`;
    if (key === triedKey) return { fetch: false, key: null };
    return { fetch: true, key };
  }
  // Fallback when `inapse-spaces.recap-heads` is absent: read once on initial load and once after each settled turn.
  const sameTarget = Boolean(loaded && loaded.addr === addr && loaded.space === space);
  if (sameTarget && loaded?.settledTurns === settledTurns && (!loaded?.hasReplies || loaded?.seq === seq)) {
    return { fetch: false, key: null };
  }
  const key = `${space}|${addr}|t:${settledTurns}|q:${seq}`;
  if (key === triedKey) return { fetch: false, key: null };
  return { fetch: true, key };
}

/**
 * Returns `card` when all safety and UI guards allow showing the Recap quick-answer bar above the composer, else `null`.
 * @param {{
 *   enabled?: boolean,
 *   card: { terminal: string, recapAt: number, fresh: boolean, needsYou: string, replies: string[] } | null,
 *   working: boolean,
 *   hasDialog: boolean,
 *   hasSharedApproval: boolean,
 *   hasQuotaCard: boolean,
 *   hasRunAsk: boolean,
 *   readOnly: boolean,
 *   sub: boolean,
 *   agentBlocked: boolean,
 *   dismissedAt: number | null,
 *   sentAt: number | null,
 *   userMovedOn: boolean,
 * }} state
 */
export function visibleRecapReplyCard(state) {
  const {
    enabled = DEFAULT_RECAP_REPLIES,
    card,
    working,
    hasDialog,
    hasSharedApproval,
    hasQuotaCard,
    hasRunAsk,
    readOnly,
    sub,
    agentBlocked,
    dismissedAt,
    sentAt,
    userMovedOn,
  } = state;
  if (!enabled) return null;
  if (!card || !card.fresh || !card.needsYou || !Array.isArray(card.replies) || card.replies.length === 0) return null;
  if (working || hasDialog || hasSharedApproval || hasQuotaCard || hasRunAsk || readOnly || sub || agentBlocked) return null;
  if (userMovedOn) return null;
  if (dismissedAt === card.recapAt || sentAt === card.recapAt) return null;
  return card;
}

/**
 * Merges a chosen predefined reply into the composer's current draft text for editing before sending.
 * @param {string | null | undefined} existingDraft
 * @param {string} reply
 */
export function mergeReplyIntoDraft(existingDraft, reply) {
  const cur = String(existingDraft ?? "");
  if (!cur.trim()) return reply;
  return `${cur.trimEnd()} ${reply}`;
}

/**
 * Resolves a 1-based numeric shortcut (`1`–`MAX_RECAP_REPLIES`) against an active Recap quick-answer card.
 * Returns `"busy"` while a reply send is already in flight, `"miss"` when out of range or unavailable,
 * or `{ kind: "reply", index, reply }` when matched.
 * @param {{ replies?: string[] } | null | undefined} card
 * @param {number} digit
 * @param {{ busy?: boolean }} [opts]
 */
export function resolveRecapDigitShortcut(card, digit, { busy = false } = {}) {
  if (!card || !Array.isArray(card.replies) || !Number.isInteger(digit)) return { kind: "miss" };
  const limit = Math.min(card.replies.length, MAX_RECAP_REPLIES);
  if (digit < 1 || digit > limit) return { kind: "miss" };
  if (busy) return { kind: "busy" };
  const reply = card.replies[digit - 1];
  if (typeof reply !== "string" || !reply) return { kind: "miss" };
  return { kind: "reply", index: digit - 1, reply };
}

/**
 * Compact keyboard shortcut hint shown beneath the Recap quick-answer chips (matching DialogCard's footer style).
 * @param {number} count
 */
export function recapShortcutHint(count) {
  const n = Math.min(Math.max(0, Math.floor(Number(count) || 0)), MAX_RECAP_REPLIES);
  if (n <= 0) return "";
  const range = n === 1 ? "1 reply" : `1–${n} reply`;
  return `${range} · Shift+click edit · Esc dismiss (with the composer empty)`;
}
