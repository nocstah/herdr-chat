// Claude Code's session files: ~/.claude/projects/<cwd, non-alphanumerics → '-'>/<id>.jsonl
// ($CLAUDE_CONFIG_DIR instead of ~/.claude), and the CLI's live-process registry
// ~/.claude/sessions/<pid>.json.
import { closeSync, constants as fsConstants, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { join, basename } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import type { ImageBlock, NormalizedEvent, SessionInfo, SessionScope } from "../types.ts";
import { jsonlFiles, readJsonlFrom, subdirs, type JsonlTailCursor, type OversizedLineInfo } from "../../jsonl.ts";
import { makeJsonlLazyImage } from "../../image-cache.ts";
import { MAX_PICTURE } from "../../render.ts";
import { isSystemEnvelope } from "../../envelopes.ts";

type Rec = Record<string, any>;

export function configDir(): string {
  return process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
}

/** The CLI resolves the cwd (macOS /tmp → /private/tmp), then replaces every non-alphanumeric with '-'. */
export function projectDir(cwd: string, dir: string = configDir()): string {
  let real = cwd;
  try {
    real = realpathSync(cwd);
  } catch {}
  let enc = real.replace(/[^A-Za-z0-9]/g, "-");
  // Long names are cut and given a hash (sessions docs); 200 is the CLI's limit.
  if (enc.length > 200) enc = enc.slice(0, 200) + "-" + createHash("sha256").update(real).digest("hex").slice(0, 8);
  return join(dir, "projects", enc);
}

/** `dir`: the Claude config folder (another process's CLAUDE_CONFIG_DIR), else this one's. */
export function sessionPath(cwd: string, id: string, dir?: string): string {
  return join(projectDir(cwd, dir), `${id}.jsonl`);
}

/** Session `id`'s transcript, in whichever project folder has it, or null. */
export function findClaudeSessionFile(dir: string, id: string): string | null {
  const projects = join(dir, "projects");
  try {
    for (const folder of readdirSync(projects)) {
      const candidate = join(projects, folder, `${id}.jsonl`);
      if (existsSync(candidate)) return candidate;
    }
  } catch {}
  return null;
}

/**
 * The transcript of a session Claude Code runs in `cwd` now. It stays in the project folder of where the
 * session was started, also when it's resumed from another folder (2.1.358), so one that isn't under
 * `cwd`'s is looked for by its id. Not written yet: where a session started in `cwd` gets it.
 */
export function openSessionPath(cwd: string, id: string, dir: string = configDir()): string {
  const file = sessionPath(cwd, id, dir);
  return existsSync(file) ? file : findClaudeSessionFile(dir, id) ?? file;
}

export function sessionIdOf(path: string): string {
  return basename(path).replace(/\.jsonl$/, "");
}

/**
 * Claude Code telemetry/housekeeping JSONL records that carry no UI timeline
 * state (including `api-request-blob`, which duplicates hundreds of MiB of
 * base64 images). Their `"type"` field is written at byte 1, so we skip them
 * before buffering or decoding the line.
 */
export const CLAUDE_SKIP_HEAD_RE =
  /^\{"type":"(?:api-request-blob|api-request|api-request-route|api-request-shape|call-started|file-history-snapshot|last-prompt|ai-title|atis-latch|mode|session-owner|tools-used)"[,}]/;

function dimensionsHint(tur: unknown): { w: number; h: number } | null {
  const d = (tur as Rec)?.file?.dimensions;
  if (!d || typeof d !== "object") return null;
  const w = Number(d.displayWidth ?? d.originalWidth);
  const h = Number(d.displayHeight ?? d.originalHeight);
  return Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0 ? { w: Math.round(w), h: Math.round(h) } : null;
}

/**
 * Strips duplicated `toolUseResult.file.base64` payloads and replaces embedded
 * base64 image blocks with lightweight byte-range `LazyImage` pointers so a
 * parsed transcript keeps tens of MiB in heap instead of gigabytes.
 */
export function slimClaudeRecord(r: Rec, file: string, start: number, end: number): Rec {
  if (!r || typeof r !== "object") return r;
  if (r.type === "user") {
    let sizeHint: { w: number; h: number } | null = null;
    if (r.toolUseResult && typeof r.toolUseResult === "object" && !Array.isArray(r.toolUseResult)) {
      sizeHint = dimensionsHint(r.toolUseResult);
      if (r.toolUseResult.file && typeof r.toolUseResult.file === "object" && typeof r.toolUseResult.file.base64 === "string") {
        const { base64: _drop, ...fileRest } = r.toolUseResult.file;
        r.toolUseResult = { ...r.toolUseResult, file: fileRest };
      }
    }
    const content = r.message?.content;
    if (Array.isArray(content)) {
      for (let ci = 0; ci < content.length; ci++) {
        const b = content[ci];
        if (!b || typeof b !== "object") continue;
        if (b.type === "image" && b.source?.type === "base64" && typeof b.source.data === "string" && b.source.data.length) {
          const mimeType = typeof b.source.media_type === "string" ? b.source.media_type : "image/png";
          b.source = {
            type: "lazy",
            lazy: makeJsonlLazyImage({
              file,
              start,
              end,
              mimeType,
              base64: b.source.data,
              extractBase64: (p) => {
                const s = p?.message?.content?.[ci]?.source;
                return typeof s?.data === "string" ? s.data : null;
              },
            }),
          };
        } else if (b.type === "tool_result" && Array.isArray(b.content)) {
          for (let si = 0; si < b.content.length; si++) {
            const sub = b.content[si];
            if (!sub || typeof sub !== "object") continue;
            if (sub.type === "image" && sub.source?.type === "base64" && typeof sub.source.data === "string" && sub.source.data.length) {
              const mimeType = typeof sub.source.media_type === "string" ? sub.source.media_type : "image/png";
              sub.source = {
                type: "lazy",
                lazy: makeJsonlLazyImage({
                  file,
                  start,
                  end,
                  mimeType,
                  base64: sub.source.data,
                  sizeHint: b.content.length === 1 ? sizeHint : null,
                  extractBase64: (p) => {
                    const s = p?.message?.content?.[ci]?.content?.[si]?.source;
                    return typeof s?.data === "string" ? s.data : null;
                  },
                }),
              };
            }
          }
        }
      }
    }
  } else if (r.type === "attachment" && r.attachment?.type === "queued_command" && Array.isArray(r.attachment.prompt)) {
    const prompt = r.attachment.prompt;
    for (let pi = 0; pi < prompt.length; pi++) {
      const b = prompt[pi];
      if (!b || typeof b !== "object") continue;
      if (b.type === "image" && b.source?.type === "base64" && typeof b.source.data === "string" && b.source.data.length) {
        const mimeType = typeof b.source.media_type === "string" ? b.source.media_type : "image/png";
        b.source = {
          type: "lazy",
          lazy: makeJsonlLazyImage({
            file,
            start,
            end,
            mimeType,
            base64: b.source.data,
            extractBase64: (p) => {
              const s = p?.attachment?.prompt?.[pi]?.source;
              return typeof s?.data === "string" ? s.data : null;
            },
          }),
        };
      }
    }
  }
  return r;
}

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

function buildOversizedClaudeStub(info: OversizedLineInfo): Rec | null {
  const edge = `${info.head}\n${info.tail}`;
  if (/"isSidechain"\s*:\s*true\b/.test(edge)) return null;
  const uuid = extractJsonStringField(info.head, "uuid") ?? extractJsonStringField(info.tail, "uuid");
  if (!uuid) return null;
  const parentUuid = extractJsonStringField(info.head, "parentUuid") ?? extractJsonStringField(info.tail, "parentUuid");
  const logicalParentUuid = extractJsonStringField(info.head, "logicalParentUuid") ?? extractJsonStringField(info.tail, "logicalParentUuid");
  const timestamp = extractJsonStringField(info.head, "timestamp") ?? extractJsonStringField(info.tail, "timestamp");
  return {
    type: "system",
    subtype: "oversized_stub",
    uuid,
    ...(parentUuid ? { parentUuid } : {}),
    ...(logicalParentUuid ? { logicalParentUuid } : {}),
    ...(timestamp ? { timestamp } : {}),
    oversizedBytes: info.bytes,
  };
}

export type ReadClaudeTranscriptResult = {
  records: Rec[];
  /** Records paired with the file byte offset immediately after their newline (for per-record cursor commits). */
  entries: Array<{ rec: Rec; end: number }>;
  next: number;
  size: number;
  truncated: boolean;
  missing: boolean;
  oversized: number;
};

/**
 * Streams a Claude Code JSONL transcript from byte `from`, skipping telemetry
 * records, slimming embedded base64 images into byte-range `LazyImage`s, and
 * preserving `uuid`/`parentUuid` chain stubs for skipped >64 MiB lines.
 */
export function readClaudeTranscriptFrom(
  path: string,
  opts: {
    from?: number;
    completeOnly?: boolean;
    maxLineBytes?: number;
    cursor?: JsonlTailCursor | null;
    onOversized?: (info: OversizedLineInfo) => void;
  } = {},
): ReadClaudeTranscriptResult {
  const records: Rec[] = [];
  const entries: Array<{ rec: Rec; end: number }> = [];
  const res = readJsonlFrom(
    path,
    {
      from: opts.from ?? 0,
      completeOnly: opts.completeOnly ?? false,
      ...(opts.maxLineBytes !== undefined ? { maxLineBytes: opts.maxLineBytes } : {}),
      cursor: opts.cursor,
      skipHead: (head) => CLAUDE_SKIP_HEAD_RE.test(head),
      onOversized: (info) => {
        opts.onOversized?.(info);
        const stub = buildOversizedClaudeStub(info);
        if (stub) {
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
          const slim = slimClaudeRecord(r, path, start, end);
          records.push(slim);
          entries.push({ rec: slim, end: end + 1 });
        }
      } catch {}
    },
  );
  return { records, entries, next: res.next, size: res.size, truncated: res.truncated, missing: res.missing, oversized: res.oversized };
}

/** The records of a transcript (streamed safely past 512 MiB); unparsable and telemetry lines are skipped. */
export function readTranscript(path: string): Rec[] {
  try {
    return readClaudeTranscriptFrom(path, { from: 0, completeOnly: false }).records;
  } catch {
    return [];
  }
}

/**
 * Whether the session was started in Claude Code's Code Mode (experimental),
 * whose `repl-mode` records say so. Claude Code resumes such a session only in
 * its terminal (`CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1 claude --resume <id>`):
 * `claude -p --resume` exits with "This session was started in Code Mode …
 * so it can't be resumed here" (2.1.329), so a chat can't take it over.
 */
export function codeModeSession(path: string): boolean {
  let found = false;
  try {
    readJsonlFrom(
      path,
      { from: 0, completeOnly: false, skipHead: (head) => !head.includes('"repl-mode"') },
      ({ line }) => {
        try {
          const r = JSON.parse(line);
          if (r?.type === "repl-mode" && r.replMode === true) {
            found = true;
            return false;
          }
        } catch {}
      },
    );
  } catch {}
  return found;
}

/** A user record that a person typed (not a tool result, a CLI marker or a meta record). */
/**
 * A `!` command the person ran in Claude Code's TUI (its bash mode): the
 * command (`<bash-input>`), or what it printed (`<bash-stdout>` and
 * `<bash-stderr>`, the next record). Else null.
 */
export function bashOf(r: Rec): { input: string } | { stdout: string; stderr: string } | null {
  if (r?.type !== "user" || r.isSidechain) return null;
  const c = r.message?.content;
  const text = typeof c === "string" ? c : Array.isArray(c) && c.length === 1 && c[0]?.type === "text" ? String(c[0].text ?? "") : null;
  if (text === null) return null;
  const t = text.trim();
  const input = /^<bash-input>([\s\S]*)<\/bash-input>$/.exec(t);
  if (input) return { input: input[1]! };
  if (!t.startsWith("<bash-stdout>") && !t.startsWith("<bash-stderr>")) return null;
  const part = (tag: string) => new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(t)?.[1] ?? "";
  return { stdout: part("bash-stdout"), stderr: part("bash-stderr") };
}

/**
 * bashOf's records as a Bash tool card, as Pi's own `!` runs show (pi/adapter.ts
 * bashExecution): the command starts a card (`callId`: the record's), its output
 * ends the open one. `open`: the card waiting for its output, carried from record
 * to record by the caller.
 */
export function bashEvents(r: Rec, open: { callId: string | null }, t: { ts?: number }): NormalizedEvent[] | null {
  const b = bashOf(r);
  if (!b) return null;
  if ("input" in b) {
    open.callId = `you-bash-${String(r.uuid ?? Date.now())}`; // "you-": the person's run, a card of its own (rows.js)
    return [{ type: "tool_call", callId: open.callId, name: "Bash", args: { command: b.input }, ...t }];
  }
  if (!open.callId) return [];
  const callId = open.callId;
  open.callId = null;
  const output = [b.stdout, b.stderr].filter((s) => s.trim()).join("\n");
  return [{ type: "tool_ended", callId, name: "Bash", isError: Boolean(b.stderr.trim()) && !b.stdout.trim(), output, ...t }];
}

/**
 * Images the terminal view sent as `@` mentions ahead of the message
 * (terminal.ts sendImages: files named herdr-chat-<16 hex>.<ext>): the text
 * without them, and their files, shown as the message's images.
 */
export const SENT_IMAGE = /^@(?:"([^"]*\/herdr-chat-[0-9a-f]{16}\.(?:png|jpe?g|gif|webp))"|(\S*\/herdr-chat-[0-9a-f]{16}\.(?:png|jpe?g|gif|webp)))(?:\s+|$)/;
export function sentImages(text: string): { text: string; files: string[] } {
  const files: string[] = [];
  let rest = text;
  for (let m = SENT_IMAGE.exec(rest); m; m = SENT_IMAGE.exec(rest)) {
    files.push((m[1] ?? m[2])!);
    rest = rest.slice(m[0].length);
  }
  return files.length ? { text: rest, files } : { text, files };
}

/** A sent image's file as an image block, safely read with O_NONBLOCK, regular-file check, size cap and magic bytes. */
export function imageFile(path: string): ImageBlock | null {
  if (!path || path.includes("\0")) return null;
  let fd: number | null = null;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_PICTURE) return null;
    const cap = Math.min(MAX_PICTURE, st.size) + 1;
    const buf = Buffer.allocUnsafe(cap);
    let total = 0;
    while (total < cap) {
      const n = readSync(fd, buf, total, cap - total, total);
      if (n <= 0) break;
      total += n;
    }
    if (total <= 0 || total > MAX_PICTURE) return null;
    const bytes = buf.subarray(0, total);
    let mimeType: string | null = null;
    if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) mimeType = "image/png";
    else if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) mimeType = "image/jpeg";
    else if (bytes.length >= 6 && /^GIF8[79]a$/.test(bytes.subarray(0, 6).toString("latin1"))) mimeType = "image/gif";
    else if (bytes.length >= 12 && bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP") mimeType = "image/webp";
    if (!mimeType) return null;
    return { data: bytes.toString("base64"), mimeType };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch {}
    }
  }
}

/**
 * A message the person typed while the agent worked, as Claude Code (2.1.3xx) writes it when it hands the message to the
 * agent between two of its steps: an attachment record, not a user record (the queue's own bookkeeping, the
 * `queue-operation` records, says when it was typed and when it went in; they are never shown):
 *   {"type":"attachment","attachment":{"type":"queued_command","prompt":"…","commandMode":"prompt","origin":{"kind":"human"},…}}
 * Its text (`@path` mentions included, as typed), or null for any other record: a finished task's notification
 * (`commandMode: "task-notification"`), another session's message (`origin.kind: "peer"`), a subagent's.
 * A message the agent took only once its turn was over is a user record as before (promptText).
 */
/**
 * Claude Code (2.1.33x) writes a block pasted into its prompt in tags, the TUI showing it as "[Pasted text #1 +N lines]":
 *   "<typed words>\n\n<pasted_content id=\"f4fa\">\n<the paste>\n</pasted_content id=\"f4fa\">\n"
 * A long message this chat sends is typed into the terminal as a paste, so its record comes back that way. The text
 * without the tags: the echo matches the message it confirms (not "from outside" beside it), and a paste reads as typed.
 */
export function unwrapPasted(text: string): string {
  if (!text.includes("<pasted_content")) return text;
  const out = text.replace(/<pasted_content id="([^"]*)">\n?([\s\S]*?)\n?<\/pasted_content(?: id="\1")?>/g, (_m, _id, body: string) => body);
  return out === text ? text : out.trim();
}

export function queuedPrompt(r: Rec): { text: string; content: unknown } | null {
  if (r.type !== "attachment" || r.isSidechain) return null;
  const a = r.attachment;
  if (!a || typeof a !== "object" || a.type !== "queued_command" || a.commandMode !== "prompt") return null;
  if (a.origin != null && a.origin.kind !== "human") return null;
  const p = a.prompt;
  const text = typeof p === "string" ? p : Array.isArray(p) ? p.filter((b: Rec) => b?.type === "text").map((b: Rec) => String(b.text ?? "")).join("\n") : "";
  if (!text.trim() && !(Array.isArray(p) && p.some((b: Rec) => b?.type === "image"))) return null;
  return { text: unwrapPasted(text), content: p };
}

export function promptText(r: Rec): string | null {
  if (r.type !== "user" || r.isSidechain || r.isMeta || r.isCompactSummary) return null;
  const c = r.message?.content;
  let text: string;
  if (typeof c === "string") text = c;
  else if (Array.isArray(c)) {
    if (c.some((b: Rec) => b?.type === "tool_result")) return null;
    text = c.filter((b: Rec) => b?.type === "text").map((b: Rec) => b.text).join("\n");
    if (!text && !c.some((b: Rec) => b?.type === "image")) return null;
  } else return null;
  const trimmed = text.trim();
  const cmd = /^(?:<command-message>[\s\S]*?<\/command-message>\s*)?<command-name>\/?([^<]*)<\/command-name>/.exec(trimmed);
  if (cmd) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(trimmed)?.[1]?.trim();
    return `/${cmd[1]!.trim()}${args ? " " + args : ""}`;
  }
  if (/^<local-command-(stdout|stderr|caveat)>/.test(trimmed)) return null;
  if (bashOf(r)) return null;
  if (/^\[Request interrupted by user/.test(trimmed)) return null;
  return unwrapPasted(text);
}

/** True when a user record is a genuine human prompt (not a system/task-notification envelope). */
export function isHumanPrompt(r: Rec, text: string): boolean {
  if (r.promptSource === "system") return false;
  if (r.origin && typeof r.origin === "object" && r.origin.kind && r.origin.kind !== "human") return false;
  if (r.turnOrigin && r.turnOrigin !== "human" && r.turnOrigin !== "user" && r.turnOrigin !== "prompt") return false;
  return !isSystemEnvelope(text);
}

/** Reads `<sessionDir>/subagents/agent-<taskId>.meta.json` when available (non-fatal if absent). */
export function readAgentMeta(sessionDir: string, taskId: string | undefined): Rec | null {
  if (!sessionDir || !taskId || !/^[A-Za-z0-9_.-]+$/.test(taskId)) return null;
  const p = join(sessionDir, "subagents", `agent-${taskId}.meta.json`);
  if (!existsSync(p)) return null;
  try {
    const parsed = JSON.parse(readFileSync(p, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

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
  let cwd: string | null = null;
  const ids = new Set<string>();
  try {
    readJsonlFrom(
      path,
      { from: 0, completeOnly: false, skipHead: (head) => CLAUDE_SKIP_HEAD_RE.test(head) },
      ({ line }) => {
        if (!line.trim()) return;
        let r: Rec;
        try {
          r = JSON.parse(line);
          if (!r || typeof r !== "object") return;
        } catch {
          return;
        }
        if (r.type === "custom-title" && typeof r.customTitle === "string") name = r.customTitle || null;
        if (!cwd && typeof r.cwd === "string" && r.cwd) cwd = r.cwd;
        if (r.isSidechain) return;
        const p = promptText(r);
        if (p !== null) {
          count++;
          if (!first && isHumanPrompt(r, p)) first = p.slice(0, 200);
        } else if (r.type === "assistant" && !r.isVirtual && typeof r.message?.id === "string" && !ids.has(r.message.id)) {
          // (Code Mode records each call its code made as an assistant record of its own, `isVirtual`: not a message.)
          ids.add(r.message.id);
          count++;
        }
      },
    );
  } catch {}
  return { path, name, firstMessage: first, modified: st.mtimeMs, messageCount: count, cwd };
}

/**
 * This cwd's session files, or with `all` every project's (ours are `entrypoint:
 * sdk-cli`; the TUI's own picker hides them, ours doesn't).
 */
export function sessionFiles(cwd: string, scope: SessionScope): string[] {
  return jsonlFiles(scope === "all" ? subdirs(join(configDir(), "projects")) : [projectDir(cwd)]);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Another live Claude Code process on this session, from the CLI's own registry. */
export function liveHolder(sessionId: string, exceptPid?: number): { pid: number; kind?: string } | null {
  const dir = join(configDir(), "sessions");
  if (!existsSync(dir)) return null;
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return null;
  }
  for (const n of names) {
    if (!n.endsWith(".json")) continue;
    try {
      const r = JSON.parse(readFileSync(join(dir, n), "utf8"));
      if (r?.sessionId === sessionId && typeof r.pid === "number" && r.pid !== exceptPid && pidAlive(r.pid)) return { pid: r.pid, kind: r.kind };
    } catch {}
  }
  return null;
}

/** `effortLevel` and `permissions.defaultMode` from the user's settings, if set. */
export function readUserSettings(): { effortLevel?: string; defaultMode?: string } {
  try {
    const s = JSON.parse(readFileSync(join(configDir(), "settings.json"), "utf8"));
    return {
      ...(typeof s?.effortLevel === "string" ? { effortLevel: s.effortLevel } : {}),
      ...(typeof s?.permissions?.defaultMode === "string" ? { defaultMode: s.permissions.defaultMode } : {}),
    };
  } catch {
    return {};
  }
}
