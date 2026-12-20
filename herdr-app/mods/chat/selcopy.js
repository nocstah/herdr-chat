// Text selection state and actions for chat prose (rich.js and cards.js TextViews).
// Herdr 0.1.18+ reports settled selections through TextView.on_selection_change({ text, range, position }),
// so copy, right-click menus, and quoting read the live selection directly without shelling out or touching
// the system clipboard.
import { formatForChat } from "./chat-copy.js";
import { isSystemItem } from "./envelopes.js";

/**
 * Updates the active TextView selection snapshot.
 * Only clears when `viewId` matches the currently tracked view so a blur/clear from a previously
 * selected TextView cannot clobber a newer selection in another TextView.
 *
 * @typedef {{ viewId: string, itemId: string | null, text: string, markdown: string | null, range: { start: number, end: number } | null, position: { x: number, y: number } | null }} ChatSelection
 * @param {ChatSelection | null | undefined} current
 * @param {string} viewId
 * @param {{ text?: string, range?: { start: number, end: number } | null, position?: { x: number, y: number } | null } | null | undefined} sel
 * @param {{ itemId?: string | null, source?: string | null }} [meta]
 * @returns {ChatSelection | null}
 */
export function updateSelection(current, viewId, sel, meta = {}) {
  const text = typeof sel?.text === "string" ? sel.text : "";
  if (!text) return current?.viewId === viewId ? null : (current ?? null);
  const src = typeof meta.source === "string" ? meta.source : null;
  const r = sel?.range;
  const markdown = src != null && r && Number.isInteger(r.start) && Number.isInteger(r.end)
    && r.start >= 0 && r.end <= src.length && r.end > r.start
    ? src.slice(r.start, r.end)
    : null;
  return {
    viewId,
    itemId: meta.itemId ?? null,
    text,
    markdown,
    range: r ? { start: r.start, end: r.end } : null,
    position: sel?.position ? { x: sel.position.x, y: sel.position.y } : null,
  };
}

/**
 * Updates the active CodeView selection snapshot.
 * Only clears when `key` matches the currently tracked code block so a clear/blur from a
 * previously selected code block cannot clobber a newer selection in another block.
 *
 * @typedef {{ key: string, itemId: string | null, text: string, lang: string | null, position: { x: number, y: number } | null }} CodeSelection
 * @param {CodeSelection | null | undefined} current
 * @param {string} key
 * @param {{ text?: string, itemId?: string | null, lang?: string | null, position?: { x: number, y: number } | null } | null | undefined} sel
 * @returns {CodeSelection | null}
 */
export function updateCodeSelection(current, key, sel) {
  const text = typeof sel?.text === "string" ? sel.text : "";
  if (!text.trim()) return current?.key === key ? null : (current ?? null);
  return {
    key,
    itemId: sel?.itemId ?? null,
    text,
    lang: typeof sel?.lang === "string" && sel.lang ? sel.lang : null,
    position: sel?.position ? { x: sel.position.x, y: sel.position.y } : null,
  };
}

/**
 * Whether a timeline item represents output from an agent (assistant reply, thinking,
 * custom agent output, or a subagent report card — never the user's own prompt bubble).
 * @param {{ kind?: string, from?: string | null, text?: string | null } | null | undefined} item
 * @returns {boolean}
 */
export function isAgentOutputItem(item) {
  if (!item || typeof item !== "object") return false;
  if (item.kind === "assistant" || item.kind === "thinking" || item.kind === "custom") return true;
  if (item.kind === "user") {
    return Boolean(item.from) || /^\s*<hc\s+from="[^"]*"/.test(String(item.text ?? "")) || isSystemItem(item);
  }
  return false;
}

/**
 * Resolves the active agent-output selection eligible for the floating "Ctrl+L to add to chat"
 * notification and shortcut. Returns `null` when nothing is selected or only the user's own
 * message bubble is selected.
 *
 * @typedef {{ kind: "text" | "code", itemId: string | null, text: string, markdown: string | null, lang: string | null, position: { x: number, y: number } | null, inTimeline: boolean }} AgentChatSelection
 * @param {ChatSelection | null | undefined} textSel
 * @param {CodeSelection | null | undefined} codeSel
 * @param {(id: string) => { kind?: string, from?: string | null, text?: string | null } | null | undefined} [getItem]
 * @returns {AgentChatSelection | null}
 */
export function agentSelectionForChat(textSel, codeSel, getItem) {
  if (codeSel?.text?.trim()) {
    const item = codeSel.itemId && typeof getItem === "function" ? getItem(codeSel.itemId) : null;
    if (!item || isAgentOutputItem(item)) {
      return {
        kind: "code",
        itemId: codeSel.itemId ?? null,
        text: codeSel.text,
        markdown: null,
        lang: codeSel.lang ?? null,
        position: codeSel.position ? { x: codeSel.position.x, y: codeSel.position.y } : null,
        inTimeline: true,
      };
    }
  }
  if (textSel?.text?.trim()) {
    if (textSel.itemId === "activity") {
      return {
        kind: "text",
        itemId: "activity",
        text: textSel.text,
        markdown: textSel.markdown ?? null,
        lang: null,
        position: textSel.position ? { x: textSel.position.x, y: textSel.position.y } : null,
        inTimeline: false,
      };
    }
    const item = textSel.itemId && typeof getItem === "function" ? getItem(textSel.itemId) : null;
    if (isAgentOutputItem(item)) {
      return {
        kind: "text",
        itemId: textSel.itemId ?? null,
        text: textSel.text,
        markdown: textSel.markdown ?? null,
        lang: null,
        position: textSel.position ? { x: textSel.position.x, y: textSel.position.y } : null,
        inTimeline: true,
      };
    }
  }
  return null;
}

/**
 * Formats an agent-output selection as a Markdown blockquote for the chat composer.
 * Preserves Markdown formatting on prose selections; wraps single-line code selections in
 * inline code and multi-line code selections in a fenced code block inside the quote.
 *
 * @param {{ kind?: "text" | "code", text?: string | null, markdown?: string | null, lang?: string | null } | null | undefined} sel
 * @returns {string}
 */
export function formatSelectionQuote(sel) {
  if (!sel) return "";
  if (sel.kind === "code") {
    const body = String(sel.text ?? "").replace(/^(?:[ \t]*\r?\n)+|(?:\r?\n[ \t]*)+$/g, "");
    if (!body.trim()) return "";
    if (!body.includes("\n")) {
      const one = body.trim();
      const maxTicks = Math.max(0, ...(one.match(/`+/g) ?? []).map((s) => s.length));
      const ticks = "`".repeat(maxTicks + 1);
      const pad = one.startsWith("`") || one.endsWith("`") ? " " : "";
      return `> ${ticks}${pad}${one}${pad}${ticks}`;
    }
    const maxTicks = Math.max(0, ...(body.match(/`+/g) ?? []).map((s) => s.length));
    const fence = "`".repeat(Math.max(3, maxTicks + 1));
    const lang = String(sel.lang ?? "").replace(/[^a-z0-9_+#.-]/gi, "");
    const fenced = `${fence}${lang}\n${body}\n${fence}`;
    return fenced.split("\n").map((l) => (l.trim() ? `> ${l}` : ">")).join("\n");
  }
  const raw = String(sel.markdown ?? sel.text ?? "").trim();
  if (!raw) return "";
  return raw.split("\n").map((l) => (l.trim() ? `> ${l}` : ">")).join("\n");
}

/**
 * Appends a formatted quote block to the current composer draft, leaving a blank line
 * after it so the user can immediately type a question or instruction.
 *
 * @param {string | null | undefined} draft
 * @param {string} quoteBlock
 * @returns {string}
 */
export function appendQuoteToDraft(draft, quoteBlock) {
  const base = String(draft ?? "").trimEnd();
  if (!quoteBlock) return String(draft ?? "");
  return `${base ? `${base}\n\n` : ""}${quoteBlock}\n\n`;
}

/**
 * Computes `{ left, top }` (in timeline-local layout pixels) for the floating selection
 * notification pill, or `null` when it should dock centered above the composer instead
 * (e.g. Select-All with no pointer position, unknown bounds, or scrolled out of view).
 *
 * Uses `bounds.width / viewW` to self-calibrate against Herdr's UI zoom regardless of
 * whether pointer/bounds coordinates are reported in zoomed or layout pixels.
 *
 * @param {{
 *   position: { x: number, y: number } | null | undefined,
 *   bounds: { x: number, y: number, width: number, height: number } | null | undefined,
 *   zoom?: number,
 *   viewW: number,
 *   viewH: number,
 *   scrollDelta?: number,
 *   pillW?: number,
 *   pillH?: number,
 * }} opts
 * @returns {{ left: number, top: number } | null}
 */
export function placeSelectionPill({ position, bounds, zoom = 1, viewW, viewH, scrollDelta = 0, pillW = 190, pillH = 28 }) {
  if (!position || !bounds || !(viewW > 0) || !(viewH > 0)) return null;
  const fallbackZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const scale = bounds.width > 0 ? bounds.width / viewW : fallbackZoom;
  if (!(scale > 0) || !Number.isFinite(scale)) return null;
  const localX = (position.x - bounds.x) / scale;
  const localY = (position.y - bounds.y) / scale - (Number.isFinite(scrollDelta) ? scrollDelta : 0);
  if (localX < -40 || localX > viewW + 40) return null;
  if (localY < -20 || localY > viewH + 20) return null;
  const EDGE = 12;
  const GAP = 14;
  const maxLeft = Math.max(EDGE, viewW - pillW - EDGE);
  const left = Math.max(EDGE, Math.min(maxLeft, localX - pillW / 2));
  let top = localY + GAP;
  if (top + pillH > viewH - EDGE) top = localY - pillH - GAP;
  const maxTop = Math.max(EDGE, viewH - pillH - EDGE);
  top = Math.max(EDGE, Math.min(maxTop, top));
  return { left: Math.round(left), top: Math.round(top) };
}

/**
 * Picks the passage to quote for an assistant message:
 * 1. The live selection inside that message (preferring its Markdown slice when available),
 * 2. Else a clipboard snippet that matches part of the message (`plainText` fallback),
 * 3. Else `null` (caller quotes the whole message).
 *
 * @param {ChatSelection | null | undefined} sel
 * @param {string | null | undefined} itemId
 * @param {string} whole
 * @param {string | null | undefined} clipboard
 * @param {(s: string) => string} plainText
 * @returns {{ body: string, source: "selection" | "clipboard" } | null}
 */
export function selectionForQuote(sel, itemId, whole, clipboard, plainText) {
  if (sel?.text && (!sel.itemId || sel.itemId === itemId)) {
    const picked = (sel.markdown ?? sel.text).trim();
    if (picked) return { body: picked, source: "selection" };
  }
  const clip = String(clipboard ?? "").trim();
  if (clip && plainText(clip).length >= 8 && clip.length < whole.length && plainText(whole).includes(plainText(clip))) {
    return { body: clip, source: "clipboard" };
  }
  return null;
}

/** Extracts the displayed error message for an assistant item, or null when the turn didn't error.
 *  @param {{ stopReason?: string | null, error?: string | null } | null | undefined} it
 *  @returns {string | null} */
export function assistantErrorText(it) {
  if (!it || it.stopReason === "aborted") return null;
  if (it.error || it.stopReason === "error") return it.error || "The model returned an error";
  return null;
}

/** Full copyable text for an assistant item: shown answer prose plus any turn error message.
 *  @param {{ text?: string | null, stopReason?: string | null, error?: string | null } | null | undefined} it
 *  @param {string | null | undefined} [displayText]
 *  @returns {string} */
export function assistantCopyText(it, displayText = undefined) {
  const body = typeof displayText === "string" ? displayText : String(it?.text ?? "");
  const err = assistantErrorText(it);
  return [body, err].filter((s) => typeof s === "string" && s.trim().length > 0).join("\n\n");
}

/** Plain text of a timeline notice item (supports both `it.spans` and `it.text`).
 *  @param {{ text?: string | null, spans?: Array<{ text?: string }> | null } | null | undefined} it
 *  @returns {string} */
export function noticeText(it) {
  if (!it) return "";
  if (Array.isArray(it.spans) && it.spans.length) return it.spans.map((s) => s?.text ?? "").join("");
  return String(it.text ?? "");
}

/** Formats a plan card (explanation + step list) into copyable plain text.
 *  @param {{ explanation?: string | null, steps?: Array<{ status?: string, text?: string }> | null } | null | undefined} it
 *  @returns {string} */
export function planCopyText(it) {
  if (!it) return "";
  const parts = [];
  if (typeof it.explanation === "string" && it.explanation.trim()) parts.push(it.explanation.trim());
  const mark = (st) => (st === "completed" ? "[x]" : st === "in_progress" ? "[~]" : st === "failed" ? "[!]" : st === "skipped" ? "[-]" : "[ ]");
  const lines = (it.steps ?? [])
    .filter((s) => s && typeof s.text === "string" && s.text.trim())
    .map((s) => `${mark(s.status)} ${s.text.trim()}`);
  if (lines.length) parts.push(lines.join("\n"));
  return parts.join("\n\n");
}

/** Formats a quota / fatal CLI warning card into copyable plain text.
 *  @param {{ title?: string | null, message?: string | null, errorId?: string | null } | null | undefined} w
 *  @returns {string} */
export function quotaErrorCopyText(w) {
  if (!w) return "";
  const title = typeof w.title === "string" ? w.title.trim() : "";
  const msg = typeof w.message === "string" ? w.message.trim() : "";
  const errId = typeof w.errorId === "string" ? w.errorId.trim() : "";
  const parts = [];
  if (title) parts.push(title);
  if (msg && msg.toLowerCase() !== title.toLowerCase()) parts.push(msg);
  if (errId) parts.push(`Error ID: ${errId}`);
  return parts.join("\n");
}

/** Formats a tool card (command/title, args/script, and output) into copyable plain text.
 *  @param {any} it
 *  @param {string | null} [fullText]
 *  @returns {string} */
export function toolCopyText(it, fullText = null) {
  if (!it) return "";
  const d = it.detail ?? null;
  const parts = [];
  if (d?.type === "bash" && typeof d.command === "string" && d.command.trim()) {
    parts.push(`$ ${d.command.trim()}`);
  } else if (typeof it.title === "string" && it.title.trim()) {
    parts.push(it.title.trim());
  } else if (typeof it.name === "string" && it.name.trim()) {
    parts.push(it.name.trim());
  }
  if (d?.type === "script" && typeof d.code === "string" && d.code.trim()) {
    parts.push(d.code.trimEnd());
  } else if (d?.type === "edit" && typeof d.diff === "string" && d.diff.trim()) {
    parts.push(d.diff.trimEnd());
  } else if (d?.type === "edit" && Array.isArray(d.diffLines) && d.diffLines.length) {
    const diffText = d.diffLines
      .filter((l) => l && l.kind !== "meta")
      .map((l) => {
        const prefix = l.kind === "add" ? "+" : l.kind === "del" ? "-" : l.kind === "hunk" ? "" : " ";
        const text = Array.isArray(l.spans) ? l.spans.map((s) => s?.text ?? "").join("") : "";
        return `${prefix}${text}`;
      })
      .join("\n")
      .trimEnd();
    if (diffText) parts.push(diffText);
  } else if (typeof it.args === "string" && it.args.trim() && it.args.trim() !== "{}" && d?.type !== "bash") {
    parts.push(it.args.trim());
  }
  const out = fullText ?? it.output ?? "";
  if (typeof out === "string" && out.trim()) parts.push(out.trimEnd());
  return parts.join("\n\n");
}

/** A message's right-click menu: Copy for the active selection (its start in the label), Copy message, Copy for chat, and Copy original when simplified.
 *  @param {string | null} selection @param {string | null | undefined} message @param {string | null | undefined} [original] */
export function messageMenuItems(selection, message, original = null) {
  /** @type {{ id: string, label: string, text: string, icon?: string }[]} */
  const items = [];
  if (selection) {
    const flat = selection.replace(/\s+/g, " ").trim();
    items.push({ id: "copy", label: `Copy “${flat.length > 28 ? flat.slice(0, 27) + "…" : flat}”`, text: selection });
  }
  if (message) {
    items.push({ id: "copy-message", label: original && original !== message ? "Copy plain message" : "Copy message", text: message });
    const chatText = formatForChat(message);
    if (chatText) {
      items.push({ id: "copy-chat", label: "Copy for chat", text: chatText, icon: "message-circle" });
    }
  }
  if (original && original !== message) items.push({ id: "copy-original", label: "Copy original", text: original });
  return items;
}

/** An activity row's right-click menu: Copy for the active selection, Copy entry, and Copy all activity.
 *  @param {string | null | undefined} selection
 *  @param {string | null | undefined} entry
 *  @param {string | null | undefined} all */
export function activityMenuItems(selection, entry, all) {
  /** @type {{ id: string, label: string, text: string }[]} */
  const items = [];
  if (selection) {
    const flat = selection.replace(/\s+/g, " ").trim();
    items.push({ id: "copy", label: `Copy “${flat.length > 28 ? flat.slice(0, 27) + "…" : flat}”`, text: selection });
  }
  if (entry) items.push({ id: "copy-entry", label: "Copy entry", text: entry });
  if (all && all !== entry) items.push({ id: "copy-all", label: "Copy all activity", text: all });
  return items;
}

/** Formats activity log entries for clipboard copy (`HH:MM:SS  text`, one per line).
 *  @param {Array<{ ts?: number, text?: string }>} entries
 *  @returns {string} */
export function formatActivityLog(entries) {
  if (!Array.isArray(entries) || !entries.length) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return entries
    .filter((e) => e && typeof e.text === "string" && e.text.trim())
    .map((e) => {
      if (typeof e.ts === "number" && Number.isFinite(e.ts)) {
        const d = new Date(e.ts);
        return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}  ${e.text}`;
      }
      return e.text;
    })
    .join("\n");
}

/** Stable per-entry TextView IDs for the Activity log so selections survive ticks and log rotation.
 *  @param {Array<{ ts?: number }>} entries
 *  @returns {string[]} */
export function activityRowIds(entries) {
  if (!Array.isArray(entries)) return [];
  const seen = new Map();
  return entries.map((e, i) => {
    const key = typeof e?.ts === "number" && Number.isFinite(e.ts) ? String(e.ts) : `i${i}`;
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    return `act-md-${key}-${n}`;
  });
}

const TRAILING_ELAPSED_RE = /(?:\s*[·•—–-]\s*|\s+)\(?((?:\d+h\s*)?(?:\d+m\s*)?\d+(?:\.\d+)?s)\)?\s*$/i;
const TRAILING_DOTS_RE = /(?:\.{3}|…)\s*$/;
const LEADING_STEP_PREFIX_RE = /^\d+\/\d+\s+steps?\s*[·•]\s*/i;
const GENERIC_IN_PROGRESS_RE = /^(?:Working|Loading|Thinking|Running command)$/i;

/** Returns the Activity log entries to display/copy, stripping trailing generic in-progress
 *  placeholders (`Working...`, `Loading...`, `Thinking...`, `Running command...`) once the turn has finished.
 *  @param {Array<{ ts?: number, text?: string, kind?: string }> | null | undefined} entries
 *  @param {boolean} working */
export function visibleActivityEntries(entries, working) {
  if (!Array.isArray(entries) || !entries.length) return [];
  if (working) return entries;
  let end = entries.length;
  while (end > 0) {
    const e = entries[end - 1];
    if (!e || (e.kind ?? "status") !== "status") break;
    let stem = String(e.text ?? "").trim();
    for (let i = 0; i < 3; i++) {
      const next = stem.replace(TRAILING_ELAPSED_RE, "").replace(TRAILING_DOTS_RE, "").trim();
      if (next === stem) break;
      stem = next;
    }
    const body = stem.replace(LEADING_STEP_PREFIX_RE, "").trim();
    if (!GENERIC_IN_PROGRESS_RE.test(body)) break;
    end--;
  }
  return end === entries.length ? entries : entries.slice(0, end);
}
