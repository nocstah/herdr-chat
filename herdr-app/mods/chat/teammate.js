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

/** Sanitizes a short non-secret diagnostic string for shared-state broadcast (strips fragments/tokens/newlines). */
function cleanConnDetail(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  return raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(/#[A-Za-z0-9_=-]{8,}/g, "#[redacted]")
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120) || null;
}

const VALID_CONN_STATES = new Set(["live", "connecting", "host_offline", "reconnecting", "failed", "ended"]);

/**
 * Resolves the effective non-secret connection health of a joined shared chat tab.
 * Returns `{ connState, connDetail, ended, endedReason }`.
 */
export function resolveSharedConnState({
  connStatus = "connecting",
  connError = null,
  loaded = false,
  sharedEndedReason = null,
  sharedEndedMessage = null,
  sharedReason = null,
  meta = null,
  sharedStatus = null,
  now = Date.now(),
} = {}) {
  const m = meta && typeof meta === "object" ? meta : null;
  const st = sharedStatus && typeof sharedStatus === "object" ? sharedStatus : null;
  const exp = typeof m?.expiresAt === "number" && Number.isFinite(m.expiresAt) && m.expiresAt > 0
    ? m.expiresAt
    : (typeof st?.expiresAt === "number" && Number.isFinite(st.expiresAt) && st.expiresAt > 0 ? st.expiresAt : null);
  const expiredNow = Boolean(exp && now > exp + 5000);

  const explicitEndReason = sharedEndedReason || m?.endedReason || (st?.state === "ended" ? st.endedReason : null) || null;
  if (explicitEndReason) {
    return {
      connState: "ended",
      connDetail: cleanConnDetail(sharedEndedMessage || m?.connectionDetail || st?.endedMessage || null),
      ended: true,
      endedReason: String(explicitEndReason).slice(0, 32),
    };
  }
  if (expiredNow && (!loaded || connStatus !== "connected")) {
    return {
      connState: "ended",
      connDetail: "This share link expired.",
      ended: true,
      endedReason: "expired",
    };
  }
  if (connStatus === "stopped") {
    const r = String(sharedReason || st?.endedReason || "disconnected").slice(0, 32);
    return {
      connState: "ended",
      connDetail: cleanConnDetail(sharedEndedMessage || st?.endedMessage || connError || null),
      ended: true,
      endedReason: r,
    };
  }
  if (connStatus === "failed") {
    const r = String(sharedReason || st?.endedReason || "bridge_gone").slice(0, 32);
    return {
      connState: "failed",
      connDetail: cleanConnDetail(connError || st?.lastError || "Could not connect to shared chat."),
      ended: false,
      endedReason: r,
    };
  }
  if (m?.connectionState === "host_offline" || sharedReason === "host_offline" || (connStatus !== "connected" && st?.state === "host_offline")) {
    return {
      connState: "host_offline",
      connDetail: cleanConnDetail(m?.connectionDetail || st?.lastError || "Host computer disconnected — waiting to reconnect…"),
      ended: false,
      endedReason: null,
    };
  }
  if (m?.connectionState === "relay_reconnecting" || connStatus === "reconnecting" || sharedReason === "reconnecting") {
    return {
      connState: "reconnecting",
      connDetail: cleanConnDetail(m?.connectionDetail || st?.lastError || connError || "Reconnecting to Team Chat relay…"),
      ended: false,
      endedReason: null,
    };
  }
  if (!loaded || connStatus === "connecting" || connStatus === "starting") {
    return {
      connState: "connecting",
      connDetail: cleanConnDetail(connError || "Connecting to shared chat…"),
      ended: false,
      endedReason: null,
    };
  }
  return {
    connState: "live",
    connDetail: null,
    ended: false,
    endedReason: null,
  };
}

/**
 * Formats a human-readable, strictly non-secret diagnostic log for a joined shared session
 * (displayed in the inline log drawer and copied by "Copy diagnostics").
 */
export function formatSharedDiagnostics({
  chat = null,
  hostName = "",
  providerName = "",
  title = "",
  connStatus = "connecting",
  connError = null,
  connState = "connecting",
  endedReason = null,
  endedMessage = null,
  expiresAt = null,
  loaded = false,
  elapsedMs = 0,
  logLines = [],
  sharedStatus = null,
  now = Date.now(),
} = {}) {
  const lines = [];
  const head = [
    `Shared session: ${title || "Shared chat"}`,
    hostName ? `Host: ${hostName}` : null,
    providerName ? `Provider: ${providerName}` : null,
    chat ? `Chat ID: ${chat}` : null,
  ].filter(Boolean).join(" · ");
  lines.push(head);

  const elapsedSec = Math.max(0, Math.round((Number(elapsedMs) || 0) / 1000));
  const stateLine = [
    `State: ${connState}`,
    `conn=${connStatus}`,
    `loaded=${loaded ? "yes" : "no"}`,
    `elapsed=${elapsedSec}s`,
    endedReason ? `reason=${endedReason}` : null,
  ].filter(Boolean).join(" · ");
  lines.push(stateLine);

  if (typeof expiresAt === "number" && Number.isFinite(expiresAt) && expiresAt > 0) {
    const diffSec = Math.round((expiresAt - now) / 1000);
    if (diffSec <= 0) {
      const agoMin = Math.max(1, Math.round(-diffSec / 60));
      lines.push(`Expiry: expired ${agoMin >= 120 ? `${Math.round(agoMin / 60)}h` : `${agoMin}m`} ago (${new Date(expiresAt).toISOString()})`);
    } else {
      const leftMin = Math.max(1, Math.round(diffSec / 60));
      lines.push(`Expiry: ${leftMin >= 120 ? `${Math.round(leftMin / 60)}h` : `${leftMin}m`} remaining`);
    }
  }

  const st = sharedStatus && typeof sharedStatus === "object" ? sharedStatus : null;
  if (st) {
    lines.push(`Bridge: state=${st.state || "unknown"}${st.relayHost ? ` · relay=${st.relayHost}` : ""}${st.pid ? ` · pid=${st.pid}` : ""}${st.reconnectAttempt ? ` · retries=${st.reconnectAttempt}` : ""}`);
  } else {
    lines.push("Bridge: no shared-status record on disk (older bridge or bridge exited before writing status)");
  }

  const detail = endedMessage || st?.endedMessage || st?.lastError || connError;
  if (detail) lines.push(`Detail: ${cleanConnDetail(detail) || String(detail).slice(0, 180)}`);

  const bridgeEvents = Array.isArray(st?.events) ? st.events.slice(-12) : [];
  if (bridgeEvents.length) {
    lines.push("--- Bridge events ---");
    for (const ev of bridgeEvents) {
      const ts = typeof ev?.at === "number" ? new Date(ev.at).toISOString().slice(11, 23) : "--:--:--";
      lines.push(`${ts} [${ev?.level || "info"}] ${ev?.event || "event"}${ev?.detail ? `: ${ev.detail}` : ""}`);
    }
  }

  const modLogs = Array.isArray(logLines) ? logLines.slice(-12) : [];
  if (modLogs.length) {
    lines.push("--- Client log ---");
    for (const l of modLogs) lines.push(String(l));
  }
  return lines;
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
  connState = null,
  connDetail = null,
  loaded = true,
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
  const resolvedConnState = VALID_CONN_STATES.has(connState)
    ? connState
    : (ended ? "ended" : "live");
  const isEnded = Boolean(ended || resolvedConnState === "ended");
  const reason = (isEnded || resolvedConnState === "failed")
    ? String(endedReason || meta?.endedReason || (resolvedConnState === "failed" ? "disconnected" : "ended")).trim().slice(0, 32)
    : null;
  const detail = cleanConnDetail(connDetail);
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
    status: isEnded || resolvedConnState === "failed" || resolvedConnState === "connecting"
      ? "idle"
      : (status === "working" || status === "blocked" || status === "done" ? status : "idle"),
    ended: isEnded,
    endedReason: reason,
    connState: resolvedConnState,
    ...(detail ? { connDetail: detail } : {}),
    loaded: Boolean(loaded),
    participants,
    expiresAt,
    hostApproval: Boolean(!isEnded && resolvedConnState === "live" && meta?.hostApproval),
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
