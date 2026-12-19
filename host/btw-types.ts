// Shared types and prompt/parsing helpers for `/btw` side questions across all
// Herdr Chat providers (Antigravity, Claude Code, Codex, Pi).
import type { Block } from "./timeline.ts";

export type BtwToolStep = {
  id: string;
  name: string;
  title: string;
  status: "running" | "done" | "error";
};

export type BtwExchange = {
  id: string;
  question: string;
  state: "asking" | "answered" | "error";
  answer: string;
  blocks?: Block[];
  thinking?: string | null;
  tools: BtwToolStep[];
  via: "agent" | "summary";
  error?: string | null;
  model?: string | null;
  startedAt: number;
  endedAt?: number | null;
};

export type BtwThread = {
  id: string;
  sideId: string | null;
  title: string;
  via: "agent" | "summary";
  ephemeral?: boolean;
  promoted?: boolean;
  exchanges: BtwExchange[];
  updatedAt: number;
};

export type BtwState = {
  threads: BtwThread[];
  activeId: string | null;
};

export type BtwRunnerResult = {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
};

export type BtwRunnerOptions = {
  cwd: string;
  env?: Record<string, string>;
  stdin?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Optional streaming callback invoked for each complete stdout line as it arrives. */
  onStdoutLine?: (line: string) => void;
};

export type BtwRunner = (
  command: string,
  args: string[],
  opts: BtwRunnerOptions,
) => Promise<BtwRunnerResult>;

/** Live context supplied by a provider adapter so the host `/btw` manager can fork cleanly. */
export type BtwContext = {
  provider: string;
  command: string;
  cwd: string;
  /** Current session transcript path (Claude `.jsonl`, Pi `.jsonl`, Codex rollout `.jsonl`, Antigravity transcript). */
  sessionFile: string | null;
  /** Current session/thread id when separate from `sessionFile` (e.g. Codex thread UUID). */
  sessionId?: string | null;
  /** Non-default agent config directory (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `PI_CODING_AGENT_DIR`). */
  configDir?: string | null;
  /** Active model identifier (Claude alias/id, Codex model id, Pi `provider/id`). */
  model?: string | null;
  /** Active reasoning/thinking effort level, if set. */
  thinking?: string | null;
  /** True when the chat is attached to a live TUI terminal (`--attach`). */
  terminalView?: boolean;
};

export const BTW_MAX_QUESTION_CHARS = 4_000;
export const BTW_MAX_EXCHANGES = 20;
export const BTW_MAX_THREADS = 16;
export const BTW_MAX_ANSWER_CHARS = 32_000;
/** Side questions answering at once, over every thread: each is an agent process of its own. */
export const BTW_MAX_RUNNING = 4;

/**
 * Parse a `/btw` command line.
 * - `"/btw"` → `{ question: "" }` (opens or focuses the `/btw` side pane)
 * - `"/btw why does X happen?"` → `{ question: "why does X happen?" }`
 * - `"/btw-other"` or plain text → `null`
 */
export function parseBtwCommand(text: string): { question: string } | null {
  const m = /^\/btw(?:$|\s+([\s\S]*))$/i.exec(text.trim());
  if (!m) return null;
  return { question: (m[1] ?? "").trim() };
}

export function oneLineBtw(text: string, max = 72): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "Side question";
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

export function capBtwAnswer(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= BTW_MAX_ANSWER_CHARS) return trimmed;
  return `${trimmed.slice(0, BTW_MAX_ANSWER_CHARS).trimEnd()}\n…`;
}

export function buildForkedSidePrompt(question: string): string {
  return (
    "Side question (does not continue or change the main task; answer concisely and directly; " +
    "you may read files or search to verify, but do not edit files or run commands that change state): " +
    question.trim()
  );
}

export function buildForkedFollowPrompt(question: string): string {
  return (
    "Follow-up side question (same side conversation, same read-only rules — answer concisely): " +
    question.trim()
  );
}
