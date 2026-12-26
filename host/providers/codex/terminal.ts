// Codex as the person's own TUI in a Herdr terminal, shown as a chat: the
// terminal view (Ctrl+Shift+J flips a Codex terminal to it and back), as
// providers/claude/terminal.ts does for Claude Code. Nothing here runs Codex.
// The TUI stays the one client of its conversation, so the chat and the
// terminal show the same agent and a flip changes nothing:
//
// - the terminal: `hc events --terminal <t>` gives its agent status (the run
//   starts and settles with it), its foreground process and its end;
// - the conversation: the rollout file of the thread the TUI shows (bind.ts:
//   held open by the TUI, or the one its daemon loaded for it), looked at
//   again every second and a half, so a /new or /resume there moves the chat
//   along;
// - the timeline: the rollout as it grows, each finished item as Codex's
//   app-server would hand it to a chat (items.ts → map.ts);
// - sending: `hc send` (paste and Enter, as the person would: mid-run, Codex
//   takes it into the turn); stopping: `hc interrupt`.
//
// Codex's dialogs (an approval, its questions, Implement this plan?) show as
// cards: while it waits (status "blocked") its screen is read (screen.ts), and
// an answer is the key the dialog shows for it, or the moves and Enter.
import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { homedir } from "node:os";
import { bindRollout, findRollout, isCodexTui, LINUX_IO, resolveCodexHome } from "./bind.ts";
import type { BindIO, Binding } from "./bind.ts";
import { RolloutFollower } from "./items.ts";
import { CodexPanels } from "./panels.ts";
import { AsyncQuestions, questionReplies } from "./async-questions.ts";
import { codexModels, modelAnswer, newLines, startingModel } from "./models.ts";
import { imageLines, pruneImages, saveImages, withImageLines } from "../sent-images.ts";
import { codexAtPrompt, codexHooksOverlayOpen, codexMovesTo, codexPromptKey, codexQueuedCollapsed, readCodexPrompt, readCodexStatusBar, readCodexActivity, stripCodexSidebar } from "./screen.ts";
import { waitForPrompt } from "../prompt-wait.ts";
import type { PromptWait } from "../prompt-wait.ts";
import type { CodexPrompt, CodexRow } from "./screen.ts";
import { readImageFileLazy } from "./adapter.ts";
import { CODEX_TOOLS } from "./tools.ts";
import { API_CATALOG_BY_VENDOR, hasSavedApiKey, resolveCodexBilling } from "../billing.ts";
import { isSystemEnvelope } from "../../envelopes.ts";
import { createTailCursor, readJsonlFrom, resetTailCursor, TailGuard, type JsonlTailCursor, type OversizedLineInfo } from "../../jsonl.ts";
import { makeJsonlLazyImage } from "../../image-cache.ts";
import { AgentError } from "../types.ts";
import type {
  AdapterHost, AdapterOptions, AgentCommand, AgentModel, Ask, AskAnswer, BillingInfo, BtwContext, Capabilities, Disposition, ForkToTabPlan, ImageBlock, NormalizedEvent,
  PromptMode, ProviderAdapter, SessionSource, StartInfo, UsageInfo, SwarmActionRequest, ArtifactReviewRequest,
} from "../types.ts";

type Rec = Record<string, any>;
type Fg = { pid: number; name: string | null; argv: string[] };

const num = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
const TAIL_MS = () => num(process.env.HERDR_CHAT_TAIL_MS, 150);
/** How often the conversation the TUI shows is looked for again. */
const SESSION_MS = () => num(process.env.HERDR_CHAT_SESSION_MS, 1500);
const ASK_MS = () => num(process.env.HERDR_CHAT_ASK_MS, 500);
const WORK_STATUS_MS = () => num(process.env.HERDR_CHAT_WORK_STATUS_MS, 500);
const ASK_SETTLE_MS = 700;
const SENT_TTL_MS = 10 * 60_000;
const AGENT_APPS = new Set(["codex"]);
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const NOT_HERE = "Do that in Codex's terminal: Ctrl+Shift+J flips to it.";
const BUSY = "Codex is working: run the command when it's done, or in a new tab.";
const ASKING = "Codex is asking something in its terminal: answer it there first (Ctrl+Shift+J shows it), then send.";
const ASKING_CARD = "Codex is asking something: answer its card above the composer first, then send.";
const HOOKS_OVERLAY = "Codex has its Hooks review screen open in the terminal: close it there first (Ctrl+Shift+J shows it), then send.";
const CHANGED = "Codex's dialog changed in the terminal: answer the new one.";
const NO_IMAGES = "Images can't be sent from here: paste them in Codex's terminal (Ctrl+Shift+J shows it).";

/** Why `hc send` refused, in words. */
function sendError(out: string): string {
  try {
    const e = JSON.parse(out.trim().split("\n").pop() ?? "")?.error;
    if (e?.kind === "blocked") return ASKING;
    if (typeof e?.message === "string") return e.message;
  } catch {}
  return out.trim();
}

/** Codex's own commands, for the slash menu: typed into the TUI (the chat flips to the terminal for those that open a screen there). */
const VIEW_COMMANDS: [string, string][] = [
  ["model", "Pick the model and reasoning effort"],
  ["permissions", "What Codex may do without asking (in the terminal)"],
  ["plan", "Switch to Plan mode"],
  ["new", "Start a new conversation"],
  ["resume", "Resume another conversation (in the terminal)"],
  ["fork", "Fork this conversation"],
  ["compact", "Compact the conversation"],
  ["review", "Review the current changes"],
  ["swarm", "Inspect Codex agents or request parallel work"],
  ["artifact", "Review Codex plans and reports"],
  ["diff", "Show the git diff (in the terminal)"],
  ["init", "Write an AGENTS.md for this project"],
  ["status", "Session settings and token usage (in the terminal)"],
  ["ps", "Inspect background terminals (in the terminal)"],
  ["hooks", "Inspect and trust lifecycle hooks (in the terminal)"],
  ["mcp", "MCP servers (in the terminal)"],
  ["rename", "Rename this conversation"],
  ["usage", "Account usage (in the terminal)"],
  ["quit", "Quit Codex"],
];

export type CodexTerminalOptions = AdapterOptions & {
  /** The terminal the TUI runs in (`t7`, as the host's core names it). */
  terminal: string;
  hc: string;
  /** What the binding reads (tests stand in for /proc). */
  io?: BindIO;
  /** Where a message's images are saved for Codex to open (sent-images.ts); none: no images. */
  sentDir?: string;
};

/** The text a user message and a sent one are compared by. */
const norm = (s: string) => s.replace(/\s+/g, " ").trim();

const DATA_IMAGE_RE = /^data:(image\/(?:png|jpe?g|gif|webp));base64,([a-zA-Z0-9+/=\s]+)$/;

function parseDataImage(url: unknown): { mimeType: string; base64: string } | null {
  if (typeof url !== "string" || !url.startsWith("data:image/")) return null;
  const m = DATA_IMAGE_RE.exec(url);
  return m ? { mimeType: m[1]!, base64: m[2]! } : null;
}

/**
 * Filters unused `response_item` records (which duplicate large base64 images
 * already carried by `item_completed` or unused by the timeline) and replaces
 * embedded base64 images inside Codex rollout items with byte-range `LazyImage` pointers.
 * Returns `null` when a record carries no timeline/panel/plan state and should be dropped.
 */
function slimCodexRecord(r: Rec, file: string, start: number, end: number): Rec | null {
  if (r?.type === "response_item") {
    const p = r.payload;
    const isPlanCall =
      p &&
      typeof p === "object" &&
      ((p.type === "function_call" && p.name === "update_plan") ||
        (p.type === "custom_tool_call" && p.name === "exec" && typeof p.input === "string" && p.input.includes("update_plan")));
    return isPlanCall ? r : null;
  }
  const item = r?.type === "event_msg" && r.payload?.type === "item_completed" ? r.payload.item : null;
  if (!item || typeof item !== "object") return r;
  if (item.type === "UserMessage" && Array.isArray(item.content)) {
    for (let i = 0; i < item.content.length; i++) {
      const c = item.content[i];
      if (!c || typeof c !== "object" || c.type !== "image") continue;
      const key = typeof c.image_url === "string" ? "image_url" : typeof c.url === "string" ? "url" : null;
      const parsed = key ? parseDataImage(c[key]) : null;
      if (!parsed) continue;
      c.lazy = makeJsonlLazyImage({
        file,
        start,
        end,
        mimeType: parsed.mimeType,
        base64: parsed.base64,
        extractBase64: (p) => parseDataImage(p?.payload?.item?.content?.[i]?.[key!])?.base64 ?? null,
      });
      delete c.image_url;
      delete c.url;
    }
  } else if ((item.type === "FunctionCallOutput" || item.type === "DynamicToolCall") && Array.isArray(item.type === "FunctionCallOutput" ? item.output : item.content_items)) {
    const field = item.type === "FunctionCallOutput" ? "output" : "content_items";
    const arr = item[field] as Rec[];
    for (let i = 0; i < arr.length; i++) {
      const c = arr[i];
      if (!c || typeof c !== "object" || (c.type !== "input_image" && c.type !== "inputImage")) continue;
      const key = typeof c.image_url === "string" ? "image_url" : typeof c.imageUrl === "string" ? "imageUrl" : null;
      const parsed = key ? parseDataImage(c[key]) : null;
      if (!parsed) continue;
      c.lazy = makeJsonlLazyImage({
        file,
        start,
        end,
        mimeType: parsed.mimeType,
        base64: parsed.base64,
        extractBase64: (p) => parseDataImage(p?.payload?.item?.[field]?.[i]?.[key!])?.base64 ?? null,
      });
      delete c.image_url;
      delete c.imageUrl;
    }
  } else if (item.type === "McpToolCall" && Array.isArray(item.result?.content)) {
    const arr = item.result.content as Rec[];
    for (let i = 0; i < arr.length; i++) {
      const b = arr[i];
      if (!b || typeof b !== "object" || b.type !== "image" || typeof b.data !== "string" || !b.data.length) continue;
      const mimeType = typeof b.mimeType === "string" ? b.mimeType : "image/png";
      b.lazy = makeJsonlLazyImage({
        file,
        start,
        end,
        mimeType,
        base64: b.data,
        extractBase64: (p) => {
          const d = p?.payload?.item?.result?.content?.[i]?.data;
          return typeof d === "string" ? d : null;
        },
      });
      delete b.data;
    }
  } else if (item.type === "ImageGeneration" && typeof item.result === "string" && /^[A-Za-z0-9+/=\s]{64,}$/.test(item.result.slice(0, 200))) {
    const mimeType = typeof item.mime_type === "string" && item.mime_type.trim()
      ? item.mime_type.trim()
      : typeof item.mimeType === "string" && item.mimeType.trim()
        ? item.mimeType.trim()
        : "image/png";
    item.lazy_result = makeJsonlLazyImage({
      file,
      start,
      end,
      mimeType,
      base64: item.result,
      extractBase64: (p) => (typeof p?.payload?.item?.result === "string" ? p.payload.item.result : null),
    });
    delete item.result;
  }
  return r;
}

/** Consume complete rollout lines in bounded 1 MiB chunks. Propagates non-ENOENT I/O errors so TailGuard backs off. */
function readRolloutRecords(
  file: string,
  from: number,
  opts: { onOversized?: (info: OversizedLineInfo) => void; cursor?: JsonlTailCursor | null } = {},
): { entries: Array<{ rec: Rec; end: number }>; records: Rec[]; next: number; truncated: boolean } {
  const entries: Array<{ rec: Rec; end: number }> = [];
  const records: Rec[] = [];
  const collect = ({ line, start, end }: { line: string; start: number; end: number }) => {
    if (!line.trim()) return;
    try {
      const r = JSON.parse(line);
      if (r && typeof r === "object") {
        const slim = slimCodexRecord(r, file, start, end);
        if (slim) {
          records.push(slim);
          entries.push({ rec: slim, end: end + 1 });
        }
      }
    } catch {}
  };
  let res = readJsonlFrom(file, { from, completeOnly: true, onOversized: opts.onOversized, cursor: opts.cursor }, collect);
  const truncated = res.truncated;
  if (res.truncated) {
    entries.length = 0;
    records.length = 0;
    if (opts.cursor) resetTailCursor(opts.cursor);
    res = readJsonlFrom(file, { from: 0, completeOnly: true, onOversized: opts.onOversized, cursor: opts.cursor }, collect);
  }
  return { entries, records, next: res.next, truncated };
}

/** A fork begins with the source's records up to the fork point. */
export function rolloutRecords(path: string, home: string, depth = 0, preloaded?: Rec[]): Rec[] {
  let own: Rec[];
  if (preloaded) {
    own = preloaded;
  } else {
    try {
      own = readRolloutRecords(path, 0).records;
    } catch {
      own = [];
    }
  }
  const base = own[0]?.type === "session_meta" ? own[0]!.payload?.history_base : null;
  if (depth < 4 && base && typeof base.thread_id === "string" && typeof base.end_ordinal_exclusive === "number") {
    const src = findRollout(home, base.thread_id);
    if (src) {
      const before = rolloutRecords(src, home, depth + 1).filter((r) => typeof r.ordinal !== "number" || r.ordinal < base.end_ordinal_exclusive);
      return [...before, ...own];
    }
  }
  return own;
}

const STATUS_PRIORITY: Record<string, number> = { blocked: 4, error: 3, working: 2, idle: 1, done: 1 };

function agentStatusOf(s: unknown): { state: string; rec: Rec } | null {
  if (!s || typeof s !== "object" || Array.isArray(s)) return null;
  const rec = s as Rec;
  const app = typeof rec.app === "string" ? rec.app : null;
  if (app && !AGENT_APPS.has(app)) return null;
  if (typeof rec.state !== "string" || !rec.state) return null;
  return { state: rec.state, rec };
}

/**
 * Effective terminal status from hc's root OSC 7501 `status` and keyed `records`
 * (e.g. Codex 0.177+'s `records["startup/trust"]` = `{ app: "codex", state: "blocked" }` while root `status` is null).
 */
function effectiveCodexStatus(status: Rec | null, records: unknown): { state: string; rec: Rec } | null {
  let best = agentStatusOf(status);
  if (records && typeof records === "object" && !Array.isArray(records)) {
    for (const v of Object.values(records as Rec)) {
      const cand = agentStatusOf(v);
      if (!cand) continue;
      if (!best || (STATUS_PRIORITY[cand.state] ?? 0) > (STATUS_PRIORITY[best.state] ?? 0)) best = cand;
    }
  }
  return best;
}

/** A message's images, named in it as sent-images.ts writes them: shown as its images, without those lines. */
function withImages(ev: NormalizedEvent): NormalizedEvent {
  if (ev.type !== "user_message") return ev;
  const replies = questionReplies(ev.text);
  if (replies.length) ev = { ...ev, text: replies.map(r => `${r.question}\n${r.answer}`).join("\n\n") };
  const m = imageLines(ev.text);
  if (!m.images.length) return ev;
  const images = [...(ev.imageBlocks ?? []), ...m.images];
  return { ...ev, text: m.text, images: images.length, imageBlocks: images };
}

export class CodexTerminalAdapter implements ProviderAdapter {
  readonly id = "codex";
  readonly name = "Codex";
  readonly tools = CODEX_TOOLS;
  readonly capabilities: Capabilities = {
    steer: true, followUp: false, thinkingLevels: [], permissions: true, permissionModes: [], extensionUi: false,
    compact: false, compactInstructions: false, rename: false, fork: false, images: true, cost: false, tui: false,
  };
  // /resume is the TUI's (its picker): the chat's own list stays empty.
  readonly sessions: SessionSource = { kind: "files", files: () => [], describe: () => null };

  private opts: CodexTerminalOptions;
  private io: BindIO;
  private host: AdapterHost | null = null;
  private events: ChildProcessWithoutNullStreams | null = null;
  private eventsRetry: NodeJS.Timeout | null = null;
  private tailTimer: NodeJS.Timeout | null = null;
  private sessionTimer: NodeJS.Timeout | null = null;
  private disposed = false;
  private live = true;
  private status: string | null = null;
  private fg: Fg | null = null;
  private root: Fg | null = null;
  private fgExplicit = false;
  private file: string | null = null;
  private thread: string | null = null;
  private follower: RolloutFollower | null = null;
  private panels = new CodexPanels("");
  private offset = 0;
  private tailCursor: JsonlTailCursor = createTailCursor();
  private tailGuard: TailGuard;
  private awaitingHistory = false;
  private running = false;
  private settling = false;
  private sent: { id: string; text: string; at: number }[] = [];
  /** Async-question replies this chat view pasted into Codex (no optimistic item in chat.ts). */
  private sentAnswers: { text: string; at: number }[] = [];
  /** Messages typed into Codex's TUI while it works, shown in the chat's steering lane until delivered or settled. */
  private queued: { id: string; text: string }[] = [];
  private quitSaid = false;
  private unsureSaid = false;
  private binding = false;
  private usageNow: { contextTokens: number | null; contextWindow: number | null } = { contextTokens: null, contextWindow: null };
  private ask: { id: string; key: string; prompt: CodexPrompt } | null = null;
  private asyncQuestions = new AsyncQuestions();
  private asyncAnswering = new Set<string>();
  private askSeq = 0;
  private askTimer: NodeJS.Timeout | null = null;
  private workTimer: NodeJS.Timeout | null = null;
  private shells = 0;
  private statuses = new Map<string, string>();
  private warning: string | null = null;
  private activityTextNow: string | null = null;
  private answering = false;
  private askHold = 0;
  private pendingHooksOverlayUntil = 0;
  private modelNow: string | null = null;
  private effortNow: string | null = null;
  private snapshot: Promise<void>;
  private gotSnapshot: () => void = () => {};
  private started = false;

  constructor(opts: CodexTerminalOptions) {
    this.opts = opts;
    this.io = opts.io ?? LINUX_IO;
    this.tailGuard = new TailGuard((msg) => this.log(msg));
    this.snapshot = new Promise((r) => (this.gotSnapshot = r));
    if (opts.sentDir) pruneImages(opts.sentDir);
  }

  get alive(): boolean {
    return this.live && !this.disposed;
  }

  private emit(ev: NormalizedEvent): void {
    if (this.disposed) return;
    if (ev.type === "status") {
      if ((this.statuses.get(ev.key) ?? null) === ev.text) return;
      if (ev.text === null) this.statuses.delete(ev.key);
      else this.statuses.set(ev.key, ev.text);
    }
    this.host?.emit(ev);
    // The model and effort it runs with now (the picker's current ones), and the model's levels for the effort chip.
    if (ev.type === "model" && ev.model.id !== this.modelNow) {
      this.modelNow = ev.model.id;
      const m = codexModels(this.home()).find((x) => x.id === ev.model.id);
      this.host?.emit({ type: "capabilities", capabilities: { thinkingLevels: m?.efforts ?? [], defaultThinking: m?.defaultEffort ?? null } });
    } else if (ev.type === "thinking") this.effortNow = ev.level;
  }

  private log(msg: string): void {
    this.opts.log(`terminal ${this.opts.terminal}: ${msg}`);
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
        this.root = Number(t.pid) > 0
          ? { pid: Number(t.pid), name: typeof t.name === "string" ? t.name : null, argv: Array.isArray(t.argv) ? t.argv.map(String) : [] }
          : null;
        this.foreground(t.foreground ?? null);
        this.onStatus(t.status ?? null, t.records ?? null);
      }
      this.gotSnapshot();
      return;
    }
    const p: Rec = m.params ?? {};
    if (m.method !== "event" || p.terminal !== this.opts.terminal) return;
    const d: Rec = p.data ?? {};
    if (p.type === "status") this.onStatus(d.status ?? null, d.records ?? null);
    else if (p.type === "foreground") this.foreground(d);
    else if (p.type === "finished" || p.type === "removed") this.gone(`${p.type} (${d.reason ?? d.exit_code ?? "-"})`);
  }

  private foreground(f: Rec | null): void {
    const explicit = Boolean(f && Number(f.pid) > 0);
    // Non-dumpable Codex 0.177+ (PR_SET_DUMPABLE=0) prevents herdr-core from resolving /proc/<fg>/cwd,
    // so hc may report `foreground: null` even while Codex is live as the terminal's root process or child.
    const fg: Fg | null = explicit
      ? { pid: Number(f!.pid), name: typeof f!.name === "string" ? f!.name : null, argv: Array.isArray(f!.argv) ? f!.argv.map(String) : [] }
      : this.root;
    if (fg?.pid === this.fg?.pid && explicit === this.fgExplicit) return;
    this.fg = fg;
    this.fgExplicit = explicit;
    if (this.host) void this.checkSession();
  }

  private onStatus(s: Rec | null, records?: unknown): void {
    const eff = effectiveCodexStatus(s, records);
    const state = eff?.state ?? null;
    if (state === "error") {
      const reason = eff?.rec.message ?? eff?.rec.msg;
      if (typeof reason === "string" && reason.trim()) this.showWarning(reason);
      else if (!this.warning) this.showWarning("Check the terminal for details.");
    }
    if (state === this.status) return;
    this.status = state;
    // start() reports a run already under way via StartInfo.streaming. Replaying
    // run_started here would announce an autonomous run on every mid-turn attach.
    if (!this.host || !this.started) return;
    if (state === "working" || state === "blocked") this.runOn();
    else this.settle();
    if (state === "blocked") {
      this.stopWorkStatus();
      this.watchAsk();
    } else {
      this.closeAsk();
      if (state !== "working") this.stopWorkStatus();
      if (!this.awaitingHistory && state !== null) this.watchWorkStatus();
    }
  }

  private showWarning(message: string | null): void {
    const text = message?.trim().slice(0, 1000) || null;
    if (text === this.warning) return;
    this.warning = text;
    const title = text && /usage limit|rate limit|quota|out of credits/i.test(text) ? "Codex usage limit" : "Codex stopped with an error";
    this.emit({ type: "quota_warning", warning: text ? { id: `codex-error-${Date.now()}`, title, message: text } : null });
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
    this.stopWorkStatus();
    this.settle();
    this.clearQueued();
    this.emit({ type: "notice", level: "warning", source: "host", text: "Codex's terminal has ended." });
  }

  private runOn(): void {
    if (this.running) return;
    this.showWarning(null);
    if (this.follower) this.follower.aborted = false;
    this.running = true;
    this.emit({ type: "run_started" });
  }

  private settle(): void {
    if (!this.running || this.settling) return;
    // What it wrote last; a turn end in it would settle again from tail().
    this.settling = true;
    try {
      this.tail();
    } finally {
      this.settling = false;
    }
    this.clearQueued();
    this.running = false;
    this.emit({ type: "run_settled", aborted: this.follower?.aborted ?? false });
  }

  // ---------------------------------------------------------------- the conversation

  /** Whether a Codex TUI runs on the terminal now (its foreground or one under it). */
  private codexRuns(): boolean {
    const fg = this.fg;
    if (!fg) return false;
    return this.io.tree(fg.pid).some((p) => isCodexTui(this.io.argv(p)));
  }

  private promptWaits = 0;

  /** A command the chat typed opened a screen in the TUI (prompt-wait.ts): until Codex shows its prompt again. */
  awaitPrompt(): Promise<PromptWait> {
    const mine = ++this.promptWaits;
    if (Date.now() < this.pendingHooksOverlayUntil) {
      this.pendingHooksOverlayUntil = 0;
      // Choosing "Review hooks" clears the startup prompt, briefly shows the loading composer, then opens Codex's
      // interactive Hooks overlay. Wait until that overlay opens before watching for the return to the live prompt.
      let sawHooks = false;
      return waitForPrompt(
        () => this.screenText(),
        (screen) => {
          if (codexHooksOverlayOpen(screen)) {
            sawHooks = true;
            return false;
          }
          return sawHooks ? codexAtPrompt(screen) : true;
        },
        { openMs: 12_000, cancelled: () => this.disposed || !this.live || mine !== this.promptWaits },
      );
    }
    return waitForPrompt(() => this.screenText(), codexAtPrompt, { cancelled: () => this.disposed || !this.live || mine !== this.promptWaits });
  }

  private async screenText(): Promise<string | null> {
    const r = await this.hc(["read", "--json", "--lines", "0", this.opts.terminal], 5000);
    try {
      const text = JSON.parse(r.stdout)?.text;
      return typeof text === "string" ? text : null;
    } catch {
      return null;
    }
  }

  private setActivityText(next: string | null): void {
    const clean = next?.trim() || null;
    if (clean === this.activityTextNow) return;
    this.activityTextNow = clean;
    this.emit({ type: "activity_text", text: clean });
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
    this.setShells(0);
    this.emit({ type: "status", key: "codex-tip", text: null });
  }

  private setShells(shells: number): void {
    if (shells === this.shells) return;
    this.shells = shells;
    this.emit({ type: "background", background: shells ? { at: Date.now(), shells, monitors: 0, tasks: [] } : null });
  }

  private syncActivity(screen: string): void {
    const { text, shells, tip } = readCodexActivity(screen);
    this.setActivityText(text);
    this.setShells(shells);
    this.emit({ type: "status", key: "codex-tip", text: tip ?? null });
    this.syncScreenModel(screen);
  }

  private async pollWorkStatus(): Promise<void> {
    // Read once on attach and settle, then only while doing work or tracking /ps.
    if (!this.disposed && this.live && this.status !== "blocked" && !this.awaitingHistory) {
      const timer = this.workTimer;
      const screen = await this.screenText();
      if (timer !== this.workTimer) return; // An old read raced a stop, a dialog or a session change.
      if (!this.disposed && !this.awaitingHistory && screen !== null) {
        if (this.status === "working") this.syncActivity(screen);
        else if (codexAtPrompt(screen)) {
          this.syncScreenModel(screen);
          const activity = readCodexActivity(screen);
          this.setShells(activity.text ? 0 : activity.shells);
        } else this.setShells(0);
      }
    }
    this.workTimer = null;
    if (!this.disposed && this.live && (this.status === "working" || this.shells) && !this.awaitingHistory) {
      this.workTimer = setTimeout(() => void this.pollWorkStatus(), this.status === "working" ? WORK_STATUS_MS() : SESSION_MS());
      this.workTimer.unref();
    }
  }

  /** Sync model & reasoning effort from Codex's live footer when changed in the terminal (e.g. pre-turn `/model`). */
  private syncScreenModel(screen: string): void {
    const bar = readCodexStatusBar(screen);
    if (!bar) return;
    this.emit({ type: "status", key: "codex-tier", text: bar.tier });
    // Reconcile against the current state on every read. History can restore
    // the last turn's effort while the terminal footer still shows a newer pick.
    const want = bar.modelLabel.toLowerCase();
    const match = codexModels(this.home()).find((m) => m.id.toLowerCase() === want || m.name.toLowerCase() === want);
    if (match && match.id !== this.modelNow) {
      this.emit({ type: "model", model: { provider: "openai", id: match.id, name: match.id, reasoning: match.efforts.length > 0, contextWindow: match.contextWindow, input: ["text", "image"] } });
    }
    if (bar.effort && bar.effort !== this.effortNow) {
      this.emit({ type: "thinking", level: bar.effort });
    }
  }

  private async checkSession(): Promise<void> {
    if (this.binding || this.disposed) return;
    this.binding = true;
    try {
      if (!this.codexRuns()) {
        if (this.fg && !this.quitSaid && this.file) {
          this.quitSaid = true;
          this.stopWorkStatus();
          this.settle();
          this.emit({ type: "notice", level: "info", source: "host", text: "Codex quit in its terminal. Start it there again and this view follows it." });
        }
        return;
      }
      this.quitSaid = false;
      let b: Binding = bindRollout(this.fg!.pid, this.io, undefined, this.opts.cwd);
      if (b.path === null) {
        const screen = await this.screenText();
        if (this.disposed || !this.fg) return;
        if (screen !== null && !this.file) this.syncScreenModel(screen);
        b = bindRollout(this.fg.pid, this.io, () => screen, this.opts.cwd);
      }
      if (b.path === null) {
        if (b.why === "ambiguous" && !this.file && !this.unsureSaid) {
          this.unsureSaid = true;
          this.log(`can't tell which of ${b.candidates.length} conversations is this terminal's`);
          this.emit({ type: "notice", level: "info", source: "host", text: "Codex has more than one conversation open in this folder, and this view can't tell which is this terminal's yet. It follows once the terminal shows a message of it." });
        }
        return;
      }
      this.unsureSaid = false;
      if (b.path === this.file) return;
      const first = this.file === null;
      this.log(`conversation ${b.id} (${b.how})`);
      for (const id of this.asyncQuestions.ids()) this.emit({ type: "ask_closed", id });
      this.asyncQuestions = new AsyncQuestions();
      this.stopWorkStatus();
      if (!first) {
        for (const key of this.statuses.keys()) this.emit({ type: "status", key, text: null });
        this.usageNow = { contextTokens: null, contextWindow: null };
        this.showWarning(null);
      }
      this.file = b.path;
      this.thread = b.id;
      this.panels = new CodexPanels(b.id);
      this.follower = null;
      this.offset = 0;
      resetTailCursor(this.tailCursor);
      this.tailGuard.reset();
      this.clearQueued();
      // A late first binding is existing history too. Load it as a snapshot,
      // rather than replaying old user messages as fresh turns/activity.
      const reload = !first || this.started;
      if (reload) this.awaitingHistory = true;
      this.emit({ type: "session", id: b.id, file: b.path, ...(reload ? { reload: true } : {}) });
    } catch (e) {
      this.log(`binding: ${(e as Error).message}`);
    } finally {
      this.binding = false;
    }
  }

  private billingNow: BillingInfo | null = null;

  private home(): string {
    if (this.fg) return resolveCodexHome(this.fg.pid, this.io);
    return process.env.CODEX_HOME ?? join(homedir(), ".codex");
  }

  private refreshBilling(): void {
    const pid = this.tuiPid() ?? this.fg?.pid ?? null;
    const codexHome = this.home();
    const env: Record<string, string | null | undefined> = pid
      ? {
          OPENAI_API_KEY: this.io.env(pid, "OPENAI_API_KEY") ? "1" : null,
          CODEX_API_KEY: this.io.env(pid, "CODEX_API_KEY") ? "1" : null,
        }
      : {
          OPENAI_API_KEY: process.env.OPENAI_API_KEY ? "1" : null,
          CODEX_API_KEY: process.env.CODEX_API_KEY ? "1" : null,
        };
    const next = resolveCodexBilling({ codexHome, env });
    if (this.billingNow?.kind === next.kind && this.billingNow?.label === next.label && this.billingNow?.provider === next.provider) return;
    this.billingNow = next;
    this.emit({ type: "billing", billing: next });
  }

  private tail(): void {
    if (!this.file || this.disposed || this.awaitingHistory) return;
    this.tailGuard.run(() => this.tailOnce());
  }

  private tailOnce(): void {
    if (!this.file || this.disposed || this.awaitingHistory) return;
    if (!this.follower) {
      if (!existsSync(this.file)) return;
      // No history was read: from the start (a conversation that began after the view did).
      this.follower = new RolloutFollower({ readImage: readImageFileLazy });
      this.offset = 0;
      resetTailCursor(this.tailCursor);
    }
    const { entries, next } = readRolloutRecords(this.file, this.offset, {
      cursor: this.tailCursor,
      onOversized: ({ bytes }) => this.log(`skipped oversized rollout line (${(bytes / (1024 * 1024)).toFixed(1)} MiB)`),
    });
    if (!entries.length) {
      this.offset = next;
      return;
    }
    // Whether these lines end a turn (not an end read before: settle reads too, and would come back here).
    const panelsBefore = this.panels.version;
    let ended = false;
    for (const { rec: r, end } of entries) {
      for (const id of this.asyncQuestions.feed(r)) this.showAsyncQuestion(id);
      this.panels.feed(r);
      if (r?.type === "event_msg" && r.payload?.type === "error" && typeof r.payload.message === "string") {
        this.showWarning(r.payload.message);
      }
      const before = this.follower.turn;
      for (const ev of this.follower.feed(r)) this.emit(this.matchEcho(withImages(ev)));
      if (this.follower.turn !== before) ended = this.follower.turn === "ended";
      this.offset = end;
    }
    this.offset = next;
    if (this.panels.version !== panelsBefore) this.publishPanels();
    const usage = this.follower.usage();
    if (usage.contextTokens !== null && (usage.contextTokens !== this.usageNow.contextTokens || usage.contextWindow !== this.usageNow.contextWindow)) {
      this.usageNow = usage;
      this.emit({ type: "turn_end" });
    }
    // A turn that ended while the terminal never showed it working (a quick answer).
    if (ended && this.running && this.status !== "working" && this.status !== "blocked") this.settle();
  }

  /** A user message this chat sent: the echo that confirms it; any other came from the terminal. */
  private matchEcho(ev: NormalizedEvent): NormalizedEvent {
    if (ev.type !== "user_message") return ev;
    if (!this.running) this.runOn();
    if (ev.source === "system" || isSystemEnvelope(ev.text)) return { ...ev, source: "system" };
    const now = Date.now();
    this.sent = this.sent.filter((s) => now - s.at < SENT_TTL_MS);
    this.sentAnswers = this.sentAnswers.filter((s) => now - s.at < SENT_TTL_MS);
    const ai = this.sentAnswers.findIndex((s) => norm(s.text) === norm(ev.text));
    if (ai >= 0) {
      this.sentAnswers.splice(ai, 1);
      return { ...ev, source: "composer" };
    }
    const i = this.sent.findIndex((s) => norm(s.text) === norm(ev.text) || norm(imageLines(s.text).text) === norm(ev.text));
    if (i < 0) return { ...ev, source: "external" };
    const [s] = this.sent.splice(i, 1);
    const qi = this.queued.findIndex((q) => q.id === s!.id);
    if (qi >= 0) {
      this.queued.splice(qi, 1);
      this.publishQueue();
    }
    const { source: _source, ...rest } = ev;
    return { ...rest, clientId: s!.id };
  }

  // ---------------------------------------------------------------- its dialogs

  private showAsyncQuestion(id: string): void {
    this.emit({ type: "ask_closed", id });
    const ask = this.asyncQuestions.ask(id);
    if (ask) this.emit({ type: "ask", ask });
  }

  private answerAsyncQuestion(id: string, a: AskAnswer): void {
    if (this.asyncAnswering.has(id)) return;
    if ("cancelled" in a) { this.asyncQuestions.dismiss(id); return; }
    const questions = this.asyncQuestions;
    this.asyncAnswering.add(id);
    void (async () => {
      const text = questions.reply(id, a);
      const screen = await this.screenText();
      if (questions !== this.asyncQuestions || !questions.ask(id)) throw new Error(CHANGED);
      if (!this.live || !this.codexRuns()) throw new Error("Codex's terminal is no longer running.");
      if (screen === null || !codexAtPrompt(screen)) throw new Error("Codex has another dialog open. Close it before answering this question.");
      // Paste the TUI's own structured reply into its composer. Codex handles
      // it as a follow-up while working, or a new turn when it has finished.
      // A queued question can mark the terminal blocked even with its composer
      // open. Only bypass that status after checking the current screen above.
      this.sentAnswers.push({ text, at: Date.now() });
      const r = await this.hc(["send", "--json", "--force", this.opts.terminal, text], 70_000);
      if (r.code !== 0) {
        const idx = this.sentAnswers.findIndex((s) => s.text === text);
        if (idx >= 0) this.sentAnswers.splice(idx, 1);
        throw new Error(sendError(r.stdout || r.stderr) || `hc send: exit ${r.code}`);
      }
      questions.dismiss(id);
      if (questions === this.asyncQuestions) this.emit({ type: "ask_closed", id });
    })().catch((e: Error) => {
      this.emit({ type: "notice", level: "warning", source: "host", text: `Couldn't send the answer to Codex: ${e.message}` });
      if (questions === this.asyncQuestions) this.showAsyncQuestion(id);
    }).finally(() => this.asyncAnswering.delete(id));
  }

  private watchAsk(): void {
    if (this.askTimer || this.disposed) return;
    this.askTimer = setTimeout(() => void this.pollAsk(), 0);
    this.askTimer.unref();
  }

  private async pollAsk(): Promise<void> {
    if (!this.disposed && this.status === "blocked" && !this.answering && Date.now() >= this.askHold) {
      const screen = await this.screenText();
      if (!this.disposed && this.status === "blocked" && !this.answering && Date.now() >= this.askHold && screen !== null) {
        this.showAsk(readCodexPrompt(screen));
        // A collapsed async question leaves Codex working under the same "blocked" status.
        if (!this.ask && !this.awaitingHistory && codexQueuedCollapsed(screen)) this.syncActivity(screen);
        else this.stopWorkStatus();
      }
    }
    this.askTimer = null;
    if (!this.disposed && this.status === "blocked") {
      this.askTimer = setTimeout(() => void this.pollAsk(), ASK_MS());
      this.askTimer.unref();
    }
  }

  private async screenPrompt(): Promise<CodexPrompt | null | undefined> {
    const text = await this.screenText();
    return text === null ? undefined : readCodexPrompt(text);
  }

  private showAsk(p: CodexPrompt | null): void {
    const key = p ? codexPromptKey(p) : null;
    if (this.ask && key === this.ask.key) {
      this.ask.prompt = p!;
      return;
    }
    this.closeAsk();
    if (!p || !key) return;
    const id = `tv-ask-${++this.askSeq}`;
    this.ask = { id, key, prompt: p };
    this.emit({ type: "ask", ask: this.askOf(id, p) });
  }

  private closeAsk(): void {
    if (!this.ask) return;
    this.emit({ type: "ask_closed", id: this.ask.id });
    this.ask = null;
  }

  private askOf(id: string, p: CodexPrompt): Ask {
    if (p.kind === "question") {
      const options = p.rows.map((r) => ({ label: r.label, ...(r.description ? { description: r.description } : {}) }));
      const title = /^Question 1\/1\b/.test(p.progress ?? "") || !p.progress ? "Codex has a question" : `Codex has a question (${p.progress.replace(/^Question /, "").replace(/\s*\(.*$/, "")})`;
      return { id, kind: "questions", title, questions: [{ id: "q", question: p.question || "Codex asks", options, multiSelect: false, allowOther: Boolean(p.other || p.freeform) }] };
    }
    const hooksReview = p.kind === "approval" && /^Hooks need review$/i.test(p.title);
    let firstYes = true;
    const choice = (r: CodexRow) => {
      if (hooksReview) {
        if (/^Review hooks\b/i.test(r.label)) {
          return { id: `r${r.stop}`, label: r.label, kind: "allow" as const, openTerminal: true, description: r.description ?? "Inspect and trust individual hooks in Codex's terminal" };
        }
        if (/^Trust\b/i.test(r.label)) {
          return { id: `r${r.stop}`, label: r.label, kind: "allow_always" as const, description: r.description ?? "Trust all new or changed hooks and continue in Chat view" };
        }
        if (/^(?:Continue without trusting|No|Cancel|Skip)\b/i.test(r.label)) {
          return { id: `r${r.stop}`, label: r.label, kind: "deny" as const, takesReason: false, description: r.description ?? "Continue without running untrusted hooks" };
        }
        return { id: `r${r.stop}`, label: r.label, kind: "other" as const, ...(r.description ? { description: r.description } : {}) };
      }
      const yes = /^(Yes|Allow|Trust)\b/i.test(r.label);
      const kind = /^(No|Cancel|Back to)\b/i.test(r.label) ? "deny" as const
        : yes && firstYes ? "allow" as const
          : /^Yes, and (?:don't ask again|allow)|for this (?:session|conversation)|in the future/i.test(r.label) ? "allow_always" as const : "other" as const;
      if (yes) firstYes = false;
      const noReason = kind === "deny" && !/^No\b/i.test(r.label);
      return { id: `r${r.stop}`, label: r.label, kind, ...(noReason ? { takesReason: false } : {}), ...(r.description ? { description: r.description } : {}) };
    };
    if (p.kind === "approval") {
      // The command or what it asks about, as the terminal shows it; a `$ command` line as code.
      const body = p.body.split("\n").map((l) => (/^\$ /.test(l) ? `\`\`\`sh\n${l.slice(2)}\n\`\`\`` : l)).join("\n\n");
      return { id, kind: "permission", title: p.title.replace(/^Would you like to /, "Codex wants to ").replace(/\?$/, ""), ...(body ? { message: body } : {}), choices: p.rows.map(choice) };
    }
    return { id, kind: "permission", title: p.title, ...(p.body ? { message: p.body } : {}), choices: p.rows.map((r, i) => ({ ...choice(r), ...(i === 0 ? { kind: "allow" as const } : {}) })) };
  }

  private async pressKeys(keys: string[]): Promise<void> {
    if (!keys.length) return;
    this.log(`dialog: keys ${keys.join(" ")}`);
    const r = await this.hc(["keys", "--json", this.opts.terminal, ...keys], 10_000);
    if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `hc keys: exit ${r.code}`);
  }

  /** Until the screen shows what the keys before did (the cursor on a row): a paste ahead of the redraw lands where the cursor was. */
  private async screenShows(what: (p: CodexPrompt) => boolean, ms = 2500): Promise<CodexPrompt> {
    for (const t0 = Date.now(); ; await new Promise((r) => setTimeout(r, 80))) {
      const p = await this.screenPrompt();
      if (p && what(p)) return p;
      if (Date.now() - t0 > ms) throw new Error("Codex didn't take the keys: answer in its terminal (Ctrl+Shift+J)");
    }
  }

  private async typeAnswer(text: string): Promise<void> {
    this.log(`dialog: typed ${text.length} chars`);
    const r = await this.hc(["send", "--json", "--force", this.opts.terminal, text.replace(/\s*\n\s*/g, " ").trim()], 20_000);
    if (r.code !== 0) throw new Error(sendError(r.stdout || r.stderr) || `hc send: exit ${r.code}`);
  }

  /** After a "No" that took a reason: once Codex is back at its prompt, the reason as a message. */
  private async sendReason(reason: string): Promise<void> {
    for (const t0 = Date.now(); this.status === "blocked" && Date.now() - t0 < 5000; ) await new Promise((r) => setTimeout(r, 100));
    const r = await this.hc(["send", "--json", this.opts.terminal, reason], 70_000);
    if (r.code !== 0) throw new Error(sendError(r.stdout || r.stderr) || `hc send: exit ${r.code}`);
  }

  private async answerAsk(key: string, a: AskAnswer): Promise<void> {
    const p = await this.screenPrompt();
    if (!p || codexPromptKey(p) !== key) throw new Error(CHANGED);
    if ("cancelled" in a) return this.pressKeys(["esc"]);
    if (p.kind === "question") return this.answerQuestion(p, "answers" in a ? a.answers.q : undefined);
    if (!("choice" in a)) return this.pressKeys(["esc"]);
    const row = p.stops.find((r) => `r${r.stop}` === a.choice);
    if (!row) throw new Error(CHANGED);
    await this.pressKeys(row.key ? [row.key] : [...codexMovesTo(p, row), "enter"]);
    const reason = a.message?.trim() ?? "";
    if (reason && /^No\b/i.test(row.label)) {
      this.sent.push({ id: `reason-${Date.now()}`, text: reason, at: Date.now() });
      await this.sendReason(reason);
    }
  }

  private async answerQuestion(p: Extract<CodexPrompt, { kind: "question" }>, v: string | string[] | undefined): Promise<void> {
    if (v === undefined) return this.pressKeys(["esc"]);
    const pick = (Array.isArray(v) ? v[0] : v)?.trim() ?? "";
    const row = p.rows.find((r) => r.label === pick);
    if (row) return this.pressKeys([...codexMovesTo(p, row), "enter"]);
    if (!pick) return this.pressKeys(["enter"]);
    if (p.freeform) {
      // The answer field: the cursor on it, then the text and Enter.
      await this.pressKeys(codexMovesTo(p, p.freeform));
      await this.screenShows((now) => now.stops.find((r) => r.selected)?.stop === p.freeform!.stop);
      return this.typeAnswer(pick);
    }
    if (p.other) {
      // None of the above with the text as its notes (Tab opens them).
      await this.pressKeys([...codexMovesTo(p, p.other), "tab"]);
      await new Promise((r) => setTimeout(r, 250));
      return this.typeAnswer(pick);
    }
    throw new Error("This question takes one of its options only.");
  }

  // ---------------------------------------------------------------- the adapter

  async start(session: string | null, host: AdapterHost): Promise<StartInfo> {
    this.host = host;
    this.watch();
    await Promise.race([this.snapshot, new Promise((r) => setTimeout(r, 5000))]);
    if (!this.live) throw new AgentError(`Terminal ${this.opts.terminal} has ended.`, true);
    await this.checkSession();
    this.refreshBilling();
    if (!this.file && session && existsSync(session)) {
      this.file = session;
      this.thread = UUID.exec(basename(session))?.[0] ?? null;
      this.emit({ type: "session", id: this.thread, file: session });
    }
    if (!this.file) {
      this.log("no Codex conversation found yet: waiting for one");
      // Until its first turn writes one: the model it started on, as Codex picks it (models.ts).
      const tui = this.tuiPid();
      const start = tui ? startingModel(this.io.argv(tui), this.home()) : null;
      if (start?.model) this.emit({ type: "model", model: { provider: "openai", id: start.model, name: start.model, reasoning: true, contextWindow: null, input: ["text", "image"] } });
      if (start?.effort) this.emit({ type: "thinking", level: start.effort });
    }
    this.tailTimer = setInterval(() => this.tail(), TAIL_MS());
    this.tailTimer.unref();
    this.sessionTimer = setInterval(() => void this.checkSession(), SESSION_MS());
    this.sessionTimer.unref();
    const streaming = this.status === "working" || this.status === "blocked";
    if (streaming) this.running = true;
    if (this.status === "blocked") this.watchAsk();
    const hasHistory = Boolean(this.file && existsSync(this.file));
    this.awaitingHistory = Boolean(session) || hasHistory;
    if (this.status !== "blocked" && !this.awaitingHistory) this.watchWorkStatus();
    this.started = true;
    return { streaming, hasHistory };
  }

  async history(): Promise<NormalizedEvent[]> {
    this.awaitingHistory = false;
    this.activityTextNow = null;
    const file = this.file;
    if (!file || !existsSync(file)) {
      if (this.status !== "blocked") this.watchWorkStatus();
      return [];
    }
    this.tailGuard.reset();
    resetTailCursor(this.tailCursor);
    let snapshot: { records: Rec[]; next: number };
    try {
      snapshot = readRolloutRecords(file, 0, {
        cursor: this.tailCursor,
        onOversized: ({ bytes }) => this.log(`skipped oversized rollout line (${(bytes / (1024 * 1024)).toFixed(1)} MiB)`),
      });
    } catch {
      snapshot = { records: [], next: 0 };
    }
    this.offset = snapshot.next;
    const records = rolloutRecords(file, this.home(), 0, snapshot.records);
    const past = new RolloutFollower({ history: true, readImage: readImageFileLazy });
    const out: NormalizedEvent[] = [];
    // The model, effort and limits it had last are the chat's state, not its history: sent as they are now.
    const now = new Map<string, NormalizedEvent>();
    this.asyncQuestions = new AsyncQuestions();
    this.panels = new CodexPanels(this.thread ?? "");
    for (const r of records) {
      this.asyncQuestions.feed(r);
      this.panels.feed(r);
    }
    this.publishPanels();
    for (const r of records) for (const ev of past.feed(r)) {
      if (ev.type === "model" || ev.type === "thinking") now.set(ev.type, ev);
      else if (ev.type === "status") now.set(`status:${ev.key}`, ev);
      else out.push(withImages(ev));
    }
    // Drop already-loaded messages from `sent` so a later identical prompt doesn't match a stale optimistic send.
    const loadedUsers = new Set(out.filter((e): e is Extract<NormalizedEvent, { type: "user_message" }> => e.type === "user_message").map((e) => norm(e.text)));
    if (loadedUsers.size) this.sent = this.sent.filter((s) => !loadedUsers.has(norm(s.text)) && !loadedUsers.has(norm(imageLines(s.text).text)));
    for (const ev of now.values()) this.emit(ev);
    // A turn still running stays open for the live follower: its items come as they finish.
    out.push(...past.mapper.turnCompleted(past.thread ?? "", { status: "completed" }).filter((e) => e.type === "assistant_end"));
    this.usageNow = past.usage();
    if (this.usageNow.contextTokens !== null) this.emit({ type: "turn_end" });
    this.follower = new RolloutFollower({ readImage: readImageFileLazy });
    this.follower.thread = past.thread;
    this.follower.mapper.reset(past.thread);
    this.follower.model = past.model;
    this.follower.effort = past.effort;
    this.follower.contextWindow = past.contextWindow;
    this.follower.limits = past.limits;
    for (const id of this.asyncQuestions.ids()) this.showAsyncQuestion(id);
    if (this.status !== "blocked") this.watchWorkStatus();
    return out;
  }

  /** Whether a `blocked` terminal is only showing a collapsed non-blocking async-question queue above an open composer. */
  private async blockedAtOpenPrompt(): Promise<boolean> {
    if (this.status !== "blocked") return false;
    if (this.ask) return false;
    const screen = await this.screenText();
    return screen !== null && codexQueuedCollapsed(screen);
  }

  /** Checks whether the terminal screen currently blocks typing a chat message; returns true when `--force` is needed. */
  private async guardSendScreen(): Promise<{ forceSend: boolean; screen?: string | null }> {
    if (this.status === "blocked") {
      if (await this.blockedAtOpenPrompt()) return { forceSend: true };
      throw new Error(this.ask ? ASKING_CARD : ASKING);
    }
    const screen = await this.screenText();
    if (screen !== null && codexHooksOverlayOpen(screen)) throw new Error(HOOKS_OVERLAY);
    return { forceSend: false, screen };
  }

  /** Typed into the terminal, as the person would; mid-run Codex takes it into the turn. */
  async prompt(p: { id: string; text: string; images: ImageBlock[]; mode: PromptMode; busy: boolean; noBang?: boolean }): Promise<{ disposition: Disposition }> {
    if (!this.live) throw new AgentError("Codex's terminal has ended.", true);
    if (!this.codexRuns()) throw new Error("Codex isn't running in its terminal. Start it there (Ctrl+Shift+J flips to it).");
    const { forceSend } = await this.guardSendScreen();
    // `!command`: Codex runs it in a shell of its own and shows it; only at rest, single-line, as Ctrl+! does.
    const trimmed = p.text.trim();
    const bang = !p.noBang && !/[\r\n]/.test(trimmed) && trimmed.length <= 4000 ? /^!\s*([^\s=!].*)$/.exec(trimmed) : null;
    if (bang && this.status === "working") throw new Error(BUSY);
    const command = Boolean(bang) || /^\/\S/.test(trimmed);
    if (command && p.images.length) throw new Error("Images go with a message, not a command: send them on their own or with words.");
    if (p.images.length && !this.opts.sentDir) throw new Error(NO_IMAGES);
    // Images: saved as files and named in the message, which Codex opens with its image viewer (sent-images.ts).
    const files = p.images.length ? saveImages(this.opts.sentDir!, p.images) : [];
    const text = bang ? `!${bang[1]!.trim()}` : files.length ? withImageLines(p.text, files) : p.text;
    const sent = { id: p.id, text: p.text, at: Date.now() };
    if (!command) this.sent.push(sent);
    const display = p.text.trim() || (p.images.length === 1 ? "[1 image]" : `[${p.images.length} images]`);
    const queuedEntry = p.busy && !command ? { id: p.id, text: display } : null;
    if (queuedEntry) {
      this.queued.push(queuedEntry);
      this.publishQueue();
    }
    const r = await this.hc(["send", "--json", ...(forceSend ? ["--force"] : []), this.opts.terminal, text], 70_000);
    if (r.code !== 0) {
      this.sent = this.sent.filter((x) => x !== sent);
      if (queuedEntry) {
        this.queued = this.queued.filter((q) => q.id !== queuedEntry.id);
        this.publishQueue();
      }
      throw new Error(`Couldn't type into the terminal: ${sendError(r.stdout || r.stderr) || `hc exit ${r.code}`}`);
    }
    if (command) return { disposition: "handled" };
    return { disposition: p.busy ? "queued" : "started" };
  }

  readonly nativeForkToTab = true;

  canForkQueued(): boolean {
    return this.live && !this.disposed && !this.quitSaid && Boolean(this.thread);
  }

  /** Native Codex fork in a sibling terminal tab (`codex fork --no-daemon <threadId> <prompt>`). */
  async planForkToTab(p: { text: string; images: ImageBlock[]; imagePaths: string[] }): Promise<ForkToTabPlan> {
    if (!this.thread) throw new Error("No active Codex session to fork yet.");
    if (p.images.length && !this.opts.sentDir) throw new Error(NO_IMAGES);
    const files = p.images.length ? saveImages(this.opts.sentDir!, p.images) : [];
    const argv = [this.opts.command, "fork", "--no-daemon"];
    if (this.modelNow) argv.push("-m", this.modelNow);
    if (this.effortNow) argv.push("-c", `model_reasoning_effort="${this.effortNow}"`);
    for (const f of files) argv.push("-i", f);
    argv.push(this.thread);
    if (p.text.trim()) argv.push(p.text.trim());
    return { kind: "terminal", argv, folder: this.opts.cwd, name: "codex", nativeFork: true };
  }

  btwContext(): BtwContext {
    return {
      provider: "codex",
      command: this.opts.command,
      cwd: this.opts.cwd,
      sessionFile: this.file,
      sessionId: this.thread,
      configDir: this.home(),
      model: this.modelNow,
      thinking: this.effortNow === "persistent" ? null : this.effortNow,
      terminalView: true,
    };
  }

  async clearQueue(): Promise<string[]> {
    this.clearQueued();
    return [];
  }

  abort(): void {
    void this.hc(["interrupt", "--json", this.opts.terminal], 10_000).then((r) => {
      if (r.code !== 0) this.log(`interrupt: ${(r.stderr || r.stdout).trim()}`);
    });
  }

  answer(askId: string, a: AskAnswer): void {
    if (this.asyncQuestions.ask(askId)) { this.answerAsyncQuestion(askId, a); return; }
    const ask = this.ask;
    const what = "choice" in a ? `choice ${a.choice}${a.message ? " with a reason" : ""}` : Object.keys(a).join(",");
    if (!ask || ask.id !== askId) {
      this.log(`dialog: ${what} for ${askId}, not the open one (${ask?.id ?? "none"})`);
      return;
    }
    this.log(`dialog: ${ask.prompt.kind} ${askId}: ${what}`);
    const chosenRow = "choice" in a ? ask.prompt.stops.find((r) => `r${r.stop}` === a.choice) : undefined;
    const opensHooksOverlay = ask.prompt.kind === "approval" && /^Hooks need review$/i.test(ask.prompt.title)
      && Boolean(chosenRow && /^Review hooks\b/i.test(chosenRow.label));
    if (opensHooksOverlay) this.pendingHooksOverlayUntil = Date.now() + 15_000;
    this.ask = null;
    this.answering = true;
    void this.answerAsk(ask.key, a)
      .catch((e: Error) => {
        if (opensHooksOverlay) this.pendingHooksOverlayUntil = 0;
        this.emit({ type: "notice", level: "warning", source: "host", text: `Couldn't answer in Codex's terminal: ${e.message}` });
      })
      .finally(() => {
        this.answering = false;
        this.askHold = Date.now() + ASK_SETTLE_MS;
      });
  }

  async dispose(): Promise<void> {
    this.kill();
  }

  kill(): void {
    this.disposed = true;
    this.pendingHooksOverlayUntil = 0;
    for (const t of [this.tailTimer, this.sessionTimer, this.eventsRetry, this.askTimer, this.workTimer]) if (t) clearTimeout(t);
    this.events?.kill();
    this.events = null;
  }

  /** Codex's /model picker's models (models.ts), and the current one if the catalog hides it. */
  async listModels(): Promise<AgentModel[]> {
    this.refreshBilling();
    const activeKind = this.billingNow?.kind ?? "oauth";
    const base: AgentModel[] = codexModels(this.home())
      .filter((m) => m.listed || m.id === this.modelNow)
      .map((m) => ({
        provider: "openai",
        id: m.id,
        name: m.name,
        reasoning: m.efforts.length > 0,
        enabled: true,
        billing: activeKind,
        ...(m.efforts.includes("persistent") ? { persistent: true } : {}),
      }));
    if (activeKind !== "api" && activeKind !== "team" && hasSavedApiKey("openai")) {
      for (const entry of API_CATALOG_BY_VENDOR.openai) {
        base.push({
          provider: "openai-api",
          id: entry.id,
          name: entry.name,
          reasoning: entry.reasoning,
          enabled: true,
          billing: "api",
          handoff: { harness: "codex", targetBilling: "api", apiVendor: "openai", modelId: entry.id },
        });
      }
    } else if (activeKind === "api" || activeKind === "team") {
      base.push({
        provider: "openai-oauth",
        id: "default",
        name: "ChatGPT Subscription (Default)",
        reasoning: true,
        enabled: true,
        billing: "oauth",
        handoff: { harness: "codex", targetBilling: "oauth", modelId: "" },
      });
    }
    return base;
  }

  /** The Codex TUI's process in the terminal (the foreground, or one under it). */
  private tuiPid(): number | null {
    const fg = this.fg;
    return fg ? this.io.tree(fg.pid).find((p) => isCodexTui(this.io.argv(p))) ?? null : null;
  }

  /**
   * A /model line typed into the TUI (models.ts), as the person would type it: Codex sets the model at once,
   * with no picker, and says so on its screen ("Model changed to …"), or prints why not: that refusal is this
   * one's error. Its screen answers well before `hc send` is done (it waits a few seconds for a turn the line
   * never starts); without either line on it, the send's end and a second more are the answer.
   */
  private async typeModelCommand(line: string): Promise<void> {
    if (!this.live) throw new AgentError("Codex's terminal has ended.", true);
    if (!this.codexRuns()) throw new Error("Codex isn't running in its terminal. Start it there (Ctrl+Shift+J flips to it).");
    const { forceSend, screen: checkedScreen } = await this.guardSendScreen();
    const before = checkedScreen !== undefined ? checkedScreen : await this.screenText();
    const conversationBefore = before === null ? null : stripCodexSidebar(before);
    const expected = /--reasoning=(\S+)$/.exec(line)?.[1];
    const changingPersistent = expected === "persistent" || this.effortNow === "persistent";
    let sent: { code: number | null; out: string } | null = null;
    let sentAt = 0;
    void this.hc(["send", "--json", ...(forceSend ? ["--force"] : []), this.opts.terminal, line], 70_000).then((r) => {
      sent = { code: r.code, out: r.stdout || r.stderr };
      sentAt = Date.now();
    });
    for (const t0 = Date.now(); Date.now() - t0 < 75_000;) {
      await new Promise((res) => setTimeout(res, 250));
      const done = sent as { code: number | null; out: string } | null;
      if (done && done.code !== 0) throw new Error(`Couldn't type into the terminal: ${sendError(done.out) || `hc exit ${done.code}`}`);
      const after = await this.screenText();
      const answer = after === null ? null : modelAnswer(newLines(conversationBefore, stripCodexSidebar(after)));
      if (answer && "refused" in answer) throw new Error(`Codex: ${answer.refused}`);
      if (answer) return;
      // An effort-only command may just update the footer. A transition to the
      // requested level confirms it even while hc is waiting for a new turn.
      if (after && line === `/model --reasoning=${expected}` && expected && changingPersistent
          && before && readCodexStatusBar(before)?.effort !== expected && readCodexStatusBar(after)?.effort === expected) return;
      if (done && Date.now() - sentAt > 1000) {
        if (expected && changingPersistent
            && (!after || readCodexStatusBar(after)?.effort !== expected)) {
          throw new Error("Codex did not confirm the change to Persistent mode. Check the terminal before sending.");
        }
        return;
      }
    }
    throw new Error("Codex did not confirm the model change.");
  }

  async setModel(_provider: string, id: string): Promise<void> {
    if (id === this.modelNow) return; // already (Codex refuses a hidden model by name, even the current one)
    const m = codexModels(this.home()).find((x) => x.id === id);
    if (!m) throw new Error(`Codex's model list has no "${id}".`);
    // The effort it has now, where the new model has it; else the model's own default (as Codex's picker does).
    const effort = this.effortNow && m.efforts.includes(this.effortNow) ? this.effortNow : m.defaultEffort;
    await this.typeModelCommand(`/model ${id}${effort ? ` --reasoning=${effort}` : ""}`);
    this.emit({ type: "model", model: { provider: "openai", id, name: id, reasoning: m.efforts.length > 0, contextWindow: m.contextWindow, input: ["text", "image"] } });
    if (effort) this.emit({ type: "thinking", level: effort });
  }

  async setThinking(level: string): Promise<void> {
    const m = this.modelNow ? codexModels(this.home()).find((x) => x.id === this.modelNow) : undefined;
    if (level === "persistent" && !m?.efforts.includes(level)) throw new Error("This model does not offer Persistent mode.");
    if (m?.efforts.length && !m.efforts.includes(level)) throw new Error(`${m.name} has ${m.efforts.join(", ")}.`);
    await this.typeModelCommand(`/model --reasoning=${level}`);
    this.emit({ type: "thinking", level });
  }

  private publishPanels() {
    this.emit({ type: "swarm", swarm: this.panels.snapshot() });
    this.emit({ type: "artifacts", artifacts: this.panels.artifacts() });
  }

  swarmRefresh() { return this.panels.snapshot(); }
  swarmMember(name: string, limit?: number) { return this.panels.member(name, limit); }
  readArtifact(name: string) { return this.panels.read(name); }

  private readyForPanel() {
    if (this.awaitingHistory || this.binding) throw new Error("Codex is loading the conversation. Try again in a moment.");
    this.tail();
    if (this.ask || this.status === "blocked" || this.asyncQuestions.ids().length) throw new Error(ASKING_CARD);
  }

  async swarmAction(req: SwarmActionRequest, send: (text: string) => Promise<void>) {
    this.readyForPanel();
    await send(this.panels.request(req));
  }

  async artifactReview(req: ArtifactReviewRequest, send: (text: string) => Promise<void>) {
    if (req.action === "dismiss") return;
    this.readyForPanel();
    const panels = this.panels;
    const message = panels.review(req);
    await send(message);
    if (panels !== this.panels) return;
    panels.applyReview(message);
    this.emit({ type: "artifacts", artifacts: panels.artifacts() });
  }

  async commands(): Promise<AgentCommand[]> {
    return VIEW_COMMANDS.map(([name, description]) => ({ name, description, source: "extension" as const }));
  }

  async usage(): Promise<UsageInfo> {
    const { contextTokens, contextWindow } = this.usageNow;
    const percent = contextTokens !== null && contextWindow ? Math.round((contextTokens / contextWindow) * 100) : null;
    return { contextTokens, contextWindow, percent, cost: null };
  }

  tuiCommand(): string[] {
    return [];
  }

  async setPermissionMode(): Promise<void> {
    throw new Error(NOT_HERE);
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
