// Native Antigravity `/btw` side-question engine for Herdr Chat view:
//
// - Watches `<dataDir>/annotations/<conversationId>.pbtxt` (`side_question_cascade_ids`
//   and `side_question_titles`) plus each side conversation's transcript
//   (`brain/<sideId>/.system_generated/logs/transcript.jsonl` with `transcript_full.jsonl`
//   hydration and `conversations/<sideId>.db` error fallback), so side questions asked from
//   either Chat view or the attached TUI stay live-synced with thinking, tool calls, and answers.
// - Primary path: sends `/btw <question>` into Antigravity's own TUI (idle or mid-turn,
//   never entering or interrupting the main conversation) and binds to the newly created
//   side cascade.
// - Blocked / fallback path: when the TUI is blocked on a dialog or refuses `/btw`, spawns
//   `agy --output-format json --disable-slash-commands -p <summaryPrompt>` with a bounded
//   summary of the main conversation and cleans up the temporary conversation on close/dispose.
// - Multi-turn follow-ups: continues the open side conversation directly via
//   `agy --output-format json --disable-slash-commands --conversation <sideId> -p <followPrompt>`,
//   streaming live steps from its transcript and falling back to a summary copy if the side
//   conversation is no longer on disk.
import { spawn } from "node:child_process";
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { presentTool } from "../../tools.ts";
import { agyConversationDbPath, readAgyDbSpecialSteps, warningFromDbErrorRecord } from "./db.ts";
import { extractUserText, modelInfoOf } from "./items.ts";
import type { AgyModelGroup } from "./models.ts";
import { ANTIGRAVITY_TOOLS, decodeToolArgs } from "./tools.ts";
import type { ForkToTabPlan } from "../types.ts";
import { sideAgentEnv } from "../env.ts";
import { BTW_MAX_RUNNING, parseBtwCommand } from "../../btw-types.ts";
import type {
  BtwExchange,
  BtwRunner,
  BtwRunnerResult,
  BtwState,
  BtwThread,
  BtwToolStep,
} from "../../btw-types.ts";

export { parseBtwCommand };
export type { BtwExchange, BtwRunner, BtwRunnerResult, BtwState, BtwThread, BtwToolStep };

type Rec = Record<string, any>;

export type AgyBtwManagerOptions = {
  cwd: string;
  command: string;
  log: (msg: string) => void;
  catalog: () => AgyModelGroup[];
  onChange: (state: BtwState | null) => void;
  /** Returns whether the attached TUI can currently take a `/btw` command. */
  canSendTui: () => boolean;
  /** Sends `/btw <one-line question>` into the attached TUI. Throws if refused. */
  sendTui: (line: string) => Promise<void>;
  /** Optional: reads the attached TUI screen (for diagnosing refusal / in-progress messages). */
  readScreen?: () => Promise<string | null>;
  /** Optional: cancels an in-flight native TUI `/btw` when safe (main agent idle). */
  cancelTui?: () => Promise<void>;
  /** Injectable subprocess runner for tests. */
  runner?: BtwRunner;
  /** How long to wait for `annotations/<convId>.pbtxt` to list the new side cascade id. */
  openTimeoutMs?: number;
  /** Poll interval while waiting for a new side cascade id or live side transcript updates. */
  pollMs?: number;
  /** Max time for a single `/btw` answer or follow-up. */
  answerTimeoutMs?: number;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TRUNCATED_RE = /<truncated \d+ bytes>/;
const MAX_QUESTION_CHARS = 4_000;
const MAX_EXCHANGES = 20;
const MAX_THREADS = 16;
const MAX_ANSWER_CHARS = 32_000;
const MAX_SUMMARY_CHARS = 8_000;
const MAX_SUMMARY_TURNS = 12;
const MAX_TAIL_BYTES = 4 * 1024 * 1024;
const OPEN_TIMEOUT_MS = 12_000;
const POLL_MS = 200;
const ANSWER_TIMEOUT_MS = 150_000;
const PRINT_TIMEOUT_S = 140;
const CLOCK_SLACK_MS = 2_000;

const FOLLOW_PREFIX = "Follow-up side question (same side conversation, same rules): ";
const SIDE_QUESTION_MARKER = "\n\nSide question: ";

const ASKED_PREAMBLE =
  "The user asks a side question (/btw) while the main task may still be running. " +
  "You are answering in a separate conversation that is thrown away after your answer; " +
  "the end of the main conversation is below. Answer briefly and directly from what the " +
  "conversation knows; you may read files to check, but do not edit files, run commands " +
  "that change anything, or carry on with the main task.";

export function sideTranscriptPath(dataDir: string, sideId: string): string {
  return join(dataDir, "brain", sideId, ".system_generated", "logs", "transcript.jsonl");
}

export function sideFullTranscriptPath(dataDir: string, sideId: string): string {
  return join(dataDir, "brain", sideId, ".system_generated", "logs", "transcript_full.jsonl");
}

export function annotationsPath(dataDir: string, conversationId: string): string {
  return join(dataDir, "annotations", `${conversationId}.pbtxt`);
}

function unescapePbtxt(raw: string): string {
  return raw.replace(/\\(n|r|t|\\|"|')/g, (_m, ch: string) => {
    if (ch === "n") return "\n";
    if (ch === "r") return "\r";
    if (ch === "t") return "\t";
    return ch;
  });
}

/**
 * Parse Antigravity's `annotations/<conversationId>.pbtxt` for `side_question_cascade_ids`
 * and `side_question_titles` map entries (handling both pretty multi-line and compact pbtxt).
 */
export function parseAgyAnnotations(text: string): { sideIds: string[]; titles: Record<string, string> } {
  const sideIds: string[] = [];
  const seen = new Set<string>();
  const titles: Record<string, string> = {};
  if (!text) return { sideIds, titles };

  for (const m of text.matchAll(/side_question_cascade_ids\s*:\s*"([0-9a-f-]{36})"/gi)) {
    const id = m[1]!;
    if (UUID_RE.test(id) && !seen.has(id)) {
      seen.add(id);
      sideIds.push(id);
    }
  }

  for (const m of text.matchAll(
    /side_question_titles\s*:?\s*\{\s*key\s*:\s*"((?:[^"\\]|\\.)*)"\s*[,;]?\s*value\s*:\s*"((?:[^"\\]|\\.)*)"\s*\}/gis,
  )) {
    const k = unescapePbtxt(m[1]!).trim();
    const v = unescapePbtxt(m[2]!).trim();
    if (UUID_RE.test(k) && v) titles[k] = v;
  }

  return { sideIds, titles };
}

export function buildFollowUpPrompt(question: string): string {
  return `${FOLLOW_PREFIX}${question.trim()}`;
}

export function buildSummaryPrompt(summary: string, question: string, priorExchanges: BtwExchange[] = []): string {
  const prior = priorExchanges
    .filter((ex) => ex.state === "answered" && ex.answer.trim())
    .map((ex) => `Side question: ${ex.question}\nSide answer: ${ex.answer}`)
    .join("\n\n");
  const ctx = [summary.trim(), prior].filter(Boolean).join("\n\n");
  if (!ctx) return `${ASKED_PREAMBLE}${SIDE_QUESTION_MARKER}${question.trim()}`;
  return `${ASKED_PREAMBLE}\n\n<main-conversation>\n${ctx}\n</main-conversation>${SIDE_QUESTION_MARKER}${question.trim()}`;
}

/** Strip our own follow-up or summary-prompt framing when reading back a user step from a side transcript. */
export function cleanSideQuestionText(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith(FOLLOW_PREFIX)) {
    return trimmed.slice(FOLLOW_PREFIX.length).trim();
  }
  const idx = trimmed.lastIndexOf(SIDE_QUESTION_MARKER);
  if (idx >= 0 && trimmed.startsWith(ASKED_PREAMBLE.slice(0, 32))) {
    return trimmed.slice(idx + SIDE_QUESTION_MARKER.length).trim();
  }
  return trimmed;
}

function readTail(path: string, maxBytes = MAX_TAIL_BYTES): string {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return "";
  }
  try {
    const size = statSync(path).size;
    if (size === 0) return "";
    const len = Math.min(size, maxBytes);
    const buf = Buffer.alloc(len);
    const n = readSync(fd, buf, 0, len, size - len);
    const text = buf.subarray(0, n).toString("utf8");
    if (len < size) {
      const nl = text.indexOf("\n");
      return nl >= 0 ? text.slice(nl + 1) : "";
    }
    return text;
  } catch {
    return "";
  } finally {
    closeSync(fd);
  }
}

function parseJsonLines(text: string): Rec[] {
  const out: Rec[] = [];
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      const r = JSON.parse(t);
      if (r && typeof r === "object" && !Array.isArray(r)) out.push(r as Rec);
    } catch {}
  }
  return out;
}

function isTruncatedRecord(r: Rec): boolean {
  if (Array.isArray(r.truncated_fields) && r.truncated_fields.length > 0) return true;
  if (typeof r.content === "string" && TRUNCATED_RE.test(r.content)) return true;
  if (typeof r.thinking === "string" && TRUNCATED_RE.test(r.thinking)) return true;
  return false;
}

function capAnswer(text: string): string {
  const clean = text.trim();
  return clean.length > MAX_ANSWER_CHARS ? `${clean.slice(0, MAX_ANSWER_CHARS).trimEnd()}\n…` : clean;
}

function oneLine(text: string, max = 96): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

function tsOf(r: Rec): number | null {
  const t = typeof r.created_at === "string" ? Date.parse(r.created_at) : NaN;
  return Number.isFinite(t) ? t : null;
}

/** Build a compact summary of the most recent main-conversation turns for blocked/fallback `/btw` queries. */
export function buildAgySummary(transcriptPath: string | null): string {
  if (!transcriptPath) return "";
  const fullPath = transcriptPath.replace(/([/\\])transcript\.jsonl$/, "$1transcript_full.jsonl");
  const target = fullPath !== transcriptPath && existsSync(fullPath) ? fullPath : transcriptPath;
  const records = parseJsonLines(readTail(target));
  const turns: string[] = [];
  for (const r of records) {
    if (r.type === "USER_INPUT" && typeof r.content === "string") {
      if (r.source && r.source !== "USER_EXPLICIT") continue;
      const text = extractUserText(r.content);
      if (text) turns.push(`User: ${text.length > 1500 ? `${text.slice(0, 1500)}…` : text}`);
    } else if (r.type === "PLANNER_RESPONSE" && typeof r.content === "string") {
      const text = r.content.trim();
      if (text) turns.push(`Assistant: ${text.length > 1500 ? `${text.slice(0, 1500)}…` : text}`);
    }
  }
  const recent = turns.slice(-MAX_SUMMARY_TURNS);
  let summary = "";
  for (let i = recent.length - 1; i >= 0; i--) {
    const line = recent[i]!;
    if (summary && summary.length + line.length + 2 > MAX_SUMMARY_CHARS) break;
    summary = summary ? `${line}\n\n${summary}` : line;
  }
  return summary;
}

/** Parse `agy --output-format json -p ...` stdout into conversation id, answer text, and error. */
export function parseAgyPrintOutput(stdout: string): {
  conversationId: string | null;
  response: string | null;
  error: string | null;
} {
  const text = stdout.trim();
  if (!text) return { conversationId: null, response: null, error: null };
  let parsed: Rec | null = null;
  try {
    const whole = JSON.parse(text);
    if (whole && typeof whole === "object" && !Array.isArray(whole)) parsed = whole as Rec;
  } catch {
    const list = parseJsonLines(text);
    parsed = list.at(-1) ?? null;
  }
  if (!parsed) return { conversationId: null, response: null, error: null };
  const rawId = typeof parsed.conversation_id === "string" ? parsed.conversation_id.trim() : "";
  const conversationId = UUID_RE.test(rawId) ? rawId : null;
  const status = typeof parsed.status === "string" ? parsed.status.toUpperCase() : "";
  const response = (!status || status === "SUCCESS") && typeof parsed.response === "string" ? parsed.response.trim() : null;
  const error =
    typeof parsed.error === "string" && parsed.error.trim()
      ? parsed.error.trim()
      : status === "ERROR"
        ? "Antigravity returned an error."
        : null;
  return { conversationId, response, error };
}

/**
 * Parse a side conversation's `transcript.jsonl` / `transcript_full.jsonl` (and DB error fallback)
 * into chronological `BtwExchange[]` with live tool calls, thinking snippets, and answers.
 */
export function readBtwTranscript(
  dataDir: string,
  sideId: string,
  opts: { cwd: string; catalog?: AgyModelGroup[]; via?: "agent" | "summary"; fallbackQuestion?: string },
): { exchanges: BtwExchange[]; updatedAt: number; active: boolean } | null {
  const compactPath = sideTranscriptPath(dataDir, sideId);
  const fullPath = sideFullTranscriptPath(dataDir, sideId);
  const hasCompact = existsSync(compactPath);
  const hasFull = existsSync(fullPath);
  if (!hasCompact && !hasFull) return null;

  const baseRecords = parseJsonLines(readTail(hasCompact ? compactPath : fullPath));
  let records = baseRecords;
  if (hasCompact && hasFull && baseRecords.some((r) => typeof r.step_index === "number" && isTruncatedRecord(r))) {
    const fullMap = new Map<number, Rec>();
    for (const r of parseJsonLines(readTail(fullPath))) {
      if (typeof r.step_index === "number") fullMap.set(r.step_index, r);
    }
    records = baseRecords.map((r) =>
      typeof r.step_index === "number" && isTruncatedRecord(r) ? (fullMap.get(r.step_index) ?? r) : r,
    );
  } else if (hasFull && baseRecords.length === 0) {
    records = parseJsonLines(readTail(fullPath));
  }

  // Merge any DB-only ERROR_MESSAGE steps (e.g. quota/auth/permission-denied failures not written to JSONL).
  const seenSteps = new Set<number>();
  for (const r of records) if (typeof r.step_index === "number") seenSteps.add(r.step_index);
  const dbPath = agyConversationDbPath(hasCompact ? compactPath : fullPath);
  const dbInfo = readAgyDbSpecialSteps(dbPath);
  if (dbInfo.steps.size > 0) {
    let added = false;
    for (const [idx, dbRec] of dbInfo.steps) {
      if (!seenSteps.has(idx) && dbRec.type === "ERROR_MESSAGE") {
        records.push(dbRec);
        seenSteps.add(idx);
        added = true;
      }
    }
    if (added) {
      records.sort((a, b) => {
        const sa = typeof a.step_index === "number" ? a.step_index : Number.MAX_SAFE_INTEGER;
        const sb = typeof b.step_index === "number" ? b.step_index : Number.MAX_SAFE_INTEGER;
        return sa - sb;
      });
    }
  }

  const via = opts.via ?? "agent";
  const catalog = opts.catalog ?? [];
  const exchanges: BtwExchange[] = [];
  let cur: BtwExchange | null = null;
  let pendingTools: BtwToolStep[] = [];
  let toolSeq = 0;
  let updatedAt = 0;

  const touch = (ts: number | null) => {
    if (ts !== null && ts > updatedAt) updatedAt = ts;
  };

  for (const r of records) {
    const ts = tsOf(r);
    touch(ts);

    if (r.type === "USER_INPUT" && typeof r.content === "string") {
      if (r.source && r.source !== "USER_EXPLICIT") continue;
      const question = cleanSideQuestionText(extractUserText(r.content));
      if (!question) continue;
      pendingTools = [];
      cur = {
        id: `${sideId}:ex:${exchanges.length}`,
        question,
        state: "asking",
        answer: "",
        thinking: null,
        tools: [],
        via,
        error: null,
        model: null,
        startedAt: ts ?? Date.now(),
        endedAt: null,
      };
      exchanges.push(cur);
      continue;
    }

    if (!cur) {
      if (r.type !== "PLANNER_RESPONSE" && r.type !== "ERROR_MESSAGE") continue;
      cur = {
        id: `${sideId}:ex:0`,
        question: opts.fallbackQuestion || "Side question",
        state: "asking",
        answer: "",
        thinking: null,
        tools: [],
        via,
        error: null,
        model: null,
        startedAt: ts ?? Date.now(),
        endedAt: null,
      };
      exchanges.push(cur);
    }

    if (r.type === "PLANNER_RESPONSE") {
      if (typeof r.model === "string" && r.model.trim()) {
        cur.model = modelInfoOf(r.model.trim(), catalog).info.name;
      }
      if (typeof r.thinking === "string" && r.thinking.trim()) {
        cur.thinking = r.thinking.trim();
      }
      const calls: Rec[] = Array.isArray(r.tool_calls) ? r.tool_calls : [];
      for (const tc of calls) {
        if (!tc || typeof tc !== "object") continue;
        const name = typeof tc.name === "string" ? tc.name : "tool";
        const args = decodeToolArgs(tc.args);
        const presented = presentTool(ANTIGRAVITY_TOOLS, name, args, opts.cwd);
        const step: BtwToolStep = {
          id: typeof tc.id === "string" && tc.id ? tc.id : `${sideId}:t:${++toolSeq}`,
          name,
          title: presented.title || name,
          status: "running",
        };
        cur.tools.push(step);
        pendingTools.push(step);
      }
      const content = typeof r.content === "string" ? r.content.trim() : "";
      if (calls.length === 0 && r.status !== "RUNNING") {
        // Any remaining running tools settled before final answer.
        for (const t of pendingTools) if (t.status === "running") t.status = "done";
        pendingTools = [];
        if (content) {
          cur.answer = capAnswer(content);
          cur.state = "answered";
          cur.error = null;
          cur.endedAt = ts ?? Date.now();
        } else if (r.status === "ERROR" || r.status === "CANCELED" || r.status === "CANCELLED") {
          cur.state = "error";
          cur.error = r.status === "ERROR" ? "Antigravity returned an error." : "Side question was canceled.";
          cur.endedAt = ts ?? Date.now();
        }
      } else if (content) {
        // Interleaved narration while tools are still running.
        cur.answer = capAnswer(content);
      }
      continue;
    }

    if (r.type === "GENERIC") {
      const next = pendingTools.shift();
      if (next) {
        next.status = r.status === "ERROR" || r.status === "CANCELED" || r.status === "CANCELLED" ? "error" : "done";
      }
      continue;
    }

    if (r.type === "ERROR_MESSAGE") {
      for (const t of pendingTools) if (t.status === "running") t.status = "error";
      pendingTools = [];
      const warn = warningFromDbErrorRecord(r);
      const raw =
        (typeof r.message === "string" && r.message.trim()) ||
        (typeof r.error === "string" && r.error.trim()) ||
        (typeof r.content === "string" && r.content.trim()) ||
        warn?.message ||
        "Side question failed.";
      cur.state = "error";
      cur.error = raw;
      cur.endedAt = ts ?? Date.now();
    }
  }

  try {
    const mtime = statSync(hasFull ? fullPath : compactPath).mtimeMs;
    if (mtime > updatedAt) updatedAt = Math.round(mtime);
  } catch {}
  if (!updatedAt) updatedAt = Date.now();

  const last = exchanges.at(-1);
  const active = Boolean(last && last.state === "asking");
  return { exchanges, updatedAt, active };
}

function defaultRunner(
  command: string,
  args: string[],
  opts: { cwd: string; env?: Record<string, string>; timeoutMs: number; signal?: AbortSignal },
): Promise<BtwRunnerResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: opts.cwd,
      // Without Herdr's hook variables (sideAgentEnv), or the side agent's own Herdr hook would report this
      // chat's pane as working, done or blocked.
      env: sideAgentEnv(opts.env ?? {}),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;
    let done = false;
    let killTimer: NodeJS.Timeout | null = null;
    let hardStop: NodeJS.Timeout | null = null;
    const MAX_BYTES = 16 * 1024 * 1024;

    const finish = (exitCode: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (hardStop) clearTimeout(hardStop);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve({ stdout, stderr, exitCode, timedOut, aborted });
    };

    // SIGTERM, then SIGKILL for an agent that ignores it, then no more waiting for `close`: a process the
    // agent started can hold the pipes open.
    const terminate = () => {
      try {
        child.kill("SIGTERM");
      } catch {}
      if (killTimer) return;
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
        hardStop = setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
          finish(child.exitCode);
        }, 1000);
        hardStop.unref();
      }, 1500);
      killTimer.unref();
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
      if (opts.signal.aborted) {
        onAbort();
      } else {
        opts.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    child.stdout.on("data", (d: Buffer) => {
      if (stdout.length < MAX_BYTES) stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      if (stderr.length < MAX_BYTES) stderr += d.toString("utf8");
    });
    child.on("error", (e) => {
      stderr += e.message;
      finish(127);
    });
    child.on("close", (code) => finish(code));
  });
}

type EphemeralRecord = {
  id: string;
  dataDir: string;
  since: number;
};

type InflightOp = {
  kind: "tui" | "print";
  controller: AbortController;
};

function agyDataEnv(dataDir: string | null): Record<string, string> | undefined {
  if (!dataDir) return undefined;
  const def = join(homedir(), ".gemini", "antigravity-cli");
  if (dataDir === def) return undefined;
  return { ANTIGRAVITY_CLI_DATA_DIR: dataDir, ANTIGRAVITY_APP_DATA_DIR: dataDir };
}

function statKey(path: string): string {
  try {
    const st = statSync(path);
    return `${st.size}:${Math.round(st.mtimeMs)}`;
  } catch {
    return "";
  }
}

export class AgyBtwManager {
  private opts: AgyBtwManagerOptions;
  private runner: BtwRunner;
  private dataDir: string | null = null;
  private conversationId: string | null = null;
  private mainTranscriptPath: string | null = null;

  private threads: BtwThread[] = [];
  private activeId: string | null = null;
  private dismissedSideIds = new Set<string>();
  private knownSideIds = new Set<string>();
  private ephemeral = new Map<string, EphemeralRecord>();
  private inflight = new Map<string, InflightOp>();
  private annStatKey = "";
  private sideStatKeys = new Map<string, string>();
  private titles: Record<string, string> = {};
  private lastEtag = "";
  private seq = 0;
  private tuiTurn: Promise<unknown> = Promise.resolve();
  /** Thread id currently waiting for `annotations/<convId>.pbtxt` to reveal its newly opened native side cascade. */
  private pendingNativeThreadId: string | null = null;
  /** A native question stopped before its side cascade was known: that cascade, when it shows up, is not a thread. */
  private stoppedNative: { until: number; question: string } | null = null;
  private disposed = false;
  private generation = 0;

  constructor(opts: AgyBtwManagerOptions) {
    this.opts = opts;
    this.runner = opts.runner ?? defaultRunner;
  }

  /** Whether any tracked `/btw` thread currently has an in-flight question or follow-up. */
  hasActive(): boolean {
    return this.threads.some((t) => t.exchanges.some((ex) => ex.state === "asking"));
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

  /** Bind to (or switch) the parent Antigravity conversation. Resets thread state and loads existing history folded. */
  bind(dataDir: string | null, conversationId: string | null, mainTranscriptPath: string | null): void {
    if (this.dataDir === dataDir && this.conversationId === conversationId && this.mainTranscriptPath === mainTranscriptPath) {
      return;
    }
    this.clearState();
    this.dataDir = dataDir;
    this.conversationId = conversationId;
    this.mainTranscriptPath = mainTranscriptPath;
    if (dataDir && conversationId) {
      this.syncFromDisk({ initialLoad: true });
    } else {
      this.publish(true);
    }
  }

  /** Clear all state (e.g. terminal ended or conversation unbound) and clean up ephemeral copies. */
  reset(): void {
    this.clearState();
    this.dataDir = null;
    this.conversationId = null;
    this.mainTranscriptPath = null;
    this.publish(true);
  }

  dispose(): void {
    this.disposed = true;
    this.clearState();
  }

  private clearState(): void {
    this.generation++;
    for (const op of this.inflight.values()) op.controller.abort();
    this.inflight.clear();
    for (const rec of this.ephemeral.values()) {
      void this.cleanupEphemeral(rec);
    }
    this.ephemeral.clear();
    this.threads = [];
    this.activeId = null;
    this.dismissedSideIds.clear();
    this.knownSideIds.clear();
    this.annStatKey = "";
    this.sideStatKeys.clear();
    this.titles = {};
    this.pendingNativeThreadId = null;
    this.stoppedNative = null;
  }

  private publish(force = false): void {
    if (this.disposed) return;
    const snap = this.snapshot();
    const etag = snap ? JSON.stringify(snap) : "null";
    if (!force && etag === this.lastEtag) return;
    this.lastEtag = etag;
    this.opts.onChange(snap);
  }

  /** Poll `annotations/<conversationId>.pbtxt` and all active/tracked side transcripts using cheap `statSync` guards. */
  syncFromDisk(opts: { initialLoad?: boolean; force?: boolean } = {}): void {
    if (this.disposed || !this.dataDir || !this.conversationId) return;
    const dataDir = this.dataDir;
    const annFile = annotationsPath(dataDir, this.conversationId);
    const nextAnnKey = statKey(annFile);
    let sideIds: string[] | null = null;

    if (opts.force || opts.initialLoad || nextAnnKey !== this.annStatKey) {
      this.annStatKey = nextAnnKey;
      if (nextAnnKey) {
        try {
          const parsed = parseAgyAnnotations(readFileSync(annFile, "utf8"));
          sideIds = parsed.sideIds;
          this.titles = parsed.titles;
        } catch {
          sideIds = [];
        }
      } else {
        sideIds = [];
        this.titles = {};
      }
    }

    if (sideIds) {
      for (const sideId of sideIds) {
        if (this.dismissedSideIds.has(sideId)) continue;
        const already = this.threads.find((t) => t.sideId === sideId);
        if (!already) {
          if (!opts.initialLoad && !this.knownSideIds.has(sideId) && this.dropStoppedNative(sideId)) continue;
          // If we just sent `/btw` into the TUI and are waiting for its cascade id, bind directly onto
          // that optimistic thread instead of creating a duplicate second thread!
          const pending =
            !opts.initialLoad && !this.knownSideIds.has(sideId)
              ? ((this.pendingNativeThreadId
                  ? this.threads.find((t) => t.id === this.pendingNativeThreadId && !t.sideId)
                  : null) ?? this.threads.find((t) => !t.sideId && this.inflight.get(t.id)?.kind === "tui"))
              : null;
          if (pending) {
            this.knownSideIds.add(sideId);
            pending.sideId = sideId;
            pending.via = "agent";
            if (this.titles[sideId]) pending.title = this.titles[sideId]!;
            this.syncThreadTranscript(pending, true);
            continue;
          }
          const isNewExternal = !opts.initialLoad && !this.knownSideIds.has(sideId);
          this.knownSideIds.add(sideId);
          const parsed = readBtwTranscript(dataDir, sideId, {
            cwd: this.opts.cwd,
            catalog: this.opts.catalog(),
            via: "agent",
            fallbackQuestion: this.titles[sideId] || "Side question",
          });
          // No transcript, and not a question just asked in the TUI (whose transcript is on its way): nothing
          // says it is being answered, so it is not shown as asking. It is looked at again when the annotations change.
          if (!parsed?.exchanges.length && !isNewExternal) continue;
          const exchanges: BtwExchange[] =
            parsed && parsed.exchanges.length > 0
              ? parsed.exchanges
              : [
                  {
                    id: `${sideId}:ex:0`,
                    question: this.titles[sideId] || "Side question",
                    state: "asking",
                    answer: "",
                    thinking: null,
                    tools: [],
                    via: "agent",
                    error: null,
                    model: null,
                    startedAt: Date.now(),
                    endedAt: null,
                  },
                ];
          const title = this.titles[sideId] || oneLine(exchanges[0]!.question, 72);
          const thread: BtwThread = {
            id: sideId,
            sideId,
            title,
            via: "agent",
            exchanges,
            updatedAt: parsed?.updatedAt ?? Date.now(),
          };
          this.threads.push(thread);
          this.trimThreads();
          // Open newly-asked live external `/btw` cards automatically; keep historical ones folded on initial load.
          if (isNewExternal || (!opts.initialLoad && parsed?.active)) {
            this.activeId = thread.id;
          }
        } else if (this.titles[sideId]) {
          already.title = this.titles[sideId]!;
        }
      }
      if (opts.initialLoad) {
        for (const sideId of sideIds) this.knownSideIds.add(sideId);
      }
    }

    // Refresh any tracked side conversation whose transcript files changed on disk.
    for (const thread of this.threads) {
      if (thread.sideId) this.syncThreadTranscript(thread, Boolean(opts.force));
      this.settleStale(thread);
    }

    this.publish();
  }

  /**
   * A question nobody answers any more: unanswered in its transcript (the agent was stopped, or crashed), no
   * run of ours behind it, and untouched for longer than an answer may take. Shown as failed, not as asking:
   * a thread that asks for ever also refuses every follow-up.
   */
  private settleStale(thread: BtwThread): void {
    const last = thread.exchanges.at(-1);
    if (!last || last.state !== "asking" || this.inflight.has(thread.id)) return;
    if (Date.now() - thread.updatedAt <= (this.opts.answerTimeoutMs ?? ANSWER_TIMEOUT_MS)) return;
    last.state = "error";
    last.error = "This side question was not finished.";
    last.endedAt = thread.updatedAt;
  }

  /**
   * Whether `sideId` is the cascade of a native question that was stopped before Antigravity named it, showing
   * up late. It is then dismissed: shown, it would be a thread the person had just closed. Told apart by its
   * question once its transcript is there; before that, it is taken for the stopped one unless another native
   * question waits for a cascade of its own.
   */
  private dropStoppedNative(sideId: string): boolean {
    const stopped = this.stoppedNative;
    if (!stopped || !this.dataDir) return false;
    if (Date.now() > stopped.until) {
      this.stoppedNative = null;
      return false;
    }
    const first = readBtwTranscript(this.dataDir, sideId, { cwd: this.opts.cwd })?.exchanges[0]?.question;
    if (first === undefined ? this.pendingNativeThreadId !== null : oneLine(first, Infinity) !== stopped.question) return false;
    this.stoppedNative = null;
    this.knownSideIds.add(sideId);
    this.dismissedSideIds.add(sideId);
    return true;
  }

  /**
   * Called as a thread's run is stopped. True when Esc belongs in the TUI: a native question it still answers.
   * One answered meanwhile gets none: Esc would act on whatever the TUI shows now.
   */
  private stopsNative(thread: BtwThread, op: InflightOp): boolean {
    if (op.kind !== "tui") return false;
    if (!thread.sideId && this.pendingNativeThreadId === thread.id) {
      // Its `/btw` went to the TUI, which has not named the cascade yet: see dropStoppedNative.
      this.stoppedNative = {
        until: Date.now() + (this.opts.openTimeoutMs ?? OPEN_TIMEOUT_MS) + 3_000,
        question: oneLine(thread.exchanges[0]?.question ?? "", Infinity),
      };
    }
    this.syncThreadTranscript(thread);
    return thread.exchanges.at(-1)?.state === "asking";
  }

  private checkRunning(): void {
    if (this.inflight.size >= BTW_MAX_RUNNING) {
      throw new Error(`Wait for a side question to finish first (${BTW_MAX_RUNNING} are running).`);
    }
  }

  private syncThreadTranscript(thread: BtwThread, force = false): void {
    if (!this.dataDir || !thread.sideId) return;
    const compact = sideTranscriptPath(this.dataDir, thread.sideId);
    const full = sideFullTranscriptPath(this.dataDir, thread.sideId);
    const db = agyConversationDbPath(compact);
    const key = `${statKey(compact)}|${statKey(full)}|${db ? statKey(db) : ""}`;
    if (!force && key === (this.sideStatKeys.get(thread.sideId) ?? "")) return;
    this.sideStatKeys.set(thread.sideId, key);

    const parsed = readBtwTranscript(this.dataDir, thread.sideId, {
      cwd: this.opts.cwd,
      catalog: this.opts.catalog(),
      via: thread.via,
      fallbackQuestion: thread.exchanges[0]?.question ?? thread.title,
    });
    if (!parsed || parsed.exchanges.length === 0) return;

    // Merge parsed transcript exchanges onto thread, preserving any optimistic in-flight follow-up
    // whose USER_INPUT hasn't been written to disk yet. An exchange already on the thread is updated in
    // place: the run that asked it holds that object, and settles it (a timeout, a failed fallback) by it.
    const merged: BtwExchange[] = parsed.exchanges.map((ex, idx) => {
      const prev = thread.exchanges[idx];
      if (!prev) return { ...ex, via: thread.via };
      // What the host settled itself stands until the transcript has an outcome of its own.
      if (prev.state !== "asking" && ex.state === "asking") return prev;
      return Object.assign(prev, ex, { via: prev.via ?? thread.via });
    });
    const lastExisting = thread.exchanges.at(-1);
    if (
      lastExisting &&
      lastExisting.state === "asking" &&
      thread.exchanges.length > merged.length &&
      this.inflight.has(thread.id)
    ) {
      merged.push(lastExisting);
    }

    thread.exchanges = merged;
    thread.updatedAt = Math.max(thread.updatedAt, parsed.updatedAt);
    if (this.titles[thread.sideId]) {
      thread.title = this.titles[thread.sideId]!;
    } else if (merged[0]?.question && thread.title === "Side question") {
      thread.title = oneLine(merged[0].question, 72);
    }
  }

  private trimThreads(): void {
    while (this.threads.length > MAX_THREADS) {
      const idx = this.threads.findIndex((t) => t.id !== this.activeId && !this.inflight.has(t.id));
      if (idx < 0) break;
      const [dropped] = this.threads.splice(idx, 1);
      if (dropped?.sideId && dropped.ephemeral) {
        const rec = this.ephemeral.get(dropped.sideId);
        if (rec) {
          this.ephemeral.delete(dropped.sideId);
          void this.cleanupEphemeral(rec);
        }
      }
    }
  }

  /** Select or fold the active `/btw` card (`threadId = null` folds to the compact strip). */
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

  /** Open the most recent `/btw` thread (used by bare `/btw`). Returns true if one exists. */
  openLatest(): boolean {
    if (!this.threads.length) return false;
    this.activeId = this.threads.at(-1)!.id;
    this.publish();
    return true;
  }

  /** Ask a new `/btw <question>` side question without entering the main conversation. */
  async ask(rawQuestion: string): Promise<BtwThread> {
    const question = rawQuestion.trim();
    if (!question) throw new Error("Write your question after /btw.");
    if (question.length > MAX_QUESTION_CHARS) {
      throw new Error(`Side question is too long (max ${MAX_QUESTION_CHARS} characters).`);
    }
    this.checkRunning();

    const gen = this.generation;
    const now = Date.now();
    const localId = `btw-${now}-${++this.seq}`;
    const exchange: BtwExchange = {
      id: `${localId}:ex:0`,
      question,
      state: "asking",
      answer: "",
      thinking: null,
      tools: [],
      via: "agent",
      error: null,
      model: null,
      startedAt: now,
      endedAt: null,
    };
    const thread: BtwThread = {
      id: localId,
      sideId: null,
      title: oneLine(question, 72),
      via: "agent",
      exchanges: [exchange],
      updatedAt: now,
    };
    this.threads.push(thread);
    this.activeId = thread.id;
    this.trimThreads();
    this.publish(true);

    // Kick off resolution in the background so `btw_ask` returns the optimistic thread right away
    // and live thinking/tools/answer stream via state patches!
    void this.runAsk(gen, thread, exchange);
    return structuredClone(thread);
  }

  private async runAsk(gen: number, thread: BtwThread, exchange: BtwExchange): Promise<void> {
    const controller = new AbortController();
    const signal = controller.signal;
    const op: InflightOp = { kind: "tui", controller };
    this.inflight.set(thread.id, op);

    try {
      const canNative = Boolean(this.dataDir && this.conversationId && this.opts.canSendTui());
      if (canNative) {
        const opened = await this.tryNativeTuiBtw(gen, thread, exchange, signal);
        if (opened === "bound") {
          await this.waitForNativeSettlement(gen, thread, exchange, signal);
          return;
        }
        if (opened === "aborted") return;
        if (opened === "error") {
          this.publish(true);
          return;
        }
      }

      // Blocked or TUI couldn't take `/btw`: fall back cleanly to headless `agy -p` with main conversation summary.
      if (signal.aborted || gen !== this.generation || this.disposed) return;
      op.kind = "print";
      exchange.via = "summary";
      thread.via = "summary";
      this.publish(true);
      await this.runPrintSummary(gen, thread, exchange, [], signal);
    } catch (e) {
      if (signal.aborted || gen !== this.generation || this.disposed) return;
      exchange.state = "error";
      exchange.error = e instanceof Error ? e.message : String(e);
      exchange.endedAt = Date.now();
      thread.updatedAt = Date.now();
      this.publish(true);
    } finally {
      if (this.inflight.get(thread.id) === op) this.inflight.delete(thread.id);
    }
  }

  private inTuiTurn<T>(work: () => Promise<T>): Promise<T> {
    const mine = this.tuiTurn.catch(() => undefined).then(work);
    this.tuiTurn = mine.catch(() => undefined);
    return mine;
  }

  private async tryNativeTuiBtw(
    gen: number,
    thread: BtwThread,
    exchange: BtwExchange,
    signal: AbortSignal,
  ): Promise<"bound" | "fallback" | "error" | "aborted"> {
    const dataDir = this.dataDir;
    const convId = this.conversationId;
    if (!dataDir || !convId) return "fallback";
    const annFile = annotationsPath(dataDir, convId);
    const openMs = this.opts.openTimeoutMs ?? OPEN_TIMEOUT_MS;
    const pollMs = this.opts.pollMs ?? POLL_MS;

    return this.inTuiTurn(async () => {
      if (signal.aborted || gen !== this.generation || this.disposed) return "aborted";
      if (!this.opts.canSendTui()) return "fallback";

      const readIds = (): string[] => {
        try {
          return parseAgyAnnotations(readFileSync(annFile, "utf8")).sideIds;
        } catch {
          return [];
        }
      };
      const before = new Set(readIds());
      const line = `/btw ${exchange.question.replace(/\s+/g, " ").trim()}`;
      this.pendingNativeThreadId = thread.id;
      try {
        try {
          await this.opts.sendTui(line);
        } catch (e) {
          this.opts.log(`btw native send refused, falling back to summary: ${(e as Error).message}`);
          return "fallback";
        }

        const deadline = Date.now() + openMs;
        let checkedScreen = false;
        while (Date.now() < deadline) {
          if (signal.aborted || gen !== this.generation || this.disposed) return "aborted";
          // `syncFromDisk()` may have already discovered and bound this thread's sideId while we slept.
          if (thread.sideId) {
            this.syncThreadTranscript(thread, true);
            this.publish(true);
            return "bound";
          }
          const after = readIds();
          const found = after.find((id) => !before.has(id) && !this.knownSideIds.has(id) && !this.dropStoppedNative(id));
          if (found) {
            this.knownSideIds.add(found);
            thread.sideId = found;
            thread.via = "agent";
            this.syncThreadTranscript(thread, true);
            this.publish(true);
            return "bound";
          }
          if (!checkedScreen && Date.now() > deadline - openMs + Math.min(2000, Math.floor(openMs / 2))) {
            checkedScreen = true;
            const screen = await this.opts.readScreen?.().catch(() => null);
            if (screen && /already in progress/i.test(screen)) {
              this.opts.log("btw native already in progress on TUI screen, falling back to summary");
              return "fallback";
            }
          }
          await sleepAbortable(pollMs, signal);
        }
        if (thread.sideId) {
          this.syncThreadTranscript(thread, true);
          this.publish(true);
          return "bound";
        }
        this.opts.log("btw native did not open a side cascade in time, falling back to summary");
        return "fallback";
      } finally {
        if (this.pendingNativeThreadId === thread.id) this.pendingNativeThreadId = null;
      }
    });
  }

  private async waitForNativeSettlement(
    gen: number,
    thread: BtwThread,
    exchange: BtwExchange,
    signal: AbortSignal,
  ): Promise<void> {
    const pollMs = this.opts.pollMs ?? POLL_MS;
    const timeoutMs = this.opts.answerTimeoutMs ?? ANSWER_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    const exIdx = thread.exchanges.indexOf(exchange);

    while (Date.now() < deadline) {
      if (signal.aborted || gen !== this.generation || this.disposed) return;
      this.syncThreadTranscript(thread);
      this.publish();
      const cur = thread.exchanges[exIdx] ?? exchange;
      if (cur.state !== "asking") return;
      await sleepAbortable(pollMs, signal);
    }

    if (signal.aborted || gen !== this.generation || this.disposed) return;
    const cur = thread.exchanges[exIdx] ?? exchange;
    if (cur.state === "asking") {
      cur.state = "error";
      cur.error = "Antigravity did not finish the side question in time.";
      cur.endedAt = Date.now();
      thread.updatedAt = Date.now();
      this.publish(true);
    }
  }

  /** Ask a follow-up question in an existing `/btw` thread (continues `thread.sideId`, or falls back to summary). */
  async follow(threadId: string, rawQuestion: string): Promise<BtwThread> {
    const question = rawQuestion.trim();
    if (!question) throw new Error("Write a follow-up question.");
    if (question.length > MAX_QUESTION_CHARS) {
      throw new Error(`Follow-up question is too long (max ${MAX_QUESTION_CHARS} characters).`);
    }
    const thread = this.threads.find((t) => t.id === threadId || t.sideId === threadId);
    if (!thread) throw new Error("That side question is no longer open.");
    // Its conversation is the new tab's now: a follow-up here would write into it beside that tab's agent.
    if (thread.promoted) throw new Error("This side question moved to its own tab.");
    if (thread.exchanges.some((e) => e.state === "asking") || (this.inflight.has(thread.id) && thread.exchanges.at(-1)?.state === "asking")) {
      throw new Error("Wait for the current side question to finish first.");
    }
    if (thread.exchanges.length >= MAX_EXCHANGES) {
      throw new Error(`Reached the ${MAX_EXCHANGES}-turn limit for one side question. Start a new /btw.`);
    }
    this.checkRunning();

    const gen = this.generation;
    const now = Date.now();
    const priorExchanges = thread.exchanges.map((ex) => ({ ...ex }));
    const exchange: BtwExchange = {
      id: `${thread.id}:ex:${thread.exchanges.length}`,
      question,
      state: "asking",
      answer: "",
      thinking: null,
      tools: [],
      via: thread.via,
      error: null,
      model: null,
      startedAt: now,
      endedAt: null,
    };
    thread.exchanges.push(exchange);
    thread.updatedAt = now;
    this.activeId = thread.id;
    this.publish(true);

    void this.runFollow(gen, thread, exchange, priorExchanges);
    return structuredClone(thread);
  }

  private async runFollow(
    gen: number,
    thread: BtwThread,
    exchange: BtwExchange,
    priorExchanges: BtwExchange[],
  ): Promise<void> {
    const controller = new AbortController();
    const signal = controller.signal;
    const op: InflightOp = { kind: "print", controller };
    this.inflight.set(thread.id, op);

    try {
      if (thread.sideId) {
        const continued = await this.runPrintContinue(gen, thread, exchange, thread.sideId, signal);
        if (continued || signal.aborted || gen !== this.generation || this.disposed) return;
        // Side conversation is no longer on disk (e.g., deleted/expired): fall back to a summary copy carrying prior Q&A.
        this.opts.log(`btw follow-up on ${thread.sideId} failed, falling back to summary copy`);
      }
      exchange.via = "summary";
      thread.via = "summary";
      this.publish(true);
      await this.runPrintSummary(gen, thread, exchange, priorExchanges, signal);
    } catch (e) {
      if (signal.aborted || gen !== this.generation || this.disposed) return;
      exchange.state = "error";
      exchange.error = e instanceof Error ? e.message : String(e);
      exchange.endedAt = Date.now();
      thread.updatedAt = Date.now();
      this.publish(true);
    } finally {
      if (this.inflight.get(thread.id) === op) this.inflight.delete(thread.id);
    }
  }

  private async runPrintContinue(
    gen: number,
    thread: BtwThread,
    exchange: BtwExchange,
    sideId: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    const timeoutMs = this.opts.answerTimeoutMs ?? ANSWER_TIMEOUT_MS;
    const timeoutS = Math.max(5, Math.min(PRINT_TIMEOUT_S, Math.floor((timeoutMs - 5_000) / 1000)));
    const prompt = buildFollowUpPrompt(exchange.question);
    const args = [
      "--output-format", "json",
      "--disable-slash-commands",
      "--print-timeout", `${timeoutS}s`,
      "--conversation", sideId,
      "-p", prompt,
    ];
    const exIdx = thread.exchanges.indexOf(exchange);
    const poll = this.startSideTail(gen, thread, signal);
    let res: BtwRunnerResult;
    try {
      res = await this.runner(this.opts.command || "agy", args, {
        cwd: this.opts.cwd,
        env: agyDataEnv(this.dataDir),
        timeoutMs,
        signal,
      });
    } finally {
      poll.stop();
    }
    if (signal.aborted || res.aborted || gen !== this.generation || this.disposed) return true;

    this.syncThreadTranscript(thread, true);
    const parsedOut = parseAgyPrintOutput(res.stdout);
    const cur = thread.exchanges[exIdx] ?? exchange;

    if (res.timedOut) {
      cur.state = "error";
      cur.error = "Antigravity did not answer in time.";
      cur.endedAt = Date.now();
      thread.updatedAt = Date.now();
      this.publish(true);
      return true;
    }

    if (res.exitCode !== 0 || !parsedOut.response) {
      // Allow fallback to a summary conversation when `--conversation <sideId>` is missing/gone.
      const errText = `${parsedOut.error ?? ""} ${res.stderr}`.toLowerCase();
      if (/not found|no such|missing|unknown conversation|deleted/.test(errText) || res.exitCode !== 0) {
        return false;
      }
      cur.state = "error";
      cur.error = parsedOut.error || "Antigravity gave no answer.";
      cur.endedAt = Date.now();
      thread.updatedAt = Date.now();
      this.publish(true);
      return true;
    }

    // Prefer the exchange answer read from the side transcript (`agy -p --conversation` repeats earlier answers in stdout).
    if (cur.state !== "answered" || !cur.answer.trim()) {
      cur.answer = capAnswer(parsedOut.response);
      cur.state = "answered";
      cur.error = null;
      cur.endedAt = Date.now();
    }
    thread.updatedAt = Date.now();
    this.publish(true);
    return true;
  }

  private async runPrintSummary(
    gen: number,
    thread: BtwThread,
    exchange: BtwExchange,
    priorExchanges: BtwExchange[],
    signal: AbortSignal,
  ): Promise<void> {
    const timeoutMs = this.opts.answerTimeoutMs ?? ANSWER_TIMEOUT_MS;
    const timeoutS = Math.max(5, Math.min(PRINT_TIMEOUT_S, Math.floor((timeoutMs - 5_000) / 1000)));
    const summary = buildAgySummary(this.mainTranscriptPath);
    const prompt = buildSummaryPrompt(summary, exchange.question, priorExchanges);
    const args = [
      "--output-format", "json",
      "--disable-slash-commands",
      "--print-timeout", `${timeoutS}s`,
      "-p", prompt,
    ];
    const since = Date.now() - CLOCK_SLACK_MS;
    const summaryTail = this.startSummaryTail(gen, thread, exchange, since, signal);
    let res: BtwRunnerResult;
    try {
      res = await this.runner(this.opts.command || "agy", args, {
        cwd: this.opts.cwd,
        env: agyDataEnv(this.dataDir),
        timeoutMs,
        signal,
      });
    } finally {
      summaryTail.stop();
    }
    if (signal.aborted || res.aborted || gen !== this.generation || this.disposed) {
      const parsedAbort = parseAgyPrintOutput(res.stdout);
      if (parsedAbort.conversationId && this.dataDir && parsedAbort.conversationId !== this.conversationId) {
        void this.cleanupEphemeral({ id: parsedAbort.conversationId, dataDir: this.dataDir, since });
      }
      return;
    }

    const parsedOut = parseAgyPrintOutput(res.stdout);
    const convId = parsedOut.conversationId;
    if (convId && convId !== this.conversationId && this.dataDir) {
      const prevEphemeral = thread.sideId && thread.ephemeral ? this.ephemeral.get(thread.sideId) : null;
      if (prevEphemeral && prevEphemeral.id !== convId) {
        this.ephemeral.delete(prevEphemeral.id);
        void this.cleanupEphemeral(prevEphemeral);
      }
      thread.sideId = convId;
      thread.ephemeral = true;
      this.knownSideIds.add(convId);
      this.ephemeral.set(convId, { id: convId, dataDir: this.dataDir, since });
    }

    if (res.timedOut) {
      exchange.state = "error";
      exchange.error = "Antigravity did not answer in time.";
      exchange.endedAt = Date.now();
      thread.updatedAt = Date.now();
      this.publish(true);
      return;
    }

    if (res.exitCode !== 0 || (!parsedOut.response && parsedOut.error)) {
      exchange.state = "error";
      exchange.error = parsedOut.error || res.stderr.trim().slice(0, 400) || "Antigravity could not answer the side question.";
      exchange.endedAt = Date.now();
      thread.updatedAt = Date.now();
      this.publish(true);
      return;
    }

    // Hydrate from the freshly written side transcript for full answer + model + tool list if available.
    if (convId && this.dataDir) {
      const read = readBtwTranscript(this.dataDir, convId, {
        cwd: this.opts.cwd,
        catalog: this.opts.catalog(),
        via: "summary",
        fallbackQuestion: exchange.question,
      });
      const lastRead = read?.exchanges.at(-1);
      if (lastRead && lastRead.state === "answered" && lastRead.answer.trim()) {
        exchange.answer = lastRead.answer;
        exchange.tools = lastRead.tools;
        exchange.thinking = lastRead.thinking ?? null;
        exchange.model = lastRead.model ?? null;
        exchange.state = "answered";
        exchange.error = null;
        exchange.endedAt = lastRead.endedAt ?? Date.now();
        thread.updatedAt = Date.now();
        this.publish(true);
        return;
      }
    }

    if (!parsedOut.response) {
      exchange.state = "error";
      exchange.error = "Antigravity gave no answer.";
      exchange.endedAt = Date.now();
      thread.updatedAt = Date.now();
      this.publish(true);
      return;
    }

    exchange.answer = capAnswer(parsedOut.response);
    exchange.state = "answered";
    exchange.error = null;
    exchange.endedAt = Date.now();
    thread.updatedAt = Date.now();
    this.publish(true);
  }

  private startSideTail(gen: number, thread: BtwThread, signal: AbortSignal): { stop: () => void } {
    const pollMs = this.opts.pollMs ?? POLL_MS;
    const timer = setInterval(() => {
      if (signal.aborted || gen !== this.generation || this.disposed) return;
      this.syncThreadTranscript(thread);
      this.publish();
    }, pollMs);
    timer.unref();
    return { stop: () => clearInterval(timer) };
  }

  /**
   * While `agy -p` summary fallback is running (before it prints final JSON at exit), spot its newly
   * created `brain/<uuid>` directory by matching our `ASKED_PREAMBLE` + question in `USER_INPUT` and
   * live-tail its transcript so thinking, tool calls, and progress stream immediately.
   */
  private startSummaryTail(
    gen: number,
    thread: BtwThread,
    exchange: BtwExchange,
    since: number,
    signal: AbortSignal,
  ): { stop: () => void } {
    const dataDir = this.dataDir;
    if (!dataDir) return { stop: () => {} };
    const brainRoot = join(dataDir, "brain");
    const listIds = (): string[] => {
      try {
        return readdirSync(brainRoot).filter((name) => UUID_RE.test(name));
      } catch {
        return [];
      }
    };
    const before = new Set(listIds());
    const needle = exchange.question.trim();
    const pollMs = this.opts.pollMs ?? 250;
    let boundId: string | null = null;

    const timer = setInterval(() => {
      if (signal.aborted || gen !== this.generation || this.disposed) return;
      if (!boundId) {
        for (const id of listIds()) {
          if (before.has(id) || this.knownSideIds.has(id) || id === this.conversationId) continue;
          const tPath = sideTranscriptPath(dataDir, id);
          if (!existsSync(tPath)) continue;
          try {
            const head = readTail(tPath, 64 * 1024);
            const first = parseJsonLines(head).find((r) => r.type === "USER_INPUT" && typeof r.content === "string");
            if (!first) continue;
            const contentStr = first.content as string;
            const cleaned = cleanSideQuestionText(extractUserText(contentStr));
            if (cleaned === needle || (contentStr.includes(ASKED_PREAMBLE.slice(0, 32)) && contentStr.includes(needle.slice(0, 80)))) {
              boundId = id;
              thread.sideId = id;
              thread.ephemeral = true;
              this.knownSideIds.add(id);
              this.ephemeral.set(id, { id, dataDir, since });
              break;
            }
          } catch {}
        }
      }
      if (boundId) {
        const read = readBtwTranscript(dataDir, boundId, {
          cwd: this.opts.cwd,
          catalog: this.opts.catalog(),
          via: "summary",
          fallbackQuestion: exchange.question,
        });
        const last = read?.exchanges.at(-1);
        if (last) {
          exchange.tools = last.tools;
          exchange.thinking = last.thinking ?? exchange.thinking ?? null;
          if (last.model) exchange.model = last.model;
          if (last.answer.trim()) exchange.answer = last.answer;
          thread.updatedAt = Math.max(thread.updatedAt, read?.updatedAt ?? Date.now());
          this.publish();
        }
      }
    }, pollMs);
    timer.unref();
    return { stop: () => clearInterval(timer) };
  }

  /** Cancel an in-flight `/btw` question or follow-up. */
  async cancel(threadId: string): Promise<void> {
    const thread = this.threads.find((t) => t.id === threadId || t.sideId === threadId);
    if (!thread) return;
    const op = this.inflight.get(thread.id);
    if (op) {
      const esc = this.stopsNative(thread, op);
      op.controller.abort();
      this.inflight.delete(thread.id);
      if (esc) {
        await this.opts.cancelTui?.().catch(() => {});
      }
    }
    const last = thread.exchanges.at(-1);
    if (last && last.state === "asking") {
      if (thread.exchanges.length === 1) {
        await this.close(thread.id);
        return;
      }
      last.state = "error";
      last.error = "Canceled.";
      last.endedAt = Date.now();
      thread.updatedAt = Date.now();
    }
    this.publish(true);
  }

  /** Close and remove a `/btw` thread (cleans up any ephemeral `agy -p` conversation). */
  async close(threadId: string): Promise<void> {
    const idx = this.threads.findIndex((t) => t.id === threadId || t.sideId === threadId);
    if (idx < 0) return;
    const [thread] = this.threads.splice(idx, 1);
    const op = this.inflight.get(thread!.id);
    if (op) {
      const esc = this.stopsNative(thread!, op);
      op.controller.abort();
      this.inflight.delete(thread!.id);
      if (esc) {
        await this.opts.cancelTui?.().catch(() => {});
      }
    }
    if (thread!.sideId) {
      this.dismissedSideIds.add(thread!.sideId);
      const rec = this.ephemeral.get(thread!.sideId);
      if (rec) {
        this.ephemeral.delete(thread!.sideId);
        if (!thread!.promoted) void this.cleanupEphemeral(rec);
      }
    }
    if (this.activeId === thread!.id) {
      this.activeId = this.threads.length ? this.threads[Math.min(idx, this.threads.length - 1)]!.id : null;
    }
    this.publish(true);
  }

  /** Close all open `/btw` threads when the split-right side pane closes; cleans up unpromoted ephemeral copies. */
  async closeAll(): Promise<void> {
    this.generation++;
    let needTuiCancel = false;
    for (const [id, op] of this.inflight) {
      const thread = this.threads.find((t) => t.id === id);
      if (thread ? this.stopsNative(thread, op) : op.kind === "tui") needTuiCancel = true;
      op.controller.abort();
    }
    this.inflight.clear();
    if (needTuiCancel) {
      await this.opts.cancelTui?.().catch(() => {});
    }
    const cleanups: Promise<void>[] = [];
    for (const thread of this.threads) {
      if (thread.sideId) {
        this.dismissedSideIds.add(thread.sideId);
        const rec = this.ephemeral.get(thread.sideId);
        if (rec) {
          this.ephemeral.delete(thread.sideId);
          if (!thread.promoted) cleanups.push(this.cleanupEphemeral(rec));
        }
      }
    }
    this.threads = [];
    this.activeId = null;
    this.publish(true);
    await Promise.allSettled(cleanups);
  }

  /** Promote a `/btw` thread into a full Antigravity interactive tab (preserves its conversation on disk). */
  async promote(threadId: string): Promise<ForkToTabPlan> {
    const thread = this.threads.find((t) => t.id === threadId || t.sideId === threadId);
    if (!thread) throw new Error("That side question is no longer open.");
    if (thread.exchanges.some((e) => e.state === "asking")) throw new Error("Wait for the side question to finish before promoting it.");
    if (!thread.sideId) throw new Error("Antigravity has not created a side conversation to promote yet.");
    thread.promoted = true;
    thread.ephemeral = false;
    this.ephemeral.delete(thread.sideId);
    this.publish(true);
    return {
      kind: "terminal",
      argv: [this.opts.command || "agy", "--conversation", thread.sideId],
      folder: this.opts.cwd,
      name: "antigravity",
      nativeFork: true,
    };
  }

  private async cleanupEphemeral(rec: EphemeralRecord): Promise<void> {
    if (!UUID_RE.test(rec.id) || rec.id === this.conversationId) return;
    const brainDir = join(rec.dataDir, "brain", rec.id);
    try {
      const st = lstatSync(brainDir);
      if (st.isSymbolicLink()) return;
      if (st.birthtimeMs > 0 && st.birthtimeMs < rec.since) return;
    } catch {
      return;
    }
    try {
      await this.runner(this.opts.command || "agy", ["conversations", "clean", "-y", rec.id], {
        cwd: homedir(),
        env: agyDataEnv(rec.dataDir),
        timeoutMs: 30_000,
      });
    } catch {}
    try {
      const st = lstatSync(brainDir);
      if (!st.isSymbolicLink() && (st.birthtimeMs <= 0 || st.birthtimeMs >= rec.since)) {
        rmSync(brainDir, { recursive: true, force: true });
      }
    } catch {}
  }
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref();
    signal.addEventListener("abort", done, { once: true });
  });
}
