// Reading agents' JSONL session stores: which files, chunked line streaming
// without allocating whole-file strings (safe past V8's 512 MiB string limit),
// bounded initial-stat reads with partial-tail caching and inode-replacement
// detection, byte-range random access for lazy image loading, and folders as
// agents record them.
import { closeSync, constants as fsConstants, fstatSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import { join } from "node:path";

const CHUNK = 1 << 20; // 1 MiB chunk buffer
const HEAD = 512;
const OVERSIZED_EDGE = 4096;
/** Per-line cap kept safely under V8's MAX_STRING_LENGTH (0x1fffffe8 ≈ 512 MiB). */
export const DEFAULT_MAX_LINE_BYTES = 64 * 1024 * 1024;

let freeChunk: Buffer | null = null;
function acquireChunk(): Buffer {
  const b = freeChunk;
  if (b) {
    freeChunk = null;
    return b;
  }
  return Buffer.allocUnsafe(CHUNK);
}
function releaseChunk(b: Buffer): void {
  if (!freeChunk) freeChunk = b;
}

export type JsonlLine = {
  line: string;
  /** File byte offset where the line starts. */
  start: number;
  /** File byte offset where the line ends (the `\n` byte, or EOF for an unterminated last line). */
  end: number;
};

export type OversizedLineInfo = {
  start: number;
  end: number;
  bytes: number;
  /** First ≤ 4 KiB of the skipped line (UTF-8), for preserving parent/id chain stubs. */
  head: string;
  /** Last ≤ 4 KiB of the skipped line (UTF-8), for preserving trailing parent/id fields. */
  tail: string;
};

/**
 * Per-file tail cursor passed to `readJsonlFrom` across repeated polls:
 * - detects file replacement (device/inode change) as truncation,
 * - caches already-scanned incomplete tail bytes so an unchanged or growing
 *   partial line without `\n` is never re-read from `from` on every poll.
 */
export type JsonlTailCursor = {
  path: string;
  dev: number;
  ino: number;
  /** Starting byte offset of the cached partial line, or -1 when none. */
  partialFrom: number;
  /** Byte offset already verified to contain no `\n` after `partialFrom`. */
  scannedTo: number;
  mtimeMs: number;
};

export function createTailCursor(): JsonlTailCursor {
  return { path: "", dev: -1, ino: -1, partialFrom: -1, scannedTo: 0, mtimeMs: -1 };
}

export function resetTailCursor(c: JsonlTailCursor): void {
  c.path = "";
  c.dev = -1;
  c.ino = -1;
  c.partialFrom = -1;
  c.scannedTo = 0;
  c.mtimeMs = -1;
}

export type ReadJsonlOptions = {
  /** Starting byte offset (default `0`). */
  from?: number;
  /** When `true` (default), only yields `\n`-terminated lines and leaves any trailing partial line for the next read. */
  completeOnly?: boolean;
  /** Skip any single line larger than this many bytes without decoding it (default 64 MiB). */
  maxLineBytes?: number;
  /** Fast negative filter evaluated on each line's first ≤ 512 bytes before buffering/decoding the rest. Return `true` to skip. */
  skipHead?: (head: string) => boolean;
  /** Called whenever a complete line exceeds `maxLineBytes` and is skipped. */
  onOversized?: (info: OversizedLineInfo) => void;
  /** Optional persistent tail cursor for inode-replacement detection and partial-tail skip. */
  cursor?: JsonlTailCursor | null;
};

export type ReadJsonlResult = {
  /** Next byte offset to resume from (after the last complete line processed). */
  next: number;
  /** File size observed on the open descriptor. */
  size: number;
  /** True when the file shrunk below `from` or was replaced by a different inode. */
  truncated: boolean;
  /** True when the file did not exist (`ENOENT`). */
  missing: boolean;
  /** Number of non-empty lines passed to `take`. */
  lines: number;
  /** Number of lines skipped by `skipHead`. */
  skipped: number;
  /** Number of lines skipped for exceeding `maxLineBytes`. */
  oversized: number;
};

function takeHeadBytes(parts: Buffer[], max: number): Buffer {
  const out: Buffer[] = [];
  let need = max;
  for (const p of parts) {
    if (need <= 0) break;
    if (p.length <= need) {
      out.push(p);
      need -= p.length;
    } else {
      out.push(p.subarray(0, need));
      need = 0;
    }
  }
  return out.length === 1 ? Buffer.from(out[0]!) : Buffer.concat(out);
}

function takeTailBytes(parts: Buffer[], max: number): Buffer {
  const out: Buffer[] = [];
  let need = max;
  for (let i = parts.length - 1; i >= 0 && need > 0; i--) {
    const p = parts[i]!;
    if (p.length <= need) {
      out.push(p);
      need -= p.length;
    } else {
      out.push(p.subarray(p.length - need));
      need = 0;
    }
  }
  out.reverse();
  return out.length === 1 ? Buffer.from(out[0]!) : Buffer.concat(out);
}

function appendTailRing(prev: Buffer, chunk: Buffer, max: number): Buffer {
  if (chunk.length >= max) return Buffer.from(chunk.subarray(chunk.length - max));
  const keepPrev = Math.min(prev.length, max - chunk.length);
  if (keepPrev <= 0) return Buffer.from(chunk);
  return Buffer.concat([prev.subarray(prev.length - keepPrev), chunk]);
}

/**
 * Streams JSONL lines from `path` starting at byte `from` using bounded 1 MiB
 * chunk reads capped strictly to the descriptor's initial `fstatSync` size.
 * Safe for multi-gigabyte transcripts and safe under re-entrant calls.
 */
export function readJsonlFrom(
  path: string,
  opts: ReadJsonlOptions,
  take: (entry: JsonlLine) => boolean | void,
): ReadJsonlResult {
  const from = Math.max(0, Math.floor(opts.from ?? 0));
  const completeOnly = opts.completeOnly !== false;
  const maxLineBytes = Math.max(HEAD, Math.floor(opts.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES));
  const skipHead = opts.skipHead;
  const onOversized = opts.onOversized;
  const cursor = opts.cursor ?? null;

  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") {
      if (cursor && cursor.path === path) resetTailCursor(cursor);
      return { next: from, size: 0, truncated: false, missing: true, lines: 0, skipped: 0, oversized: 0 };
    }
    throw e;
  }

  const buf = acquireChunk();
  let next = from;
  let size = 0;
  let lines = 0;
  let skipped = 0;
  let oversized = 0;
  try {
    const st = fstatSync(fd);
    size = st.size;
    if (!st.isFile()) return { next: from, size: 0, truncated: false, missing: false, lines: 0, skipped: 0, oversized: 0 };

    // Detect inode replacement on the tracked file (e.g., atomic rename or log rotation).
    if (cursor) {
      const samePath = cursor.path === path;
      if (samePath && cursor.ino >= 0 && (cursor.dev !== st.dev || cursor.ino !== st.ino)) {
        resetTailCursor(cursor);
        return { next: from, size, truncated: true, missing: false, lines: 0, skipped: 0, oversized: 0 };
      }
      if (!samePath) {
        cursor.path = path;
        cursor.partialFrom = -1;
        cursor.scannedTo = 0;
      }
      cursor.dev = st.dev;
      cursor.ino = st.ino;
    }

    if (size < from) {
      if (cursor) {
        cursor.partialFrom = -1;
        cursor.scannedTo = 0;
      }
      return { next: from, size, truncated: true, missing: false, lines: 0, skipped: 0, oversized: 0 };
    }
    if (size === from) {
      if (cursor) {
        cursor.partialFrom = -1;
        cursor.scannedTo = size;
        cursor.mtimeMs = st.mtimeMs;
      }
      return { next: from, size, truncated: false, missing: false, lines: 0, skipped: 0, oversized: 0 };
    }

    // Fast path for repeated polls on an incomplete trailing line: avoid re-reading
    // megabytes already verified to contain no `\n`.
    if (completeOnly && cursor && cursor.partialFrom === from && cursor.scannedTo >= from && cursor.scannedTo <= size) {
      if (size === cursor.scannedTo && st.mtimeMs === cursor.mtimeMs) {
        return { next: from, size, truncated: false, missing: false, lines: 0, skipped: 0, oversized: 0 };
      }
      if (size > cursor.scannedTo) {
        let probePos = cursor.scannedTo;
        let sawNewline = false;
        while (probePos < size) {
          const toRead = Math.min(buf.length, size - probePos);
          const n = readSync(fd, buf, 0, toRead, probePos);
          if (n <= 0) break;
          if (buf.subarray(0, n).indexOf(0x0a) !== -1) {
            sawNewline = true;
            break;
          }
          probePos += n;
        }
        if (!sawNewline) {
          cursor.scannedTo = probePos;
          cursor.mtimeMs = st.mtimeMs;
          return { next: from, size, truncated: false, missing: false, lines: 0, skipped: 0, oversized: 0 };
        }
      }
    }

    let pos = from;
    let lineStart = from;
    let lineBytes = 0;
    let parts: Buffer[] = [];
    let oversizedHead: Buffer = Buffer.alloc(0);
    let oversizedTail: Buffer = Buffer.alloc(0);
    // "head": collecting first <= HEAD bytes; "keep": collecting full line; "skip": skipHead matched; "oversized": > maxLineBytes
    let state: "head" | "keep" | "skip" | "oversized" = skipHead ? "head" : "keep";

    const decideHead = () => {
      if (state !== "head" || !skipHead) return;
      const headBuf = parts.length === 1 ? parts[0]! : Buffer.concat(parts);
      if (skipHead(headBuf.subarray(0, HEAD).toString("utf8"))) {
        state = "skip";
        parts = [];
      } else {
        state = "keep";
      }
    };

    let stopped = false;

    const finishLine = (lineEnd: number, advanceTo: number) => {
      if (lineBytes > 0) {
        if (state === "head") decideHead();
        if (state === "skip") {
          skipped++;
        } else if (state === "oversized") {
          oversized++;
          onOversized?.({
            start: lineStart,
            end: lineEnd,
            bytes: lineBytes,
            head: oversizedHead.toString("utf8"),
            tail: oversizedTail.toString("utf8"),
          });
        } else if (parts.length) {
          const raw = parts.length === 1 ? parts[0]! : Buffer.concat(parts);
          const trimmedEnd = raw.length > 0 && raw[raw.length - 1] === 0x0d ? raw.length - 1 : raw.length;
          if (trimmedEnd > 0) {
            lines++;
            if (take({ line: raw.subarray(0, trimmedEnd).toString("utf8"), start: lineStart, end: lineEnd }) === false) {
              stopped = true;
            }
          }
        }
      }
      next = advanceTo;
      lineStart = advanceTo;
      lineBytes = 0;
      parts = [];
      oversizedHead = Buffer.alloc(0);
      oversizedTail = Buffer.alloc(0);
      state = skipHead ? "head" : "keep";
    };

    // Bound reads strictly to the initial `fstatSync` size so a concurrently growing file
    // cannot starve the event loop during one poll tick.
    while (!stopped && pos < size) {
      const toRead = Math.min(buf.length, size - pos);
      const n = readSync(fd, buf, 0, toRead, pos);
      if (n <= 0) break;
      for (let i = 0; i < n && !stopped; ) {
        const nl = buf.indexOf(0x0a, i);
        const end = nl === -1 || nl >= n ? n : nl;
        let seg = i;

        if (state === "head" && end > seg) {
          const takeHead = Math.min(end - seg, HEAD - lineBytes);
          if (takeHead > 0) {
            parts.push(Buffer.from(buf.subarray(seg, seg + takeHead)));
            lineBytes += takeHead;
            seg += takeHead;
          }
          if (lineBytes >= HEAD) decideHead();
        }

        if (end > seg) {
          const segLen = end - seg;
          if (state === "keep") {
            if (lineBytes + segLen > maxLineBytes) {
              oversizedHead = takeHeadBytes(parts, OVERSIZED_EDGE);
              if (oversizedHead.length < OVERSIZED_EDGE) {
                const extra = Math.min(segLen, OVERSIZED_EDGE - oversizedHead.length);
                oversizedHead = Buffer.concat([oversizedHead, buf.subarray(seg, seg + extra)]);
              }
              oversizedTail = appendTailRing(takeTailBytes(parts, OVERSIZED_EDGE), buf.subarray(seg, end), OVERSIZED_EDGE);
              state = "oversized";
              parts = [];
              lineBytes += segLen;
            } else {
              parts.push(Buffer.from(buf.subarray(seg, end)));
              lineBytes += segLen;
            }
          } else if (state === "oversized") {
            oversizedTail = appendTailRing(oversizedTail, buf.subarray(seg, end), OVERSIZED_EDGE);
            lineBytes += segLen;
          } else {
            lineBytes += segLen;
          }
        }

        if (end === n) break; // newline not in this chunk
        const lineEnd = pos + end;
        finishLine(lineEnd, lineEnd + 1);
        i = end + 1;
      }
      pos += n;
    }

    if (!stopped && !completeOnly && lineBytes > 0) {
      finishLine(pos, pos);
    }

    if (cursor) {
      if (completeOnly && !stopped && lineBytes > 0 && next < pos) {
        cursor.partialFrom = next;
        cursor.scannedTo = pos;
        cursor.mtimeMs = st.mtimeMs;
      } else {
        cursor.partialFrom = -1;
        cursor.scannedTo = next;
        cursor.mtimeMs = st.mtimeMs;
      }
    }

    return { next, size, truncated: false, missing: false, lines, skipped, oversized };
  } finally {
    releaseChunk(buf);
    closeSync(fd);
  }
}

/**
 * Reads a single byte slice `[start, end)` from `path` as UTF-8, bounded by
 * `maxBytes`. Used to materialize one deferred transcript line on demand
 * without re-reading the file. Returns `null` when out of bounds or unreadable.
 */
export function readLineSlice(path: string, start: number, end: number, maxBytes = DEFAULT_MAX_LINE_BYTES): string | null {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) return null;
  const len = end - start;
  if (len > maxBytes) return null;
  let fd: number | null = null;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || end > st.size) return null;
    const buf = Buffer.allocUnsafe(len);
    let got = 0;
    while (got < len) {
      const n = readSync(fd, buf, got, len - got, start + got);
      if (n <= 0) break;
      got += n;
    }
    if (got !== len) return null;
    const stop = got > 0 && buf[got - 1] === 0x0d ? got - 1 : got;
    return buf.subarray(0, stop).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch {}
    }
  }
}

/**
 * A JSONL file's lines without decoding all of it: `want` sees each line's first
 * bytes (up to 512) and says whether `take` gets the whole line. A session's tool
 * output and images (most of a Pi session's bytes) are skipped, not decoded.
 */
export function eachLine(path: string, want: (head: string) => boolean, take: (line: string) => void): void {
  const res = readJsonlFrom(
    path,
    { from: 0, completeOnly: false, maxLineBytes: DEFAULT_MAX_LINE_BYTES, skipHead: (head) => !want(head) },
    ({ line }) => take(line),
  );
  if (res.missing) {
    // Preserve previous contract: throw ENOENT when the file does not exist.
    const err = Object.assign(new Error(`ENOENT: no such file or directory, open '${path}'`), { code: "ENOENT" });
    throw err;
  }
}

/** The folders in `root` (an agent's per-project session folders); none if it can't be read. */
export function subdirs(root: string): string[] {
  try {
    return readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() || e.isSymbolicLink()).map((e) => join(root, e.name));
  } catch {
    return [];
  }
}

/** The `.jsonl` files in these folders. */
export function jsonlFiles(dirs: string[]): string[] {
  const out: string[] = [];
  for (const dir of dirs) {
    try {
      for (const n of readdirSync(dir)) if (n.endsWith(".jsonl")) out.push(join(dir, n));
    } catch {}
  }
  return out;
}

/** A folder as the agents record it, resolved (macOS /tmp → /private/tmp); a gone one as given. */
export function realDir(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p.replace(/\/+$/, "");
  }
}

/**
 * Rate-limits and backs off repeated transcript `tail()` errors so a corrupt
 * or unreadable file can never tight-loop CPU, exhaust RAM, or flood logs.
 */
export class TailGuard {
  private failures = 0;
  private backoffUntil = 0;
  private lastLogAt = 0;
  private lastError = "";
  private readonly log: (msg: string) => void;

  constructor(log: (msg: string) => void) {
    this.log = log;
  }

  reset(): void {
    this.failures = 0;
    this.backoffUntil = 0;
  }

  run(fn: () => void): void {
    if (Date.now() < this.backoffUntil) return;
    try {
      fn();
      this.failures = 0;
      this.backoffUntil = 0;
    } catch (e) {
      const failAt = Date.now();
      const msg = e instanceof Error ? e.message : String(e);
      const delay = Math.min(30_000, 500 * 2 ** Math.min(this.failures, 6));
      this.failures++;
      this.backoffUntil = failAt + delay;
      if (msg !== this.lastError || failAt - this.lastLogAt >= 30_000) {
        this.lastError = msg;
        this.lastLogAt = failAt;
        this.log(`tail error (backing off ${delay} ms): ${msg}`);
      }
    }
  }
}
