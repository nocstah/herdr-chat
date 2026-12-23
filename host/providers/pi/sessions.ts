// Pi session files for a cwd: where they live and what they contain.
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { eachLine, readJsonlFrom, realDir, subdirs, type JsonlTailCursor, type OversizedLineInfo } from "../../jsonl.ts";
import { makeJsonlLazyImage } from "../../image-cache.ts";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { typedText } from "../../skill.ts";
import { parsePiSkill, fileArgsAsTyped } from "./skill.ts";
import type { SessionInfo, SessionScope } from "../types.ts";

export function agentDir(): string {
  return process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
}

/**
 * The folders Pi keeps sessions in, as Pi resolves them: a custom session dir
 * (`--session-dir`, $PI_CODING_AGENT_SESSION_DIR, the `sessionDir` setting) holds
 * every folder's sessions flat; else each cwd has its own folder under
 * <agent dir>/sessions, named from the real path, as Pi's process.cwd() is (leading
 * separator removed, `/`, `\\` and `:` → `-`).
 * `cwd`: this folder's; `all`: every folder's. Pi's list keeps a flat dir's to the cwd.
 */
export function sessionDirs(cwd: string, args: string[], scope: SessionScope): string[] {
  const flag = args.indexOf("--session-dir");
  const env = process.env.PI_CODING_AGENT_SESSION_DIR;
  const custom = (flag >= 0 ? args[flag + 1] : undefined) ?? (env ? tilde(env) : undefined) ?? readSetting("sessionDir", cwd);
  if (custom) return [resolve(cwd, custom)];
  const root = join(agentDir(), "sessions");
  if (scope === "all") return subdirs(root);
  return [join(root, `--${realDir(resolve(cwd)).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`)];
}

const tilde = (p: string) => p.replace(/^~(?=\/|$)/, homedir());

export function readSettings(cwd: string): Record<string, any> {
  let merged: Record<string, any> = {};
  for (const p of [join(agentDir(), "settings.json"), join(cwd, ".pi", "settings.json")]) {
    try {
      merged = { ...merged, ...JSON.parse(readFileSync(p, "utf8")) };
    } catch {}
  }
  return merged;
}

function readSetting(key: string, cwd: string): string | undefined {
  const v = readSettings(cwd)[key];
  return typeof v === "string" && v ? tilde(v) : undefined;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.filter((b) => b?.type === "text").map((b) => b.text).join(" ");
  return "";
}

// Only the lines that say something about the session are parsed: the header, the
// name, and the first user message; every other message is counted from its first bytes.
export function describeSession(path: string): SessionInfo | null {
  let st;
  try {
    st = statSync(path);
  } catch {
    return null;
  }
  let name: string | null = null;
  let first = "";
  let count = 0;
  let header = false;
  let cwd: string | null = null;
  const take = (line: string) => {
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      return;
    }
    if (e.type === "session") {
      header = true;
      if (typeof e.cwd === "string" && e.cwd) cwd = e.cwd;
    } else if (e.type === "session_info") name = typeof e.name === "string" && e.name ? e.name : null;
    else if (e.type === "message" && (e.message?.role === "user" || e.message?.role === "assistant")) {
      count++;
      if (e.message.role === "user" && !first) {
        const text = textOf(e.message.content);
        const skill = parsePiSkill(text);
        first = fileArgsAsTyped(skill ? typedText(skill.text, skill.skill) : text).slice(0, 200);
      }
    }
  };
  const want = (head: string) => {
    const type = /^\{"type":"([a-z_]+)"/.exec(head)?.[1];
    if (type === undefined) return true; // not as Pi writes it: parse to be sure
    if (type !== "message") return type === "session" || type === "session_info";
    const role = /"role":"(\w+)"/.exec(head)?.[1];
    if (role === undefined) return true;
    if (role === "assistant" || (role === "user" && first)) count++;
    return role === "user" && !first;
  };
  try {
    eachLine(path, want, take);
  } catch {
    return null;
  }
  if (!header) return null;
  return { path, name, firstMessage: first, modified: st.mtimeMs, messageCount: count, cwd };
}

type Rec = Record<string, any>;

function extractJsonStringField(text: string, field: string): string | null {
  const re = new RegExp(`"${field}"\\s*:\\s*"((?:\\\\.|[^"\\\\]){1,256})"`);
  const m = re.exec(text);
  if (!m) return null;
  try {
    const val = JSON.parse(`"${m[1]}"`);
    return typeof val === "string" && val.length > 0 ? val : null;
  } catch {
    return null;
  }
}

/** Replaces embedded base64 images inside Pi message content with byte-range `LazyImage` pointers. */
export function slimPiEntry(r: Rec, file: string, start: number, end: number): Rec {
  if (r?.type !== "message" || !Array.isArray(r.message?.content)) return r;
  const content = r.message.content as Rec[];
  for (let i = 0; i < content.length; i++) {
    const b = content[i];
    if (!b || typeof b !== "object" || b.type !== "image" || typeof b.data !== "string" || !b.data.length) continue;
    const mimeType = typeof b.mimeType === "string" ? b.mimeType : "image/png";
    b.lazy = makeJsonlLazyImage({
      file,
      start,
      end,
      mimeType,
      base64: b.data,
      extractBase64: (p) => {
        const d = p?.message?.content?.[i]?.data;
        return typeof d === "string" ? d : null;
      },
    });
    delete b.data;
  }
  return r;
}

/**
 * Streams slimmed Pi session entries from `file`, preserving `id`/`parentId`
 * chain stubs when an oversized (>64 MiB) record is skipped so tree traversal
 * never orphans earlier history.
 */
export function readPiEntriesFrom(
  file: string,
  opts: {
    from?: number;
    completeOnly?: boolean;
    maxLineBytes?: number;
    cursor?: JsonlTailCursor | null;
    onOversized?: (info: OversizedLineInfo) => void;
  } = {},
): { entries: Array<{ rec: Rec; end: number }>; records: Rec[]; next: number; truncated: boolean } {
  const entries: Array<{ rec: Rec; end: number }> = [];
  const records: Rec[] = [];
  const res = readJsonlFrom(
    file,
    {
      from: opts.from ?? 0,
      completeOnly: opts.completeOnly ?? true,
      ...(opts.maxLineBytes !== undefined ? { maxLineBytes: opts.maxLineBytes } : {}),
      cursor: opts.cursor,
      onOversized: (info) => {
        opts.onOversized?.(info);
        const id = extractJsonStringField(info.head, "id") ?? extractJsonStringField(info.tail, "id");
        if (id) {
          const parentId = extractJsonStringField(info.head, "parentId") ?? extractJsonStringField(info.tail, "parentId");
          const timestamp = extractJsonStringField(info.head, "timestamp") ?? extractJsonStringField(info.tail, "timestamp");
          const stub: Rec = {
            type: "custom",
            customType: "oversized_stub",
            id,
            ...(parentId ? { parentId } : {}),
            ...(timestamp ? { timestamp } : {}),
            data: { bytes: info.bytes },
          };
          records.push(stub);
          entries.push({ rec: stub, end: info.end + 1 });
        }
      },
    },
    ({ line, start, end }) => {
      if (!line.trim()) return;
      try {
        const r = JSON.parse(line);
        if (r && typeof r === "object") {
          const slim = slimPiEntry(r, file, start, end);
          records.push(slim);
          entries.push({ rec: slim, end: end + 1 });
        }
      } catch {}
    },
  );
  return { entries, records, next: res.next, truncated: res.truncated };
}

function writeAllSync(fd: number, buf: Buffer, offset = 0, length = buf.length - offset): void {
  let pos = offset;
  const end = offset + length;
  while (pos < end) {
    const n = writeSync(fd, buf, pos, end - pos);
    if (n <= 0) throw new Error("short write while cloning Pi session");
    pos += n;
  }
}

/**
 * Atomically clones a Pi session JSONL file for `/fork` to a sibling tab:
 * rewrites line 1's session header (`id`, `timestamp`, `parentSession`), raw
 * stream-copies all remaining complete body bytes in 1 MiB chunks (preserving
 * oversized >64 MiB records verbatim and handling short writes), fsyncs to a
 * private 0o600 temp file, and publishes atomically via `renameSync`. Fails
 * closed on any I/O error without leaving partial destination files.
 */
export function clonePiSessionForFork(src: string, cwd: string): string {
  const id = randomUUID();
  const now = new Date().toISOString();
  const stamp = now.replace(/[:.]/g, "-");
  const dir = dirname(src);
  const dest = join(dir, `${stamp}_${id}.jsonl`);
  const tmp = join(dir, `.tmp-fork-${process.pid}-${randomBytes(4).toString("hex")}.jsonl`);
  const fallbackHeader = JSON.stringify({ type: "session", version: 3, id, timestamp: now, cwd, parentSession: src }) + "\n";
  const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;

  let inFd: number | null = null;
  let outFd: number | null = null;
  let published = false;
  try {
    inFd = openSync(src, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
    const st = fstatSync(inFd);
    if (!st.isFile()) throw new Error("Pi session path is not a regular file");
    const totalSize = st.size;

    // Inspect up to the first 64 KiB to locate and rewrite line 1 (`type: "session"`).
    const headCap = Math.min(totalSize, 64 * 1024);
    const headBuf = Buffer.allocUnsafe(headCap);
    let headGot = 0;
    while (headGot < headCap) {
      const n = readSync(inFd, headBuf, headGot, headCap - headGot, headGot);
      if (n <= 0) break;
      headGot += n;
    }

    let headerOut = fallbackHeader;
    let copyFrom = 0;
    if (headGot > 0) {
      const nl = headBuf.indexOf(0x0a);
      const lineEnd = nl >= 0 ? nl : (headGot === totalSize ? headGot : -1);
      if (lineEnd >= 0) {
        const trimEnd = lineEnd > 0 && headBuf[lineEnd - 1] === 0x0d ? lineEnd - 1 : lineEnd;
        const firstLine = headBuf.subarray(0, trimEnd).toString("utf8").trim();
        if (firstLine) {
          try {
            const parsed = JSON.parse(firstLine);
            if (parsed && typeof parsed === "object" && parsed.type === "session") {
              headerOut = JSON.stringify({ ...parsed, id, timestamp: now, parentSession: src }) + "\n";
              copyFrom = nl >= 0 ? nl + 1 : totalSize;
            }
          } catch {}
        }
      }
    }

    // Determine copyEnd: if the file does not end with `\n`, check whether the trailing
    // line is complete valid JSON; if it's a partial line mid-write, stop at the last `\n`.
    let copyEnd = totalSize;
    if (copyEnd > copyFrom) {
      const lastByte = Buffer.allocUnsafe(1);
      const rn = readSync(inFd, lastByte, 0, 1, copyEnd - 1);
      if (rn === 1 && lastByte[0] !== 0x0a) {
        // Scan backwards in 64 KiB windows to find the last newline after `copyFrom`.
        const backChunk = Buffer.allocUnsafe(64 * 1024);
        let scanPos = copyEnd;
        let lastNl = -1;
        while (scanPos > copyFrom && lastNl < 0) {
          const start = Math.max(copyFrom, scanPos - backChunk.length);
          const len = scanPos - start;
          let got = 0;
          while (got < len) {
            const n = readSync(inFd, backChunk, got, len - got, start + got);
            if (n <= 0) break;
            got += n;
          }
          const idx = backChunk.subarray(0, got).lastIndexOf(0x0a);
          if (idx >= 0) lastNl = start + idx;
          scanPos = start;
        }
        const tailStart = lastNl >= 0 ? lastNl + 1 : copyFrom;
        const tailLen = copyEnd - tailStart;
        let tailValid = false;
        if (tailLen > 0 && tailLen <= 64 * 1024 * 1024) {
          const tbuf = Buffer.allocUnsafe(tailLen);
          let got = 0;
          while (got < tailLen) {
            const n = readSync(inFd, tbuf, got, tailLen - got, tailStart + got);
            if (n <= 0) break;
            got += n;
          }
          if (got === tailLen) {
            const s = tbuf.toString("utf8").trim();
            if (!s) tailValid = true;
            else {
              try {
                JSON.parse(s);
                tailValid = true;
              } catch {}
            }
          }
        }
        if (!tailValid) {
          copyEnd = lastNl >= 0 ? lastNl + 1 : copyFrom;
        }
      }
    }

    outFd = openSync(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW, 0o600);
    writeAllSync(outFd, Buffer.from(headerOut, "utf8"));

    if (copyEnd > copyFrom) {
      const chunk = Buffer.allocUnsafe(1 << 20);
      let pos = copyFrom;
      let lastCopiedByte = 0x0a;
      while (pos < copyEnd) {
        const toRead = Math.min(chunk.length, copyEnd - pos);
        const n = readSync(inFd, chunk, 0, toRead, pos);
        if (n <= 0) throw new Error("unexpected EOF while cloning Pi session");
        writeAllSync(outFd, chunk, 0, n);
        lastCopiedByte = chunk[n - 1]!;
        pos += n;
      }
      if (lastCopiedByte !== 0x0a) {
        writeAllSync(outFd, Buffer.from("\n", "utf8"));
      }
    }

    fsyncSync(outFd);
    closeSync(outFd);
    outFd = null;
    try { chmodSync(tmp, 0o600); } catch {}
    renameSync(tmp, dest);
    published = true;
    return dest;
  } finally {
    if (inFd !== null) {
      try { closeSync(inFd); } catch {}
    }
    if (outFd !== null) {
      try { closeSync(outFd); } catch {}
    }
    if (!published) {
      try { rmSync(tmp, { force: true }); } catch {}
    }
  }
}
