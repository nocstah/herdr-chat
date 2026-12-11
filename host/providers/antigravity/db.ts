// Read-only step enrichment from Antigravity CLI's SQLite conversation store
// (`conversations/<id>.db`).
//
// Antigravity exports most steps to `brain/<id>/.system_generated/logs/transcript.jsonl`,
// but omits several terminal / interrupted outcomes from the JSONL ledger while still
// committing them to `conversations/<id>.db` (`steps` table):
// - `step_type = 17` (`ERROR_MESSAGE` with `24.5 = 1`): fatal turn-stopping errors such
//   as `Verification Required` (HTTP 403 `VALIDATION_REQUIRED`, carrying `validation_url`
//   and `Learn more` links) and `Individual quota reached` (HTTP 429 `QUOTA_EXHAUSTED`);
// - `step_type = 15` (`PLANNER_RESPONSE`, `status` 5 | 6): model responses aborted or
//   errored mid-stream;
// - `step_type = 132` (`GENERIC`, `status` 5 | 6 | 7): tool calls canceled, errored, or
//   refused without a `GENERIC` line written to `transcript.jsonl`.
//
// Live databases are never opened in place in a mode that could create `-wal`/`-shm` side
// files: `.db` (and `.db-wal` when present) are copied to a private temporary directory
// only when their `stat` signature changes.
import { execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { QuotaWarning } from "../types.ts";

export type AgyActionLink = { label: string; url: string };

export type AgyDbStepRow = {
  idx: number;
  stepType: number;
  status: number;
  payload: Uint8Array;
};

export type AgyDbSyntheticRecord = Record<string, any> & {
  step_index: number;
  type: "ERROR_MESSAGE" | "PLANNER_RESPONSE" | "GENERIC";
};

const MAX_DB_SNAPSHOT_BYTES = 256 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 16;
const SPECIAL_STEPS_SQL =
  "SELECT idx, step_type, status, step_payload FROM steps " +
  "WHERE (step_type = 17 AND status = 3) " +
  "OR (step_type = 15 AND status IN (5, 6)) " +
  "OR (step_type = 132 AND status IN (5, 6, 7)) " +
  "ORDER BY idx";

const SPECIAL_STEPS_HEX_SQL =
  "SELECT idx, step_type, status, hex(step_payload) AS hex_payload FROM steps " +
  "WHERE (step_type = 17 AND status = 3) " +
  "OR (step_type = 15 AND status IN (5, 6)) " +
  "OR (step_type = 132 AND status IN (5, 6, 7)) " +
  "ORDER BY idx";

/** A forked conversation's parent (`parent_references`, its last row): the conversation, and its last step this one holds. */
export type AgyParentRef = { id: string; last: number };

type CacheEntry = { key: string; steps: Map<number, AgyDbSyntheticRecord>; maxIdx: number; parent: AgyParentRef | null };
const dbCache = new Map<string, CacheEntry>();

type PbField = { num: number; wire: number; varint?: number; bytes?: Uint8Array };

const utf8 = new TextDecoder("utf-8", { fatal: false });
const req = createRequire(import.meta.url);

let sqliteCtor: (new (path: string, opts?: { readOnly?: boolean }) => any) | null | undefined;

function getNodeSqlite(): (new (path: string, opts?: { readOnly?: boolean }) => any) | null {
  if (sqliteCtor !== undefined) return sqliteCtor;
  try {
    const mod = req(`node:${"sqlite"}`);
    sqliteCtor = typeof mod?.DatabaseSync === "function" ? mod.DatabaseSync : null;
  } catch {
    sqliteCtor = null;
  }
  return sqliteCtor ?? null;
}

/** Resolve `.../conversations/<id>.db` from `.../brain/<id>/.system_generated/logs/transcript.jsonl`. */
export function agyConversationDbPath(transcriptPath: string): string | null {
  const logsDir = dirname(transcriptPath);
  const sysDir = dirname(logsDir);
  if (basename(logsDir) !== "logs" || basename(sysDir) !== ".system_generated") return null;
  const convDir = dirname(sysDir);
  const brainDir = dirname(convDir);
  if (basename(brainDir) !== "brain") return null;
  const id = basename(convDir);
  if (!id) return null;
  return join(dirname(brainDir), "conversations", `${id}.db`);
}

function readVarint(buf: Uint8Array, at: number): { value: number; next: number } | null {
  let value = 0;
  for (let shift = 0, i = at; i < buf.length && shift < 64; shift += 7, i++) {
    const b = buf[i]!;
    if (shift < 53) value += (b & 0x7f) * 2 ** shift;
    if ((b & 0x80) === 0) return { value, next: i + 1 };
  }
  return null;
}

function parsePbFields(buf: Uint8Array | null | undefined): PbField[] | null {
  if (!buf || buf.length === 0) return [];
  const out: PbField[] = [];
  for (let at = 0; at < buf.length; ) {
    const tag = readVarint(buf, at);
    if (!tag || tag.value < 8) return null;
    const num = Math.floor(tag.value / 8);
    const wire = tag.value % 8;
    at = tag.next;
    if (wire === 0) {
      const v = readVarint(buf, at);
      if (!v) return null;
      out.push({ num, wire, varint: v.value });
      at = v.next;
    } else if (wire === 1) {
      if (at + 8 > buf.length) return null;
      out.push({ num, wire, bytes: buf.subarray(at, at + 8) });
      at += 8;
    } else if (wire === 5) {
      if (at + 4 > buf.length) return null;
      out.push({ num, wire, bytes: buf.subarray(at, at + 4) });
      at += 4;
    } else if (wire === 2) {
      const len = readVarint(buf, at);
      if (!len || len.next + len.value > buf.length) return null;
      out.push({ num, wire, bytes: buf.subarray(len.next, len.next + len.value) });
      at = len.next + len.value;
    } else {
      return null;
    }
  }
  return out;
}

function pbFirstBytes(buf: Uint8Array | null | undefined, ...path: number[]): Uint8Array | null {
  let cur: Uint8Array | null | undefined = buf;
  for (const num of path) {
    const list = parsePbFields(cur);
    if (!list) return null;
    cur = list.find((f) => f.num === num && f.bytes !== undefined)?.bytes ?? null;
    if (!cur) return null;
  }
  return cur ?? null;
}

function pbFirstVarint(buf: Uint8Array | null | undefined, ...path: number[]): number | null {
  if (path.length === 0) return null;
  const parent = path.length > 1 ? pbFirstBytes(buf, ...path.slice(0, -1)) : buf;
  const list = parsePbFields(parent);
  if (!list) return null;
  const leaf = path[path.length - 1]!;
  return list.find((f) => f.num === leaf && f.varint !== undefined)?.varint ?? null;
}

function pbAllBytes(buf: Uint8Array | null | undefined, num: number): Uint8Array[] {
  const list = parsePbFields(buf);
  if (!list) return [];
  return list.filter((f) => f.num === num && f.bytes !== undefined).map((f) => f.bytes!);
}

function pbStr(buf: Uint8Array | null | undefined): string {
  if (!buf || buf.length === 0) return "";
  return utf8.decode(buf);
}

/**
 * One `parent_references` row (Antigravity CLI 1.5.27, read from its forks): field 6 the parent conversation's id,
 * field 2 the last step copied from it (kept up to date by a /rewind in the copy). Its last row is the nearest parent.
 */
export function decodeAgyParentRef(data: Uint8Array | null | undefined): AgyParentRef | null {
  const id = pbStr(pbFirstBytes(data, 6)).trim();
  const last = pbFirstVarint(data, 2);
  if (!/^[0-9a-f-]{8,64}$/i.test(id) || last === null || !Number.isFinite(last)) return null;
  return { id, last };
}

function pbTimestampIso(tsMsg: Uint8Array | null | undefined): string | undefined {
  if (!tsMsg) return undefined;
  const sec = pbFirstVarint(tsMsg, 1);
  if (sec === null || !Number.isFinite(sec) || sec <= 0) return undefined;
  const nanos = pbFirstVarint(tsMsg, 2) ?? 0;
  const ms = sec * 1000 + Math.floor(nanos / 1_000_000);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function safeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function collectRpcErrorDetails(
  detailObjects: unknown[],
  links: AgyActionLink[],
  seenUrls: Set<string>,
): { reason: string | null; validationMessage: string | null } {
  let reason: string | null = null;
  let validationMessage: string | null = null;
  const pushLink = (labelRaw: unknown, urlRaw: unknown, fallbackLabel: string) => {
    const url = safeHttpUrl(urlRaw);
    if (!url || seenUrls.has(url)) return;
    seenUrls.add(url);
    const label = typeof labelRaw === "string" && labelRaw.trim() ? labelRaw.trim() : fallbackLabel;
    links.push({ label, url });
  };

  for (const item of detailObjects) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, any>;
    if (typeof obj.reason === "string" && obj.reason.trim() && !reason) {
      reason = obj.reason.trim();
    }
    const meta = obj.metadata && typeof obj.metadata === "object" && !Array.isArray(obj.metadata)
      ? (obj.metadata as Record<string, any>)
      : null;
    if (meta) {
      if (typeof meta.validation_error_message === "string" && meta.validation_error_message.trim() && !validationMessage) {
        validationMessage = meta.validation_error_message.trim();
      }
      if (meta.validation_url) {
        pushLink(meta.validation_url_link_text, meta.validation_url, "Verify your account");
      }
      if (meta.validation_learn_more_url) {
        pushLink(meta.validation_learn_more_url_link_text ?? meta.validation_learn_more_link_text, meta.validation_learn_more_url, "Learn more");
      }
    }
    if (Array.isArray(obj.links)) {
      for (const link of obj.links) {
        if (!link || typeof link !== "object") continue;
        const rec = link as Record<string, any>;
        pushLink(rec.description ?? rec.label, rec.url, "Open link");
      }
    }
  }
  return { reason, validationMessage };
}

const QUOTA_RE = /\b(?:quota|usage\s+limit|rate[_\s-]?limit|credits?\s+(?:exhausted|depleted|reached)|insufficient\s+(?:quota|credits)|too\s+many\s+requests)\b/i;

function deriveErrorTitle(rawTitle: string, message: string, reason: string | null): string {
  const cleanTitle = rawTitle.replace(/\s+/g, " ").trim();
  if (cleanTitle && cleanTitle.length <= 56 && !/[.!?].+\S/.test(cleanTitle)) {
    return cleanTitle;
  }
  const combined = `${cleanTitle} ${message}`;
  if (reason === "VALIDATION_REQUIRED" || /\bverify\s+your\s+account\b/i.test(combined)) {
    return "Verification Required";
  }
  if (reason === "QUOTA_EXHAUSTED" || /\bquota\b/i.test(combined)) {
    return "Quota reached";
  }
  if (/\brate[_\s-]?limit|too\s+many\s+requests\b/i.test(combined)) {
    return "Usage limit reached";
  }
  if (/\bauthentication|unauthenticated|sign[- ]?in\b/i.test(combined)) {
    return "Authentication required";
  }
  if (/\bpermission[_\s]denied\b/i.test(combined)) {
    return "Permission denied";
  }
  return "Antigravity error";
}

function stableHash(key: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0xcbf29ce4;
  for (let i = 0; i < key.length; i++) {
    const c = key.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x01000193) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

/** Decode one SQLite `steps` row into a synthetic `transcript.jsonl`-compatible record, or null. */
export function decodeAgyDbStep(row: AgyDbStepRow): AgyDbSyntheticRecord | null {
  const { idx, stepType, status, payload } = row;
  if (!payload || payload.length === 0) return null;
  const createdAt = pbTimestampIso(pbFirstBytes(payload, 5, 1));

  if (stepType === 17 && status === 3) {
    const errMsg = pbFirstBytes(payload, 24, 3);
    if (!errMsg) return null;
    const fatal = pbFirstVarint(payload, 24, 5) === 1;
    const rawTitle = pbStr(pbFirstBytes(errMsg, 1)).trim();
    const detail2 = pbStr(pbFirstBytes(errMsg, 2)).trim();
    const detail9 = pbStr(pbFirstBytes(errMsg, 9)).trim();
    const rpcJsonRaw = pbStr(pbFirstBytes(errMsg, 5)).trim();
    const errorId = pbStr(pbFirstBytes(errMsg, 6)).trim() || null;
    const code = pbFirstVarint(errMsg, 7);

    const detailObjects: unknown[] = [];
    let rpcMessage = "";
    if (rpcJsonRaw) {
      try {
        const parsed = JSON.parse(rpcJsonRaw);
        const errObj = parsed?.error && typeof parsed.error === "object" ? parsed.error : parsed;
        if (typeof errObj?.message === "string" && errObj.message.trim()) rpcMessage = errObj.message.trim();
        if (Array.isArray(errObj?.details)) detailObjects.push(...errObj.details);
      } catch {}
    }
    for (const extraBytes of pbAllBytes(errMsg, 10)) {
      const s = pbStr(extraBytes).trim();
      if (!s) continue;
      try {
        detailObjects.push(JSON.parse(s));
      } catch {}
    }

    const links: AgyActionLink[] = [];
    const seenUrls = new Set<string>();
    const { reason, validationMessage } = collectRpcErrorDetails(detailObjects, links, seenUrls);

    const primaryMessage = (rawTitle && QUOTA_RE.test(rawTitle) && rawTitle.length > 56)
      ? rawTitle
      : detail2 || detail9 || validationMessage || rpcMessage || rawTitle;
    if (!primaryMessage) return null;

    const title = deriveErrorTitle(rawTitle, primaryMessage, reason);
    return {
      step_index: idx,
      source: "SYSTEM",
      type: "ERROR_MESSAGE",
      status: "DONE",
      ...(createdAt ? { created_at: createdAt } : {}),
      fatal,
      title,
      error: primaryMessage,
      ...(errorId ? { error_id: errorId } : {}),
      ...(code !== null ? { code } : {}),
      ...(reason ? { reason } : {}),
      ...(links.length ? { links } : {}),
    };
  }

  if (stepType === 15 && (status === 5 || status === 6)) {
    const planner = pbFirstBytes(payload, 20);
    const content = pbStr(pbFirstBytes(planner, 1));
    const thinking = pbStr(pbFirstBytes(planner, 3)).trim();
    const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
    for (const tcBytes of pbAllBytes(planner, 7)) {
      const name = pbStr(pbFirstBytes(tcBytes, 2)).trim();
      if (!name) continue;
      const rawArgs = pbStr(pbFirstBytes(tcBytes, 3)).trim();
      let args: Record<string, unknown> = {};
      if (rawArgs) {
        try {
          const parsed = JSON.parse(rawArgs);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed;
        } catch {}
      }
      toolCalls.push({ name, args });
    }
    return {
      step_index: idx,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: status === 6 ? "CANCELED" : "ERROR",
      ...(createdAt ? { created_at: createdAt } : {}),
      ...(thinking ? { thinking } : {}),
      ...(content ? { content } : {}),
      ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
    };
  }

  if (stepType === 132 && (status === 5 || status === 6 || status === 7)) {
    const reason = pbStr(pbFirstBytes(payload, 5, 34, 5)).trim();
    const fallback = status === 7 ? "Permission denied" : status === 6 ? "Interrupted" : "Tool execution failed";
    return {
      step_index: idx,
      source: "MODEL",
      type: "GENERIC",
      status: status === 6 ? "CANCELED" : "ERROR",
      ...(status === 7 ? { declined: true } : {}),
      ...(createdAt ? { created_at: createdAt } : {}),
      error: reason || fallback,
    };
  }

  return null;
}

/** Build a docked `QuotaWarning` card payload from a fatal DB `ERROR_MESSAGE` record. */
export function warningFromDbErrorRecord(r: Record<string, any> | null | undefined): QuotaWarning | null {
  if (!r || r.type !== "ERROR_MESSAGE" || !r.fatal) return null;
  const message = typeof r.error === "string" ? r.error.trim() : "";
  if (!message) return null;
  const title = typeof r.title === "string" && r.title.trim() ? r.title.trim() : "Antigravity error";
  const errorId = typeof r.error_id === "string" && r.error_id.trim() ? r.error_id.trim() : null;
  const links: AgyActionLink[] = Array.isArray(r.links)
    ? r.links.filter((l: any) => l && typeof l.label === "string" && typeof l.url === "string" && safeHttpUrl(l.url))
    : [];
  const key = errorId ? `agy:err:${errorId}` : `agy:msg:${message.toLowerCase().replace(/\s+/g, " ")}`;
  return {
    id: `agy-quota-${stableHash(key)}`,
    title,
    message,
    errorId,
    ...(links.length ? { links } : {}),
  };
}

function copyFileBounded(srcPath: string, dstPath: string, maxBytes: number): number {
  const srcFd = openSync(srcPath, "r");
  try {
    const dstFd = openSync(dstPath, "wx", 0o600);
    try {
      const buf = Buffer.alloc(64 * 1024);
      let offset = 0;
      for (;;) {
        const n = readSync(srcFd, buf, 0, buf.length, offset);
        if (n <= 0) break;
        offset += n;
        if (offset > maxBytes) throw new Error("DB snapshot exceeded size cap");
        writeFileSync(dstFd, buf.subarray(0, n));
      }
      return offset;
    } finally {
      closeSync(dstFd);
    }
  } finally {
    closeSync(srcFd);
  }
}

const PARENT_SQL = "SELECT data FROM parent_references ORDER BY idx DESC LIMIT 1";

function querySnapshotRows(snapDb: string): { rows: AgyDbStepRow[]; maxIdx: number; parent: AgyParentRef | null } {
  const DatabaseSync = getNodeSqlite();
  if (DatabaseSync) {
    const db = new DatabaseSync(snapDb, { readOnly: true });
    try {
      let parent: AgyParentRef | null = null;
      try {
        const row = db.prepare(PARENT_SQL).get() as { data?: Uint8Array | Buffer | null } | undefined;
        if (row?.data) parent = decodeAgyParentRef(new Uint8Array(row.data.buffer, row.data.byteOffset, row.data.byteLength));
      } catch {
        // no parent_references (an older CLI): not a fork as far as we can tell
      }
      const maxRow = db.prepare("SELECT max(idx) AS max_idx FROM steps").get() as { max_idx?: number | null } | undefined;
      const maxIdx = typeof maxRow?.max_idx === "number" && Number.isFinite(maxRow.max_idx) ? maxRow.max_idx : -1;
      const rawRows = db.prepare(SPECIAL_STEPS_SQL).all() as Array<{
        idx: number;
        step_type: number;
        status: number;
        step_payload: Uint8Array | Buffer | null;
      }>;
      const rows: AgyDbStepRow[] = [];
      for (const r of rawRows) {
        if (typeof r.idx !== "number" || !r.step_payload) continue;
        const payload = r.step_payload instanceof Uint8Array
          ? new Uint8Array(r.step_payload.buffer, r.step_payload.byteOffset, r.step_payload.byteLength)
          : new Uint8Array(r.step_payload);
        rows.push({ idx: r.idx, stepType: Number(r.step_type), status: Number(r.status), payload });
      }
      return { rows, maxIdx, parent };
    } finally {
      db.close();
    }
  }

  // Fallback for Node 20 runtimes without built-in `node:sqlite`: use `sqlite3 -json` if installed.
  let parent: AgyParentRef | null = null;
  try {
    const hex = execFileSync("sqlite3", ["-readonly", snapDb, "SELECT hex(data) FROM parent_references ORDER BY idx DESC LIMIT 1;"], {
      encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (hex) parent = decodeAgyParentRef(new Uint8Array(Buffer.from(hex, "hex")));
  } catch {}
  const out = execFileSync(
    "sqlite3",
    ["-readonly", "-json", snapDb, `SELECT coalesce(max(idx), -1) AS max_idx FROM steps; ${SPECIAL_STEPS_HEX_SQL};`],
    { encoding: "utf8", timeout: 3000, maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] },
  );
  // sqlite3 -json prints two JSON arrays when given two statements, or we can run two quick calls.
  const arrays = out.trim().split(/\]\s*\[/);
  if (arrays.length === 2) {
    const firstArr = JSON.parse(`${arrays[0]}]`) as Array<{ max_idx?: number }>;
    const secondArr = JSON.parse(`[${arrays[1]}`) as Array<{ idx: number; step_type: number; status: number; hex_payload: string }>;
    const maxIdx = typeof firstArr[0]?.max_idx === "number" ? firstArr[0].max_idx : -1;
    const rows: AgyDbStepRow[] = secondArr
      .filter((r) => typeof r.idx === "number" && typeof r.hex_payload === "string" && r.hex_payload.length > 0)
      .map((r) => ({
        idx: r.idx,
        stepType: Number(r.step_type),
        status: Number(r.status),
        payload: new Uint8Array(Buffer.from(r.hex_payload, "hex")),
      }));
    return { rows, maxIdx, parent };
  }
  const parsed = JSON.parse(out) as Array<{ max_idx?: number; idx?: number; step_type?: number; status?: number; hex_payload?: string }>;
  let maxIdx = -1;
  const rows: AgyDbStepRow[] = [];
  for (const r of parsed) {
    if (typeof r.max_idx === "number") maxIdx = r.max_idx;
    if (typeof r.idx === "number" && typeof r.hex_payload === "string" && r.hex_payload.length > 0) {
      rows.push({
        idx: r.idx,
        stepType: Number(r.step_type),
        status: Number(r.status),
        payload: new Uint8Array(Buffer.from(r.hex_payload, "hex")),
      });
    }
  }
  return { rows, maxIdx, parent };
}

/**
 * Read settled error/canceled/refused steps from `conversations/<id>.db`, cached by
 * `.db` + `.db-wal` stat metadata so unchanged files incur zero copies or queries.
 */
export function readAgyDbSpecialSteps(dbPath: string | null | undefined): { steps: Map<number, AgyDbSyntheticRecord>; maxIdx: number; parent: AgyParentRef | null } {
  if (!dbPath || !existsSync(dbPath)) return { steps: new Map(), maxIdx: -1, parent: null };
  let snapDir: string | null = null;
  try {
    const dbStat = statSync(dbPath);
    if (!dbStat.isFile()) return { steps: new Map(), maxIdx: -1, parent: null };
    const walPath = `${dbPath}-wal`;
    const walStat = existsSync(walPath) ? statSync(walPath) : null;
    const totalBytes = dbStat.size + (walStat?.isFile() ? walStat.size : 0);
    if (totalBytes <= 0 || totalBytes > MAX_DB_SNAPSHOT_BYTES) return { steps: new Map(), maxIdx: -1, parent: null };

    const key = `${dbStat.dev}:${dbStat.ino}:${dbStat.size}:${dbStat.mtimeMs}|${
      walStat?.isFile() ? `${walStat.dev}:${walStat.ino}:${walStat.size}:${walStat.mtimeMs}` : "nowal"
    }`;
    const hit = dbCache.get(dbPath);
    if (hit && hit.key === key) {
      return { steps: hit.steps, maxIdx: hit.maxIdx, parent: hit.parent };
    }

    snapDir = mkdtempSync(join(tmpdir(), "herdr-chat-agy-db-"));
    const snapDb = join(snapDir, "conv.db");
    const copiedDb = copyFileBounded(dbPath, snapDb, MAX_DB_SNAPSHOT_BYTES);
    if (walStat?.isFile() && walStat.size > 0) {
      copyFileBounded(walPath, `${snapDb}-wal`, MAX_DB_SNAPSHOT_BYTES - copiedDb);
    }

    const postDb = statSync(dbPath);
    const postWal = existsSync(walPath) ? statSync(walPath) : null;
    const postKey = `${postDb.dev}:${postDb.ino}:${postDb.size}:${postDb.mtimeMs}|${
      postWal?.isFile() ? `${postWal.dev}:${postWal.ino}:${postWal.size}:${postWal.mtimeMs}` : "nowal"
    }`;

    const { rows, maxIdx, parent } = querySnapshotRows(snapDb);
    const steps = new Map<number, AgyDbSyntheticRecord>();
    for (const row of rows) {
      const decoded = decodeAgyDbStep(row);
      if (decoded) steps.set(row.idx, decoded);
    }

    // Only cache when `.db` and `.db-wal` did not change mid-copy, preventing torn WAL frame caching.
    if (postKey === key) {
      dbCache.delete(dbPath);
      dbCache.set(dbPath, { key, steps, maxIdx, parent });
      if (dbCache.size > MAX_CACHE_ENTRIES) {
        const oldest = dbCache.keys().next().value;
        if (oldest !== undefined) dbCache.delete(oldest);
      }
    }
    return { steps, maxIdx, parent };
  } catch {
    return { steps: new Map(), maxIdx: -1, parent: null };
  } finally {
    if (snapDir) {
      try { rmSync(snapDir, { recursive: true, force: true }); } catch {}
    }
  }
}
