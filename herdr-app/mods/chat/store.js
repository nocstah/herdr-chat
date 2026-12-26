// The client's copy of the chat: ChatState and the timeline items, applied
// from the host's snapshot and patch records (protocol.md "Records").

import { typedText } from "./util.js";
import { pickEditableQueuedForUp, trackQueueOrder } from "./queue-logic.js";
import { isSystemItem } from "./envelopes.js";
import { packToolLines } from "./packed-lines.js";

export const EMPTY_STATE = {
  phase: "starting", error: null, cwd: "", sessionFile: null, sessionName: null, agentVersion: null,
  model: null, billing: null, thinking: null, plan: null, usage: null, queue: { steering: [], followUp: [] }, dialog: null,
  dialogsPending: 0, statuses: [], widgets: [], title: null, editorText: null, commands: [], quotaWarning: null,
  activityText: null, activityLog: [], swarm: null, artifacts: [], btw: null, modUi: null, media: [], shared: null,
};

// A chat's copy keeps only its newest items. The host's snapshot holds the newest 200, but every patch added its
// new items for good, so a working chat grew without end (tool output, diffs and code as styled spans) until the
// window's shared mod heap (256 MB) was full and every mod in the window stopped rendering. Older items come back
// through `history` when scrolled to (main.js fetchOlder), as after a snapshot.
// No more than a snapshot's 200: drawn, an item costs ~22 KB of the shared heap (measured 2026-12-10, 7 chats of 200
// items = 31 MB), so 400 a chat let a window's chats reach ~80 MB before any trim.
export const KEEP_ITEMS = 150;
export const TRIM_AT = 200; // trims in batches: the index is rebuilt about once per 50 new items
// Hard ceiling on items held to keep the viewport filled when collapsed work groups pack hundreds of
// tool calls into one short row; past this, trim anyway so the window's shared mod heap stays bounded.
export const MAX_VIEW_ITEMS = 600;
const TRIM_ANYWAY_AT = 2000; // past this, an item still changing doesn't hold the trim back

/** Still changing: its later patches would land at the end if it were dropped. */
const unfinished = (it) => it?.streaming === true || (it?.kind === "tool" && (it.status === "pending" || it.status === "running"));

export class Store {
  constructor() {
    this.state = { ...EMPTY_STATE };
    this.items = [];
    this.index = new Map();
    this.hasOlder = false;
    this.seq = null;
    this.version = 0; // bumps on every change
    this.snapshots = 0;
    this.liveUserSeq = 0; // bumps only when patch() appends a brand-new live user item (never on prepend/trim)
    this.loaded = false;
    /** Chronological arrival order of editable queued ids (for Arrow Up). @type {string[]} */
    this.queueOrder = [];
  }

  reindex() {
    this.index = new Map(this.items.map((it, i) => [it.id, i]));
  }

  snapshot(rec) {
    this.state = { ...EMPTY_STATE, ...(rec.state ?? {}) };
    this.items = rec.items ?? [];
    this.items.forEach(packToolLines);
    this.hasOlder = Boolean(rec.hasOlder);
    this.seq = rec.seq ?? null;
    this.queueOrder = trackQueueOrder([], this.state.queue, { reset: true });
    this.reindex();
    this.snapshots++;
    this.loaded = true;
    this.version++;
  }

  // false: a gap in seq (the caller resyncs for a fresh snapshot).
  patch(rec) {
    if (this.seq != null && rec.seq != null && rec.seq !== this.seq + 1) return false;
    this.seq = rec.seq ?? this.seq;
    if (rec.state) {
      const next = { ...this.state };
      for (const [k, v] of Object.entries(rec.state)) next[k] = v;
      this.state = next;
      if ("queue" in rec.state) this.queueOrder = trackQueueOrder(this.queueOrder, this.state.queue);
    }
    for (const it of rec.upsert ?? []) {
      packToolLines(it);
      const i = this.index.get(it.id);
      if (i === undefined) {
        this.index.set(it.id, this.items.length);
        this.items.push(it);
        if (it?.kind === "user") this.liveUserSeq++;
      } else this.items[i] = it;
    }
    if (rec.remove?.length) {
      const gone = new Set(rec.remove);
      this.items = this.items.filter((it) => !gone.has(it.id));
      this.reindex();
    }
    this.version++;
    return true;
  }

  // Older items from `history`, in front.
  prepend(items, hasOlder) {
    const known = new Set(this.items.map((it) => it.id));
    this.items = [...items.filter((it) => !known.has(it.id)).map(packToolLines), ...this.items];
    this.hasOlder = Boolean(hasOlder);
    this.reindex();
    this.version++;
  }

  /**
   * Drops the oldest items past `keep` once there are more than `at`, stopping before:
   * - `minIndex` (the earliest item needed to keep the timeline viewport + overscan filled,
   *   up to `maxView` items so dense collapsed work groups never bounce trim <-> history);
   * - the oldest item still changing (up to TRIM_ANYWAY_AT items).
   * Returns the dropped items.
   */
  trim(keep = KEEP_ITEMS, at = TRIM_AT, { minIndex = Infinity, maxView = MAX_VIEW_ITEMS } = {}) {
    if (this.items.length <= at) return [];
    let cut = this.items.length - keep;
    if (this.items.length <= maxView && Number.isFinite(minIndex)) {
      cut = Math.min(cut, Math.max(0, Math.floor(minIndex)));
    }
    if (this.items.length <= TRIM_ANYWAY_AT) {
      const open = this.items.findIndex((it, i) => i < cut && unfinished(it));
      if (open >= 0) cut = open;
    }
    if (cut <= 0) return [];
    const dropped = this.items.slice(0, cut);
    this.items = this.items.slice(cut);
    this.hasOlder = true;
    this.reindex();
    this.version++;
    return dropped;
  }

  get(id) {
    const i = this.index.get(id);
    return i === undefined ? null : this.items[i];
  }

  working() {
    return this.state.phase === "working" || this.state.phase === "compacting";
  }

  // The most recent editable queued message (for Up on an empty composer), or null.
  editableQueuedForUp() {
    return pickEditableQueuedForUp(this.state.queue, this.queueOrder);
  }

  // The prompts the user sent from the composer, newest first (for Up).
  sentPrompts() {
    const out = [];
    for (let i = this.items.length - 1; i >= 0; i--) {
      const it = this.items[i];
      const text = it.kind === "user" ? typedText(it) : "";
      if (it.kind === "user" && !isSystemItem(it) && (it.source === "composer" || it.source === "queued") && text && out[out.length - 1] !== text) out.push(text);
    }
    return out;
  }

  lastAssistantText() {
    for (let i = this.items.length - 1; i >= 0; i--) if (this.items[i].kind === "assistant" && this.items[i].text) return this.items[i].text;
    return null;
  }
}
