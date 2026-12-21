// Provider-neutral `/btw` side-question engine for Claude Code, Codex, and Pi.
//
// Each provider forks the active conversation headlessly in read-only mode so side
// questions work mid-turn without interrupting or mutating the main conversation:
//   - Claude Code: `claude -p --resume <id> --fork-session --session-id <new> --output-format stream-json --tools Read,Grep,Glob`
//                  with `--strict-mcp-config` (no MCP servers: theirs are tools too, and not read-only ones)
//                  and `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`; cleanup unlinks `<new>.jsonl` (+ `<new>/`).
//   - Codex:       `codex exec --json --skip-git-repo-check -s read-only fork <thread> -`
//                  and `resume <copyId> -` for follow-ups; cleanup runs `codex delete --force <copyId>`.
//   - Pi:          `pi -p --fork <session> --session-dir <scratchDir> --mode json --tools read,grep,find,ls --no-extensions -- <prompt>`
//                  and `--session <copyFile>` for follow-ups; cleanup deletes `<scratchDir>`.
//
// Antigravity uses its native TUI `/btw` engine (`host/providers/antigravity/btw.ts`).
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
} from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { homedir, tmpdir } from "node:os";
import { presentTool } from "./tools.ts";
import { CLAUDE_TOOLS } from "./providers/claude/tools.ts";
import { CODEX_TOOLS } from "./providers/codex/tools.ts";
import { PI_TOOLS } from "./providers/pi/tools.ts";
import { sessionDirs as piSessionDirs } from "./providers/pi/sessions.ts";
import { sideAgentEnv } from "./providers/env.ts";
import type { ForkToTabPlan } from "./providers/types.ts";
import {
  BTW_MAX_ANSWER_CHARS,
  BTW_MAX_EXCHANGES,
  BTW_MAX_QUESTION_CHARS,
  BTW_MAX_RUNNING,
  BTW_MAX_THREADS,
  buildForkedFollowPrompt,
  buildForkedSidePrompt,
  capBtwAnswer,
  oneLineBtw,
} from "./btw-types.ts";
import type {
  BtwContext,
  BtwExchange,
  BtwRunner,
  BtwRunnerOptions,
  BtwRunnerResult,
  BtwState,
  BtwThread,
  BtwToolStep,
} from "./btw-types.ts";

type Rec = Record<string, any>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROLLOUT_UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const SCRATCH_PREFIX = "herdr-chat-btw-";
const CLOCK_SLACK_MS = 2_000;
const ANSWER_TIMEOUT_MS = 150_000;
const STREAM_PUBLISH_MS = 80;

const CLAUDE_READ_TOOLS = "Read,Grep,Glob";
const PI_READ_TOOLS = "read,grep,find,ls";

type Leftover =
  | { kind: "claude"; configDir: string; id: string; parentId: string | null; cwd: string; proofPath: string; since: number }
  | { kind: "codex"; id: string; parentId: string | null; home: string | null; command: string; cwd: string; proofPath: string; since: number }
  | { kind: "pi"; dir: string; parentSession: string | null; agentDir: string | null; cwd: string; since: number };

export type StreamState = {
  answer: string;
  finalAnswer: string | null;
  thinking: string;
  tools: BtwToolStep[];
  model: string | null;
  error: string | null;
  threadId: string | null;
};

type InflightEntry = {
  controller: AbortController;
  /** Settles when the run has returned, so its agent process has ended. */
  done: Promise<void>;
};

export type BtwManagerOptions = {
  getContext: () => BtwContext;
  onChange: (state: BtwState | null) => void;
  log: (msg: string) => void;
  runner?: BtwRunner;
  answerTimeoutMs?: number;
  home?: string;
  scratchRoot?: string;
  newId?: () => string;
};

// ---------------------------------------------------------------- pure helpers

/** Read the cwd recorded in a Claude Code session JSONL (`--resume` looks up sessions by cwd). */
export function claudeSessionCwd(path: string | null): string | null {
  if (!path) return null;
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return null;
  }
  try {
    const size = Math.min(fstatSync(fd).size, 512 * 1024);
    const buf = Buffer.alloc(size);
    const n = readSync(fd, buf, 0, size, 0);
    for (const raw of buf.toString("utf8", 0, n).split("\n")) {
      const t = raw.trim();
      if (!t) continue;
      try {
        const rec = JSON.parse(t);
        if (rec && typeof rec === "object" && typeof rec.cwd === "string" && rec.cwd) {
          return rec.cwd;
        }
      } catch {}
    }
    return null;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** Locate `<configDir>/projects/<any>/<id>.jsonl` when present. */
export function findClaudeSessionFile(configDir: string, id: string): string | null {
  const projects = join(configDir, "projects");
  try {
    for (const folder of readdirSync(projects)) {
      const candidate = join(projects, folder, `${id}.jsonl`);
      if (existsSync(candidate)) return candidate;
    }
  } catch {}
  return null;
}

/** Locate `rollout-*-<id>.jsonl` in Codex's recent date folders or `sessions` root. */
export function findCodexRollout(codexHome: string, id: string): string | null {
  const sessions = join(codexHome, "sessions");
  const now = new Date();
  const days = [now, new Date(now.getTime() - 86_400_000)].flatMap((day) => [
    [day.getFullYear(), day.getMonth() + 1, day.getDate()],
    [day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate()],
  ]).map(([y, m, d]) => join(sessions, String(y), String(m).padStart(2, "0"), String(d).padStart(2, "0")));
  for (const folder of [...new Set(days), sessions]) {
    try {
      const hit = readdirSync(folder).find((name) => name.startsWith("rollout-") && name.endsWith(`-${id}.jsonl`));
      if (hit) return join(folder, hit);
    } catch {}
  }
  return null;
}

/** Find the session `.jsonl` written by Pi inside its isolated scratch directory. */
export function findPiCopyFile(scratchDir: string): string | null {
  try {
    const files = readdirSync(scratchDir)
      .filter((name) => name.endsWith(".jsonl"))
      .map((name) => join(scratchDir, name))
      .sort();
    return files.at(-1) ?? null;
  } catch {
    return null;
  }
}

function threadIdOf(sessionFile: string | null, sessionId?: string | null): string | null {
  if (sessionId && UUID_RE.test(sessionId)) return sessionId;
  if (!sessionFile) return null;
  return ROLLOUT_UUID_RE.exec(basename(sessionFile))?.[1] ?? null;
}

export function inferClaudeConfigDir(sessionFile: string | null, explicit: string | null | undefined, home: string): string {
  if (sessionFile) {
    const projects = dirname(dirname(sessionFile));
    if (basename(projects) === "projects") return dirname(projects);
  }
  if (explicit) return explicit;
  return process.env.CLAUDE_CONFIG_DIR || join(home, ".claude");
}

function inferPiAgentDir(sessionFile: string | null, explicit: string | null | undefined, home: string): string | null {
  if (explicit) return explicit;
  if (sessionFile) {
    const sessions = dirname(dirname(sessionFile));
    const candidate = dirname(sessions);
    if (basename(sessions) === "sessions" && candidate !== join(home, ".pi", "agent")) {
      return candidate;
    }
  }
  return null;
}

function defaultCodexHome(home: string): string {
  return process.env.CODEX_HOME || join(home, ".codex");
}

// ---------------------------------------------------------------- live stream parsers

function upsertTool(tools: BtwToolStep[], step: BtwToolStep): void {
  const idx = tools.findIndex((t) => t.id === step.id);
  if (idx >= 0) tools[idx] = { ...tools[idx]!, ...step };
  else tools.push(step);
}

/** Parse one line of `claude -p --output-format stream-json` (or `json`) into `st`. Returns true if visible fields changed. */
export function applyClaudeStreamLine(line: string, st: StreamState, cwd: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  let rec: Rec;
  try {
    rec = JSON.parse(trimmed);
  } catch {
    return false;
  }
  if (!rec || typeof rec !== "object") return false;

  if (rec.type === "stream_event" && rec.event && typeof rec.event === "object") {
    const ev = rec.event;
    if (ev.type === "content_block_start" && ev.content_block?.type === "tool_use") {
      const blk = ev.content_block;
      const id = String(blk.id ?? `tool-${st.tools.length}`);
      const name = String(blk.name ?? "tool");
      upsertTool(st.tools, { id, name, title: presentTool(CLAUDE_TOOLS, name, blk.input, cwd).title, status: "running" });
      return true;
    }
    if (ev.type === "content_block_delta" && ev.delta && typeof ev.delta === "object") {
      if (ev.delta.type === "text_delta" && typeof ev.delta.text === "string") {
        if (st.answer.length < BTW_MAX_ANSWER_CHARS) st.answer += ev.delta.text;
        return true;
      }
      if (ev.delta.type === "thinking_delta" && typeof ev.delta.thinking === "string") {
        if (st.thinking.length < 12_000) st.thinking += ev.delta.thinking;
        return true;
      }
    }
    return false;
  }

  if (rec.type === "assistant" && rec.message && typeof rec.message === "object") {
    let changed = false;
    if (typeof rec.message.model === "string" && rec.message.model) {
      st.model = rec.message.model;
      changed = true;
    }
    const content = Array.isArray(rec.message.content) ? rec.message.content : [];
    const texts: string[] = [];
    for (const blk of content) {
      if (!blk || typeof blk !== "object") continue;
      if (blk.type === "tool_use") {
        const id = String(blk.id ?? `tool-${st.tools.length}`);
        const name = String(blk.name ?? "tool");
        upsertTool(st.tools, { id, name, title: presentTool(CLAUDE_TOOLS, name, blk.input, cwd).title, status: "running" });
        changed = true;
      } else if (blk.type === "text" && typeof blk.text === "string" && blk.text) {
        texts.push(blk.text);
      } else if (blk.type === "thinking" && typeof blk.thinking === "string" && blk.thinking && !st.thinking) {
        st.thinking = blk.thinking.slice(0, 12_000);
        changed = true;
      }
    }
    if (texts.length) {
      const joined = texts.join("\n").trim();
      if (joined && joined.length >= st.answer.trim().length) {
        st.answer = capBtwAnswer(joined);
        changed = true;
      }
    }
    return changed;
  }

  if (rec.type === "user" && rec.message && typeof rec.message === "object") {
    let changed = false;
    const content = Array.isArray(rec.message.content) ? rec.message.content : [];
    for (const blk of content) {
      if (blk?.type === "tool_result" && typeof blk.tool_use_id === "string") {
        const existing = st.tools.find((t) => t.id === blk.tool_use_id);
        if (existing) {
          existing.status = blk.is_error === true ? "error" : "done";
          changed = true;
        }
      }
    }
    return changed;
  }

  if (rec.type === "result") {
    for (const t of st.tools) if (t.status === "running") t.status = "done";
    if (rec.is_error === true) {
      const msg = typeof rec.result === "string" && rec.result.trim()
        ? rec.result.trim()
        : Array.isArray(rec.errors) && rec.errors.length
          ? String(rec.errors[0])
          : "Claude Code returned an error.";
      st.error = msg;
      return true;
    }
    if (typeof rec.result === "string" && rec.result.trim()) {
      st.finalAnswer = capBtwAnswer(rec.result);
      st.answer = st.finalAnswer;
      return true;
    }
  }
  return false;
}

/** Parse one line of `codex exec --json` into `st`. Returns true if visible fields changed. */
export function applyCodexStreamLine(line: string, st: StreamState, cwd: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  let rec: Rec;
  try {
    rec = JSON.parse(trimmed);
  } catch {
    return false;
  }
  if (!rec || typeof rec !== "object") return false;

  if (rec.type === "thread.started" && typeof rec.thread_id === "string" && UUID_RE.test(rec.thread_id)) {
    st.threadId = rec.thread_id;
    return false;
  }
  if (rec.type === "turn.failed" || rec.type === "error") {
    const msg = typeof rec.error?.message === "string"
      ? rec.error.message
      : typeof rec.message === "string"
        ? rec.message
        : "Codex failed to answer.";
    st.error = msg;
    return true;
  }

  const phase = rec.type === "item.started" ? "running" : rec.type === "item.completed" ? "done" : rec.type === "item.updated" ? "running" : null;
  if (!phase || !rec.item || typeof rec.item !== "object") return false;
  const item = rec.item;

  if (item.type === "agent_message" && typeof item.text === "string" && item.text.trim()) {
    const capped = capBtwAnswer(item.text);
    st.answer = capped;
    if (phase === "done") st.finalAnswer = capped;
    return true;
  }
  if (item.type === "reasoning" && typeof item.text === "string" && item.text.trim()) {
    st.thinking = item.text.trim().slice(0, 12_000);
    return true;
  }
  if (item.type === "command_execution" || item.type === "mcp_tool_call" || item.type === "web_search" || item.type === "file_change") {
    const id = String(item.id ?? `codex-tool-${st.tools.length}`);
    const name = item.type === "command_execution" ? "shell" : item.type === "mcp_tool_call" ? String(item.tool ?? item.name ?? "mcp") : item.type;
    const args = item.type === "command_execution"
      ? { command: item.command ?? "" }
      : item.type === "web_search"
        ? { query: item.query ?? "" }
        : item.arguments ?? item;
    const title = presentTool(CODEX_TOOLS, name, args, cwd).title;
    const isErr = phase === "done" && (item.status === "failed" || (typeof item.exit_code === "number" && item.exit_code !== 0));
    upsertTool(st.tools, { id, name, title, status: isErr ? "error" : phase });
    return true;
  }
  return false;
}

/** Parse one line of `pi -p --mode json` into `st`. Returns true if visible fields changed. */
export function applyPiStreamLine(line: string, st: StreamState, cwd: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  let rec: Rec;
  try {
    rec = JSON.parse(trimmed);
  } catch {
    return false;
  }
  if (!rec || typeof rec !== "object") return false;

  if (rec.type === "message_update" && rec.assistantMessageEvent && typeof rec.assistantMessageEvent === "object") {
    const ev = rec.assistantMessageEvent;
    if (ev.type === "text_delta" && typeof ev.delta === "string") {
      if (st.answer.length < BTW_MAX_ANSWER_CHARS) st.answer += ev.delta;
      return true;
    }
    if (ev.type === "thinking_delta" && typeof ev.delta === "string") {
      if (st.thinking.length < 12_000) st.thinking += ev.delta;
      return true;
    }
    return false;
  }

  if (rec.type === "tool_execution_start") {
    const id = String(rec.toolCallId ?? `pi-tool-${st.tools.length}`);
    const name = String(rec.toolName ?? "tool");
    upsertTool(st.tools, { id, name, title: presentTool(PI_TOOLS, name, rec.args, cwd).title, status: "running" });
    return true;
  }

  if (rec.type === "tool_execution_end") {
    const id = String(rec.toolCallId ?? "");
    const existing = st.tools.find((t) => t.id === id);
    if (existing) {
      existing.status = rec.isError === true ? "error" : "done";
      return true;
    }
    return false;
  }

  if (rec.type === "message_end" && rec.message && typeof rec.message === "object" && rec.message.role === "assistant") {
    const msg = rec.message;
    if (typeof msg.provider === "string" && typeof msg.model === "string") {
      st.model = `${msg.provider}/${msg.model}`;
    } else if (typeof msg.model === "string") {
      st.model = msg.model;
    }
    const stop = String(msg.stopReason ?? "");
    if (stop === "error" || typeof msg.errorMessage === "string") {
      st.error = typeof msg.errorMessage === "string" && msg.errorMessage.trim() ? msg.errorMessage.trim() : "Pi returned an error.";
      return true;
    }
    const content = Array.isArray(msg.content) ? msg.content : [];
    const hasTools = content.some((b: Rec) => b?.type === "toolCall");
    if (!hasTools && stop !== "toolUse" && stop !== "aborted") {
      const text = content
        .filter((b: Rec) => b?.type === "text" && typeof b.text === "string")
        .map((b: Rec) => b.text as string)
        .join("")
        .trim();
      if (text) {
        st.finalAnswer = capBtwAnswer(text);
        st.answer = st.finalAnswer;
        return true;
      }
    }
  }
  return false;
}

// ---------------------------------------------------------------- subprocess runner

const MAX_STDOUT_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_BYTES = 512 * 1024;
/** After SIGKILL, how long the runner still waits for the child's `close`. */
const HARD_STOP_MS = 1_000;

export function defaultStreamRunner(command: string, args: string[], opts: BtwRunnerOptions): Promise<BtwRunnerResult> {
  return new Promise((resolve) => {
    // Without Herdr's hook variables (sideAgentEnv), or the side agent's own Herdr hook would report this
    // chat's pane as working, done or blocked.
    const env = sideAgentEnv(opts.env ?? {});
    if (opts.env && "NODE_OPTIONS" in opts.env && !opts.env.NODE_OPTIONS) delete env.NODE_OPTIONS;

    const child = spawn(command, args, {
      cwd: opts.cwd,
      env,
      stdio: [opts.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    });

    if (opts.stdin !== undefined && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(opts.stdin);
    }

    let stdout = "";
    let stderr = "";
    let lineBuf = "";
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let killEscalation: NodeJS.Timeout | null = null;
    let hardStop: NodeJS.Timeout | null = null;

    const terminate = () => {
      try { child.kill("SIGTERM"); } catch {}
      if (killEscalation) return;
      killEscalation = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
        // `close` waits for the pipes, which a process the agent started can hold open: stop waiting for it.
        hardStop = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(child.exitCode);
        }, HARD_STOP_MS);
        hardStop.unref();
      }, 1500);
      killEscalation.unref();
    };

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killEscalation) clearTimeout(killEscalation);
      if (hardStop) clearTimeout(hardStop);
      opts.signal?.removeEventListener("abort", onAbort);
      if (lineBuf.trim() && opts.onStdoutLine) {
        try { opts.onStdoutLine(lineBuf); } catch {}
      }
      resolve({ stdout, stderr, exitCode, timedOut, aborted });
    };

    const onAbort = () => {
      aborted = true;
      terminate();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, opts.timeoutMs);
    timer.unref();

    if (opts.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout?.on("data", (d: Buffer) => {
      const chunk = d.toString("utf8");
      if (stdout.length < MAX_STDOUT_BYTES) stdout += chunk.slice(0, MAX_STDOUT_BYTES - stdout.length);
      if (opts.onStdoutLine) {
        lineBuf += chunk;
        let nl = lineBuf.indexOf("\n");
        while (nl >= 0) {
          const line = lineBuf.slice(0, nl);
          lineBuf = lineBuf.slice(nl + 1);
          try { opts.onStdoutLine(line); } catch {}
          nl = lineBuf.indexOf("\n");
        }
      }
    });

    child.stderr?.on("data", (d: Buffer) => {
      if (stderr.length < MAX_STDERR_BYTES) stderr += d.toString("utf8").slice(0, MAX_STDERR_BYTES - stderr.length);
    });

    child.on("error", (e) => {
      stderr += e.message;
      finish(127);
    });
    child.on("close", (code) => finish(code));
  });
}

// ---------------------------------------------------------------- ownership-checked cleanup

function isOwnedPath(path: string, since: number): "ours" | "gone" | "not_ours" {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) return "not_ours";
    if (st.birthtimeMs > 0 && st.birthtimeMs < since) return "not_ours";
    return "ours";
  } catch {
    return "gone";
  }
}

// ---------------------------------------------------------------- BtwManager

export class BtwManager {
  private opts: BtwManagerOptions;
  private runner: BtwRunner;
  private home: string;
  private newId: () => string;

  private threads: BtwThread[] = [];
  private activeId: string | null = null;
  private leftovers = new Map<string, Leftover>(); // threadId -> Leftover
  private inflight = new Map<string, InflightEntry>(); // threadId -> AbortController
  /** Runs still ending and copies still being deleted: what `dispose()` waits for. */
  private pending = new Set<Promise<unknown>>();
  private seq = 0;
  private generation = 0;
  private disposed = false;
  private lastEtag = "";
  private streamTimer: NodeJS.Timeout | null = null;

  constructor(opts: BtwManagerOptions) {
    this.opts = opts;
    this.runner = opts.runner ?? defaultStreamRunner;
    this.home = opts.home ?? homedir();
    this.newId = opts.newId ?? randomUUID;
  }

  snapshot(): BtwState | null {
    if (!this.threads.length) return null;
    return {
      threads: this.threads.map((t) => ({
        ...t,
        exchanges: t.exchanges.map((ex) => ({ ...ex, tools: ex.tools.map((x) => ({ ...x })) })),
      })),
      activeId: this.activeId,
    };
  }

  private publish(force = false): void {
    if (this.disposed) return;
    if (this.streamTimer) {
      clearTimeout(this.streamTimer);
      this.streamTimer = null;
    }
    const snap = this.snapshot();
    const etag = snap ? JSON.stringify(snap) : "null";
    if (!force && etag === this.lastEtag) return;
    this.lastEtag = etag;
    this.opts.onChange(snap);
  }

  private scheduleStreamPublish(): void {
    if (this.disposed || this.streamTimer) return;
    this.streamTimer = setTimeout(() => {
      this.streamTimer = null;
      this.publish();
    }, STREAM_PUBLISH_MS);
    this.streamTimer.unref();
  }

  select(threadId: string | null): void {
    if (threadId === null) {
      this.activeId = null;
      this.publish();
      return;
    }
    const found = this.threads.find((t) => t.id === threadId || t.sideId === threadId);
    if (!found) return;
    this.activeId = found.id;
    this.publish();
  }

  async ask(rawQuestion: string): Promise<BtwThread> {
    const question = rawQuestion.trim();
    if (!question) throw new Error("Write your question after /btw.");
    if (question.length > BTW_MAX_QUESTION_CHARS) {
      throw new Error(`Side question is too long (max ${BTW_MAX_QUESTION_CHARS} characters).`);
    }

    const ctx = this.opts.getContext();
    if (!["claude", "codex", "pi"].includes(ctx.provider)) {
      throw new Error(`/btw is not supported for ${ctx.provider}.`);
    }
    this.checkRunning();

    const gen = this.generation;
    const now = Date.now();
    const id = `btw-${now}-${++this.seq}`;
    const exchange: BtwExchange = {
      id: `${id}:ex:0`,
      question,
      state: "asking",
      answer: "",
      thinking: null,
      tools: [],
      via: "agent",
      error: null,
      model: ctx.model ?? null,
      startedAt: now,
      endedAt: null,
    };
    const thread: BtwThread = {
      id,
      sideId: null,
      title: oneLineBtw(question, 72),
      via: "agent",
      ephemeral: true,
      exchanges: [exchange],
      updatedAt: now,
    };
    this.threads.push(thread);
    this.activeId = thread.id;
    this.trimThreads();
    this.publish(true);

    void this.runTurn(gen, thread, exchange, false, ctx);
    return structuredClone(thread);
  }

  async follow(threadId: string, rawQuestion: string): Promise<BtwThread> {
    const question = rawQuestion.trim();
    if (!question) throw new Error("Write a follow-up question.");
    if (question.length > BTW_MAX_QUESTION_CHARS) {
      throw new Error(`Follow-up question is too long (max ${BTW_MAX_QUESTION_CHARS} characters).`);
    }
    const thread = this.threads.find((t) => t.id === threadId || t.sideId === threadId);
    if (!thread) throw new Error("That side question is no longer open.");
    // Its copy is the new tab's conversation now: a follow-up here would fork the main chat a second time.
    if (thread.promoted) throw new Error("This side question moved to its own tab.");
    if (thread.exchanges.some((e) => e.state === "asking")) throw new Error("Wait for the current side question to finish first.");
    if (thread.exchanges.length >= BTW_MAX_EXCHANGES) {
      throw new Error(`Reached the ${BTW_MAX_EXCHANGES}-turn limit for one side question. Start a new /btw.`);
    }
    this.checkRunning();

    const ctx = this.opts.getContext();
    const gen = this.generation;
    const now = Date.now();
    const exchange: BtwExchange = {
      id: `${thread.id}:ex:${thread.exchanges.length}`,
      question,
      state: "asking",
      answer: "",
      thinking: null,
      tools: [],
      via: thread.via,
      error: null,
      model: ctx.model ?? null,
      startedAt: now,
      endedAt: null,
    };
    thread.exchanges.push(exchange);
    thread.updatedAt = now;
    this.activeId = thread.id;
    this.publish(true);

    void this.runTurn(gen, thread, exchange, true, ctx);
    return structuredClone(thread);
  }

  async cancel(threadId: string): Promise<void> {
    const thread = this.threads.find((t) => t.id === threadId || t.sideId === threadId);
    if (!thread) return;
    const last = thread.exchanges.at(-1);
    if (last && last.state === "asking" && thread.exchanges.length === 1) {
      // close() stops the run itself, and deletes the copy once the run has ended.
      await this.close(thread.id);
      return;
    }
    const entry = this.inflight.get(thread.id);
    if (entry) {
      entry.controller.abort();
      this.inflight.delete(thread.id);
    }
    if (last && last.state === "asking") {
      last.state = "error";
      last.error = "Canceled.";
      last.endedAt = Date.now();
      thread.updatedAt = Date.now();
    }
    this.publish(true);
  }

  async close(threadId: string): Promise<void> {
    const idx = this.threads.findIndex((t) => t.id === threadId || t.sideId === threadId);
    if (idx < 0) return;
    const [thread] = this.threads.splice(idx, 1);
    const entry = this.inflight.get(thread!.id);
    if (entry) {
      entry.controller.abort();
      this.inflight.delete(thread!.id);
    }
    const left = this.leftovers.get(thread!.id);
    if (left) {
      this.leftovers.delete(thread!.id);
      if (!thread!.promoted) void this.discard(left, entry);
    }
    if (this.activeId === thread!.id) {
      this.activeId = this.threads.length ? this.threads[Math.min(idx, this.threads.length - 1)]!.id : null;
    }
    this.publish(true);
  }

  /** Called when the split-right `/btw` pane is closed: aborts runs and discards all non-promoted ephemeral copies. */
  async closeAll(): Promise<void> {
    this.generation++;
    for (const entry of this.inflight.values()) entry.controller.abort();
    const cleanups: Promise<void>[] = [];
    for (const thread of this.threads) {
      const left = this.leftovers.get(thread.id);
      if (left && !thread.promoted) {
        // A thread still answering: its copy is deleted once the run has ended, which this call does not wait for.
        const entry = this.inflight.get(thread.id);
        const gone = this.discard(left, entry);
        if (!entry) cleanups.push(gone);
      }
    }
    this.inflight.clear();
    this.leftovers.clear();
    this.threads = [];
    this.activeId = null;
    this.publish(true);
    await Promise.allSettled(cleanups);
  }

  /** Promote an ephemeral `/btw` thread into a real full-tool chat/terminal session (preserved on disk). */
  async promote(threadId: string): Promise<ForkToTabPlan> {
    const thread = this.threads.find((t) => t.id === threadId || t.sideId === threadId);
    if (!thread) throw new Error("That side question is no longer open.");
    if (thread.exchanges.some((e) => e.state === "asking")) throw new Error("Wait for the side question to finish before promoting it.");
    const left = this.leftovers.get(thread.id);
    const ctx = this.opts.getContext();
    if (!left) throw new Error("No forked session is ready to promote yet.");

    if (left.kind === "claude") {
      const sessionPath = findClaudeSessionFile(left.configDir, left.id) ?? left.proofPath;
      if (!existsSync(sessionPath)) throw new Error("Claude Code's forked session file was not found on disk.");
      thread.promoted = true;
      thread.ephemeral = false;
      this.leftovers.delete(thread.id);
      this.publish(true);
      if (ctx.terminalView) {
        const argv = [ctx.command || "claude", "--resume", left.id];
        if (ctx.model) argv.push("--model", ctx.model);
        if (ctx.thinking) argv.push("--effort", ctx.thinking);
        return { kind: "terminal", argv, folder: left.cwd, name: "claude", nativeFork: true };
      }
      return { kind: "chat", provider: "claude", cwd: left.cwd, session: sessionPath, text: "", images: [], nativeFork: true };
    }

    if (left.kind === "codex") {
      const rollout = findCodexRollout(left.home ?? defaultCodexHome(this.home), left.id) ?? left.proofPath;
      thread.promoted = true;
      thread.ephemeral = false;
      this.leftovers.delete(thread.id);
      this.publish(true);
      if (ctx.terminalView) {
        const argv = [ctx.command || "codex", "resume", "--no-daemon"];
        if (ctx.model) argv.push("-m", ctx.model);
        if (ctx.thinking) argv.push("-c", `model_reasoning_effort="${ctx.thinking}"`);
        argv.push(left.id);
        return { kind: "terminal", argv, folder: left.cwd, name: "codex", nativeFork: true };
      }
      return { kind: "chat", provider: "codex", cwd: left.cwd, session: existsSync(rollout) ? rollout : left.id, text: "", images: [], nativeFork: true };
    }

    // Pi: copy the isolated scratch session JSONL into Pi's real sessions folder and clean up scratchDir.
    const src = findPiCopyFile(left.dir);
    if (!src || !existsSync(src)) throw new Error("Pi's forked session file was not found on disk.");
    const destDir = left.parentSession ? dirname(left.parentSession) : piSessionDirs(left.cwd, [], "cwd")[0]!;
    mkdirSync(destDir, { recursive: true, mode: 0o700 });
    const dest = join(destDir, basename(src));
    copyFileSync(src, dest);
    thread.promoted = true;
    thread.ephemeral = false;
    this.leftovers.delete(thread.id);
    void this.cleanupLeftover(left);
    this.publish(true);
    if (ctx.terminalView) {
      const argv = [ctx.command || "pi", "--session", dest];
      if (ctx.model) argv.push("--model", ctx.model);
      if (ctx.thinking) argv.push("--thinking", ctx.thinking);
      return { kind: "terminal", argv, folder: left.cwd, name: "pi", nativeFork: true };
    }
    return { kind: "chat", provider: "pi", cwd: left.cwd, session: dest, text: "", images: [], nativeFork: true };
  }

  reset(): void {
    void this.closeAll();
  }

  /**
   * Stops every run and deletes the copies. The promise settles when the runs have ended and the copies are
   * gone: the host's exit waits for it (main.ts), other callers need not.
   */
  dispose(): Promise<void> {
    this.disposed = true;
    if (this.streamTimer) {
      clearTimeout(this.streamTimer);
      this.streamTimer = null;
    }
    this.generation++;
    for (const entry of this.inflight.values()) entry.controller.abort();
    for (const thread of this.threads) {
      const left = this.leftovers.get(thread.id);
      if (left && !thread.promoted) void this.discard(left, this.inflight.get(thread.id));
    }
    this.inflight.clear();
    this.leftovers.clear();
    this.threads = [];
    this.activeId = null;
    return this.settled();
  }

  private async settled(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  private track(work: Promise<unknown>): void {
    this.pending.add(work);
    const forget = () => void this.pending.delete(work);
    work.then(forget, forget);
  }

  /**
   * Deletes a thread's copy, after its run when one is still going: an agent that is still ending writes its
   * copy once more, which would put a file deleted now back.
   */
  private discard(left: Leftover, entry?: InflightEntry): Promise<void> {
    const gone = entry ? entry.done.then(() => this.cleanupLeftover(left)) : this.cleanupLeftover(left);
    this.track(gone);
    return gone;
  }

  private checkRunning(): void {
    if (this.inflight.size >= BTW_MAX_RUNNING) {
      throw new Error(`Wait for a side question to finish first (${BTW_MAX_RUNNING} are running).`);
    }
  }

  private trimThreads(): void {
    while (this.threads.length > BTW_MAX_THREADS) {
      const idx = this.threads.findIndex((t) => t.id !== this.activeId && !this.inflight.has(t.id));
      if (idx < 0) break;
      const [dropped] = this.threads.splice(idx, 1);
      if (dropped) {
        const left = this.leftovers.get(dropped.id);
        if (left) {
          this.leftovers.delete(dropped.id);
          if (!dropped.promoted) void this.discard(left);
        }
      }
    }
  }

  // ---------------------------------------------------------------- turn execution

  private async runTurn(
    gen: number,
    thread: BtwThread,
    exchange: BtwExchange,
    isFollow: boolean,
    ctx: BtwContext,
  ): Promise<void> {
    const controller = new AbortController();
    const signal = controller.signal;
    let ended!: () => void;
    const entry: InflightEntry = { controller, done: new Promise<void>((r) => (ended = r)) };
    this.inflight.set(thread.id, entry);
    this.track(entry.done);

    const timeoutMs = this.opts.answerTimeoutMs ?? ANSWER_TIMEOUT_MS;
    const st: StreamState = {
      answer: "",
      finalAnswer: null,
      thinking: "",
      tools: [],
      model: ctx.model ?? null,
      error: null,
      threadId: null,
    };

    try {
      let command = ctx.command;
      let args: string[] = [];
      let stdin: string | undefined;
      let runCwd = ctx.cwd;
      let env: Record<string, string> | undefined;
      let parseLine: (line: string) => boolean;
      let leftoverCandidate: Leftover | null = null;
      // This turn's Codex copy, once Codex has named it, and whether its thread holds it (closing the thread then deletes it).
      let codexLeft = null as Extract<Leftover, { kind: "codex" }> | null;
      let codexOnThread = false;
      const since = Date.now() - CLOCK_SLACK_MS;
      // A follow-up whose thread has no copy on disk forks the conversation again: it is then asked as a first question.
      let prompt = isFollow ? buildForkedFollowPrompt(exchange.question) : buildForkedSidePrompt(exchange.question);

      if (ctx.provider === "claude") {
        command = command || "claude";
        const existing = this.leftovers.get(thread.id);
        const configDir = existing?.kind === "claude"
          ? existing.configDir
          : inferClaudeConfigDir(ctx.sessionFile, ctx.configDir, this.home);
        const defaultCfg = join(this.home, ".claude");
        runCwd = existing?.kind === "claude"
          ? existing.cwd
          : (claudeSessionCwd(ctx.sessionFile) ?? ctx.cwd);
        env = {
          CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
          NODE_OPTIONS: "",
          ...(configDir !== defaultCfg ? { CLAUDE_CONFIG_DIR: configDir } : {}),
        };

        if (isFollow && existing?.kind === "claude") {
          args = [
            "-p",
            "--resume", existing.id,
            "--output-format", "stream-json",
            "--verbose",
            "--include-partial-messages",
            "--tools", CLAUDE_READ_TOOLS,
            "--disable-slash-commands",
            "--strict-mcp-config",
            ...(ctx.model ? ["--model", ctx.model] : []),
            ...(ctx.thinking ? ["--effort", ctx.thinking] : []),
          ];
        } else {
          const parentId = ctx.sessionFile && existsSync(ctx.sessionFile)
            ? basename(ctx.sessionFile, ".jsonl")
            : null;
          const canFork = Boolean(parentId && UUID_RE.test(parentId));
          // A chat with no conversation yet has nothing to fork: the question is then asked on its own.
          prompt = buildForkedSidePrompt(exchange.question);
          let copyId = this.newId();
          while (copyId === parentId || findClaudeSessionFile(configDir, copyId) !== null) {
            copyId = this.newId();
          }
          const proofDir = ctx.sessionFile ? dirname(ctx.sessionFile) : join(configDir, "projects");
          leftoverCandidate = {
            kind: "claude",
            configDir,
            id: copyId,
            parentId: canFork ? parentId : null,
            cwd: runCwd,
            proofPath: join(proofDir, `${copyId}.jsonl`),
            since,
          };
          this.leftovers.set(thread.id, leftoverCandidate);
          thread.sideId = copyId;
          args = [
            "-p",
            ...(canFork ? ["--resume", parentId!, "--fork-session"] : []),
            "--session-id", copyId,
            "--output-format", "stream-json",
            "--verbose",
            "--include-partial-messages",
            "--tools", CLAUDE_READ_TOOLS,
            "--disable-slash-commands",
            "--strict-mcp-config",
            ...(ctx.model ? ["--model", ctx.model] : []),
            ...(ctx.thinking ? ["--effort", ctx.thinking] : []),
          ];
        }
        stdin = prompt;
        parseLine = (line) => applyClaudeStreamLine(line, st, runCwd);
      } else if (ctx.provider === "codex") {
        command = command || "codex";
        const existing = this.leftovers.get(thread.id);
        const explicitHome = existing?.kind === "codex"
          ? existing.home
          : (ctx.configDir && ctx.configDir !== join(this.home, ".codex") ? ctx.configDir : null);
        env = explicitHome ? { CODEX_HOME: explicitHome } : undefined;
        const execBase = [
          "exec", "--json", "--skip-git-repo-check", "-s", "read-only",
          ...(ctx.model ? ["-m", ctx.model] : []),
          ...(ctx.thinking ? ["-c", `model_reasoning_effort="${ctx.thinking}"`] : []),
        ];
        if (isFollow && existing?.kind === "codex") {
          args = [...execBase, "resume", existing.id, "-"];
          // The copy keeps the `since` of the turn that made it: this turn's would disown it at cleanup.
          codexLeft = existing;
          codexOnThread = true;
        } else {
          const parentId = threadIdOf(ctx.sessionFile, ctx.sessionId);
          prompt = buildForkedSidePrompt(exchange.question);
          args = parentId ? [...execBase, "fork", parentId, "-"] : [...execBase, "-"];
        }
        stdin = prompt;
        parseLine = (line) => applyCodexStreamLine(line, st, runCwd);
      } else {
        // Pi
        command = command || "pi";
        const existing = this.leftovers.get(thread.id);
        let scratchDir: string;
        let agentDir: string | null;
        if (isFollow && existing?.kind === "pi") {
          scratchDir = existing.dir;
          agentDir = existing.agentDir;
        } else {
          const root = this.opts.scratchRoot ?? tmpdir();
          mkdirSync(root, { recursive: true });
          scratchDir = mkdtempSync(join(root, SCRATCH_PREFIX));
          const parentSession = ctx.sessionFile && existsSync(ctx.sessionFile) ? ctx.sessionFile : null;
          agentDir = inferPiAgentDir(parentSession, ctx.configDir, this.home);
          leftoverCandidate = {
            kind: "pi",
            dir: scratchDir,
            parentSession,
            agentDir,
            cwd: runCwd,
            since,
          };
          this.leftovers.set(thread.id, leftoverCandidate);
        }
        env = agentDir ? { PI_CODING_AGENT_DIR: agentDir } : undefined;
        const copyFile = isFollow ? findPiCopyFile(scratchDir) : null;
        // No copy in the scratch folder (the first question failed before Pi wrote one): fork the conversation again.
        const parentSession = !copyFile && ctx.sessionFile && existsSync(ctx.sessionFile) ? ctx.sessionFile : null;
        if (!copyFile) prompt = buildForkedSidePrompt(exchange.question);
        args = [
          "-p",
          ...(copyFile ? ["--session", copyFile] : parentSession ? ["--fork", parentSession] : []),
          "--session-dir", scratchDir,
          "--mode", "json",
          "--tools", PI_READ_TOOLS,
          "--no-extensions",
          ...(ctx.model ? ["--model", ctx.model] : []),
          ...(ctx.thinking ? ["--thinking", ctx.thinking] : []),
          "--",
          prompt,
        ];
        parseLine = (line) => applyPiStreamLine(line, st, runCwd);
      }

      // Codex names its copy in `thread.started`. It goes on the thread at once: closing the thread or the host's
      // exit while Codex still answers then deletes it.
      const noteCodexCopy = (): void => {
        if (ctx.provider !== "codex" || !st.threadId || codexLeft?.id === st.threadId) return;
        const parentId = threadIdOf(ctx.sessionFile, ctx.sessionId);
        if (st.threadId === parentId) return;
        const codexHome = ctx.configDir || defaultCodexHome(this.home);
        codexLeft = {
          kind: "codex",
          id: st.threadId,
          parentId,
          home: ctx.configDir && ctx.configDir !== join(this.home, ".codex") ? ctx.configDir : null,
          command,
          cwd: runCwd,
          proofPath: findCodexRollout(codexHome, st.threadId) ?? join(codexHome, "sessions", `rollout-${st.threadId}.jsonl`),
          since,
        };
        codexOnThread = !(signal.aborted || gen !== this.generation || this.disposed);
        if (!codexOnThread) return;
        this.leftovers.set(thread.id, codexLeft);
        thread.sideId = st.threadId;
      };

      const res = await this.runner(command, args, {
        cwd: runCwd,
        env,
        stdin,
        timeoutMs,
        signal,
        onStdoutLine: (line) => {
          if (signal.aborted || gen !== this.generation || this.disposed) return;
          const changed = parseLine(line);
          noteCodexCopy();
          if (!changed) return;
          exchange.answer = capBtwAnswer(st.answer);
          exchange.thinking = st.thinking.trim() || null;
          exchange.tools = st.tools.map((t) => ({ ...t }));
          if (st.model) exchange.model = st.model;
          thread.updatedAt = Date.now();
          this.scheduleStreamPublish();
        },
      });

      // Fallback parse if a mock runner returned stdout all at once without calling onStdoutLine.
      if (!st.finalAnswer && !st.answer && !st.error && res.stdout) {
        for (const line of res.stdout.split("\n")) parseLine(line);
      }

      // Record Codex's newly created thread id for follow-ups & cleanup (even if aborted, so it gets cleaned up!).
      noteCodexCopy();
      if (codexLeft) {
        const rollout = findCodexRollout(ctx.configDir || defaultCodexHome(this.home), codexLeft.id);
        if (rollout) codexLeft.proofPath = rollout;
        // Closed before Codex named its copy: no thread holds it, so it is deleted here. One a thread holds is
        // deleted by whatever closes that thread; a cancelled follow-up keeps its thread, and so its copy.
        if (!codexOnThread) {
          void this.discard(codexLeft);
          return;
        }
      }

      // Update Claude proof path if the file landed under a resolved project dir.
      if (ctx.provider === "claude") {
        const curLeft = this.leftovers.get(thread.id);
        if (curLeft?.kind === "claude") {
          const found = findClaudeSessionFile(curLeft.configDir, curLeft.id);
          if (found) curLeft.proofPath = found;
        }
      }

      // Update Pi sideId from the generated session filename if present.
      if (ctx.provider === "pi") {
        const curLeft = this.leftovers.get(thread.id);
        if (curLeft?.kind === "pi") {
          const f = findPiCopyFile(curLeft.dir);
          if (f) thread.sideId = basename(f, ".jsonl");
        }
      }

      if (signal.aborted || res.aborted || gen !== this.generation || this.disposed) {
        if (leftoverCandidate && !this.threads.some((t) => t.id === thread.id)) {
          void this.cleanupLeftover(leftoverCandidate);
        }
        return;
      }

      this.dropMissingCopy(thread);
      for (const t of st.tools) if (t.status === "running") t.status = "done";
      exchange.tools = st.tools.map((t) => ({ ...t }));
      exchange.thinking = st.thinking.trim() || null;
      if (st.model) exchange.model = st.model;

      const releaseInflight = () => {
        if (this.inflight.get(thread.id) === entry) this.inflight.delete(thread.id);
      };

      if (res.timedOut) {
        exchange.state = "error";
        exchange.error = `${providerLabel(ctx.provider)} did not answer in time.`;
        exchange.endedAt = Date.now();
        thread.updatedAt = Date.now();
        releaseInflight();
        this.publish(true);
        return;
      }

      const finalText = (st.finalAnswer ?? st.answer).trim();
      // An agent that ended badly without a finished answer (it crashed, or was killed) leaves what it had
      // written, shown as a failed answer rather than a finished one.
      if (st.error || (res.exitCode !== 0 && !st.finalAnswer)) {
        exchange.state = "error";
        exchange.answer = capBtwAnswer(st.answer);
        const how = res.exitCode === null ? "it was killed" : `exit code ${res.exitCode}`;
        exchange.error = st.error
          || (finalText ? `${providerLabel(ctx.provider)} stopped before it finished answering (${how}).` : "")
          || res.stderr.trim().slice(0, 400)
          || `${providerLabel(ctx.provider)} exited with code ${res.exitCode ?? "?"}.`;
        exchange.endedAt = Date.now();
        thread.updatedAt = Date.now();
        this.opts.log(`btw ${ctx.provider} failed: exit=${res.exitCode}`);
        releaseInflight();
        this.publish(true);
        return;
      }

      if (!finalText) {
        exchange.state = "error";
        exchange.error = `${providerLabel(ctx.provider)} gave no answer.`;
        exchange.endedAt = Date.now();
        thread.updatedAt = Date.now();
        releaseInflight();
        this.publish(true);
        return;
      }

      exchange.answer = capBtwAnswer(finalText);
      exchange.state = "answered";
      exchange.error = null;
      exchange.endedAt = Date.now();
      thread.updatedAt = Date.now();
      releaseInflight();
      this.publish(true);
    } catch (e) {
      if (signal.aborted || gen !== this.generation || this.disposed) return;
      this.dropMissingCopy(thread);
      exchange.state = "error";
      exchange.error = e instanceof Error ? e.message : String(e);
      exchange.endedAt = Date.now();
      thread.updatedAt = Date.now();
      this.publish(true);
    } finally {
      if (this.inflight.get(thread.id) === entry) this.inflight.delete(thread.id);
      ended();
    }
  }

  /**
   * A question that failed before Claude Code wrote its copy leaves no session to resume. The copy is
   * forgotten, so that a follow-up forks the conversation again.
   */
  private dropMissingCopy(thread: BtwThread): void {
    const left = this.leftovers.get(thread.id);
    if (left?.kind !== "claude") return;
    if (findClaudeSessionFile(left.configDir, left.id) || existsSync(left.proofPath)) return;
    this.leftovers.delete(thread.id);
    thread.sideId = null;
  }

  private async cleanupLeftover(left: Leftover): Promise<void> {
    try {
      if (left.kind === "claude") {
        if (!UUID_RE.test(left.id) || left.id === left.parentId) return;
        const target = findClaudeSessionFile(left.configDir, left.id) ?? left.proofPath;
        if (basename(target) !== `${left.id}.jsonl`) return;
        if (dirname(dirname(target)) !== join(left.configDir, "projects")) return;
        if (isOwnedPath(target, left.since) !== "ours") return;
        rmSync(join(dirname(target), left.id), { recursive: true, force: true });
        rmSync(target, { force: true });
        return;
      }
      if (left.kind === "codex") {
        if (!UUID_RE.test(left.id) || left.id === left.parentId) return;
        const codexHome = left.home ?? defaultCodexHome(this.home);
        const rollout = findCodexRollout(codexHome, left.id) ?? left.proofPath;
        const sessionsPrefix = join(codexHome, "sessions") + sep;
        if (!rollout.startsWith(sessionsPrefix) || !basename(rollout).endsWith(`-${left.id}.jsonl`)) return;
        if (isOwnedPath(rollout, left.since) !== "ours") return;
        const res = await this.runner(left.command || "codex", ["delete", "--force", left.id], {
          cwd: this.home,
          env: left.home ? { CODEX_HOME: left.home } : undefined,
          timeoutMs: 30_000,
        });
        if (res.exitCode !== 0) this.opts.log(`btw cleanup (codex): delete ${left.id} failed: exit=${res.exitCode}${res.timedOut ? " (timed out)" : ""}`);
        return;
      }
      if (left.kind === "pi") {
        if (!basename(left.dir).startsWith(SCRATCH_PREFIX)) return;
        if (isOwnedPath(left.dir, left.since) !== "ours") return;
        rmSync(left.dir, { recursive: true, force: true });
      }
    } catch (e) {
      this.opts.log(`btw cleanup (${left.kind}): ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

function providerLabel(provider: string): string {
  switch (provider) {
    case "claude": return "Claude Code";
    case "codex": return "Codex";
    case "pi": return "Pi";
    case "antigravity": return "Antigravity";
    default: return provider;
  }
}
