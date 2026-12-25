// Conversation-local UI state. The only persisted content is a user's unsent
// draft, on this PC, when they explicitly enable saving. Never an agent's reply.
const KEEP = 14 * 86400000;
const LIMIT = 64 * 1024;

// readTextFile is capped at 1 MiB of UTF-8, not one million JS code units.
function draftList(entries) {
  const kept = [];
  let bytes = 2;
  for (const entry of entries.slice(0, 50)) {
    const json = JSON.stringify(entry);
    let size = kept.length ? 1 : 0;
    for (const ch of json) {
      const n = ch.codePointAt(0);
      size += n < 128 ? 1 : n < 2048 ? 2 : n <= 65535 ? 3 : 4;
    }
    if (bytes + size > 1024 * 1024) break;
    bytes += size;
    kept.push(json);
  }
  return "[" + kept.join(",") + "]";
}

export function draftKey(v) {
  const file = v.store.state.sessionFile;
  if (!file || typeof file !== "string" || v.sub || v.sharedChat || v.store.state.shared || v.peekMode || !v.place || v.remoteMachine()) return null;
  return JSON.stringify([v.providerId(), file]);
}

export function composeDraft(v) {
  const c = v.composer;
  if (v.editingQueued || c.history || v.pendingInitialPrompt || v.launch || v.store.state.dialog) return undefined;
  const text = c.value ?? "";
  if (text.length > LIMIT || /-----BEGIN [^\n]*PRIVATE KEY-----|[?#&](?:pair|access_token|token|key)=/i.test(text)) return null;
  // Keep paths only. A file is checked again by the normal attachment flow
  // when Restore is pressed. Audio, paste buffers and pending uploads stay out.
  const files = c.chips.filter(ch => !ch.pending && !ch.error && !ch.audio && ch.kind !== "paste")
    .map(ch => ch.sourcePath ?? ch.rawPath ?? ch.path)
    .filter(p => typeof p === "string" && p.startsWith("/") && p.length <= 4096).slice(0, 16);
  if (!text.trim() && !files.length) return null;
  return { text, files, omitted: c.chips.length > files.length };
}

export function validDraft(d, now) {
  return d && typeof d.id === "string" && d.id && typeof d.key === "string" && typeof d.text === "string" && d.text.length <= LIMIT &&
    Array.isArray(d.files) && d.files.length <= 16 && d.files.every(p => typeof p === "string" && p.startsWith("/") && p.length <= 4096) &&
    Number.isFinite(d.at) && d.at <= now && d.at > now - KEEP && (d.files.length || d.text.trim());
}

// Each write merges the other sessions from disk. CAS prevents an older
// window replacing a newer draft when a second window owns the same chat.
export class DraftShelf {
  constructor(io, path, enabled = () => true) {
    this.enabled = enabled;
    this.io = io;
    this.path = path;
    this.tail = Promise.resolve();
  }
  async read() {
    const raw = await this.io.readTextFile(this.path);
    const list = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(list)) throw Error("Unreadable drafts");
    const now = Date.now();
    const usable = list.filter(d => validDraft(d, now));
    return { raw, list: usable, expired: usable.length !== list.length };
  }
  async get(key) {
    await this.tail;
    const { raw, list, expired } = await this.read();
    if (expired && this.enabled()) {
      // Best effort. A competing writer already prunes expired entries.
      await this.io.writeTextFile(this.path, draftList(list), raw).catch(() => {});
    }
    return list.find(d => d.key === key) ?? null;
  }
  put(key, draft, previous) {
    const save = async () => {
      for (let n = 0; n < 3; n++) {
        const { raw, list } = await this.read();
        const old = list.find(d => d.key === key);
        if ((old?.id ?? null) !== previous) throw Error("Changed in another window");
        const next = list.filter(d => d.key !== key);
        if (draft) next.unshift({ ...draft, key, at: Date.now() });
        if (!this.enabled()) return;
        try {
          await this.io.writeTextFile(this.path, draftList(next), raw ?? null);
          return;
        } catch (err) { if (n === 2) throw err; }
      }
    };
    const result = this.tail.then(save);
    this.tail = result.catch(() => {});
    return result;
  }
  clear() {
    const clear = async () => {
      const raw = await this.io.readTextFile(this.path);
      if (raw) await this.io.writeTextFile(this.path, "[]", raw);
    };
    const result = this.tail.then(clear);
    this.tail = result.catch(() => {});
    return result;
  }
}

const completed = it => it?.kind === "assistant" && !it.parent && !it.streaming && !it.error &&
  !["aborted", "error"].includes(it.stopReason) && typeof it.text === "string" && it.text.trim();

export function catchUp(items, away, now, hasOlder) {
  if (!away || now - away.at < 300000) return null;
  const anchor = away.id ? items.findIndex(x => x.id === away.id && x.ts === away.ts) : -1;
  const replies = items.slice(anchor + 1).filter(it => completed(it) &&
    (anchor >= 0 || it.ts >= away.at || away.streaming === it.id));
  if (!replies.length) return null;
  let words = 0;
  for (const it of replies) {
    const plain = it.text.replace(/[぀-ヿ㐀-鿿가-힯]/gu, () => { words++; return " "; });
    words += plain.match(/[^\s]+/g)?.length ?? 0;
  }
  return { minutes: Math.floor((now - away.at) / 60000), count: replies.length, words, first: replies[0].id,
    partial: anchor < 0 && Boolean(hasOlder), prompt: items.findLast(it => it.kind === "user" && !it.parent && !it.from && it.source !== "system" && it.ts <= away.at)?.id };
}

export function awayMarker(items, at) {
  const last = items.findLast(completed);
  return { at, id: last?.id, ts: last?.ts, streaming: items.findLast(it => !it.parent && it.kind === "assistant" && it.streaming)?.id };
}

// This badge counts replies with a possible reference. Only the picker
// resolves paths and can say which files exist.
export function resourceReplies(items, after) {
  if (!after) return 0;
  let count = 0;
  for (const it of items) {
    if (!(it.ts > after) || !completed(it)) continue;
    const prose = it.text.replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, "");
    if (/https?:\/\/|\blocalhost:\d+|\b[\w.-]+\.(?:mdx?|txt|pdf|html?|docx?|xlsx?|pptx?|png|jpe?g|webp|gif|svg|js|ts|tsx|py|rs|go)\b/i.test(prose)) count++;
  }
  return count;
}

export function deliveryText(disposition) {
  if (disposition === "pending") return "Waiting for the agent to confirm";
  if (["queued", "followUp", "steer"].includes(disposition)) return "Queued";
  if (disposition === "handled") return "Handled";
  return "Sent";
}

export const KEEP_DRAFTS = "herdr-chat.remember-drafts";
const SEEN = "inapse-spaces.resources-seen";

export class ConversationMemory {
  constructor(view, io) {
    this.v = view;
    this.io = io;
    this.shelf = new DraftShelf(io, io.appHome() + "/data/herdr-chat/composer-drafts.json", () => this.enabled());
    this.generation = 0;
    this.active = null;
    this.wasHere = false;
    this.resourceCount = 0;
  }

  enabled() { return this.io.shared(KEEP_DRAFTS) === true; }
  toggle(cx) {
    const on = !this.enabled();
    this.io.setShared(KEEP_DRAFTS, on);
    this.active = null;
    if (!on) {
      cx.spawn(async c => {
        try { await this.shelf.clear(); this.v.flash("Draft saving off · saved drafts cleared", c); }
        catch { this.v.flash("Saving stopped. Could not clear drafts on disk.", c); }
      });
    } else this.v.flash("Saving local drafts for up to 14 days", cx);
    cx.notify();
  }

  syncSession(cx) {
    const v = this.v;
    if (!v.store.loaded || v.peekMode || v.sharedChat || v.sub) return;
    const session = v.store.state.sessionFile;
    if (session && this.session && this.session !== session) {
      this.generation++;
      this.away = this.returned = this.delivery = null;
      this.wasHere = false;
      this.resourceBaseline = this.resourceSeen = this.resourceVersion = null;
      this.resourceCount = 0;
      this.active = null;
      v.inflightSends.clear();
      v.failedSends = [];
      v.retryingSendId = null;
      v.composer.clear();
      v.editingQueued = null;
      cx.notify();
    }
    if (session) this.session = session;
  }

  observe(cx, here, now = Date.now()) {
    const v = this.v;
    this.syncSession(cx);
    if (this.delivery && now >= this.delivery.until) { this.delivery = null; cx.notify(); }
    for (const [id, item] of v.inflightSends) {
      if (now - item.at < 45000) continue;
      v.inflightSends.delete(id);
      v.retainUnconfirmed(item);
      cx.notify();
    }
    if (!v.store.loaded || v.peekMode || v.sharedChat || v.store.state.shared || v.sub) {
      this.active = this.returned = this.away = null;
      return;
    }
    const scope = JSON.stringify([v.remoteMachine(), v.chat]);
    this.resourceBaseline ??= now;
    if (this.wasHere && !here) this.away = awayMarker(v.store.items, now);
    if (!this.wasHere && here && this.away) {
      this.returned = catchUp(v.store.items, this.away, now, v.store.hasOlder);
      this.away = null;
      cx.notify();
    }
    this.wasHere = here;
    if (here) {
      const seen = this.io.shared(SEEN)?.[scope] ?? this.resourceBaseline;
      // Scan a finalized message only once per visit to the picker.
      if (seen !== this.resourceSeen) {
        this.resourceSeen = seen;
        this.candidates = new Map();
        this.resourceVersion = null;
      }
      if (this.resourceVersion !== v.store.version) {
        this.resourceVersion = v.store.version;
        const count = seen ? this.countResources(v.store.items, seen) : 0;
        if (count !== this.resourceCount) { this.resourceCount = count; cx.notify(); }
      }
    }
    this.observeDraft(cx, now);
  }

  countResources(items, seen) {
    let n = 0;
    for (const it of items) {
      if (!(it.ts > seen) || !completed(it)) continue;
      const hit = this.candidates.get(it.id);
      if (!hit || hit.ts !== it.ts) this.candidates.set(it.id, { ts: it.ts, count: resourceReplies([it], seen) });
      n += this.candidates.get(it.id).count;
    }
    if (this.candidates.size > items.length + 32) this.candidates.clear();
    return n;
  }

  observeDraft(cx, now) {
    const key = this.enabled() ? draftKey(this.v) : null;
    if (!key) { this.active = null; return; }
    if (key !== this.active?.key) {
      const a = this.active = { key, sig: "null", loaded: false, id: null };
      cx.spawn(async c => {
        try {
          const saved = await this.shelf.get(key);
          if (this.active !== a || this.v.closed || !this.enabled() || key !== draftKey(this.v)) return;
          a.id = saved?.id ?? null;
          a.saved = saved;
          a.loaded = true;
          if (saved) c.notify();
        } catch { if (this.active === a) this.v.flash("Could not read saved drafts", c); }
      });
      return;
    }
    const a = this.active;
    if (a.saved && !validDraft(a.saved, now)) {
      this.active = null;
      cx.notify();
      return;
    }
    if (!a.loaded || a.saved || a.conflict) return;
    const d = composeDraft(this.v);
    if (d === undefined) return;
    const sig = JSON.stringify(d);
    if (sig === a.sig || (d && now - (a.at ?? 0) < 1000)) return;
    this.save(a, d, sig, now, cx);
  }

  save(a, draft, sig, now, cx) {
    const previous = a.id;
    a.id = draft ? now.toString(36) + "-" + Math.random().toString(36).slice(2) : null;
    a.sig = sig;
    a.at = now;
    const work = this.shelf.put(a.key, draft ? { ...draft, id: a.id } : null, previous);
    cx.spawn(async c => {
      try { await work; }
      catch {
        a.conflict = true;
        if (!this.v.closed && this.active === a) this.v.flash("Draft not saved. Check other open windows.", c);
      }
    });
  }

  remove(cx) {
    const a = this.active;
    if (!a || !a.id || a.conflict || !this.enabled()) return;
    a.saved = null;
    this.save(a, null, "null", Date.now(), cx);
    cx.notify();
  }

  restore(cx) {
    const a = this.active, v = this.v;
    if (!validDraft(a?.saved, Date.now()) || !this.enabled() || a.key !== draftKey(v) || v.store.state.dialog || v.launch || v.editingQueued) return;
    if (v.composer.value || v.composer.chips.length) { v.flash("Clear the current message before restoring", cx); return; }
    const d = a.saved;
    a.saved = null;
    v.composer.set(d.text);
    if (d.files.length) v.drop(d.files, cx);
    if (d.omitted) v.flash("Check attachments before sending. Some were temporary.", cx);
    v.composer.focus();
    cx.notify();
  }

  settled(id, disposition, cx) {
    const v = this.v;
    const draft = v.inflightSends.get(id);
    if (!draft) {
      // A conclusive acknowledgement may arrive after the timeout card.
      if (disposition === "pending" || !v.failedSends.some(x => x.id === id && x.uncertain)) return;
      v.failedSends = v.failedSends.filter(x => x.id !== id || !x.uncertain);
    }
    if (disposition === "pending") draft.waiting = true;
    else {
      v.inflightSends.delete(id);
      this.delivery = { text: deliveryText(disposition), until: Date.now() + 2200 };
    }
    cx.notify();
  }
}
