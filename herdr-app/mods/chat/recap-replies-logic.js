// Pure state, parsing and visibility logic for Recap predefined-answer buttons above the herdr-chat composer.
// Kept free of Herdr/GPUI runtime imports so Node host unit tests (`tests/host/recap-replies.test.ts`) exercise it directly.

export const RECAP_HEADS_SHARED = "inapse-spaces.recap-heads";
export const RECAP_REPLIES_SHARED = "herdr-chat.recap-replies";
export const DEFAULT_RECAP_REPLIES = true;
export const SPACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
export const MAX_RECAP_REPLIES = 4;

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
