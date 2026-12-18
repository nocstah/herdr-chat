// Session short-code resolution and interlinks for Chat View (no toolkit imports:
// tests/host/session-links.test.ts runs it directly in Node).
//
// Turns herdr-core terminal short codes (`t242`, `omac/t12`) in prose and inter-agent
// reports into human-readable clickable Markdown links (`herdr-session:<encoded>`) that
// jump straight to that session's space, tab, and Chat/Terminal pane.
//
// False positives are avoided by requiring a digit in the terminal suffix (so English
// words like `to`, `the`, `tab` never match) AND strictly verifying against live (or
// recently observed in-memory) Herdr sessions.

export const SESSION_LINK = "herdr-session:";

/** Candidate short code in prose: optional `machine/` prefix + `t` + base36 containing at least one digit. */
export const SESSION_TOKEN_RE = /(?<![\w/.:~@$-])((?:[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/)?t(?=[0-9a-z]*\d)[0-9a-z]{1,8})(?![\w/-]|\.[A-Za-z])/g;
/** Whole-string match for an inline-code span or explicit session target. */
export const SESSION_EXACT_RE = /^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/)?t(?=[0-9a-z]*\d)[0-9a-z]{1,8}$/;
const SESSION_URI_RE = /^herdr:\/\/session\/([^\s?#]+)$/i;

const FENCE = /^\s*(`{3,}|~{3,})/;
const SKIP = /(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)|!?\[[^\]]*\]\([^)]*\)|<[^>\s]+>|\b[a-zA-Z][\w+.-]*:\/\/[^\s)>\]]+/g;

const MAX_RECENT = 250;
const NAME_MAX = 36;
const EMPTY_TOKENS = Object.freeze([]);
const TOKEN_CACHE = new Map();
const TOKEN_CACHE_MAX = 512;
const TOKEN_CACHE_MAX_LEN = 32_768;
const SESSION_SCAN_RE = new RegExp(SESSION_TOKEN_RE.source, "g");

/**
 * Extracts unique candidate session short-code tokens from `text` (LRU-cached).
 * Returns an empty array immediately when `text` has no candidates so callers skip per-line regex work.
 * @param {string} text
 * @returns {readonly string[]}
 */
export function extractSessionTokens(text) {
  const src = String(text ?? "");
  if (!src || !src.includes("t")) return EMPTY_TOKENS;
  if (src.length <= TOKEN_CACHE_MAX_LEN) {
    const hit = TOKEN_CACHE.get(src);
    if (hit !== undefined) {
      TOKEN_CACHE.delete(src);
      TOKEN_CACHE.set(src, hit);
      return hit;
    }
  }
  SESSION_SCAN_RE.lastIndex = 0;
  let seen = null;
  let m;
  while ((m = SESSION_SCAN_RE.exec(src)) !== null) {
    if (!seen) seen = new Set();
    seen.add(m[1]);
  }
  const out = seen ? Object.freeze([...seen]) : EMPTY_TOKENS;
  if (src.length <= TOKEN_CACHE_MAX_LEN) {
    TOKEN_CACHE.delete(src);
    TOKEN_CACHE.set(src, out);
    if (TOKEN_CACHE.size > TOKEN_CACHE_MAX) TOKEN_CACHE.delete(TOKEN_CACHE.keys().next().value);
  }
  return out;
}

/** @param {string} id @returns {string | null} */
function machineOf(id) {
  const s = String(id ?? "");
  const at = s.indexOf("/");
  return at > 0 ? s.slice(0, at) : null;
}

/** @param {string} id @returns {string} */
function bareOf(id) {
  const s = String(id ?? "");
  const at = s.indexOf("/");
  return at >= 0 ? s.slice(at + 1) : s;
}

/** @param {unknown} s @param {number} max @returns {string} */
function trimCut(s, max) {
  const clean = String(s ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

/** @param {unknown} name @returns {string} */
function stripSplitCount(name) {
  return String(name ?? "").replace(/\s*·\s*\+\d+\s*$/, "").trim();
}

/** @param {unknown} a @param {unknown} b @returns {boolean} */
function sameCi(a, b) {
  return String(a ?? "").trim().toLowerCase() === String(b ?? "").trim().toLowerCase();
}

/** @param {unknown} hay @param {unknown} needle @returns {boolean} */
function startsWithCi(hay, needle) {
  const h = String(hay ?? "").trim().toLowerCase();
  const n = String(needle ?? "").trim().toLowerCase();
  return Boolean(h && n && (h === n || h.startsWith(`${n} `) || h.startsWith(`${n}·`) || h.startsWith(`${n} ·`) || h.startsWith(`${n}/`) || h.startsWith(`${n}:`)));
}

/** @param {unknown} tabName @param {any} a @returns {boolean} */
function isGenericTabName(tabName, a) {
  const s = String(tabName ?? "").trim();
  if (!s || /^\d+$/.test(s)) return true;
  if (!a) return false;
  return sameCi(s, a.program?.name) || sameCi(s, a.program?.key) || sameCi(s, a.app);
}

/** @param {unknown} s @returns {string} */
function cleanTitle(s) {
  return String(s ?? "").replace(/^[^\p{L}\p{N}[(]+/u, "").trim();
}

/** @param {unknown} title @param {any} a @param {unknown} cwd @returns {string} */
function taskFromTitle(title, a, cwd) {
  let live = cleanTitle(title);
  if (!live) return "";
  if (a?.app === "codex" || a?.program?.key === "codex") {
    const parts = live.split(" | ");
    const rest = [];
    let structured = false;
    for (const part of parts) {
      if (/^Context \d+% used$/.test(part) || /^\S+ (none|minimal|low|medium|high|xhigh|max|ultra|persistent)$/.test(part)) structured = true;
      else if (!/^[0-9a-f]{8}-[0-9a-f]{4}-/.test(part)) rest.push(part);
    }
    if (structured) live = cleanTitle(rest.join(" | "));
  }
  const segs = live.split(" - ");
  const app = segs[0]?.toLowerCase() ?? "";
  if (segs.length >= 2 && (segs[0].length <= 3 || app === a?.program?.name?.toLowerCase() || app === a?.program?.key)) {
    live = segs.length >= 3 ? segs.slice(1, -1).join(" - ") : "";
  }
  const base = cwd ? String(cwd).replace(/[\\/]+$/, "").split(/[\\/]/).pop() : "";
  if (base && live === base) return "";
  if (!live || live === a?.address || live === bareOf(a?.address)) return "";
  if (/^[~/]/.test(String(title ?? "").trim()) || /^[~/]/.test(live) || live.includes("@")) return "";
  if (a && (sameCi(live, a.program?.name) || sameCi(live, a.program?.key) || sameCi(live, a.app))) return "";
  return live;
}

/** @param {string} address @returns {string} */
export function sessionHref(address) {
  return SESSION_LINK + encodeURIComponent(address);
}

/**
 * Parses a session interlink URL (`herdr-session:<encoded>` or `herdr://session/<addr>`).
 * @param {string} url
 * @returns {{ address: string } | null}
 */
export function sessionLink(url) {
  if (typeof url !== "string") return null;
  const raw = url.trim();
  if (!raw) return null;
  let addr = "";
  if (raw.startsWith(SESSION_LINK)) {
    try { addr = decodeURIComponent(raw.slice(SESSION_LINK.length)).trim(); } catch { return null; }
  } else {
    const m = SESSION_URI_RE.exec(raw);
    if (!m) return null;
    try { addr = decodeURIComponent(m[1]).trim(); } catch { return null; }
  }
  if (!addr || !SESSION_EXACT_RE.test(addr)) return null;
  return { address: addr };
}

/** True when text right before a code already names the target session (e.g. `Hyprflip site pages (t242)`). */
/** @param {string} beforeText @param {string} name @returns {boolean} */
export function alreadyNamedBefore(beforeText, name) {
  const n = String(name ?? "").trim().toLowerCase();
  if (n.length < 3) return false;
  const tail = String(beforeText ?? "").slice(-Math.max(48, n.length + 16)).toLowerCase();
  return tail.includes(n);
}

/** @param {string} s @returns {string} */
function sanitizeLabel(s) {
  return String(s ?? "").replace(/\[/g, "(").replace(/\]/g, ")").replace(/`/g, "'");
}

/** @param {Map<string, any>} cache @param {any} entry @param {number} now */
function remember(cache, entry, now) {
  if (!cache || !entry?.address) return;
  cache.delete(entry.address);
  cache.set(entry.address, {
    address: entry.address,
    bare: entry.bare,
    machine: entry.machine,
    space: entry.space,
    spaceName: entry.spaceName,
    tab: entry.tab,
    name: entry.name,
    isAgent: entry.isAgent,
    seenAt: now,
  });
  while (cache.size > MAX_RECENT) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/**
 * @param {{ name: string, spaceName: string, machine: string | null, space: string | null }} entry
 * @param {{ currentSpace: string | null, currentMachine: string | null }} ctx
 * @returns {string}
 */
function contextualLabel(entry, ctx) {
  const sameSpace = Boolean(ctx.currentSpace && entry.space && entry.space === ctx.currentSpace);
  const sameMachine = (entry.machine ?? null) === (ctx.currentMachine ?? null);
  const cleanName = trimCut(entry.name, NAME_MAX);
  const cleanSpace = trimCut(entry.spaceName, 28);
  const parts = [];
  if (!sameMachine && entry.machine) parts.push(entry.machine);
  if (!sameSpace && cleanSpace && !startsWithCi(cleanName, cleanSpace)) parts.push(cleanSpace);
  if (cleanName) parts.push(cleanName);
  return parts.join(" · ") || cleanSpace || cleanName || "";
}

/**
 * Builds a live session resolver + retained-block signature helper from Herdr state snapshots.
 * @param {{
 *   agents?: any[],
 *   terminals?: any[],
 *   spaces?: any[],
 *   panes?: any[],
 *   currentSpace?: string | null,
 *   currentMachine?: string | null,
 *   currentAddress?: string | null,
 *   cache?: Map<string, any> | null,
 *   now?: number,
 * }} [opts]
 */
export function buildChatSessionIndex({
  agents: allAgents = [],
  terminals: allTerminals = [],
  spaces: allSpaces = [],
  panes: allPanes = [],
  currentSpace = null,
  currentMachine = null,
  currentAddress = null,
  cache = null,
  now = Date.now(),
} = {}) {
  const curMachine = currentMachine ?? (currentSpace ? machineOf(currentSpace) : currentAddress ? machineOf(currentAddress) : null);
  const spaceById = new Map();
  const tabById = new Map();
  const spaceByTab = new Map();
  for (const s of allSpaces ?? []) {
    if (!s?.id) continue;
    spaceById.set(s.id, s);
    for (const tb of s.tabs ?? []) {
      if (!tb?.id) continue;
      tabById.set(tb.id, tb);
      spaceByTab.set(tb.id, s);
    }
  }
  const paneById = new Map();
  const paneByTerminal = new Map();
  for (const p of allPanes ?? []) {
    if (!p) continue;
    if (p.pane) paneById.set(p.pane, p);
    if (p.terminal && !paneByTerminal.has(p.terminal)) paneByTerminal.set(p.terminal, p);
  }
  const termByAddr = new Map();
  for (const tr of allTerminals ?? []) {
    if (tr?.address) termByAddr.set(tr.address, tr);
  }

  const liveByAddr = new Map();

  for (const a of allAgents ?? []) {
    if (!a?.address) continue;
    const addr = String(a.address);
    const pane = (a.pane ? paneById.get(a.pane) : null) ?? paneByTerminal.get(addr) ?? null;
    const tabId = a.tab ?? pane?.tab ?? null;
    const tab = tabId ? tabById.get(tabId) ?? null : null;
    const space = (a.space ? spaceById.get(a.space) : null) ?? (tabId ? spaceByTab.get(tabId) ?? null : null);
    const term = termByAddr.get(addr) ?? null;
    const rawTabName = tab?.named && tab.name ? stripSplitCount(tab.name) : stripSplitCount(a.tab_name);
    const namedTab = rawTabName && !isGenericTabName(rawTabName, a) ? rawTabName : "";
    const paneName = trimCut(a.pane_name || pane?.name, NAME_MAX);
    const titleTask = taskFromTitle(a.title || pane?.title, a, pane?.cwd || term?.cwd);
    const termName = trimCut(term?.name, NAME_MAX);
    const fallback = a.program?.name || a.app || bareOf(addr);
    const name = namedTab || paneName || titleTask || termName || fallback;
    const entry = {
      address: addr,
      bare: bareOf(addr),
      machine: machineOf(addr),
      space: space?.id ?? a.space ?? null,
      spaceName: space?.name || a.space_name || "",
      tab: tab?.id ?? tabId ?? null,
      name,
      status: a.status ?? null,
      alive: true,
      isSelf: Boolean(currentAddress && addr === currentAddress),
      isAgent: true,
      isPaneless: !pane && !a.pane,
    };
    liveByAddr.set(addr, entry);
    remember(cache, entry, now);
  }

  for (const tr of allTerminals ?? []) {
    if (!tr?.address || liveByAddr.has(tr.address)) continue;
    if (tr.state && tr.state !== "live") continue;
    if (tr.labels?.["herdr-chat.role"] === "host") continue;
    const addr = String(tr.address);
    const pane = paneByTerminal.get(addr) ?? null;
    if (!pane && !tr.parent && !tr.name) continue;
    const tabId = pane?.tab ?? null;
    const tab = tabId ? tabById.get(tabId) ?? null : null;
    const space = tabId ? spaceByTab.get(tabId) ?? null : null;
    const rawTabName = tab?.named && tab.name ? stripSplitCount(tab.name) : "";
    const name = rawTabName || trimCut(pane?.name, NAME_MAX) || trimCut(tr.name, NAME_MAX)
      || taskFromTitle(pane?.title || tr.title, null, pane?.cwd || tr.cwd) || tr.program?.name || bareOf(addr);
    const entry = {
      address: addr,
      bare: bareOf(addr),
      machine: machineOf(addr),
      space: space?.id ?? null,
      spaceName: space?.name ?? "",
      tab: tab?.id ?? tabId ?? null,
      name,
      status: tr.status ?? null,
      alive: true,
      isSelf: Boolean(currentAddress && addr === currentAddress),
      isAgent: false,
      isPaneless: !pane,
    };
    liveByAddr.set(addr, entry);
    remember(cache, entry, now);
  }

  const ctx = { currentSpace, currentMachine: curMachine };

  /** @param {string} rawToken */
  const lookup = (rawToken) => {
    const token = String(rawToken ?? "").trim();
    if (!token || !SESSION_EXACT_RE.test(token)) return null;
    const candidates = token.includes("/") || !curMachine ? [token] : [`${curMachine}/${token}`, token];
    for (const c of candidates) {
      const live = liveByAddr.get(c);
      if (live) return { entry: live, alive: true };
    }
    if (cache) {
      for (const c of candidates) {
        const cached = cache.get(c);
        if (cached) return { entry: cached, alive: false };
      }
    }
    return null;
  };

  /**
   * Resolves a candidate short code (`t242`, `omac/t12`) against live/cached sessions.
   * @param {string} rawToken
   * @param {string} [beforeText]
   */
  const resolve = (rawToken, beforeText = "") => {
    const found = lookup(rawToken);
    if (!found) return null;
    const { entry, alive } = found;
    const baseLabel = contextualLabel(entry, ctx) || entry.bare;
    const repeated = alreadyNamedBefore(beforeText, entry.name);
    const showWithCode = baseLabel && !sameCi(baseLabel, entry.bare) && !sameCi(baseLabel, entry.address);
    const linkLabel = repeated
      ? entry.bare
      : showWithCode
        ? `${baseLabel} (${entry.bare})`
        : baseLabel;
    const closedLabel = repeated
      ? `${entry.bare} (closed)`
      : `${baseLabel} (closed)`;
    const selfLabel = repeated
      ? `${entry.bare} (this session)`
      : `${baseLabel} (this session)`;
    return {
      ...entry,
      alive,
      label: baseLabel,
      linkLabel,
      closedLabel,
      selfLabel,
    };
  };

  /**
   * Compact fingerprint of every verified session referenced in `text`, or "" when none match.
   * Used by retained CodeView markdown blocks to refresh automatically on tab renames or close.
   * @param {string} text
   * @returns {string}
   */
  const signatureFor = (text) => {
    const tokens = extractSessionTokens(text);
    if (!tokens.length) return "";
    /** @type {string[]} */
    const parts = [];
    for (let i = 0; i < tokens.length; i++) {
      const info = resolve(tokens[i]);
      if (info) parts.push(`${info.address}:${info.alive ? 1 : 0}:${info.isSelf ? 1 : 0}:${info.label}`);
    }
    if (!parts.length) return "";
    if (parts.length > 1) parts.sort();
    return parts.join("|");
  };

  return { resolve, signatureFor };
}

/**
 * Rewrites verified session short codes in Markdown prose (both inline code `` `t242` `` and bare `t242`)
 * into clickable `[↗ Label (t242)](herdr-session:t242)` links, skipping fences, indented code, existing
 * Markdown links, autolinks, and URLs.
 * @param {string} text
 * @param {((token: string, beforeText?: string) => any) | null | undefined} resolve
 * @returns {string}
 */
export function linkSessions(text, resolve) {
  const src = String(text ?? "");
  if (!src || typeof resolve !== "function") return src;
  // Fast path: skip line splitting & regex scanning when no candidate session token appears anywhere in `src`,
  // or when none of the candidate tokens resolves to a known session.
  const candidates = extractSessionTokens(src);
  if (!candidates.length) return src;
  let anyKnown = false;
  for (let i = 0; i < candidates.length; i++) {
    if (resolve(candidates[i])) { anyKnown = true; break; }
  }
  if (!anyKnown) return src;
  /** @type {string | null} */
  let fence = null;
  const formatMatch = (/** @type {any} */ info, /** @type {boolean} */ inCode) => {
    if (!info.alive) {
      const lbl = sanitizeLabel(info.closedLabel);
      return inCode ? `\`${lbl}\`` : lbl;
    }
    if (info.isSelf) {
      const lbl = sanitizeLabel(info.selfLabel);
      return inCode ? `\`${lbl}\`` : lbl;
    }
    return `[↗ ${sanitizeLabel(info.linkLabel)}](${sessionHref(info.address)})`;
  };
  return src.split("\n").map((line) => {
    const f = FENCE.exec(line);
    if (fence) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length) fence = null;
      return line;
    }
    if (f) { fence = f[1]; return line; }
    if (/^( {4}|\t)/.test(line)) return line;
    let out = "";
    let at = 0;
    const bareReplace = (/** @type {string} */ seg, /** @type {number} */ segOffset) => seg.replace(SESSION_TOKEN_RE, (whole, token, idx) => {
      const info = resolve(token, line.slice(0, segOffset + idx));
      return info ? formatMatch(info, false) : whole;
    });
    for (const m of line.matchAll(SKIP)) {
      const mIdx = m.index ?? 0;
      out += bareReplace(line.slice(at, mIdx), at);
      const code = m[1] ? m[2].trim() : null;
      if (code && SESSION_EXACT_RE.test(code)) {
        const info = resolve(code, line.slice(0, mIdx));
        out += info ? formatMatch(info, true) : m[0];
      } else {
        out += m[0];
      }
      at = mIdx + m[0].length;
    }
    return out + bareReplace(line.slice(at), at);
  }).join("\n");
}

/**
 * Resolves the Herdr command sequence to jump to `address`, respecting `herdr-chat` Chat-vs-Terminal
 * faces, cross-space / cross-tab switches, and paneless background sub-agents.
 * @param {string} address
 * @param {{
 *   agents?: any[],
 *   terminals?: any[],
 *   spaces?: any[],
 *   panes?: any[],
 *   chatPanes?: Record<string, string> | null,
 *   chatViews?: Record<string, string> | null,
 *   chatFaces?: Record<string, any> | null,
 * }} [state]
 * @returns {{ ok: true, commands: Array<[string, Record<string, unknown>]>, label: string } | { ok: false, reason: string }}
 */
export function resolveSessionTarget(address, {
  agents: allAgents = [],
  terminals: allTerminals = [],
  spaces: allSpaces = [],
  panes: allPanes = [],
  chatPanes = null,
  chatViews = null,
  chatFaces = null,
} = {}) {
  const addr = String(address ?? "").trim();
  if (!addr) return { ok: false, reason: "Missing session address" };

  const agent = (allAgents ?? []).find((a) => a?.address === addr) ?? null;
  const term = (allTerminals ?? []).find((t) => t?.address === addr && (!t.state || t.state === "live")) ?? null;
  if (!agent && !term) return { ok: false, reason: `Session ${addr} is no longer open` };

  const pane = (agent?.pane ? (allPanes ?? []).find((p) => p?.pane === agent.pane) : null)
    ?? (allPanes ?? []).find((p) => p?.terminal === addr)
    ?? null;
  const tabId = agent?.tab ?? pane?.tab ?? null;
  const space = (agent?.space ? (allSpaces ?? []).find((s) => s?.id === agent.space) : null)
    ?? (tabId ? (allSpaces ?? []).find((s) => (s?.tabs ?? []).some((/** @type {any} */ tb) => tb?.id === tabId)) : null)
    ?? null;

  /** @type {Array<[string, Record<string, unknown>]>} */
  const commands = [];
  if (space && !space.active) commands.push(["space.select", { id: space.id }]);
  if (tabId) {
    const tab = space?.tabs?.find((/** @type {any} */ tb) => tb?.id === tabId);
    if (tab && tab.active === false) commands.push(["tab.select", { id: tabId }]);
  }

  if (agent) {
    const rawFace = chatFaces && typeof chatFaces === "object" ? chatFaces[addr] : null;
    const face = typeof rawFace === "string" ? rawFace : rawFace?.face;
    if (face !== "terminal") {
      const cp = (allPanes ?? []).find((p) => p && p.terminal == null && (!tabId || p.tab === tabId)
        && ((chatPanes && typeof chatPanes === "object" && chatPanes[p.pane] === addr)
          || (chatViews && typeof chatViews === "object" && chatViews[p.pane] === addr)));
      if (cp?.pane) {
        commands.push(["pane.focus", { pane: cp.pane }]);
        return { ok: true, commands, label: agent.tab_name || space?.name || addr };
      }
    }
    if (pane?.pane || agent.pane) {
      commands.push(["pane.focus", { pane: pane?.pane ?? agent.pane }]);
    } else {
      commands.push(["agent.focus", { terminal: addr }]);
    }
    return { ok: true, commands, label: agent.tab_name || space?.name || addr };
  }

  if (pane?.pane) {
    commands.push(["pane.focus", { pane: pane.pane }]);
  } else {
    commands.push(["terminal.peek", { terminal: addr }]);
  }
  return { ok: true, commands, label: term?.name || space?.name || addr };
}
