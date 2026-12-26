// Pure logic for the split-right `/btw` side-chat pane and parent-chat coordination.
// Zero GPUI / Herdr runtime imports so Node unit tests exercise every state transition directly.

export const BTW_PANES_SHARED = "herdr-chat.btw-panes";
export const BTW_QUOTE_SHARED = "herdr-chat.btw-quote";
/** How long a chat waits for the pane it just split to publish itself before `/btw` may split another. */
/**
 * The side pane's name, shown in the layout's pane header: "/btw", then the chat it asks about, so two side panes
 * in one tab are told apart. A long chat name is cut; the header trims what still doesn't fit.
 * @param {unknown} parentName
 */
export function btwPaneName(parentName) {
  const name = String(parentName ?? "").replace(/\s+/g, " ").trim();
  if (!name) return "/btw";
  return `/btw · ${name.length > 40 ? `${name.slice(0, 39).trimEnd()}…` : name}`;
}

export const BTW_PANE_PENDING_MS = 4000;
/** A quote for the main composer that nobody picked up for this long is dropped. */
export const BTW_QUOTE_TTL_MS = 60_000;

/** Whether the pane a chat split at `pending.at` may still be on its way (not yet in the shared registry). */
export function btwSplitPending(pending, now = Date.now()) {
  const at = Number(pending?.at);
  return Number.isFinite(at) && now >= at && now - at < BTW_PANE_PENDING_MS;
}

/** Whether a quote left in shared state is too old to still land in a composer (one with no time counts as old). */
export function btwQuoteStale(quote, now = Date.now()) {
  if (!quote || typeof quote !== "object") return false;
  const at = Number(quote.at);
  return !Number.isFinite(at) || now - at > BTW_QUOTE_TTL_MS || at - now > BTW_QUOTE_TTL_MS;
}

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

/**
 * Which thread the pane shows once the host's `btw` state changed (`btw`: the new state, null when it has no
 * threads; `prevIds`: the thread ids it had before; `first`: nothing had arrived yet). Returns the thread to select,
 * whether the pane still composes a new question, and `follow` when the view should go to the newest output.
 *   - no threads: nothing selected; composing as it was;
 *   - the first state with threads (the pane opened, or was drawn again after a reload): the thread it was opened
 *     for, else the host's active one, else the newest; never simply the oldest;
 *   - a new thread (the newest of several): it, leaving a new question's draft state;
 *   - the shown thread gone (discarded, or its only question stopped): the host's active one, unless the person is
 *     composing a new question;
 *   - otherwise unchanged.
 */
export function reconcileBtwSelection({ prevIds = [], btw = null, selectedId = null, composingNew = false, first = false } = {}) {
  const threads = Array.isArray(btw?.threads) ? btw.threads : [];
  if (!threads.length) return { selectedId: null, composingNew: Boolean(composingNew), follow: false };
  const pick = (preferred) => pickActiveBtwThread(btw, preferred)?.id ?? null;
  if (first) return { selectedId: pick(selectedId), composingNew: false, follow: true };
  const before = new Set(prevIds);
  const added = threads.filter((t) => !before.has(t.id));
  if (added.length) return { selectedId: added[added.length - 1].id, composingNew: false, follow: true };
  if (selectedId && threads.some((t) => t.id === selectedId)) return { selectedId, composingNew: Boolean(composingNew), follow: false };
  if (composingNew) return { selectedId: null, composingNew: true, follow: false };
  return { selectedId: pick(null), composingNew: false, follow: true };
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

/**
 * A question the person stopped (Esc, the stop button): the host records it as an error with its cancel wording,
 * but it is not a failure and isn't shown as one.
 * @param {{ state?: string, error?: string | null } | null | undefined} ex
 */
export function btwExchangeStopped(ex) {
  if (ex?.state !== "error") return false;
  return /^(cancell?ed|side question was cancell?ed)\.?$/i.test(String(ex.error ?? "").trim());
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
    else if (btwExchangeStopped(last)) continue;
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
    case "omp": return "omp fork · read-only";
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

/** Format a selected text snippet from a `/btw` answer for quoting into the main chat composer. */
export function formatBtwSelectionQuote(selectionText, question = "") {
  const snippet = String(selectionText ?? "").trim();
  if (!snippet) return "";
  const lines = [];
  const q = String(question ?? "").replace(/\s+/g, " ").trim();
  if (q) lines.push(`> **From /btw (${q.length > 64 ? `${q.slice(0, 63).trimEnd()}…` : q}):**`);
  for (const line of snippet.split("\n")) {
    lines.push(line.length ? `> ${line}` : ">");
  }
  return lines.join("\n");
}

/** Summarize an exchange's tool steps into a compact ChatView-style work-group label. */
export function summarizeBtwTools(tools) {
  const list = Array.isArray(tools) ? tools : [];
  if (!list.length) return null;
  let running = 0;
  let done = 0;
  let errors = 0;
  let activeTitle = null;
  let reads = 0;
  let searches = 0;
  let cmds = 0;
  for (const step of list) {
    if (!step) continue;
    if (step.status === "running") {
      running++;
      activeTitle = step.title || step.name || activeTitle;
    } else if (step.status === "error") {
      errors++;
    } else {
      done++;
    }
    const n = String(step.name ?? "").toLowerCase();
    if (/read|view_file/.test(n)) reads++;
    else if (/grep|find|glob|search|ls|list_dir/.test(n)) searches++;
    else if (/bash|shell|command/.test(n)) cmds++;
  }
  let label;
  if (running > 0 && activeTitle) {
    label = list.length > 1 ? `${activeTitle} (${done + errors}/${list.length})` : activeTitle;
  } else if (reads === list.length) {
    label = reads === 1 ? "Read 1 file" : `Read ${reads} files`;
  } else if (searches === list.length) {
    label = searches === 1 ? "Ran 1 search" : `Ran ${searches} searches`;
  } else if (cmds === list.length) {
    label = cmds === 1 ? "Ran 1 command" : `Ran ${cmds} commands`;
  } else {
    label = list.length === 1 ? (list[0]?.title || "Ran 1 step") : `Checked ${list.length} steps`;
  }
  return { total: list.length, running, done, errors, activeTitle, label };
}

/** Whether the active `/btw` thread can currently be promoted into a full-tool chat. */
export function canPromoteBtwThread(thread) {
  if (!thread || thread.promoted) return false;
  const exchanges = Array.isArray(thread.exchanges) ? thread.exchanges : [];
  if (!exchanges.length) return false;
  if (exchanges.some((ex) => ex?.state === "asking")) return false;
  return Boolean(thread.sideId);
}
