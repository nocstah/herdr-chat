// Claude Code as the person's own TUI in a Herdr terminal, shown as a chat:
// the terminal view (Ctrl+Shift+J flips a Claude Code terminal to it and
// back). Nothing here runs Claude. The TUI stays the one process on the
// session, so the chat and the terminal show the same agent and a flip
// changes nothing:
//
// - the terminal: `hc events --terminal <t>` gives its agent status (the run
//   starts and settles with it), its foreground process and its end;
// - the session: Claude Code's registry of live processes
//   (<config>/sessions/<pid>.json, kept current, so a /clear or /resume in
//   the terminal moves the chat along), in that process's own config folder;
// - the timeline: the transcript as it grows (follow.ts);
// - sending: `hc send`, which pastes and presses Enter as the person would;
//   stopping: `hc interrupt` (the agent's stop key).
//
// Claude Code's dialogs (a tool's permission, a plan's approval, its
// questions) show in the chat as cards: while it waits (status "blocked") its
// screen is read (screen.ts), and an answer is the keys a person would press
// there (`hc keys`, a typed answer `hc send --force`). Its other screens
// (/config, /resume's list) stay in the terminal. The model shows from the
// start (the welcome banner names it, before any reply does), and the chat's
// own picker sets it for this session only, with the `s` of /model's picker.
import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { homedir } from "node:os";
import { claudeAtPrompt, movesTo, promptInput, promptKey, readClaudeSendNowKeys, readPrompt, readRestingPrompt, readRewindChoices, readRewindList } from "./screen.ts";
import { waitForPrompt } from "../prompt-wait.ts";
import { forkFailed, forkingNow, refuseFork, refuseInput, sameRow, stepToRow } from "../terminal-fork.ts";
import type { RewindList } from "../terminal-fork.ts";
import type { PromptWait } from "../prompt-wait.ts";
import type { Row, ScreenPrompt } from "./screen.ts";
import { TranscriptFollower } from "./follow.ts";
import { TuiQueue } from "./tui-queue.ts";
import { BackgroundPoller } from "./background.ts";
import { activeBranch, forkPointsOf, historyOf } from "./history.ts";
import { ClaudePlans } from "./plans.ts";
import { configDir, describeSession, promptText, queuedPrompt, readClaudeTranscriptFrom, sessionFiles, sessionIdOf, openSessionPath } from "./sessions.ts";
import { createTailCursor, resetTailCursor, TailGuard, type JsonlTailCursor } from "../../jsonl.ts";
import { imageLines } from "../sent-images.ts";
import { processTree } from "../tui.ts";
import { CLAUDE_TOOLS } from "./tools.ts";
import { API_CATALOG_BY_VENDOR, hasSavedApiKey, resolveClaudeBilling } from "../billing.ts";
import { AgentError } from "../types.ts";
import type {
  AdapterHost, AdapterOptions, AgentCommand, AgentModel, Ask, AskAnswer, BackgroundDetail, BillingInfo, BtwContext, Capabilities, Disposition, ForkPoint, ForkToTabPlan, ImageBlock,
  NormalizedEvent, PromptMode, ProviderAdapter, SessionSource, StartInfo, UsageInfo,
} from "../types.ts";

type Rec = Record<string, any>;
type Fg = { pid: number; name: string | null; argv: string[] };

const num = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
/** How often the transcript is looked at (a stat; a read only when it grew). */
const TAIL_MS = () => num(process.env.HERDR_CHAT_TAIL_MS, 150);
/** How often the registry is read for the session the TUI has open. */
const SESSION_MS = () => num(process.env.HERDR_CHAT_SESSION_MS, 1000);
const SENT_TTL_MS = 10 * 60_000;
/** How often the screen is read while Claude Code waits on a dialog. */
const ASK_MS = () => num(process.env.HERDR_CHAT_ASK_MS, 500);
/** At rest the screen is looked at less often: a menu there comes only from the person's own command. */
const REST_ASK_MS = () => num(process.env.HERDR_CHAT_REST_ASK_MS, 2000);
/** After a command typed from the chat, how long the screen is looked at as often as for a dialog. */
const COMMAND_ASK_MS = 15_000;
/** After an answer's keys: the screen settles before it's read again (or the old dialog would come back). */
const ASK_SETTLE_MS = 700;
/** The welcome banner is looked for this many times, this far apart, until it or a reply names the model. */
const BANNER_TRIES = 16;
const BANNER_MS = () => num(process.env.HERDR_CHAT_BANNER_MS, 750);
/** How long /model's picker is waited for, and then its answer in the transcript. */
const PICKER_MS = 5000;
const MODEL_SET_MS = 8000;
/** After the screen showed a pick, how long its answer in the transcript is still waited for. */
const ANSWER_LATE_MS = 1500;
/** How long a picker that was just closed may take to leave the screen. */
const SCREEN_CLEAR_MS = 1500;
const AGENT_APPS = new Set(["claude", "claude-code"]);

const NOT_HERE = "Do that in Claude Code's terminal: Ctrl+Shift+J flips to it.";
const BUSY = "Claude Code is working: run the command when it's done, or in a new tab.";
const BUSY_MODEL = "Claude Code is working: pick the model when it's done.";
const BUSY_EFFORT = "Claude Code is working: pick the effort when it's done.";
const PICKING = "Claude Code is changing its model or effort: a moment.";
const IN_TERMINAL = "Pick it in its terminal (Ctrl+Shift+J).";
const ASKING = "Claude Code is asking something in its terminal: answer it there first (Ctrl+Shift+J shows it), then send.";
const ASKING_CARD = "Claude Code is asking something: answer its card above the composer first, then send.";
/** At most this many rows of /rewind's list are stepped over looking for a message. */
const REWIND_MAX = 2000;
const CHANGED = "Claude Code's dialog changed in the terminal: answer the new one.";

/** A row's words and what's in brackets or after a dot: "Yes, and switch to accept edits (auto-approve file edits…)". */
function splitLabel(label: string): { label: string; description?: string } {
  const plain = label.replace(/\s*\((?:shift\+tab|tab)\)$/i, "");
  const m = /^(.+?)(?: · |\s+\()(.+)$/.exec(plain);
  if (!m) return { label: plain };
  return { label: m[1]!.trim(), description: m[2]!.replace(/[()]/g, "").replace(/\s+/g, " ").trim() };
}

/** Why `hc send` refused, in words (it prints {"error": {kind, message, hint}}). */
function sendError(out: string): string {
  try {
    const e = JSON.parse(out.trim().split("\n").pop() ?? "")?.error;
    if (e?.kind === "blocked") return ASKING;
    if (typeof e?.message === "string") return e.message;
  } catch {}
  return out.trim();
}

/**
 * Claude Code's own commands, for the slash menu: typed into the TUI like any
 * message (the chat flips to the terminal for the ones that open a screen
 * there, mods/chat). Its skills and plugins' commands work typed too.
 */
const VIEW_COMMANDS: [string, string][] = [
  ["model", "Pick the model"],
  ["compact", "Compact the conversation"],
  ["clear", "Start a new conversation"],
  ["resume", "Resume another conversation (in the terminal)"],
  ["rewind", "Go back to an earlier point (in the terminal)"],
  ["context", "Show what fills the context"],
  ["cost", "Session cost, plan usage and stats (in the terminal)"],
  ["usage", "Plan usage limits, session cost and stats (in the terminal)"],
  ["config", "Settings (in the terminal)"],
  ["permissions", "Allow and deny rules (in the terminal)"],
  ["agents", "Subagents (in the terminal)"],
  ["mcp", "MCP servers (in the terminal)"],
  ["memory", "Edit CLAUDE.md memory"],
  ["init", "Write a CLAUDE.md for this project"],
  ["review", "Review a pull request"],
  ["export", "Export the conversation"],
  ["status", "Version, model and account (in the terminal)"],
  ["help", "Claude Code's help (in the terminal)"],
];

export type TerminalAdapterOptions = AdapterOptions & {
  /** The terminal the TUI runs in (`t7`, as the host's core names it). */
  terminal: string;
  hc: string;
  /** Where the images a message sends are saved for Claude Code to read (sendImages); none: no images. */
  sentDir?: string;
};

/** How long a sent image's file is kept: Claude Code reads it as the message lands; the chat shows it again from it. */
const SENT_KEEP_MS = 7 * 24 * 3600_000;
const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };
/** An `@` mention of a file, as Claude Code reads it (quoted when the path has a space). */
const mention = (p: string) => (/\s/.test(p) ? `@"${p}"` : `@${p}`);

/** A process's CLAUDE_CONFIG_DIR (Linux: its environment), else null. */
function envOf(pid: number, name: string): string | null {
  try {
    for (const kv of readFileSync(`/proc/${pid}/environ`, "utf8").split("\0")) if (kv.startsWith(`${name}=`)) return kv.slice(name.length + 1) || null;
  } catch {}
  return null;
}

/** The text a prompt record and a sent message are compared by. */
const norm = (s: string) => s.replace(/\s+/g, " ").trim();

/** A message as /rewind's list shows it: its first line, spaces as one. */
export function rewindLabel(text: string): string {
  return norm(text.split("\n").find((l) => l.trim()) ?? "");
}

export { sameRow };

/** The message /rewind quotes is this one: the same words (its lines may wrap anywhere), or their start cut off with "…". */
export function sameText(quote: string, text: string): boolean {
  const bare = (s: string) => s.replace(/[…\s]+/g, "");
  const q = bare(quote);
  return q.length > 0 && (bare(text) === q || (/…$/.test(quote.trim()) && bare(text).startsWith(q)));
}

/** A model's name as the TUI shows it ("claude-opus-5-5" → "Opus 5.5"); another id as it is. */
export function modelName(id: string): string {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(\[1m\])?$/.exec(id);
  if (!m) return id;
  return `${m[1]![0]!.toUpperCase()}${m[1]!.slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ""}${m[4] ? " (1M context)" : ""}`;
}

/** modelName backwards: "Opus 5.5" → "claude-opus-5-5", "Sonnet 5.5 (1M context)" → "claude-sonnet-5-5[1m]"; an id as it is; else null. */
export function modelIdOf(name: string): string | null {
  const s = name.trim();
  if (/^claude-[a-z]+-\d[\w.-]*(\[1m\])?$/.test(s)) return s;
  const m = /^([A-Z][a-z]+) (\d+)(?:\.(\d{1,2}))?( \(1M context\))?$/.exec(s);
  return m ? `claude-${m[1]!.toLowerCase()}-${m[2]}${m[3] ? `-${m[3]}` : ""}${m[4] ? "[1m]" : ""}` : null;
}

/** A name as Claude Code writes it, "Opus 5.5", "Default (Opus 5.5)" or "Opus 5.6 (default)" (2.1.357): its model id, else null. */
function idOfShown(shown: string): string | null {
  const name = shown.replace(/\s*\(default\)\s*$/i, "");
  const inner = /\(([^()]+)\)\s*$/.exec(name)?.[1];
  return modelIdOf(name) ?? (inner ? modelIdOf(inner) : null);
}

/**
 * The model and effort Claude Code's welcome banner names, under its version line, before any reply has a model:
 *   ▐▛███▛█   Claude Code v2.1.348
 *  ▝▜██████▀  Opus 5.5 with xhigh effort · Claude Ultra
 */
export function bannerModel(screen: string): { id: string; effort: string | null } | null {
  const lines = screen.split("\n");
  const i = lines.findIndex((l) => /Claude Code v\d/.test(l));
  if (i < 0) return null;
  const line = (lines[i + 1] ?? "").replace(/^[^\p{L}\p{N}]+/u, "").split(" · ")[0]!.trim();
  const m = /^(.+?)(?: with (\w+) effort)?$/.exec(line);
  const id = m ? idOfShown(m[1]!) : null;
  return id ? { id, effort: m![2] ?? null } : null;
}

/**
 * /model's answer in the transcript (a local command's output): "Set model to `Opus 5.5` and saved as your default
 * for new sessions" (2.1.348), "Set model to `Sonnet 5.5` for this session only" (its picker's `s`), "Kept model
 * as `Opus 5.5`"; the name without backticks too, as the screen has it.
 */
export function modelSet(text: string): string | null {
  const m = /(?:Set model to|Kept model as) (?:`([^`\n]+)`|(.+?)(?= with \w+ effort| and saved| for this session|\s*(?:<|$)))/m.exec(text);
  const name = m?.[1] ?? m?.[2];
  return name ? idOfShown(name) : null;
}

/** The choices of Claude Code's /model picker, by their alias, until its picker was read (setModel). */
const MODEL_CHOICES: [string, string][] = [["default", "Default (recommended)"], ["opus", "Opus"], ["fable", "Fable"], ["sonnet", "Sonnet"], ["haiku", "Haiku"]];

/** A row of Claude Code's /model picker: its alias ("opus"), its label, the model it runs ("Opus 5.5"), whether the cursor is on it. */
export type PickerRow = { alias: string; label: string; model: string | null; cursor: boolean };

/**
 * Claude Code's /model picker on the screen (2.1.348), else null. `sessionOnly`: its hint offers `s`, which
 * sets the model for this session only (Enter saves it as the default for new sessions too):
 *   Select model
 *     1. Default (recommended)  Opus 5.5 · For complex work and everyday tasks
 *   ❯ 2. Opus ✔                 Opus 5.5 · For complex work and everyday tasks
 *   ↑/↓ to navigate · s to use this session only · enter to save · esc to cancel
 */
export function readModelPicker(screen: string): { rows: PickerRow[]; sessionOnly: boolean } | null {
  const lines = screen.split("\n");
  const at = lines.findIndex((l) => /^\s*Select model\s*$/.test(l));
  if (at < 0) return null;
  const rows: PickerRow[] = [];
  for (const l of lines.slice(at + 1)) {
    const m = /^\s*(❯)?\s*\d+\.\s+(.+?)(?:\s+✔)?(?:\s{2,}(.+?)(?: · .*)?)?\s*$/.exec(l);
    if (m) rows.push({ alias: m[2]!.split(/\s/)[0]!.toLowerCase(), label: m[2]!.trim(), model: m[3]?.trim() || null, cursor: Boolean(m[1]) });
  }
  if (!rows.length) return null;
  return { rows, sessionOnly: lines.slice(at).some((l) => /\bs to use this session only\b/.test(l)) };
}

/** The effort Claude Code shows beside its prompt ("◐ medium · /effort"), else null. */
export function effortShown(screen: string): string | null {
  return /(\w+) · \/effort\s*$/m.exec(screen)?.[1]?.toLowerCase() ?? null;
}

/** Claude Code's effort levels, until its /effort slider was read (setThinking): a model can have fewer. */
const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"];

/**
 * Claude Code's /effort slider: the levels under its bar as it names them, the one its marker stands over, and
 * the key that sets that one for this session only (null: this Claude Code has none, its Enter saves).
 */
export type EffortSlider = { levels: string[]; at: number; sessionKey: "s" | "enter" | null };

/**
 * Claude Code's /effort slider on the screen (2.1.352), else null. Its hint offers `s`, which sets the effort
 * for this session only (Enter saves it as the model's default too); over max, which is never saved, Enter does:
 *   Effort
 *       Faster                             Smarter
 *       ──────────────────────────────▲───────────      Ultracode  off
 *       low     medium     high     xhigh      max      tab to toggle
 *   ←/→ to adjust · s to use this session only · enter to save · esc to cancel
 *   ←/→ to adjust · enter to use this session only · esc to cancel                  (over max)
 */
export function readEffortSlider(screen: string): EffortSlider | null {
  const lines = screen.split("\n");
  const top = lines.findLastIndex((l) => /^\s*Effort\s*$/.test(l));
  if (top < 0) return null;
  const b = lines.findIndex((l, i) => i > top && i <= top + 4 && l.includes("▲"));
  const bar = b < 0 ? null : /[─▲]+/.exec(lines[b]!);
  if (!bar) return null;
  const marker = lines[b]!.indexOf("▲");
  const from = bar.index;
  const to = bar.index + bar[0].length - 1;
  // The words under the bar: what stands beside it ("tab to toggle") is not a level.
  const words = [...(lines[b + 1] ?? "").matchAll(/\S+/g)]
    .map((m) => ({ level: m[0].toLowerCase(), from: m.index, to: m.index + m[0].length - 1 }))
    .filter((w) => w.from <= to && w.to >= from);
  if (words.length < 2) return null;
  const off = words.map((w) => Math.abs((w.from + w.to) / 2 - marker));
  const hint = /\b(s|enter) to use this session only\b/.exec(lines.slice(b).join("\n"))?.[1];
  return { levels: words.map((w) => w.level), at: off.indexOf(Math.min(...off)), sessionKey: hint === "s" || hint === "enter" ? hint : null };
}

/**
 * /effort's answer in the transcript (a local command's output): "Set effort level to medium (this session
 * only): Balanced approach with standard implementation and testing" (2.1.352), the level whichever way it was set.
 */
export function effortSet(text: string): string | null {
  return /Set effort level to (\w+)/.exec(text)?.[1]?.toLowerCase() ?? null;
}

export class ClaudeTerminalAdapter implements ProviderAdapter {
  readonly id = "claude";
  readonly name = "Claude Code";
  readonly tools = CLAUDE_TOOLS;
  readonly capabilities: Capabilities = {
    steer: true, followUp: true, thinkingLevels: EFFORT_LEVELS, permissions: true, permissionModes: [], extensionUi: false,
    compact: false, compactInstructions: false, rename: false, fork: true, images: true, cost: false, tui: false,
  };
  /** `/fork <task>` is Claude Code's own command (a copy of the conversation works on the task in the background): typed into the TUI. */
  readonly agentForkTask = true;
  readonly sessions: SessionSource = { kind: "files", files: (_current, scope) => sessionFiles(this.opts.cwd, scope), describe: describeSession };

  private opts: TerminalAdapterOptions;
  private host: AdapterHost | null = null;
  private events: ChildProcessWithoutNullStreams | null = null;
  private eventsRetry: NodeJS.Timeout | null = null;
  private tailTimer: NodeJS.Timeout | null = null;
  private sessionTimer: NodeJS.Timeout | null = null;
  private disposed = false;
  /** The terminal is live (its program may have quit back to the shell). */
  private live = true;
  private status: string | null = null;
  private fg: Fg | null = null;
  /** The Claude Code process on the terminal (found in the registry), and its config folder. */
  private agent: { pid: number; dir: string } | null = null;
  private file: string | null = null;
  private follower: TranscriptFollower | null = null;
  private offset = 0;
  private tailCursor: JsonlTailCursor = createTailCursor();
  private tailGuard: TailGuard;
  private plans = new ClaudePlans();
  /** The core reads this session's history next (start, or a session change): the tail waits for it, or it would show the session again as live. */
  private awaitingHistory = false;
  private running = false;
  private sent: { id: string; text: string; at: number }[] = [];
  /** What was typed into the TUI while it worked and waits there: the steering lane (tui-queue.ts). */
  private queue = new TuiQueue();
  /** What the session runs in the background (its agents panel): looked at every second. */
  private background = new BackgroundPoller((b) => this.emit({ type: "background", background: b }));
  private model: string | null = null;
  /** The last local command's output in the transcript (noteCommand), counted: setModel waits for /model's. */
  private commandOut: { seq: number; text: string } | null = null;
  private commandSeq = 0;
  /** setModel works Claude Code's /model picker, setThinking its /effort slider: nothing else is typed meanwhile. */
  private picking = false;
  /** The levels of the /effort slider as last read (setThinking): the chat's picker lists them. */
  private effortLevels: string[] = EFFORT_LEVELS;
  /** The /model picker's rows as last read (setModel): the chat's picker lists them from then on. */
  private pickerRows: PickerRow[] | null = null;
  private lastUsage: Rec | null = null;
  private billingNow: BillingInfo | null = null;
  /** The effort and permission mode the TUI runs with, as its records last said (the mode shown, not set: the TUI owns it). */
  private effort: string | null = null;
  private mode: string | null = null;
  private quitSaid = false;
  /** The dialog on Claude Code's screen shown as a card (its id, what it asks, the screen read). */
  private ask: { id: string; key: string; prompt: ScreenPrompt } | null = null;
  private askSeq = 0;
  private askTimer: NodeJS.Timeout | null = null;
  private answering = false;
  private askHold = 0;
  /** pollAsk is reading the screen. */
  private askPolling = false;
  /** Until then a menu may open at rest (a command typed from the chat). */
  private askSoon = 0;
  /** A question's previews by stop, read once per dialog (the screen shows only the cursor's option's). */
  private previews: { key: string; byStop: Map<number, string> } | null = null;
  /** Until then, a review of the answers is sent as the card's last answer leaves it (the card asked them all). */
  private autoSubmit = 0;
  /** The answer being pressed is a question's last: its review is sent once its keys are in. */
  private submitNext = false;
  private snapshot: Promise<void>;
  private gotSnapshot: () => void = () => {};
  /** A fork under way (fork()): the TUI's session moves at its pace, not the registry poll's, and nothing else is typed. */
  private forking = false;
  /**
   * After a fork, the copy's history ends at `at` (the answer before the message forked from): Claude Code's
   * rewind isn't written to the transcript until the next prompt, and then the branch shows itself. `dropped`:
   * the copy's records after `at` (its /branch command among them), which that branch leaves out.
   */
  private forkCut: { file: string; at: string; dropped: Set<string> } | null = null;

  constructor(opts: TerminalAdapterOptions) {
    this.opts = opts;
    this.tailGuard = new TailGuard((msg) => this.log(msg));
    this.snapshot = new Promise((r) => (this.gotSnapshot = r));
    if (opts.sentDir) this.pruneSent(opts.sentDir);
  }

  /** Sent images older than SENT_KEEP_MS go. */
  private pruneSent(dir: string): void {
    try {
      for (const f of readdirSync(dir)) {
        const p = join(dir, f);
        if (/^herdr-chat-[0-9a-f]{16}\./.test(f) && Date.now() - statSync(p).mtimeMs > SENT_KEEP_MS) rmSync(p, { force: true });
      }
    } catch {}
  }

  /**
   * A message's images, for Claude Code: each saved as a file it reads as the
   * message lands, named in the message as an `@` mention (Claude Code attaches
   * an image it's pointed at; the chat shows these as the message's images,
   * sessions.ts sentImages). The mentions go first, so the cursor never ends in
   * one (Enter there could take a file suggestion instead of sending).
   */
  private sendImages(images: ImageBlock[]): string[] {
    const dir = this.opts.sentDir;
    if (!dir) throw new Error("Images can't be sent from here: paste them in Claude Code's terminal.");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return images.map((img) => {
      const p = join(dir, `herdr-chat-${randomBytes(8).toString("hex")}.${EXT[img.mimeType] ?? "png"}`);
      writeFileSync(p, Buffer.from(img.data, "base64"), { mode: 0o600 });
      return p;
    });
  }

  get alive(): boolean {
    return this.live && !this.disposed;
  }

  private emit(ev: NormalizedEvent): void {
    if (this.disposed) return;
    this.host?.emit(ev);
    const plan = ev.type === "tool_call" || ev.type === "tool_ended" ? this.plans.observe(ev) : null;
    if (plan) this.host?.emit(plan);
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
      // The core restarted: follow again (a fresh snapshot comes first).
      if (!this.disposed) this.eventsRetry = setTimeout(() => this.watch(), 1000).unref() as NodeJS.Timeout;
    });
    p.stdin.on("error", () => {});
  }

  private onEvent(m: Rec): void {
    if (Array.isArray(m.terminals)) {
      const t = m.terminals.find((x: Rec) => x?.address === this.opts.terminal);
      if (!t) {
        this.gone("isn't in the core");
      } else {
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
    // Its program exited (`turn` events carry an agent's turn state, not the terminal's).
    else if (p.type === "finished" || p.type === "removed") this.gone(`${p.type} (${d.reason ?? d.exit_code ?? "-"})`);
  }

  private foreground(f: Rec | null): void {
    const fg: Fg | null = f && Number(f.pid) > 0 ? { pid: Number(f.pid), name: typeof f.name === "string" ? f.name : null, argv: Array.isArray(f.argv) ? f.argv.map(String) : [] } : null;
    if (fg?.pid === this.fg?.pid) return;
    this.fg = fg;
    this.agent = null;
    if (this.host) this.checkSession();
  }

  private onStatus(s: Rec | null): void {
    const app = typeof s?.app === "string" ? s.app : null;
    const state = s && (!app || AGENT_APPS.has(app)) && typeof s.state === "string" ? s.state : null;
    if (state === this.status) return;
    const prev = this.status;
    this.status = state;
    if (!this.host) return;
    if (state === "working" || state === "blocked") this.runOn();
    else this.settle();
    // Its card goes when it moves on; a menu open at rest stays through done → idle.
    if (state === "working" || prev === "blocked") this.closeAsk();
    this.watchAsk();
    if (this.queue.waiting.length && (prev === "blocked" || state === "blocked")) this.publishQueue();
  }

  // ---------------------------------------------------------------- its dialogs

  /** Whether a dialog can be on the screen: Claude Code says it waits, or it's at rest (a command's own menu, which it doesn't tell). */
  private askable(): boolean {
    return !this.disposed && this.live && this.status !== "working" && !this.forking && (this.status === "blocked" || !this.quitSaid);
  }

  /** Look at the screen now, and on from there while it can hold a dialog. */
  private watchAsk(): void {
    if (this.askPolling || this.disposed) return;
    if (this.askTimer) clearTimeout(this.askTimer);
    this.askTimer = setTimeout(() => void this.pollAsk(), 0);
    this.askTimer.unref();
  }

  private async pollAsk(): Promise<void> {
    this.askTimer = null;
    this.askPolling = true;
    try {
      const status = this.status;
      const ready = () => this.askable() && this.status === status && !this.answering && Date.now() >= this.askHold;
      if (ready()) {
        const p = await this.withPreviews(await this.screenPrompt());
        if (ready() && p !== undefined) this.showAsk(p);
      }
    } finally {
      this.askPolling = false;
    }
    if (this.disposed || !this.live || this.status === "working") return;
    const often = this.status === "blocked" || this.ask || this.answering || this.picking || Date.now() < Math.max(this.askSoon, this.askHold);
    this.askTimer = setTimeout(() => void this.pollAsk(), often ? ASK_MS() : REST_ASK_MS());
    this.askTimer.unref();
  }

  /** The dialog on the screen now; null: none it knows; undefined: the screen couldn't be read. */
  private async screenPrompt(): Promise<ScreenPrompt | null | undefined> {
    const text = await this.screenText();
    if (text === null) return undefined;
    if (this.status !== "blocked") return readRestingPrompt(text);
    const p = readPrompt(text);
    // A tall permission or plan dialog whose top rule scrolled above row 0: pull scrollback to recover its header and command start.
    if (p && (p.kind === "permission" || p.kind === "plan") && p.clipped) {
      const wider = await this.screenText(160);
      if (wider !== null) {
        const full = readPrompt(wider);
        if (full && full.kind === p.kind) return full;
      }
    }
    return p;
  }

  private async screenText(lines = 0): Promise<string | null> {
    const args = lines > 0 ? ["read", "--lines", String(lines), "--json", this.opts.terminal] : ["read", "--json", this.opts.terminal];
    const r = await this.hc(args, 5000);
    try {
      const text = JSON.parse(r.stdout)?.text;
      return typeof text === "string" ? text : null;
    } catch {
      return null;
    }
  }

  /**
   * A question whose options have previews shows only the preview of the option the cursor is on. Before its
   * card shows, the cursor steps over the other options to read theirs, then goes back where it was (once per
   * dialog: a card shown again, or the cursor moved, keeps what was read). A preview it can't read stays out;
   * the card then points to the terminal. Undefined: the dialog changed meanwhile, for the next poll to read.
   */
  private async withPreviews(p: ScreenPrompt | null | undefined): Promise<ScreenPrompt | null | undefined> {
    if (!p || p.kind !== "question" || !p.rows.some((r) => r.preview)) return p;
    const key = promptKey(p);
    if (this.previews?.key !== key) {
      const byStop = new Map<number, string>();
      for (const r of p.rows) if (r.preview) byStop.set(r.stop, r.preview);
      this.previews = { key, byStop };
      const home = p.stops.find((r) => r.selected)?.stop;
      let now: ScreenPrompt = p;
      try {
        for (const r of p.rows) {
          if (byStop.has(r.stop) || r.input) continue;
          await this.pressKeys(movesTo(now, r));
          now = await this.cursorOn(key, r.stop);
          const seen = now.stops[r.stop]?.preview;
          if (seen) byStop.set(r.stop, seen);
        }
      } catch (e) {
        this.log(`dialog: previews: ${(e as Error).message}`);
      }
      if (home !== undefined) {
        try {
          const at = await this.screenPrompt();
          if (at && promptKey(at) === key && at.stops.find((r) => r.selected)?.stop !== home) {
            await this.pressKeys(movesTo(at, at.stops[home]!));
            await this.cursorOn(key, home);
          }
        } catch (e) {
          this.log(`dialog: previews: back to option ${home + 1}: ${(e as Error).message}`);
        }
      }
      this.log(`dialog: previews: ${byStop.size} of ${p.rows.filter((r) => !r.input).length} read`);
      const fresh = await this.screenPrompt();
      if (!fresh || promptKey(fresh) !== key || fresh.kind !== "question") return undefined;
      p = fresh;
    }
    const known = this.previews?.key === key ? this.previews.byStop : null;
    for (const r of p.rows) {
      const seen = known?.get(r.stop);
      if (seen) r.preview = seen;
    }
    return p;
  }

  /** The screen once this dialog's cursor is on `stop`, read alike twice in a row (not a frame drawn halfway). */
  private async cursorOn(key: string, stop: number, ms = 1500): Promise<ScreenPrompt> {
    let last: string | null = null;
    for (const t0 = Date.now(); ; await new Promise((r) => setTimeout(r, 30))) {
      const p = await this.screenPrompt();
      if (p && promptKey(p) === key && p.stops.find((r) => r.selected)?.stop === stop) {
        const seen = p.stops[stop]?.preview ?? "";
        if (seen === last) return p;
        last = seen;
      } else last = null;
      if (Date.now() - t0 > ms) throw new Error(`the cursor didn't settle on option ${stop + 1}`);
    }
  }

  private promptWaits = 0;

  /** A command the chat typed opened a screen in the TUI (prompt-wait.ts): until Claude Code shows its prompt again. */
  awaitPrompt(): Promise<PromptWait> {
    const mine = ++this.promptWaits;
    return waitForPrompt(() => this.screenText(), claudeAtPrompt, { cancelled: () => this.disposed || !this.live || mine !== this.promptWaits });
  }

  private showAsk(p: ScreenPrompt | null): void {
    const key = p ? promptKey(p) : null;
    if (this.ask && key === this.ask.key) {
      this.ask.prompt = p!; // the same dialog: the card stays (the cursor may have moved)
      return;
    }
    this.closeAsk();
    if (!p || !key) return;
    // The card asked every question: the review it leads to is sent as the person's last answer was.
    if (p.kind === "review" && Date.now() < this.autoSubmit) {
      this.autoSubmit = 0;
      const send = p.rows[0]!;
      void this.pressKeys([...movesTo(p, send), "enter"]).then(() => (this.askHold = Date.now() + ASK_SETTLE_MS), (e: Error) => this.log(`review: ${e.message}`));
      this.askHold = Date.now() + ASK_SETTLE_MS;
      return;
    }
    const id = `tv-ask-${++this.askSeq}`;
    this.ask = { id, key, prompt: p };
    this.emit({ type: "ask", ask: this.askOf(id, p) });
  }

  private closeAsk(): void {
    if (!this.ask) return;
    this.emit({ type: "ask_closed", id: this.ask.id });
    this.ask = null;
  }

  /** The card for a dialog: a permission card (its rows as choices) or a question. */
  private askOf(id: string, p: ScreenPrompt): Ask {
    if (p.kind === "question") {
      const options = p.rows.filter((r) => r !== p.other).map((r) => ({ label: r.label, ...(r.description ? { description: r.description } : {}), ...(r.preview ? { preview: r.preview } : {}) }));
      const tabs = p.tabs ?? [];
      const header = p.header ?? (tabs.length === 1 ? tabs[0]!.label : null);
      const title = tabs.length > 1 ? `Claude Code has ${tabs.length} questions (${Math.min(tabs.filter((t) => t.answered).length + 1, tabs.length)} of ${tabs.length})` : "Claude Code has a question";
      return { id, kind: "questions", title, questions: [{ id: "q", ...(header ? { header } : {}), question: p.question, options, multiSelect: p.multi, allowOther: Boolean(p.other) }] };
    }
    let firstYes = true;
    const choice = (r: Row) => {
      const yes = /^Yes\b/i.test(r.label);
      const kind = /^(No|Cancel)\b/i.test(r.label) || /^Tell Claude what to change\b/i.test(r.label) ? "deny" as const
        : yes && firstYes ? "allow" as const
          : /^Yes, and (?:always|don't ask)/i.test(r.label) ? "allow_always" as const : "other" as const;
      if (yes) firstYes = false;
      const { label, description } = splitLabel(r.label);
      const desc = [description, r.description].filter(Boolean).join(" · ");
      return { id: `r${r.stop}`, label, kind, ...(desc ? { description: desc } : {}) };
    };
    if (p.kind === "review") {
      const message = p.answers.map((a) => `- **${a.question}** → ${a.answer}`).join("\n");
      return { id, kind: "permission", title: "Review your answers", ...(message ? { message } : {}), choices: p.rows.map((r) => ({ ...choice(r), kind: r.stop === 0 ? "allow" as const : "other" as const })) };
    }
    if (p.kind === "plan") {
      const message = this.planText(p.planFile) ?? p.body;
      return { id, kind: "permission", title: "Claude Code's plan is ready", ...(message ? { message } : {}), choices: p.rows.map(choice) };
    }
    if (p.kind === "permission") {
      const q = p.question && p.question !== p.title ? `**${p.question}**` : "";
      const message = [p.body, q].filter(Boolean).join("\n\n");
      return { id, kind: "permission", title: p.title, ...(message ? { message } : {}), choices: p.rows.map(choice) };
    }
    return { id, kind: "permission", title: p.title, ...(p.body ? { message: p.body } : {}), choices: p.rows.map(choice) };
  }

  /** A plan's file, as Claude Code wrote it (the screen shows its end when it's long). */
  private planText(file: string | null): string | null {
    if (!file) return null;
    const home = (this.agent && envOf(this.agent.pid, "HOME")) || homedir();
    const path = file.startsWith("~/") ? join(home, file.slice(2)) : file;
    try {
      if (statSync(path).size > 256 * 1024) return null;
      return readFileSync(path, "utf8").trim() || null;
    } catch {
      return null;
    }
  }

  private async pressKeys(keys: string[]): Promise<void> {
    if (!keys.length) return;
    this.log(`dialog: keys ${keys.join(" ")}`);
    const r = await this.hc(["keys", "--json", this.opts.terminal, ...keys], 10_000);
    if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `hc keys: exit ${r.code}`);
  }

  /**
   * Until the screen shows what the keys before did (the cursor on a row, a row
   * that takes text): Claude Code can take a paste before it draws a move, and
   * the paste and its Enter would land on the row the cursor left.
   */
  private async screenShows(what: (p: ScreenPrompt) => boolean, ms = 2500): Promise<ScreenPrompt> {
    for (const t0 = Date.now(); ; await new Promise((r) => setTimeout(r, 80))) {
      const p = await this.screenPrompt();
      if (p && what(p)) return p;
      if (Date.now() - t0 > ms) throw new Error("Claude Code didn't take the keys: answer in its terminal (Ctrl+Shift+J)");
    }
  }

  private async moveThenType(p: ScreenPrompt, row: Row, text: string, extra: string[] = []): Promise<void> {
    await this.pressKeys([...movesTo(p, row), ...extra]);
    await this.screenShows((now) => now.stops.find((r) => r.selected)?.stop === row.stop && (!extra.length || Boolean(now.stops[row.stop]?.input)));
    await this.typeAnswer(text);
  }

  /** Typed into the row the cursor is on (Type something, a reason), and Enter. */
  private async typeAnswer(text: string): Promise<void> {
    this.log(`dialog: typed ${text.length} chars`);
    const r = await this.hc(["send", "--json", "--force", this.opts.terminal, text.replace(/\s*\n\s*/g, " ").trim()], 20_000);
    if (r.code !== 0) throw new Error(sendError(r.stdout || r.stderr) || `hc send: exit ${r.code}`);
  }

  private async answerAsk(key: string, a: AskAnswer): Promise<void> {
    // The screen as it is now: the cursor may have moved, and it must still be the dialog the card showed.
    const p = await this.screenPrompt();
    if (!p || promptKey(p) !== key) throw new Error(CHANGED);
    if ("cancelled" in a) return this.pressKeys(["esc"]);
    if (p.kind === "question") return this.answerQuestion(p, "answers" in a ? a.answers.q : undefined);
    if (!("choice" in a)) return this.pressKeys(["esc"]);
    const row = p.stops.find((r) => `r${r.stop}` === a.choice);
    if (!row) throw new Error(CHANGED);
    const reason = a.message?.trim() ?? "";
    if (row.input) {
      // Tell Claude what to change: what to change goes in the row; none, and Esc keeps it planning.
      if (!reason) return this.pressKeys(["esc"]);
      return this.moveThenType(p, row, reason);
    }
    if (reason && p.kind === "permission" && /^No\b/i.test(row.label)) {
      // Tab makes "No" take a reason: "No, and tell Claude what to do differently".
      return this.moveThenType(p, row, reason, ["tab"]);
    }
    return this.pressKeys([...movesTo(p, row), "enter"]);
  }

  private async answerQuestion(p: Extract<ScreenPrompt, { kind: "question" }>, v: string | string[] | undefined): Promise<void> {
    if (v === undefined) return this.pressKeys(["esc"]);
    const picks = (Array.isArray(v) ? v : [v]).map((x) => x.trim()).filter(Boolean);
    const options = p.rows.filter((r) => r !== p.other);
    const typed = picks.filter((x) => !options.some((r) => r.label === x)).join(", ");
    if (typed && !p.other) throw new Error("This question takes one of its options only.");
    // Its last question: Claude Code shows the answers to send next (a review), which goes as this answer does.
    if (p.tabs && p.tabs.filter((t) => !t.answered).length <= 1) this.submitNext = true;
    if (!p.multi) {
      const row = options.find((r) => r.label === picks[0]);
      if (row) return this.pressKeys([...movesTo(p, row), "enter"]);
      const clear = /^Type something(?: else)?\.?$/i.test(p.other!.label) ? [] : ["ctrl+k", "ctrl+u"];
      return this.moveThenType(p, p.other!, typed, clear);
    }
    // A multiple choice: each box as the answer has it, what was typed in its own row, then Submit.
    const keys: string[] = [];
    let at = p.stops.find((r) => r.selected)?.stop ?? 0;
    const move = (to: number) => {
      for (; at !== to; at += to > at ? 1 : -1) keys.push(to > at ? "down" : "up");
    };
    for (const r of options) if (Boolean(r.checked) !== picks.includes(r.label)) {
      move(r.stop);
      keys.push("enter");
    }
    await this.pressKeys(keys);
    if (typed) {
      const other = p.other!;
      const moved = await this.screenShows((now) => now.stops.find((r) => r.selected)?.stop === at);
      const clear = /^Type something(?: else)?\.?$/i.test(other.label) ? [] : ["ctrl+k", "ctrl+u"];
      await this.moveThenType(moved, other, typed, clear);
      // Enter after the text can leave its box empty (<= 2.1.332), or tick it and move to Submit (2.1.339+).
      const now = await this.screenShows((x) => x.kind === "question" && !/^Type something(?: else)?\.?$/i.test(x.stops[other.stop]?.label ?? ""));
      const box = now.stops[other.stop]!;
      if (!box.checked) await this.pressKeys([...movesTo(now, box), "enter"]);
    }
    // Submit, once the boxes show as the answer has them.
    const now = await this.screenShows((x) => x.kind === "question" && Boolean(x.submit) && x.rows.filter((r) => r !== x.other).every((r) => Boolean(r.checked) === picks.includes(r.label)));
    if (now.kind !== "question" || !now.submit) throw new Error(CHANGED);
    await this.pressKeys([...movesTo(now, now.submit), "enter"]);
  }

  private gone(why: string): void {
    if (!this.live) return;
    this.live = false;
    this.log(why);
    this.settle();
    this.emit({ type: "notice", level: "warning", source: "host", text: "Claude Code's terminal has ended." });
  }

  private runOn(): void {
    if (this.running) return;
    this.running = true;
    this.emit({ type: "run_started" });
  }

  private settle(): void {
    if (!this.running) return;
    this.tail(); // what it wrote last
    for (const ev of this.follower?.close() ?? []) this.emit(ev);
    if (this.queue.clear()) this.publishQueue();
    this.running = false;
    this.emit({ type: "run_settled", aborted: false });
  }

  // ---------------------------------------------------------------- the session

  /** The Claude Code process on the terminal (the foreground or one under it) and the session it has open, from its registry entry. */
  private registry(): { pid: number; dir: string; id: string; cwd: string; startedAt: number } | null {
    const fg = this.fg;
    if (!fg) return null;
    const pids = this.agent ? [this.agent.pid] : processTree(fg.pid);
    for (const pid of pids) {
      // Its own config folder: from its environment (CLAUDE_CONFIG_DIR, else its HOME's), as it resolves it.
      const home = envOf(pid, "HOME");
      const dir = this.agent?.pid === pid ? this.agent.dir : envOf(pid, "CLAUDE_CONFIG_DIR") ?? (home ? join(home, ".claude") : configDir());
      try {
        const r = JSON.parse(readFileSync(join(dir, "sessions", `${pid}.json`), "utf8"));
        if (typeof r?.sessionId !== "string") continue;
        this.agent = { pid, dir };
        return { pid, dir, id: r.sessionId, cwd: typeof r.cwd === "string" ? r.cwd : this.opts.cwd, startedAt: typeof r.startedAt === "number" ? r.startedAt : 0 };
      } catch {}
    }
    return null;
  }

  private refreshBilling(): void {
    const pid = this.agent?.pid ?? this.fg?.pid ?? null;
    const dir = this.agent?.dir ?? (pid ? envOf(pid, "CLAUDE_CONFIG_DIR") : null) ?? configDir();
    const env: Record<string, string | null | undefined> = pid
      ? {
          HOME: envOf(pid, "HOME") ?? homedir(),
          ANTHROPIC_API_KEY: envOf(pid, "ANTHROPIC_API_KEY") ? "1" : null,
          ANTHROPIC_AUTH_TOKEN: envOf(pid, "ANTHROPIC_AUTH_TOKEN") ? "1" : null,
          CLAUDE_CODE_USE_BEDROCK: envOf(pid, "CLAUDE_CODE_USE_BEDROCK"),
          CLAUDE_CODE_USE_VERTEX: envOf(pid, "CLAUDE_CODE_USE_VERTEX"),
          CLAUDE_CODE_USE_FOUNDRY: envOf(pid, "CLAUDE_CODE_USE_FOUNDRY"),
        }
      : {
          HOME: homedir(),
          ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ? "1" : null,
          ANTHROPIC_AUTH_TOKEN: process.env.ANTHROPIC_AUTH_TOKEN ? "1" : null,
          CLAUDE_CODE_USE_BEDROCK: process.env.CLAUDE_CODE_USE_BEDROCK,
          CLAUDE_CODE_USE_VERTEX: process.env.CLAUDE_CODE_USE_VERTEX,
          CLAUDE_CODE_USE_FOUNDRY: process.env.CLAUDE_CODE_USE_FOUNDRY,
        };
    const next = resolveClaudeBilling({ configDir: dir, env, homeDir: env.HOME ?? homedir() });
    if (this.billingNow?.kind === next.kind && this.billingNow?.label === next.label && this.billingNow?.provider === next.provider) return;
    this.billingNow = next;
    this.emit({ type: "billing", billing: next });
  }

  private checkSession(force = false): void {
    if (this.forking && !force) return;
    const r = this.registry();
    this.refreshBilling();
    if (!r) {
      this.background.stop(); // its background work ended with it
      // Back at the shell: say so once; sends are refused until Claude Code runs again.
      if (this.fg && !this.quitSaid && this.file) {
        this.quitSaid = true;
        this.settle();
        this.emit({ type: "notice", level: "info", source: "host", text: "Claude Code quit in its terminal. Start it there again and this view follows it." });
      }
      return;
    }
    this.quitSaid = false;
    const file = openSessionPath(r.cwd, r.id, r.dir);
    // Background work dies with its process: what started before this one's start isn't running.
    this.background.follow(file, r.startedAt, r.pid);
    if (file === this.file) return;
    const first = this.file === null;
    this.log(`session ${r.id} (pid ${r.pid})`);
    this.file = file;
    this.follower = null;
    this.offset = 0;
    resetTailCursor(this.tailCursor);
    this.tailGuard.reset();
    this.plans = new ClaudePlans();
    // The core reads the new session's history (history()), and the follower starts from there.
    if (!first) this.awaitingHistory = true;
    this.emit({ type: "session", id: r.id, file, ...(first ? {} : { reload: true }) });
  }

  // ---------------------------------------------------------------- the transcript

  /** Streams complete slimmed transcript records from `from`, advancing `next` past the last `\n`. */
  private readRecords(
    from: number,
    file = this.file,
    completeOnly = true,
    cursor: JsonlTailCursor | null = null,
  ): { entries: Array<{ rec: Rec; end: number }>; records: Rec[]; next: number; truncated: boolean } {
    if (!file) return { entries: [], records: [], next: from, truncated: false };
    const res = readClaudeTranscriptFrom(file, {
      from,
      completeOnly,
      cursor,
      onOversized: ({ bytes }) => this.log(`skipped oversized transcript line (${(bytes / (1024 * 1024)).toFixed(1)} MiB)`),
    });
    return { entries: res.entries, records: res.records, next: res.next, truncated: res.truncated };
  }

  /** New records since the last look: their events. */
  private tail(): void {
    if (!this.file || this.disposed || this.awaitingHistory) return;
    this.tailGuard.run(() => this.tailOnce());
  }

  private tailOnce(): void {
    if (!this.file || this.disposed || this.awaitingHistory) return;
    if (!this.follower) {
      // No history was read (the session had no transcript yet): from its start.
      if (!existsSync(this.file)) return;
      this.follower = new TranscriptFollower(this.file);
      this.offset = 0;
      resetTailCursor(this.tailCursor);
    }
    let { entries, next, truncated } = this.readRecords(this.offset, this.file, true, this.tailCursor);
    if (truncated) {
      // Rewritten or replaced inode: from the start again, records already shown are skipped.
      this.offset = 0;
      resetTailCursor(this.tailCursor);
      ({ entries, next } = this.readRecords(0, this.file, true, this.tailCursor));
    }
    let ended = false;
    let queued = false;
    for (const { rec: r, end } of entries) {
      if (r.type === "assistant" && !r.isSidechain) this.noteModel(r.message ?? {});
      this.noteCommand(r);
      this.noteSettings(r);
      if (this.queue.feed(r)) queued = true;
      for (const ev of this.follower.feed(r)) {
        if (ev.type === "assistant_end" && !ev.parent) ended = ev.stopReason !== "toolUse";
        else if (ev.type === "tool_call" || ev.type === "user_message") ended = false;
        if (ev.type === "user_message" && !ev.parent && this.queue.shown(ev.text)) queued = true;
        this.emit(this.matchEcho(ev));
      }
      this.offset = end;
    }
    this.offset = next;
    if (queued) this.publishQueue();
    // A turn that ended while the terminal never showed it working (a quick answer, a local command's output).
    if (ended && this.running && this.status !== "working" && this.status !== "blocked") this.settle();
  }

  /** Claude Code writes its effort on each reply (`effort`) and its permission mode on each prompt and mode
   * switch (`permissionMode`, also a "permission-mode" record): the view shows them beside the model. */
  private noteSettings(r: Rec): void {
    if (r.isSidechain) return;
    if (r.type === "assistant" && typeof r.effort === "string" && r.effort) this.showEffort(r.effort);
    if ((r.type === "user" || r.type === "permission-mode") && typeof r.permissionMode === "string" && r.permissionMode && r.permissionMode !== this.mode) {
      this.mode = r.permissionMode;
      this.emit({ type: "permission_mode", mode: r.permissionMode });
    }
  }

  private noteModel(m: Rec): void {
    if (m.usage && typeof m.usage === "object" && m.model !== "<synthetic>") this.lastUsage = m.usage;
    if (typeof m.model !== "string" || m.model === "<synthetic>") return;
    this.showModel(m.model);
  }

  private showEffort(level: string): void {
    if (level === this.effort) return;
    this.effort = level;
    this.emit({ type: "thinking", level });
  }

  private showModel(id: string): void {
    if (id === this.model) return;
    this.model = id;
    this.emit({ type: "model", model: { provider: "anthropic", id, name: modelName(id), reasoning: true, contextWindow: null, input: ["text"] } });
  }

  /**
   * A local command's output: /model's answer moves the model at once, before a reply shows it, and /effort's
   * the effort (picked in the chat, on the TUI's slider, or typed as `/effort high`). Claude Code 2.1.348
   * writes a session's first local command as user records (a caveat, the command, its output in the message),
   * the ones after it as `system` records of `subtype: "local_command"`.
   */
  private noteCommand(r: Rec): void {
    if (r.isSidechain) return;
    const content = r.type === "system" && r.subtype === "local_command" ? r.content : r.type === "user" ? r.message?.content : null;
    if (typeof content !== "string" || !/^\s*<local-command-(?:stdout|stderr)>/.test(content)) return;
    this.commandOut = { seq: ++this.commandSeq, text: content.replace(/<\/?local-command-(?:stdout|stderr)>/g, "").trim() };
    const id = modelSet(content);
    if (id) this.showModel(id);
    const level = effortSet(content);
    if (level) this.showEffort(level);
  }

  /**
   * Before any reply names the model, the welcome banner does: read off the screen a few times while the TUI
   * draws it (a chat that opens with its terminal comes before the banner). A model from the transcript wins.
   * The banner names only an effort the person set (2.1.357): a model on its own default has it beside the
   * prompt alone ("◐ medium · /effort"), which can be drawn after the banner or hold a tip for a while.
   */
  private async readBanner(): Promise<void> {
    let named = false;
    for (let i = 0; i < BANNER_TRIES && !this.disposed && !(named ? this.effort : this.model); i++) {
      const screen = await this.screenText();
      const b = screen === null || named ? null : bannerModel(screen);
      if (b && !this.model) {
        this.log(`model ${b.id} from the banner`);
        this.showModel(b.id);
        named = true;
      }
      const effort = named && screen !== null ? b?.effort ?? effortShown(screen) : null;
      if (effort && !this.effort) this.showEffort(effort);
      if (named && this.effort) return;
      await new Promise((r) => setTimeout(r, BANNER_MS()));
    }
  }

  /** The steering lane: what waits in the TUI's queue, each with this chat's id for it when the chat sent it. */
  private publishQueue(): void {
    const steering = this.queue.waiting;
    const taken = new Set<string>();
    const steeringIds = steering.map((t) => {
      const s = this.sent.find((x) => !taken.has(x.id) && norm(x.text) === norm(t));
      if (!s) return null;
      taken.add(s.id);
      return s.id;
    });
    this.emit({ type: "queue_changed", steering, followUp: [], steeringIds, followUpIds: [] });
  }

  /** A prompt record that is a message this chat sent: the echo that confirms it. */
  private matchEcho(ev: NormalizedEvent): NormalizedEvent {
    if (ev.type !== "user_message") return ev;
    if (!this.running) this.runOn();
    if (ev.source === "system") return ev;
    const now = Date.now();
    this.sent = this.sent.filter((s) => now - s.at < SENT_TTL_MS);
    const i = this.sent.findIndex((s) => norm(s.text) === norm(ev.text) || norm(imageLines(s.text).text) === norm(ev.text));
    if (i < 0) return { ...ev, source: "external" };
    const [s] = this.sent.splice(i, 1);
    // An echo carries only its message's id: the core confirms the item it showed at send (chat.ts onUserEcho).
    return { ...ev, clientId: s!.id };
  }

  // ---------------------------------------------------------------- the adapter

  async start(session: string | null, host: AdapterHost): Promise<StartInfo> {
    this.host = host;
    this.watch();
    await Promise.race([this.snapshot, new Promise((r) => setTimeout(r, 5000))]);
    if (!this.live) throw new AgentError(`Terminal ${this.opts.terminal} has ended.`, true);
    this.checkSession();
    if (!this.file && session) {
      this.file = session;
      this.emit({ type: "session", id: sessionIdOf(session), file: session });
    }
    if (!this.file) this.log("no Claude Code session found yet: waiting for one");
    void this.readBanner();
    this.tailTimer = setInterval(() => this.tail(), TAIL_MS());
    this.tailTimer.unref();
    this.sessionTimer = setInterval(() => this.checkSession(), SESSION_MS());
    this.sessionTimer.unref();
    const streaming = this.status === "working" || this.status === "blocked";
    if (streaming) this.running = true;
    this.watchAsk();
    const hasHistory = Boolean(this.file && existsSync(this.file));
    // The core reads the history when it started on a session or there is one (chat.ts boot).
    this.awaitingHistory = Boolean(session) || hasHistory;
    return { streaming, hasHistory };
  }

  async history(): Promise<NormalizedEvent[]> {
    this.awaitingHistory = false;
    this.tailGuard.reset();
    resetTailCursor(this.tailCursor);
    const file = this.file;
    if (!file || !existsSync(file)) return [];
    const { records, next } = this.readRecords(0, file, true, this.tailCursor);
    this.offset = next;
    this.follower = new TranscriptFollower(file);
    this.follower.prime(records);
    // What waits in the TUI's queue now: only while it works (a settled run took or returned all of it).
    this.queue = new TuiQueue();
    if (this.status === "working") {
      for (const r of records) {
        this.queue.feed(r);
        const typed = r.type === "user" ? promptText(r) : queuedPrompt(r)?.text ?? null;
        if (typed !== null) this.queue.shown(typed);
      }
    }
    if (this.queue.waiting.length) queueMicrotask(() => this.publishQueue());
    for (const r of records) {
      if (r.type === "assistant" && !r.isSidechain) this.noteModel(r.message ?? {});
      this.noteCommand(r);
      this.noteSettings(r);
    }
    this.plans = new ClaudePlans();
    return this.plans.replay(historyOf(records, file, this.cutOf(file, records)));
  }

  /** Where this session's history ends after a fork (forkCut), or undefined: at its last record. */
  private cutOf(file: string, records: Rec[]): string | undefined {
    const cut = this.forkCut;
    if (!cut || cut.file !== file) return undefined;
    // The last record goes back through `at` and none of what the fork left behind: the transcript has the branch now.
    const chain = activeBranch(records);
    const last = chain.at(-1)?.uuid;
    if (last && last !== cut.at && !cut.dropped.has(last) && chain.some((r) => r.uuid === cut.at) && !chain.some((r) => cut.dropped.has(r.uuid))) {
      this.forkCut = null;
      return undefined;
    }
    return cut.at;
  }

  /** Typed into the terminal, as the person would; Claude Code takes a message mid-run and queues it itself. */
  async prompt(p: { id: string; text: string; images: ImageBlock[]; mode: PromptMode; busy: boolean; noBang?: boolean }): Promise<{ disposition: Disposition }> {
    if (!this.live) throw new AgentError("Claude Code's terminal has ended.", true);
    if (this.forking) throw new Error(forkingNow("Claude Code"));
    if (this.picking) throw new Error(PICKING);
    if (!this.registry()) throw new Error("Claude Code isn't running in its terminal. Start it there (Ctrl+Shift+J flips to it).");
    // Typing would answer its question (hc send refuses too).
    if (this.status === "blocked" || this.ask) throw new Error(this.ask ? ASKING_CARD : ASKING);
    // `!command`: Claude Code's bash mode runs it in the agent's shell, and the agent sees what it
    // printed; it comes back as a Bash card (sessions.ts bashEvents). Only at rest, single-line, as Ctrl+! does.
    const trimmed = p.text.trim();
    const bang = !p.noBang && !/[\r\n]/.test(trimmed) && trimmed.length <= 4000 ? /^!\s*([^\s=!].*)$/.exec(trimmed) : null;
    if (bang && this.status === "working") throw new Error(BUSY);
    // A command is the TUI's (its screen, or a run it starts itself): what it writes shows as it comes.
    const command = Boolean(bang) || /^\/\S/.test(trimmed);
    if (command && p.images.length) throw new Error("Images go with a message, not a command: send them on their own or with words.");
    const files = p.images.length ? this.sendImages(p.images) : [];
    const words = p.text.trim() ? p.text : files.length ? "" : p.text;
    const text = bang ? `!${bang[1]!.trim()}` : files.length ? `${files.map(mention).join(" ")} ${words}`.trimEnd() + (words ? "" : " ") : p.text;
    // Noted before it's typed: the TUI writes its echo as Enter lands, before `hc send` returns.
    const sent = { id: p.id, text: p.text, at: Date.now() };
    if (!command) this.sent.push(sent);
    else if (!bang) {
      this.askSoon = Date.now() + COMMAND_ASK_MS; // it may open a menu
      this.watchAsk();
    }
    const r = await this.hc(["send", "--json", this.opts.terminal, text], 70_000);
    if (r.code !== 0) {
      this.sent = this.sent.filter((x) => x !== sent);
      throw new Error(`Couldn't type into the terminal: ${sendError(r.stdout || r.stderr) || `hc exit ${r.code}`}`);
    }
    if (command) return { disposition: "handled" };
    return { disposition: p.busy ? "queued" : "started" };
  }

  async clearQueue(): Promise<string[]> {
    return []; // typed already: the TUI has it
  }

  canSendQueuedNow(): boolean {
    return this.live && !this.disposed && !this.quitSaid && this.status !== "blocked" && this.queue.waiting.length > 0;
  }

  readonly nativeForkToTab = true;

  canForkQueued(): boolean {
    return this.live && !this.disposed && !this.quitSaid && Boolean(this.file);
  }

  /** Native Claude Code fork in a sibling terminal tab (`--resume <id> --fork-session <prompt>`). */
  async planForkToTab(p: { text: string; images: ImageBlock[]; imagePaths: string[] }): Promise<ForkToTabPlan> {
    if (!this.file) throw new Error("No active Claude Code session to fork yet.");
    const sessionId = sessionIdOf(this.file);
    const files = p.images.length ? this.sendImages(p.images) : [];
    const prompt = files.length ? `${files.map(mention).join(" ")} ${p.text}`.trim() : p.text.trim();
    const modes = new Set(["default", "acceptEdits", "auto", "plan", "bypassPermissions", "dontAsk"]);
    const argv = [this.opts.command, "--resume", sessionId, "--fork-session"];
    if (this.model) argv.push("--model", this.model);
    if (this.effort) argv.push("--effort", this.effort);
    if (this.mode && modes.has(this.mode)) argv.push("--permission-mode", this.mode);
    if (prompt) argv.push(prompt);
    return { kind: "terminal", argv, folder: this.opts.cwd, name: "claude", nativeFork: true };
  }

  btwContext(): BtwContext {
    return {
      provider: "claude",
      command: this.opts.command,
      cwd: this.opts.cwd,
      sessionFile: this.file,
      configDir: this.registry()?.dir ?? null,
      model: this.model,
      thinking: this.effort,
      terminalView: true,
    };
  }

  // ---------------------------------------------------------------- /fork (from an earlier message)
  //
  // The TUI forks on its own terms: --resume-session-at, the stream adapter's fork, works only in print mode.
  // So the chat does what a person would there: /branch (a copy of the conversation, written at once; the
  // TUI moves to it, the original stays as it was), then /rewind in the copy to before that message
  // (Restore conversation: the code is left as it is). Each step is read back from the screen, and the
  // message picked is checked against the one /rewind quotes before anything is restored. Before the first
  // message there is nothing to keep: /clear.

  /** The person's messages in the session, oldest first (its commands left out: /rewind doesn't list them). */
  async forkPoints(): Promise<ForkPoint[]> {
    return this.points().map(({ id, text }) => ({ id, text }));
  }

  private points(): { id: string; text: string; at: string | null }[] {
    const file = this.file;
    if (!file || !existsSync(file)) return [];
    const { records } = this.readRecords(0, file, true);
    return forkPointsOf(records, this.cutOf(file, records)).filter((p) => !/^\/\S/.test(p.text));
  }

  async fork(point: string): Promise<{ text: string }> {
    const found = this.registry();
    refuseFork({ agent: "Claude Code", live: this.live, runs: Boolean(found && this.file), forking: this.forking, status: this.status, asking: this.ask ? ASKING_CARD : ASKING });
    const reg = found!; // (refused above without one)
    const points = this.points();
    const i = points.findIndex((p) => p.id === point);
    if (i < 0) throw new Error("That message isn't in this session any more");
    const p = points[i]!;
    const original = reg.id;
    this.forking = true;
    try {
      const screen = await this.screenText();
      refuseInput("Claude Code", screen === null ? null : promptInput(screen));
      this.log(`fork: before ${p.id} (${p.at ? `at ${p.at}` : "the first message"})`);
      if (!p.at) {
        await this.typeCommand("/clear");
        await this.movedFrom(original);
        this.checkSession(true);
        return { text: p.text };
      }
      await this.typeCommand("/branch");
      const copy = await this.movedFrom(original);
      const { file, records } = await this.settledRecords(() => openSessionPath(reg.cwd, copy, reg.dir));
      // The copy's id for the answer before that message (Claude Code 2.1.341 keeps the ids and notes `forkedFrom`).
      const at = records.find((r) => r.uuid === p.at && !r.isSidechain)?.uuid ?? records.find((r) => r.forkedFrom?.messageUuid === p.at)?.uuid;
      try {
        if (!at) throw new Error("the copy doesn't have that point");
        const after = activeBranch(records);
        this.forkCut = { file, at, dropped: new Set(after.slice(after.findIndex((r) => r.uuid === at) + 1).map((r) => r.uuid)) };
        this.checkSession(true); // the chat moves to the copy, its history up to that point
        const label = rewindLabel(p.text);
        await this.rewindTo(p.text, points.slice(i + 1).filter((q) => sameRow(rewindLabel(q.text), label)).length);
      } catch (e) {
        this.forkCut = null;
        await this.backTo(original, copy);
        throw new Error(forkFailed("Claude Code", (e as Error).message, "It's on this session as before (/rewind there forks by hand)."));
      }
      await this.clearInput(p.text);
      return { text: p.text };
    } finally {
      this.forking = false;
    }
  }

  /** Typed into the terminal as a command (at Claude Code's prompt). */
  private async typeCommand(text: string): Promise<void> {
    this.log(`fork: typed ${text.split(" ")[0]}`);
    const r = await this.hc(["send", "--json", this.opts.terminal, text], 30_000);
    if (r.code !== 0) throw new Error(sendError(r.stdout || r.stderr) || `hc send: exit ${r.code}`);
  }

  /** Until the TUI's registry entry names another session than `id`: that one's id. */
  private async movedFrom(id: string, ms = 10_000): Promise<string> {
    for (const t0 = Date.now(); ; await new Promise((r) => setTimeout(r, 100))) {
      const r = this.registry();
      if (r && r.id !== id) return r.id;
      if (Date.now() - t0 > ms) throw new Error("Claude Code didn't move to a new session");
    }
  }

  /** A transcript's records once it stops growing for a moment (the copy is written as the TUI moves to it). */
  private async settledRecords(path: () => string, ms = 3000): Promise<{ file: string; records: Rec[] }> {
    let file: string;
    let last = -1;
    for (const t0 = Date.now(); ; await new Promise((r) => setTimeout(r, 150))) {
      let size = -1;
      file = path();
      try {
        size = statSync(file).size;
      } catch {}
      if ((size > 0 && size === last) || Date.now() - t0 > ms) break;
      last = size;
    }
    return { file, records: existsSync(file) ? this.readRecords(0, file, false).records : [] };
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

  /**
   * /rewind (Esc Esc, else typed), its cursor stepped up from "(current)" to that message (`later`: the rows after it that show
   * the same, to step over), Enter, the message it quotes checked, then Restore conversation.
   */
  private async rewindTo(text: string, later: number): Promise<void> {
    // Esc twice at an empty prompt opens it at once (`hc send` of /rewind waits seconds for a turn that never starts).
    await this.pressKeys(["esc", "esc"]);
    let list: RewindList | null = await this.screenUntil(readRewindList, 1500);
    if (!list) {
      await this.typeCommand("/rewind");
      list = await this.screenUntil(readRewindList, 4000);
    }
    if (!list) throw new Error("its /rewind list didn't open");
    await stepToRow({
      list, read: readRewindList, until: (f, ms) => this.screenUntil(f, ms), keys: (k) => this.pressKeys(k),
      label: rewindLabel(text), later, max: REWIND_MAX,
      pick: async () => {
        await this.pressKeys(["enter"]);
        const step2 = await this.screenUntil(readRewindChoices, 2500);
        if (!step2) throw new Error("its /rewind didn't ask what to restore");
        if (!sameText(step2.quote, text)) {
          // Another message that starts the same: back to the list, and on up.
          await this.pressKeys(["esc"]);
          const back = await this.screenUntil(readRewindList, 2500);
          if (!back) throw new Error("its /rewind list didn't come back");
          return back;
        }
        const row = step2.rows.findIndex((r) => /^Restore conversation$/i.test(r.label));
        if (row < 0) throw new Error("its /rewind has no Restore conversation");
        const from = step2.rows.findIndex((r) => r.selected);
        const d = row - Math.max(from, 0);
        await this.pressKeys(Array.from({ length: Math.abs(d) }, () => (d > 0 ? "down" : "up")));
        const on = await this.screenUntil((s) => (readRewindChoices(s)?.rows.find((r) => r.selected)?.label === step2.rows[row]!.label ? true : null), 1500);
        if (!on) throw new Error("its cursor didn't reach Restore conversation");
        await this.pressKeys(["enter"]);
        if (!(await this.screenUntil((s) => (!readRewindList(s) && !readRewindChoices(s) && promptInput(s) !== null ? true : null), 4000))) {
          throw new Error("its /rewind didn't close");
        }
        return null;
      },
    });
  }

  /** The message /rewind put back in the TUI's input goes (it's the chat composer's now): Ctrl+U takes a line, and the line break before it. */
  private async clearInput(text: string): Promise<void> {
    const keys = Math.min(2 * text.split("\n").length + 2, 400);
    for (let tries = 0; tries < 3; tries++) {
      await this.pressKeys(Array.from({ length: keys }, () => "ctrl+u"));
      if ((await this.screenUntil((s) => (promptInput(s) === "" ? true : null), 1000)) !== null) return;
    }
    this.log("fork: Claude Code's input still has the message");
  }

  /** After a fork that went wrong: its screens closed, and the TUI on the session it was on (the copy stays, unused). */
  private async backTo(original: string, copy: string): Promise<void> {
    try {
      for (let i = 0; i < 4; i++) {
        const s = await this.screenText();
        if (s === null || (!readRewindList(s) && !readRewindChoices(s))) break;
        await this.pressKeys(["esc"]);
        await new Promise((r) => setTimeout(r, 300));
      }
      if (this.registry()?.id === copy) {
        await this.typeCommand(`/resume ${original}`);
        await this.movedFrom(copy);
      }
    } catch (e) {
      this.log(`fork: back to ${original}: ${(e as Error).message}`);
    }
    this.checkSession(true);
  }

  /** Press Claude Code's `chat:sendNow` chord (from its screen hint, else `ctrl+x ctrl+s`) to deliver queued inputs now. */
  async sendQueuedNow(): Promise<boolean> {
    if (!this.live) throw new AgentError("Claude Code's terminal has ended.", true);
    if (!this.registry()) throw new Error("Claude Code isn't running in its terminal. Start it there (Ctrl+Shift+J flips to it).");
    if (this.status === "blocked" || this.ask) throw new Error(this.ask ? ASKING_CARD : ASKING);
    if (!this.queue.waiting.length) return false;
    const screen = await this.screenText();
    const keys = (screen ? readClaudeSendNowKeys(screen) : null) ?? ["ctrl+x", "ctrl+s"];
    this.log(`queue: send now via ${keys.join(" ")}`);
    const r = await this.hc(["keys", "--json", this.opts.terminal, ...keys], 10_000);
    if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `hc keys: exit ${r.code}`);
    return true;
  }

  /** A strip row opened: what it did so far (background.ts detail). */
  backgroundDetail(id: string): BackgroundDetail | null {
    return this.background.detail(id);
  }

  /** A running command's Stop: as the TUI's tasks list stops one. */
  backgroundStop(id: string): boolean {
    const ok = this.background.stopTask(id);
    this.log(ok ? `stopped background task ${id}` : `background task ${id}: nothing to stop`);
    return ok;
  }

  abort(): void {
    void this.hc(["interrupt", "--json", this.opts.terminal], 10_000).then((r) => {
      if (r.code !== 0) this.log(`interrupt: ${(r.stderr || r.stdout).trim()}`);
    });
  }

  /** A card's answer: the keys a person would press in the terminal. */
  answer(askId: string, a: AskAnswer): void {
    const ask = this.ask;
    const what = "choice" in a ? `choice ${a.choice}${a.message ? " with a reason" : ""}` : Object.keys(a).join(",");
    if (!ask || ask.id !== askId) {
      this.log(`dialog: ${what} for ${askId}, not the open one (${ask?.id ?? "none"})`);
      return;
    }
    this.log(`dialog: ${ask.prompt.kind} ${askId}: ${what}`);
    this.ask = null; // the card is gone; the poll shows it again if the dialog stays
    this.answering = true;
    void this.answerAsk(ask.key, a)
      .then(() => {
        if (this.submitNext) this.autoSubmit = Date.now() + 4000;
      })
      .catch((e: Error) => {
        this.autoSubmit = 0;
        this.log(`dialog: ${askId} not answered: ${e.message}`);
        this.emit({ type: "notice", level: "warning", source: "host", text: `Couldn't answer in Claude Code's terminal: ${e.message}` });
      })
      .finally(() => {
        this.submitNext = false;
        this.answering = false;
        this.askHold = Date.now() + ASK_SETTLE_MS;
      });
  }

  async dispose(): Promise<void> {
    this.kill();
  }

  kill(): void {
    this.disposed = true;
    this.background.stop();
    for (const t of [this.tailTimer, this.sessionTimer, this.eventsRetry, this.askTimer]) if (t) clearTimeout(t);
    this.events?.kill();
    this.events = null;
  }

  /**
   * /model's choices: its picker's rows once setModel read them, else the aliases it has. The row of the model
   * it runs carries the model's own id and name ("claude-opus-5-5", "Opus 5.5"), so the chat marks it.
   */
  async listModels(): Promise<AgentModel[]> {
    this.refreshBilling();
    const activeKind = this.billingNow?.kind ?? "oauth";
    const m = (id: string, name: string): AgentModel => ({ provider: "anthropic", id, name, reasoning: true, enabled: true, billing: activeKind });
    const base: AgentModel[] = this.pickerRows
      ? this.pickerRows.map((r) => {
          const now = r.alias !== "default" && r.model !== null && modelIdOf(r.model) === this.model ? this.model : null;
          // By its alias where no other row has it ("opus"), else by its label ("Opus (1M context)").
          const id = this.pickerRows!.filter((x) => x.alias === r.alias).length === 1 ? r.alias : r.label;
          return now ? m(now, modelName(now)) : m(id, r.alias === "default" ? r.label : r.model ?? r.label);
        })
      : (() => {
          const family = this.model ? /^claude-([a-z]+)-/.exec(this.model)?.[1] : undefined;
          return MODEL_CHOICES.map(([alias, label]) => (alias === family && this.model ? m(this.model, modelName(this.model)) : m(alias, label)));
        })();

    if (activeKind !== "api" && activeKind !== "team" && hasSavedApiKey("anthropic")) {
      for (const entry of API_CATALOG_BY_VENDOR.anthropic) {
        base.push({
          provider: "anthropic-api",
          id: entry.id,
          name: entry.name,
          reasoning: entry.reasoning,
          enabled: true,
          billing: "api",
          handoff: { harness: "claude", targetBilling: "api", apiVendor: "anthropic", modelId: entry.id },
        });
      }
    } else if (activeKind === "api" || activeKind === "team") {
      base.push({
        provider: "anthropic-oauth",
        id: "default",
        name: "Claude Subscription (Default)",
        reasoning: true,
        enabled: true,
        billing: "oauth",
        handoff: { harness: "claude", targetBilling: "oauth", modelId: "" },
      });
    }
    return base;
  }

  async commands(): Promise<AgentCommand[]> {
    return VIEW_COMMANDS.map(([name, description]) => ({ name, description, source: "extension" as const }));
  }

  async usage(): Promise<UsageInfo> {
    const u = this.lastUsage;
    const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
    const tokens = u ? n(u.input_tokens) + n(u.cache_read_input_tokens) + n(u.cache_creation_input_tokens) : null;
    return { contextTokens: tokens, contextWindow: null, percent: null, cost: null };
  }

  tuiCommand(): string[] {
    return [];
  }

  /**
   * The model for this session only, as the person would pick it: /model's picker opened in the TUI, its cursor
   * stepped to the row and `s` pressed there (Enter, or `/model <alias>` typed, would also save it as the default
   * for new sessions). Claude Code's answer, a local command's output in the transcript, moves the model
   * (noteCommand); any other answer is this one's error. Whatever goes wrong with the picker open, Esc closes it.
   */
  async setModel(_provider: string, id: string): Promise<void> {
    if (id === this.model) return;
    if (!this.live) throw new AgentError("Claude Code's terminal has ended.", true);
    if (this.forking) throw new Error(forkingNow("Claude Code"));
    if (this.picking) throw new Error(PICKING);
    if (!this.registry()) throw new Error("Claude Code isn't running in its terminal. Start it there (Ctrl+Shift+J flips to it).");
    if (this.status === "blocked" || this.ask) throw new Error(this.ask ? ASKING_CARD : ASKING);
    if (this.status === "working") throw new Error(BUSY_MODEL);
    const row = (rows: PickerRow[]) => {
      const i = rows.findIndex((r) => r.label === id || r.alias === id);
      return i >= 0 ? i : rows.findIndex((r) => r.alias !== "default" && r.model !== null && modelIdOf(r.model) === id);
    };
    const cursor = (rows: PickerRow[]) => rows.findIndex((r) => r.cursor);
    this.picking = true;
    let open = false;
    try {
      // Not waited for: `hc send` of a command that opens a screen waits seconds for a turn that never starts.
      let sent: { code: number; out: string } | null = null;
      void this.hc(["send", "--json", this.opts.terminal, "/model"], 30_000).then((r) => (sent = { code: r.code, out: r.stdout || r.stderr }));
      let picker = await this.screenUntil((s) => {
        const done = sent as { code: number; out: string } | null;
        if (done && done.code !== 0) throw new Error(`Couldn't type into the terminal: ${sendError(done.out) || `hc exit ${done.code}`}`);
        return readModelPicker(s);
      }, PICKER_MS);
      if (!picker) throw new Error(`Claude Code's /model picker didn't open. ${IN_TERMINAL}`);
      open = true;
      this.pickerRows = picker.rows;
      if (!picker.sessionOnly) throw new Error(`This Claude Code's /model can't set a model for this session only. ${IN_TERMINAL}`);
      const to = row(picker.rows);
      if (to < 0) throw new Error(`Claude Code's /model has no "${id}".`);
      for (let tries = 0; cursor(picker.rows) !== to; tries++) {
        const at = cursor(picker.rows);
        if (at < 0 || tries === 3) throw new Error(`Claude Code's /model picker didn't move to ${picker.rows[to]!.label}. ${IN_TERMINAL}`);
        await this.pressKeys(Array<string>(Math.abs(to - at)).fill(to > at ? "down" : "up"));
        const moved = await this.screenUntil((s) => {
          const p = readModelPicker(s);
          return p && cursor(p.rows) === to ? p : null;
        }, 1500);
        const now = moved ?? (await this.screenUntil(readModelPicker, 500));
        if (!now) throw new Error(`Claude Code's /model picker closed. ${IN_TERMINAL}`);
        picker = now;
      }
      const seq = this.commandSeq;
      await this.pressKeys(["s"]);
      open = false;
      this.watchAsk(); // "Switch model?" may come first: its card
      for (const t0 = Date.now(); Date.now() - t0 < MODEL_SET_MS && !this.disposed; await new Promise((res) => setTimeout(res, 100))) {
        this.tail();
        const out = this.commandOut;
        if (!out || out.seq <= seq) continue;
        if (!modelSet(out.text)) throw new Error(`Claude Code: ${out.text}`);
        break;
      }
      // A model has its own default effort (Sonnet's medium, Opus's xhigh): the prompt's line shows it until a reply records it.
      const effort = await this.screenUntil((s) => (readModelPicker(s) ? null : effortShown(s)), 1500);
      if (effort) this.showEffort(effort);
    } catch (e) {
      if (open) await this.pressKeys(["esc"]).catch(() => {});
      throw e;
    } finally {
      this.picking = false;
    }
  }

  /**
   * The effort for this session only, as the person would pick it: /effort's slider opened in the TUI, its marker
   * stepped to the level and `s` pressed there (Enter, or `/effort <level>` typed, would also save it as the
   * model's default). Claude Code's answer, a local command's output in the transcript, moves the effort
   * (noteCommand); any other answer is this one's error. Whatever goes wrong with the slider open, Esc closes it.
   */
  async setThinking(level: string): Promise<void> {
    if (level === this.effort) return;
    if (!this.live) throw new AgentError("Claude Code's terminal has ended.", true);
    if (this.forking) throw new Error(forkingNow("Claude Code"));
    if (this.picking) throw new Error(PICKING);
    if (!this.registry()) throw new Error("Claude Code isn't running in its terminal. Start it there (Ctrl+Shift+J flips to it).");
    if (this.status === "blocked" || this.ask) throw new Error(this.ask ? ASKING_CARD : ASKING);
    if (this.status === "working") throw new Error(BUSY_EFFORT);
    this.picking = true;
    let open = false;
    try {
      // A slider or picker still on the screen (one just closed, not redrawn yet; or the person's own, open in the
      // terminal): typing there would land in it, and one read now would pass for this pick's.
      const busy = (s: string) => readEffortSlider(s) !== null || readModelPicker(s) !== null;
      if (!(await this.screenUntil((s) => (busy(s) ? null : true), SCREEN_CLEAR_MS))) throw new Error(`Claude Code has a picker open in its terminal: finish there first (Ctrl+Shift+J shows it).`);
      this.tail();
      let seq = this.commandSeq;
      /** What Claude Code said next (a local command's output in the transcript), once. */
      const answer = () => {
        this.tail();
        const out = this.commandOut;
        if (!out || out.seq <= seq) return null;
        seq = out.seq;
        return out.text;
      };
      // Not waited for: `hc send` of a command that opens a screen waits seconds for a turn that never starts.
      let sent: { code: number; out: string } | null = null;
      void this.hc(["send", "--json", this.opts.terminal, "/effort"], 30_000).then((r) => (sent = { code: r.code, out: r.stdout || r.stderr }));
      const first = await this.screenUntil<EffortSlider>((s) => {
        const done = sent as { code: number; out: string } | null;
        if (done && done.code !== 0) throw new Error(`Couldn't type into the terminal: ${sendError(done.out) || `hc exit ${done.code}`}`);
        const now = readEffortSlider(s);
        // No slider but words: a model without effort levels says so. An earlier pick's answer can land this
        // late too ("Set effort level to…", "Set model to…"): that one isn't this slider's.
        const said = now ? null : answer();
        if (said && !effortSet(said) && !modelSet(said)) throw new Error(`Claude Code: ${said}`);
        return now;
      }, PICKER_MS);
      if (!first) throw new Error(`Claude Code's /effort slider didn't open. ${IN_TERMINAL}`);
      open = true;
      let slider: EffortSlider = first;
      if (slider.levels.join() !== this.effortLevels.join()) {
        this.effortLevels = slider.levels;
        this.emit({ type: "capabilities", capabilities: { thinkingLevels: slider.levels } });
      }
      const to = slider.levels.indexOf(level);
      if (to < 0) throw new Error(`Claude Code's effort levels for this model are ${slider.levels.join(", ")}.`);
      for (let tries = 0; slider.at !== to; tries++) {
        if (tries === 3) throw new Error(`Claude Code's /effort slider didn't move to ${level}. ${IN_TERMINAL}`);
        await this.pressKeys(Array<string>(Math.abs(to - slider.at)).fill(to > slider.at ? "right" : "left"));
        const moved: EffortSlider | null = await this.screenUntil<EffortSlider>((s): EffortSlider | null => {
          const p = readEffortSlider(s);
          return p && p.at === to ? p : null;
        }, 1500);
        const now: EffortSlider | null = moved ?? (await this.screenUntil<EffortSlider>(readEffortSlider, 500));
        if (!now) throw new Error(`Claude Code's /effort slider closed. ${IN_TERMINAL}`);
        slider = now;
      }
      // The hint is the level's own: `s` beside an Enter that saves, Enter alone over max.
      if (!slider.sessionKey) throw new Error(`This Claude Code's /effort can't set an effort for this session only. ${IN_TERMINAL}`);
      answer(); // an earlier pick's answer that landed while the slider was up: not this one's
      await this.pressKeys([slider.sessionKey]);
      open = false;
      // Its answer names the level. The prompt's line does too once the slider is gone ("◐ medium · /effort"), often
      // first: the answer is still waited for a moment then, so the next pick doesn't take it for its own.
      let said: string | null = null;
      let shown: number | null = null;
      for (const t0 = Date.now(); !said && Date.now() - (shown ?? t0) < (shown ? ANSWER_LATE_MS : MODEL_SET_MS) && !this.disposed; await new Promise((res) => setTimeout(res, 60))) {
        said = answer();
        if (said || shown) continue;
        const screen = await this.screenText();
        if (screen !== null && !readEffortSlider(screen) && effortShown(screen) === level) shown = Date.now();
      }
      if (said ? effortSet(said) !== level : !shown) throw new Error(said ? `Claude Code: ${said}` : "Claude Code didn't say it set the effort. Look in its terminal (Ctrl+Shift+J).");
      this.showEffort(level);
    } catch (e) {
      // Esc closes the slider; the screen is waited for, so what comes next doesn't type into it.
      if (open) await this.pressKeys(["esc"]).then(() => this.screenUntil((s) => (readEffortSlider(s) ? null : true), SCREEN_CLEAR_MS)).catch(() => {});
      throw e;
    } finally {
      this.picking = false;
    }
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
