// Host-side plain-language reply simplifier: delegates to OmaRelay's `agentctl recap simplify --json`
// over stdin (never argv) on the host's own machine, serialized one request at a time so local Ollama
// never thrashes, with newest-first priority and clean fallback when OmaRelay or a Recap model is off.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Item, PlainSummary } from "./timeline.ts";

/** Exceeds agentctl recap's 120 s model timeout so remote cold-loads (e.g. Tailscale Ollama) report agentctl's own error cleanly. */
const DEFAULT_TIMEOUT_MS = 135_000;

// @ts-expect-error The same standalone JS policy runs inside the chat mod.
import { isDecision, preserveLiteral, technicalReply, validReplySpace } from "../herdr-app/mods/chat/plain-policy.js";
export { validReplySpace };

export type PlainJob = {
  itemId: string;
  text: string;
  userPrompt?: string;
  agent?: string;
  space?: string | null;
  force?: boolean;
  history?: boolean;
};

export type SimplifyResponse = {
  ok: boolean;
  markdown?: string;
  simpleMarkdown?: string;
  headline?: string;
  verified?: string | null;
  hasIssues?: boolean;
  cached?: boolean;
  skipped?: boolean;
  model?: string | null;
  ms?: number;
  reason?: string;
};

export type SimplifyRunner = (job: PlainJob, signal: AbortSignal) => Promise<SimplifyResponse>;

// ---------------------------------------------------------------- which replies are answers
// The same rule as the chat mod's rows.js (isIntermediateAssistant, substantive): Plain mode folds
// play-by-play into the turn's work group and rewrites only answers. Keep the two in step
// (tests/host/plain.test.ts checks them against each other).

/** Stop reasons that end the agent's turn: the message is its answer, whatever runs after it without a prompt. */
const TURN_END = new Set(["stop", "error", "aborted", "length"]);
/** Tools that ask the person something: the words just before one are addressed to them. */
const ASKS = new Set(["AskUserQuestion", "ExitPlanMode"]);

const agentTool = (it: Item | undefined): boolean => it?.kind === "tool" && !String(it.toolCallId ?? "").startsWith("you-");

/** Words written for the person even mid-turn: a heading, a `! …` command, a picture, a list of three or more, or a long text. */
export function substantive(text: string | undefined): boolean {
  const s = String(text ?? "").trim();
  if (s.length >= 600 || isDecision(s)) return true;
  if (/^ {0,3}#{1,6}\s+\S/m.test(s)) return true;
  if (/^[ \t]*!\s*[^\s=!]/m.test(s)) return true;
  if (/!\[[^\]]*\]\([^)\s]+\)/.test(s)) return true;
  return (s.match(/^[ \t]*(?:[-*+]|\d+[.)])\s+\S/gm) ?? []).length >= 3;
}

/**
 * True when a top-level assistant item is play-by-play before more tool calls in the same turn (rows.js has the
 * reasons): never a message that ended its turn, one still writing with no tool after it, words for the person, or —
 * once the run is over (`working` false) — the run's last words when no answer came after them.
 */
export function isIntermediateAssistant(items: readonly Item[], index: number, opts: { working?: boolean } = {}): boolean {
  const it = items[index];
  if (!it || it.kind !== "assistant" || it.parent) return false;
  if (it.error || (it.stopReason && TURN_END.has(it.stopReason))) return false;
  if (substantive(it.text)) return false;
  let called = false;
  let i = index + 1;
  for (; i < items.length; i++) {
    const next = items[i]!;
    if (next.parent) continue;
    if (next.kind === "user" || next.kind === "assistant" || next.kind === "thinking") break;
    if (agentTool(next)) {
      if (next.kind === "tool" && ASKS.has(next.name)) return false;
      called = true;
    }
  }
  if (!called && it.stopReason !== "toolUse") return false;
  for (; i < items.length; i++) {
    const next = items[i]!;
    if (next.parent) continue;
    if (next.kind === "user") break;
    if (next.kind === "assistant" && next.text?.trim()) return true; // words after it: the answer (an error marker isn't)
  }
  return Boolean(opts.working);
}

/** Fast host-side gate matching packages/cli/src/plain.ts: short conversational replies skip spawning agentctl. */
export function needsPlainRewrite(text: string): boolean {
  return technicalReply(text);
}

/** Resolves OmaRelay's `agentctl` binary from env override, inapse-spaces config.json, ~/.local/bin, or PATH. */
export function resolveAgentctl(appHome: string | null, env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.HERDR_CHAT_AGENTCTL?.trim();
  if (fromEnv) return fromEnv;
  if (appHome) {
    try {
      const raw = readFileSync(join(appHome, "mods", "inapse-spaces", "config.json"), "utf8");
      const parsed = JSON.parse(raw) as { agentctl?: unknown };
      if (typeof parsed?.agentctl === "string" && parsed.agentctl.trim()) return parsed.agentctl.trim();
    } catch {}
  }
  const localBin = join(env.HOME || homedir(), ".local", "bin", "agentctl");
  if (existsSync(localBin)) return localBin;
  return "agentctl";
}

function textHash(text: string): string {
  return createHash("sha1").update(text).digest("hex").slice(0, 16);
}

/** Runs `agentctl recap simplify --json` with JSON on stdin (never argv). */
export function runAgentctlSimplify(
  agentctl: string,
  job: PlainJob,
  signal: AbortSignal,
  timeoutMs = Number(process.env.HERDR_CHAT_PLAIN_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS,
): Promise<SimplifyResponse> {
  const space = job.space;
  if (!space || !validReplySpace(space)) return Promise.resolve({ ok: false, reason: "No confirmed space." });
  if (signal.aborted) return Promise.resolve({ ok: false, reason: "Cancelled." });
  return new Promise((resolve) => {
    const args = ["recap", "simplify", "--json", "--space", space];
    if (job.force) args.push("--force");

    let settled = false;
    const finish = (res: SimplifyResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve(res);
    };

    const child = spawn(agentctl, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    child.stderr.resume(); // never put subprocess diagnostics or message bodies into chat logs
    const MAX_OUT = 512 * 1024;

    const killChild = () => {
      try { child.kill("SIGTERM"); } catch {}
    };
    const onAbort = () => {
      killChild();
      finish({ ok: false, reason: "Cancelled." });
    };
    signal.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      killChild();
      finish({ ok: false, reason: `Timed out after ${Math.round(timeoutMs / 1000)}s.` });
    }, timeoutMs);
    timer.unref();

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (settled) return;
      if (stdout.length + chunk.length > MAX_OUT) {
        killChild();
        finish({ ok: false, reason: "Rewrite too large." });
        return;
      }
      stdout += chunk;
    });
    child.on("error", (err) => {
      const code = (err as NodeJS.ErrnoException).code;
      finish({ ok: false, reason: code === "ENOENT" ? "OmaRelay agentctl is not installed." : "Could not run agentctl." });
    });
    child.on("close", (code) => {
      if (settled) return;
      const line = code === 0 ? stdout.trim() : "";
      if (line) {
        try {
          const parsed = JSON.parse(line) as SimplifyResponse;
          if (parsed && typeof parsed === "object" && typeof parsed.ok === "boolean") {
            return finish(parsed.ok ? parsed : { ok: false, reason: "Recap unavailable." });
          }
        } catch {}
      }
      finish({ ok: false, reason: code === 0 ? "Invalid response from agentctl." : "Could not run agentctl." });
    });

    try {
      child.stdin.on("error", () => {});
      child.stdin.end(JSON.stringify({
        text: job.text,
        ...(job.userPrompt ? { userPrompt: job.userPrompt } : {}),
        ...(job.agent ? { agent: job.agent } : {}),
        space,
        ...(job.force ? { force: true } : {}),
      }));
    } catch {
      finish({ ok: false, reason: "Could not write to agentctl." });
    }
  });
}

export type PlainSimplifierOptions = {
  appHome?: string | null;
  runner?: SimplifyRunner;
  onUpdate: (itemId: string, summary: PlainSummary) => void;
  isCurrent?: (job: PlainJob) => boolean;
  log?: (msg: string) => void;
};

/** Serialized LIFO queue of plain-language simplification jobs for one chat host. */
export class PlainSimplifier {
  private runner: SimplifyRunner;
  private onUpdate: (itemId: string, summary: PlainSummary) => void;
  private log: (msg: string) => void;
  private queue: Array<PlainJob & { hash: string }> = [];
  private seen = new Map<string, string>(); // itemId -> last text hash processed/queued
  private active: { itemId: string; hash: string; controller: AbortController } | null = null;
  private gen = 0;
  private isCurrent: (job: PlainJob) => boolean;

  constructor(opts: PlainSimplifierOptions) {
    const appHome = opts.appHome ?? null;
    this.runner = opts.runner ?? ((job, signal) => runAgentctlSimplify(resolveAgentctl(appHome), job, signal));
    this.onUpdate = opts.onUpdate;
    this.isCurrent = opts.isCurrent ?? (() => true);
    this.log = opts.log ?? (() => {});
  }

  /** Enqueues `job` unless the exact same item text was already handled (unless `force`). Newest items run first. */
  enqueue(job: PlainJob): boolean {
    const text = job.text.trim();
    if (!text) return false;
    const hash = textHash(JSON.stringify([text, job.userPrompt, job.space, job.agent]));
    if (!job.force && this.seen.get(job.itemId) === hash) return false;
    this.seen.set(job.itemId, hash);

    this.queue = this.queue.filter((q) => q.itemId !== job.itemId);
    if (this.active?.itemId === job.itemId) this.active.controller.abort();
    if (preserveLiteral(job.userPrompt ?? "")) {
      this.onUpdate(job.itemId, { state: "ready", literal: true });
      return true;
    }
    if (!job.force && !needsPlainRewrite(text)) {
      this.onUpdate(job.itemId, { state: "ready", text, verified: null, hasIssues: false, model: null });
      return true;
    }

    // History arrives newest first. Live answers and explicit retries go before it.
    if (job.history) this.queue.push({ ...job, text, hash });
    else this.queue.unshift({ ...job, text, hash });
    this.onUpdate(job.itemId, { state: "pending" });
    this.pump();
    return true;
  }

  /** Cancels pending/in-flight jobs and forgets item state (session switch or shutdown). */
  reset(): void {
    this.gen++;
    this.queue.length = 0;
    this.seen.clear();
    if (this.active) {
      this.active.controller.abort();
      this.active = null;
    }
  }

  private pump(): void {
    if (this.active || !this.queue.length) return;
    while (this.queue.length && !this.isCurrent(this.queue[0]!)) {
      const stale = this.queue.shift()!;
      this.seen.delete(stale.itemId);
    }
    const next = this.queue.shift();
    if (!next) return;
    const gen = this.gen;
    const controller = new AbortController();
    this.active = { itemId: next.itemId, hash: next.hash, controller };

    void this.runner(next, controller.signal)
      .then((res) => {
        if (gen !== this.gen || controller.signal.aborted || !this.isCurrent(next)) return;
        if (this.seen.get(next.itemId) !== next.hash) return;
        if (res.ok && typeof res.markdown === "string" && res.markdown.trim()) {
          this.onUpdate(next.itemId, {
            state: "ready",
            text: res.markdown.trim(),
            simpleText: typeof res.simpleMarkdown === "string" ? res.simpleMarkdown.trim() : undefined,
            verified: typeof res.verified === "string" ? res.verified : null,
            hasIssues: res.hasIssues === true,
            model: typeof res.model === "string" ? res.model : null,
          });
        } else {
          if (res.reason) this.log(`plain ${next.itemId}: fallback`);
          this.onUpdate(next.itemId, {
            state: "fallback",
            ...(res.reason ? { reason: res.reason } : {}),
          });
        }
      })
      .catch(() => {
        if (gen !== this.gen || controller.signal.aborted || !this.isCurrent(next)) return;
        const reason = "Could not simplify this reply.";
        this.log(`plain ${next.itemId}: error (${reason})`);
        this.onUpdate(next.itemId, { state: "fallback", reason });
      })
      .finally(() => {
        if (this.active?.controller === controller) {
          this.active = null;
          if (!controller.signal.aborted && !this.isCurrent(next)) this.seen.delete(next.itemId);
        }
        if (gen === this.gen) this.pump();
      });
  }
}
