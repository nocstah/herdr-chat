// Pure startup/preparing state helpers for HerdrChat (herdr-app/mods/chat/main.js).
// Kept free of GPUI/herdr imports so Node unit tests exercise every transition directly.

/** Shared map of chat pane id -> `{ loaded: true, chat, terminal, at }` once initial snapshot has arrived. */
export const READY_SHARED = "herdr-chat.ready";

/** Shared marker published by inapse-spaces' ChatPrepare modal while it covers a newly launched tab/pane. */
export const COVER_SHARED = "inapse-spaces.chat-preparing";

/** Wait before offering the "Show terminal" escape hatch during initial load. */
export const ESCAPE_HATCH_MS = 3500;

/** Max age for an active launcher cover before ignoring it as stale. */
export const COVER_MAX_AGE_MS = 15_000;

/** Max age when matching a newly mounted chat pane before lookupPlace() resolves its tab/pane id. */
export const COVER_UNPLACED_AGE_MS = 6000;

/**
 * True while a ChatView pane is still completing its initial load (before the first host `snapshot` arrives)
 * and has not entered an actionable error/stopped/handoff/conflict state. Once `loaded` becomes true,
 * preparing stays false so subsequent reconnects keep the conversation visible instead of blanking it.
 *
 * @param {{ loaded?: boolean, connStatus?: string | null, phase?: string | null, sharedEnded?: boolean }} state
 */
export function isChatPreparing({
  loaded = false,
  connStatus = "connecting",
  phase = "starting",
  sharedEnded = false,
} = {}) {
  if (loaded || sharedEnded) return false;
  if (connStatus === "failed" || connStatus === "stopped") return false;
  if (phase === "exited" || phase === "error" || phase === "handoff" || phase === "conflict") return false;
  return connStatus === "connecting" || connStatus === "starting" || connStatus === "connected" || connStatus === "reconnecting";
}

/**
 * Computes monotonic progress (0..0.95), status text, and optional terminal escape-hatch visibility
 * for the centered preparing card inside HerdrChat.
 *
 * @param {{
 *   connStatus?: string | null,
 *   hasPlace?: boolean,
 *   isView?: boolean,
 *   isShared?: boolean,
 *   providerName?: string,
 *   elapsedMs?: number,
 *   prevProgress?: number,
 * }} opts
 */
export function preparingProgress({
  connStatus = "connecting",
  hasPlace = false,
  isView = false,
  isShared = false,
  providerName = "the agent",
  elapsedMs = 0,
  prevProgress = 0,
} = {}) {
  const name = providerName || "the agent";
  let floor = 0.22;
  let ceil = 0.42;
  let label = `Preparing ${name}…`;

  if (isShared) {
    if (connStatus === "connected") {
      floor = 0.78;
      ceil = 0.94;
      label = "Loading shared chat…";
    } else {
      floor = 0.30;
      ceil = 0.72;
      label = "Connecting to shared chat…";
    }
  } else if (!hasPlace) {
    floor = 0.20;
    ceil = 0.42;
    label = `Preparing ${name}…`;
  } else if (connStatus === "starting") {
    floor = 0.44;
    ceil = 0.68;
    label = isView ? `Attaching to ${name}…` : `Starting ${name}…`;
  } else if (connStatus === "connected") {
    floor = 0.80;
    ceil = 0.94;
    label = "Loading session…";
  } else {
    floor = 0.62;
    ceil = 0.82;
    label = `Connecting to ${name}…`;
  }

  const ms = Math.max(0, Number(elapsedMs) || 0);
  const creep = (ceil - floor) * (1 - Math.exp(-ms / 2200));
  const raw = Math.min(0.95, floor + creep);
  const prev = Number.isFinite(prevProgress) ? Math.max(0, Math.min(0.95, prevProgress)) : 0;
  const progress = Math.max(prev, raw);
  const showTerminal = Boolean(isView && ms >= ESCAPE_HATCH_MS);
  const detail = showTerminal ? "Taking longer than usual — the agent may be waiting in its terminal." : null;
  return { progress, label, detail, showTerminal };
}

/**
 * True when inapse-spaces' `ChatPrepare` modal is actively covering this chat pane/tab, so HerdrChat
 * should paint a calm background canvas underneath instead of drawing a second centered preparing card.
 *
 * @param {any} cover
 * @param {{ paneId?: string | null, tabId?: string | null, providerId?: string | null, now?: number }} target
 */
export function isCoveredByLauncher(cover, { paneId = null, tabId = null, providerId = null, now = Date.now() } = {}) {
  if (!cover || typeof cover !== "object") return false;
  const age = now - Number(cover.at || 0);
  if (!Number.isFinite(age) || age < -2000 || age > COVER_MAX_AGE_MS) return false;
  if (paneId && cover.paneId && cover.paneId === paneId) return true;
  if (tabId && cover.tabId && cover.tabId === tabId) return true;
  if (!paneId && !tabId && providerId && cover.agentKey === providerId && age <= COVER_UNPLACED_AGE_MS) return true;
  return false;
}
