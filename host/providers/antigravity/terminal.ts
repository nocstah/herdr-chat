// Antigravity CLI (`agy`) as the person's own TUI in a Herdr terminal, shown as
// a chat: the terminal view (Ctrl+Shift+J flips an Antigravity terminal to it
// and back), as providers/claude/terminal.ts and providers/codex/terminal.ts do.
// Nothing here runs `agy`. The TUI stays the single owner of its conversation,
// so the chat and the terminal show the same agent and a flip changes nothing:
//
// - the terminal: `hc events --terminal <t>` gives its agent status (the run
//   starts and settles with it), its foreground process and its end;
// - the conversation: the lock (`presence/<id>.lock`) or conversation DB
//   (`conversations/<id>.db`) the `agy` process holds open (bind.ts), checked
//   every 1.5 s so /new, /clear or /resume in the terminal moves the chat along;
// - the timeline: `brain/<id>/.system_generated/logs/transcript.jsonl` as it
//   grows (items.ts), with decoded tool args, edit diffs, thinking and usage;
// - sending: `hc send` (paste and Enter, as the person would); stopping:
//   `hc interrupt`;
// - dialogs: while blocked, its screen is read (screen.ts) and answered via
//   `hc keys` / `hc send --force`;
// - pickers: model (`agy models`, `/model <id>`), effort (`/effort <level>`),
//   and permission mode (`Shift+Tab` verified against the status bar).
import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { homedir } from "node:os";
import { bindConversation, isAgyTui, LINUX_IO } from "./bind.ts";
import type { AgyBindIO, AgyBinding } from "./bind.ts";
import { AgyTranscriptFollower, extractUserText, modelInfoOf } from "./items.ts";
import { agyConversationDbPath, readAgyDbSpecialSteps, warningFromDbErrorRecord } from "./db.ts";
import { commandAnswer, EFFORT_ORDER, findModelGroup, newLines, parseModelLabel, parseModelsOutput, startingState } from "./models.ts";
import type { AgyModelGroup } from "./models.ts";
import { agyAtIdlePrompt, agyAtPrompt, agyComposerDraft, agyComposerHasDraft, agyHasOverlay, agyMovesTo, agyPromptKey, extractAgyShellOutput, parseAgyPermissionBody, readAgyArtifactReview, readAgyBackgroundTasks, readAgyFeedbackSurvey, readAgyInterrupted, readAgyPrompt, readAgyQuotaWarning, readAgyRewindList, readAgyRunningCommand, readAgyScreenSteps, readAgyScreenSwarm, readAgySendNowKey, readAgyStatusBar, readAgySubagentCount, readAgyWorkingStatus } from "./screen.ts";
import type { AgyMode, AgyPrompt, AgyRow, AgyScreenBackground, AgyScreenSwarm } from "./screen.ts";
import { AgyArtifactTracker, formatArtifactReviewSubmission } from "./artifacts.ts";
import type { ArtifactEntry, ArtifactReviewRequest } from "./artifacts.ts";
import { AgyBtwManager, parseBtwCommand } from "./btw.ts";
import type { BtwRunner, BtwThread } from "./btw.ts";
import { AgyBackgroundTracker } from "./background.ts";
import { isSystemEnvelope } from "../../envelopes.ts";
import { createTailCursor, readJsonlFrom, resetTailCursor, TailGuard, type JsonlTailCursor } from "../../jsonl.ts";
import { makeJsonlLazyImage } from "../../image-cache.ts";
import { sendAgyBang } from "./bang.ts";
import {
  applyScreenSwarmOverlay,
  buildSwarmActionPrompt,
  materializeSwarmFrames,
  parseSwarmAction,
  readSwarmMemberTranscript,
  readSwarmSnapshot,
} from "./swarm.ts";
import type { SwarmActionRequest, SwarmMemberTranscript, SwarmSnapshot } from "./swarm.ts";
import { ANTIGRAVITY_TOOLS } from "./tools.ts";
import { API_CATALOG_BY_VENDOR, hasSavedApiKey, parseAgySettingsProvider, resolveAntigravityBilling } from "../billing.ts";
import { firstLine } from "../../tools.ts";
import { imageLines, pruneImages, saveImages, withImageLines } from "../sent-images.ts";
import { waitForPrompt } from "../prompt-wait.ts";
import { forkFailed, forkingNow, refuseFork, refuseInput, sameRow, stepToRow, typeUntil } from "../terminal-fork.ts";
import type { RewindList } from "../terminal-fork.ts";
import type { PromptWait } from "../prompt-wait.ts";
import { AgentError } from "../types.ts";
import type {
  AdapterHost, AdapterOptions, AgentCommand, AgentModel, Ask, AskAnswer, BackgroundDetail, BillingInfo, Capabilities, Disposition, ForkPoint, ForkToTabPlan, ImageBlock,
  NormalizedEvent, PermissionChoice, PermissionMode, PromptMode, ProviderAdapter, QuotaWarning, SessionSource, StartInfo, UsageInfo,
} from "../types.ts";

type Rec = Record<string, any>;
type Fg = { pid: number; name: string | null; argv: string[] };

const num = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
const TAIL_MS = () => num(process.env.HERDR_CHAT_TAIL_MS, 150);
const SESSION_MS = () => num(process.env.HERDR_CHAT_SESSION_MS, 1500);
const ASK_MS = () => num(process.env.HERDR_CHAT_ASK_MS, 500);
const WORK_STATUS_MS = () => num(process.env.HERDR_CHAT_WORK_STATUS_MS, 500);
const BANG_POLL_MS = () => num(process.env.HERDR_CHAT_BANG_POLL_MS, 300);
const BANG_SLOW_MS = () => Math.max(BANG_POLL_MS(), Math.round(BANG_POLL_MS() * 2.2));
const BANG_FAST_WINDOW_MS = 4_000;
const BANG_SETTLE_ACTIVE_MS = () => Math.max(60, Math.round(BANG_POLL_MS() * 1.5));
const BANG_SETTLE_OUTPUT_MS = () => Math.max(90, Math.round(BANG_POLL_MS() * 2.5));
const BANG_SETTLE_QUIET_MS = () => Math.max(180, Math.round(BANG_POLL_MS() * 7));
const BANG_MAX_MS = 120_000;
const BANG_DEDUP_TTL_MS = 60_000;
const ASK_SETTLE_MS = 700;
const SENT_TTL_MS = 10 * 60_000;
const SEND_VERIFY_MS = () => num(process.env.HERDR_CHAT_SEND_VERIFY_MS, 4500);
const MODELS_TTL_MS = 60_000;
const AGENT_APPS = new Set(["antigravity", "agy"]);
const COMPACT_WS = /\s+/g;
const TRUNCATED_RE = /<truncated \d+ bytes>/;
const FULL_WAIT_MS = 1500;

/** Sibling `transcript_full.jsonl` written beside Antigravity's compact `transcript.jsonl`, or null. */
export function fullTranscriptPath(path: string): string | null {
  const next = path.replace(/([/\\])transcript\.jsonl$/, "$1transcript_full.jsonl");
  return next !== path ? next : null;
}

/** Whether a compact transcript record had one or more fields truncated into `transcript_full.jsonl`. */
function isTruncatedRecord(r: Rec): boolean {
  if (Array.isArray(r.truncated_fields) && r.truncated_fields.length > 0) return true;
  if (typeof r.content === "string" && TRUNCATED_RE.test(r.content)) return true;
  if (typeof r.thinking === "string" && TRUNCATED_RE.test(r.thinking)) return true;
  if (Array.isArray(r.tool_calls)) {
    for (const tc of r.tool_calls) {
      const args = tc && typeof tc === "object" ? (tc as Rec).args : null;
      if (!args || typeof args !== "object") continue;
      for (const v of Object.values(args as Rec)) {
        if (typeof v === "string" && TRUNCATED_RE.test(v)) return true;
      }
    }
  }
  return false;
}

const stepOf = (r: Rec): number | null => (typeof r.step_index === "number" && Number.isFinite(r.step_index) ? r.step_index : null);

/**
 * Records with what a /rewind in place dropped taken out: Antigravity writes the steps from the message it went
 * back to again, after the ones it had (CLI 1.5.27 leaves those in `transcript.jsonl`), so a message at a step
 * already written drops every record from that step on.
 */
export function withoutRewound(records: Rec[]): Rec[] {
  let out: Rec[] = [];
  let top = -1;
  for (const r of records) {
    const step = stepOf(r);
    if (step !== null && r.type === "USER_INPUT" && step <= top) {
      out = out.filter((x) => (stepOf(x) ?? -1) < step);
      top = step;
    }
    out.push(r);
    if (step !== null && step > top) top = step;
  }
  return out;
}

const AGY_RASTER_MIMES = new Set(["image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp"]);

/** Replaces inline base64 payloads inside Antigravity `r.media[]` with byte-range `LazyImage` pointers. */
function slimAgyRecord(r: Rec, file: string, start: number, end: number): Rec {
  if (!r || typeof r !== "object" || !Array.isArray(r.media)) return r;
  for (let i = 0; i < r.media.length; i++) {
    const item = r.media[i];
    if (!item || typeof item !== "object" || typeof item.data !== "string" || !item.data.length) continue;
    const rawMime = typeof item.mime_type === "string"
      ? item.mime_type.trim().toLowerCase()
      : typeof item.mimeType === "string"
        ? item.mimeType.trim().toLowerCase()
        : "";
    if (!AGY_RASTER_MIMES.has(rawMime)) continue;
    const mimeType = rawMime === "image/jpg" ? "image/jpeg" : rawMime;
    item.lazy = makeJsonlLazyImage({
      file,
      start,
      end,
      mimeType,
      base64: item.data,
      extractBase64: (p) => {
        const d = p?.media?.[i]?.data;
        return typeof d === "string" ? d : null;
      },
    });
    delete item.data;
  }
  return r;
}

/** A transcript's records (one cut short in it read from `transcript_full.jsonl`), what a rewind dropped left out. */
function transcriptRecords(file: string): Rec[] {
  const parseFile = (p: string): Rec[] => {
    const out: Rec[] = [];
    try {
      readJsonlFrom(p, { from: 0, completeOnly: false }, ({ line, start, end }) => {
        if (!line.trim()) return;
        try {
          const r = JSON.parse(line);
          if (r && typeof r === "object" && !Array.isArray(r)) out.push(slimAgyRecord(r, p, start, end));
        } catch {}
      });
    } catch {}
    return out;
  };
  const records = parseFile(file);
  const full = fullTranscriptPath(file);
  const wanted = new Set<number>();
  for (const r of records) {
    const step = stepOf(r);
    if (step !== null && isTruncatedRecord(r)) wanted.add(step);
  }
  if (full && wanted.size > 0) {
    const byStep = new Map<number, Rec>();
    try {
      readJsonlFrom(full, { from: 0, completeOnly: false }, ({ line, start, end }) => {
        if (!line.trim()) return;
        try {
          const r = JSON.parse(line);
          if (!r || typeof r !== "object" || Array.isArray(r)) return;
          const s = stepOf(r);
          if (s !== null && wanted.has(s)) byStep.set(s, slimAgyRecord(r, full, start, end));
        } catch {}
      });
    } catch {}
    for (let i = 0; i < records.length; i++) {
      const step = stepOf(records[i]!);
      if (step !== null && wanted.has(step)) records[i] = byStep.get(step) ?? records[i]!;
    }
  }
  return withoutRewound(records);
}

/** Another conversation's transcript beside this one (`brain/<id>/.system_generated/logs/transcript.jsonl`). */
function transcriptBeside(file: string, id: string): string | null {
  const logs = dirname(file);
  const sys = dirname(logs);
  if (basename(file) !== "transcript.jsonl" || basename(logs) !== "logs" || basename(sys) !== ".system_generated") return null;
  return join(dirname(dirname(sys)), id, ".system_generated", "logs", "transcript.jsonl");
}

/**
 * The steps a forked conversation holds from before it was forked. Antigravity's /fork copies them into the new
 * conversation's database but writes its `transcript.jsonl` only from the fork on; its parent's transcript has them
 * (the parent's parent's, for a fork of a fork), up to the last step copied (`parent_references`, kept up to date by a
 * /rewind in the copy). None for a conversation that isn't a fork.
 */
export function inheritedRecords(file: string, depth = 0): Rec[] {
  if (depth > 16) return [];
  const parent = readAgyDbSpecialSteps(agyConversationDbPath(file)).parent;
  const from = parent ? transcriptBeside(file, parent.id) : null;
  if (!parent || !from || from === file) return [];
  return withoutRewound([...inheritedRecords(from, depth + 1), ...transcriptRecords(from)]).filter((r) => (stepOf(r) ?? Infinity) <= parent.last);
}

/** A row of Antigravity's /rewind list as it shows a message: its words on one line, cut at 80 with "...". */
function agyRewindRow(text: string): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > 80 ? `${t.slice(0, 77)}...` : t;
}

/** The input /rewind filled is that message: the same words (wrapped anywhere), or the part of them it shows. */
function sameDraft(draft: string, text: string): boolean {
  const bare = (s: string) => s.replace(/\s+/g, "");
  const d = bare(draft);
  const t = bare(text);
  return d.length > 0 && (d === t || (d.length >= 24 && t.includes(d)));
}

const REWIND_MAX = 2000;

/** Shorten Antigravity's verbose always-allow prefix choice labels while preserving the full text as tooltip description. */
function formatAgyChoiceLabel(raw: string): { label: string; description?: string } {
  const compact = (prefix: string) => {
    const unquoted = prefix.trim().replace(/^(['"])(.*)\1$/, "$2").replace(/\s+/g, " ").trim();
    const short = unquoted.length > 34 ? `${unquoted.slice(0, 33).trimEnd()}…` : unquoted;
    return `'${short}'`;
  };
  const conv = /^Yes,\s+and\s+always\s+allow\s+in\s+this\s+conversation\s+for\s+commands\s+that\s+start\s+with\s+(.+)$/i.exec(raw);
  if (conv) return { label: `Always allow ${compact(conv[1]!)} (this chat)`, description: raw };
  const persist = /^Yes,\s+and\s+always\s+allow\s+for\s+commands\s+that\s+start\s+with\s+(.+?)(?:\s*\(([^)]+)\))?$/i.exec(raw);
  if (persist) {
    const scope = persist[2]?.trim() ? ` (${persist[2].trim()})` : "";
    return { label: `Always allow ${compact(persist[1]!)}${scope}`, description: raw };
  }
  return { label: raw };
}

const NOT_HERE = "Do that in Antigravity's terminal: Ctrl+Shift+J flips to it.";
const BUSY = "Antigravity is working: run the command when it's done, or in a new tab.";
const ASKING = "Antigravity is asking something in its terminal: answer it there first (Ctrl+Shift+J shows it), then send.";
const ASKING_CARD = "Antigravity is asking something: answer its card above the composer first, then send.";
const MENU_OPEN = "Antigravity has a menu open in its terminal: close it there first (Ctrl+Shift+J shows it), then send.";
const DROPPED_SEND = "Antigravity didn't receive the message in its terminal — saved above the composer to retry.";
const CHANGED = "Antigravity's dialog changed in the terminal: answer the new one.";
const NO_IMAGES = "Images can't be sent from here: paste them in Antigravity's terminal (Ctrl+Shift+J shows it).";

const MODES: PermissionMode[] = [
  { id: "default", label: "Manual", description: "Ask before editing files or running commands" },
  { id: "accept-edits", label: "Accept edits", description: "Auto-approve workspace edits; ask before commands" },
  { id: "auto", label: "Auto", description: "Auto-approve edits and safe commands in sandbox" },
  { id: "plan", label: "Plan", description: "Research and outline a plan before editing" },
];

const VIEW_COMMANDS: [string, string][] = [
  ["model", "Pick the model"],
  ["effort", "Set reasoning effort (low, medium, high, xhigh, max)"],
  ["plan", "Explore and draft an implementation plan"],
  ["clear", "Start a new conversation"],
  ["new", "Start a new conversation"],
  ["resume", "Resume another conversation (in the terminal)"],
  ["compact", "Compact the conversation"],
  ["config", "Settings (in the terminal)"],
  ["permissions", "Allow, ask and deny rules (in the terminal)"],
  ["diff", "Show changes, turns and commits (in the terminal)"],
  ["context", "Show context usage (in the terminal)"],
  ["mcp", "MCP servers (in the terminal)"],
  ["hooks", "Active hooks (in the terminal)"],
  ["plugin", "Plugins manager (in the terminal)"],
  ["agents", "Agents (in the terminal)"],
  ["artifact", "Review and approve artifacts"],
  ["btw", "Ask a quick side question"],
  ["goal", "Run autonomously until the goal is verified"],
  ["grill-me", "Clarify requirements before starting"],
  ["learn", "Capture corrections as rules or skills"],
  ["boost", "Run multi-agent deep reasoning"],
  ["swarm", "Launch or manage a parallel multi-agent swarm"],
  ["credits", "View remaining AI credits (in the terminal)"],
  ["help", "Antigravity's help (in the terminal)"],
  ["exit", "Quit Antigravity"],
];

function sendError(out: string): string {
  try {
    const e = JSON.parse(out.trim().split("\n").pop() ?? "")?.error;
    if (e?.kind === "blocked") return ASKING;
    if (typeof e?.message === "string") return e.message;
  } catch {}
  return out.trim();
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim();

/** A message's images named via sent-images.ts: shown as the message's images, without the marker lines. */
function withImages(ev: NormalizedEvent): NormalizedEvent {
  if (ev.type !== "user_message") return ev;
  const m = imageLines(ev.text);
  if (!m.images.length) return ev;
  const images = [...(ev.imageBlocks ?? []), ...m.images];
  return { ...ev, text: m.text, images: images.length, imageBlocks: images };
}

export type AntigravityTerminalOptions = AdapterOptions & {
  /** The terminal the TUI runs in (`t7`, as the host's core names it). */
  terminal: string;
  hc: string;
  /** Injectable /proc reader for tests. */
  io?: AgyBindIO;
  /** Where sent images are saved for `agy` to read via read_file (sent-images.ts). */
  sentDir?: string;
  /** Where host-generated images and materialized swarm screenshots go (<stateDir>/images/<chat>). */
  imageDir?: string;
  /** Optional model-list fetcher override for tests. */
  fetchModels?: () => Promise<AgyModelGroup[]>;
  /** Optional `/btw` subprocess runner override for tests. */
  btwRunner?: BtwRunner;
};

export class AntigravityTerminalAdapter implements ProviderAdapter {
  readonly id = "antigravity";
  readonly name = "Antigravity";
  readonly tools = ANTIGRAVITY_TOOLS;
  readonly capabilities: Capabilities = {
    steer: true, followUp: false, thinkingLevels: [], permissions: true, permissionModes: MODES, extensionUi: false,
    compact: false, compactInstructions: false, rename: false, fork: true, images: true, cost: false, tui: false,
  };
  readonly sessions: SessionSource = { kind: "files", files: () => [], describe: () => null };

  private opts: AntigravityTerminalOptions;
  /** A /fork from the chat is typing in the terminal: sends wait, the conversation check waits (fork() binds the copy). */
  private forking = false;
  private io: AgyBindIO;
  private host: AdapterHost | null = null;
  private events: ChildProcessWithoutNullStreams | null = null;
  private eventsRetry: NodeJS.Timeout | null = null;
  private tailTimer: NodeJS.Timeout | null = null;
  private sessionTimer: NodeJS.Timeout | null = null;
  private disposed = false;
  private live = true;
  private status: string | null = null;
  private statusKind: string | null = null;
  private statusMessage: string | null = null;
  private fg: Fg | null = null;
  private file: string | null = null;
  private conversationId: string | null = null;
  private dataDir: string | null = null;
  private follower: AgyTranscriptFollower | null = null;
  private offset = 0;
  private tailCursor: JsonlTailCursor = createTailCursor();
  private tailGuard: TailGuard;
  private fullOffset = 0;
  private fullTailCursor: JsonlTailCursor = createTailCursor();
  private fullCache = new Map<number, Rec>();
  private fullWait: { step: number; since: number } | null = null;
  private awaitingHistory = false;
  private started = false;
  private running = false;
  private settling = false;
  private sent: { id: string; text: string; at: number; file?: string | null; stepBefore?: number }[] = [];
  private sendVerifyControllers = new Set<AbortController>();
  /** Messages held in the chat's steering lane while Antigravity works — editable/removable until sent now or drained at turn end. */
  private queued: { id: string; text: string; raw: string; sendText: string }[] = [];
  private drainingQueue = false;
  private quitSaid = false;
  private binding = false;
  private usageNow: { contextTokens: number | null; contextWindow: number | null } = { contextTokens: null, contextWindow: null };
  private ask:
    | { id: string; key: string; kind: "prompt"; prompt: AgyPrompt }
    | { id: string; key: string; kind: "artifact"; artifacts: ArtifactEntry[] }
    | null = null;
  private askSeq = 0;
  private askTimer: NodeJS.Timeout | null = null;
  private answering = false;
  private askHold = 0;
  private artifactTracker: AgyArtifactTracker | null = null;
  private artifactsKey = "[]";
  private artifactOnlyBlock = false;
  private dismissedArtifactKey: string | null = null;
  private lastArtifactKey: string | null = null;
  private modelNow: string | null = null;
  private effortNow: string | null = null;
  private modeNow: AgyMode | null = null;
  private quotaWarningNow: QuotaWarning | null = null;
  private activeDbWarning: QuotaWarning | null = null;
  private lastStepSeen = -1;
  private dbGapWait: { step: number; since: number } | null = null;
  private feedbackSurveyOnScreen = false;
  private activityTextNow: string | null = null;
  private interruptedNow: string | null = null;
  private abortRequested = false;
  private sawWorkingScreen = false;
  private workTimer: NodeJS.Timeout | null = null;
  /**
   * True when OSC 7501 `status` stays `"working"` only because a background subagent or
   * background task is running while the main turn has ended and returned to `? for shortcuts`.
   */
  private backgroundIdle = false;
  private bgIdleStreak = 0;
  private bgIdleTimer: NodeJS.Timeout | null = null;
  private bgTracker = new AgyBackgroundTracker();
  private bgKey = "null";
  private bgTimer: NodeJS.Timeout | null = null;
  private lastScreenBg: AgyScreenBackground | null = null;
  private lastScreenSubagentCount: number | null = null;
  private sawTranscriptPlan = false;
  private screenPlanKey = "";
  private swarmEtag: string | null = null;
  private lastScreenSwarm: AgyScreenSwarm | null = null;
  private lastWorkerApproval: Extract<AgyPrompt, { kind: "worker_approval" }> | null = null;
  private lastSwarmId: string | null = null;
  private lastSwarmBoardSeq = -1;
  private lastWorkerActivity = new Map<string, string>();
  private catalog: AgyModelGroup[] = [];
  private catalogAt = 0;
  private catalogLoading: Promise<AgyModelGroup[]> | null = null;
  private promptWaits = 0;
  private bangSeq = 0;
  private bangWatchers = new Map<string, {
    callId: string;
    command: string;
    normCmd: string;
    args: Rec;
    startedAt: number;
    controller: AbortController;
    done: boolean;
    output: string;
    exitCode: number | null;
  }>();
  private recentBangs: Array<{ normCmd: string; at: number }> = [];
  private btw: AgyBtwManager;
  private snapshot: Promise<void>;
  private gotSnapshot: () => void = () => {};

  constructor(opts: AntigravityTerminalOptions) {
    this.opts = opts;
    this.io = opts.io ?? LINUX_IO;
    this.tailGuard = new TailGuard((msg) => this.log(msg));
    this.snapshot = new Promise((r) => (this.gotSnapshot = r));
    this.btw = new AgyBtwManager({
      cwd: opts.cwd,
      command: opts.command || "agy",
      log: (m) => this.log(m),
      catalog: () => this.catalog,
      onChange: (btw) => this.emit({ type: "btw", btw }),
      canSendTui: () => this.live && !this.disposed && this.agyRuns() && this.status !== "blocked" && !this.forking,
      sendTui: async (line) => {
        const r = await this.hc(["send", "--json", "--force", this.opts.terminal, line], 30_000);
        if (r.code !== 0) throw new Error(sendError(r.stdout || r.stderr) || `hc exit ${r.code}`);
      },
      readScreen: () => this.screenText(80),
      cancelTui: async () => {
        if (!this.running && !this.isMainWorking() && this.status !== "blocked") {
          await this.hc(["keys", "--json", this.opts.terminal, "esc"], 5_000);
        }
      },
      ...(opts.btwRunner ? { runner: opts.btwRunner } : {}),
    });
    if (opts.sentDir) pruneImages(opts.sentDir);
  }

  get alive(): boolean {
    return this.live && !this.disposed;
  }

  bangActive(): boolean {
    return this.bangWatchers.size > 0;
  }

  private emit(ev: NormalizedEvent): void {
    if (this.disposed) return;
    this.host?.emit(ev);
    if (ev.type === "model" && ev.model.id !== this.modelNow) {
      this.modelNow = ev.model.id;
      this.publishEfforts();
    } else if (ev.type === "thinking") {
      this.effortNow = ev.level;
      this.publishEfforts();
    } else if (ev.type === "permission_mode") {
      this.modeNow = (ev.mode as AgyMode | null) ?? null;
    }
  }

  private publishEfforts(): void {
    const g = this.modelNow ? findModelGroup(this.catalog, this.modelNow) : undefined;
    let efforts: string[];
    if (g) {
      efforts = g.efforts;
    } else if (this.effortNow || this.modelNow) {
      efforts = [...EFFORT_ORDER];
    } else {
      efforts = [];
    }
    this.host?.emit({ type: "capabilities", capabilities: { thinkingLevels: efforts } });
  }

  private log(msg: string): void {
    this.opts.log(`terminal ${this.opts.terminal}: ${msg}`);
  }

  private billingNow: BillingInfo | null = null;
  private agySettingsArg: string | null = null;

  private defaultDataDir(): string {
    if (this.dataDir) return this.dataDir;
    const pid = this.tuiPid() ?? this.fg?.pid;
    const override = (pid ? this.io.env(pid, "ANTIGRAVITY_CLI_DATA_DIR") : null) ?? process.env.ANTIGRAVITY_CLI_DATA_DIR;
    if (override) return override;
    const home = (pid ? this.io.env(pid, "HOME") : null) ?? homedir();
    return join(home, ".gemini", "antigravity-cli");
  }

  private refreshBilling(bannerText?: string | null): void {
    const pid = this.tuiPid() ?? this.fg?.pid ?? null;
    const argv = pid ? this.io.argv(pid) : (this.fg?.argv ?? []);
    const parsed = parseAgySettingsProvider(argv);
    if (parsed.rawArg) this.agySettingsArg = parsed.rawArg;
    const env: Record<string, string | null | undefined> = pid
      ? {
          GEMINI_API_KEY: this.io.env(pid, "GEMINI_API_KEY") ? "1" : null,
          GOOGLE_API_KEY: this.io.env(pid, "GOOGLE_API_KEY") ? "1" : null,
          AGY_ADC_AUTH: this.io.env(pid, "AGY_ADC_AUTH"),
          GOOGLE_GENAI_USE_VERTEXAI: this.io.env(pid, "GOOGLE_GENAI_USE_VERTEXAI"),
        }
      : {
          GEMINI_API_KEY: process.env.GEMINI_API_KEY ? "1" : null,
          GOOGLE_API_KEY: process.env.GOOGLE_API_KEY ? "1" : null,
          AGY_ADC_AUTH: process.env.AGY_ADC_AUTH,
          GOOGLE_GENAI_USE_VERTEXAI: process.env.GOOGLE_GENAI_USE_VERTEXAI,
        };
    const next = resolveAntigravityBilling({ argv, dataDir: this.defaultDataDir(), env, bannerText });
    if (this.billingNow?.kind === next.kind && this.billingNow?.label === next.label && this.billingNow?.provider === next.provider) return;
    const kindChanged = this.billingNow !== null && this.billingNow.kind !== next.kind;
    this.billingNow = next;
    this.emit({ type: "billing", billing: next });
    if (kindChanged) {
      this.catalogAt = 0;
      void this.loadCatalog(true);
    }
  }

  // ---------------------------------------------------------------- the terminal

  private watch(): void {
    if (this.disposed || this.events) return;
    const p = spawn(this.opts.hc, ["events", "--json", "--terminal", this.opts.terminal], { stdio: ["pipe", "pipe", "pipe"] });
    this.events = p;
    let buf = "";
    p.stdout.on("data", (d) => {
      buf += d;
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        try {
          this.onEvent(JSON.parse(line));
        } catch {}
      }
    });
    p.on("error", (e) => this.log(`${this.opts.hc} events: ${e.message}`));
    p.on("close", () => {
      if (this.events !== p) return;
      this.events = null;
      if (!this.disposed) this.eventsRetry = setTimeout(() => this.watch(), 1000).unref() as NodeJS.Timeout;
    });
    p.stdin.on("error", () => {});
  }

  private onEvent(m: Rec): void {
    if (Array.isArray(m.terminals)) {
      const t = m.terminals.find((x: Rec) => x?.address === this.opts.terminal);
      if (!t) this.gone("isn't in the core");
      else {
        if (t.state && t.state !== "live") this.gone(`ended (${t.state})`);
        this.foreground(t.foreground ?? null);
        this.onStatus(t.status ?? null);
      }
      this.gotSnapshot();
      return;
    }
    const p: Rec = m.params ?? {};
    if (m.method !== "event" || p.terminal !== this.opts.terminal) return;
    const d: Rec = p.data ?? {};
    if (p.type === "status") this.onStatus(d.status ?? null);
    else if (p.type === "foreground") this.foreground(d);
    else if (p.type === "finished" || p.type === "removed") this.gone(`${p.type} (${d.reason ?? d.exit_code ?? "-"})`);
  }

  private foreground(f: Rec | null): void {
    const fg: Fg | null = f && Number(f.pid) > 0 ? { pid: Number(f.pid), name: typeof f.name === "string" ? f.name : null, argv: Array.isArray(f.argv) ? f.argv.map(String) : [] } : null;
    if (fg?.pid === this.fg?.pid) return;
    this.fg = fg;
    if (this.host) void this.checkSession();
  }

  private onStatus(s: Rec | null): void {
    const app = typeof s?.app === "string" ? s.app : null;
    const matched = Boolean(s && (!app || AGENT_APPS.has(app)));
    const state = matched && typeof s!.state === "string" ? s!.state : null;
    const kind = matched && typeof s!.kind === "string" ? s!.kind : null;
    const msg = matched
      ? (typeof s!.message === "string" ? s!.message : typeof s!.msg === "string" ? s!.msg : null)
      : null;
    const metaChanged = kind !== this.statusKind || msg !== this.statusMessage;
    this.statusKind = kind;
    this.statusMessage = msg;
    if (state === this.status) {
      if (metaChanged && this.host) {
        if (state === "blocked" && !this.answering) this.watchAsk();
        else if (state === "error") {
          this.tail();
          void this.syncFromScreen();
        }
      }
      return;
    }
    const prev = this.status;
    this.status = state;
    if (state !== "working") {
      this.backgroundIdle = false;
      this.bgIdleStreak = 0;
      this.stopBackgroundIdleWatch();
    }
    if (state !== "blocked") {
      this.artifactOnlyBlock = false;
      if (state === "working") this.dismissedArtifactKey = null;
    }
    if (!this.host) return;
    if (state === "working" || state === "blocked") {
      this.activeDbWarning = null;
      this.setQuotaWarning(null);
      this.runOn();
    } else {
      this.stopWorkStatus();
      this.settle();
      if (state === "error") this.tail();
      void this.syncFromScreen();
    }
    if (state === "blocked") {
      this.stopWorkStatus();
      this.watchAsk();
    } else {
      this.closeAsk();
      if (state === "working" && !this.awaitingHistory) this.watchWorkStatus();
    }
    if (this.queued.length && (prev === "blocked" || state === "blocked")) this.publishQueue();
  }

  /** True while the main turn itself is working (not merely idle at `>` with background subagents/tasks). */
  private isMainWorking(): boolean {
    return this.status === "working" && !this.backgroundIdle;
  }

  private resolveActiveWarning(screenWarn: QuotaWarning | null): QuotaWarning | null {
    if (this.isMainWorking() || this.status === "blocked") return null;
    if (this.activeDbWarning) {
      if (!screenWarn || !screenWarn.errorId || screenWarn.errorId === this.activeDbWarning.errorId) {
        return this.activeDbWarning;
      }
      return screenWarn;
    }
    if (screenWarn) return screenWarn;
    if (this.status === "error" && this.statusMessage?.trim()) {
      const title = this.statusMessage.trim();
      const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "error";
      return {
        id: `agy-status-err-${slug}`,
        title,
        message: "Antigravity stopped with an error in its terminal.",
        errorId: null,
      };
    }
    return null;
  }

  private setQuotaWarning(next: QuotaWarning | null): void {
    if (JSON.stringify(this.quotaWarningNow) === JSON.stringify(next)) return;
    this.quotaWarningNow = next;
    this.emit({ type: "quota_warning", warning: next });
  }

  private setActivityText(next: string | null): void {
    const clean = next?.trim() || null;
    if (clean === this.activityTextNow) return;
    this.activityTextNow = clean;
    this.emit({ type: "activity_text", text: clean });
  }

  private handleScreenInterruption(text: string): boolean {
    const msg = readAgyInterrupted(text);
    if (!msg) {
      if (!this.isMainWorking() && this.status !== "blocked") this.interruptedNow = null;
      return false;
    }
    if (msg === this.interruptedNow) return false;
    this.interruptedNow = msg;
    if (this.running) this.settle(true);
    this.emit({ type: "notice", level: "warning", source: "host", text: msg });
    return true;
  }

  private watchWorkStatus(): void {
    if (this.workTimer || this.disposed) return;
    this.workTimer = setTimeout(() => void this.pollWorkStatus(), 0);
    this.workTimer.unref();
  }

  private stopWorkStatus(): void {
    if (this.workTimer) clearTimeout(this.workTimer);
    this.workTimer = null;
    this.setActivityText(null);
  }

  /** Replace Antigravity's generic `"Running command... 7s"` (or `"3/5 steps · Running command... 7s"`) spinner text with the real pending command/summary when known. */
  private enrichWorkingStatus(status: string, screen: string): string {
    const m = /^(\d+\/\d+\s+steps?\s*[·•]\s*)?Running command(?:\.{3}|…)?(?:\s*\(?((?:\d+h\s*)?(?:\d+m\s*)?\d+(?:\.\d+)?s)\)?)?$/i.exec(status.trim());
    if (!m) return status;
    const stepPrefix = m[1] ? `${m[1].replace(/\s+/g, " ").trim()} ` : "";
    const elapsed = m[2]?.replace(/\s+/g, " ").trim() || "";
    this.tail();
    const info = this.follower?.pendingCommandInfo() ?? null;
    const rawCmd = info?.command || readAgyRunningCommand(screen) || "";
    const rawSummary = info?.summary || "";
    const suffix = elapsed ? ` · ${elapsed}` : "";
    if (rawCmd) {
      const cmd = firstLine(rawCmd, 96);
      const summary = rawSummary && !/^Running command/i.test(rawSummary) && !cmd.toLowerCase().includes(rawSummary.toLowerCase())
        ? firstLine(rawSummary, 60)
        : "";
      return `${stepPrefix}$ ${cmd}${summary ? ` · ${summary}` : ""}${suffix}`;
    }
    if (rawSummary && !/^Running command/i.test(rawSummary)) {
      return `${stepPrefix}${firstLine(rawSummary, 96)}${suffix}`;
    }
    return status;
  }

  private publishBackground(force = false): void {
    const snap = this.bgTracker.snapshot();
    const key = snap ? JSON.stringify({ shells: snap.shells, monitors: snap.monitors, tasks: snap.tasks }) : "null";
    if (force || key !== this.bgKey) {
      this.bgKey = key;
      this.emit({ type: "background", background: snap });
    }
    if (snap && !this.bgTimer && !this.disposed) {
      this.bgTimer = setInterval(() => this.publishBackground(), 1000);
      this.bgTimer.unref();
    } else if (!snap && this.bgTimer) {
      clearInterval(this.bgTimer);
      this.bgTimer = null;
    }
  }

  private clearBackground(): void {
    if (this.bgTimer) {
      clearInterval(this.bgTimer);
      this.bgTimer = null;
    }
    this.bgTracker.clear();
    this.lastScreenBg = null;
    this.lastScreenSubagentCount = null;
    if (this.bgKey !== "null") {
      this.bgKey = "null";
      this.emit({ type: "background", background: null });
    }
  }

  private stopBackgroundIdleWatch(): void {
    if (this.bgIdleTimer) clearTimeout(this.bgIdleTimer);
    this.bgIdleTimer = null;
  }

  private watchBackgroundIdle(): void {
    if (this.bgIdleTimer || this.disposed) return;
    this.bgIdleTimer = setTimeout(() => void this.pollBackgroundIdle(), WORK_STATUS_MS());
    this.bgIdleTimer.unref();
  }

  private wakeFromBackgroundIdle(): void {
    if (!this.backgroundIdle) return;
    this.backgroundIdle = false;
    this.bgIdleStreak = 0;
    this.stopBackgroundIdleWatch();
    if (this.status === "working" && !this.running && this.live && !this.disposed) {
      this.runOn();
    }
  }

  private isBackgroundIdleScreen(
    text: string,
    screenSwarm: AgyScreenSwarm | null,
    swarmSnap: SwarmSnapshot | null,
    statusSubagents: number | null,
  ): boolean {
    if (this.status !== "working") return false;
    if (this.follower?.turn !== "ended") return false;
    if (this.sent.length > 0) return false;
    if (swarmSnap && !swarmSnap.done) return false;
    if (screenSwarm?.title || screenSwarm?.agents.some((a) => a.swarmWorker)) return false;
    if (!agyAtIdlePrompt(text)) return false;
    const hasBgSubagent =
      Boolean(screenSwarm?.agents.some((a) => !a.swarmWorker))
      || (statusSubagents !== null && statusSubagents > 0);
    const hasBgTask =
      this.bgTracker.hasRunning()
      || Boolean(this.lastScreenBg?.tasks.some((t) => t.state === "running"))
      || ((this.lastScreenBg?.statusTaskCount ?? 0) > 0);
    return hasBgSubagent || hasBgTask;
  }

  private async pollBackgroundIdle(): Promise<void> {
    const active = () => !this.disposed && this.live && this.backgroundIdle && !this.running && this.status === "working";
    if (active() && !this.answering && this.agyRuns()) {
      const text = await this.screenText();
      if (active() && !this.answering && text !== null) {
        this.lastScreenBg = readAgyBackgroundTasks(text);
        const screenSwarm = readAgyScreenSwarm(text);
        this.lastScreenSwarm = screenSwarm;
        this.lastScreenSubagentCount = readAgySubagentCount(text);
        const workerAsk = Date.now() >= this.askHold ? this.syncWorkerApprovalFromScreen(text) : null;
        const swarmSnap = (screenSwarm || this.lastWorkerApproval || this.swarmEtag !== null) ? this.syncSwarm() : null;
        const hasActiveSwarm = Boolean(swarmSnap && !swarmSnap.done);
        const bgTasksChanged = this.bgTracker.syncScreen(this.lastScreenBg);
        const bgAgentsChanged = this.bgTracker.syncScreenSubagents(
          screenSwarm,
          this.lastScreenBg.atMainScreen,
          hasActiveSwarm,
          this.lastScreenSubagentCount,
        );
        if (bgTasksChanged || bgAgentsChanged) this.publishBackground();
        if (
          workerAsk
          || hasActiveSwarm
          || readAgyWorkingStatus(text) !== null
          || /\besc to cancel\b/i.test(text)
        ) {
          this.bgIdleTimer = null;
          this.wakeFromBackgroundIdle();
          return;
        }
      }
    }
    this.bgIdleTimer = null;
    if (active()) {
      this.bgIdleTimer = setTimeout(() => void this.pollBackgroundIdle(), WORK_STATUS_MS());
      this.bgIdleTimer.unref();
    }
  }

  private syncScreenFallbackSteps(screen: string): void {
    if (this.sawTranscriptPlan) return;
    const steps = readAgyScreenSteps(screen);
    if (!steps?.length) return;
    const key = JSON.stringify(steps);
    if (key === this.screenPlanKey) return;
    this.screenPlanKey = key;
    this.emit({ type: "plan", steps });
  }

  private syncWorkerApprovalFromScreen(screen: string): Extract<AgyPrompt, { kind: "worker_approval" }> | null {
    const p = readAgyPrompt(screen);
    if (p?.kind === "worker_approval") {
      this.lastWorkerApproval = p;
      this.artifactOnlyBlock = false;
      this.showAsk(p);
      return p;
    }
    if (this.lastWorkerApproval !== null || (this.ask?.kind === "prompt" && this.ask.prompt.kind === "worker_approval")) {
      this.lastWorkerApproval = null;
      if (this.ask?.kind === "prompt" && this.ask.prompt.kind === "worker_approval") this.closeAsk();
    }
    return null;
  }

  private leadSwarmActivity(snap: SwarmSnapshot | null): string | null {
    if (!snap || snap.done) return null;
    const lead = snap.members.find((m) => !m.role_worker && !m.killed && m.name !== "coordinator" && m.status === "blocked")
      ?? snap.members.find((m) => !m.role_worker && !m.killed && m.name !== "coordinator" && m.status === "working" && m.activity)
      ?? snap.members.find((m) => !m.role_worker && !m.killed && m.name !== "coordinator" && m.status === "working")
      ?? null;
    if (!lead) return null;
    const detail = lead.status === "blocked"
      ? (lead.failure?.message || lead.activity || "Needs approval")
      : (lead.activity || "Working…");
    return `@${lead.name} · ${detail}`;
  }

  private async pollWorkStatus(): Promise<void> {
    const active = () => !this.disposed && this.running && this.status !== "blocked";
    if (active() && !this.answering && this.agyRuns()) {
      const text = await this.screenText();
      if (active() && !this.answering && text !== null) {
        this.lastScreenBg = readAgyBackgroundTasks(text);
        const screenSwarm = readAgyScreenSwarm(text);
        this.lastScreenSwarm = screenSwarm;
        this.lastScreenSubagentCount = readAgySubagentCount(text);
        const workerAsk = Date.now() >= this.askHold ? this.syncWorkerApprovalFromScreen(text) : null;
        const swarmSnap = (screenSwarm || this.lastWorkerApproval || this.swarmEtag !== null) ? this.syncSwarm() : null;
        const hasActiveSwarm = Boolean(swarmSnap && !swarmSnap.done);
        const bgTasksChanged = this.bgTracker.syncScreen(this.lastScreenBg);
        const bgAgentsChanged = this.bgTracker.syncScreenSubagents(
          screenSwarm,
          this.lastScreenBg.atMainScreen,
          hasActiveSwarm,
          this.lastScreenSubagentCount,
        );
        if (bgTasksChanged || bgAgentsChanged) this.publishBackground();
        if (workerAsk) {
          this.bgIdleStreak = 0;
          this.sawWorkingScreen = true;
          this.interruptedNow = null;
          const detail = workerAsk.target ? `${workerAsk.toolName}(${firstLine(workerAsk.target, 70)})` : workerAsk.toolName;
          this.setActivityText(`@${workerAsk.worker.replace(/^@/, "")} · Needs approval: ${detail}`);
        } else {
          const status = readAgyWorkingStatus(text);
          if (status) {
            this.bgIdleStreak = 0;
            this.sawWorkingScreen = true;
            this.interruptedNow = null;
            this.setActivityText(this.enrichWorkingStatus(status, text));
            this.syncScreenFallbackSteps(text);
          } else {
            const swarmLine = this.leadSwarmActivity(swarmSnap);
            if (swarmLine) {
              this.bgIdleStreak = 0;
              this.sawWorkingScreen = true;
              this.interruptedNow = null;
              this.setActivityText(swarmLine);
            } else {
              this.setActivityText(null);
              if (this.handleScreenInterruption(text)) {
                this.bgIdleStreak = 0;
                this.workTimer = null;
                return;
              }
              const warn = readAgyQuotaWarning(text);
              if (warn) {
                this.bgIdleStreak = 0;
                this.tail();
                this.settle();
                this.setQuotaWarning(this.resolveActiveWarning(warn));
                this.workTimer = null;
                return;
              }
              if (/\besc to cancel\b/i.test(text)) {
                this.bgIdleStreak = 0;
                this.sawWorkingScreen = true;
                this.interruptedNow = null;
              } else if (agyAtIdlePrompt(text)) {
                this.tail();
                if (this.isBackgroundIdleScreen(text, screenSwarm, swarmSnap, this.lastScreenSubagentCount)) {
                  this.bgIdleStreak++;
                  if (this.bgIdleStreak >= 2) {
                    this.log("main turn idle while background work continues: settling run");
                    this.backgroundIdle = true;
                    this.workTimer = null;
                    this.settle();
                    return;
                  }
                } else {
                  this.bgIdleStreak = 0;
                }
              } else {
                this.bgIdleStreak = 0;
              }
            }
          }
        }
      }
    }
    this.workTimer = null;
    if (active()) {
      this.workTimer = setTimeout(() => void this.pollWorkStatus(), WORK_STATUS_MS());
      this.workTimer.unref();
    }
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
    this.log(why);
    this.backgroundIdle = false;
    this.bgIdleStreak = 0;
    this.stopBackgroundIdleWatch();
    this.settleAllBangRuns();
    this.setQuotaWarning(null);
    this.stopWorkStatus();
    this.settle(true);
    this.clearQueued();
    this.clearBackground();
    this.clearSwarm();
    this.clearArtifacts();
    this.btw.reset();
    this.emit({ type: "notice", level: "warning", source: "host", text: "Antigravity's terminal has ended." });
  }

  private runOn(): void {
    if (this.running) return;
    this.backgroundIdle = false;
    this.bgIdleStreak = 0;
    this.stopBackgroundIdleWatch();
    this.running = true;
    this.abortRequested = false;
    this.sawWorkingScreen = false;
    this.setQuotaWarning(null);
    this.emit({ type: "run_started" });
    if (this.status !== "blocked" && !this.awaitingHistory) this.watchWorkStatus();
  }

  private settle(aborted = false): void {
    if (!this.running || this.settling) return;
    const wasAborted = aborted || this.abortRequested;
    this.abortRequested = false;
    this.sawWorkingScreen = false;
    this.bgIdleStreak = 0;
    if (wasAborted) {
      this.backgroundIdle = false;
      this.stopBackgroundIdleWatch();
    }
    this.stopWorkStatus();
    this.settling = true;
    try {
      this.tail();
    } finally {
      this.settling = false;
    }
    if (this.backgroundIdle && !wasAborted && this.follower?.turn === "running") {
      this.backgroundIdle = false;
      if (this.status !== "blocked" && !this.awaitingHistory) this.watchWorkStatus();
      return;
    }
    this.running = false;
    if (wasAborted && this.queued.length) {
      const restored = this.queued.map((q) => q.raw);
      this.clearQueued();
      this.emit({ type: "editor_text", text: restored.join("\n\n") });
    }
    this.emit({ type: "run_settled", aborted: wasAborted });
    if (this.backgroundIdle && this.status === "working" && this.live && !this.disposed) {
      this.watchBackgroundIdle();
    }
    if (!wasAborted && this.queued.length && this.live && !this.disposed && this.status !== "blocked") {
      void this.drainQueued();
    }
  }

  /** Deliver the next held steering message after a run settles naturally. */
  private async drainQueued(): Promise<void> {
    if (this.drainingQueue || this.running || !this.queued.length || !this.live || this.disposed || this.status === "blocked") return;
    if (!this.agyRuns()) return;
    this.drainingQueue = true;
    const next = this.queued.shift()!;
    this.publishQueue();
    let forceSend = false;
    try {
      forceSend = await this.ensureReadyAfterErrorOrSurvey();
    } catch (e) {
      this.drainingQueue = false;
      this.emit({ type: "editor_text", text: next.raw });
      this.emit({ type: "notice", level: "error", source: "host", text: `Couldn't send the queued message: ${(e as Error).message}` });
      return;
    }
    const sent = { id: next.id, text: next.raw, at: Date.now(), file: this.file, stepBefore: this.lastStepSeen };
    this.sent.push(sent);
    try {
      const sendArgs = forceSend
        ? ["send", "--json", "--force", this.opts.terminal, next.sendText]
        : ["send", "--json", this.opts.terminal, next.sendText];
      const r = await this.hc(sendArgs, 70_000);
      if (r.code !== 0) {
        this.sent = this.sent.filter((x) => x !== sent);
        this.emit({ type: "editor_text", text: next.raw });
        this.emit({ type: "notice", level: "error", source: "host", text: `Couldn't send the queued message: ${sendError(r.stdout || r.stderr) || `hc exit ${r.code}`}` });
      } else {
        this.watchSentAcceptance(sent, next.sendText, { restoreQueuedText: next.raw });
      }
    } finally {
      this.drainingQueue = false;
    }
  }

  // ---------------------------------------------------------------- the conversation

  private tuiPid(): number | null {
    const fg = this.fg;
    return fg ? this.io.tree(fg.pid).find((p) => isAgyTui(this.io.argv(p))) ?? null : null;
  }

  private agyRuns(): boolean {
    return this.tuiPid() !== null;
  }

  awaitPrompt(): Promise<PromptWait> {
    const mine = ++this.promptWaits;
    return waitForPrompt(() => this.screenText(), agyAtPrompt, { cancelled: () => this.disposed || !this.live || mine !== this.promptWaits })
      .then((res) => {
        if (res.back && !this.disposed) void this.syncFromScreen();
        return res;
      });
  }

  private async screenText(lines = 0): Promise<string | null> {
    const argv = lines > 0 ? ["read", "--lines", String(lines), "--json", this.opts.terminal] : ["read", "--json", this.opts.terminal];
    const r = await this.hc(argv, 5000);
    try {
      const text = JSON.parse(r.stdout)?.text;
      return typeof text === "string" ? text : null;
    } catch {
      return null;
    }
  }

  /** Sync model, effort, execution mode and any idle quota warning from the TUI screen. */
  private async syncFromScreen(): Promise<void> {
    if (this.disposed || !this.live || !this.agyRuns()) return;
    const text = await this.screenText();
    if (!text || this.disposed) return;
    this.lastScreenBg = readAgyBackgroundTasks(text);
    const screenSwarm = readAgyScreenSwarm(text);
    this.lastScreenSwarm = screenSwarm;
    this.lastScreenSubagentCount = readAgySubagentCount(text);
    this.feedbackSurveyOnScreen = readAgyFeedbackSurvey(text) !== null;
    if (this.status !== "blocked" && !this.answering && Date.now() >= this.askHold) {
      this.syncWorkerApprovalFromScreen(text);
    }
    const swarmSnap = (screenSwarm || this.lastWorkerApproval || this.swarmEtag !== null) ? this.syncSwarm() : null;
    const hasActiveSwarm = Boolean(swarmSnap && !swarmSnap.done);
    const bgTasksChanged = this.bgTracker.syncScreen(this.lastScreenBg);
    const bgAgentsChanged = this.bgTracker.syncScreenSubagents(
      screenSwarm,
      this.lastScreenBg.atMainScreen,
      hasActiveSwarm,
      this.lastScreenSubagentCount,
    );
    if (bgTasksChanged || bgAgentsChanged) this.publishBackground();
    if (!this.isMainWorking() && this.status !== "blocked") {
      this.tail();
      const warn = this.resolveActiveWarning(readAgyQuotaWarning(text));
      if (warn && this.running) this.settle();
      this.setQuotaWarning(warn);
      this.handleScreenInterruption(text);
      const artScreen = readAgyArtifactReview(text);
      const tracker = this.ensureArtifactTracker();
      if (tracker) {
        tracker.scanDisk(artScreen ? (artScreen.pendingCount ?? 1) : 0);
        this.publishArtifacts();
      }
    }
    const bar = readAgyStatusBar(text);
    if (!bar) return;
    if (bar.mode !== this.modeNow) this.emit({ type: "permission_mode", mode: bar.mode });
    if (bar.modelName) {
      const g = findModelGroup(this.catalog, bar.modelName);
      if (g) {
        if (g.baseId !== this.modelNow) {
          this.emit({ type: "model", model: { provider: g.provider, id: g.baseId, name: g.name, reasoning: g.efforts.length > 0 || Boolean(bar.effort), contextWindow: null, input: ["text", "image"] } });
        }
      } else {
        const clean = parseModelLabel(bar.modelName).name;
        const curName = this.modelNow ? modelInfoOf(this.modelNow, this.catalog).info.name : null;
        if (!this.modelNow || (clean.toLowerCase() !== this.modelNow.toLowerCase() && clean.toLowerCase() !== (curName ?? "").toLowerCase())) {
          this.emit({ type: "model", model: { provider: "google", id: clean, name: clean, reasoning: Boolean(bar.effort), contextWindow: null, input: ["text", "image"] } });
        }
      }
    }
    if (bar.effort && bar.effort !== this.effortNow) this.emit({ type: "thinking", level: bar.effort });
  }

  private async checkSession(force = false): Promise<void> {
    if (this.binding || this.disposed || (this.forking && !force)) return;
    this.binding = true;
    try {
      if (!this.fg) return;
      const b: AgyBinding = bindConversation(this.fg.pid, this.io);
      this.dataDir = b.dataDir;
      if (b.path === null) {
        if (b.why === "not_running") {
          if (!this.quitSaid && this.file) {
            this.quitSaid = true;
            this.backgroundIdle = false;
            this.bgIdleStreak = 0;
            this.stopBackgroundIdleWatch();
            this.stopWorkStatus();
            this.settle();
            this.clearBackground();
            this.clearSwarm();
            this.clearArtifacts();
            this.btw.reset();
            this.emit({ type: "notice", level: "info", source: "host", text: "Antigravity quit in its terminal. Start it there again and this view follows it." });
          }
        } else {
          this.quitSaid = false;
        }
        return;
      }
      this.quitSaid = false;
      if (b.path === this.file) {
        this.btw.syncFromDisk();
        return;
      }
      const first = this.file === null;
      this.log(`conversation ${b.id} (${b.how})`);
      this.file = b.path;
      this.conversationId = b.id;
      this.follower = null;
      this.offset = 0;
      resetTailCursor(this.tailCursor);
      this.fullOffset = 0;
      resetTailCursor(this.fullTailCursor);
      this.fullCache.clear();
      this.tailGuard.reset();
      this.fullWait = null;
      this.lastStepSeen = -1;
      this.dbGapWait = null;
      this.activeDbWarning = null;
      this.feedbackSurveyOnScreen = false;
      this.setQuotaWarning(null);
      this.setActivityText(null);
      this.interruptedNow = null;
      this.abortRequested = false;
      this.sawWorkingScreen = false;
      this.backgroundIdle = false;
      this.bgIdleStreak = 0;
      this.stopBackgroundIdleWatch();
      this.abortAllBangRuns();
      this.recentBangs.length = 0;
      this.clearQueued();
      this.clearBackground();
      this.sawTranscriptPlan = false;
      this.screenPlanKey = "";
      this.swarmEtag = null;
      this.lastScreenSwarm = null;
      this.lastWorkerApproval = null;
      this.lastSwarmId = null;
      this.lastSwarmBoardSeq = -1;
      this.lastWorkerActivity.clear();
      this.artifactTracker = this.dataDir && b.id ? new AgyArtifactTracker(this.dataDir, b.id) : null;
      this.artifactOnlyBlock = false;
      this.dismissedArtifactKey = null;
      this.lastArtifactKey = null;
      let nonEmpty = false;
      try {
        nonEmpty = statSync(b.path).size > 0;
      } catch {
        nonEmpty = inheritedRecords(b.path).length > 0; // a fork before its first message: its parent's steps
      }
      const lateExisting = first && this.started && !this.running
        && this.status !== "working" && this.status !== "blocked"
        && this.sent.length === 0 && nonEmpty;
      const reload = !first || lateExisting;
      if (reload) this.awaitingHistory = true;
      this.emit({ type: "session", id: b.id, file: b.path, ...(reload ? { reload: true } : {}) });
      this.btw.bind(this.dataDir, b.id, b.path);
      this.syncSwarm(true);
      if (first && !reload) this.publishArtifacts(true);
    } catch (e) {
      this.log(`binding: ${(e as Error).message}`);
    } finally {
      this.binding = false;
    }
  }

  /** Streams slimmed parsed JSONL records from `file` starting at byte `from` (propagates non-ENOENT errors to TailGuard). */
  private readRecords(
    file: string,
    from: number,
    cursor: JsonlTailCursor | null = null,
    filter?: (rec: Rec) => boolean,
  ): { entries: Array<{ rec: Rec; end: number }>; next: number; truncated: boolean } {
    const entries: Array<{ rec: Rec; end: number }> = [];
    const res = readJsonlFrom(
      file,
      {
        from,
        completeOnly: true,
        cursor,
        onOversized: ({ bytes }) => this.log(`skipped oversized transcript line (${(bytes / (1024 * 1024)).toFixed(1)} MiB)`),
      },
      ({ line, start, end }) => {
        if (!line.trim()) return;
        let r: unknown;
        try {
          r = JSON.parse(line);
        } catch {
          return;
        }
        if (!r || typeof r !== "object" || Array.isArray(r)) return;
        const rec = r as Rec;
        if (filter && !filter(rec)) return;
        entries.push({ rec: slimAgyRecord(rec, file, start, end), end: end + 1 });
      },
    );
    return { entries, next: res.next, truncated: res.truncated };
  }

  /** Incrementally index records from sibling `transcript_full.jsonl` (only `wanted` steps when given). */
  private syncFull(fullFile: string, wanted?: Set<number>): void {
    try {
      let { entries, next, truncated } = this.readRecords(
        fullFile,
        this.fullOffset,
        this.fullTailCursor,
        (r) => typeof r.step_index === "number" && (!wanted || wanted.has(r.step_index)),
      );
      if (truncated) {
        this.fullOffset = 0;
        resetTailCursor(this.fullTailCursor);
        this.fullCache.clear();
        ({ entries, next } = this.readRecords(
          fullFile,
          0,
          this.fullTailCursor,
          (r) => typeof r.step_index === "number" && (!wanted || wanted.has(r.step_index)),
        ));
      }
      this.fullOffset = next;
      for (const { rec } of entries) {
        if (typeof rec.step_index === "number") this.fullCache.set(rec.step_index, rec);
      }
    } catch {}
  }

  private tail(): void {
    if (!this.file || this.disposed || this.awaitingHistory) return;
    this.tailGuard.run(() => this.tailOnce());
  }

  private tailOnce(): void {
    if (!this.file || this.disposed || this.awaitingHistory) return;
    this.btw.syncFromDisk();
    if (!this.follower) {
      if (!existsSync(this.file)) return;
      this.follower = new AgyTranscriptFollower({ catalog: () => this.catalog });
      this.offset = 0;
      resetTailCursor(this.tailCursor);
      this.fullOffset = 0;
      resetTailCursor(this.fullTailCursor);
      this.fullCache.clear();
      this.fullWait = null;
      this.lastStepSeen = -1;
      this.dbGapWait = null;
      this.activeDbWarning = null;
    }
    let { entries, next, truncated } = this.readRecords(this.file, this.offset, this.tailCursor);
    if (truncated) {
      this.offset = 0;
      resetTailCursor(this.tailCursor);
      this.fullOffset = 0;
      resetTailCursor(this.fullTailCursor);
      this.fullCache.clear();
      this.fullWait = null;
      this.lastStepSeen = -1;
      this.dbGapWait = null;
      this.activeDbWarning = null;
      ({ entries, next } = this.readRecords(this.file, 0, this.tailCursor));
    }
    const fullFile = fullTranscriptPath(this.file);
    const dbInfo = readAgyDbSpecialSteps(agyConversationDbPath(this.file));
    let ended = false;
    let artifactsChanged = false;
    let bgChanged = false;
    const tracker = this.ensureArtifactTracker();
    const follower = this.follower;

    const processRecord = (rec: Rec) => {
      if (typeof rec.step_index === "number" && rec.step_index > this.lastStepSeen) {
        this.lastStepSeen = rec.step_index;
      }
      if (rec.type === "ERROR_MESSAGE" && rec.fatal) {
        this.activeDbWarning = warningFromDbErrorRecord(rec);
      } else if (rec.type === "USER_INPUT" || rec.type === "PLANNER_RESPONSE" || rec.type === "SHELL_EXEC") {
        this.activeDbWarning = null;
      }
      if (tracker?.feed(rec)) artifactsChanged = true;
      const pendingCall = rec.type === "GENERIC" ? follower.peekPending() : null;
      if (this.bgTracker.observeRecord(rec, pendingCall)) bgChanged = true;
      const before = follower.turn;
      const fed = follower.feed(rec);
      if (rec.type === "USER_INPUT" && this.bangWatchers.size > 0) {
        this.settleAllBangRuns();
      }
      if (rec.type === "SHELL_EXEC" && this.consumeNativeShellExec(rec, fed)) {
        return;
      }
      const wakingFromBgIdle =
        this.backgroundIdle
        && !this.running
        && this.status === "working"
        && (follower.turn === "running" || rec.type === "USER_INPUT");
      if (wakingFromBgIdle) {
        this.wakeFromBackgroundIdle();
      }
      let emittedCause = false;
      for (const rawEv of fed) {
        let ev = rawEv;
        if (ev.type === "plan") this.sawTranscriptPlan = true;
        if (ev.type === "run_cause") {
          emittedCause = true;
          const subSender = rec.type === "SYSTEM_MESSAGE" && typeof rec.content === "string"
            ? /\[Message\][^\n]*\bsender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i.exec(rec.content)?.[1]
            : null;
          const title = subSender ? this.bgTracker.taskTitle(subSender) : null;
          if (title) ev = { ...ev, text: `Subagent ${title} reported back.` };
        }
        this.emit(this.matchEcho(withImages(ev)));
      }
      if (wakingFromBgIdle && !emittedCause && rec.type === "SYSTEM_MESSAGE") {
        const bgNotice = fed.find((e) => e.type === "notice" && /^Background task\b/.test(e.text));
        if (bgNotice && bgNotice.type === "notice") {
          this.emit({ type: "run_cause", text: bgNotice.text });
        }
      }
      if (follower.turn !== before) ended = follower.turn === "ended";
    };

    let paused = false;
    for (const { rec: rawRec, end } of entries) {
      let rec = rawRec;
      if (isTruncatedRecord(rec) && typeof rec.step_index === "number") {
        const step = rec.step_index as number;
        if (fullFile && existsSync(fullFile)) {
          if (!this.fullCache.has(step)) this.syncFull(fullFile);
          const full = this.fullCache.get(step);
          if (full) {
            rec = full;
            this.fullWait = null;
          } else if (!this.fullWait || this.fullWait.step !== step) {
            // Compact line arrived ahead of transcript_full.jsonl: pause before it until the next tick.
            this.fullWait = { step, since: Date.now() };
            paused = true;
            break;
          } else if (Date.now() - this.fullWait.since < FULL_WAIT_MS) {
            paused = true;
            break;
          } else {
            this.fullWait = null;
          }
        }
      }
      if (typeof rec.step_index === "number") {
        const step = rec.step_index;
        for (const k of this.fullCache.keys()) if (k <= step) this.fullCache.delete(k);
        // Flush any DB-only settled steps (e.g. mid-turn CANCELED tools or fatal errors) that preceded `step`.
        if (dbInfo.steps.size > 0) {
          for (const [dbIdx, dbRec] of dbInfo.steps) {
            if (dbIdx >= step) break;
            if (!follower.hasSeen(dbIdx)) processRecord(dbRec);
          }
        }
      }
      processRecord(rec);
      this.offset = end;
    }
    // Advance past blank, unparseable, or skipped oversized trailing lines when not paused on `fullWait`.
    if (!paused) this.offset = next;

    // Flush trailing DB-only settled steps (e.g. step_type=17 `Verification Required` or `Quota reached`
    // that Antigravity never writes to `transcript.jsonl`).
    if (this.fullWait === null && dbInfo.steps.size > 0) {
      for (const [dbIdx, dbRec] of dbInfo.steps) {
        if (dbIdx <= this.lastStepSeen || follower.hasSeen(dbIdx)) continue;
        // Non-fatal retryable ERROR_MESSAGE rows are exported to transcript.jsonl by Antigravity itself.
        if (dbRec.type === "ERROR_MESSAGE" && !dbRec.fatal) continue;
        if (dbRec.type !== "ERROR_MESSAGE" && this.status === "working") continue;
        if (this.status === "working" && dbIdx > this.lastStepSeen + 1) {
          if (!this.dbGapWait || this.dbGapWait.step !== dbIdx) {
            this.dbGapWait = { step: dbIdx, since: Date.now() };
            break;
          }
          if (Date.now() - this.dbGapWait.since < 400) break;
        }
        this.dbGapWait = null;
        processRecord(dbRec);
      }
    }

    if (bgChanged) this.publishBackground();
    if (artifactsChanged && tracker) {
      tracker.scanDisk();
      this.publishArtifacts();
    }
    this.usageNow = follower.usage();
    if (this.activeDbWarning && this.status !== "working" && this.status !== "blocked") {
      this.setQuotaWarning(this.activeDbWarning);
    }
    if (ended && this.running && this.status !== "working" && (this.status !== "blocked" || (this.artifactOnlyBlock && Boolean(this.dismissedArtifactKey)))) {
      this.settle();
    }
  }

  private matchEcho(ev: NormalizedEvent): NormalizedEvent {
    if (ev.type !== "user_message") return ev;
    if (this.backgroundIdle) this.wakeFromBackgroundIdle();
    else if (!this.running) this.runOn();
    if (ev.source === "system" || isSystemEnvelope(ev.text)) return { ...ev, source: "system" };
    const now = Date.now();
    this.sent = this.sent.filter((s) => now - s.at < SENT_TTL_MS);
    const target = norm(ev.text);
    const i = this.sent.findIndex((s) => norm(s.text) === target || norm(imageLines(s.text).text) === target);
    if (i >= 0) {
      const [s] = this.sent.splice(i, 1);
      const qi = this.queued.findIndex((q) => q.id === s!.id);
      if (qi >= 0) {
        this.queued.splice(qi, 1);
        this.publishQueue();
      }
      const { source: _source, ...rest } = ev;
      return { ...rest, clientId: s!.id };
    }
    // Antigravity concatenates multiple queued messages with "\n" into one USER_INPUT record.
    for (let start = 0; start < this.sent.length; start++) {
      let joined = "";
      for (let end = start; end < this.sent.length; end++) {
        const part = imageLines(this.sent[end]!.text).text || this.sent[end]!.text;
        joined = end === start ? part : `${joined}\n${part}`;
        if (end > start && norm(joined) === target) {
          const matched = this.sent.splice(start, end - start + 1);
          const ids = new Set(matched.map((m) => m.id));
          const before = this.queued.length;
          this.queued = this.queued.filter((q) => !ids.has(q.id));
          if (this.queued.length !== before) this.publishQueue();
          const { source: _source, ...rest } = ev;
          return { ...rest, clientId: matched[0]!.id };
        }
      }
    }
    // Mixed merge (e.g. a chat-queued message combined with a terminal-typed one).
    if (this.queued.length) {
      const evLines = ev.text.split("\n").map(norm).filter(Boolean);
      const matchedIds = new Set<string>();
      for (const q of this.queued) {
        const qLines = (imageLines(q.raw).text || q.raw).split("\n").map(norm).filter(Boolean);
        if (!qLines.length) continue;
        for (let k = 0; k <= evLines.length - qLines.length; k++) {
          if (qLines.every((l, j) => evLines[k + j] === l)) {
            matchedIds.add(q.id);
            break;
          }
        }
      }
      if (matchedIds.size) {
        const firstId = this.queued.find((q) => matchedIds.has(q.id))!.id;
        this.queued = this.queued.filter((q) => !matchedIds.has(q.id));
        this.sent = this.sent.filter((s) => !matchedIds.has(s.id));
        this.publishQueue();
        const { source: _source, ...rest } = ev;
        return { ...rest, clientId: firstId };
      }
    }
    return { ...ev, source: "external" };
  }

  // ---------------------------------------------------------------- its dialogs & artifact review

  private isArtifactBlockedStatus(): boolean {
    return this.status === "blocked" && this.statusMessage !== null && /^Approve plan\b/i.test(this.statusMessage);
  }

  private canBypassArtifactBlock(): boolean {
    return this.status === "blocked" && this.ask?.kind !== "prompt" && (this.artifactOnlyBlock || this.isArtifactBlockedStatus());
  }

  private ensureArtifactTracker(): AgyArtifactTracker | null {
    if (!this.dataDir || !this.conversationId) return null;
    if (!this.artifactTracker) {
      this.artifactTracker = new AgyArtifactTracker(this.dataDir, this.conversationId);
    }
    return this.artifactTracker;
  }

  private publishArtifacts(force = false): void {
    const list = this.artifactTracker ? this.artifactTracker.summaryList() : [];
    const key = JSON.stringify(list);
    if (force || key !== this.artifactsKey) {
      this.artifactsKey = key;
      this.emit({ type: "artifacts", artifacts: list });
    }
    const pendingKey = this.artifactTracker?.pendingKey() ?? null;
    if (pendingKey !== this.lastArtifactKey) {
      if (this.dismissedArtifactKey && pendingKey !== this.dismissedArtifactKey) {
        this.dismissedArtifactKey = null;
      }
      this.lastArtifactKey = pendingKey;
    }
  }

  private clearArtifacts(): void {
    this.artifactTracker = null;
    this.artifactOnlyBlock = false;
    this.dismissedArtifactKey = null;
    this.lastArtifactKey = null;
    if (this.artifactsKey !== "[]") {
      this.artifactsKey = "[]";
      this.emit({ type: "artifacts", artifacts: [] });
    }
  }

  private watchAsk(): void {
    if (this.askTimer || this.disposed) return;
    this.askTimer = setTimeout(() => void this.pollAsk(), 0);
    this.askTimer.unref();
  }

  private async pollAsk(): Promise<void> {
    if (!this.disposed && this.status === "blocked" && !this.answering && Date.now() >= this.askHold) {
      const screen = await this.screenText();
      if (this.status === "blocked" && !this.answering && Date.now() >= this.askHold && screen !== null) {
        this.lastScreenSwarm = readAgyScreenSwarm(screen);
        const p = readAgyPrompt(screen);
        this.lastWorkerApproval = p?.kind === "worker_approval" ? p : null;
        if (this.lastScreenSwarm || this.lastWorkerApproval || this.swarmEtag !== null) {
          this.syncSwarm();
        }
        if (p) {
          this.artifactOnlyBlock = false;
          this.showAsk(p);
        } else {
          this.pollArtifactAsk(screen);
        }
      }
    }
    this.askTimer = null;
    if (!this.disposed && this.status === "blocked") {
      this.askTimer = setTimeout(() => void this.pollAsk(), ASK_MS());
      this.askTimer.unref();
    }
  }

  private pollArtifactAsk(screen: string): void {
    const artScreen = readAgyArtifactReview(screen);
    const isArtBlock = this.isArtifactBlockedStatus() || artScreen !== null;
    if (!isArtBlock) {
      this.artifactOnlyBlock = false;
      this.closeAsk();
      return;
    }
    this.tail();
    const tracker = this.ensureArtifactTracker();
    const expected = artScreen?.pendingCount ?? 1;
    if (tracker) {
      tracker.scanDisk(expected);
      this.publishArtifacts();
    }
    const pending = tracker ? tracker.pendingWithContent() : [];
    const key = `artifact:${tracker?.pendingKey() ?? (artScreen?.names.join(",") || "pending")}`;
    this.artifactOnlyBlock = true;
    if (this.dismissedArtifactKey === key) {
      this.closeAsk();
      if (this.running && this.follower?.turn === "ended") this.settle();
      return;
    }
    if (!pending.length) {
      this.closeAsk();
      return;
    }
    this.showAskArtifact(key, pending);
  }

  private async screenPrompt(): Promise<AgyPrompt | null | undefined> {
    const text = await this.screenText();
    return text === null ? undefined : readAgyPrompt(text);
  }

  private matchPendingCommand(screenCommand: string): string | null {
    const pending = this.follower?.pendingCommands() ?? [];
    if (!pending.length) return null;
    const needle = screenCommand.replace(COMPACT_WS, "");
    const truncated = /(?:…|\.\.\.)$/.test(needle) ? needle.replace(/(?:…|\.\.\.)$/, "") : null;
    for (let i = pending.length - 1; i >= 0; i--) {
      const candidate = pending[i]!;
      const norm = candidate.replace(COMPACT_WS, "");
      if (norm === needle || (truncated && truncated.length >= 16 && norm.startsWith(truncated))) return candidate;
    }
    return null;
  }

  private showAsk(p: AgyPrompt | null): void {
    const key = p ? agyPromptKey(p) : null;
    if (this.ask?.kind === "prompt" && key === this.ask.key) {
      this.ask.prompt = p!;
      return;
    }
    this.closeAsk();
    if (!p || !key) return;
    // Pull any freshly-flushed pending tool call so command approvals can recover exact verbatim CommandLine text.
    if (p.kind === "permission") this.tail();
    const id = `tv-ask-${++this.askSeq}`;
    this.ask = { id, key, kind: "prompt", prompt: p };
    this.emit({ type: "ask", ask: this.askOf(id, p) });
  }

  private showAskArtifact(key: string, artifacts: ArtifactEntry[]): void {
    if (this.ask?.kind === "artifact" && this.ask.key === key) {
      this.ask.artifacts = artifacts;
      return;
    }
    this.closeAsk();
    const id = `tv-ask-${++this.askSeq}`;
    this.ask = { id, key, kind: "artifact", artifacts };
    const title = artifacts.length === 1
      ? `Review ${artifacts[0]!.name}`
      : `Review ${artifacts.length} artifacts`;
    this.emit({ type: "ask", ask: { id, kind: "artifact", title, artifacts } });
  }

  private closeAsk(): void {
    if (!this.ask) return;
    this.emit({ type: "ask_closed", id: this.ask.id });
    this.ask = null;
  }

  private askOf(id: string, p: AgyPrompt): Ask {
    if (p.kind === "worker_approval") {
      const isBash = /^(?:bash|run_command|shell)$/i.test(p.toolName);
      const isFile = /^(?:edit|edit_file|write|write_file|replace_file_content|read|read_file)$/i.test(p.toolName);
      const tool = p.target
        ? isBash
          ? { name: "run_command", args: { CommandLine: p.target } }
          : isFile
            ? { name: p.toolName.toLowerCase(), args: { Path: p.target } }
            : { name: p.toolName, args: { target: p.target } }
        : undefined;
      const choices: PermissionChoice[] = [
        { id: "r0", label: `Approve (${p.approveKey})`, kind: "allow", description: `Send ${p.approveKey} to approve this worker action` },
        ...(p.manageKey
          ? [{ id: "r1", label: `Manage / Deny (${p.manageKey})`, kind: "other" as const, description: `Send ${p.manageKey} to open Antigravity's approval manager` }]
          : []),
      ];
      return {
        id,
        kind: "permission",
        title: p.title,
        ...(tool ? { tool } : p.body ? { message: p.body } : {}),
        choices,
      };
    }
    if (p.kind === "question") {
      const options = p.rows.map((r) => ({ label: r.label, ...(r.description ? { description: r.description } : {}) }));
      const title = p.progress && !/^Question 1\/1\b/i.test(p.progress)
        ? `Antigravity has a question (${p.progress.replace(/^Question\s+/i, "").replace(/\s*\(.*$/, "")})`
        : "Antigravity has a question";
      return {
        id,
        kind: "questions",
        title,
        questions: [{ id: "q", question: p.question, options, multiSelect: p.multi, allowOther: Boolean(p.other) }],
      };
    }
    let firstYes = true;
    const choice = (r: AgyRow) => {
      const yes = /^(?:Yes|Allow|Approve|Run|Accept)\b/i.test(r.label);
      const kind = /^(?:No|Deny|Reject|Cancel)\b/i.test(r.label) ? "deny" as const
        : yes && firstYes ? "allow" as const
          : /\b(?:always|don't ask|session|future)\b/i.test(r.label) ? "allow_always" as const : "other" as const;
      if (yes) firstYes = false;
      const formatted = formatAgyChoiceLabel(r.label);
      const desc = [formatted.description, r.description].filter(Boolean).join(" · ");
      return { id: `r${r.stop}`, label: formatted.label, kind, ...(desc ? { description: desc } : {}) };
    };
    if (p.kind === "permission") {
      const parsed = parseAgyPermissionBody(p.title, p.body);
      if (parsed.command) {
        const command = this.matchPendingCommand(parsed.command) ?? parsed.command;
        return {
          id,
          kind: "permission",
          title: p.title,
          ...(parsed.reason ? { message: parsed.reason } : {}),
          tool: { name: "run_command", args: { CommandLine: command } },
          choices: p.rows.map(choice),
        };
      }
    }
    return {
      id,
      kind: "permission",
      title: p.title,
      ...(p.body ? { message: p.body } : {}),
      choices: p.rows.map(choice),
    };
  }

  private async pressKeys(keys: string[]): Promise<void> {
    if (!keys.length) return;
    this.log(`dialog: keys ${keys.join(" ")}`);
    const r = await this.hc(["keys", "--json", this.opts.terminal, ...keys], 10_000);
    if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `hc keys: exit ${r.code}`);
  }

  private async screenShows(what: (p: AgyPrompt) => boolean, ms = 2500): Promise<AgyPrompt> {
    for (const t0 = Date.now(); ; await new Promise((r) => setTimeout(r, 80))) {
      const p = await this.screenPrompt();
      if (p && what(p)) return p;
      if (Date.now() - t0 > ms) throw new Error("Antigravity didn't take the keys: answer in its terminal (Ctrl+Shift+J)");
    }
  }

  private async typeAnswer(text: string): Promise<void> {
    this.log(`dialog: typed ${text.length} chars`);
    const r = await this.hc(["send", "--json", "--force", this.opts.terminal, text.replace(/\s*\n\s*/g, " ").trim()], 20_000);
    if (r.code !== 0) throw new Error(sendError(r.stdout || r.stderr) || `hc send: exit ${r.code}`);
  }

  private async answerAsk(key: string, a: AskAnswer): Promise<void> {
    const p = await this.screenPrompt();
    if (!p || agyPromptKey(p) !== key) throw new Error(CHANGED);
    if (p.kind === "worker_approval") {
      if ("cancelled" in a) return;
      if ("choice" in a && a.choice === "r0") {
        this.lastWorkerApproval = null;
        return this.pressKeys([p.approveKey]);
      }
      if ("choice" in a && a.choice === "r1" && p.manageKey) {
        this.lastWorkerApproval = null;
        return this.pressKeys([p.manageKey]);
      }
      return;
    }
    if ("cancelled" in a) return this.pressKeys(["esc"]);
    if (p.kind === "question") return this.answerQuestion(p, "answers" in a ? a.answers.q : undefined);
    if (!("choice" in a)) return this.pressKeys(["esc"]);
    const row = p.stops.find((r) => `r${r.stop}` === a.choice);
    if (!row) throw new Error(CHANGED);
    const reason = a.message?.trim() ?? "";
    if (reason && p.kind === "permission" && /^(?:No|Deny|Reject)\b/i.test(row.label)) {
      // Highlight No, press Tab to attach rejection feedback, then type & Enter (modes.md).
      const moves = agyMovesTo(p, row);
      if (moves.length) {
        await this.pressKeys(moves);
        await this.screenShows((now) => now.stops.find((r) => r.selected)?.stop === row.stop);
      }
      await this.pressKeys(["tab"]);
      await new Promise((r) => setTimeout(r, 200));
      return this.typeAnswer(reason);
    }
    return this.pressKeys([...agyMovesTo(p, row), "enter"]);
  }

  private async answerQuestion(p: Extract<AgyPrompt, { kind: "question" }>, v: string | string[] | undefined): Promise<void> {
    if (v === undefined) return this.pressKeys(["esc"]);
    const picks = (Array.isArray(v) ? v : [v]).map((x) => x.trim()).filter(Boolean);
    const typed = picks.filter((x) => !p.rows.some((r) => r.label === x)).join(", ");
    if (typed && !p.other) throw new Error("This question takes one of its options only.");
    if (!p.multi) {
      const row = p.rows.find((r) => r.label === picks[0]);
      if (row) return this.pressKeys([...agyMovesTo(p, row), "enter"]);
      if (p.other && typed) {
        await this.pressKeys([...agyMovesTo(p, p.other), "enter"]);
        await new Promise((r) => setTimeout(r, 200));
        return this.typeAnswer(typed);
      }
      return this.pressKeys(["enter"]);
    }
    const keys: string[] = [];
    let at = p.stops.find((r) => r.selected)?.stop ?? 0;
    const move = (to: number) => {
      for (; at !== to; at += to > at ? 1 : -1) keys.push(to > at ? "down" : "up");
    };
    for (const r of p.rows) if (Boolean(r.checked) !== picks.includes(r.label)) {
      move(r.stop);
      keys.push("space");
    }
    if (keys.length) await this.pressKeys(keys);
    if (typed && p.other) {
      const now = await this.screenShows((x) => x.kind === "question");
      await this.pressKeys([...agyMovesTo(now, p.other), "enter"]);
      await new Promise((r) => setTimeout(r, 200));
      await this.typeAnswer(typed);
      await new Promise((r) => setTimeout(r, 200));
    }
    const final = await this.screenPrompt();
    if (final?.kind !== "question") {
      if (!typed) return this.pressKeys(["enter"]);
      return;
    }
    if (final.submit) return this.pressKeys([...agyMovesTo(final, final.submit), "enter"]);
    // In Antigravity 1.5 multi-select without a Submit row, Enter on Write-in... opens the editor instead of submitting.
    if (final.other && final.rows.length && final.stops.find((r) => r.selected)?.stop === final.other.stop) {
      return this.pressKeys([...agyMovesTo(final, final.rows[0]!), "enter"]);
    }
    return this.pressKeys(["enter"]);
  }

  // ---------------------------------------------------------------- models & commands

  private async loadCatalog(force = false): Promise<AgyModelGroup[]> {
    if (!force && this.catalog.length && Date.now() - this.catalogAt < MODELS_TTL_MS) return this.catalog;
    if (this.catalogLoading) return this.catalogLoading;
    const work = (async () => {
      try {
        const list = this.opts.fetchModels ? await this.opts.fetchModels() : await this.runModelsCmd();
        if (list.length) {
          this.catalog = list;
          this.catalogAt = Date.now();
          this.publishEfforts();
        }
        return this.catalog;
      } catch (e) {
        this.log(`agy models: ${(e as Error).message}`);
        return this.catalog;
      } finally {
        this.catalogLoading = null;
      }
    })();
    this.catalogLoading = work;
    return work;
  }

  private runModelsCmd(): Promise<AgyModelGroup[]> {
    return new Promise((resolve) => {
      const apiMode = this.billingNow?.kind === "api" && this.billingNow.provider === "google";
      const args = apiMode
        ? ["--no-server", "--settings", this.agySettingsArg || '{"modelProvider":"gemini"}', "models"]
        : ["models"];
      const p = spawn(this.opts.command || "agy", args, { cwd: this.opts.cwd, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      const timer = setTimeout(() => p.kill(), 12_000);
      p.stdout.on("data", (d) => (stdout += d));
      p.on("error", () => {
        clearTimeout(timer);
        resolve([]);
      });
      p.on("close", (code) => {
        clearTimeout(timer);
        resolve(code === 0 ? parseModelsOutput(stdout) : []);
      });
    });
  }

  /** If Antigravity currently has its `/artifact` review panel or detail reader open, close it back to the `>` prompt. */
  private async ensurePromptFromArtifactOverlay(): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const screen = await this.screenText();
      if (screen === null) return;
      if (readAgyPrompt(screen)) throw new Error(ASKING_CARD);
      if (agyAtPrompt(screen)) return;
      const art = readAgyArtifactReview(screen);
      if (!art || art.surface === "banner") return;
      await this.pressKeys(["esc"]);
      for (let wait = 0; wait < 10; wait++) {
        await new Promise((r) => setTimeout(r, 100));
        const next = await this.screenText();
        if (next && agyAtPrompt(next)) return;
      }
    }
  }

  private async submitArtifactReview(req: ArtifactReviewRequest, askKey?: string | null): Promise<void> {
    this.tail();
    const tracker = this.ensureArtifactTracker();
    if (tracker) {
      tracker.scanDisk(this.isArtifactBlockedStatus() ? 1 : 0);
      this.publishArtifacts();
    }
    const all = tracker?.summaryList() ?? [];
    const pendingNames = all.filter((e) => e.status === "pending").map((e) => e.name);
    const currentKey = askKey ?? (tracker?.pendingKey() ? `artifact:${tracker.pendingKey()}` : null);

    if (req.action === "dismiss") {
      if (currentKey) this.dismissedArtifactKey = currentKey;
      this.closeAsk();
      await this.ensurePromptFromArtifactOverlay().catch(() => {});
      if (this.running && this.follower?.turn === "ended") this.settle();
      return;
    }

    const payload = formatArtifactReviewSubmission(req, pendingNames, all[0]?.name ?? null);
    await this.ensurePromptFromArtifactOverlay();
    this.log(`artifact review: ${req.action}${req.artifact ? ` (${req.artifact})` : ""}`);
    const r = await this.hc(["send", "--json", "--force", this.opts.terminal, payload], 70_000);
    if (r.code !== 0) {
      throw new Error(`Couldn't submit artifact review: ${sendError(r.stdout || r.stderr) || `hc exit ${r.code}`}`);
    }
    this.closeAsk();
    this.dismissedArtifactKey = null;
    this.artifactOnlyBlock = false;
    if (tracker) {
      if (req.action === "approve_all") {
        for (const name of pendingNames) tracker.applyDecision(name, "approved");
      } else if (req.action === "approve") {
        tracker.applyDecision(req.artifact || pendingNames[0] || all[0]?.name || "", "approved");
      } else if (req.action === "reject") {
        tracker.applyDecision(req.artifact || pendingNames[0] || all[0]?.name || "", "rejected");
      }
      this.publishArtifacts();
    }
  }

  /** Dismiss Antigravity CLI's inline feedback survey (`[0] Skip`, falling back to `Esc`) and wait for the `>` composer. */
  private async dismissSurveyOnScreen(initialScreen: string): Promise<string> {
    let screen = initialScreen;
    const survey = readAgyFeedbackSurvey(screen);
    if (!survey) return screen;
    this.log(`dismissing inline CLI feedback survey (${survey.skipKey})`);
    await this.pressKeys([survey.skipKey]);
    this.feedbackSurveyOnScreen = false;
    for (let wait = 0; wait < 15; wait++) {
      await new Promise((r) => setTimeout(r, 80));
      const next = await this.screenText();
      if (next !== null) {
        screen = next;
        if (!readAgyFeedbackSurvey(next) && agyAtPrompt(next)) return screen;
        if (wait === 7 && readAgyFeedbackSurvey(next)) {
          await this.pressKeys(["esc"]).catch(() => {});
        }
      }
    }
    return screen;
  }

  /**
   * Unconditionally inspect the live TUI screen before an idle/error send so any unpolled
   * dialog card is surfaced immediately, any inline CLI feedback survey (`[1]..[0] Skip`) or
   * open `/artifact` reader is closed back to the `>` composer, any interactive slash menu
   * (`/config`, `/permissions`, `/diff`…) refuses cleanly instead of swallowing the paste,
   * and `--force` is returned when sending across a settled `"error"` status at the prompt.
   */
  private async ensureReadyAfterErrorOrSurvey(): Promise<boolean> {
    if (this.isMainWorking()) return false;
    let screen = await this.screenText();
    if (screen === null) return false;
    const prompt = readAgyPrompt(screen);
    if (prompt) {
      if (prompt.kind === "worker_approval") this.syncWorkerApprovalFromScreen(screen);
      else this.showAsk(prompt);
      throw new Error(ASKING_CARD);
    }
    if (readAgyFeedbackSurvey(screen)) {
      screen = await this.dismissSurveyOnScreen(screen);
    }
    const art = readAgyArtifactReview(screen);
    if (art && art.surface !== "banner") {
      await this.pressKeys(["esc"]);
      for (let wait = 0; wait < 10; wait++) {
        await new Promise((r) => setTimeout(r, 100));
        const next = await this.screenText();
        if (next !== null) {
          screen = next;
          if (agyAtPrompt(next)) break;
        }
      }
    }
    if (readAgyPrompt(screen)) {
      const p2 = readAgyPrompt(screen)!;
      if (p2.kind === "worker_approval") this.syncWorkerApprovalFromScreen(screen);
      else this.showAsk(p2);
      throw new Error(ASKING_CARD);
    }
    if (agyHasOverlay(screen)) {
      throw new Error(MENU_OPEN);
    }
    return this.status === "error" && agyAtPrompt(screen) && !readAgyPrompt(screen);
  }

  /**
   * Verify after `hc send` exits 0 that Antigravity actually accepted the prompt (either a
   * `USER_INPUT` step landed in `transcript.jsonl`, or the TUI entered `working`/`blocked`).
   * Self-heals once if a late inline feedback survey swallowed the paste or if bracketed paste
   * left the draft unsubmitted in `> ...`; otherwise emits `send_failed` so ChatView rolls back
   * the optimistic bubble, settles `"Working"` back to `"idle"`, and retains the draft to retry.
   */
  private watchSentAcceptance(
    sent: { id: string; text: string; at: number; file?: string | null; stepBefore?: number },
    sendText: string,
    opts: { restoreQueuedText?: string } = {},
  ): void {
    const controller = new AbortController();
    this.sendVerifyControllers.add(controller);
    const signal = controller.signal;
    void (async () => {
      try {
        const timeoutMs = SEND_VERIFY_MS();
        const stepMs = Math.min(350, Math.max(40, Math.round(timeoutMs / 5)));
        let startAt = Date.now();
        let retriedSurvey = false;
        let retriedEnter = false;

        const accepted = (): boolean => {
          this.tail();
          if (!this.sent.includes(sent)) return true;
          if (typeof sent.stepBefore === "number" && this.lastStepSeen > sent.stepBefore) return true;
          if (this.running || this.isMainWorking() || this.status === "blocked") return true;
          return false;
        };

        const failSend = (reason: string): void => {
          if (!this.sent.includes(sent)) return;
          this.sent = this.sent.filter((x) => x !== sent);
          if (opts.restoreQueuedText !== undefined) {
            this.emit({ type: "editor_text", text: opts.restoreQueuedText });
            this.emit({ type: "notice", level: "error", source: "host", text: `Couldn't send the queued message: ${reason}` });
          } else {
            this.emit({ type: "send_failed", clientId: sent.id, reason });
          }
        };

        while (!signal.aborted && !this.disposed) {
          if (!(await this.sleepAbortable(stepMs, signal))) return;
          if (!this.live || !this.agyRuns() || (sent.file !== undefined && sent.file !== this.file)) return;
          if (accepted()) return;

          const screen = await this.screenText();
          if (signal.aborted || this.disposed) return;
          if (!this.live || !this.agyRuns() || (sent.file !== undefined && sent.file !== this.file)) return;
          if (accepted()) return;
          if (screen === null) continue;

          // Active spinner or `esc to cancel` footer means the TUI accepted the turn even before status/JSONL flushed.
          if (readAgyWorkingStatus(screen) !== null || /\besc to cancel\b/i.test(screen)) {
            if (this.backgroundIdle && !this.running) this.wakeFromBackgroundIdle();
            return;
          }

          const prompt = readAgyPrompt(screen);
          if (prompt) {
            if (prompt.kind === "worker_approval") this.syncWorkerApprovalFromScreen(screen);
            else this.showAsk(prompt);
            failSend(ASKING_CARD);
            return;
          }

          if (!retriedSurvey && readAgyFeedbackSurvey(screen)) {
            retriedSurvey = true;
            const after = await this.dismissSurveyOnScreen(screen);
            if (signal.aborted || this.disposed || accepted()) return;
            if (!readAgyFeedbackSurvey(after) && !readAgyPrompt(after) && !agyHasOverlay(after)) {
              const force = this.status === "error" && agyAtPrompt(after);
              const sendArgs = force
                ? ["send", "--json", "--force", this.opts.terminal, sendText]
                : ["send", "--json", this.opts.terminal, sendText];
              this.log("retrying send after late inline CLI feedback survey dismissal");
              const rr = await this.hc(sendArgs, 70_000);
              if (signal.aborted || this.disposed || accepted()) return;
              if (rr.code !== 0) {
                failSend(sendError(rr.stdout || rr.stderr) || `hc exit ${rr.code}`);
                return;
              }
              startAt = Date.now();
              continue;
            }
          }

          if (!retriedEnter && agyComposerHasDraft(screen, sent.text)) {
            retriedEnter = true;
            this.log("submitting unsubmitted draft in composer with enter");
            await this.pressKeys(["enter"]).catch(() => {});
            startAt = Date.now();
            continue;
          }

          if (Date.now() - startAt >= timeoutMs) {
            if (accepted()) return;
            const warn = this.resolveActiveWarning(readAgyQuotaWarning(screen));
            if (warn) this.setQuotaWarning(warn);
            const reason = agyHasOverlay(screen)
              ? MENU_OPEN
              : warn
                ? `${warn.title}: ${warn.message}`
                : DROPPED_SEND;
            this.log(`send not accepted by TUI after ${Date.now() - sent.at}ms: ${reason}`);
            failSend(reason);
            return;
          }
        }
      } finally {
        this.sendVerifyControllers.delete(controller);
      }
    })();
  }

  private async typeInlineCommand(line: string, check: (bar: ReturnType<typeof readAgyStatusBar>) => boolean): Promise<void> {
    if (!this.live) throw new AgentError("Antigravity's terminal has ended.", true);
    if (this.forking) throw new Error(forkingNow("Antigravity"));
    if (!this.agyRuns()) throw new Error("Antigravity isn't running in its terminal. Start it there (Ctrl+Shift+J flips to it).");
    const artifactBypass = this.canBypassArtifactBlock();
    if (this.status === "blocked" && !artifactBypass) throw new Error(this.ask ? ASKING_CARD : ASKING);
    if (artifactBypass) await this.ensurePromptFromArtifactOverlay();
    const errorBypass = await this.ensureReadyAfterErrorOrSurvey();
    const force = artifactBypass || errorBypass;
    const before = await this.screenText();
    let sent: { code: number | null; out: string } | null = null;
    let sentAt = 0;
    const sendArgs = force ? ["send", "--json", "--force", this.opts.terminal, line] : ["send", "--json", this.opts.terminal, line];
    void this.hc(sendArgs, 70_000).then((r) => {
      sent = { code: r.code, out: r.stdout || r.stderr };
      sentAt = Date.now();
    });
    for (const t0 = Date.now(); Date.now() - t0 < 75_000; ) {
      await new Promise((res) => setTimeout(res, 250));
      const done = sent as { code: number | null; out: string } | null;
      if (done && done.code !== 0) throw new Error(`Couldn't type into the terminal: ${sendError(done.out) || `hc exit ${done.code}`}`);
      const after = await this.screenText();
      if (after !== null) {
        const answer = commandAnswer(newLines(before, after));
        if (answer && "refused" in answer) throw new Error(`Antigravity: ${answer.refused}`);
        if (answer || check(readAgyStatusBar(after))) return;
      }
      if (done && Date.now() - sentAt > 1000) return;
    }
  }

  // ---------------------------------------------------------------- the adapter

  async start(session: string | null, host: AdapterHost): Promise<StartInfo> {
    this.host = host;
    this.started = false;
    // Block live tailing from syncFromScreen()/onStatus() during startup so historical steps
    // are loaded once through history() instead of replaying live into activityLog and startup notices.
    this.awaitingHistory = true;
    this.watch();
    await Promise.race([this.snapshot, new Promise((r) => setTimeout(r, 5000))]);
    if (!this.live) throw new AgentError(`Terminal ${this.opts.terminal} has ended.`, true);
    this.refreshBilling();
    // Warm the model catalog in the background so effort tiers and model names populate quickly.
    void this.loadCatalog();
    await this.checkSession();
    this.refreshBilling();
    if (!this.file && session && existsSync(session)) {
      this.file = session;
      this.emit({ type: "session", id: this.conversationId, file: session });
    }
    if (!this.file) this.log("no Antigravity conversation found yet: waiting for one");
    await this.syncFromScreen();
    if (!this.modelNow || !this.effortNow || !this.modeNow) {
      const tui = this.tuiPid();
      const start = tui ? startingState(this.io.argv(tui), this.defaultDataDir()) : null;
      if (!this.modelNow && start?.model) {
        const parsed = parseModelLabel(start.model);
        const info = modelInfoOf(start.model, this.catalog);
        // If `settings.json` stored a display label like "Gemini 4 Neon (XHigh)", keep its clean name.
        const name = start.model.includes(" ") ? parsed.name : info.info.name;
        this.emit({ type: "model", model: { ...info.info, name } });
      }
      if (!this.effortNow && start?.effort) this.emit({ type: "thinking", level: start.effort });
      if (!this.modeNow && start?.mode) this.emit({ type: "permission_mode", mode: start.mode });
      else if (!this.modeNow && this.agyRuns()) this.emit({ type: "permission_mode", mode: "default" });
    }
    this.tailTimer = setInterval(() => this.tail(), TAIL_MS());
    this.tailTimer.unref();
    this.sessionTimer = setInterval(() => {
      void this.checkSession();
      this.syncSwarm();
      if (!this.isMainWorking() && this.status !== "blocked" && !this.answering) void this.syncFromScreen();
    }, SESSION_MS());
    this.sessionTimer.unref();
    const streaming = this.status === "working" || this.status === "blocked";
    if (streaming) this.running = true;
    const hasHistory = Boolean(this.file && (existsSync(this.file) || inheritedRecords(this.file).length));
    this.started = true;
    this.awaitingHistory = Boolean(session) || hasHistory;
    if (this.status === "blocked") this.watchAsk();
    else if (this.status === "working" && !this.awaitingHistory) this.watchWorkStatus();
    return { streaming, hasHistory };
  }

  async history(): Promise<NormalizedEvent[]> {
    this.awaitingHistory = false;
    const file = this.file;
    // A fork's steps from before it (its own transcript starts after them; none yet before its first message).
    const inherited = file ? inheritedRecords(file) : [];
    if (!file || (!existsSync(file) && !inherited.length)) {
      if (this.status === "working" && this.running) this.watchWorkStatus();
      return [];
    }
    resetTailCursor(this.tailCursor);
    resetTailCursor(this.fullTailCursor);
    this.tailGuard.reset();
    let entries: Array<{ rec: Rec; end: number }> = [];
    let next = 0;
    try {
      ({ entries, next } = this.readRecords(file, 0, this.tailCursor));
    } catch {}
    this.offset = next;
    this.fullOffset = 0;
    this.fullCache.clear();
    this.fullWait = null;
    const parsed: Rec[] = [];
    const truncated = new Set<number>();
    for (const { rec } of entries) {
      parsed.push(rec);
      if (isTruncatedRecord(rec) && typeof rec.step_index === "number") truncated.add(rec.step_index);
    }
    parsed.unshift(...inherited);
    const fullFile = fullTranscriptPath(file);
    if (fullFile && existsSync(fullFile)) {
      if (truncated.size > 0) {
        this.syncFull(fullFile, truncated);
      } else {
        try {
          this.fullOffset = statSync(fullFile).size;
        } catch {}
      }
    }
    const past = new AgyTranscriptFollower({ history: true, catalog: () => this.catalog });
    const tracker = this.ensureArtifactTracker();
    this.bgTracker.clear();
    this.sawTranscriptPlan = false;
    this.screenPlanKey = "";
    this.lastStepSeen = -1;
    this.dbGapWait = null;
    this.activeDbWarning = null;

    const transcriptSteps = new Set<number>();
    let maxTranscriptStep = -1;
    for (const rec of parsed) {
      if (typeof rec.step_index === "number") {
        transcriptSteps.add(rec.step_index);
        if (rec.step_index > maxTranscriptStep) maxTranscriptStep = rec.step_index;
      }
    }
    const dbInfo = readAgyDbSpecialSteps(agyConversationDbPath(file));
    const merged: Rec[] = [...parsed];
    if (dbInfo.steps.size > 0) {
      for (const [dbIdx, dbRec] of dbInfo.steps) {
        if (transcriptSteps.has(dbIdx)) continue;
        if (dbRec.type === "ERROR_MESSAGE" && !dbRec.fatal && dbIdx > maxTranscriptStep) continue;
        if (dbRec.type !== "ERROR_MESSAGE" && dbIdx > maxTranscriptStep && this.status === "working") continue;
        merged.push(dbRec);
      }
      merged.sort((a, b) => {
        const sa = typeof a.step_index === "number" ? a.step_index : Number.MAX_SAFE_INTEGER;
        const sb = typeof b.step_index === "number" ? b.step_index : Number.MAX_SAFE_INTEGER;
        return sa - sb;
      });
    }

    const out: NormalizedEvent[] = [];
    const now = new Map<string, NormalizedEvent>();
    for (const rec of merged) {
      const full = typeof rec.step_index === "number" ? this.fullCache.get(rec.step_index) ?? rec : rec;
      if (typeof full.step_index === "number" && full.step_index > this.lastStepSeen) {
        this.lastStepSeen = full.step_index;
      }
      if (full.type === "ERROR_MESSAGE" && full.fatal) {
        this.activeDbWarning = warningFromDbErrorRecord(full);
      } else if (full.type === "USER_INPUT" || full.type === "PLANNER_RESPONSE" || full.type === "SHELL_EXEC") {
        this.activeDbWarning = null;
      }
      tracker?.feed(full);
      const pendingCall = full.type === "GENERIC" ? past.peekPending() : null;
      this.bgTracker.observeRecord(full, pendingCall);
      for (const ev of past.feed(full)) {
        if (ev.type === "plan") this.sawTranscriptPlan = true;
        if (ev.type === "model" || ev.type === "thinking") now.set(ev.type, ev);
        else out.push(withImages(ev));
      }
    }
    this.fullCache.clear();
    for (const ev of now.values()) this.emit(ev);
    if (this.activeDbWarning && this.status !== "working" && this.status !== "blocked") {
      this.setQuotaWarning(this.activeDbWarning);
    }
    if (tracker) {
      tracker.scanDisk(this.isArtifactBlockedStatus() ? 1 : 0);
      this.publishArtifacts(true);
    }
    if (this.lastScreenBg) {
      const hasActiveSwarm = Boolean(this.lastScreenSwarm?.title && !this.lastScreenSwarm.done)
        || Boolean(this.lastScreenSwarm?.agents.some((a) => a.swarmWorker));
      this.bgTracker.syncScreen(this.lastScreenBg, Date.now(), { dropStale: true });
      this.bgTracker.syncScreenSubagents(
        this.lastScreenSwarm,
        this.lastScreenBg.atMainScreen,
        hasActiveSwarm,
        this.lastScreenSubagentCount,
        Date.now(),
        { dropStale: true },
      );
    }
    this.publishBackground();
    this.usageNow = past.usage();
    if (this.usageNow.contextTokens !== null) queueMicrotask(() => this.emit({ type: "turn_end" }));
    past.setLive();
    this.follower = past;
    if (this.status === "working" && this.running) this.watchWorkStatus();
    return out;
  }

  async prompt(p: { id: string; text: string; images: ImageBlock[]; mode: PromptMode; busy: boolean; noBang?: boolean }): Promise<{ disposition: Disposition }> {
    if (!this.live) throw new AgentError("Antigravity's terminal has ended.", true);
    if (this.forking) throw new Error(forkingNow("Antigravity"));
    if (!this.agyRuns()) throw new Error("Antigravity isn't running in its terminal. Start it there (Ctrl+Shift+J flips to it).");
    const artifactBypass = this.canBypassArtifactBlock();
    if (this.status === "blocked" && !artifactBypass) throw new Error(this.ask ? ASKING_CARD : ASKING);
    const trimmed = p.text.trim();
    const btw = parseBtwCommand(trimmed);
    if (btw) {
      if (p.images.length) throw new Error("Images go with a message, not /btw.");
      if (btw.question) await this.btw.ask(btw.question);
      else this.btw.openLatest();
      return { disposition: "handled" };
    }
    const bang = !p.noBang && !/[\r\n]/.test(trimmed) && trimmed.length <= 4000 ? /^!\s*([^\s=!].*)$/.exec(trimmed) : null;
    if (bang && this.isMainWorking()) throw new Error(BUSY);
    const command = Boolean(bang) || /^\/\S/.test(trimmed);
    if (command && p.images.length) throw new Error("Images go with a message, not a command: send them on their own or with words.");
    if (artifactBypass) {
      await this.ensurePromptFromArtifactOverlay();
    }
    if (bang) {
      await this.ensureReadyAfterErrorOrSurvey();
      // `hc send` bracketed-pastes `!cmd`, which `agy` treats as a literal LLM prompt instead of
      // opening bash mode; type raw `!` over `hc connect` (`terminal.attach`), verify bash mode,
      // then paste the command and press Enter. Antigravity CLI keeps `!` shell output on its TUI
      // screen without writing `SHELL_EXEC` to `transcript.jsonl`, so we mirror it live into a
      // standalone `you-bash-live-*` Bash card by observing `hc read` against the pre-run screen.
      const cmd = bang[1]!.trim();
      const { before } = await sendAgyBang({ hc: this.opts.hc, terminal: this.opts.terminal, command: cmd });
      this.startBangRun(cmd, before);
      return { disposition: "handled" };
    }
    if (p.images.length && !this.opts.sentDir) throw new Error(NO_IMAGES);
    const files = p.images.length ? saveImages(this.opts.sentDir!, p.images) : [];
    const text = files.length ? withImageLines(p.text, files) : p.text;
    const display = p.text.trim() || (p.images.length === 1 ? "[1 image]" : `[${p.images.length} images]`);
    // Hold steering messages locally while Antigravity is working so they stay cleanly editable/removable
    // in the chat UI and can be flushed on demand via Send immediately or drained when the turn settles.
    // When paused only for artifact review at the `>` prompt, deliver directly instead of holding in the queue.
    if (p.busy && !command && !artifactBypass) {
      this.queued.push({ id: p.id, text: display, raw: p.text, sendText: text });
      this.publishQueue();
      return { disposition: "queued" };
    }
    const errorBypass = await this.ensureReadyAfterErrorOrSurvey();
    const forceSend = artifactBypass || errorBypass;
    const sent = { id: p.id, text: p.text, at: Date.now(), file: this.file, stepBefore: this.lastStepSeen };
    if (!command) this.sent.push(sent);
    const sendArgs = forceSend
      ? ["send", "--json", "--force", this.opts.terminal, text]
      : ["send", "--json", this.opts.terminal, text];
    const r = await this.hc(sendArgs, 70_000);
    if (r.code !== 0) {
      this.sent = this.sent.filter((x) => x !== sent);
      throw new Error(`Couldn't type into the terminal: ${sendError(r.stdout || r.stderr) || `hc exit ${r.code}`}`);
    }
    if (artifactBypass) {
      this.closeAsk();
    }
    if (command) return { disposition: "handled" };
    this.watchSentAcceptance(sent, text);
    return { disposition: "started" };
  }

  async clearQueue(): Promise<string[]> {
    const restored = this.queued.map((q) => q.raw);
    this.clearQueued();
    return restored;
  }

  canRemoveQueued(id: string): boolean {
    return this.queued.some((q) => q.id === id);
  }

  async removeQueued(id: string): Promise<boolean> {
    const idx = this.queued.findIndex((q) => q.id === id);
    if (idx < 0) return false;
    this.queued.splice(idx, 1);
    this.publishQueue();
    return true;
  }

  // ---------------------------------------------------------------- /fork (from an earlier message)
  //
  // As a person would in the TUI: /fork (a copy of the conversation; the TUI moves to it, the original stays as it
  // was), then /rewind in the copy to that message (Antigravity's rewind is the conversation's only, the files are
  // left as they are, and it's saved at once; the message goes back in the input). The row picked is checked against
  // what /rewind puts in the input. Before the first message there's nothing to keep: /clear. The copy's history is
  // its parent's up to the fork (inheritedRecords).

  /** The person's messages in the conversation, oldest first (id: the step; raw: as /rewind shows it, image lines and all). */
  private points(): { id: string; text: string; raw: string }[] {
    const file = this.file;
    if (!file) return [];
    const records = withoutRewound([...inheritedRecords(file), ...transcriptRecords(file)]);
    const out: { id: string; text: string; raw: string }[] = [];
    for (const r of records) {
      if (r.type !== "USER_INPUT" || stepOf(r) === null || (r.source && r.source !== "USER_EXPLICIT")) continue;
      const raw = typeof r.content === "string" ? extractUserText(r.content) : "";
      if (!raw) continue;
      out.push({ id: String(stepOf(r)), text: imageLines(raw).text, raw });
    }
    return out;
  }

  async forkPoints(): Promise<ForkPoint[]> {
    return this.points().map(({ id, text }) => ({ id, text }));
  }

  async fork(point: string): Promise<{ text: string }> {
    refuseFork({ agent: "Antigravity", live: this.live, runs: this.agyRuns(), forking: this.forking, status: this.backgroundIdle ? "idle" : this.status, asking: this.ask ? ASKING_CARD : ASKING });
    if (!this.file || !this.conversationId) throw new Error("Antigravity has no conversation in its terminal yet.");
    const points = this.points();
    const i = points.findIndex((p) => p.id === point);
    if (i < 0) throw new Error("That message isn't in this conversation any more");
    const p = points[i]!;
    const original = this.conversationId;
    this.forking = true;
    try {
      // Typing goes after what's in its input: it's empty, at the prompt.
      const screen = await this.screenText();
      refuseInput("Antigravity", screen === null ? null : agyComposerDraft(screen));
      this.log(`fork: before step ${p.id}${i ? "" : " (the first message)"}`);
      const moved = () => {
        const id = this.boundId();
        return id !== null && id !== original;
      };
      if (i === 0) {
        await this.typeCommand("/clear", moved);
        await this.bindNow();
        return { text: p.text };
      }
      await this.typeCommand("/fork", moved);
      const copy = this.boundId()!;
      try {
        if (!(await this.screenUntil((s) => (agyComposerDraft(s) === "" ? true : null), 5000))) throw new Error("its prompt didn't come back after /fork");
        const label = agyRewindRow(p.raw);
        await this.rewindTo(p.raw, points.slice(i + 1).filter((q) => sameRow(agyRewindRow(q.raw), label)).length);
      } catch (e) {
        await this.backTo(original, copy, p.raw);
        throw new Error(forkFailed("Antigravity", (e as Error).message, "It's on this conversation as before (/fork, then /rewind in the copy, forks by hand)."));
      }
      await this.clearInput(p.raw);
      await this.bindNow();
      return { text: p.text };
    } finally {
      this.forking = false;
    }
  }

  /** The conversation the TUI has open now (its lock or database), or null. */
  private boundId(): string | null {
    const fg = this.fg;
    return fg ? bindConversation(fg.pid, this.io).id : null;
  }

  /** The chat on the conversation the TUI has open (a check already running finishes first). */
  private async bindNow(): Promise<void> {
    for (const t0 = Date.now(); this.binding && Date.now() - t0 < 3000; ) await new Promise((r) => setTimeout(r, 50));
    await this.checkSession(true);
  }

  /** Typed into the terminal as a command (pasted, then Enter), until `done()` says it went through. */
  private typeCommand(text: string, done: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> {
    this.log(`fork: typed ${text.split(" ")[0]}`);
    return typeUntil({ hc: this.opts.hc, terminal: this.opts.terminal, text, done, error: sendError, ms });
  }

  /** The screen once `f` finds what it looks for there, or null after `ms`. */
  private async screenUntil<T>(f: (screen: string) => T | null, ms: number): Promise<T | null> {
    for (const t0 = Date.now(); ; await new Promise((r) => setTimeout(r, 60))) {
      const s = await this.screenText();
      const v = s === null ? null : f(s);
      if (v !== null) return v;
      if (Date.now() - t0 > ms) return null;
    }
  }

  /** /rewind, its cursor stepped up from "(current)" to that message (`later` rows after it that look the same stepped over), Enter. */
  private async rewindTo(raw: string, later: number): Promise<void> {
    const shown = async () => {
      const s = await this.screenText();
      return s !== null && readAgyRewindList(s) !== null;
    };
    await this.typeCommand("/rewind", shown, 4000).catch((e: Error) => {
      throw new Error(/didn't go through/.test(e.message) ? "its /rewind list didn't open" : e.message);
    });
    const list: RewindList | null = await this.screenUntil(readAgyRewindList, 1500);
    if (!list) throw new Error("its /rewind list didn't open");
    await stepToRow({
      list, read: readAgyRewindList, until: (f, ms) => this.screenUntil(f, ms), keys: (k) => this.pressKeys(k),
      label: agyRewindRow(raw), later, max: REWIND_MAX,
      pick: async () => {
        await this.pressKeys(["enter"]);
        const draft = await this.screenUntil((s) => (readAgyRewindList(s) ? null : agyComposerDraft(s) || null), 4000);
        if (draft === null) throw new Error("its /rewind didn't put the message back in its input");
        if (!sameDraft(draft, raw)) throw new Error("its /rewind went back to another message");
        return null;
      },
    });
  }

  /** The message /rewind put back in the TUI's input goes (it's the chat composer's now): Ctrl+U takes a line. */
  private async clearInput(text: string): Promise<void> {
    const keys = Math.min(2 * text.split("\n").length + 2, 400);
    for (let tries = 0; tries < 3; tries++) {
      await this.pressKeys(Array.from({ length: keys }, () => "ctrl+u"));
      if ((await this.screenUntil((s) => (agyComposerDraft(s) === "" ? true : null), 1000)) !== null) return;
    }
    this.log("fork: Antigravity's input still has the message");
  }

  /** After a fork that went wrong: its list closed, its input as it was, and the TUI on the conversation it was on (the copy stays, unused). */
  private async backTo(original: string, copy: string, raw: string): Promise<void> {
    try {
      for (let i = 0; i < 4; i++) {
        const s = await this.screenText();
        if (s === null || !readAgyRewindList(s)) break;
        await this.pressKeys(["esc"]);
        await new Promise((r) => setTimeout(r, 300));
      }
      const s = await this.screenText();
      if (s && agyComposerDraft(s)) await this.clearInput(raw);
      if (this.boundId() === copy) await this.typeCommand(`/resume ${original}`, () => this.boundId() === original);
    } catch (e) {
      this.log(`fork: back to ${original}: ${(e as Error).message}`);
    }
    await this.bindNow();
  }

  readonly nativeForkToTab = false;

  canForkQueued(): boolean {
    return this.live && !this.disposed && !this.quitSaid;
  }

  /**
   * Opens a sibling Antigravity tab (`agy -i <prompt>`) carrying current model/effort/mode and
   * a one-line link to this conversation's transcript so the new agent can read prior context on demand.
   */
  async planForkToTab(p: { text: string; images: ImageBlock[]; imagePaths: string[] }): Promise<ForkToTabPlan> {
    if (p.images.length && !this.opts.sentDir) throw new Error(NO_IMAGES);
    const files = p.images.length ? saveImages(this.opts.sentDir!, p.images) : [];
    const body = files.length ? withImageLines(p.text, files) : p.text;
    const ref = this.file
      ? `[Forked from conversation ${this.conversationId ?? ""}: prior transcript at ${this.file} — read it if you need earlier context.]`
      : this.conversationId
        ? `[Forked from conversation ${this.conversationId} — inspect it if you need earlier context.]`
        : "";
    const prompt = ref ? (body.trim() ? `${ref}\n\n${body}` : ref) : body;
    const group = this.modelNow ? findModelGroup(this.catalog, this.modelNow) : undefined;
    const modelArg = group ? (this.effortNow ? group.variants[this.effortNow] : null) ?? group.defaultId : this.modelNow;
    const effortArg = this.effortNow && (EFFORT_ORDER as readonly string[]).includes(this.effortNow) ? this.effortNow : null;
    const cliModes = new Set(["accept-edits", "auto", "plan"]);
    const modeArg = this.modeNow && cliModes.has(this.modeNow) ? this.modeNow : null;
    const argv = [this.opts.command];
    if (modelArg) argv.push("--model", modelArg);
    if (effortArg) argv.push("--effort", effortArg);
    if (modeArg) argv.push("--mode", modeArg);
    argv.push("-i", prompt);
    return { kind: "terminal", argv, folder: this.opts.cwd, name: "antigravity", nativeFork: false };
  }

  canSendQueuedNow(): boolean {
    return this.live && !this.disposed && !this.quitSaid && this.status !== "blocked" && this.queued.length > 0;
  }

  /** Flush held steering message(s) into Antigravity now and press its send-immediately shortcut (default `alt+m`). */
  async sendQueuedNow(id?: string): Promise<boolean> {
    if (!this.live) throw new AgentError("Antigravity's terminal has ended.", true);
    if (!this.agyRuns()) throw new Error("Antigravity isn't running in its terminal. Start it there (Ctrl+Shift+J flips to it).");
    if (this.status === "blocked") throw new Error(this.ask ? ASKING_CARD : ASKING);
    const batch = id ? this.queued.filter((q) => q.id === id) : [...this.queued];
    if (!batch.length) return false;
    const batchIds = new Set(batch.map((q) => q.id));
    this.queued = this.queued.filter((q) => !batchIds.has(q.id));
    this.publishQueue();
    const sentEntries = batch.map((q) => ({ id: q.id, text: q.raw, at: Date.now() }));
    this.sent.push(...sentEntries);
    const payload = batch.map((q) => q.sendText).join("\n");
    const sr = await this.hc(["send", "--json", this.opts.terminal, payload], 70_000);
    if (sr.code !== 0) {
      const sentSet = new Set(sentEntries);
      this.sent = this.sent.filter((x) => !sentSet.has(x));
      this.queued = [...batch, ...this.queued];
      this.publishQueue();
      throw new Error(`Couldn't type into the terminal: ${sendError(sr.stdout || sr.stderr) || `hc exit ${sr.code}`}`);
    }
    if (this.isMainWorking()) {
      const screen = await this.screenText();
      const key = (screen ? readAgySendNowKey(screen) : null) ?? "alt+m";
      this.log(`queue: send now via ${key}`);
      const kr = await this.hc(["keys", "--json", this.opts.terminal, key], 10_000);
      if (kr.code !== 0) throw new Error((kr.stderr || kr.stdout).trim() || `hc keys: exit ${kr.code}`);
    }
    return true;
  }

  abort(): void {
    this.abortRequested = true;
    void this.hc(["interrupt", "--json", this.opts.terminal], 10_000).then((r) => {
      if (r.code !== 0) this.log(`interrupt: ${(r.stderr || r.stdout).trim()}`);
    });
  }

  answer(askId: string, a: AskAnswer): void {
    const ask = this.ask;
    const what = "choice" in a
      ? `choice ${a.choice}${a.message ? " with a reason" : ""}`
      : "artifactAction" in a
        ? `artifact:${a.artifactAction}${a.artifact ? `(${a.artifact})` : ""}`
        : Object.keys(a).join(",");
    if (!ask || ask.id !== askId) {
      this.log(`dialog: ${what} for ${askId}, not the open one (${ask?.id ?? "none"})`);
      return;
    }
    const label = ask.kind === "artifact" ? "artifact" : ask.prompt.kind;
    this.log(`dialog: ${label} ${askId}: ${what}`);
    this.ask = null;
    this.answering = true;
    const work = ask.kind === "artifact"
      ? this.submitArtifactReview(
          "artifactAction" in a
            ? { action: a.artifactAction, ...(a.artifact ? { artifact: a.artifact } : {}), ...(a.message ? { message: a.message } : {}) }
            : { action: "dismiss" },
          ask.key,
        )
      : this.answerAsk(ask.key, a);
    void work
      .catch((e: Error) => this.emit({ type: "notice", level: "warning", source: "host", text: `Couldn't answer in Antigravity's terminal: ${e.message}` }))
      .finally(() => {
        this.answering = false;
        this.askHold = Date.now() + ASK_SETTLE_MS;
        if (label === "worker_approval" && !this.disposed) this.syncSwarm();
      });
  }

  readArtifact(name: string): ArtifactEntry | null {
    const tracker = this.ensureArtifactTracker();
    if (!tracker) return null;
    tracker.scanDisk();
    return tracker.readArtifact(name);
  }

  async artifactReview(req: ArtifactReviewRequest): Promise<void> {
    if (!this.live) throw new AgentError("Antigravity's terminal has ended.", true);
    if (!this.agyRuns()) throw new Error("Antigravity isn't running in its terminal. Start it there (Ctrl+Shift+J flips to it).");
    if (this.status === "blocked" && !this.canBypassArtifactBlock() && req.action !== "dismiss") {
      throw new Error(this.ask ? ASKING_CARD : ASKING);
    }
    this.answering = true;
    try {
      await this.submitArtifactReview(req);
    } finally {
      this.answering = false;
      this.askHold = Date.now() + ASK_SETTLE_MS;
    }
  }

  async btwAsk(question: string): Promise<BtwThread> {
    if (!this.live) throw new AgentError("Antigravity's terminal has ended.", true);
    return this.btw.ask(question);
  }

  async btwFollow(threadId: string, question: string): Promise<BtwThread> {
    if (!this.live) throw new AgentError("Antigravity's terminal has ended.", true);
    return this.btw.follow(threadId, question);
  }

  btwSelect(threadId: string | null): void {
    this.btw.select(threadId);
  }

  async btwCancel(threadId: string): Promise<void> {
    await this.btw.cancel(threadId);
  }

  async btwClose(threadId: string): Promise<void> {
    await this.btw.close(threadId);
  }

  async btwCloseAll(): Promise<void> {
    await this.btw.closeAll();
  }

  async btwPromote(threadId: string): Promise<ForkToTabPlan> {
    return this.btw.promote(threadId);
  }

  async dispose(): Promise<void> {
    this.kill();
  }

  private sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted || this.disposed) return Promise.resolve(false);
    return new Promise((resolve) => {
      const onAbort = () => {
        clearTimeout(timer);
        resolve(false);
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve(!this.disposed && !signal.aborted);
      }, ms);
      timer.unref();
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Start a standalone `you-bash-live-*` card and mirror the `!` command's TUI output until it settles. */
  private startBangRun(command: string, beforeScreen: string): void {
    if (this.bangWatchers.size > 0) this.settleAllBangRuns();
    const callId = `you-bash-live-${++this.bangSeq}`;
    const args: Rec = { CommandLine: command };
    const entry = {
      callId,
      command,
      normCmd: norm(command),
      args,
      startedAt: Date.now(),
      controller: new AbortController(),
      done: false,
      output: "",
      exitCode: null as number | null,
    };
    this.bangWatchers.set(callId, entry);
    this.emit({ type: "tool_call", callId, name: "run_command", args });
    this.emit({ type: "tool_started", callId, name: "run_command", args });
    void this.watchBangRun(entry, beforeScreen);
  }

  private finishBangRun(
    entry: {
      callId: string;
      normCmd: string;
      args: Rec;
      startedAt: number;
      controller: AbortController;
      done: boolean;
      output: string;
      exitCode: number | null;
    },
    res: { output: string; exitCode: number | null; isError: boolean },
  ): void {
    if (entry.done) return;
    entry.done = true;
    entry.controller.abort();
    this.bangWatchers.delete(entry.callId);
    const now = Date.now();
    this.recentBangs = this.recentBangs.filter((x) => now - x.at < BANG_DEDUP_TTL_MS);
    this.recentBangs.push({ normCmd: entry.normCmd, at: now });
    this.emit({
      type: "tool_ended",
      callId: entry.callId,
      name: "run_command",
      args: entry.args,
      isError: res.isError,
      output: res.output,
      durationMs: Math.max(0, now - entry.startedAt),
      ...(res.exitCode !== null ? { result: { structuredContent: { exit_code: res.exitCode } } } : {}),
    });
  }

  private settleAllBangRuns(): void {
    for (const entry of [...this.bangWatchers.values()]) {
      this.finishBangRun(entry, {
        output: entry.output,
        exitCode: entry.exitCode,
        isError: entry.exitCode !== null && entry.exitCode !== 0,
      });
    }
  }

  private abortAllBangRuns(): void {
    for (const entry of [...this.bangWatchers.values()]) {
      entry.done = true;
      entry.controller.abort();
    }
    this.bangWatchers.clear();
  }

  /** Deduplicate a native `SHELL_EXEC` transcript step 1-to-1 against an active or recently settled live `!` run. */
  private consumeNativeShellExec(r: Rec, fed: NormalizedEvent[]): boolean {
    const normCmd = norm(typeof r.command === "string" ? r.command : "");
    if (!normCmd) return false;
    for (const entry of this.bangWatchers.values()) {
      if (entry.normCmd !== normCmd) continue;
      const ended = fed.find((e) => e.type === "tool_ended") as Extract<NormalizedEvent, { type: "tool_ended" }> | undefined;
      const exitCode = typeof r.exit_code === "number" && Number.isFinite(r.exit_code) ? r.exit_code : entry.exitCode;
      const isError = ended ? ended.isError : r.status === "ERROR" || (exitCode !== null && exitCode !== 0);
      this.finishBangRun(entry, {
        output: ended?.output ?? entry.output,
        exitCode,
        isError,
      });
      return true;
    }
    const now = Date.now();
    this.recentBangs = this.recentBangs.filter((x) => now - x.at < BANG_DEDUP_TTL_MS);
    const idx = this.recentBangs.findIndex((x) => x.normCmd === normCmd);
    if (idx >= 0) {
      this.recentBangs.splice(idx, 1);
      return true;
    }
    return false;
  }

  private async watchBangRun(
    entry: {
      callId: string;
      command: string;
      normCmd: string;
      args: Rec;
      startedAt: number;
      controller: AbortController;
      done: boolean;
      output: string;
      exitCode: number | null;
    },
    beforeScreen: string,
  ): Promise<void> {
    const signal = entry.controller.signal;
    const pollMs = BANG_POLL_MS();
    const slowMs = BANG_SLOW_MS();
    const settleActiveMs = BANG_SETTLE_ACTIVE_MS();
    const settleOutputMs = BANG_SETTLE_OUTPUT_MS();
    const settleQuietMs = BANG_SETTLE_QUIET_MS();
    let sawActive = false;
    let lastOutput = "";
    let stableSince = 0;

    if (!(await this.sleepAbortable(pollMs, signal))) return;
    while (!signal.aborted && !this.disposed && !entry.done) {
      if (!this.live) {
        this.finishBangRun(entry, {
          output: entry.output,
          exitCode: entry.exitCode,
          isError: entry.exitCode !== null && entry.exitCode !== 0,
        });
        return;
      }
      const elapsed = Date.now() - entry.startedAt;
      const screen = await this.screenText(80);
      if (signal.aborted || this.disposed || entry.done) return;

      let screenRunning = false;
      if (screen !== null) {
        const parsed = extractAgyShellOutput(beforeScreen, screen, entry.command);
        if (parsed.output.length > 0 && parsed.output !== entry.output) {
          entry.output = parsed.output;
          this.emit({ type: "tool_progress", callId: entry.callId, name: "run_command", args: entry.args, output: entry.output });
        }
        if (parsed.exitCode !== null) entry.exitCode = parsed.exitCode;
        screenRunning = parsed.running;
      }

      const active = this.isMainWorking() || screenRunning;
      if (active) {
        sawActive = true;
        stableSince = 0;
      } else if (this.status === "blocked") {
        stableSince = 0;
      } else {
        const now = Date.now();
        if (entry.output !== lastOutput) {
          lastOutput = entry.output;
          stableSince = now;
        } else if (stableSince === 0) {
          stableSince = now;
        }
        const stableFor = now - stableSince;
        const settled = (sawActive && stableFor >= settleActiveMs)
          || (entry.output.length > 0 && stableFor >= settleOutputMs)
          || (elapsed >= settleQuietMs && stableFor >= settleOutputMs);
        if (settled) {
          this.finishBangRun(entry, {
            output: entry.output,
            exitCode: entry.exitCode,
            isError: entry.exitCode !== null && entry.exitCode !== 0,
          });
          return;
        }
      }

      if (elapsed >= BANG_MAX_MS) {
        this.finishBangRun(entry, {
          output: entry.output,
          exitCode: entry.exitCode,
          isError: entry.exitCode !== null && entry.exitCode !== 0,
        });
        return;
      }
      const delay = elapsed < BANG_FAST_WINDOW_MS ? pollMs : slowMs;
      if (!(await this.sleepAbortable(delay, signal))) return;
    }
  }

  kill(): void {
    this.disposed = true;
    this.btw.dispose();
    this.abortAllBangRuns();
    for (const c of [...this.sendVerifyControllers]) c.abort();
    this.sendVerifyControllers.clear();
    for (const t of [this.tailTimer, this.sessionTimer, this.eventsRetry, this.askTimer, this.workTimer, this.bgIdleTimer, this.bgTimer]) if (t) clearTimeout(t);
    this.bgIdleTimer = null;
    this.bgTimer = null;
    this.events?.kill();
    this.events = null;
  }

  async listModels(): Promise<AgentModel[]> {
    this.refreshBilling();
    const activeKind = this.billingNow?.kind ?? "oauth";
    const groups = await this.loadCatalog();
    const out: AgentModel[] = groups.map((g) => ({
      provider: g.provider,
      id: g.baseId,
      name: g.name,
      reasoning: g.efforts.length > 0,
      enabled: true,
      billing: activeKind,
    }));
    if (this.modelNow && !findModelGroup(groups, this.modelNow)) {
      const { info } = modelInfoOf(this.modelNow);
      out.unshift({ provider: info.provider, id: info.id, name: info.name, reasoning: Boolean(this.effortNow), enabled: true, billing: activeKind });
    }
    if (activeKind !== "api" && hasSavedApiKey("gemini")) {
      for (const entry of API_CATALOG_BY_VENDOR.gemini) {
        out.push({
          provider: "google-api",
          id: entry.id,
          name: entry.name,
          reasoning: entry.reasoning,
          enabled: true,
          billing: "api",
          handoff: { harness: "antigravity", targetBilling: "api", apiVendor: "gemini", modelId: entry.id },
        });
      }
    } else if (activeKind === "api") {
      out.push({
        provider: "google-oauth",
        id: "default",
        name: "Antigravity Subscription (Default)",
        reasoning: true,
        enabled: true,
        billing: "oauth",
        handoff: { harness: "antigravity", targetBilling: "oauth", modelId: "" },
      });
    }
    if (hasSavedApiKey("anthropic")) {
      for (const entry of API_CATALOG_BY_VENDOR.anthropic) {
        out.push({
          provider: "anthropic-api",
          id: entry.id,
          name: entry.name,
          reasoning: entry.reasoning,
          enabled: true,
          billing: "api",
          handoff: { harness: "claude", targetBilling: "api", apiVendor: "anthropic", modelId: entry.id },
        });
      }
    }
    return out;
  }

  async setModel(_provider: string, id: string): Promise<void> {
    const groups = await this.loadCatalog();
    const g = findModelGroup(groups, id);
    if (!g) throw new Error(`Antigravity's model list has no "${id}".`);
    if (g.baseId === this.modelNow) return;
    const effort = this.effortNow && g.efforts.includes(this.effortNow) ? this.effortNow : g.defaultEffort;
    const variantId = (effort && g.variants[effort]) || g.defaultId;
    await this.typeInlineCommand(`/model ${variantId}`, (bar) => Boolean(bar?.modelName && bar.modelName.toLowerCase() === g.name.toLowerCase()));
    this.emit({ type: "model", model: { provider: g.provider, id: g.baseId, name: g.name, reasoning: g.efforts.length > 0, contextWindow: null, input: ["text", "image"] } });
    if (effort) this.emit({ type: "thinking", level: effort });
  }

  async setThinking(level: string): Promise<void> {
    const g = this.modelNow ? findModelGroup(this.catalog, this.modelNow) : undefined;
    if (g && !g.efforts.length) throw new Error(`${g.name} has a fixed reasoning effort.`);
    if (g && !g.efforts.includes(level)) throw new Error(`${g.name} has ${g.efforts.join(", ")}.`);
    await this.typeInlineCommand(`/effort ${level}`, (bar) => bar?.effort === level);
    this.emit({ type: "thinking", level });
  }

  /** Cycle execution mode in the TUI with Shift+Tab until the status bar shows `mode`. */
  async setPermissionMode(mode: string): Promise<void> {
    if (!this.live) throw new AgentError("Antigravity's terminal has ended.", true);
    if (!this.agyRuns()) throw new Error("Antigravity isn't running in its terminal. Start it there (Ctrl+Shift+J flips to it).");
    const bypass = this.canBypassArtifactBlock();
    if (this.status === "blocked" && !bypass) throw new Error(this.ask ? ASKING_CARD : ASKING);
    if (bypass) await this.ensurePromptFromArtifactOverlay();
    const want = (mode === "acceptEdits" ? "accept-edits" : mode) as AgyMode;
    if (!MODES.some((m) => m.id === want)) throw new Error(`Unknown Antigravity mode "${mode}".`);
    const cur = readAgyStatusBar((await this.screenText()) ?? "");
    if (cur?.mode === want) {
      this.emit({ type: "permission_mode", mode: want });
      return;
    }
    let prev: AgyMode | null = cur?.mode ?? null;
    for (let step = 0; step < 4; step++) {
      await this.pressKeys(["shift+tab"]);
      for (let tries = 0; tries < 8; tries++) {
        await new Promise((r) => setTimeout(r, 100));
        const bar = readAgyStatusBar((await this.screenText()) ?? "");
        if (!bar) continue;
        if (bar.mode === want) {
          this.emit({ type: "permission_mode", mode: want });
          return;
        }
        if (bar.mode !== prev) {
          prev = bar.mode;
          break;
        }
      }
    }
    const final = readAgyStatusBar((await this.screenText()) ?? "");
    if (final) this.emit({ type: "permission_mode", mode: final.mode });
    throw new Error(`Antigravity didn't switch to ${want} mode (it may not be available on this account).`);
  }

  async commands(): Promise<AgentCommand[]> {
    const apiMode = this.billingNow?.kind === "api";
    return VIEW_COMMANDS
      .filter(([name]) => !apiMode || (name !== "usage" && name !== "credits"))
      .map(([name, description]) => ({ name, description, source: "extension" as const }));
  }

  async usage(): Promise<UsageInfo> {
    const { contextTokens, contextWindow } = this.usageNow;
    const percent = contextTokens !== null && contextWindow ? Math.round((contextTokens / contextWindow) * 100) : null;
    return { contextTokens, contextWindow, percent, cost: null };
  }

  tuiCommand(): string[] {
    return [];
  }

  async compact(): Promise<void> {
    throw new Error(NOT_HERE);
  }

  async newSession(): Promise<void> {
    throw new Error(NOT_HERE);
  }

  async switchSession(): Promise<void> {
    throw new Error(NOT_HERE);
  }

  async setName(): Promise<void> {
    throw new Error(NOT_HERE);
  }

  backgroundDetail(id: string): BackgroundDetail | null {
    return this.bgTracker.detail(id);
  }

  // ---------------------------------------------------------------- native /swarm

  private clearSwarm(): void {
    this.lastScreenSwarm = null;
    this.lastWorkerApproval = null;
    this.lastSwarmId = null;
    this.lastSwarmBoardSeq = -1;
    this.lastWorkerActivity.clear();
    if (this.swarmEtag === null) return;
    this.swarmEtag = null;
    this.emit({ type: "swarm", swarm: null });
  }

  private swarmModelList(): string[] {
    const out: string[] = [];
    for (const g of this.catalog) {
      if (g.defaultId) out.push(g.defaultId);
      else if (g.baseId) out.push(g.baseId);
    }
    return out;
  }

  private emitSwarmActivityDelta(snap: SwarmSnapshot): void {
    if (this.lastSwarmId !== snap.coordinator_id) {
      this.lastSwarmId = snap.coordinator_id;
      this.lastSwarmBoardSeq = snap.head_seq;
      this.lastWorkerActivity.clear();
    } else if (snap.head_seq > this.lastSwarmBoardSeq) {
      for (const msg of snap.messages) {
        if (msg.seq <= this.lastSwarmBoardSeq || msg.control) continue;
        const snippet = firstLine(msg.text.replace(/\s+/g, " ").trim(), 110);
        if (snippet) {
          this.emit({ type: "activity_entry", text: `Board #${msg.seq} @${msg.agent}: ${snippet}`, kind: "status" });
        }
      }
      this.lastSwarmBoardSeq = snap.head_seq;
    }

    for (const m of snap.members) {
      if (m.role_worker || m.name === "coordinator") continue;
      if (!m.killed && (m.status === "working" || m.status === "blocked")) {
        const detail = m.status === "blocked"
          ? (m.failure?.message || m.activity || "Needs approval")
          : m.activity;
        const line = detail ? `@${m.name} · ${detail}` : null;
        if (line && line !== this.lastWorkerActivity.get(m.name)) {
          this.lastWorkerActivity.set(m.name, line);
          this.emit({ type: "activity_entry", text: line, kind: "status" });
        }
      } else {
        this.lastWorkerActivity.delete(m.name);
      }
    }
  }

  private syncSwarm(force = false): SwarmSnapshot | null {
    if (this.disposed || !this.live || !this.dataDir || !this.conversationId) {
      if (!this.live) this.clearSwarm();
      return null;
    }
    const base = readSwarmSnapshot(this.dataDir, this.conversationId, Date.now(), this.swarmModelList());
    if (!base) {
      // Preserve live screen subagent/approval state when there is no `/swarm` directory on disk.
      const prevScreen = this.lastScreenSwarm;
      const prevApproval = this.lastWorkerApproval;
      this.clearSwarm();
      this.lastScreenSwarm = prevScreen;
      this.lastWorkerApproval = prevApproval;
      return null;
    }
    const snap = applyScreenSwarmOverlay(base, this.lastScreenSwarm, this.lastWorkerApproval, Date.now());
    if (this.opts.imageDir) {
      materializeSwarmFrames(snap, this.dataDir, this.opts.imageDir);
    }
    this.emitSwarmActivityDelta(snap);
    if (force || snap.etag !== this.swarmEtag) {
      this.swarmEtag = snap.etag;
      this.emit({ type: "swarm", swarm: snap });
    }
    return snap;
  }

  swarmRefresh(): SwarmSnapshot | null {
    return this.syncSwarm(true);
  }

  swarmMember(member: string, limit?: number): SwarmMemberTranscript | null {
    if (!this.dataDir || !this.conversationId) return null;
    return readSwarmMemberTranscript(this.dataDir, this.conversationId, member, { limit });
  }

  async swarmAction(raw: SwarmActionRequest): Promise<void> {
    if (!this.live) throw new AgentError("Antigravity's terminal has ended.", true);
    if (!this.agyRuns()) throw new Error("Antigravity isn't running in its terminal. Start it there (Ctrl+Shift+J flips to it).");
    if (this.status === "blocked") throw new Error(this.ask ? ASKING_CARD : ASKING);
    const req = parseSwarmAction(raw);
    const prompt = buildSwarmActionPrompt(req);
    this.log(`swarm action: ${req.action}`);
    const r = await this.hc(["send", "--json", this.opts.terminal, prompt], 70_000);
    if (r.code !== 0) {
      throw new Error(`Couldn't send swarm action: ${sendError(r.stdout || r.stderr) || `hc exit ${r.code}`}`);
    }
    setTimeout(() => {
      if (!this.disposed) this.syncSwarm();
    }, 400).unref();
  }

  private hc(args: string[], timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      const p = spawn(this.opts.hc, args, { stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => p.kill(), timeoutMs);
      p.stdout.on("data", (d) => (stdout += d));
      p.stderr.on("data", (d) => (stderr += d));
      p.on("error", (e) => {
        clearTimeout(timer);
        resolve({ code: 127, stdout, stderr: e.message });
      });
      p.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code: code ?? 1, stdout, stderr });
      });
    });
  }
}
