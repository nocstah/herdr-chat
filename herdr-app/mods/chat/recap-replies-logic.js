// Pure state, parsing and visibility logic for Recap predefined-answer buttons above the herdr-chat composer.
// Kept free of Herdr/GPUI runtime imports so Node host unit tests (`tests/host/recap-replies.test.ts`) exercise it directly.

export const RECAP_HEADS_SHARED = "inapse-spaces.recap-heads";
export const RECAP_REPLIES_SHARED = "herdr-chat.recap-replies";
export const RECAP_FOOTER_SHARED = "herdr-chat.recap-footer";
export const RECAP_REFRESH_REQ_SHARED = "inapse-spaces.recap-refresh-req";
export const PADDOCK_AGENT_CHANGED_SHARED = "paddock.agentChanged";
export const SNOOZE_SHARED = "inapse.snooze";
export const DEFAULT_RECAP_REPLIES = true;
export const DEFAULT_RECAP_FOOTER = "smart";
export const RECAP_FOOTER_MODES = ["smart", "expanded", "compact", "off"];
export const SPACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
export const MAX_RECAP_REPLIES = 4;
export const MAX_RECAP_DONE = 5;
export const LONG_AWAY_MS = 30 * 60_000;
export const FROZEN_IDLE_MS = 24 * 3600_000;
export const STALE_REPLY_AGE_MS = 6 * 3600_000;
export const REENTRY_LOADING_TIMEOUT_MS = 25_000;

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

/** Compact duration without "ago" (`30m`, `3h`, `2d`), used inside re-entry chips (`Thawed · idle 2d`, `Welcome back · 3h`). */
/** @param {number} at @param {number} [now] */
export function formatCompactElapsed(at, now = Date.now()) {
  if (!Number.isFinite(at) || at <= 0) return "";
  const sec = Math.max(0, Math.round((now - at) / 1000));
  if (sec < 60) return "";
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr}h`;
  return `${Math.round(hr / 24)}d`;
}

const REENTRY_BADGE_WORDS = {
  unarchived: "Unarchived",
  resumed: "Resumed",
  restored: "Restored",
  wrapup: "Wrapped up",
  thawed: "Thawed",
  unsnoozed: "Unsnoozed",
  away: "Welcome back",
};

/**
 * Merges backend `brief.reentry` (unarchived / dossier / resumed / restored) with client-side
 * re-entry signals (`thawed`, `unsnoozed`, `away`, `resumed`). Backend provenance wins when present.
 * @param {any} brief
 * @param {{ kind?: string, at?: number } | null | undefined} clientReentry
 */
export function effectiveReentryOf(brief, clientReentry = null) {
  if (brief?.reentry && typeof brief.reentry.kind === "string" && brief.reentry.kind) {
    return brief.reentry;
  }
  if (clientReentry && typeof clientReentry.kind === "string" && clientReentry.kind) {
    return {
      kind: clientReentry.kind,
      at: typeof clientReentry.at === "number" && Number.isFinite(clientReentry.at) ? clientReentry.at : 0,
      dossierId: null,
      looseEnds: [],
      decisionsCount: 0,
      wasBranch: null,
    };
  }
  return null;
}

/** Formats the calm context badge for a cold re-entry card (`Unarchived · 12d ago`, `Thawed · idle 2d`, `Welcome back · 3h`). */
/** @param {{ kind?: string, at?: number } | null | undefined} reentry @param {number} [now] */
export function formatReentryBadge(reentry, now = Date.now()) {
  if (!reentry || typeof reentry.kind !== "string") return null;
  const word = REENTRY_BADGE_WORDS[/** @type {keyof typeof REENTRY_BADGE_WORDS} */ (reentry.kind)];
  if (!word) return null;
  const at = typeof reentry.at === "number" && Number.isFinite(reentry.at) && reentry.at > 0 ? reentry.at : 0;
  if (!at || now - at < 60_000) return word;
  if (reentry.kind === "thawed") {
    const dur = formatCompactElapsed(at, now);
    return dur ? `${word} · idle ${dur}` : word;
  }
  if (reentry.kind === "away") {
    const dur = formatCompactElapsed(at, now);
    return dur ? `${word} · ${dur}` : word;
  }
  const age = formatRecapAge(at, now);
  return age && age !== "just now" ? `${word} · ${age}` : word;
}

/**
 * True when `brief` is a cold re-entry (unarchived, resumed, restored, wrapup — or in-place `/resume` hydrating),
 * where past questions render calmly as read-only `ASKED` text with no reply buttons (matching `inapse-spaces` `brief.js`).
 */
/** @param {any} brief @param {{ kind?: string, at?: number } | null | undefined} [clientReentry] */
export function isColdReentryBrief(brief, clientReentry = null) {
  if (brief?.reentry) return true;
  if (clientReentry?.kind === "resumed") return true;
  return false;
}

/**
 * True when `brief` is a cold re-entry, thawed (24h+ idle), or aged past `STALE_REPLY_AGE_MS`,
 * so `1`–`4` instant-send keyboard shortcuts stay disarmed (clickable buttons still show on live fresh turns).
 */
/** @param {any} brief @param {{ kind?: string, at?: number } | null | undefined} [clientReentry] @param {number} [now] */
export function isAgedOrReentryBrief(brief, clientReentry = null, now = Date.now()) {
  if (!brief) return false;
  if (isColdReentryBrief(brief, clientReentry)) return true;
  if (clientReentry?.kind === "thawed") return true;
  const refAt = brief.sessionAt > 0 ? brief.sessionAt : (brief.recapAt > 0 ? brief.recapAt : brief.at);
  if (typeof refAt === "number" && Number.isFinite(refAt) && refAt > 0 && now - refAt > STALE_REPLY_AGE_MS) {
    return true;
  }
  return false;
}

/** Stable dismissal key for the current recap footer (survives short tab switches; resets on new turn or fresh thaw/re-entry). */
/** @param {any} brief @param {{ kind?: string, at?: number } | null | undefined} [reentry] */
export function footerDismissKeyOf(brief, reentry = null) {
  const stamp = brief?.recapAt || brief?.at || 0;
  const rk = reentry?.kind || "";
  const ra = reentry?.at || 0;
  return `${stamp}:${rk}:${ra}`;
}

/** Pure check against `shared("inapse.snooze")` for whether `addr` or its `space` is actively snoozed at `now`. */
/** @param {any} snoozeRaw @param {string | null | undefined} addr @param {string | null | undefined} space @param {number} [now] */
export function isAgentOrSpaceSnoozed(snoozeRaw, addr, space, now = Date.now()) {
  if (!snoozeRaw || typeof snoozeRaw !== "object" || Array.isArray(snoozeRaw)) return { snoozed: false, at: 0 };
  const active = (entry) => Boolean(entry && typeof entry === "object" && (entry.until === null || (typeof entry.until === "number" && entry.until > now)));
  const aEntry = addr && snoozeRaw.agents && typeof snoozeRaw.agents === "object" ? snoozeRaw.agents[addr] : null;
  if (active(aEntry)) return { snoozed: true, at: Number(aEntry.at) || 0 };
  const sEntry = space && snoozeRaw.spaces && typeof snoozeRaw.spaces === "object" ? snoozeRaw.spaces[space] : null;
  if (active(sEntry)) return { snoozed: true, at: Number(sEntry.at) || 0 };
  return { snoozed: false, at: 0 };
}

/**
 * Coordinates `Ctrl+O` (`activityOpen`) with the in-stream End-of-Turn Recap card so small screens
 * never stack both an expanded activity drawer and a Recap card at the bottom simultaneously:
 * - While idle with Recap visible: auto-collapse `activityOpen` unless the user explicitly opened `Ctrl+O` while Recap was showing.
 * - When a new turn begins (`working === true`): restore `activityOpen` only if it was auto-collapsed for Recap.
 * @param {{ supportsActivity: boolean, working: boolean, recapVisible: boolean, activityOpen: boolean, pinnedForRecap: boolean, restoreOnWork: boolean }} state
 */
export function resolveActivityAutoCollapse({
  supportsActivity,
  working,
  recapVisible,
  activityOpen,
  pinnedForRecap,
  restoreOnWork,
}) {
  if (!supportsActivity) {
    return { activityOpen, pinnedForRecap, restoreOnWork, changed: false };
  }
  if (working) {
    const nextOpen = !activityOpen && restoreOnWork ? true : activityOpen;
    const changed = nextOpen !== activityOpen || pinnedForRecap !== false || restoreOnWork !== false;
    return {
      activityOpen: nextOpen,
      pinnedForRecap: false,
      restoreOnWork: false,
      changed,
    };
  }
  if (recapVisible && activityOpen && !pinnedForRecap) {
    return {
      activityOpen: false,
      pinnedForRecap: false,
      restoreOnWork: true,
      changed: true,
    };
  }
  if (!recapVisible && pinnedForRecap) {
    return {
      activityOpen,
      pinnedForRecap: false,
      restoreOnWork,
      changed: true,
    };
  }
  return { activityOpen, pinnedForRecap, restoreOnWork, changed: false };
}

/**
 * Coordinates the plan checklist (`planOpen`) with the in-stream End-of-Turn Recap card:
 * - While idle with Recap visible: auto-collapse `planOpen` (to its 1-line progress bar) unless the user
 *   explicitly clicked the plan strip to expand it while Recap was showing.
 * - When a new turn begins (`working === true`): restore `planOpen` only if it was auto-collapsed for Recap
 *   and the plan still has unfinished steps (`!planFinished`); finished plans stay collapsed as 1-line `N/N done`.
 * - Dismissing Recap with `×` while still idle keeps the plan collapsed so cleared space stays uncluttered.
 * @param {{ hasPlan: boolean, planFinished: boolean, working: boolean, recapVisible: boolean, planOpen: boolean, pinnedForRecap: boolean, restoreOnWork: boolean }} state
 */
export function resolvePlanAutoCollapse({
  hasPlan,
  planFinished,
  working,
  recapVisible,
  planOpen,
  pinnedForRecap,
  restoreOnWork,
}) {
  if (!hasPlan) {
    const changed = Boolean(pinnedForRecap || restoreOnWork);
    return { planOpen, pinnedForRecap: false, restoreOnWork: false, changed };
  }
  if (working) {
    const nextOpen = !planOpen && restoreOnWork && !planFinished ? true : planOpen;
    const changed = nextOpen !== planOpen || pinnedForRecap !== false || restoreOnWork !== false;
    return {
      planOpen: nextOpen,
      pinnedForRecap: false,
      restoreOnWork: false,
      changed,
    };
  }
  if (recapVisible && planOpen && !pinnedForRecap) {
    return {
      planOpen: false,
      pinnedForRecap: false,
      restoreOnWork: !planFinished,
      changed: true,
    };
  }
  if (!recapVisible && pinnedForRecap) {
    return {
      planOpen,
      pinnedForRecap: false,
      restoreOnWork,
      changed: true,
    };
  }
  return { planOpen, pinnedForRecap, restoreOnWork, changed: false };
}

/**
 * Captures a stable baseline of the latest live user turn when a Recap loads so `hasUserMovedOn`
 * detects genuine new user messages (local sends, live `patch` appends, or post-reconnect `snapshot`
 * additions) without false-triggering when scrolling up prepends older history (`store.prepend`) or
 * when `store.trim` drops old items from the front.
 * @param {any} store
 */
export function captureUserBaseline(store) {
  const items = Array.isArray(store?.items) ? store.items : [];
  const tailId = items.length > 0 && items[items.length - 1]?.id != null ? items[items.length - 1].id : null;
  let lastUserId = null;
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i]?.kind === "user" && items[i]?.id != null) {
      lastUserId = items[i].id;
      break;
    }
  }
  return {
    loaded: Boolean(store?.loaded),
    liveUserSeq: Number(store?.liveUserSeq) || 0,
    snapshots: Number(store?.snapshots) || 0,
    tailId,
    lastUserId,
  };
}

/**
 * True only when the user actually sent a new message after `baseline` was captured:
 * - an inflight local send is pending (`inflightCount > 0`), OR
 * - `store.patch()` appended a brand-new `kind === "user"` item (`liveUserSeq > baseline.liveUserSeq`), OR
 * - a subsequent `store.snapshot()` after initial load contains a `kind === "user"` item newer than `baseline`.
 * Never returns `true` for older history prepended on scroll-up (`store.prepend`) or front-trimmed (`store.trim`).
 * @param {ReturnType<typeof captureUserBaseline> | null | undefined} baseline
 * @param {any} store
 * @param {number} [inflightCount]
 */
export function hasUserMovedOn(baseline, store, inflightCount = 0) {
  if (Number(inflightCount) > 0) return true;
  if (!baseline || !store) return false;
  if ((Number(store.liveUserSeq) || 0) > baseline.liveUserSeq) return true;
  if (!baseline.loaded) return false;
  if ((Number(store.snapshots) || 0) <= baseline.snapshots) return false;
  const items = Array.isArray(store.items) ? store.items : [];
  const index = store.index instanceof Map ? store.index : new Map(items.map((/** @type {any} */ it, i) => [it?.id, i]));
  const hasUserAfter = (/** @type {number} */ idx) => {
    for (let i = idx + 1; i < items.length; i++) {
      if (items[i]?.kind === "user") return true;
    }
    return false;
  };
  if (baseline.tailId != null && index.has(baseline.tailId)) {
    return hasUserAfter(index.get(baseline.tailId));
  }
  if (baseline.lastUserId != null && index.has(baseline.lastUserId)) {
    return hasUserAfter(index.get(baseline.lastUserId));
  }
  if (baseline.lastUserId != null) {
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i]?.kind === "user") return items[i]?.id !== baseline.lastUserId;
    }
  }
  return false;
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
  const hasReentry = Boolean(tab.reentry && typeof tab.reentry === "object" && typeof tab.reentry.kind === "string" && tab.reentry.kind);
  return {
    terminal: bareTerminal,
    recapAt,
    fresh: tab.fresh === true && !hasReentry,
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
  const sessionAt = typeof tab.at === "number" && Number.isFinite(tab.at) ? tab.at : 0;
  const at = recapAt || earlyAt || sessionAt;
  const stale = tab.current === false || (tab.current !== true && replies.length > 0 && tab.fresh === false);
  const tasksTotal = typeof tab.tasksTotal === "number" && tab.tasksTotal > 0 ? Math.trunc(tab.tasksTotal) : 0;
  const tasksDone = tasksTotal > 0 && typeof tab.tasksDone === "number"
    ? Math.max(0, Math.min(tasksTotal, Math.trunc(tab.tasksDone)))
    : 0;
  const rawRe = tab.reentry && typeof tab.reentry === "object" ? tab.reentry : null;
  const reentry = rawRe && typeof rawRe.kind === "string" && rawRe.kind
    ? {
        kind: rawRe.kind,
        at: typeof rawRe.at === "number" && Number.isFinite(rawRe.at) ? rawRe.at : 0,
        dossierId: typeof rawRe.dossierId === "string" && rawRe.dossierId ? rawRe.dossierId : null,
        looseEnds: Array.isArray(rawRe.looseEnds) ? rawRe.looseEnds.map((/** @type {any} */ x) => cut(x, 180)).filter(Boolean).slice(0, 3) : [],
        decisionsCount: typeof rawRe.decisionsCount === "number" && rawRe.decisionsCount > 0 ? Math.trunc(rawRe.decisionsCount) : 0,
        wasBranch: typeof rawRe.wasBranch === "string" && rawRe.wasBranch.trim() ? rawRe.wasBranch.trim() : null,
      }
    : null;
  const liveBranch = typeof tab.git?.branch === "string" ? tab.git.branch.trim() : "";
  const branchDrift = reentry?.wasBranch && liveBranch && reentry.wasBranch !== liveBranch
    ? { was: reentry.wasBranch, now: liveBranch }
    : null;

  return {
    terminal: bareTerminal,
    hasModelRecap: Boolean(r && recapAt > 0),
    early: Boolean(e),
    recapAt,
    sessionAt,
    at,
    fresh: tab.fresh === true && !reentry,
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
    reentry,
    branchDrift,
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

/** @param {ReturnType<typeof extractRecapBrief>} brief */
export function hasRecapContent(brief) {
  return Boolean(brief && (brief.hasModelRecap || brief.now || brief.done?.length || brief.needsYou || brief.gitText));
}

/**
 * Resolves whether and how the in-stream End-of-Turn Recap Card should render at the bottom of an idle Chat View.
 * Smart density defaults:
 * - Normal panes -> expanded Briefing Card (Ctrl+O Activity and plan steps auto-collapse to give it room).
 * - Narrow/short split panes (`colW < 420` or `viewH < 340`) -> compact 1-line bar (click to expand).
 * - Clean replies (`plainMode`) -> compact 1-line bar (Clean keeps everything around the reply small).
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
 *   awayLong?: boolean,
 *   reentryKind?: string | null,
 *   loadingReentry?: boolean,
 *   dismissed?: boolean,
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
  const hidden = { visible: false, layout: /** @type {"compact" | "expanded" | "loading"} */ ("compact"), embedsReplies: false, showNow: false, updating: false, isColdReentry: false };
  if (mode === "off" || opts.working || opts.sub || opts.readOnly || opts.userMovedOn || opts.dismissed) {
    return hidden;
  }
  const b = opts.brief;
  if (!b || !hasRecapContent(b)) {
    if (opts.loadingReentry) {
      return { visible: true, layout: "loading", embedsReplies: false, showNow: false, updating: true, isColdReentry: true };
    }
    return hidden;
  }

  const isColdReentry = Boolean(b.reentry) || Boolean(opts.reentryKind && opts.reentryKind !== "away");

  /** @type {"expanded" | "compact"} */
  let layout;
  if (opts.manualState === "expanded" || opts.manualState === "compact") {
    layout = opts.manualState;
  } else if (mode === "expanded") {
    layout = "expanded";
  } else if (mode === "compact") {
    layout = "compact";
  } else {
    // Smart adaptive density: stay expanded on normal panes (Ctrl+O & plan steps auto-collapse for room);
    // only auto-compact in tight split panes or the Clean reply style (which keeps everything around the reply small).
    const tightPane = (opts.colW > 0 && opts.colW < 420) || (opts.viewH > 0 && opts.viewH < 340);
    if (tightPane || opts.plainMode) layout = "compact";
    else layout = "expanded";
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
    isColdReentry,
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
 *   coldReentry?: boolean,
 *   shortcutsDisarmed?: boolean,
 *   footerDismissed?: boolean,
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
    coldReentry = false,
    shortcutsDisarmed = false,
    footerDismissed = false,
  } = state;
  if (!enabled) return null;
  if (!card || !card.fresh || !card.needsYou || !Array.isArray(card.replies) || card.replies.length === 0) return null;
  if (working || hasDialog || hasSharedApproval || hasQuotaCard || hasRunAsk || readOnly || sub || agentBlocked) return null;
  if (userMovedOn || coldReentry || footerDismissed) return null;
  if (dismissedAt === card.recapAt || sentAt === card.recapAt) return null;
  return shortcutsDisarmed ? { ...card, shortcuts: false } : card;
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
 * @param {{ replies?: string[], shortcuts?: boolean } | null | undefined} card
 * @param {number} digit
 * @param {{ busy?: boolean }} [opts]
 */
export function resolveRecapDigitShortcut(card, digit, { busy = false } = {}) {
  if (!card || card.shortcuts === false || !Array.isArray(card.replies) || !Number.isInteger(digit)) return { kind: "miss" };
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
 * @param {{ shortcuts?: boolean }} [opts]
 */
export function recapShortcutHint(count, { shortcuts = true } = {}) {
  const n = Math.min(Math.max(0, Math.floor(Number(count) || 0)), MAX_RECAP_REPLIES);
  if (n <= 0) return "";
  if (!shortcuts) return "Click to reply · Shift+click edit · Esc dismiss";
  const range = n === 1 ? "1 reply" : `1–${n} reply`;
  return `${range} · Shift+click edit · Esc dismiss (with the composer empty)`;
}
