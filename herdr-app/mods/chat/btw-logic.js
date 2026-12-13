// Pure logic for the split-right `/btw` side-chat pane and parent-chat coordination.
// Zero GPUI / Herdr runtime imports so Node unit tests exercise every state transition directly.

export const BTW_PANES_SHARED = "herdr-chat.btw-panes";
export const BTW_QUOTE_SHARED = "herdr-chat.btw-quote";

/**
 * Parse `/btw` or `/btw <question>` from composer text, or null for any other input.
 * Rejects commands like `/btw-foo`.
 */
export function parseBtwInput(text) {
  const m = /^\/btw(?:$|\s+([\s\S]*))$/i.exec(String(text ?? "").trim());
  if (!m) return null;
  return { question: (m[1] ?? "").trim() };
}

/** Pick the active thread from `btw` state (`preferredId` → `btw.activeId` → newest thread). */
export function pickActiveBtwThread(btw, preferredId = null) {
  const threads = Array.isArray(btw?.threads) ? btw.threads : [];
  if (!threads.length) return null;
  if (preferredId) {
    const hit = threads.find((t) => t.id === preferredId || t.sideId === preferredId);
    if (hit) return hit;
  }
  if (btw?.activeId) {
    const hit = threads.find((t) => t.id === btw.activeId || t.sideId === btw.activeId);
    if (hit) return hit;
  }
  return threads[threads.length - 1] ?? null;
}

/** Format a single `/btw` Q&A exchange as a clean Markdown blockquote for the main chat composer. */
export function formatBtwQuote(exchange) {
  if (!exchange) return "";
  const q = String(exchange.question ?? "").trim();
  const a = String(exchange.answer ?? "").trim();
  if (!q && !a) return "";
  const lines = [];
  if (q) lines.push(`> **Side question:** ${q.replace(/\s+/g, " ")}`);
  if (a) {
    if (lines.length) lines.push(">");
    for (const line of a.split("\n")) {
      lines.push(line.length ? `> ${line}` : ">");
    }
  }
  return lines.join("\n");
}

/** Format all answered exchanges of a `/btw` thread into one Markdown quote block. */
export function formatBtwThreadQuote(thread) {
  const exchanges = Array.isArray(thread?.exchanges) ? thread.exchanges : [];
  const parts = exchanges
    .filter((ex) => ex && ex.state === "answered" && String(ex.answer ?? "").trim())
    .map((ex) => formatBtwQuote(ex))
    .filter(Boolean);
  return parts.join("\n\n");
}

/** Concise one-line label for a `/btw` thread tab. */
export function btwThreadLabel(thread, max = 26) {
  const raw = String(thread?.title || thread?.exchanges?.[0]?.question || "Side question").replace(/\s+/g, " ").trim();
  if (!raw) return "Side question";
  return raw.length > max ? `${raw.slice(0, max - 1).trimEnd()}…` : raw;
}

/** Summary counts for the parent chat's compact `/btw` strip when the right pane is closed. */
export function btwStatusSummary(btw) {
  const threads = Array.isArray(btw?.threads) ? btw.threads : [];
  let asking = 0;
  let answered = 0;
  let errors = 0;
  for (const t of threads) {
    const last = Array.isArray(t?.exchanges) ? t.exchanges[t.exchanges.length - 1] : null;
    if (!last) continue;
    if (last.state === "asking") asking++;
    else if (last.state === "error") errors++;
    else if (last.state === "answered") answered++;
  }
  return { total: threads.length, asking, answered, errors };
}

/** Human-readable subtitle for how this provider runs `/btw`. */
export function btwEngineLabel(provider, via = "agent") {
  if (via === "summary") return "Summary copy · read-only";
  switch (provider) {
    case "antigravity": return "Native /btw · read-only";
    case "claude": return "Claude fork · read-only";
    case "codex": return "Codex fork · read-only";
    case "pi": return "Pi fork · read-only";
    default: return "Side chat · read-only";
  }
}

/** Look up an already-open live `/btw` pane for `parentChat` from shared state. */
export function findLiveBtwPane(sharedMap, parentChat, livePanes) {
  if (!sharedMap || typeof sharedMap !== "object" || !parentChat) return null;
  const entry = sharedMap[parentChat];
  if (!entry || typeof entry !== "object" || !entry.pane) return null;
  const live = Array.isArray(livePanes) ? livePanes.find((p) => p?.pane === entry.pane) : null;
  return live ? { ...entry, tab: live.tab ?? entry.tab ?? null } : null;
}

/** Prune stale entries and register `entry` for `parentChat`. */
export function registerBtwPane(sharedMap, parentChat, entry, livePanes) {
  const liveIds = new Set((Array.isArray(livePanes) ? livePanes : []).map((p) => p?.pane).filter(Boolean));
  const next = {};
  if (sharedMap && typeof sharedMap === "object") {
    for (const [k, v] of Object.entries(sharedMap)) {
      if (v && typeof v === "object" && v.pane && liveIds.has(v.pane)) next[k] = v;
    }
  }
  if (parentChat && entry?.pane) {
    next[parentChat] = { pane: entry.pane, tab: entry.tab ?? null, btwId: entry.btwId ?? null, at: entry.at ?? Date.now() };
  }
  return next;
}

/** Prune stale entries and unregister `parentChat` when its `btwId` matches (or unconditionally if `btwId` omitted). */
export function unregisterBtwPane(sharedMap, parentChat, btwId, livePanes) {
  const liveIds = new Set((Array.isArray(livePanes) ? livePanes : []).map((p) => p?.pane).filter(Boolean));
  const next = {};
  if (sharedMap && typeof sharedMap === "object") {
    for (const [k, v] of Object.entries(sharedMap)) {
      if (!v || typeof v !== "object" || !v.pane) continue;
      if (k === parentChat && (!btwId || v.btwId === btwId)) continue;
      if (liveIds.has(v.pane)) next[k] = v;
    }
  }
  return next;
}

/** Whether the active `/btw` thread can currently be promoted into a full-tool chat. */
export function canPromoteBtwThread(thread) {
  if (!thread || thread.promoted) return false;
  const exchanges = Array.isArray(thread.exchanges) ? thread.exchanges : [];
  if (!exchanges.length) return false;
  if (exchanges.some((ex) => ex?.state === "asking")) return false;
  return Boolean(thread.sideId);
}
