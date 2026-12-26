// Oh My Pi (`omp`) as the person's own TUI in a Herdr terminal, shown as a chat:
// the terminal view (Ctrl+Shift+J flips an `omp` terminal to Chat View and back).
//
// Nothing here spawns `omp` as a chat owner — the TUI stays the sole owner of its
// session, so Chat View and Terminal always show the exact same live agent:
//
// - terminal events: `hc events --terminal <t>` tracks OSC 7501 status, foreground
//   process, labels, and terminal end;
// - session binding: `herdr-chat-omp.ts` runtime snapshot -> `herdr-chat.session` /
//   `revive.session` labels -> native `~/.omp/agent/terminal-sessions/<pts>` ->
//   CLI argv -> newest JSONL (bind.ts);
// - timeline: Pi v3 tree JSONL tailed incrementally with omp extensions (title,
//   live `tool_execution_start` + `intent`, phased `todo` checklists, `edit` diffs,
//   `eval` cells + inline images, `task` subagents, exact duration & TPS) (items.ts);
// - live runtime state: `herdr-chat-omp.ts` runtime snapshot + real footer parser
//   supply model name, effort, billing source (API credits vs OAuth vs Local),
//   mode pills (`PLAN`/`FAST`/`SLOW`/`ADVISOR`/`GOAL`/`LOOP`), TPS, context %,
//   session cost, and `asyncJobs` (`agent://` & `proc://`) with cancel support;
// - interactive `ask` cards: pending `ask({ html })` tool calls surface directly as
//   structured HTML `<form>` & `<booldeck>` cards (ask-html.ts), with screen fallback;
// - pickers & commands: live model catalog + per-model `thinkingLevels` + all 58
//   built-in slash commands via `probeOmpCatalog` (models.ts).
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { isSystemEnvelope } from "../../envelopes.ts";
import { createTailCursor, resetTailCursor, TailGuard, type JsonlTailCursor } from "../../jsonl.ts";
import { readPiEntriesFrom } from "../pi/sessions.ts";
import { contentText } from "../pi/content.ts";
import { waitForPrompt, type PromptWait } from "../prompt-wait.ts";
import { imageLines, pruneImages, saveImages } from "../sent-images.ts";
import { forkingNow, refuseFork, refuseInput } from "../terminal-fork.ts";
import { AgentError } from "../types.ts";
import type {
  AdapterHost,
  AdapterOptions,
  AgentCommand,
  AgentModel,
  Ask,
  AskAnswer,
  BackgroundDetail,
  BtwContext,
  Capabilities,
  Disposition,
  ForkPoint,
  ImageBlock,
  ModelInfo,
  NormalizedEvent,
  PromptMode,
  ProviderAdapter,
  Question,
  SessionSource,
  StartInfo,
  UsageInfo,
} from "../types.ts";
import { parseOmpAskHtml, resolveOmpAskPayload } from "./ask-html.ts";
import {
  bindOmpSession,
  isPlainObject,
  isOmpTui,
  LINUX_IO,
  readExtensionRuntimeSnapshot,
  type OmpBindIO,
  type OmpBinding,
  type OmpRuntimeSnapshot,
} from "./bind.ts";
import { activeBranchEntries, OmpSessionFollower, type PendingOmpAsk } from "./items.ts";
import {
  findCatalogModel,
  formatOmpModelName,
  OMP_DEFAULT_COMMANDS,
  OMP_THINKING_LEVELS,
  parseOmpModelRef,
  probeOmpCatalog,
  readOmpAuthMetadata,
  readOmpUsageAllowance,
  resolveOmpBilling,
  toAgentModel,
  toModelInfo,
  type OmpAuthRow,
  type OmpBillingInfo,
  type OmpCatalogModel,
  type OmpUsageAllowance,
} from "./models.ts";
import {
  formatOmpReportMarkdown,
  isOmpChromeLine,
  ompAtPrompt,
  ompComposerDraft,
  ompHasOverlay,
  ompPromptKey,
  readOmpCommandFeedback,
  readOmpCommandReport,
  readOmpFooter,
  readOmpPrompt,
  readOmpWorkingStatus,
  type OmpFooterInfo,
  type OmpScreenPrompt,
} from "./screen.ts";
import { OmpSubagentTracker } from "./subagents.ts";
import { OMP_TOOLS } from "./tools.ts";

interface Fg {
  pid: number;
  name: string | null;
  argv: string[];
}

interface ActiveAsk {
  id: string;
  key: string;
  source: "html" | "screen";
  callId?: string;
  questions?: Question[];
  screenPrompt?: OmpScreenPrompt;
}

const numEnv = (v: string | undefined, d: number): number =>
  v && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d;

const TAIL_MS = () => numEnv(process.env.HERDR_CHAT_TAIL_MS, 150);
const SESSION_MS = () => numEnv(process.env.HERDR_CHAT_SESSION_MS, 1500);
const WORK_STATUS_MS = () => numEnv(process.env.HERDR_CHAT_WORK_STATUS_MS, 500);
const ASK_MS = () => numEnv(process.env.HERDR_CHAT_ASK_MS, 500);
const SENT_TTL_MS = 10 * 60_000;
const CATALOG_TTL_MS = 60_000;
const AGENT_APPS: Record<string, true> = { omp: true, "oh-my-pi": true };

const ASKING = "omp is asking something in its terminal: answer it there first (Ctrl+Shift+J shows it), then send.";
const ASKING_CARD = "omp is asking something: answer its card above the composer first, then send.";
const BUSY = "omp is working: run the command when it's done, or in a new tab.";
const NO_IMAGES = "Images can't be sent from here: paste them in omp's terminal (Ctrl+Shift+J shows it).";

function norm(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function sendError(out: string): string {
  try {
    const parsed: unknown = JSON.parse(out.trim().split("\n").pop() ?? "");
    if (isPlainObject(parsed) && isPlainObject(parsed.error)) {
      if (parsed.error.kind === "blocked") return ASKING;
      if (typeof parsed.error.message === "string") return parsed.error.message;
    }
  } catch {}
  return out.trim();
}

function isModeOn(v: unknown): boolean {
  if (v === true) return true;
  if (!isPlainObject(v)) return false;
  if (v.active === true || v.enabled === true) return true;
  if (typeof v.status === "string") {
    const st = v.status.toLowerCase();
    return st !== "" && st !== "inactive" && st !== "off" && st !== "none";
  }
  return false;
}

function formatModeStatus(
  modes: Record<string, unknown> | null,
  screenModes: string[],
  advisorPill: string | null = null,
): string | null {
  const pills: string[] = [];
  const add = (label: string) => {
    if (!pills.includes(label)) pills.push(label);
  };
  if (modes) {
    if (modes.planModeEnabled === true || isModeOn(modes.plan)) add("PLAN");
    if (modes.fastModeEnabled === true || modes.fastModeActive === true || isModeOn(modes.fast)) add("FAST");
    if (modes.slowModeEnabled === true || isModeOn(modes.slow)) add("SLOW");
    if (modes.advisorEnabled === true) add(advisorPill ?? "ADVISOR");
    if (modes.extendedContextEnabled === true) add("EXT-CTX");
    if (modes.computerActive === true) add("COMPUTER");
    if (isModeOn(modes.prewalk)) add("PREWALK");
    if (isModeOn(modes.goal)) add("GOAL");
    if (isModeOn(modes.loop)) add("LOOP");
    if (isModeOn(modes.vibe)) add("VIBE");
    if (isModeOn(modes.precise)) add("PRECISE");
    if (typeof modes.preset === "string" && modes.preset) add(`PRESET:${modes.preset}`);
  }
  if (advisorPill && !pills.some((p) => p === "ADVISOR" || p.startsWith("ADVISOR "))) {
    add(advisorPill);
  }
  for (const m of screenModes) {
    if (m === "ADVISOR" && pills.some((p) => p.startsWith("ADVISOR"))) continue;
    add(m);
  }
  return pills.length ? pills.join(" · ") : null;
}

function usageSignature(u: UsageInfo): string {
  return `${u.contextTokens ?? ""}:${u.contextWindow ?? ""}:${u.percent ?? ""}:${u.cost !== null ? u.cost.toFixed(4) : ""}`;
}

export interface OmpTerminalOptions extends AdapterOptions {
  terminal: string;
  hc: string;
  io?: OmpBindIO;
  sentDir?: string;
  loadCatalog?: () => Promise<{ models: OmpCatalogModel[]; commands: AgentCommand[] }>;
  loadAuth?: (agentDir: string | null) => OmpAuthRow[];
  loadAllowance?: (agentDir: string | null, provider: string | null) => OmpUsageAllowance | null;
}

export class OmpTerminalAdapter implements ProviderAdapter {
  readonly id = "omp";
  readonly name = "omp";
  readonly tools = OMP_TOOLS;
  readonly capabilities: Capabilities = {
    steer: true,
    followUp: true,
    thinkingLevels: OMP_THINKING_LEVELS,
    permissions: false,
    permissionModes: [],
    extensionUi: true,
    compact: true,
    compactInstructions: true,
    rename: true,
    fork: true,
    images: true,
    cost: true,
    tui: false,
  };
  readonly sessions: SessionSource = { kind: "files", files: () => [], describe: () => null };

  private opts: OmpTerminalOptions;
  private io: OmpBindIO;
  private host: AdapterHost | null = null;
  private events: ChildProcessWithoutNullStreams | null = null;
  private eventsRetry: NodeJS.Timeout | null = null;
  private tailTimer: NodeJS.Timeout | null = null;
  private sessionTimer: NodeJS.Timeout | null = null;
  private workTimer: NodeJS.Timeout | null = null;
  private askTimer: NodeJS.Timeout | null = null;
  private sendNowSettleTimer: NodeJS.Timeout | null = null;
  private commandReportTimers = new Set<NodeJS.Timeout>();
  private disposed = false;
  private live = true;
  private status: string | null = null;
  private fg: Fg | null = null;
  private labelSession: string | null = null;
  private extVersion = 0;
  private forking = false;
  private file: string | null = null;
  private sessionId: string | null = null;
  private agentDir: string | null = null;
  private follower: OmpSessionFollower | null = null;
  private offset = 0;
  private tailCursor: JsonlTailCursor = createTailCursor();
  private tailGuard: TailGuard;
  private awaitingHistory = false;
  private started = false;
  private running = false;
  private settling = false;
  private sent: { id: string; text: string; at: number }[] = [];
  private queued: { id: string; text: string; raw: string; sendText: string }[] = [];
  private sendingNow = false;
  private suppressedSettle = false;
  private sendNowCancelled = false;
  private quitSaid = false;
  private noSessionSaid = false;
  private bindingPromise: Promise<void> | null = null;
  private workPolling = false;
  private catalogModels: OmpCatalogModel[] = [];
  private catalogCommands: AgentCommand[] = [...OMP_DEFAULT_COMMANDS];
  private catalogAt = 0;
  private authRows: OmpAuthRow[] = [];
  private authLoadedFor: string | null = null;
  private activeBillingKind: OmpBillingInfo["kind"] = "unknown";
  private footerInfo: OmpFooterInfo | null = null;
  private modelNow: { provider: string; id: string } | null = null;
  private thinkingNow: string | null = null;
  private usageNow: UsageInfo = { contextTokens: null, contextWindow: null, percent: null, cost: null };
  private lastUsageSig = "";
  private lastBillingStatus: string | null = null;
  private lastModeStatus: string | null = null;
  private lastSnapModes: Record<string, unknown> | null = null;
  private advisorPill: string | null = null;
  private lastTpsStatus: string | null = null;
  private lastActivityText: string | null = null;
  private subagents = new OmpSubagentTracker();
  private ask: ActiveAsk | null = null;
  private askSeq = 0;
  private answering = false;
  private dismissedAskCalls = new Set<string>();
  private promptWaits = 0;
  private snapshotPromise: Promise<void>;
  private gotSnapshot: () => void;

  constructor(opts: OmpTerminalOptions) {
    this.opts = opts;
    this.io = opts.io ?? LINUX_IO;
    this.tailGuard = new TailGuard((msg) => this.log(msg));
    this.gotSnapshot = () => {};
    this.snapshotPromise = new Promise<void>((r) => { this.gotSnapshot = r; });
    if (opts.sentDir) pruneImages(opts.sentDir);
  }

  get alive(): boolean {
    return this.live && !this.disposed;
  }

  private emit(ev: NormalizedEvent): void {
    if (this.disposed) return;
    this.host?.emit(ev);
    if (ev.type === "model") {
      this.modelNow = { provider: ev.model.provider, id: ev.model.id };
      const cat = this.lookupModel(ev.model.provider, ev.model.id);
      const levels = cat?.thinkingLevels.length
        ? cat.thinkingLevels
        : ev.model.reasoning
          ? OMP_THINKING_LEVELS
          : [];
      this.host?.emit({
        type: "capabilities",
        capabilities: {
          thinkingLevels: levels,
          images: ev.model.input.includes("image"),
        },
      });
      this.emitBillingStatus(ev.model.provider);
    } else if (ev.type === "thinking") {
      this.thinkingNow = ev.level;
    }
  }

  private log(msg: string): void {
    this.opts.log(`omp terminal ${this.opts.terminal}: ${msg}`);
  }

  private lookupModel = (provider: string, id: string): OmpCatalogModel | null =>
    findCatalogModel(this.catalogModels, provider || null, id);

  private classifyBilling = (provider: string): OmpBillingInfo["kind"] => {
    this.ensureAuthMetadata();
    return resolveOmpBilling(provider, this.authRows)?.kind ?? "unknown";
  };

  private ensureAuthMetadata(): void {
    const dir = this.agentDir;
    if (this.authLoadedFor === dir && this.authLoadedFor !== null) return;
    this.authLoadedFor = dir;
    this.authRows = this.opts.loadAuth ? this.opts.loadAuth(dir) : readOmpAuthMetadata(dir);
  }

  private emitBillingStatus(provider: string | null): void {
    this.ensureAuthMetadata();
    const billing = resolveOmpBilling(provider, this.authRows);
    this.activeBillingKind = billing?.kind ?? "unknown";
    let next = billing?.label ?? null;
    if (billing?.kind === "oauth") {
      const allowance = this.opts.loadAllowance
        ? this.opts.loadAllowance(this.agentDir, provider)
        : readOmpUsageAllowance(this.agentDir, provider);
      if (allowance) {
        const pct = Math.round(allowance.usedFraction * 100);
        const win = allowance.windowLabel || "quota";
        next = `${next} · ${pct}% ${win}`;
      }
      const priorApi = this.follower?.apiSpend() ?? null;
      if (priorApi !== null) {
        next = `${next} · prior API $${priorApi.toFixed(2)}`;
      }
    }
    if (next !== this.lastBillingStatus) {
      this.lastBillingStatus = next;
      this.host?.emit({ type: "status", key: "omp:billing", text: next });
      this.host?.emit({
        type: "billing",
        billing: billing ? { kind: billing.kind, label: next ?? billing.label, ...(provider ? { provider } : {}) } : null,
      });
    }
    this.syncUsage(undefined, true);
  }

  private probeVersion(host: AdapterHost): void {
    execFile(
      this.opts.command || "omp",
      ["--version"],
      { timeout: 5000, env: { ...process.env, HERDR_CHAT_HOST: "1" } },
      (err, stdout) => {
        if (this.disposed) return;
        const v = err ? null : (/\d+\.\d+\.\d+[\w.-]*/.exec(String(stdout ?? ""))?.[0] ?? null);
        if (v) host.emit({ type: "version", version: v });
      },
    );
  }

  /** Merges JSONL usage with omp's live footer (% / 1M / $cost) and extension contextUsage. */
  private computeUsage(extUsage?: OmpRuntimeSnapshot["contextUsage"]): UsageInfo {
    const base = this.follower?.usage() ?? { contextTokens: null, contextWindow: null, percent: null, cost: null };
    const f = this.footerInfo;
    const contextWindow = base.contextWindow ?? extUsage?.contextWindow ?? f?.contextWindow ?? null;
    const contextTokens = base.contextTokens ?? extUsage?.tokens ?? (
      f?.contextPercent !== null && f?.contextPercent !== undefined && contextWindow
        ? Math.round((f.contextPercent / 100) * contextWindow)
        : null
    );
    const percent = base.percent
      ?? (extUsage?.percent !== null && extUsage?.percent !== undefined ? Math.round(extUsage.percent) : null)
      ?? f?.contextPercent
      ?? (contextTokens !== null && contextWindow ? Math.round((contextTokens / contextWindow) * 100) : null);
    // Never show a rising `$` cost pill while on an OAuth subscription or local model:
    // omp prints notional list-price `$` in its status bar even for OAuth turns.
    const isNonApi = this.activeBillingKind === "oauth" || this.activeBillingKind === "local";
    let cost: number | null;
    if (isNonApi) {
      cost = null;
    } else {
      const allowFooterFallback = (this.follower?.nonApiTurnCount ?? 0) === 0;
      cost = allowFooterFallback && f?.cost !== null && f?.cost !== undefined
        ? (base.cost !== null ? Math.max(base.cost, f.cost) : f.cost)
        : base.cost;
    }
    return { contextTokens, contextWindow, percent, cost };
  }

  private syncUsage(extUsage?: OmpRuntimeSnapshot["contextUsage"], notify = true): void {
    const next = this.computeUsage(extUsage);
    this.usageNow = next;
    const sig = usageSignature(next);
    if (sig !== this.lastUsageSig) {
      this.lastUsageSig = sig;
      if (notify && this.started) this.emit({ type: "turn_end" });
    }
  }

  /** Emits model/thinking/sessionName derived from the TUI footer when JSONL hasn't emitted them yet. */
  private emitFooterModelFallback(): void {
    const f = this.footerInfo;
    if (!f) return;
    if (!this.modelNow && f.model) {
      const ref = parseOmpModelRef(f.model);
      const cat = findCatalogModel(this.catalogModels, ref?.provider || null, ref?.id ?? f.model);
      const model: ModelInfo = cat
        ? toModelInfo(cat)
        : {
            provider: ref?.provider || "omp",
            id: ref?.id ?? f.model,
            name: formatOmpModelName(ref?.id ?? f.model),
            reasoning: true,
            contextWindow: f.contextWindow,
            input: ["text", "image"],
          };
      this.emit({ type: "model", model });
    }
    if (!this.thinkingNow && f.thinking) {
      this.emit({ type: "thinking", level: f.thinking });
    }
    if (f.title && !this.follower?.sessionName) {
      this.emit({ type: "session", name: f.title });
    }
  }

  // ---------------------------------------------------------------- hc events

  private watch(): void {
    if (this.disposed || this.events) return;
    const p = spawn(this.opts.hc, ["events", "--json", "--terminal", this.opts.terminal], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.events = p;
    let buf = "";
    p.stdout.on("data", (d: Buffer) => {
      buf += d.toString("utf8");
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        try {
          const parsed: unknown = JSON.parse(line);
          if (isPlainObject(parsed)) this.onEvent(parsed);
        } catch {}
      }
    });
    p.on("error", (e) => this.log(`${this.opts.hc} events: ${e.message}`));
    p.on("close", () => {
      if (this.events !== p) return;
      this.events = null;
      if (!this.disposed) {
        this.eventsRetry = setTimeout(() => this.watch(), 1000);
        this.eventsRetry.unref?.();
      }
    });
    p.stdin.on("error", () => {});
  }

  private noteLabels(labels: unknown): boolean {
    if (!isPlainObject(labels)) return false;
    const v = Number(labels["herdr-chat-omp.version"]);
    if (Number.isFinite(v) && v > 0) this.extVersion = v;
    const raw = typeof labels["herdr-chat.session"] === "string"
      ? labels["herdr-chat.session"].trim()
      : typeof labels["revive.session"] === "string"
        ? labels["revive.session"].trim()
        : "";
    if (raw && raw !== this.labelSession) {
      this.labelSession = raw;
      return true;
    }
    return false;
  }

  private onEvent(m: Record<string, unknown>): void {
    if (Array.isArray(m.terminals)) {
      const t = m.terminals.find((x): x is Record<string, unknown> => isPlainObject(x) && x.address === this.opts.terminal);
      if (!t) this.gone("isn't in the core");
      else {
        if (typeof t.state === "string" && t.state !== "live") this.gone(`ended (${t.state})`);
        this.noteLabels(t.labels);
        this.foreground(isPlainObject(t.foreground) ? t.foreground : null);
        this.onStatus(isPlainObject(t.status) ? t.status : null);
      }
      this.gotSnapshot();
      return;
    }
    const p = isPlainObject(m.params) ? m.params : null;
    if (m.method !== "event" || !p || p.terminal !== this.opts.terminal) return;
    const d = isPlainObject(p.data) ? p.data : {};
    if (p.type === "status") this.onStatus(isPlainObject(d.status) ? d.status : null);
    else if (p.type === "foreground") this.foreground(d);
    else if (p.type === "labels" || p.type === "label") {
      if (this.noteLabels(isPlainObject(d.labels) ? d.labels : d) && this.host) void this.checkSession();
    } else if (p.type === "finished" || p.type === "removed") {
      this.gone(`${String(p.type)} (${String(d.reason ?? d.exit_code ?? "-")})`);
    }
  }

  private foreground(f: Record<string, unknown> | null): void {
    const pid = f && Number(f.pid) > 0 ? Number(f.pid) : 0;
    const fg: Fg | null = pid > 0
      ? {
          pid,
          name: typeof f?.name === "string" ? f.name : null,
          argv: Array.isArray(f?.argv) ? f.argv.map(String) : [],
        }
      : null;
    if (fg?.pid === this.fg?.pid) return;
    this.fg = fg;
    if (this.host) void this.checkSession();
  }

  private clearSendNowSettleTimer(): void {
    clearTimeout(this.sendNowSettleTimer ?? undefined);
    this.sendNowSettleTimer = null;
  }

  private onStatus(s: Record<string, unknown> | null): void {
    const app = typeof s?.app === "string" ? s.app.toLowerCase() : null;
    const state = s && (!app || Object.hasOwn(AGENT_APPS, app)) && typeof s.state === "string" ? s.state : null;
    if (state === this.status) return;
    this.status = state;
    if (!this.host || !this.started) return;
    if (state === "working" || state === "blocked") {
      if (state === "working") {
        this.clearSendNowSettleTimer();
        this.suppressedSettle = false;
      }
      this.runOn();
    } else if (this.sendingNow) {
      this.suppressedSettle = true;
    } else {
      this.settle();
    }
    if (state === "blocked") this.watchAsk();
    else this.syncAsks();
    if (this.queued.length) this.publishQueue();
  }

  private publishQueue(): void {
    this.emit({
      type: "queue_changed",
      steering: this.queued.map((q) => q.text),
      followUp: [],
      steeringIds: this.queued.map((q) => q.id),
      followUpIds: [],
    });
  }

  private clearQueued(): void {
    if (!this.queued.length) return;
    this.queued = [];
    this.publishQueue();
  }

  private gone(why: string): void {
    if (!this.live) return;
    this.live = false;
    this.sendNowCancelled = true;
    this.sendingNow = false;
    this.suppressedSettle = false;
    this.clearSendNowSettleTimer();
    this.stopWorkWatch();
    this.log(why);
    this.settle();
    this.clearQueued();
    this.emit({ type: "notice", level: "warning", source: "host", text: "omp's terminal has ended." });
  }

  private runOn(): void {
    if (this.running) return;
    this.running = true;
    this.emit({ type: "run_started" });
    this.startWorkWatch();
  }

  private settle(): void {
    if (!this.running || this.settling) return;
    this.settling = true;
    try {
      this.tailOnce();
    } finally {
      this.settling = false;
    }
    this.stopWorkWatch();
    this.clearQueued();
    this.running = false;
    if (this.lastActivityText !== null) {
      this.lastActivityText = null;
      this.emit({ type: "activity_text", text: null });
    }
    this.emit({ type: "run_settled", aborted: false });
  }

  private startWorkWatch(): void {
    if (this.workTimer || this.disposed) return;
    void this.pollWorkStatus();
    this.workTimer = setInterval(() => void this.pollWorkStatus(), WORK_STATUS_MS());
    this.workTimer.unref?.();
  }

  private stopWorkWatch(): void {
    clearInterval(this.workTimer ?? undefined);
    this.workTimer = null;
  }

  private emitActivityStatus(raw: string | null): void {
    const clean = raw && !isOmpChromeLine(raw) ? raw.trim() : null;
    if (!clean || clean === this.lastActivityText) return;
    this.lastActivityText = clean;
    this.emit({ type: "activity_text", text: clean });
  }

  private async pollWorkStatus(): Promise<void> {
    if (this.disposed || this.workPolling || !this.running || !this.live) return;
    this.workPolling = true;
    try {
      const scr = await this.screenText();
      if (!scr || this.disposed) return;
      const footer = readOmpFooter(scr);
      this.footerInfo = footer;
      if (footer.contextWindow) this.follower?.setContextWindow(footer.contextWindow);
      this.syncUsage(undefined, true);
      if (this.running) {
        this.emitActivityStatus(readOmpWorkingStatus(scr));
      }
      const modeText = formatModeStatus(this.lastSnapModes, footer.modes, this.advisorPill);
      if (modeText && modeText !== this.lastModeStatus) {
        this.lastModeStatus = modeText;
        this.emit({ type: "status", key: "omp:modes", text: modeText });
      }
    } finally {
      this.workPolling = false;
    }
  }

  // ---------------------------------------------------------------- session & runtime

  private ompRuns(): boolean {
    const fg = this.fg;
    if (!fg) return false;
    const queue = [fg.pid];
    const seen = new Set<number>();
    while (queue.length && seen.size < 32) {
      const p = queue.shift()!;
      if (seen.has(p)) continue;
      seen.add(p);
      if (isOmpTui(this.io.argv(p))) return true;
      for (const c of this.io.children(p)) {
        if (!seen.has(c)) queue.push(c);
      }
    }
    return false;
  }

  private async screenText(): Promise<string | null> {
    const r = await this.hc(["read", "--json", this.opts.terminal], 5000);
    try {
      const parsed: unknown = JSON.parse(r.stdout);
      return isPlainObject(parsed) && typeof parsed.text === "string" ? parsed.text : null;
    } catch {
      return null;
    }
  }

  awaitPrompt(): Promise<PromptWait> {
    const mine = ++this.promptWaits;
    return waitForPrompt(() => this.screenText(), ompAtPrompt, {
      cancelled: () => this.disposed || !this.live || mine !== this.promptWaits,
    });
  }

  private async refreshTerminalLabel(): Promise<void> {
    const r = await this.hc(["get", this.opts.terminal, "--json"], 3000);
    if (r.code !== 0) return;
    try {
      const parsed: unknown = JSON.parse(r.stdout);
      if (isPlainObject(parsed)) this.noteLabels(parsed.labels);
    } catch {}
  }

  private applyRuntimeSnapshot(snap: OmpRuntimeSnapshot | null, screenModes: string[] = []): void {
    if (snap) {
      if (snap.model && (!this.modelNow || this.modelNow.id !== snap.model.id || this.modelNow.provider !== snap.model.provider)) {
        const info: ModelInfo = {
          provider: snap.model.provider,
          id: snap.model.id,
          name: snap.model.name,
          reasoning: snap.model.reasoning,
          contextWindow: snap.model.contextWindow,
          input: snap.model.input,
        };
        this.emit({ type: "model", model: info });
        if (snap.model.thinkingLevels?.length) {
          this.emit({ type: "capabilities", capabilities: { thinkingLevels: snap.model.thinkingLevels } });
        }
      }
      if (snap.thinkingLevel && snap.thinkingLevel !== this.thinkingNow) {
        this.emit({ type: "thinking", level: snap.thinkingLevel });
      }
      if (snap.contextUsage?.contextWindow) {
        this.follower?.setContextWindow(snap.contextUsage.contextWindow);
      }
      this.subagents.updateFromExtension(snap.asyncJobs);
    }

    this.syncUsage(snap?.contextUsage, true);

    this.lastSnapModes = snap?.modes ?? null;
    this.emitModes(screenModes);

    const tps = this.follower?.tokensPerSecond ?? this.footerInfo?.tps ?? null;
    const tpsText = tps !== null && tps > 0 ? `${tps.toFixed(1)} tok/s` : null;
    if (tpsText !== this.lastTpsStatus) {
      this.lastTpsStatus = tpsText;
      this.emit({ type: "status", key: "omp:tps", text: tpsText });
    }

    const bg = this.subagents.snapshot(this.follower?.trackedTasks ?? new Map());
    if (bg.changed) this.emit({ type: "background", background: bg.background });
  }

  private checkSession(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.bindingPromise) return this.bindingPromise;
    this.bindingPromise = this.runCheckSession().finally(() => {
      this.bindingPromise = null;
    });
    return this.bindingPromise;
  }

  private async runCheckSession(): Promise<void> {
    try {
      if (!this.ompRuns()) {
        if (this.fg && !this.quitSaid && this.file) {
          this.quitSaid = true;
          this.settle();
          this.emit({
            type: "notice",
            level: "info",
            source: "host",
            text: "omp quit in its terminal. Start it there again and this view follows it.",
          });
        }
        return;
      }
      this.quitSaid = false;
      await this.refreshTerminalLabel();
      if (this.disposed || !this.fg) return;

      const b: OmpBinding = bindOmpSession(this.fg.pid, this.opts.cwd, this.opts.terminal, this.labelSession, this.io);
      this.agentDir = b.agentDir;

      const snap = readExtensionRuntimeSnapshot(this.opts.terminal, b.tuiPid, this.io);
      let screenModes: string[] = [];
      if (this.running || !snap || !this.footerInfo) {
        const scr = await this.screenText();
        if (scr) {
          const footer = readOmpFooter(scr);
          this.footerInfo = footer;
          screenModes = footer.modes;
          if (footer.contextWindow) this.follower?.setContextWindow(footer.contextWindow);
          if (this.running) {
            this.emitActivityStatus(readOmpWorkingStatus(scr));
          }
        }
      }
      this.applyRuntimeSnapshot(snap, screenModes);

      if (b.path === null) {
        if (b.why === "no_session" && !this.noSessionSaid) {
          this.noSessionSaid = true;
          this.emit({
            type: "notice",
            level: "info",
            source: "host",
            text: "omp was started with --no-session, so replies only appear in its terminal (Ctrl+Shift+J).",
          });
        }
        return;
      }

      this.noSessionSaid = false;
      if (b.path === this.file) return;
      const first = this.file === null;
      this.log(`session ${b.id ?? "(new)"} (${b.how}): ${b.path}`);
      this.file = b.path;
      this.sessionId = b.id;
      this.follower = null;
      this.offset = 0;
      resetTailCursor(this.tailCursor);
      this.tailGuard.reset();
      this.dismissedAskCalls.clear();
      this.clearQueued();
      if (!first) this.awaitingHistory = true;
      this.emit({ type: "session", id: b.id, file: b.path, ...(first ? {} : { reload: true }) });
    } catch (e) {
      this.log(`binding: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private readEntries(from: number, file = this.file, cursor: JsonlTailCursor | null = null) {
    if (!file) return { entries: [], records: [], next: from, truncated: false };
    return readPiEntriesFrom(file, {
      from,
      completeOnly: true,
      cursor,
      onOversized: ({ bytes }) => this.log(`skipped oversized session line (${(bytes / (1024 * 1024)).toFixed(1)} MiB)`),
    });
  }

  private tail(): void {
    if (!this.file || this.disposed || this.awaitingHistory) return;
    this.tailGuard.run(() => this.tailOnce());
  }

  private tailOnce(): void {
    if (!this.file || this.disposed || this.awaitingHistory) return;
    if (!this.follower) {
      if (!existsSync(this.file)) return;
      this.follower = new OmpSessionFollower({ lookupModel: this.lookupModel, classifyBilling: this.classifyBilling });
      if (this.footerInfo?.contextWindow) this.follower.setContextWindow(this.footerInfo.contextWindow);
      this.offset = 0;
      resetTailCursor(this.tailCursor);
    }
    let { entries, next, truncated } = this.readEntries(this.offset, this.file, this.tailCursor);
    if (truncated) {
      this.offset = 0;
      resetTailCursor(this.tailCursor);
      ({ entries, next } = this.readEntries(0, this.file, this.tailCursor));
    }
    let ended = false;
    for (const { rec, end } of entries) {
      const before = this.follower.turn;
      const evs = this.follower.feed(rec);
      if (this.follower.branched) {
        this.log("session tree branch changed: reloading history");
        this.follower = null;
        this.offset = 0;
        resetTailCursor(this.tailCursor);
        this.awaitingHistory = true;
        this.emit({ type: "session", id: this.sessionId, file: this.file, reload: true });
        return;
      }
      for (const ev of evs) this.emit(this.matchEcho(ev));
      if (this.follower.turn !== before) ended = this.follower.turn === "ended";
      this.offset = end;
    }
    this.offset = next;
    this.syncUsage(undefined, true);
    const tps = this.follower.tokensPerSecond;
    const tpsText = tps !== null && tps > 0 ? `${tps.toFixed(1)} tok/s` : null;
    if (tpsText !== this.lastTpsStatus) {
      this.lastTpsStatus = tpsText;
      this.emit({ type: "status", key: "omp:tps", text: tpsText });
    }
    this.syncAsks();
    const bg = this.subagents.snapshot(this.follower.trackedTasks);
    if (bg.changed) this.emit({ type: "background", background: bg.background });
    if (ended && this.running && !this.sendingNow && this.status !== "working" && this.status !== "blocked") {
      this.settle();
    }
  }

  private matchEcho(ev: NormalizedEvent): NormalizedEvent {
    if (ev.type !== "user_message") return ev;
    this.clearSendNowSettleTimer();
    this.suppressedSettle = false;
    if (!this.running) this.runOn();
    if (ev.source === "system" || isSystemEnvelope(ev.text)) return { ...ev, source: "system" };
    const now = Date.now();
    this.sent = this.sent.filter((s) => now - s.at < SENT_TTL_MS);
    const i = this.sent.findIndex((s) => {
      const sClean = norm(imageLines(s.text).text);
      return norm(s.text) === norm(ev.text) || (sClean.length > 0 && sClean === norm(ev.text));
    });
    if (i < 0) return { ...ev, source: "external" };
    const [matched] = this.sent.splice(i, 1);
    const qi = this.queued.findIndex((q) => q.id === matched!.id);
    if (qi >= 0) {
      this.queued.splice(qi, 1);
      this.publishQueue();
    }
    return { ...ev, clientId: matched!.id };
  }

  // ---------------------------------------------------------------- asks (HTML forms, booldeck, screen fallback)

  private syncAsks(): void {
    const pending: PendingOmpAsk | undefined = this.follower
      ? [...this.follower.pendingAsks.values()].find((a) => !this.dismissedAskCalls.has(a.callId))
      : undefined;
    if (pending) {
      const key = `html:${pending.callId}`;
      if (this.ask?.key === key) return;
      const parsed = parseOmpAskHtml(pending.html, pending.intent || "omp asks");
      if (parsed) {
        this.closeAsk();
        const id = `omp-ask-${++this.askSeq}`;
        this.ask = { id, key, source: "html", callId: pending.callId, questions: parsed.questions };
        const askEv: Ask = { id, kind: "questions", title: parsed.title, questions: parsed.questions };
        this.emit({ type: "ask", ask: askEv });
        return;
      }
    } else if (this.ask?.source === "html") {
      this.closeAsk();
    }

    if (this.status === "blocked" && !this.ask) {
      this.watchAsk();
    } else if (this.status !== "blocked" && this.ask?.source === "screen") {
      this.closeAsk();
    }
  }

  private watchAsk(): void {
    if (this.askTimer || this.disposed) return;
    void this.pollScreenAsk();
    this.askTimer = setInterval(() => void this.pollScreenAsk(), ASK_MS());
    this.askTimer.unref?.();
  }

  private stopAskWatch(): void {
    clearInterval(this.askTimer ?? undefined);
    this.askTimer = null;
  }

  private closeAsk(): void {
    this.stopAskWatch();
    if (!this.ask) return;
    const id = this.ask.id;
    this.ask = null;
    this.emit({ type: "ask_closed", id });
  }

  private async pollScreenAsk(): Promise<void> {
    if (this.disposed || this.answering || this.status !== "blocked") {
      this.stopAskWatch();
      return;
    }
    if (this.ask?.source === "html") return;
    const scr = await this.screenText();
    if (!scr || this.disposed || this.status !== "blocked") return;
    const prompt = readOmpPrompt(scr);
    if (!prompt) {
      if (this.ask?.source === "screen") this.closeAsk();
      return;
    }
    const key = ompPromptKey(prompt);
    if (this.ask?.key === key) return;
    this.closeAsk();
    const id = `omp-ask-${++this.askSeq}`;
    this.ask = { id, key, source: "screen", screenPrompt: prompt };
    const askEv: Ask = prompt.kind === "select"
      ? { id, kind: "select", title: prompt.title, options: prompt.options }
      : prompt.kind === "confirm"
        ? { id, kind: "confirm", title: prompt.title, ...(prompt.message ? { message: prompt.message } : {}) }
        : { id, kind: "input", title: prompt.title, ...(prompt.message ? { message: prompt.message } : {}) };
    this.emit({ type: "ask", ask: askEv });
  }

  answer(askId: string, answer: AskAnswer): void {
    const active = this.ask;
    if (!active || active.id !== askId) return;
    this.ask = null;
    this.stopAskWatch();
    void this.dispatchAnswer(active, answer);
  }

  private async dispatchAnswer(active: ActiveAsk, answer: AskAnswer): Promise<void> {
    this.answering = true;
    try {
      if ("cancelled" in answer && answer.cancelled) {
        if (active.callId) this.dismissedAskCalls.add(active.callId);
        await this.hc(["keys", "--json", this.opts.terminal, "Escape"], 4000);
        return;
      }

      if (active.source === "screen" && active.screenPrompt) {
        const sp = active.screenPrompt;
        if (sp.kind === "confirm" && "confirmed" in answer) {
          await this.hc(["keys", "--json", this.opts.terminal, answer.confirmed ? "y" : "n", "Enter"], 4000);
        } else if (sp.kind === "select" && "value" in answer) {
          const idx = sp.options.indexOf(answer.value);
          if (idx >= 0) {
            const delta = idx - sp.selected;
            const keys: string[] = [];
            for (let i = 0; i < Math.abs(delta); i++) keys.push(delta > 0 ? "Down" : "Up");
            keys.push("Enter");
            await this.hc(["keys", "--json", this.opts.terminal, ...keys], 4000);
          }
        } else if (sp.kind === "input" && "value" in answer) {
          await this.hc(["send", "--json", "--force", this.opts.terminal, answer.value], 5000);
        }
        return;
      }

      if (active.source === "html" && active.questions && "answers" in answer) {
        if (active.callId) this.dismissedAskCalls.add(active.callId);
        const { data, notes } = resolveOmpAskPayload(active.questions, answer.answers, answer.notes);
        const isDeck = active.questions.length === 1 && active.questions[0]?.inputType === "booldeck";
        if (isDeck && active.questions[0]?.booldeck) {
          for (const card of active.questions[0].booldeck.cards) {
            const verdict = data[card.name];
            const note = notes[card.name];
            if (note) {
              await this.hc(["keys", "--json", this.opts.terminal, "n"], 3000);
              await this.hc(["send", "--json", "--force", this.opts.terminal, note], 4000);
            }
            if (verdict === true) await this.hc(["keys", "--json", this.opts.terminal, "Right"], 3000);
            else if (verdict === false) await this.hc(["keys", "--json", this.opts.terminal, "Left"], 3000);
            else await this.hc(["keys", "--json", this.opts.terminal, "Down"], 3000);
          }
          await this.hc(["keys", "--json", this.opts.terminal, "Enter"], 3000);
        } else {
          for (const q of active.questions) {
            const val = data[q.id];
            if (q.options.length) {
              const targetVals = Array.isArray(val) ? val.map(String) : [String(val ?? "")];
              if (q.multiSelect) {
                for (let i = 0; i < q.options.length; i++) {
                  const opt = q.options[i]!;
                  const shouldPick = targetVals.includes(opt.value ?? opt.label) || targetVals.includes(opt.label);
                  if (shouldPick) await this.hc(["keys", "--json", this.opts.terminal, "Space"], 3000);
                  if (i < q.options.length - 1) await this.hc(["keys", "--json", this.opts.terminal, "Down"], 3000);
                }
                await this.hc(["keys", "--json", this.opts.terminal, "Tab"], 3000);
              } else {
                const idx = q.options.findIndex((o) => (o.value ?? o.label) === targetVals[0] || o.label === targetVals[0]);
                if (idx >= 0) {
                  for (let i = 0; i < idx; i++) await this.hc(["keys", "--json", this.opts.terminal, "Down"], 2000);
                  await this.hc(["keys", "--json", this.opts.terminal, "Enter"], 3000);
                } else if (targetVals[0]) {
                  for (let i = 0; i < q.options.length; i++) await this.hc(["keys", "--json", this.opts.terminal, "Down"], 2000);
                  await this.hc(["send", "--json", "--force", this.opts.terminal, targetVals[0]], 4000);
                }
              }
            } else if (val !== undefined && val !== null) {
              await this.hc(["send", "--json", "--force", this.opts.terminal, String(val)], 4000);
            }
          }
          await this.hc(["keys", "--json", this.opts.terminal, "Enter"], 3000);
        }
      }
    } catch (e) {
      this.log(`answer dispatch failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      this.answering = false;
    }
  }

  // ---------------------------------------------------------------- lifecycle

  async start(session: string | null, host: AdapterHost): Promise<StartInfo> {
    this.host = host;
    this.started = false;
    this.watch();
    await Promise.race([
      this.snapshotPromise,
      new Promise<void>((r) => {
        const t = setTimeout(r, 2500);
        t.unref?.();
      }),
    ]);
    if (!this.live) throw new AgentError(`Terminal ${this.opts.terminal} has ended.`, true);

    this.probeVersion(host);
    const [screen] = await Promise.all([
      this.screenText().catch(() => null),
      this.refreshCatalog(true).catch(() => {}),
    ]);
    if (screen) this.footerInfo = readOmpFooter(screen);

    await this.checkSession();
    if (!this.file && session && existsSync(session)) {
      this.file = session;
      this.emit({ type: "session", file: session });
    }

    const hasHistory = Boolean(this.file && existsSync(this.file));
    if (!hasHistory) {
      this.emitFooterModelFallback();
      this.syncUsage(undefined, false);
    }
    this.awaitingHistory = Boolean(session) || hasHistory;

    this.tailTimer = setInterval(() => this.tail(), TAIL_MS());
    this.tailTimer.unref?.();
    this.sessionTimer = setInterval(() => void this.checkSession(), SESSION_MS());
    this.sessionTimer.unref?.();

    const streaming = this.status === "working" || this.status === "blocked";
    if (streaming) {
      this.running = true;
      this.startWorkWatch();
    }
    this.started = true;
    if (this.status === "blocked") this.watchAsk();
    return { streaming, hasHistory };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    clearInterval(this.tailTimer ?? undefined);
    clearInterval(this.sessionTimer ?? undefined);
    clearInterval(this.workTimer ?? undefined);
    clearInterval(this.askTimer ?? undefined);
    clearTimeout(this.eventsRetry ?? undefined);
    this.clearSendNowSettleTimer();
    for (const t of this.commandReportTimers) clearTimeout(t);
    this.commandReportTimers.clear();
    this.tailTimer = null;
    this.sessionTimer = null;
    this.workTimer = null;
    this.askTimer = null;
    this.eventsRetry = null;
    try { this.events?.kill("SIGTERM"); } catch {}
    this.events = null;
  }

  kill(): void {
    this.disposed = true;
    try { this.events?.kill("SIGKILL"); } catch {}
  }

  // ---------------------------------------------------------------- history

  async history(): Promise<NormalizedEvent[]> {
    this.awaitingHistory = false;
    if (!this.file || !existsSync(this.file)) {
      this.follower = new OmpSessionFollower({ lookupModel: this.lookupModel, classifyBilling: this.classifyBilling });
      if (this.footerInfo?.contextWindow) this.follower.setContextWindow(this.footerInfo.contextWindow);
      this.offset = 0;
      resetTailCursor(this.tailCursor);
      this.emitFooterModelFallback();
      this.syncUsage(undefined, false);
      return [];
    }

    this.tailGuard.reset();
    resetTailCursor(this.tailCursor);
    const { records, next } = this.readEntries(0, this.file, this.tailCursor);
    const { header, branch, leafId } = activeBranchEntries(records);
    const past = new OmpSessionFollower({ history: true, lookupModel: this.lookupModel, classifyBilling: this.classifyBilling });
    if (this.footerInfo?.contextWindow) past.setContextWindow(this.footerInfo.contextWindow);

    const out: NormalizedEvent[] = [];
    const stateEvents = new Map<string, NormalizedEvent>();
    const collect = (evs: NormalizedEvent[]) => {
      for (const ev of evs) {
        if (ev.type === "model" || ev.type === "thinking" || ev.type === "session") {
          // Merge session fields (id + name) rather than overwriting one with the other
          if (ev.type === "session") {
            const prev = stateEvents.get("session");
            if (prev && prev.type === "session") {
              stateEvents.set("session", {
                type: "session",
                ...(prev.id !== undefined ? { id: prev.id } : {}),
                ...(prev.file !== undefined ? { file: prev.file } : {}),
                ...(prev.name !== undefined ? { name: prev.name } : {}),
                ...(ev.id !== undefined ? { id: ev.id } : {}),
                ...(ev.file !== undefined ? { file: ev.file } : {}),
                ...(ev.name !== undefined ? { name: ev.name } : {}),
              });
              continue;
            }
          }
          stateEvents.set(ev.type, ev);
        } else {
          out.push(ev);
        }
      }
    };

    for (const r of records) {
      if (r && typeof r === "object" && (r.type === "title" || r.type === "title_change")) {
        collect(past.feed(r as Record<string, unknown>));
      }
    }
    if (header) collect(past.feed(header as Record<string, unknown>));
    for (const e of branch) collect(past.feed(e as Record<string, unknown>));

    // Adopt live follower BEFORE emitting model/session state so billing status & usage
    // already reflect prior API spend and non-API turn counts from the replayed history.
    const live = new OmpSessionFollower({ lookupModel: this.lookupModel, classifyBilling: this.classifyBilling });
    live.adoptFrom(past);
    live.lastId = leafId;
    this.follower = live;
    this.offset = next;

    // Chat.loadHistory() only consumes timeline items — emit model/thinking/session directly!
    for (const ev of stateEvents.values()) this.emit(ev);
    if (!stateEvents.has("model") || !stateEvents.has("thinking")) {
      this.emitFooterModelFallback();
    }
    this.syncUsage(undefined, false);

    const tps = live.tokensPerSecond ?? this.footerInfo?.tps ?? null;
    const tpsText = tps !== null && tps > 0 ? `${tps.toFixed(1)} tok/s` : null;
    if (tpsText !== this.lastTpsStatus) {
      this.lastTpsStatus = tpsText;
      this.emit({ type: "status", key: "omp:tps", text: tpsText });
    }

    this.syncAsks();
    const bg = this.subagents.snapshot(live.trackedTasks);
    if (bg.changed) this.emit({ type: "background", background: bg.background });
    return out;
  }

  // ---------------------------------------------------------------- turns & queue

  async prompt(p: {
    id: string;
    text: string;
    images: ImageBlock[];
    audio?: string[];
    mode: PromptMode;
    busy: boolean;
    noBang?: boolean;
  }): Promise<{ disposition: Disposition }> {
    if (!this.live) throw new AgentError("omp's terminal has ended.", true);
    if (this.forking) throw new AgentError(forkingNow("omp"));
    if (!this.ompRuns()) throw new AgentError("omp isn't running in its terminal. Start it there (Ctrl+Shift+J flips to it).");
    if (this.ask || this.status === "blocked") throw new AgentError(this.ask ? ASKING_CARD : ASKING);

    const trimmed = p.text.trim();
    const bang = !p.noBang && !/[\r\n]/.test(trimmed) && trimmed.length <= 4000
      ? /^(!!?)\s*([^\s=!].*)$/.exec(trimmed)
      : null;
    if (bang && (this.running || this.status === "working")) throw new AgentError(BUSY);
    const isCommand = Boolean(bang) || /^\/\S/.test(trimmed);
    if (isCommand && p.images.length) {
      throw new AgentError("Images go with a message, not a command: send them on their own or with words.");
    }
    if (p.images.length && !this.opts.sentDir) throw new AgentError(NO_IMAGES);

    const files = p.images.length ? saveImages(this.opts.sentDir!, p.images) : [];
    const mentions = files.map((fp) => (/\s/.test(fp) ? `@"${fp}"` : `@${fp}`)).join(" ");
    const sendText = bang
      ? `${bang[1]}${bang[2]!.trim()}`
      : files.length
        ? (trimmed ? `${mentions}\n${p.text}` : `${mentions} `)
        : p.text;

    const beforeOffset = this.offset;
    const beforeScr = isCommand && trimmed.startsWith("/")
      ? await this.screenText().catch(() => null)
      : null;

    const sentEntry = { id: p.id, text: p.text, at: Date.now() };
    if (!isCommand) this.sent.push(sentEntry);
    const display = trimmed || (p.images.length === 1 ? "[1 image]" : `[${p.images.length} images]`);
    const queuedEntry = (this.running || p.busy) && !isCommand
      ? { id: p.id, text: display, raw: p.text, sendText }
      : null;
    if (queuedEntry) {
      this.queued.push(queuedEntry);
      this.publishQueue();
    }

    const r = await this.hc(["send", "--json", this.opts.terminal, sendText], 20_000);
    if (r.code !== 0) {
      this.sent = this.sent.filter((x) => x !== sentEntry);
      if (queuedEntry) {
        this.queued = this.queued.filter((q) => q.id !== queuedEntry.id);
        this.publishQueue();
      }
      throw new AgentError(sendError(r.stdout || r.stderr) || `Couldn't type into omp's terminal (hc exit ${r.code}).`);
    }
    if (isCommand) {
      // Refresh footer/extension snapshot shortly after in-place toggles (/advisor, /fast, /plan, /slow…)
      // and capture any `omp.report` box or TUI status/warning notice directly into Chat View.
      if (trimmed.startsWith("/")) {
        this.captureCommandOutput(trimmed, beforeScr, beforeOffset);
      } else {
        const t = setTimeout(() => {
          this.commandReportTimers.delete(t);
          if (!this.disposed) void this.checkSession();
        }, 450);
        t.unref?.();
        this.commandReportTimers.add(t);
      }
      return { disposition: "handled" };
    }
    return { disposition: this.running || p.busy ? "queued" : "started" };
  }

  private emitModes(screenModes: string[] = this.footerInfo?.modes ?? []): void {
    const modeText = formatModeStatus(this.lastSnapModes, screenModes, this.advisorPill);
    if (modeText !== this.lastModeStatus) {
      this.lastModeStatus = modeText;
      this.emit({ type: "status", key: "omp:modes", text: modeText });
    }
  }

  private syncAdvisorFromText(title: string | null, text: string): void {
    const isAdvisorReport = Boolean(title && /^advisor status/i.test(title));
    let next: string | null | undefined;
    if (
      /\badvisor\s+setting(?:\s+is)?\s+enabled,\s+but\s+no\s+model\s+is\s+assigned\b/i.test(text) ||
      (isAdvisorReport && (/\bno model\b/i.test(text) || /\bis unavailable\b/i.test(text)))
    ) {
      next = "ADVISOR (no model)";
    } else if (
      /\badvisor\s+enabled\.?(?:\s|$)/i.test(text) ||
      (isAdvisorReport && /\[running\]/i.test(text))
    ) {
      next = "ADVISOR";
    } else if (/\badvisor(?:\s+is)?\s+disabled\.?(?:\s|$)/i.test(text)) {
      next = null;
    }
    if (next !== undefined && next !== this.advisorPill) {
      this.advisorPill = next;
      this.emitModes();
    }
  }

  /** Polls omp's TUI screen briefly after a slash command to surface any `omp.report` panel or TUI status/warning notice inline in Chat View. */
  private captureCommandOutput(command: string, beforeScr: string | null, beforeOffset: number): void {
    const beforeRep = beforeScr ? readOmpCommandReport(beforeScr) : null;
    const beforeRepSig = beforeRep ? `${beforeRep.title}\n${beforeRep.body}` : null;
    const delays = [260, 750, 1400];
    let emitted = false;
    for (const ms of delays) {
      const t = setTimeout(() => {
        this.commandReportTimers.delete(t);
        if (this.disposed || !this.live || emitted) return;
        void (async () => {
          await this.checkSession();
          if (emitted || this.disposed || !this.live) return;
          const scr = await this.screenText();
          if (!scr || emitted || this.disposed) return;

          const report = readOmpCommandReport(scr);
          if (report && `${report.title}\n${report.body}` !== beforeRepSig) {
            emitted = true;
            this.emit({
              type: "custom",
              customType: report.title,
              text: formatOmpReportMarkdown(report.body),
            });
            this.syncAdvisorFromText(report.title, report.body);
            if (!this.running && this.status !== "working" && this.live) {
              await this.hc(["keys", "--json", this.opts.terminal, "Escape"], 3000).catch(() => {});
            }
            return;
          }

          // For idle in-place commands that write no JSONL turn, surface newly printed TUI status/warning lines.
          if (this.running || this.status === "working" || this.offset > beforeOffset) return;
          const fb = readOmpCommandFeedback(beforeScr, scr, command);
          if (!fb) return;
          emitted = true;
          this.emit({ type: "notice", level: fb.level, source: "notify", text: fb.text });
          this.syncAdvisorFromText(null, fb.text);
        })();
      }, ms);
      t.unref?.();
      this.commandReportTimers.add(t);
    }
  }

  canSendQueuedNow(): boolean {
    return this.queued.length > 0 && this.running && this.live;
  }

  async sendQueuedNow(): Promise<boolean> {
    if (!this.queued.length || !this.live) return false;
    this.sendingNow = true;
    this.sendNowCancelled = false;
    try {
      await this.hc(["interrupt", this.opts.terminal], 4000);
      this.clearSendNowSettleTimer();
      this.sendNowSettleTimer = setTimeout(() => {
        this.sendingNow = false;
        if (this.suppressedSettle) {
          this.suppressedSettle = false;
          this.settle();
        }
      }, 2500);
      this.sendNowSettleTimer.unref?.();
      return !this.sendNowCancelled;
    } catch {
      this.sendingNow = false;
      return false;
    }
  }

  async clearQueue(): Promise<string[]> {
    const out = this.queued.map((q) => q.text);
    this.clearQueued();
    return out;
  }

  abort(): void {
    this.clearQueued();
    void this.hc(["interrupt", this.opts.terminal], 4000);
  }

  // ---------------------------------------------------------------- background / subagents / btw

  backgroundDetail(id: string): BackgroundDetail | null {
    return this.subagents.detail(id, this.follower?.trackedTasks ?? new Map());
  }

  backgroundStop(id: string): boolean {
    if (!this.live || !this.subagents.isStoppable(id)) return false;
    void this.hc(["send", "--json", "--force", this.opts.terminal, `/herdr-chat-cancel-job ${id}`], 4000);
    return true;
  }

  btwContext(): BtwContext {
    return {
      provider: "omp",
      command: this.opts.command || "omp",
      cwd: this.opts.cwd,
      sessionFile: this.file,
      sessionId: this.sessionId,
      configDir: this.agentDir,
      model: this.modelNow ? `${this.modelNow.provider}/${this.modelNow.id}` : null,
      thinking: this.thinkingNow,
      terminalView: true,
    };
  }

  // ---------------------------------------------------------------- queries & settings

  private async refreshCatalog(force = false): Promise<void> {
    const now = Date.now();
    if (!force && this.catalogModels.length && now - this.catalogAt < CATALOG_TTL_MS) return;
    const loaded = this.opts.loadCatalog
      ? await this.opts.loadCatalog()
      : await probeOmpCatalog(this.opts.command || "omp", this.opts.cwd);
    if (loaded.models.length) this.catalogModels = loaded.models;
    if (loaded.commands.length) this.catalogCommands = loaded.commands;
    this.catalogAt = Date.now();
  }

  async listModels(): Promise<AgentModel[]> {
    await this.refreshCatalog(false);
    this.ensureAuthMetadata();
    return this.catalogModels.map((m) => ({
      ...toAgentModel(m),
      billing: this.classifyBilling(m.provider),
    }));
  }

  async commands(): Promise<AgentCommand[]> {
    return this.catalogCommands;
  }

  async usage(): Promise<UsageInfo> {
    return this.usageNow;
  }

  tuiCommand(session: string): string[] {
    return [this.opts.command || "omp", "--session", session];
  }

  async setModel(provider: string, id: string): Promise<void> {
    if (!this.live) throw new AgentError("omp's terminal has ended.", true);
    if (this.running) throw new AgentError(BUSY);
    const target = provider ? `${provider}/${id}` : id;
    const r = await this.hc(["send", "--json", this.opts.terminal, `/model ${target}`], 6000);
    if (r.code !== 0) throw new AgentError(sendError(r.stdout || r.stderr) || "Couldn't change model.");
    const cat = this.lookupModel(provider, id);
    if (cat) {
      this.emit({ type: "model", model: toModelInfo(cat) });
    } else {
      this.emit({
        type: "model",
        model: { provider, id, name: formatOmpModelName(id), reasoning: true, contextWindow: null, input: ["text", "image"] },
      });
    }
  }

  async setThinking(level: string): Promise<void> {
    if (!this.live) throw new AgentError("omp's terminal has ended.", true);
    if (this.running) throw new AgentError(BUSY);
    const r = await this.hc(["send", "--json", this.opts.terminal, `/effort ${level}`], 6000);
    if (r.code !== 0) throw new AgentError(sendError(r.stdout || r.stderr) || "Couldn't change effort level.");
    this.emit({ type: "thinking", level });
  }

  async setPermissionMode(_mode: string): Promise<void> {
    throw new AgentError("omp does not use permission modes.");
  }

  async compact(instructions?: string): Promise<void> {
    if (!this.live) throw new AgentError("omp's terminal has ended.", true);
    if (this.running) throw new AgentError(BUSY);
    const cmd = instructions?.trim() ? `/compact ${instructions.trim()}` : "/compact";
    const r = await this.hc(["send", "--json", this.opts.terminal, cmd], 6000);
    if (r.code !== 0) throw new AgentError(sendError(r.stdout || r.stderr) || "Couldn't compact session.");
  }

  async newSession(): Promise<void> {
    if (!this.live) throw new AgentError("omp's terminal has ended.", true);
    if (this.running) throw new AgentError(BUSY);
    const r = await this.hc(["send", "--json", this.opts.terminal, "/new"], 6000);
    if (r.code !== 0) throw new AgentError(sendError(r.stdout || r.stderr) || "Couldn't start new session.");
  }

  async switchSession(_path: string): Promise<void> {
    throw new AgentError("Switch sessions from omp's /resume picker in the terminal (Ctrl+Shift+J).");
  }

  async setName(name: string): Promise<void> {
    if (!this.live) throw new AgentError("omp's terminal has ended.", true);
    if (this.running) throw new AgentError(BUSY);
    const r = await this.hc(["send", "--json", this.opts.terminal, `/rename ${name.trim()}`], 6000);
    if (r.code !== 0) throw new AgentError(sendError(r.stdout || r.stderr) || "Couldn't rename session.");
    this.emit({ type: "session", name: name.trim() });
  }

  // ---------------------------------------------------------------- fork

  async forkPoints(): Promise<ForkPoint[]> {
    if (!this.file || !existsSync(this.file)) return [];
    const { records } = this.readEntries(0, this.file);
    const { branch } = activeBranchEntries(records);
    const out: ForkPoint[] = [];
    for (const e of branch) {
      if (!isPlainObject(e) || e.type !== "message" || !isPlainObject(e.message)) continue;
      if (e.message.role !== "user" || typeof e.id !== "string") continue;
      const text = contentText(e.message.content).trim();
      if (!text || isSystemEnvelope(text)) continue;
      out.push({ id: e.id, text });
    }
    return out;
  }

  async fork(point: string): Promise<{ text: string }> {
    refuseFork({
      agent: "omp",
      live: this.live,
      runs: this.ompRuns(),
      forking: this.forking,
      status: this.running ? "working" : this.ask ? "blocked" : this.status,
      asking: this.ask ? ASKING_CARD : ASKING,
    });
    if (this.extVersion < 1) {
      throw new AgentError("Fork from Chat View requires the herdr-chat-omp extension. Re-run herdr-chat install and restart omp.");
    }
    const pts = await this.forkPoints();
    const target = pts.find((p) => p.id === point);
    if (!target) throw new AgentError("That message is no longer in this session.");

    const scr = await this.screenText();
    refuseInput("omp", scr && ompHasOverlay(scr) ? null : scr ? ompComposerDraft(scr) : "");

    this.forking = true;
    try {
      const r = await this.hc(["send", "--json", this.opts.terminal, `/herdr-chat-fork ${point}`], 6000);
      if (r.code !== 0) throw new AgentError(sendError(r.stdout || r.stderr) || "Fork command failed.");
      await new Promise<void>((res) => {
        const t = setTimeout(res, 600);
        t.unref?.();
      });
      await this.checkSession();
      this.awaitingHistory = true;
      this.emit({ type: "session", id: this.sessionId, file: this.file, reload: true });
      return { text: target.text };
    } finally {
      this.forking = false;
    }
  }

  // ---------------------------------------------------------------- hc helper

  private hc(args: string[], timeoutMs = 5000): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      execFile(this.opts.hc, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
        const code = err && typeof err === "object" && "code" in err && typeof err.code === "number" ? err.code : err ? 1 : 0;
        resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      });
    });
  }
}
