// Pi as the person's own TUI in a Herdr terminal, shown as a chat: the terminal
// view (Ctrl+Shift+J flips a Pi terminal to it and back), matching
// providers/claude/terminal.ts, providers/codex/terminal.ts, and
// providers/antigravity/terminal.ts. Nothing here runs Pi. The TUI stays the
// sole owner of its session, so the chat and the terminal show the same agent
// and a flip changes nothing:
//
// - the terminal: `hc events --terminal <t>` gives its agent status (OSC 7501:
//   working / blocked / done / error / idle), its foreground process, labels,
//   and its end;
// - the session: `herdr-chat-lock`'s `herdr-chat.session` terminal label (set
//   on start and on every /new, /resume, /fork, /tree), with argv `--session`
//   and newest-session fallbacks (bind.ts);
// - the timeline: Pi's session JSONL tailed incrementally on the active tree
//   branch (items.ts), reloading automatically on /new, /resume, or /tree
//   branch switches;
// - sending: `hc send` (paste and Enter, as the person would: mid-run Pi takes
//   Enter as steering); stopping: `hc interrupt`;
// - dialogs: while blocked, Pi's `confirm`, `select`, and `input` screens are
//   read (screen.ts) and answered via `hc keys` / `hc send --force`;
// - pickers: model (`pi --list-models`, `/model <provider/id>`) and thinking
//   level (`/thinking <level>`).
import { execFile, spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { bindPiSession, isPiTui, LINUX_IO } from "./bind.ts";
import type { PiBindIO, PiBinding } from "./bind.ts";
import { activeBranchEntries, PiSessionFollower } from "./items.ts";
import { contentText, countImages } from "./content.ts";
import { userText } from "./skill.ts";
import { newLines, parseListModelsOutput, piCommandAnswer, piStartingState, probeLocalModelAvailability } from "./models.ts";
import type { PiCatalogModel } from "./models.ts";
import { piAtPrompt, piEditorText, piMovesTo, piPromptKey, readPiFooter, readPiPrompt } from "./screen.ts";
import type { PiFooterInfo, PiPrompt } from "./screen.ts";
import { PI_THINKING_LEVELS, modelEnabled } from "./adapter.ts";
import { agentDir, readSettings } from "./sessions.ts";
import { PI_TOOLS } from "./tools.ts";
import { imageLines, pruneImages, saveImages } from "../sent-images.ts";
import { waitForPrompt } from "../prompt-wait.ts";
import { forkingNow, refuseFork, refuseInput, typeUntil } from "../terminal-fork.ts";
import { typedText } from "../../skill.ts";
import { isSystemEnvelope } from "../../envelopes.ts";
import type { PromptWait } from "../prompt-wait.ts";
import { AgentError } from "../types.ts";
import type {
  AdapterHost, AdapterOptions, AgentCommand, AgentModel, Ask, AskAnswer, BtwContext, Capabilities, Disposition,
  ForkPoint, ForkToTabPlan, ImageBlock, ModelInfo, NormalizedEvent, PromptMode, ProviderAdapter, SessionSource,
  StartInfo, UsageInfo,
} from "../types.ts";

type Rec = Record<string, any>;
type Fg = { pid: number; name: string | null; argv: string[] };

const num = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
const TAIL_MS = () => num(process.env.HERDR_CHAT_TAIL_MS, 150);
const SESSION_MS = () => num(process.env.HERDR_CHAT_SESSION_MS, 1500);
const ASK_MS = () => num(process.env.HERDR_CHAT_ASK_MS, 500);
const ASK_SETTLE_MS = 700;
const SENT_TTL_MS = 10 * 60_000;
const MODELS_TTL_MS = 60_000;
const AGENT_APPS = new Set(["pi"]);

const NOT_HERE = "Do that in Pi's terminal: Ctrl+Shift+J flips to it.";
const BUSY = "Pi is working: run the command when it's done, or in a new tab.";
const ASKING = "Pi is asking something in its terminal: answer it there first (Ctrl+Shift+J shows it), then send.";
const ASKING_CARD = "Pi is asking something: answer its card above the composer first, then send.";
const CHANGED = "Pi's dialog changed in the terminal: answer the new one.";
const NO_IMAGES = "Images can't be sent from here: paste them in Pi's terminal (Ctrl+Shift+J shows it).";

/** An `@` mention of a local file, as Pi's TUI reads it (quoted when the path has whitespace). */
const mention = (p: string) => (/\s/.test(p) ? `@"${p}"` : `@${p}`);

/** Why `hc send` refused, in words. */
function sendError(out: string): string {
  try {
    const e = JSON.parse(out.trim().split("\n").pop() ?? "")?.error;
    if (e?.kind === "blocked") return ASKING;
    if (typeof e?.message === "string") return e.message;
  } catch {}
  return out.trim();
}

/** Pi's built-in slash commands for the `/` autocomplete menu in terminal view. */
const VIEW_COMMANDS: [string, string][] = [
  ["model", "Pick the model"],
  ["thinking", "Set the thinking level"],
  ["compact", "Compact the conversation"],
  ["new", "Start a new session"],
  ["resume", "Resume another session (in the terminal)"],
  ["name", "Set the session display name"],
  ["tree", "Navigate the session tree (in the terminal)"],
  ["clone", "Duplicate the current session"],
  ["session", "Show session info and stats (in the terminal)"],
  ["export", "Export the session (HTML or JSONL)"],
  ["import", "Import a JSONL session"],
  ["share", "Share the session (in the terminal)"],
  ["settings", "Open Pi settings (in the terminal)"],
  ["scoped-models", "Configure model cycling (in the terminal)"],
  ["login", "Add provider authentication (in the terminal)"],
  ["logout", "Remove provider authentication (in the terminal)"],
  ["llama", "Manage llama.cpp router models (in the terminal)"],
  ["mcp", "Manage MCP servers (in the terminal)"],
  ["trust", "Save project trust decision (in the terminal)"],
  ["reload", "Reload extensions, skills, templates, and themes"],
  ["hotkeys", "Show keyboard shortcuts (in the terminal)"],
  ["changelog", "Show Pi's changelog (in the terminal)"],
  ["bug", "Prepare a Pi bug report (in the terminal)"],
  ["quit", "Quit Pi"],
];

export type PiTerminalOptions = AdapterOptions & {
  /** The terminal the TUI runs in (`t7`, as the host's core names it). */
  terminal: string;
  hc: string;
  /** What process/file binding reads (tests stand in for /proc). */
  io?: PiBindIO;
  /** Where a message's images are saved for Pi to read (sent-images.ts); none: no images. */
  sentDir?: string;
  /** Optional custom model catalog loader for tests. */
  loadModels?: () => Promise<PiCatalogModel[]>;
};

const norm = (s: string) => s.replace(/\s+/g, " ").trim();

export class PiTerminalAdapter implements ProviderAdapter {
  readonly id = "pi";
  readonly name = "Pi";
  readonly tools = PI_TOOLS;
  readonly capabilities: Capabilities = {
    steer: true, followUp: true, thinkingLevels: PI_THINKING_LEVELS, permissions: false, permissionModes: [],
    extensionUi: false, compact: false, compactInstructions: false, rename: false, fork: true,
    images: true, cost: true, tui: false,
  };
  // /resume opens Pi's own interactive picker in the terminal.
  readonly sessions: SessionSource = { kind: "files", files: () => [], describe: () => null };

  private opts: PiTerminalOptions;
  private io: PiBindIO;
  private host: AdapterHost | null = null;
  private events: ChildProcessWithoutNullStreams | null = null;
  private eventsRetry: NodeJS.Timeout | null = null;
  private tailTimer: NodeJS.Timeout | null = null;
  private sessionTimer: NodeJS.Timeout | null = null;
  private disposed = false;
  private live = true;
  private status: string | null = null;
  private fg: Fg | null = null;
  private labelSession: string | null = null;
  /** herdr-chat-lock's version in that Pi (its terminal's `herdr-chat-lock.version` label): 2 has /herdr-chat-fork. */
  private lockVersion = 0;
  /** A /fork from the chat is typing in the terminal: sends wait. */
  private forking = false;
  private file: string | null = null;
  private sessionId: string | null = null;
  private agentDir: string | null = null;
  private tuiArgv: string[] = [];
  private follower: PiSessionFollower | null = null;
  private offset = 0;
  private awaitingHistory = false;
  private started = false;
  private running = false;
  private settling = false;
  private sent: { id: string; text: string; at: number }[] = [];
  private queued: { id: string; text: string; raw: string; sendText: string }[] = [];
  private sendingNow = false;
  private suppressedSettle = false;
  private sendNowCancelled = false;
  private sendNowSettleTimer: NodeJS.Timeout | null = null;
  private quitSaid = false;
  private noSessionSaid = false;
  private unsureSaid = false;
  private bindingPromise: Promise<void> | null = null;
  private catalog: PiCatalogModel[] = [];
  private catalogAt = 0;
  private footerInfo: PiFooterInfo | null = null;
  private modelNow: { provider: string; id: string } | null = null;
  private thinkingNow: string | null = null;
  private usageNow: UsageInfo = { contextTokens: null, contextWindow: null, percent: null, cost: null };
  private ask: { id: string; key: string; prompt: PiPrompt } | null = null;
  private askSeq = 0;
  private askTimer: NodeJS.Timeout | null = null;
  private answering = false;
  private askHold = 0;
  private promptWaits = 0;
  private snapshot: Promise<void>;
  private gotSnapshot: () => void = () => {};

  constructor(opts: PiTerminalOptions) {
    this.opts = opts;
    this.io = opts.io ?? LINUX_IO;
    this.snapshot = new Promise((r) => (this.gotSnapshot = r));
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
      this.host?.emit({
        type: "capabilities",
        capabilities: {
          thinkingLevels: ev.model.reasoning ? PI_THINKING_LEVELS : [],
          images: ev.model.input.includes("image"),
        },
      });
    } else if (ev.type === "thinking") {
      this.thinkingNow = ev.level;
    }
  }

  private log(msg: string): void {
    this.opts.log(`terminal ${this.opts.terminal}: ${msg}`);
  }

  private lookupModel = (provider: string, id: string): PiCatalogModel | null => {
    return this.catalog.find((m) => m.provider === provider && m.id === id)
      ?? this.catalog.find((m) => m.id === id)
      ?? null;
  };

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

  private noteLabels(labels: unknown): boolean {
    if (!labels || typeof labels !== "object") return false;
    const v = Number((labels as Rec)["herdr-chat-lock.version"]);
    if (Number.isFinite(v) && v > 0) this.lockVersion = v;
    const next = typeof (labels as Rec)["herdr-chat.session"] === "string"
      ? ((labels as Rec)["herdr-chat.session"] as string).trim() || null
      : null;
    if (next && next !== this.labelSession) {
      this.labelSession = next;
      return true;
    }
    return false;
  }

  private onEvent(m: Rec): void {
    if (Array.isArray(m.terminals)) {
      const t = m.terminals.find((x: Rec) => x?.address === this.opts.terminal);
      if (!t) this.gone("isn't in the core");
      else {
        if (t.state && t.state !== "live") this.gone(`ended (${t.state})`);
        this.noteLabels(t.labels);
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
    else if (p.type === "labels" || p.type === "label") {
      if (this.noteLabels(d.labels ?? d) && this.host) void this.checkSession();
    } else if (p.type === "finished" || p.type === "removed") {
      this.gone(`${p.type} (${d.reason ?? d.exit_code ?? "-"})`);
    }
  }

  private foreground(f: Rec | null): void {
    const fg: Fg | null = f && Number(f.pid) > 0
      ? { pid: Number(f.pid), name: typeof f.name === "string" ? f.name : null, argv: Array.isArray(f.argv) ? f.argv.map(String) : [] }
      : null;
    if (fg?.pid === this.fg?.pid) return;
    this.fg = fg;
    if (this.host) void this.checkSession();
  }

  private clearSendNowSettleTimer(): void {
    if (this.sendNowSettleTimer) clearTimeout(this.sendNowSettleTimer);
    this.sendNowSettleTimer = null;
  }

  private onStatus(s: Rec | null): void {
    const app = typeof s?.app === "string" ? s.app : null;
    const state = s && (!app || AGENT_APPS.has(app)) && typeof s.state === "string" ? s.state : null;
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
    else this.closeAsk();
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
    this.log(why);
    this.settle();
    this.clearQueued();
    this.emit({ type: "notice", level: "warning", source: "host", text: "Pi's terminal has ended." });
  }

  private runOn(): void {
    if (this.running) return;
    this.running = true;
    this.emit({ type: "run_started" });
  }

  private settle(): void {
    if (!this.running || this.settling) return;
    this.settling = true;
    try {
      this.tail();
    } finally {
      this.settling = false;
    }
    this.clearQueued();
    this.running = false;
    this.emit({ type: "run_settled", aborted: false });
  }

  // ---------------------------------------------------------------- the session

  private piRuns(): boolean {
    const fg = this.fg;
    if (!fg) return false;
    return this.io.tree(fg.pid).some((p) => isPiTui(this.io.argv(p)));
  }

  awaitPrompt(): Promise<PromptWait> {
    const mine = ++this.promptWaits;
    return waitForPrompt(() => this.screenText(), piAtPrompt, { cancelled: () => this.disposed || !this.live || mine !== this.promptWaits });
  }

  private async screenText(): Promise<string | null> {
    const r = await this.hc(["read", "--json", this.opts.terminal], 5000);
    try {
      const text = JSON.parse(r.stdout)?.text;
      return typeof text === "string" ? text : null;
    } catch {
      return null;
    }
  }

  /** Polls `hc get --json <terminal>` for the live `herdr-chat.session` label (updated on /new, /resume, /fork). */
  private async refreshTerminalLabel(): Promise<void> {
    const r = await this.hc(["get", this.opts.terminal, "--json"], 3000);
    if (r.code !== 0) return;
    try {
      const info = JSON.parse(r.stdout);
      if (info && typeof info === "object") this.noteLabels(info.labels);
    } catch {}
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
      if (!this.piRuns()) {
        if (this.fg && !this.quitSaid && this.file) {
          this.quitSaid = true;
          this.settle();
          this.emit({ type: "notice", level: "info", source: "host", text: "Pi quit in its terminal. Start it there again and this view follows it." });
        }
        return;
      }
      this.quitSaid = false;
      await this.refreshTerminalLabel();
      if (this.disposed || !this.fg) return;

      const b: PiBinding = bindPiSession(this.fg.pid, this.opts.cwd, this.labelSession, this.io);
      this.agentDir = b.agentDir;
      this.tuiArgv = b.argv;

      if (b.path === null) {
        if (b.why === "no_session" && !this.noSessionSaid) {
          this.noSessionSaid = true;
          this.emit({ type: "notice", level: "info", source: "host", text: "Pi was started with --no-session, so replies only appear in its terminal (Ctrl+Shift+J)." });
        } else if (b.why === "ambiguous" && !this.file && !this.unsureSaid) {
          this.unsureSaid = true;
          this.log("multiple Pi sessions in this folder and no herdr-chat.session label yet");
          this.emit({ type: "notice", level: "info", source: "host", text: "Pi has more than one session open in this folder. Restart Pi to load herdr-chat-lock so this view can follow it directly." });
        }
        return;
      }

      this.unsureSaid = false;
      this.noSessionSaid = false;
      if (b.path === this.file) return;
      const first = this.file === null;
      this.log(`session ${b.id ?? "(new)"} (${b.how}): ${b.path}`);
      this.file = b.path;
      this.sessionId = b.id;
      this.follower = null;
      this.offset = 0;
      this.clearQueued();
      if (!first) this.awaitingHistory = true;
      this.emit({ type: "session", id: b.id, file: b.path, ...(first ? {} : { reload: true }) });
    } catch (e) {
      this.log(`binding: ${(e as Error).message}`);
    }
  }

  /** Reads complete lines from `this.file` starting at byte `from`. */
  private read(from: number): { lines: string[]; next: number } {
    const file = this.file;
    if (!file) return { lines: [], next: from };
    let size: number;
    try {
      size = statSync(file).size;
    } catch {
      return { lines: [], next: from };
    }
    if (size <= from) return { lines: [], next: from };
    const buf = Buffer.alloc(size - from);
    const fd = openSync(file, "r");
    try {
      readSync(fd, buf, 0, buf.length, from);
    } finally {
      closeSync(fd);
    }
    const end = buf.lastIndexOf(0x0a);
    if (end < 0) return { lines: [], next: from };
    return { lines: buf.subarray(0, end).toString("utf8").split("\n"), next: from + end + 1 };
  }

  private parse(lines: string[]): Rec[] {
    const out: Rec[] = [];
    for (const l of lines) {
      if (!l.trim()) continue;
      try {
        const r = JSON.parse(l);
        if (r && typeof r === "object") out.push(r);
      } catch {}
    }
    return out;
  }

  private tail(): void {
    if (!this.file || this.disposed || this.awaitingHistory) return;
    if (!this.follower) {
      if (!existsSync(this.file)) return;
      this.follower = new PiSessionFollower({ lookupModel: this.lookupModel });
      if (this.footerInfo?.contextWindow) this.follower.setContextWindow(this.footerInfo.contextWindow);
      this.offset = 0;
    }
    try {
      if (statSync(this.file).size < this.offset) this.offset = 0;
    } catch {
      return;
    }
    const { lines, next } = this.read(this.offset);
    this.offset = next;
    let ended = false;
    for (const r of this.parse(lines)) {
      const before = this.follower.turn;
      const evs = this.follower.feed(r);
      if (this.follower.branched) {
        // The user navigated to another branch via `/tree` inside the same file: rebuild timeline.
        this.log("session tree branch changed: reloading history");
        this.follower = null;
        this.offset = 0;
        this.awaitingHistory = true;
        this.emit({ type: "session", id: this.sessionId, file: this.file, reload: true });
        return;
      }
      for (const ev of evs) this.emit(this.matchEcho(ev));
      if (this.follower.turn !== before) ended = this.follower.turn === "ended";
    }
    this.usageNow = this.follower.usage();
    if (ended && this.running && !this.sendingNow && this.status !== "working" && this.status !== "blocked") this.settle();
  }

  /** Matches a persisted user_message against one this chat sent, else marks it external (typed in TUI). */
  private matchEcho(ev: NormalizedEvent): NormalizedEvent {
    if (ev.type !== "user_message") return ev;
    this.clearSendNowSettleTimer();
    this.suppressedSettle = false;
    if (!this.running) this.runOn();
    if (ev.source === "system" || isSystemEnvelope(ev.text)) return { ...ev, source: "system" };
    const now = Date.now();
    this.sent = this.sent.filter((s) => now - s.at < SENT_TTL_MS);
    const evTyped = ev.skill ? `/${ev.skill.command}${ev.text ? ` ${ev.text}` : ""}` : ev.text;
    const i = this.sent.findIndex((s) => {
      const sClean = norm(imageLines(s.text).text);
      return norm(s.text) === norm(ev.text)
        || norm(s.text) === norm(evTyped)
        || (sClean.length > 0 && sClean === norm(ev.text))
        || (s.text === "" && ev.text === "" && ev.images > 0);
    });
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

  // ---------------------------------------------------------------- dialogs

  private watchAsk(): void {
    if (this.askTimer || this.disposed) return;
    this.askTimer = setTimeout(() => void this.pollAsk(), 0);
    this.askTimer.unref();
  }

  private async pollAsk(): Promise<void> {
    if (!this.disposed && this.status === "blocked" && !this.answering && Date.now() >= this.askHold) {
      const p = await this.screenPrompt();
      if (this.status === "blocked" && !this.answering && Date.now() >= this.askHold && p !== undefined) this.showAsk(p);
    }
    this.askTimer = null;
    if (!this.disposed && this.status === "blocked") {
      this.askTimer = setTimeout(() => void this.pollAsk(), ASK_MS());
      this.askTimer.unref();
    }
  }

  private async screenPrompt(): Promise<PiPrompt | null | undefined> {
    const text = await this.screenText();
    return text === null ? undefined : readPiPrompt(text);
  }

  private showAsk(p: PiPrompt | null): void {
    const key = p ? piPromptKey(p) : null;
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

  private askOf(id: string, p: PiPrompt): Ask {
    if (p.kind === "input") {
      return { id, kind: "input", title: p.title, ...(p.prefill ? { prefill: p.prefill } : {}) };
    }
    if (p.kind === "confirm") {
      return { id, kind: "confirm", title: p.title, ...(p.message ? { message: p.message } : {}) };
    }
    return {
      id,
      kind: "select",
      title: p.title,
      ...(p.message ? { message: p.message } : {}),
      options: p.rows.map((r) => r.label),
    };
  }

  private async pressKeys(keys: string[]): Promise<void> {
    if (!keys.length) return;
    this.log(`dialog: keys ${keys.join(" ")}`);
    const r = await this.hc(["keys", "--json", this.opts.terminal, ...keys], 10_000);
    if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `hc keys: exit ${r.code}`);
  }

  private async answerAsk(key: string, a: AskAnswer): Promise<void> {
    const p = await this.screenPrompt();
    if (!p || piPromptKey(p) !== key) throw new Error(CHANGED);
    if ("cancelled" in a) return this.pressKeys(["esc"]);
    if (p.kind === "input") {
      if (!("value" in a)) return this.pressKeys(["esc"]);
      const text = a.value.replace(/\s*\n\s*/g, " ").trim();
      const r = await this.hc(["send", "--json", "--force", this.opts.terminal, text], 20_000);
      if (r.code !== 0) throw new Error(sendError(r.stdout || r.stderr) || `hc send: exit ${r.code}`);
      return;
    }
    if (p.kind === "confirm") {
      if (!("confirmed" in a)) return this.pressKeys(["esc"]);
      const target = p.rows.find((r) => (a.confirmed ? /^yes$/i : /^no$/i).test(r.label));
      if (!target) return this.pressKeys(["esc"]);
      return this.pressKeys([...piMovesTo(p.rows, target.stop), "enter"]);
    }
    if (!("value" in a)) return this.pressKeys(["esc"]);
    const target = p.rows.find((r) => r.label === a.value);
    if (!target) throw new Error(CHANGED);
    return this.pressKeys([...piMovesTo(p.rows, target.stop), "enter"]);
  }

  // ---------------------------------------------------------------- models & version

  private probeVersion(host: AdapterHost): void {
    execFile(this.opts.command, ["--version"], { timeout: 10_000, env: { ...process.env, HERDR_CHAT_HOST: "1" } }, (err, stdout) => {
      const v = err ? null : (/\d+\.\d+\.\d+[\w.-]*/.exec(stdout)?.[0] ?? null);
      if (v) host.emit({ type: "version", version: v });
    });
  }

  private async refreshCatalog(force = false): Promise<PiCatalogModel[]> {
    if (!force && this.catalog.length && Date.now() - this.catalogAt < MODELS_TTL_MS) return this.catalog;
    if (this.opts.loadModels) {
      try {
        this.catalog = await this.opts.loadModels();
        this.catalogAt = Date.now();
      } catch {}
      return this.catalog;
    }
    const env: NodeJS.ProcessEnv = { ...process.env, HERDR_CHAT_HOST: "1" };
    if (this.agentDir) env.PI_CODING_AGENT_DIR = this.agentDir;
    const models = await new Promise<PiCatalogModel[]>((resolve) => {
      execFile(this.opts.command, ["--list-models"], { timeout: 15_000, cwd: this.opts.cwd, env }, (err, stdout) => {
        if (err && !stdout) return resolve([]);
        resolve(parseListModelsOutput(stdout));
      });
    });
    if (models.length) {
      this.catalog = models;
      this.catalogAt = Date.now();
    }
    return this.catalog;
  }

  private emitInitialModelState(): void {
    const start = this.agentDir ? piStartingState(this.tuiArgv, this.agentDir, this.opts.cwd) : { provider: null, modelId: null, thinking: null };
    const modelId = this.footerInfo?.modelId ?? start.modelId;
    const provider = this.footerInfo?.provider ?? start.provider ?? this.catalog.find((m) => m.id === modelId)?.provider ?? this.catalog[0]?.provider ?? null;
    const thinking = this.footerInfo?.thinking ?? start.thinking;

    if (modelId) {
      const cat = (provider ? this.lookupModel(provider, modelId) : this.catalog.find((m) => m.id === modelId)) ?? null;
      const model: ModelInfo = {
        provider: provider ?? cat?.provider ?? "pi",
        id: modelId,
        name: cat?.name ?? modelId,
        reasoning: cat ? cat.reasoning : true,
        contextWindow: cat?.contextWindow ?? this.footerInfo?.contextWindow ?? null,
        input: cat ? (cat.images ? ["text", "image"] : ["text"]) : ["text", "image"],
      };
      this.emit({ type: "model", model });
    }
    if (thinking) this.emit({ type: "thinking", level: thinking });
  }

  // ---------------------------------------------------------------- ProviderAdapter

  async start(session: string | null, host: AdapterHost): Promise<StartInfo> {
    this.host = host;
    this.started = false;
    this.watch();
    await Promise.race([this.snapshot, new Promise<void>((r) => setTimeout(r, 5000).unref())]);
    if (!this.live) throw new AgentError(`Terminal ${this.opts.terminal} has ended.`, true);
    await this.checkSession();
    if (!this.file && session && existsSync(session)) {
      this.file = session;
      this.emit({ type: "session", file: session });
    }
    this.probeVersion(host);
    // Read Pi's footer and model catalog so model/thinking chips populate immediately even on a fresh session.
    const [screen] = await Promise.all([
      this.screenText().catch(() => null),
      this.refreshCatalog().catch(() => []),
    ]);
    if (screen) this.footerInfo = readPiFooter(screen);
    const hasHistory = Boolean(this.file && existsSync(this.file));
    if (!hasHistory) this.emitInitialModelState();

    this.tailTimer = setInterval(() => this.tail(), TAIL_MS());
    this.tailTimer.unref();
    this.sessionTimer = setInterval(() => void this.checkSession(), SESSION_MS());
    this.sessionTimer.unref();

    const streaming = this.status === "working" || this.status === "blocked";
    if (streaming) this.running = true;
    this.started = true;
    if (this.status === "blocked") this.watchAsk();
    this.awaitingHistory = Boolean(session) || hasHistory;
    return { streaming, hasHistory };
  }

  async history(): Promise<NormalizedEvent[]> {
    this.awaitingHistory = false;
    const file = this.file;
    if (!file || !existsSync(file)) {
      if (!this.modelNow) this.emitInitialModelState();
      return [];
    }
    const { lines, next } = this.read(0);
    this.offset = next;
    const { header, branch } = activeBranchEntries(this.parse(lines));
    const past = new PiSessionFollower({ history: true, lookupModel: this.lookupModel });
    if (this.footerInfo?.contextWindow) past.setContextWindow(this.footerInfo.contextWindow);
    if (header) past.feed(header);

    const out: NormalizedEvent[] = [];
    const now = new Map<string, NormalizedEvent>();
    for (const entry of branch) {
      for (const ev of past.feed(entry)) {
        if (ev.type === "model" || ev.type === "thinking" || ev.type === "session") now.set(ev.type, ev);
        else out.push(ev);
      }
    }
    for (const ev of now.values()) this.emit(ev);
    if (!now.has("model") && !this.modelNow) this.emitInitialModelState();

    this.usageNow = past.usage();
    this.follower = new PiSessionFollower({ lookupModel: this.lookupModel });
    this.follower.adoptFrom(past);
    return out;
  }

  async prompt(p: { id: string; text: string; images: ImageBlock[]; mode: PromptMode; busy: boolean; noBang?: boolean }): Promise<{ disposition: Disposition }> {
    if (!this.live) throw new AgentError("Pi's terminal has ended.", true);
    if (this.forking) throw new Error(forkingNow("Pi"));
    if (!this.piRuns()) throw new Error("Pi isn't running in its terminal. Start it there (Ctrl+Shift+J flips to it).");
    if (this.status === "blocked") throw new Error(this.ask ? ASKING_CARD : ASKING);

    const trimmed = p.text.trim();
    // `!cmd` / `!!cmd`: Pi's TUI bash execution (runs at rest only).
    const bang = !p.noBang && !/[\r\n]/.test(trimmed) && trimmed.length <= 4000 ? /^(!!?)\s*([^\s=!].*)$/.exec(trimmed) : null;
    if (bang && this.status === "working") throw new Error(BUSY);
    const command = Boolean(bang) || /^\/\S/.test(trimmed);
    if (command && p.images.length) throw new Error("Images go with a message, not a command: send them on their own or with words.");
    if (p.images.length && !this.opts.sentDir) throw new Error(NO_IMAGES);

    const files = p.images.length ? saveImages(this.opts.sentDir!, p.images) : [];
    const mentions = files.map(mention).join(" ");
    const text = bang
      ? `${bang[1]}${bang[2]!.trim()}`
      : files.length
        ? (p.text.trim() ? `${mentions} ${p.text}` : `${mentions} `)
        : p.text;

    const sent = { id: p.id, text: p.text, at: Date.now() };
    if (!command) this.sent.push(sent);
    const display = p.text.trim() || (p.images.length === 1 ? "[1 image]" : `[${p.images.length} images]`);
    const queuedEntry = p.busy && !command ? { id: p.id, text: display, raw: p.text, sendText: text } : null;
    if (queuedEntry) {
      this.queued.push(queuedEntry);
      this.publishQueue();
    }

    const r = await this.hc(["send", "--json", this.opts.terminal, text], 70_000);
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

  // ---------------------------------------------------------------- /fork (from an earlier message)
  //
  // Pi forks itself: herdr-chat-lock's `/herdr-chat-fork <entry>`, typed as a command, makes the session Pi's own
  // /fork would (up to the entry before that message), without putting the message back in Pi's editor: the chat's
  // composer has it. Pi moves to the new session, the extension labels the terminal with it, and the chat follows.

  /** The person's messages on the session's branch, oldest first (id: the entry), as they'd type them again. */
  private points(): ForkPoint[] {
    const file = this.file;
    if (!file || !existsSync(file)) return [];
    const { branch } = activeBranchEntries(this.parse(this.read(0).lines));
    const out: ForkPoint[] = [];
    for (const e of branch) {
      const m = e?.type === "message" ? e.message : null;
      if (!m || m.role !== "user" || typeof e.id !== "string") continue;
      const u = userText(imageLines(contentText(m.content)).text);
      const text = typedText(u.text, u.skill);
      if (text.trim() || countImages(m.content)) out.push({ id: e.id, text });
    }
    return out;
  }

  async forkPoints(): Promise<ForkPoint[]> {
    return this.points();
  }

  async fork(point: string): Promise<{ text: string }> {
    refuseFork({ agent: "Pi", live: this.live, runs: this.piRuns(), forking: this.forking, status: this.status, asking: this.ask ? ASKING_CARD : ASKING });
    if (!this.file) throw new Error("Pi has no session in its terminal yet.");
    await this.refreshTerminalLabel();
    if (this.lockVersion < 2) {
      throw new Error("This Pi's herdr-chat-lock extension can't fork from the chat yet: update herdr-chat, then /reload in Pi (or use /fork in Pi's terminal).");
    }
    const p = this.points().find((x) => x.id === point);
    if (!p) throw new Error("That message isn't in this session any more");
    const before = this.file;
    this.forking = true;
    try {
      const screen = await this.screenText();
      refuseInput("Pi", screen === null ? null : piEditorText(screen));
      this.log(`fork: before ${p.id}`);
      await typeUntil({
        hc: this.opts.hc, terminal: this.opts.terminal, text: `/herdr-chat-fork ${p.id}`, error: sendError,
        done: async () => {
          await this.checkSession();
          return this.file !== before;
        },
      }).catch((e: Error) => {
        throw new Error(/didn't go through/.test(e.message)
          ? "Pi didn't move to a new session (if an extension cancelled the fork, Pi says so in its terminal: Ctrl+Shift+J shows it)"
          : `Couldn't fork in Pi's terminal: ${e.message}`);
      });
      return { text: p.text };
    } finally {
      this.forking = false;
    }
  }

  readonly nativeForkToTab = true;

  canForkQueued(): boolean {
    return this.live && !this.disposed && !this.quitSaid && Boolean(this.file && existsSync(this.file));
  }

  /** Clones Pi's session JSONL with a fresh UUID + parentSession and launches a sibling Pi terminal tab. */
  async planForkToTab(p: { text: string; images: ImageBlock[]; imagePaths: string[] }): Promise<ForkToTabPlan> {
    const src = this.file;
    if (!src || !existsSync(src)) throw new Error("No active Pi session file to fork yet.");
    const lines = readFileSync(src, "utf8").split("\n").filter((l) => l.trim().length > 0);
    const id = randomUUID();
    const now = new Date().toISOString();
    const out: string[] = [];
    let wroteHeader = false;
    for (const line of lines) {
      let parsed: Rec;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (!wroteHeader && parsed.type === "session") {
        out.push(JSON.stringify({ ...parsed, id, timestamp: now, parentSession: src }));
        wroteHeader = true;
      } else {
        out.push(line);
      }
    }
    if (!wroteHeader) {
      out.unshift(JSON.stringify({ type: "session", version: 3, id, timestamp: now, cwd: this.opts.cwd, parentSession: src }));
    }
    const stamp = now.replace(/[:.]/g, "-");
    const dest = join(dirname(src), `${stamp}_${id}.jsonl`);
    writeFileSync(dest, out.join("\n") + "\n", { mode: 0o600 });

    const files = p.images.length && this.opts.sentDir ? saveImages(this.opts.sentDir, p.images) : p.imagePaths;
    const argv = [this.opts.command, "--session", dest];
    if (this.modelNow) argv.push("--model", `${this.modelNow.provider}/${this.modelNow.id}`);
    if (this.thinkingNow) argv.push("--thinking", this.thinkingNow);
    const tail: string[] = [...files.map((f) => `@${f}`), ...(p.text.trim() ? [p.text.trim()] : [])];
    if (tail.length) argv.push("--", ...tail);
    return { kind: "terminal", argv, folder: this.opts.cwd, name: "pi", nativeFork: true };
  }

  btwContext(): BtwContext {
    return {
      provider: "pi",
      command: this.opts.command,
      cwd: this.opts.cwd,
      sessionFile: this.file,
      sessionId: this.sessionId,
      configDir: this.agentDir,
      model: this.modelNow ? `${this.modelNow.provider}/${this.modelNow.id}` : null,
      thinking: this.thinkingNow,
      terminalView: true,
    };
  }

  async clearQueue(): Promise<string[]> {
    this.sendNowCancelled = true;
    this.clearQueued();
    return [];
  }

  canSendQueuedNow(): boolean {
    return this.live && !this.disposed && !this.quitSaid && !this.sendingNow && this.status === "working" && this.queued.length > 0;
  }

  /**
   * Interrupts Pi's active turn (Esc restores queued steering text(s) directly into Pi's TUI editor)
   * and presses Enter to submit them immediately, keeping the chat seamlessly in its active run.
   */
  async sendQueuedNow(): Promise<boolean> {
    if (!this.live) throw new AgentError("Pi's terminal has ended.", true);
    if (this.forking) throw new Error(forkingNow("Pi"));
    if (!this.piRuns()) throw new Error("Pi isn't running in its terminal. Start it there (Ctrl+Shift+J flips to it).");
    if (this.status === "blocked") throw new Error(this.ask ? ASKING_CARD : ASKING);
    this.tail();
    if (!this.queued.length || this.status !== "working") return false;
    if (this.sendingNow) return false;

    const batch = [...this.queued];
    this.sendingNow = true;
    this.suppressedSettle = false;
    this.sendNowCancelled = false;
    this.clearSendNowSettleTimer();
    this.queued = [];
    this.publishQueue();

    let failed = false;
    try {
      const ir = await this.hc(["interrupt", "--json", this.opts.terminal], 15_000);
      if (ir.code !== 0) {
        failed = true;
        this.queued = [...batch, ...this.queued];
        this.publishQueue();
        throw new Error((ir.stderr || ir.stdout).trim() || `hc interrupt: exit ${ir.code}`);
      }
      if (this.sendNowCancelled || this.disposed || !this.live) return false;

      // Wait for Pi's TUI to finish aborting (`status !== "working"`, i.e. `isStreaming === false`)
      // before pressing Enter; pressing Enter while still working would re-queue it as a steer
      // and leave the delayed `idle` event outside `sendingNow`.
      const waitMs = num(process.env.HERDR_CHAT_SEND_NOW_WAIT_MS, 2500);
      let screen: string | null = null;
      let editor: string | null = null;
      for (const t0 = Date.now(); ; ) {
        if (this.sendNowCancelled || this.disposed || !this.live) return false;
        if (this.status !== "working") {
          screen = await this.screenText();
          editor = screen === null ? null : piEditorText(screen);
          break;
        }
        if (Date.now() - t0 >= waitMs) {
          screen = await this.screenText();
          editor = screen === null ? null : piEditorText(screen);
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      if (this.sendNowCancelled || this.disposed || !this.live) return false;

      // Re-tail in case Pi had already taken the steer into the session JSONL right before Esc.
      this.tail();
      const remaining = batch.filter((b) => this.sent.some((s) => s.id === b.id));
      if (!remaining.length) return true;

      // If multiple queued steers were combined into Pi's editor, align `this.sent` so `matchEcho`
      // attributes the resulting combined user message back to the chat's queued steer.
      const consolidateSent = () => {
        if (remaining.length <= 1) return;
        const dropIds = new Set(remaining.map((b) => b.id));
        this.sent = this.sent.filter((s) => !dropIds.has(s.id));
        this.sent.push({ id: remaining[0]!.id, text: remaining.map((b) => b.raw).join("\n\n"), at: Date.now() });
      };

      if (editor !== null && editor.length > 0) {
        consolidateSent();
        this.log("queue: send now via interrupt + enter");
        const kr = await this.hc(["keys", "--json", this.opts.terminal, "enter"], 10_000);
        if (kr.code !== 0) {
          failed = true;
          throw new Error((kr.stderr || kr.stdout).trim() || `hc keys: exit ${kr.code}`);
        }
      } else if (editor === "") {
        consolidateSent();
        const payload = remaining.map((b) => b.sendText).join("\n\n");
        this.log("queue: send now via interrupt + resend");
        const sr = await this.hc(["send", "--json", this.opts.terminal, payload], 70_000);
        if (sr.code !== 0) {
          failed = true;
          throw new Error(`Couldn't type into the terminal: ${sendError(sr.stdout || sr.stderr) || `hc exit ${sr.code}`}`);
        }
      } else {
        consolidateSent();
        this.log("queue: send now via interrupt + enter (screen unreadable)");
        const kr = await this.hc(["keys", "--json", this.opts.terminal, "enter"], 10_000);
        if (kr.code !== 0) {
          failed = true;
          throw new Error((kr.stderr || kr.stdout).trim() || `hc keys: exit ${kr.code}`);
        }
      }
      return true;
    } finally {
      const suppressed = this.suppressedSettle;
      this.sendingNow = false;
      if (this.live && !this.disposed && suppressed && this.status !== "working") {
        if (this.sendNowCancelled || failed) {
          this.suppressedSettle = false;
          this.settle();
        } else {
          // Safety net: if Pi never re-enters `working` after submit, settle cleanly instead of hanging.
          this.clearSendNowSettleTimer();
          this.sendNowSettleTimer = setTimeout(() => {
            this.sendNowSettleTimer = null;
            if (this.suppressedSettle && this.status !== "working" && this.status !== "blocked") {
              this.suppressedSettle = false;
              this.settle();
            }
          }, num(process.env.HERDR_CHAT_SEND_NOW_SETTLE_MS, 4000));
          this.sendNowSettleTimer.unref();
        }
      }
    }
  }

  abort(): void {
    this.sendNowCancelled = true;
    this.clearSendNowSettleTimer();
    void this.hc(["interrupt", "--json", this.opts.terminal], 10_000).then((r) => {
      if (r.code !== 0) this.log(`interrupt: ${(r.stderr || r.stdout).trim()}`);
    });
  }

  answer(askId: string, a: AskAnswer): void {
    const ask = this.ask;
    if (!ask || ask.id !== askId) {
      this.log(`dialog: answer for ${askId}, not the open one (${ask?.id ?? "none"})`);
      return;
    }
    this.ask = null;
    this.answering = true;
    void this.answerAsk(ask.key, a)
      .catch((e: Error) => this.emit({ type: "notice", level: "warning", source: "host", text: `Couldn't answer in Pi's terminal: ${e.message}` }))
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
    this.sendNowCancelled = true;
    this.clearSendNowSettleTimer();
    for (const t of [this.tailTimer, this.sessionTimer, this.eventsRetry, this.askTimer]) if (t) clearTimeout(t);
    this.events?.kill();
    this.events = null;
  }

  async listModels(): Promise<AgentModel[]> {
    const list = await this.refreshCatalog();
    let enabledPatterns: unknown;
    if (this.agentDir) {
      let merged: Rec = {};
      for (const p of [join(this.agentDir, "settings.json"), join(this.opts.cwd, ".pi", "settings.json")]) {
        try {
          const d = JSON.parse(readFileSync(p, "utf8"));
          if (d && typeof d === "object") merged = { ...merged, ...d };
        } catch {}
      }
      enabledPatterns = merged.enabledModels;
    } else {
      enabledPatterns = readSettings(this.opts.cwd).enabledModels;
    }
    const hasScoped = Array.isArray(enabledPatterns) && enabledPatterns.length > 0;
    const { availability, catalog } = await probeLocalModelAvailability(
      list.map((m) => ({ provider: m.provider, id: m.id })),
      { agentDirPath: this.agentDir ?? agentDir() },
    );
    return list.map((m) => {
      const key = `${m.provider}/${m.id}`;
      const avail = availability.get(key);
      const catalogName = catalog.get(key)?.name;
      return {
        provider: m.provider,
        id: m.id,
        name: m.name && m.name !== m.id ? m.name : (catalogName ?? m.name),
        reasoning: m.reasoning,
        enabled: hasScoped ? modelEnabled(enabledPatterns, m.provider, m.id) : true,
        ...(avail !== undefined ? { available: avail } : {}),
      };
    });
  }

  private async typeInlineCommand(line: string, opts: { maxPendingMs?: number } = {}): Promise<void> {
    if (!this.live) throw new AgentError("Pi's terminal has ended.", true);
    if (!this.piRuns()) throw new Error("Pi isn't running in its terminal. Start it there (Ctrl+Shift+J flips to it).");
    if (this.status === "blocked") throw new Error(this.ask ? ASKING_CARD : ASKING);
    const before = await this.screenText();
    let sent: { code: number | null; out: string } | null = null;
    let sentAt = 0;
    const maxPendingMs = opts.maxPendingMs ?? 20_000;
    void this.hc(["send", "--json", this.opts.terminal, line], 70_000).then((r) => {
      sent = { code: r.code, out: r.stdout || r.stderr };
      sentAt = Date.now();
    });
    for (const t0 = Date.now(); Date.now() - t0 < 75_000;) {
      await new Promise((res) => setTimeout(res, 200));
      const done = sent as { code: number | null; out: string } | null;
      if (done && done.code !== 0) throw new Error(`Couldn't type into the terminal: ${sendError(done.out) || `hc exit ${done.code}`}`);
      const after = await this.screenText();
      const answer = after === null ? null : piCommandAnswer(newLines(before, after));
      if (answer && "refused" in answer) {
        if (answer.pickerOpened) await this.pressKeys(["esc"]).catch(() => {});
        const err = new Error(`Pi: ${answer.refused}`) as Error & { notFound?: boolean };
        if (answer.notFound) err.notFound = true;
        throw err;
      }
      if (answer && "changed" in answer) return;
      if (answer && "pending" in answer) {
        if (done && Date.now() - sentAt > maxPendingMs) {
          throw new Error(`Pi took too long to finish ${line.split(/\s/)[0]}.`);
        }
        continue;
      }
      if (done && Date.now() - sentAt > 900) return;
    }
  }

  async setModel(provider: string, id: string): Promise<void> {
    if (this.modelNow?.provider === provider && this.modelNow?.id === id) return;
    let cat = this.lookupModel(provider, id);
    const cmd = `/model ${provider}/${id}`;
    try {
      await this.typeInlineCommand(cmd);
    } catch (e) {
      const err = e as Error & { notFound?: boolean };
      if (!err?.notFound) throw e;
      if (!cat) {
        await this.refreshCatalog(true).catch(() => []);
        cat = this.lookupModel(provider, id);
      }
      // If the model exists in Pi's on-disk catalog (`pi --list-models`) but the already-running
      // Pi TUI rejected it, its in-memory extensions are stale (e.g. a newly added local AI profile).
      // Wait briefly for the dismissed picker to clear, then reload Pi in place when idle with an
      // empty editor and retry once.
      if (!cat) throw e;
      const busy = this.status === "working" || this.status === "blocked";
      let draft: string | null = null;
      if (!busy) {
        for (const t0 = Date.now(); Date.now() - t0 < 2_000;) {
          const screen = await this.screenText().catch(() => null);
          draft = screen === null ? null : piEditorText(screen);
          if (draft !== null) break;
          await new Promise((res) => setTimeout(res, 100));
        }
      }
      if (busy || draft !== "") {
        throw new Error(`Pi doesn't have ${provider}/${id} loaded in this running session yet — run /reload in Pi and try again.`);
      }
      this.log(`model ${provider}/${id} missing in live Pi; running /reload and retrying`);
      try {
        await this.typeInlineCommand("/reload", { maxPendingMs: 25_000 });
        for (const t0 = Date.now(); Date.now() - t0 < 2_000;) {
          const screen = await this.screenText().catch(() => null);
          if (screen && piAtPrompt(screen)) break;
          await new Promise((res) => setTimeout(res, 100));
        }
        await this.typeInlineCommand(cmd);
      } catch (retryErr) {
        const detail = retryErr instanceof Error ? retryErr.message : String(retryErr);
        throw new Error(`Pi doesn't have ${provider}/${id} loaded even after /reload (${detail}).`);
      }
    }
    this.emit({
      type: "model",
      model: {
        provider,
        id,
        name: cat?.name ?? id,
        reasoning: cat ? cat.reasoning : true,
        contextWindow: cat?.contextWindow ?? this.footerInfo?.contextWindow ?? null,
        input: cat ? (cat.images ? ["text", "image"] : ["text"]) : ["text", "image"],
      },
    });
  }

  async setThinking(level: string): Promise<void> {
    await this.typeInlineCommand(`/thinking ${level}`);
    this.emit({ type: "thinking", level });
  }

  async commands(): Promise<AgentCommand[]> {
    return VIEW_COMMANDS.map(([name, description]) => ({ name, description, source: "extension" as const }));
  }

  async usage(): Promise<UsageInfo> {
    if (this.usageNow.contextTokens !== null || this.usageNow.cost !== null) return this.usageNow;
    if (this.footerInfo && this.footerInfo.contextWindow !== null) {
      return {
        contextTokens: this.footerInfo.percent !== null ? Math.round((this.footerInfo.percent / 100) * this.footerInfo.contextWindow) : null,
        contextWindow: this.footerInfo.contextWindow,
        percent: this.footerInfo.percent,
        cost: null,
      };
    }
    return this.usageNow;
  }

  tuiCommand(): string[] {
    return [];
  }

  async setPermissionMode(): Promise<void> {
    throw new Error("Pi has no permission modes");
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
