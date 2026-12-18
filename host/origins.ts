// Zero-secret caller provenance sidecar for user messages sent outside the chat
// composer (Glance, OmaRelay phone/widget/notification, To-do, Review, Recap,
// Wrap-up, Handoff, Design, Switcher, Health, My Files).
//
// Stores ONLY a 16-hex truncated SHA-256 hash of normalized text alongside the
// short static caller label (`via`), optional terminal address, and timestamp —
// never raw prompt text, credentials, or tokens.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { imageLines } from "./providers/sent-images.ts";

export type OriginEntry = {
  /** 16-hex truncated SHA-256 of normalized message text. */
  h: string;
  /** Short caller label (e.g. "Glance", "OmaRelay", "To-do", "Handoff"). */
  via: string;
  /** Optional terminal address the send targeted (e.g. "t42"). */
  t?: string;
  /** Epoch ms when recorded. */
  at: number;
};

const MAX_ENTRIES = 250;
const TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_VIA_LEN = 48;
const HISTORY_WINDOW_MS = 2 * 60 * 1000;

/** Sanitizes a caller label (`via`), stripping control chars/newlines and capping length. */
export function cleanVia(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const s = raw.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!s) return undefined;
  return s.length > MAX_VIA_LEN ? s.slice(0, MAX_VIA_LEN).trimEnd() : s;
}

/** Normalizes message text identically across callers and transcript echoes before hashing. */
export function normalizeOriginText(text: string): string {
  return String(text ?? "").replace(/\r\n?/g, "\n").replace(/\s+/g, " ").trim();
}

/** One-way 16-hex hash of normalized message text; never reversible to prompt content. */
export function originHash(text: string): string {
  const norm = normalizeOriginText(text);
  return createHash("sha256").update(norm).digest("hex").slice(0, 16);
}

/** Candidate hashes for a text (verbatim normalized + with leading image mentions stripped). */
function candidateHashes(text: string): string[] {
  const primary = normalizeOriginText(text);
  if (!primary) return [];
  const out = [createHash("sha256").update(primary).digest("hex").slice(0, 16)];
  const stripped = normalizeOriginText(imageLines(text).text);
  if (stripped && stripped !== primary) {
    out.push(createHash("sha256").update(stripped).digest("hex").slice(0, 16));
  }
  return out;
}

function parseEntries(raw: string, now: number): OriginEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const list = Array.isArray((parsed as { entries?: unknown })?.entries)
    ? (parsed as { entries: unknown[] }).entries
    : Array.isArray(parsed)
      ? parsed
      : [];
  const out: OriginEntry[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const h = typeof r.h === "string" && /^[0-9a-f]{16}$/.test(r.h) ? r.h : null;
    const via = cleanVia(r.via);
    const at = typeof r.at === "number" && Number.isFinite(r.at) ? r.at : 0;
    const t = typeof r.t === "string" && r.t.trim() ? r.t.trim().slice(0, 64) : undefined;
    if (!h || !via || !at || now - at > TTL_MS) continue;
    out.push({ h, via, ...(t ? { t } : {}), at });
  }
  return out.slice(-MAX_ENTRIES);
}

/**
 * Tracks recent external caller origins in memory and (when `stateDir` is set)
 * in `${stateDir}/origins.json` so both live terminal views and reloaded histories
 * display accurate caller attribution without storing prompt text.
 */
export class OriginStore {
  private readonly file: string | null;
  private entries: OriginEntry[] = [];
  private loadedMtime = -1;

  constructor(stateDir?: string | null) {
    this.file = stateDir ? join(stateDir, "origins.json") : null;
    this.reload();
  }

  private reload(now = Date.now()): void {
    if (!this.file) return;
    let mtime: number;
    try {
      mtime = statSync(this.file).mtimeMs;
    } catch {
      return;
    }
    if (mtime === this.loadedMtime) return;
    try {
      const disk = parseEntries(readFileSync(this.file, "utf8"), now);
      this.loadedMtime = mtime;
      // Merge disk entries with any in-memory entries not yet flushed.
      const seen = new Set(disk.map((e) => `${e.h}|${e.via}|${e.t ?? ""}|${e.at}`));
      for (const e of this.entries) {
        if (now - e.at > TTL_MS) continue;
        const k = `${e.h}|${e.via}|${e.t ?? ""}|${e.at}`;
        if (!seen.has(k)) {
          disk.push(e);
          seen.add(k);
        }
      }
      disk.sort((a, b) => a.at - b.at);
      this.entries = disk.slice(-MAX_ENTRIES);
    } catch {}
  }

  private save(now = Date.now()): void {
    if (!this.file) return;
    try {
      this.entries = this.entries.filter((e) => now - e.at <= TTL_MS).slice(-MAX_ENTRIES);
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      writeFileSync(tmp, JSON.stringify({ v: 1, entries: this.entries }), { mode: 0o600 });
      renameSync(tmp, this.file);
      try {
        this.loadedMtime = statSync(this.file).mtimeMs;
      } catch {}
    } catch {}
  }

  record(text: string, viaRaw: string, terminal?: string | null, at = Date.now()): boolean {
    const via = cleanVia(viaRaw);
    const hashes = candidateHashes(text);
    if (!via || !hashes.length) return false;
    this.reload(at);
    const t = typeof terminal === "string" && terminal.trim() ? terminal.trim().slice(0, 64) : undefined;
    for (const h of hashes) {
      this.entries.push({ h, via, ...(t ? { t } : {}), at });
    }
    this.entries = this.entries.filter((e) => at - e.at <= TTL_MS).slice(-MAX_ENTRIES);
    this.save(at);
    return true;
  }

  lookup(text: string, opts: { terminal?: string | null; ts?: number; live?: boolean } = {}): string | undefined {
    const hashes = new Set(candidateHashes(text));
    if (!hashes.size) return undefined;
    const now = Date.now();
    this.reload(now);
    const term = typeof opts.terminal === "string" && opts.terminal.trim() ? opts.terminal.trim() : null;
    const liveWindow = 10 * 60 * 1000;
    let best: OriginEntry | null = null;
    let bestScore = -1;
    for (const e of this.entries) {
      if (!hashes.has(e.h)) continue;
      if (now - e.at > TTL_MS) continue;
      if (e.t && term && e.t !== term) continue;
      if (opts.live && now - e.at > liveWindow) continue;
      if (!opts.live && opts.ts !== undefined && Math.abs(opts.ts - e.at) > HISTORY_WINDOW_MS) continue;
      // Prefer terminal-specific matches, then closest timestamp / newest.
      const termBonus = e.t && term && e.t === term ? 1_000_000_000_000 : 0;
      const recency = opts.ts !== undefined ? -Math.abs(opts.ts - e.at) : e.at;
      const score = termBonus + recency;
      if (best === null || score > bestScore) {
        best = e;
        bestScore = score;
      }
    }
    return best?.via;
  }
}
