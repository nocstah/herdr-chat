// Team Chat Sharing collaborator message attribution & joined-session status helpers (pure, no GPUI imports).

/** Non-secret live metadata of joined shared-chat panes (paneId -> entry) for Spaces, Agents, and Switcher. */
export const SHARED_PANES = "herdr-chat.shared";

/** `[teammate: Name]\ntext` → {author, text} (Team Chat Sharing collaborator attribution). */
export function unwrapTeammate(text) {
  const m = /^\[teammate:\s*([^\]]{1,40})\]\r?\n([\s\S]*)$/.exec(text ?? "");
  if (!m) return { author: null, text: text ?? "" };
  const author = m[1].trim();
  return author ? { author, text: m[2] } : { author: null, text: text ?? "" };
}

/**
 * Computes the next live status (`working` | `blocked` | `done` | `idle`) and transition timestamp
 * for a joined shared-chat tab, matching Herdr's seen-clears-done semantics.
 */
export function nextSharedStatus(tracker, { working = false, blocked = false, ended = false, shown = false, now = Date.now() } = {}) {
  const prev = tracker ?? {};
  let wasWorking = Boolean(prev.wasWorking);
  let done = Boolean(prev.done);
  if (ended) {
    wasWorking = false;
    done = false;
  } else if (working) {
    wasWorking = true;
    done = false;
  } else if (blocked) {
    done = false;
  } else {
    if (wasWorking && !shown) done = true;
    wasWorking = false;
    if (shown) done = false;
  }
  const status = ended ? "idle" : blocked ? "blocked" : working ? "working" : done ? "done" : "idle";
  // Done and idle count as the same resting bucket for elapsed time (looking at a finished tab doesn't reset its timer).
  const key = ended ? "ended" : status === "done" ? "idle" : status;
  const statusAt = prev.statusKey === key && Number.isFinite(prev.statusAt) && prev.statusAt > 0 ? prev.statusAt : now;
  return { status, wasWorking, done, statusKey: key, statusAt };
}

/** Builds a strictly non-secret `herdr-chat.shared` entry (never links, keys, tokens, shareIds, or participant names). */
export function buildSharedPaneEntry({
  chat = null,
  pane = null,
  tab = null,
  space = null,
  meta = null,
  provider = null,
  providerName = null,
  status = "idle",
  ended = false,
  endedReason = null,
  statusAt = 0,
  joinedAt = 0,
} = {}) {
  if (!pane || typeof pane !== "string") return null;
  const hostName = String(meta?.hostName ?? "").trim().slice(0, 40);
  const title = String(meta?.sessionTitle ?? "").trim().slice(0, 96);
  const prov = String(meta?.provider || provider || "").trim().toLowerCase().slice(0, 24);
  const provName = String(meta?.providerName || providerName || prov || "").trim().slice(0, 32);
  const role = meta?.role === "collaborate" ? "collaborate" : "view";
  const participants = Array.isArray(meta?.participants) ? meta.participants.length : 0;
  const expiresAt = typeof meta?.expiresAt === "number" && Number.isFinite(meta.expiresAt) ? meta.expiresAt : null;
  const reason = ended ? String(endedReason || meta?.endedReason || "ended").trim().slice(0, 32) : null;
  return {
    chat: typeof chat === "string" && chat ? chat : null,
    pane,
    tab: typeof tab === "string" && tab ? tab : null,
    space: typeof space === "string" && space ? space : null,
    hostName,
    title,
    provider: prov,
    providerName: provName,
    role,
    status: ended ? "idle" : (status === "working" || status === "blocked" || status === "done" ? status : "idle"),
    ended: Boolean(ended),
    endedReason: reason,
    participants,
    expiresAt,
    hostApproval: Boolean(!ended && meta?.hostApproval),
    statusAt: Number.isFinite(statusAt) && statusAt > 0 ? statusAt : 0,
    joinedAt: Number.isFinite(joinedAt) && joinedAt > 0 ? joinedAt : 0,
  };
}

/** Merges `entry` into `prevMap` while pruning stale pane IDs not in `livePaneIds`. Returns `{ changed, next }`. */
export function mergeSharedPaneMap(prevMap, entry, livePaneIds) {
  const base = prevMap && typeof prevMap === "object" && !Array.isArray(prevMap) ? prevMap : {};
  const live = livePaneIds instanceof Set ? livePaneIds : new Set(livePaneIds ?? []);
  const next = {};
  for (const [pid, val] of Object.entries(base)) {
    if (live.has(pid)) next[pid] = val;
  }
  if (entry?.pane) next[entry.pane] = entry;
  const changed = JSON.stringify(base) !== JSON.stringify(next);
  return { changed, next };
}

/** Removes `paneId` from `prevMap`. Returns `{ changed, next }`. */
export function removeSharedPaneEntry(prevMap, paneId) {
  if (!paneId || !prevMap || typeof prevMap !== "object" || Array.isArray(prevMap)) {
    return { changed: false, next: prevMap ?? {} };
  }
  if (!Object.hasOwn(prevMap, paneId)) return { changed: false, next: prevMap };
  const next = { ...prevMap };
  delete next[paneId];
  return { changed: true, next };
}
