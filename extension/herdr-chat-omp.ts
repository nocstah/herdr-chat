// herdr-chat-omp: bridges an interactive Oh My Pi (`omp`) TUI in a Herdr terminal
// with herdr-chat's terminal view (`host/providers/omp/terminal.ts`).
//
// In a herdr-core terminal (`HC_TERMINAL_ID`, `ctx.mode === "tui"`):
//   - Labels the terminal with `herdr-chat.session=<file>` and `herdr-chat-omp.version=1`
//     on startup and on every session switch (/new, /resume, /fork, /tree).
//   - Publishes an atomic 0600 runtime snapshot under `$XDG_RUNTIME_DIR/herdr-chat-omp/<tid>.json`
//     (model, thinking level, active sessionModes, contextUsage, asyncJobs snapshot,
//     pending tool approvals / plan reviews) so Chat View can render live mode pills,
//     subagents & `proc://` jobs, and approvals without brittle screen scraping.
//   - Registers `/herdr-chat-fork <entryId>` and `/herdr-chat-cancel-job <jobId>` so
//     Chat View can trigger native session forks and cancel background jobs cleanly.
//
// Installed by herdr-chat's install.sh into ~/.omp/agent/extensions/.

import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const VERSION = 1;

interface OmpSessionManager {
  getSessionFile?: () => string | undefined;
  getSessionId?: () => string | undefined;
  getEntry?: (id: string) => { id?: string; parentId?: string | null } | undefined;
  branch?: (entryId: string) => void;
  cloneCurrentSession?: () => Promise<unknown> | unknown;
}

interface OmpContext {
  mode?: string;
  cwd?: string;
  model?: unknown;
  sessionModes?: unknown;
  sessionManager?: OmpSessionManager;
  getContextUsage?: () => unknown;
  getAsyncJobSnapshot?: () => unknown;
  getPendingToolApprovals?: () => unknown;
  getPendingPlanReview?: () => unknown;
  isIdle?: () => boolean;
  fork?: (entryId: string, opts?: { position?: string }) => Promise<unknown>;
  newSession?: (opts?: { parentSession?: string }) => Promise<unknown>;
  cancelAsyncJob?: (jobId: string) => Promise<unknown> | unknown;
  ui?: { notify?: (msg: string, level?: string) => void };
}

interface OmpExtensionApi {
  on: (event: string, handler: (ev: unknown, ctx: OmpContext) => unknown) => void;
  getSessionName?: () => string | null | undefined;
  getThinkingLevel?: () => string | null | undefined;
  registerCommand?: (
    name: string,
    spec: { description: string; handler: (args: string, ctx: OmpContext) => Promise<void> | void },
  ) => void;
}

function isRec(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function snapshotPath(tid: string): string {
  const safe = tid.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 128);
  return join(process.env.XDG_RUNTIME_DIR || tmpdir(), "herdr-chat-omp", `${safe}.json`);
}

function reportHandoffSession(file: string | undefined): void {
  const target = process.env.HERDR_CHAT_HANDOFF;
  if (!target || !file) return;
  try {
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, JSON.stringify({ pid: process.pid, sessionFile: file }) + "\n", { mode: 0o600 });
  } catch {}
}

let labelling: Promise<void> = Promise.resolve();
function labelSession(file: string | undefined): void {
  const tid = process.env.HC_TERMINAL_ID;
  if (!tid || !file) return;
  const hc = process.env.HERDR_CHAT_HC || "hc";
  const next = labelling.then(() => {
    const { promise, resolve } = Promise.withResolvers<void>();
    execFile(
      hc,
      ["label", "set", tid, `herdr-chat.session=${file}`, `herdr-chat-omp.version=${VERSION}`],
      { timeout: 3000 },
      () => resolve(),
    );
    return promise;
  });
  labelling = next.catch(() => {});
}

function safeCall<T>(fn: (() => T) | undefined, fallback: T): T {
  if (typeof fn !== "function") return fallback;
  try {
    return fn();
  } catch {
    return fallback;
  }
}

function serializeModel(m: unknown): Record<string, unknown> | null {
  if (!isRec(m) || typeof m.id !== "string") return null;
  const thinking = isRec(m.thinking) ? m.thinking : null;
  const efforts = Array.isArray(thinking?.efforts) ? thinking.efforts.map(String) : undefined;
  return {
    provider: String(m.provider ?? ""),
    id: m.id,
    name: String(m.name ?? m.id),
    reasoning: m.reasoning === true || Boolean(efforts?.length),
    contextWindow: typeof m.contextWindow === "number" ? m.contextWindow : null,
    input: Array.isArray(m.input) ? m.input.map(String) : ["text"],
    ...(efforts ? { thinkingLevels: efforts } : {}),
  };
}

function serializeModes(modes: unknown): Record<string, unknown> | null {
  if (!isRec(modes)) return null;
  const raw = typeof modes.getState === "function"
    ? safeCall(() => (modes.getState as () => unknown)(), null)
    : modes;
  if (!isRec(raw)) return null;
  const out: Record<string, unknown> = {};
  const keys = [
    "planModeEnabled", "plan", "fastModeEnabled", "fastModeActive", "fast",
    "slowModeEnabled", "slow", "advisorEnabled", "advisors", "extendedContextEnabled",
    "computerActive", "goal", "loop", "vibe", "precise", "prewalk", "preset", "mode",
  ];
  for (const k of keys) {
    if (!(k in raw) || raw[k] === undefined) continue;
    const v = raw[k];
    if (typeof v === "boolean" || typeof v === "string" || typeof v === "number" || v === null) {
      out[k] = v;
    } else if (Array.isArray(v)) {
      out[k] = v.slice(0, 12).map((x) => {
        if (typeof x === "string" || typeof x === "number") return x;
        if (isRec(x)) return String(x.name ?? x.id ?? "");
        return "";
      });
    } else if (isRec(v)) {
      const s: Record<string, unknown> = {};
      for (const sk of ["active", "enabled", "status", "name", "iteration", "maxIterations", "phase"]) {
        const sv = v[sk];
        if (typeof sv === "string" || typeof sv === "number" || typeof sv === "boolean") s[sk] = sv;
      }
      if (Object.keys(s).length) out[k] = s;
    }
  }
  return Object.keys(out).length ? out : null;
}

function serializeAsyncJobs(raw: unknown): Record<string, unknown>[] {
  const list = Array.isArray(raw)
    ? raw
    : isRec(raw) && Array.isArray(raw.jobs)
      ? raw.jobs
      : isRec(raw) && Array.isArray(raw.items)
        ? raw.items
        : [];
  const out: Record<string, unknown>[] = [];
  for (const j of list.slice(0, 64)) {
    if (!isRec(j)) continue;
    const state = String(j.state ?? j.status ?? "running");
    out.push({
      id: String(j.id ?? j.jobId ?? ""),
      kind: String(j.kind ?? j.type ?? "job"),
      name: String(j.name ?? j.agent ?? j.label ?? j.id ?? "job"),
      title: typeof j.title === "string" ? j.title.slice(0, 240)
        : typeof j.command === "string" ? j.command.slice(0, 240)
        : typeof j.task === "string" ? j.task.slice(0, 240)
        : null,
      activity: typeof j.activity === "string" ? j.activity.slice(0, 200)
        : typeof j.statusText === "string" ? j.statusText.slice(0, 200)
        : null,
      state,
      startedAt: typeof j.startedAt === "number" ? j.startedAt : Date.now(),
      endedAt: typeof j.endedAt === "number" ? j.endedAt : null,
      outputFile: typeof j.outputFile === "string" ? j.outputFile : typeof j.logPath === "string" ? j.logPath : null,
      tokens: typeof j.tokens === "number" ? j.tokens : null,
      stoppable: j.stoppable !== false && state === "running",
    });
  }
  return out;
}

function serializeApprovals(raw: unknown): Record<string, unknown>[] {
  if (!Array.isArray(raw)) return [];
  const out: Record<string, unknown>[] = [];
  for (const a of raw.slice(0, 16)) {
    if (!isRec(a)) continue;
    out.push({
      id: String(a.id ?? a.approvalId ?? ""),
      toolName: typeof a.toolName === "string" ? a.toolName : typeof a.tool === "string" ? a.tool : null,
      title: typeof a.title === "string" ? a.title.slice(0, 240) : null,
      message: typeof a.message === "string" ? a.message.slice(0, 1000) : null,
    });
  }
  return out;
}

export default function herdrChatOmp(pi: OmpExtensionApi): void {
  if (process.env.HERDR_CHAT_HOST === "1") return;
  const tid = process.env.HC_TERMINAL_ID;

  let activeCtx: OmpContext | null = null;
  let pollTimer: NodeJS.Timeout | null = null;
  let idlePollTimer: NodeJS.Timeout | null = null;
  let lastBodySig = "";

  const writeSnapshot = (ctx: OmpContext | null, onlyIfChanged = false): void => {
    if (!tid || !ctx || ctx.mode !== "tui") return;
    const sm = ctx.sessionManager;
    const sessionFile = safeCall(() => sm?.getSessionFile?.(), undefined) ?? null;
    const sessionId = safeCall(() => sm?.getSessionId?.(), undefined) ?? null;
    const sessionName = safeCall(() => pi.getSessionName?.(), undefined) ?? null;
    const thinkingLevel = safeCall(() => pi.getThinkingLevel?.(), undefined) ?? null;
    const model = serializeModel(ctx.model);
    const modes = serializeModes(ctx.sessionModes);
    const contextUsage = safeCall(() => ctx.getContextUsage?.(), null) ?? null;
    const asyncJobs = serializeAsyncJobs(safeCall(() => ctx.getAsyncJobSnapshot?.(), []));
    const pendingApprovals = serializeApprovals(safeCall(() => ctx.getPendingToolApprovals?.(), []));
    const planRev = safeCall(() => ctx.getPendingPlanReview?.(), null);
    const isIdle = safeCall(() => ctx.isIdle?.(), null);

    const body = {
      version: VERSION,
      pid: process.pid,
      terminal: tid,
      cwd: typeof ctx.cwd === "string" ? ctx.cwd : process.cwd(),
      sessionFile,
      sessionId,
      sessionName,
      model,
      thinkingLevel,
      modes,
      contextUsage,
      asyncJobs,
      pendingApprovals,
      pendingPlanReview: isRec(planRev) ? { active: true, title: String(planRev.title ?? "Plan review") } : null,
      isIdle,
    };
    const bodySig = JSON.stringify(body);
    if (onlyIfChanged && bodySig === lastBodySig) return;
    lastBodySig = bodySig;
    const payload = { ...body, updatedAt: Date.now() };
    try {
      const dst = snapshotPath(tid);
      mkdirSync(dirname(dst), { recursive: true, mode: 0o700 });
      const tmp = `${dst}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(payload) + "\n", { mode: 0o600 });
      try { chmodSync(tmp, 0o600); } catch {}
      renameSync(tmp, dst);
    } catch {}
  };

  const stopPoll = (): void => {
    clearInterval(pollTimer ?? undefined);
    pollTimer = null;
  };

  const ensureIdlePoll = (): void => {
    if (idlePollTimer || !tid) return;
    // Detect idle mode toggles (/advisor, /fast, /plan, /slow…) without unnecessary disk writes.
    idlePollTimer = setInterval(() => writeSnapshot(activeCtx, true), 1500);
    idlePollTimer.unref?.();
  };

  const onSession = (ctx: OmpContext): void => {
    if (ctx?.mode !== "tui") return;
    activeCtx = ctx;
    const file = safeCall(() => ctx.sessionManager?.getSessionFile?.(), undefined);
    reportHandoffSession(file);
    labelSession(file);
    writeSnapshot(ctx);
    ensureIdlePoll();
  };

  pi.on("session_start", (_ev, ctx) => onSession(ctx));
  pi.on("session_switch", (_ev, ctx) => onSession(ctx));
  pi.on("agent_start", (_ev, ctx) => {
    if (ctx?.mode !== "tui") return;
    activeCtx = ctx;
    writeSnapshot(ctx);
    if (!pollTimer && tid) {
      pollTimer = setInterval(() => writeSnapshot(activeCtx ?? ctx), 1500);
      pollTimer.unref?.();
    }
  });
  for (const evName of ["turn_start", "turn_end", "tool_execution_start", "tool_execution_end"]) {
    pi.on(evName, (_ev, ctx) => {
      if (ctx?.mode !== "tui") return;
      activeCtx = ctx;
      writeSnapshot(ctx);
    });
  }
  pi.on("agent_end", (_ev, ctx) => {
    if (ctx?.mode !== "tui") return;
    activeCtx = ctx;
    stopPoll();
    writeSnapshot(ctx);
  });
  pi.on("session_shutdown", () => {
    stopPoll();
    clearInterval(idlePollTimer ?? undefined);
    idlePollTimer = null;
    if (tid) {
      try { rmSync(snapshotPath(tid), { force: true }); } catch {}
    }
  });

  if (typeof pi.registerCommand === "function") {
    pi.registerCommand("herdr-chat-fork", {
      description: "Fork before a message (used by herdr-chat's terminal view)",
      handler: async (args, ctx) => {
        const entryId = String(args ?? "").trim();
        if (!entryId) return;
        const sm = ctx?.sessionManager;
        const entry = safeCall(() => sm?.getEntry?.(entryId), undefined);
        if (!entry) {
          ctx?.ui?.notify?.(`herdr-chat: message ${entryId} is not in this session.`, "error");
          return;
        }
        try {
          if (typeof ctx.fork === "function") {
            if (entry.parentId) await ctx.fork(entry.parentId, { position: "at" });
            else if (typeof ctx.newSession === "function") await ctx.newSession({ parentSession: sm?.getSessionFile?.() });
          } else if (typeof sm?.branch === "function" && entry.parentId) {
            sm.branch(entry.parentId);
          } else if (typeof sm?.cloneCurrentSession === "function") {
            await sm.cloneCurrentSession();
          }
          onSession(ctx);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          ctx?.ui?.notify?.(`herdr-chat: fork failed: ${msg}`, "error");
        }
      },
    });

    pi.registerCommand("herdr-chat-cancel-job", {
      description: "Cancel a running async job or subagent (used by herdr-chat)",
      handler: async (args, ctx) => {
        const jobId = String(args ?? "").trim();
        if (!jobId || typeof ctx?.cancelAsyncJob !== "function") return;
        try {
          await ctx.cancelAsyncJob(jobId);
          writeSnapshot(ctx);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          ctx?.ui?.notify?.(`herdr-chat: cancel job failed: ${msg}`, "error");
        }
      },
    });
  }
}
