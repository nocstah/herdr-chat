// Text selection state and actions for chat prose (rich.js and cards.js TextViews).
// Herdr 0.1.18+ reports settled selections through TextView.on_selection_change({ text, range, position }),
// so copy, right-click menus, and quoting read the live selection directly without shelling out or touching
// the system clipboard.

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

/** A message's right-click menu: Copy for the active selection (its start in the label), Copy message, and Copy original when simplified.
 *  @param {string | null} selection @param {string | null | undefined} message @param {string | null | undefined} [original] */
export function messageMenuItems(selection, message, original = null) {
  /** @type {{ id: string, label: string, text: string }[]} */
  const items = [];
  if (selection) {
    const flat = selection.replace(/\s+/g, " ").trim();
    items.push({ id: "copy", label: `Copy “${flat.length > 28 ? flat.slice(0, 27) + "…" : flat}”`, text: selection });
  }
  if (message) items.push({ id: "copy-message", label: original && original !== message ? "Copy plain message" : "Copy message", text: message });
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
const GENERIC_IN_PROGRESS_RE = /^(?:Working|Thinking|Running command)$/i;

/** Returns the Activity log entries to display/copy, stripping trailing generic in-progress
 *  placeholders (`Working...`, `Thinking...`, `Running command...`) once the turn has finished.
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
    if (!GENERIC_IN_PROGRESS_RE.test(stem)) break;
    end--;
  }
  return end === entries.length ? entries : entries.slice(0, end);
}
