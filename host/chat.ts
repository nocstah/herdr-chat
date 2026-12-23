// One chat: supervises the agent through its provider adapter, turns normalized
// events into ChatState + Items, runs ops. Provider-neutral: it sees the agent
// only through host/providers/types.ts.
import { mkdirSync, writeFileSync, rmSync, readFileSync, existsSync, lstatSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Timeline, toWire } from "./timeline.ts";
import type { Item, WireItem, UserSource, ImageBlock, ToolDetail, NoticeItem, Plan } from "./timeline.ts";
import { toSpans, toSpanLines, stripAnsi } from "./ansi.ts";
import type { Span } from "./ansi.ts";
import { mergeCommands, parseBuiltin, builtins } from "./commands.ts";
import { splitSkill, typedText } from "./skill.ts";
import type { SkillRef } from "./skill.ts";
import type { Command } from "./commands.ts";
import { takeLock, releaseLock, readLock, pidAlive, readRegistry } from "./registry.ts";
import { ChatClient } from "./client.ts";
import { FileIndex } from "./files.ts";
import { GitWatch } from "./git.ts";
import type { GitState } from "./git.ts";
import { SessionCatalog } from "./sessions.ts";
import type { SessionList } from "./sessions.ts";
import { loadImages } from "./clipboard.ts";
import { withAudioNames, type Attachments } from "./attachments.ts";
import type { ImageFile, ImageSize } from "./imagesize.ts";
import { ImageCache, isLazyImageRef, type MaterializedImage } from "./image-cache.ts";
import { Renderer, diffLines } from "./render.ts";
import { prepareModUi } from "./modui.ts";
import type { ModUi } from "./modui.ts";
import { presentTool, prettyArgs } from "./tools.ts";
import { AgentError } from "./providers/types.ts";
import type {
  ProviderAdapter, AdapterHost, NormalizedEvent, EventOf, Capabilities, Ask, AskAnswer, ModelInfo, PermissionChoice, Question, AgentModel, ForkPoint, ForkToTabPlan, PlanLimits, Background, QuotaWarning, SwarmSnapshot, ArtifactEntry, BtwState, BtwThread, SessionStatsInfo,
} from "./providers/types.ts";
import { BtwManager } from "./btw.ts";
import { QuickReplies, QuickReplyStore, digestReply, quickDigest, quickQuestion, wantsQuickReply } from "./quick-reply.ts";
import type { QuickMessage, QuickReply } from "./quick-reply.ts";
import type { BtwRunner } from "./btw-types.ts";
import { parseSwarmAction, writeSwarmGraphSvg } from "./providers/antigravity/swarm.ts";
import { parseArtifactReviewRequest } from "./providers/antigravity/artifacts.ts";
import { PlainSimplifier, isIntermediateAssistant, validReplySpace, type SimplifyRunner } from "./plain.ts";
import { DocPrepError, DocPrepManager, type DocMode, type DocPausedPolicy, type DocPrepRunner, type DocProgress } from "./doc-prep.ts";
import type { PlainSummary } from "./timeline.ts";
import { isSystemEnvelope, parseTaskNotificationMeta } from "./envelopes.ts";
import { OriginStore, cleanVia } from "./origins.ts";
import { MediaTracker, type MediaItem } from "./media.ts";

export type { ModelInfo, Capabilities };

export const MAX_SNAPSHOT_ITEMS = 200;
/** Wire byte budget for one snapshot or history page, kept small enough for QuickJS JSON.parse (object-dense tool spans expand heavily in JS heap). */
export const MAX_SNAPSHOT_BYTES = 1024 * 1024;
/** Budget for pre-highlighted tool `outputLines` / `diffLines` in a snapshot; older finished tools keep plain `output` / `diff`, which the client renders on expand. */
const MAX_SNAPSHOT_RICH_TOOL_BYTES = 256 * 1024;
const MAX_SNAPSHOT_RICH_TOOL_TAIL = 20;
const SEND_REPLY_WAIT_MS = 1500;
const STARTUP_DIALOG_HINT_MS = 10_000;
const STARTUP_TIMEOUT_MS = 45_000;
const COMMAND_HINT_MS = 10_000;

export type Phase = "starting" | "idle" | "working" | "compacting" | "handoff" | "conflict" | "exited" | "error";
/** The session is in the agent's TUI: `argv` runs it, `terminal` is the TUI's terminal once the client reports it. */
export type Handoff = { argv: string[]; terminal: string | null; since: number };
/** Another live writer has the session: a chat's host (`chat`, `terminal`), or an agent process outside any chat (`chat: null`). */
export type Conflict = { chat: string | null; terminal: string | null; pid: number | null };
export type ExtensionDialog = {
  id: string; method: "select" | "confirm" | "input" | "editor"; title: string;
  message?: string; options?: string[]; placeholder?: string; prefill?: string; timeoutAt?: number;
};
export type PermissionDialog = {
  id: string; method: "permission"; title: string; message?: string;
  tool?: { name: string; title: string; detail?: ToolDetail; args?: string };
  choices: PermissionChoice[]; timeoutAt?: number;
};
export type QuestionsDialog = { id: string; method: "questions"; title: string; questions: Question[]; timeoutAt?: number; nonBlocking?: boolean };
export type ArtifactDialog = { id: string; method: "artifact"; title: string; artifacts: ArtifactEntry[]; timeoutAt?: number };
export type Dialog = ExtensionDialog | PermissionDialog | QuestionsDialog | ArtifactDialog;

const diffLinesOf = (diff: string, path: string) => {
  const r = diffLines(diff, path);
  return { diffLines: r.lines, added: r.added, removed: r.removed };
};

function compactToolWire(it: WireItem): WireItem {
  if (it.kind !== "tool") return it;
  const next = { ...it };
  delete next.outputLines;
  if (next.detail.type === "edit" && next.detail.diffLines) {
    const { diffLines: _drop, ...detail } = next.detail;
    next.detail = detail;
  }
  return next;
}

/**
 * Fits a chronological slice of wire items into `budgetBytes`, keeping newest
 * items first. Pre-highlighted tool spans (`outputLines` / `diffLines`) are
 * kept only on the newest `richTail` rich tools up to `richBudgetBytes`; older
 * tools drop those pre-highlighted spans and keep plain `output` / `diff`,
 * which the client renders on expand.
 */
export function packWireItems(
  items: WireItem[],
  budgetBytes: number,
  richBudgetBytes: number,
  richTail: number,
): { items: WireItem[]; trimmed: boolean } {
  const out: WireItem[] = [];
  let totalBytes = 2; // "[]"
  let richBytes = 0;
  let richCount = 0;
  let trimmed = false;
  for (let i = items.length - 1; i >= 0; i--) {
    const raw = items[i]!;
    let candidate = raw;
    let bytes = Buffer.byteLength(JSON.stringify(candidate));
    const hasRichTool =
      raw.kind === "tool" &&
      (raw.outputLines !== undefined || (raw.detail.type === "edit" && raw.detail.diffLines !== undefined));
    if (hasRichTool) {
      const keepRich =
        richCount < richTail &&
        richBytes + bytes <= richBudgetBytes &&
        (out.length === 0 || totalBytes + bytes + 1 <= budgetBytes);
      if (keepRich) {
        richBytes += bytes;
        richCount++;
      } else {
        candidate = compactToolWire(raw);
        bytes = Buffer.byteLength(JSON.stringify(candidate));
      }
    }
    const sep = out.length > 0 ? 1 : 0;
    if (out.length > 0 && totalBytes + sep + bytes > budgetBytes) {
      trimmed = true;
      break;
    }
    out.push(candidate);
    totalBytes += sep + bytes;
  }
  out.reverse();
  return { items: out, trimmed };
}
export type ChatState = {
  phase: Phase;
  error: string | null;
  cwd: string;
  sessionFile: string | null;
  sessionName: string | null;
  agentVersion: string | null;
  model: ModelInfo | null;
  thinking: string | null;
  /** The agent's current plan (Timeline.plan), shown above the composer; null: none. */
  plan: Plan | null;
  usage: { contextTokens: number | null; contextWindow: number | null; percent: number | null; cost: number | null } | null;
  queue: Queue;
  dialog: Dialog | null;
  dialogsPending: number;
  statuses: { key: string; spans: Span[] }[];
  widgets: { key: string; placement: "aboveEditor" | "belowEditor"; lines: Span[][] }[];
  title: string | null;
  editorText: string | null;
  commands: Command[];
  provider: string;
  providerName: string;
  capabilities: Capabilities;
  permissionMode: string | null;
  handoff: Handoff | null;
  conflict: Conflict | null;
  /** The branch of the folder (git.ts); null outside a repo. */
  git: GitState | null;
  /** What the agent runs in the background (Claude Code's agents panel); null: nothing. */
  background: Background | null;
  /** Active non-blocking quota/usage-limit warning from the TUI screen (e.g. Antigravity); null: none. */
  quotaWarning: QuotaWarning | null;
  /** Live working status/thinking text from the agent's TUI (e.g. Antigravity); null: none. */
  activityText: string | null;
  /** Chronological history of live activity/status and tool lines for the current (or most recent) run. */
  activityLog: ActivityEntry[];
  /** Live Antigravity `/swarm` snapshot for this conversation; null when no swarm is active. */
  swarm: SwarmSnapshot | null;
  /** Conversation artifacts tracked for review/approval (metadata only; content fetched on demand). */
  artifacts: ArtifactEntry[];
  /** Live `/btw` side-question threads for this chat; null when none are open. */
  btw: BtwState | null;
  /** What the agent's mods draw (Claude Code: panes, the band above the prompt; protocol.md v3.10); null: nothing. */
  modUi: ModUi | null;
  /** Session-wide visual outputs and media items tracked for the right-side Image Gallery. */
  media: MediaItem[];
};

export type ActivityEntry = { text: string; ts: number; kind?: "status" | "tool" };

const MAX_ACTIVITY_LOG = 200;
const TRAILING_ELAPSED_RE = /(?:\s*[·•—–-]\s*|\s+)\(?((?:\d+h\s*)?(?:\d+m\s*)?\d+(?:\.\d+)?s)\)?\s*$/i;
const TRAILING_DOTS_RE = /(?:\.{3}|…)\s*$/;
const LEADING_STEP_PREFIX_RE = /^\d+\/\d+\s+steps?\s*[·•]\s*/i;
const GENERIC_RUNNING_CMD_RE = /^Running command$/i;
const GENERIC_WORKING_RE = /^(?:Working|Loading)$/i;
const GENERIC_IN_PROGRESS_RE = /^(?:Working|Loading|Thinking|Running command)$/i;
const WORKER_ACTIVITY_RE = /^(@[a-z0-9][a-z0-9_-]{0,23})\s*[·•]\s*(.+)$/i;
const WORKER_GENERIC_RE = /^(?:Working|Loading|Thinking|Generating|Running command)$/i;

const stripStepPrefix = (s: string) => s.replace(LEADING_STEP_PREFIX_RE, "").trim();
const normActivityMatch = (s: string) => s.replace(/\*\*/g, "").replace(/`/g, "").replace(/\s+/g, " ").trim().toLowerCase();

function stripTrailingElapsed(text: string): string {
  let out = text.trim();
  for (let i = 0; i < 3; i++) {
    const next = out.replace(TRAILING_ELAPSED_RE, "").trim();
    if (next === out) break;
    out = next;
  }
  return out;
}

/** Whether `shortBody` is a truncated/shorter form of `fullText` (prefix, substring, or middle-ellipsized match). */
function matchesThinkingSegment(shortBody: string, fullText: string, hasEllipsis: boolean): boolean {
  const normShort = normActivityMatch(shortBody);
  const normFull = normActivityMatch(fullText);
  if (!normShort || !normFull || normFull.length <= normShort.length) return false;
  if (normShort.length >= (hasEllipsis ? 12 : 16) && normFull.startsWith(normShort)) return true;
  if (normShort.length >= 16 && normFull.includes(normShort)) return true;
  if (/(?:\.{3}|…)/.test(normShort)) {
    const parts = normShort.split(/(?:\.{3}|…)+/).map((p) => p.trim()).filter(Boolean);
    if (parts.length >= 2) {
      const head = parts[0]!;
      const tail = parts[parts.length - 1]!;
      if (head.length >= 12 && tail.length >= 6) {
        const hi = normFull.indexOf(head);
        if (hi >= 0 && normFull.indexOf(tail, hi + head.length) >= 0) return true;
      }
    }
  }
  return false;
}

/** Parse trailing elapsed seconds (e.g. `"Running command... 12s"` -> 12, `"1m 5s"` -> 65), or null. */
export function activityElapsed(text: string): { label: string; seconds: number } | null {
  const m = TRAILING_ELAPSED_RE.exec(text);
  if (!m?.[1]) return null;
  const label = m[1].replace(/\s+/g, " ").trim();
  const h = /(\d+)h/i.exec(label);
  const min = /(\d+)m/i.exec(label);
  const sec = /(\d+(?:\.\d+)?)s/i.exec(label);
  const seconds = (h ? Number(h[1]) * 3600 : 0) + (min ? Number(min[1]) * 60 : 0) + (sec ? Number(sec[1]) : 0);
  return Number.isFinite(seconds) ? { label, seconds } : null;
}

/** Strip trailing elapsed-time counters and ellipses so ticking updates share one stable stem. */
export function activityStem(text: string): string {
  let s = text.trim();
  for (let i = 0; i < 3; i++) {
    const next = s.replace(TRAILING_ELAPSED_RE, "").replace(TRAILING_DOTS_RE, "").trim();
    if (next === s) break;
    s = next;
  }
  return s;
}

/** Merge a new live status or tool entry into `log`, collapsing ticking counters and pairing command status onto its tool row. */
export function mergeActivityLog(
  log: ActivityEntry[],
  raw: string | null | undefined,
  kind: "status" | "tool" = "status",
  now = Date.now(),
  max = MAX_ACTIVITY_LOG,
): ActivityEntry[] | null {
  const text = raw?.trim();
  if (!text) return null;
  const last = log.length ? log[log.length - 1]! : null;
  if (last && last.text === text && (last.kind ?? "status") === kind) return null;

  const replaceLast = (nextText: string, nextKind: "status" | "tool"): ActivityEntry[] | null => {
    if (last && last.text === nextText && (last.kind ?? "status") === nextKind) return null;
    return [...log.slice(0, -1), { text: nextText, ts: last!.ts, kind: nextKind }];
  };

  if (last) {
    const lastKind = last.kind ?? "status";
    const lastStem = activityStem(last.text);
    const nextStem = activityStem(text);
    const lastBody = stripStepPrefix(lastStem);
    const nextBody = stripStepPrefix(nextStem);
    const prevElapsed = activityElapsed(last.text);
    const nextElapsed = activityElapsed(text);
    const timerReset = Boolean(prevElapsed && nextElapsed && prevElapsed.seconds - nextElapsed.seconds >= 2);

    // Suppress generic "Working..." / "Loading..." spinner fallback once substantive activity exists;
    // when an initial placeholder is followed by real work, replace it in place.
    if (kind === "status" && GENERIC_WORKING_RE.test(nextBody)) {
      if (lastKind === "status" && GENERIC_WORKING_RE.test(lastBody) && !timerReset) {
        return replaceLast(text, "status");
      }
      return null;
    }
    if (lastKind === "status" && GENERIC_WORKING_RE.test(lastBody)) {
      return [...log.slice(0, -1), { text, ts: now, kind }];
    }

    if (kind === "status" && lastKind === "status") {
      if (lastStem && nextStem === lastStem && !timerReset) {
        return replaceLast(text, "status");
      }
      if (lastStem.length >= 8 && text.startsWith(lastStem) && !timerReset) {
        return replaceLast(text, "status");
      }
      // Don't downgrade or duplicate an already-backfilled (fuller) status entry when a
      // lagging TUI screen poll still shows its truncated prefix (`... 13s`).
      const nextHasEllipsis = TRAILING_DOTS_RE.test(stripTrailingElapsed(text));
      if (lastBody && nextBody && !timerReset && matchesThinkingSegment(nextBody, lastBody, nextHasEllipsis)) {
        if (nextElapsed && (!prevElapsed || nextElapsed.seconds >= prevElapsed.seconds)) {
          const prefix = LEADING_STEP_PREFIX_RE.exec(last.text.trim())?.[0] ?? "";
          return replaceLast(`${prefix}${lastBody} · ${nextElapsed.label}`, "status");
        }
        return null;
      }
      // Collapse in-place streaming updates from the same `@worker · ...` when generic or growing.
      const lastW = WORKER_ACTIVITY_RE.exec(lastStem);
      const nextW = WORKER_ACTIVITY_RE.exec(nextStem);
      if (lastW && nextW && lastW[1]!.toLowerCase() === nextW[1]!.toLowerCase() && !timerReset) {
        const lw = lastW[2]!.trim();
        const nw = nextW[2]!.trim();
        if (WORKER_GENERIC_RE.test(lw) || (lw.length >= 8 && nw.startsWith(lw))) {
          return replaceLast(text, "status");
        }
      }
    } else if (kind === "status" && lastKind === "tool") {
      if (lastStem && (nextBody === lastStem || (lastStem.length >= 4 && nextBody.startsWith(lastStem))) && !timerReset) {
        const cleanText = stripStepPrefix(text);
        return replaceLast(cleanText || text, "tool");
      }
      if (lastStem.startsWith("$ ") && GENERIC_RUNNING_CMD_RE.test(nextBody) && !timerReset) {
        return nextElapsed ? replaceLast(`${lastStem} · ${nextElapsed.label}`, "tool") : null;
      }
    } else if (kind === "tool" && lastKind === "status" && nextStem.startsWith("$ ")) {
      if (GENERIC_RUNNING_CMD_RE.test(lastBody)) {
        return replaceLast(prevElapsed && !nextElapsed ? `${text} · ${prevElapsed.label}` : text, "tool");
      }
      if (lastBody === nextStem || (nextStem.length >= 4 && lastBody.startsWith(nextStem))) {
        const cleanLast = stripStepPrefix(last.text);
        return replaceLast(prevElapsed && !nextElapsed ? `${lastBody} · ${prevElapsed.label}` : cleanLast || last.text, "tool");
      }
    }
  }

  return log.length >= max
    ? [...log.slice(-(max - 1)), { text, ts: now, kind }]
    : [...log, { text, ts: now, kind }];
}

/**
 * Replaces truncated live status entries in `log` (scraped from a capped TUI spinner like
 * `"... Examining bundle ... 12s"`) with the completed thinking text once the step lands in
 * the transcript, preserving step prefixes, elapsed timers, and original timestamps.
 */
export function backfillActivityThinking(
  log: ActivityEntry[],
  rawThinking: string | null | undefined,
): ActivityEntry[] | null {
  if (!log.length || !rawThinking?.trim()) return null;
  const paragraphs = rawThinking
    .split(/\n\s*\n+/)
    .map((p) => p.replace(/\*\*/g, "").replace(/\s+/g, " ").trim())
    .filter(Boolean);
  if (!paragraphs.length) return null;
  const flatFull = paragraphs.join(" ");

  type Match = { index: number; stepPrefix: string; elapsed: string | null; paraIdx: number | null };
  const matches: Match[] = [];
  const matchedParas = new Set<number>();

  for (let i = 0; i < log.length; i++) {
    const e = log[i]!;
    if ((e.kind ?? "status") !== "status") continue;
    const raw = e.text.trim();
    const stepPrefix = LEADING_STEP_PREFIX_RE.exec(raw)?.[0] ?? "";
    const elapsed = activityElapsed(raw)?.label ?? null;
    const hasEllipsis = TRAILING_DOTS_RE.test(stripTrailingElapsed(raw));
    const body = stripStepPrefix(activityStem(raw));
    if (!body || GENERIC_IN_PROGRESS_RE.test(body) || WORKER_ACTIVITY_RE.test(body)) continue;

    let paraIdx: number | null = null;
    for (let p = 0; p < paragraphs.length; p++) {
      if (matchesThinkingSegment(body, paragraphs[p]!, hasEllipsis)) {
        paraIdx = p;
        break;
      }
    }
    if (paraIdx !== null) {
      matchedParas.add(paraIdx);
      matches.push({ index: i, stepPrefix, elapsed, paraIdx });
    } else if (matchesThinkingSegment(body, flatFull, hasEllipsis)) {
      matches.push({ index: i, stepPrefix, elapsed, paraIdx: null });
    }
  }

  if (!matches.length) return null;

  const perParagraph = matchedParas.size > 1;
  const byIndex = new Map<number, Match>(matches.map((m) => [m.index, m]));
  const next: ActivityEntry[] = [];
  let changed = false;

  for (let i = 0; i < log.length; i++) {
    const e = log[i]!;
    const m = byIndex.get(i);
    if (!m) {
      next.push(e);
      continue;
    }
    const bodyText = perParagraph && m.paraIdx !== null ? paragraphs[m.paraIdx]! : flatFull;
    const upgraded = `${m.stepPrefix}${bodyText}${m.elapsed ? ` · ${m.elapsed}` : ""}`;
    if (upgraded !== e.text) changed = true;
    const prev = next.length ? next[next.length - 1]! : null;
    if (
      prev &&
      (prev.kind ?? "status") === "status" &&
      byIndex.has(i - 1) &&
      stripStepPrefix(activityStem(prev.text)) === bodyText
    ) {
      next[next.length - 1] = { text: upgraded, ts: prev.ts, kind: prev.kind };
      changed = true;
    } else {
      next.push({ text: upgraded, ts: e.ts, kind: e.kind });
    }
  }

  return changed ? next : null;
}

/** Removes trailing generic in-progress placeholders (`Working...`, `Loading...`, `Thinking...`, `Running command...`) once a run settles. */
export function settleActivityLog(log: ActivityEntry[]): ActivityEntry[] {
  if (!log.length) return log;
  let end = log.length;
  while (end > 0) {
    const e = log[end - 1]!;
    if ((e.kind ?? "status") !== "status") break;
    if (!GENERIC_IN_PROGRESS_RE.test(stripStepPrefix(activityStem(e.text)))) break;
    end--;
  }
  return end === log.length ? log : log.slice(0, end);
}

const URGENT = new Set<keyof ChatState>(["phase", "dialog", "dialogsPending", "queue", "error", "editorText", "handoff", "conflict", "quotaWarning"]);

/**
 * The two lanes above the composer. Steering is the agent's queue; the
 * follow-ups are the agent's (rare) then the ones the host holds until the run
 * settles. The arrays are aligned with the texts and present when a lane has
 * something: `…Ids` the host's message id (null = not the host's: it can't be
 * removed, moved or edited), `…Removable` whether the host can take it back
 * now, `…From` who sent it (an `hc send` report's `from`, null = the user;
 * present only when some entry has a sender).
 */
export type QueueKind = "message" | "bang" | "tab";

export type Queue = {
  steering: string[]; followUp: string[];
  steeringIds?: (string | null)[]; followUpIds?: (string | null)[];
  steeringRemovable?: boolean[]; followUpRemovable?: boolean[];
  steeringFrom?: (string | null)[]; followUpFrom?: (string | null)[];
  /** Per-row kind for followUp items ("message" | "bang" | "tab"); omitted when all are plain messages. */
  followUpKinds?: QueueKind[];
  /** True when the agent can deliver queued steering message(s) immediately. */
  steeringSendNow?: boolean;
  /** The short answer to each, given or being written while it waits (quick-reply.ts). */
  steeringReplies?: (QuickReply | null)[];
  /** True when removable queued message rows can be forked into a new sibling tab. */
  forkable?: boolean;
  /** True when `queue_fork` performs a native conversation fork (false: transcript-linked new tab). */
  forkNative?: boolean;
};

export type Patch = { state: Partial<ChatState>; upsert: WireItem[]; remove: string[] };
export type Sink = {
  patch(p: Patch): void;
  snapshot(): void;
  toast(level: "info" | "warning" | "error", text: string): void;
  sendRejected?(info: { clientSendId?: string; text: string; images: string[]; reason: string }): void;
  runTab?(info: { id: string; commands: string[]; space: string | null; folder: string | null; ownerCid?: string }): void;
  docProgress?(info: DocProgress): void;
  bye(reason: string): void;
};

export type ChatOptions = {
  chat: string;
  cwd: string;
  session: string | null;
  adapter: ProviderAdapter;
  terminal: string | null;
  /** Where images from tool results and user messages are saved (<stateDir>/images/<chat>). */
  imageDir?: string | null;
  /** The composer's pasted and dropped images (<stateDir>/attachments/<chat>). The folder outlives this host: main.ts removes it once the chat's pane is gone. */
  attachments: Attachments;
  /** The state dir: other chats' registries (take_over) and the hand-off file (<stateDir>/handoff/<chat>.json). */
  stateDir?: string | null;
  /** The Herdr app home: used to discover OmaRelay's `agentctl` for Plain mode simplification. */
  appHome?: string | null;
  /** Optional simplifier runner override for tests. */
  plainRunner?: SimplifyRunner;
  /** Optional `/btw` subprocess runner override for tests. */
  btwRunner?: BtwRunner;
  /** Whether a message sent while Claude Code works gets a short answer at once (settings.json `quickReplies`); off without it. */
  quickReplies?: () => boolean;
  /** Optional quick reply subprocess runner override for tests. */
  quickRunner?: BtwRunner;
  /** Optional MarkItDown OCR document prep runner override for tests. */
  docPrepRunner?: DocPrepRunner;
  /** The `hc` binary that watches the hand-off's terminal. */
  hcCommand?: string;
  /** Hand-off watch: poll interval, and how long to wait for the TUI's terminal before watching processes. */
  handoffPollMs?: number;
  handoffGraceMs?: number;
  /**
   * A process that still writes `session` (the Pi TUI a chat took over:
   * --after-pid). While it lives, the session is in conflict; main.ts waits
   * for it to exit before the first start.
   */
  afterPid?: number | null;
  /**
   * The terminal view: the agent is the person's own TUI in this terminal
   * (providers/claude/terminal.ts), so the chat offers only what works beside
   * it (no built-ins that drive the agent; those are typed in the terminal).
   */
  view?: string | null;
  log: (msg: string) => void;
  onSessionFile?: (file: string | null) => void;
  onVersion?: (v: string | null) => void;
  /** The plan limits the agent reported (Claude Code's rate_limit_event). */
  onLimits?: (limits: PlanLimits) => void;
  onShutdown?: () => void;
};

/**
 * A message the host sent that its echo hasn't confirmed yet. `item`: its user
 * item, shown at send time (a queued one shows in the queue until delivered).
 * `text` and `images` (paths) are what was sent, for taking a queued one back.
 */
type Sent = { source: UserSource; from?: string; via?: string; item?: string; text: string; images: string[]; audio?: string[]; echo?: boolean; noBang?: boolean; counted?: boolean; clientSendId?: string };
/** A follow-up (message, `!command`, or new-tab run) the host holds until the run settles. */
type Held = {
  id: string;
  text: string;
  images: string[];
  audio?: string[];
  from?: string;
  via?: string;
  echo?: boolean;
  noBang?: boolean;
  kind?: QueueKind;
  tab?: { commands: string[]; space?: string | null; folder?: string | null };
  ownerCid?: string;
};
const NO_QUEUE: EventOf<"queue_changed"> = { type: "queue_changed", steering: [], followUp: [] };
/** Unconfirmed messages kept: one whose echo never comes (aborted before its turn started) is dropped after this many newer ones. */
const MAX_UNCONFIRMED = 100;

type Rec = Record<string, any>;

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export class Chat {
  opts: ChatOptions;
  adapter: ProviderAdapter;
  state: ChatState;
  timeline: Timeline;
  render: Renderer;
  sinks: Sink[] = [];

  private dirtyState = new Set<keyof ChatState>();
  private flushTimer: NodeJS.Timeout | null = null;
  private urgentQueued = false;

  private dialogs: Dialog[] = [];
  private dialogRun = new Map<string, number>(); // dialog id -> the run it opened in
  private dialogTimers = new Map<string, NodeJS.Timeout>();
  private statusMap = new Map<string, Span[]>();
  private widgetMap = new Map<string, { placement: "aboveEditor" | "belowEditor"; lines: Span[][] }>();

  private runActive = false;
  private runAborted = false;
  private expectRun = 0;
  private autonomousNotice: string | null = null;
  private autonomousCause: string | null = null;
  private activity = 0;
  /** Most recent non-empty settled activity log, restored when a short conversational turn produces no substantive activity. */
  private lastSubstantiveActivityLog: ActivityEntry[] = [];
  /** By the host's message id (the adapters put it on the echo as `clientId`). */
  private unconfirmed = new Map<string, Sent>();
  /** The agent's last queue (`queue_changed`). */
  private agentQueue: EventOf<"queue_changed"> = NO_QUEUE;
  /** Follow-ups the host holds: the next goes as a prompt when the run settles, one per run. */
  private held: Held[] = [];
  private heldSending = false;
  private retryNotice: string | null = null;
  private compactionNotice: string | null = null;
  private onceRun = new Map<string, number>(); // notice key -> the run it was shown in
  private runSeq = 0;
  private lastRunError: string | null = null;
  private stopping = false;
  private ready: Promise<void> = Promise.resolve();
  private readyResolve: (() => void) | null = null;
  private startupTimers: NodeJS.Timeout[] = [];
  private commandHint: NodeJS.Timeout | null = null;
  private statsBusy = false;
  private statsAgain = false;
  private lockedFile: string | null = null;
  private sessionId: string | null = null;
  private beforePersistent: string | null = null;
  private files: FileIndex;
  private git: GitWatch;
  private catalog: SessionCatalog;
  private generation = 0;
  private plain: PlainSimplifier;
  private plainEnabled = false;
  private plainSpace: string | null = null;
  private btw: BtwManager;
  private quick: QuickReplies;
  private quickStore: QuickReplyStore;
  /** The timeline item of a message with a quick reply, once the agent has the message. */
  private quickItems = new Map<string, string>();
  private docPrep: DocPrepManager;
  private origins: OriginStore;
  private imageCache: ImageCache | null;
  private resolvedLazy = new Map<string, MaterializedImage>();
  /** Files positively written by this chat's `newTimeline()` image saver (the ONLY files `replaceTimeline` may unlink). */
  private ownedImages = new Set<string>();
  private media: MediaTracker;
  /** Set by ChatServer: true when any connected client does not advertise `lazyImages` support. */
  hasLegacyClients: () => boolean = () => false;

  constructor(opts: ChatOptions) {
    this.opts = opts;
    this.adapter = opts.adapter;
    this.origins = new OriginStore(opts.stateDir ?? null);
    const cacheDir = opts.stateDir ? join(opts.stateDir, "image-cache") : (opts.imageDir ? join(opts.imageDir, "cache") : null);
    this.imageCache = cacheDir ? new ImageCache({ dir: cacheDir, log: opts.log }) : null;
    this.timeline = this.newTimeline();
    this.render = new Renderer(opts.imageDir ?? null, (id) => this.timeline.rawOutput.get(id), opts.log, opts.cwd);
    const galleryDir = opts.stateDir ? join(opts.stateDir, "gallery", opts.chat) : (opts.imageDir ?? null);
    this.media = new MediaTracker({
      cwd: opts.cwd,
      imageDir: galleryDir,
      log: opts.log,
      onAsyncUpdate: ({ toolId, newToolImages }) => {
        if (toolId && newToolImages?.length) this.timeline.touch(toolId);
        if (this.media.consumeDirty()) this.set({ media: this.media.snapshot() });
        this.schedule();
      },
    });
    this.files = new FileIndex(opts.cwd);
    this.catalog = new SessionCatalog(opts.adapter.sessions, opts.cwd, () => this.state.sessionFile);
    this.plain = new PlainSimplifier({
      appHome: opts.appHome ?? null,
      ...(opts.plainRunner ? { runner: opts.plainRunner } : {}),
      onUpdate: (itemId, summary) => this.applyPlainSummary(itemId, summary),
      isCurrent: (job) => {
        const it = this.timeline.get(job.itemId);
        return this.plainEnabled && job.space === this.plainSpace && it?.kind === "assistant" &&
          !it.streaming && !it.error && !["aborted", "error", "length"].includes(it.stopReason ?? "") && it.text.trim() === job.text;
      },
      log: opts.log,
    });
    this.docPrep = new DocPrepManager({
      attachments: opts.attachments,
      appHome: opts.appHome ?? null,
      ...(opts.docPrepRunner ? { runner: opts.docPrepRunner } : {}),
    });
    this.state = {
      phase: "starting", error: null, cwd: opts.cwd, sessionFile: opts.session, sessionName: null, agentVersion: null,
      model: null, thinking: null, plan: null, usage: null, queue: { steering: [], followUp: [] }, dialog: null, dialogsPending: 0,
      statuses: [], widgets: [], title: null, editorText: null, commands: [],
      provider: this.adapter.id, providerName: this.adapter.name, capabilities: structuredClone(this.adapter.capabilities), permissionMode: null,
      handoff: null, conflict: null, git: null, background: null, quotaWarning: null, activityText: null, activityLog: [], swarm: null, artifacts: [], btw: null, modUi: null, media: [],
    };
    this.btw = new BtwManager({
      getContext: () => this.adapter.btwContext?.() ?? {
        provider: this.adapter.id,
        command: this.adapter.id,
        cwd: this.opts.cwd,
        sessionFile: this.state.sessionFile,
        sessionId: this.sessionId,
        model: this.state.model
          ? (this.adapter.id === "pi" && this.state.model.provider ? `${this.state.model.provider}/${this.state.model.id}` : this.state.model.id)
          : null,
        thinking: this.state.thinking,
        terminalView: Boolean(this.opts.view),
      },
      onChange: (btw) => {
        this.set({ btw: this.enrichBtwState(btw) });
        this.urgent();
      },
      log: opts.log,
      ...(opts.btwRunner ? { runner: opts.btwRunner } : {}),
    });
    this.quickStore = new QuickReplyStore(opts.stateDir);
    this.quick = new QuickReplies({
      enabled: () => opts.quickReplies?.() ?? false,
      answer: (m, signal, onText) => this.quickAnswer(m, signal, onText),
      onChange: (id, reply) => this.showQuickReply(id, reply),
      log: opts.log,
    });
    this.state.commands = this.menu();
    this.git = new GitWatch(opts.cwd, (git) => this.set({ git }), opts.log);
  }

  /** The agent's own commands, from the last `commands()`. */
  private agentCommands: unknown = [];

  /** The slash menu: the built-ins this provider supports, then the agent's commands. */
  private menu(): Command[] {
    const a = this.adapter;
    const builtin = builtins({
      name: a.name, capabilities: this.state.capabilities, tuiCommands: a.tuiCommands?.() ?? [],
      utility: (n) => a.utilityCommand?.(n) ?? null,
      tuiInput: (n) => a.tuiInput?.(n) ?? null,
      forkTask: Boolean(a.agentForkTask),
    });
    const kept = new Set(["copy", "plain", "full", "clean", "simple", "gallery", "fork", "btw"]);
    if (a.id === "codex") {
      kept.add("persistent");
      kept.add("goal");
    }
    return mergeCommands(
      this.opts.view ? builtin.filter((c) => kept.has(c.name)) : builtin,
      this.agentCommands,
      { allowOverriddenBuiltins: Boolean(this.opts.view) },
    );
  }

  /** The agent's display name, for messages ("Pi", "Claude Code"). */
  private get agent(): string {
    return this.adapter.name;
  }

  private newTimeline(): Timeline {
    const dir = this.opts.imageDir ? resolve(this.opts.imageDir) : null;
    const peeker = this.imageCache ? (key: string, mime: string) => this.imageCache!.peek(key, mime) : null;
    if (!dir) return new Timeline(this.opts.cwd, null, this.adapter.tools, peeker);
    const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/jpg": "jpg", "image/gif": "gif", "image/webp": "webp" };
    return new Timeline(this.opts.cwd, ({ itemId, n, bytes, mimeType }) => {
      const ext = EXT[mimeType.toLowerCase()];
      if (!ext) return null;
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const path = join(dir, `${itemId}-${n}.${ext}`);
        writeFileSync(path, bytes, { mode: 0o600 });
        this.ownedImages.add(path);
        return path;
      } catch (e) {
        this.opts.log(`could not save an image: ${errText(e)}`);
        return null;
      }
    }, this.adapter.tools, peeker);
  }

  /**
   * Reconciles any item slots pointing to evicted/missing ImageCache files back
   * to their retained `lazy-img://` ref so clients transparently rehydrate them.
   */
  private reconcileEvictedSlots(items: Item[]): void {
    if (!this.imageCache) return;
    const cachePrefix = `${this.imageCache.dir}/`;
    for (const it of items) {
      if ((it.kind !== "tool" && it.kind !== "user") || !it.imageFiles?.length) continue;
      for (let i = 0; i < it.imageFiles.length; i++) {
        const f = it.imageFiles[i]!;
        if (isLazyImageRef(f.path)) continue;
        if (f.path.startsWith(cachePrefix) && !this.imageCache.hasValidFile(f.path)) {
          const ref = this.timeline.findLazyRefForPath(f.path);
          if (ref) {
            this.resolvedLazy.delete(ref);
            it.imageFiles[i] = { path: ref, size: f.size };
          }
        } else if (f.thumbPath && f.thumbPath.startsWith(cachePrefix) && !this.imageCache.hasValidFile(f.thumbPath)) {
          it.imageFiles[i] = { path: f.path, size: f.size };
        }
      }
    }
  }

  /**
   * Bounded synchronous materialization overlay for legacy (non-lazy) clients:
   * counts BOTH successes and failures against `maxAttempts`, bounds total bytes
   * materialized, and does NOT mutate the shared timeline behind lazy clients.
   */
  private materializeRefsOverlay(
    refs: string[],
    maxAttempts = 32,
    maxBytes = 16 * 1024 * 1024,
  ): Map<string, MaterializedImage> {
    const out = new Map<string, MaterializedImage>();
    if (!this.imageCache || maxAttempts <= 0 || maxBytes <= 0) return out;
    let attemptsLeft = maxAttempts;
    let bytesUsed = 0;
    const seen = new Set<string>();
    for (const ref of refs) {
      if (attemptsLeft <= 0 || bytesUsed >= maxBytes) break;
      if (!isLazyImageRef(ref) || seen.has(ref)) continue;
      seen.add(ref);
      const prev = this.resolvedLazy.get(ref);
      if (prev && this.imageCache.hasValidFile(prev.path)) {
        out.set(ref, prev);
        bytesUsed += prev.bytes;
        continue;
      }
      if (prev) this.resolvedLazy.delete(ref);
      const entry = this.timeline.lazyImages.get(ref);
      if (!entry) continue;
      attemptsLeft--;
      const mat = this.imageCache.materializeSync(entry.lazy);
      if (mat) {
        out.set(ref, mat);
        bytesUsed += mat.bytes;
        this.resolvedLazy.set(ref, mat);
      }
    }
    return out;
  }

  private collectLazyRefsFromItems(items: Item[]): string[] {
    const refs: string[] = [];
    for (let i = items.length - 1; i >= 0; i--) {
      refs.push(...this.timeline.lazyRefsOf(items[i]!));
    }
    return refs;
  }

  private collectLazyRefsFromWire(items: WireItem[]): string[] {
    const refs: string[] = [];
    for (let i = items.length - 1; i >= 0; i--) {
      const w = items[i]!;
      const arr = w.kind === "user" ? w.imagePaths : w.kind === "tool" ? w.images : undefined;
      if (!arr?.length) continue;
      for (const p of arr) if (isLazyImageRef(p)) refs.push(p);
    }
    return refs;
  }

  /** Projects a WireItem for a legacy client: substitutes materialized overlay paths and strips any remaining `lazy-img://` tokens. */
  private projectWireItemForLegacy(w: WireItem, overlay: Map<string, MaterializedImage>): WireItem {
    if (w.kind !== "user" && w.kind !== "tool") return w;
    const rawPaths = w.kind === "user" ? w.imagePaths : w.images;
    if (!rawPaths?.length) return w;
    if (!rawPaths.some(isLazyImageRef)) return w;
    const rawSizes = w.imageSizes ?? [];
    const rawThumbs = w.imageThumbs ?? [];
    const nextPaths: string[] = [];
    const nextSizes: (ImageSize | null)[] = [];
    const nextThumbs: (string | null)[] = [];
    let hasThumbs = false;
    for (let i = 0; i < rawPaths.length; i++) {
      const p = rawPaths[i]!;
      if (isLazyImageRef(p)) {
        const mat = overlay.get(p);
        if (!mat || isLazyImageRef(mat.path)) continue;
        nextPaths.push(mat.path);
        nextSizes.push(mat.size ?? rawSizes[i] ?? null);
        const tp = mat.thumbPath ?? null;
        if (tp) hasThumbs = true;
        nextThumbs.push(tp);
      } else {
        nextPaths.push(p);
        nextSizes.push(rawSizes[i] ?? null);
        const tp = rawThumbs[i] ?? null;
        if (tp) hasThumbs = true;
        nextThumbs.push(tp);
      }
    }
    const copy: Record<string, unknown> = { ...w };
    const key = w.kind === "user" ? "imagePaths" : "images";
    if (nextPaths.length) {
      copy[key] = nextPaths;
      copy.imageSizes = nextSizes;
      if (hasThumbs) copy.imageThumbs = nextThumbs;
      else delete copy.imageThumbs;
    } else {
      delete copy[key];
      delete copy.imageSizes;
      delete copy.imageThumbs;
    }
    return copy as WireItem;
  }

  /** Projects `MediaItem[]` for a legacy client: substitutes resolved overlay paths and omits still-lazy entries/aliases. */
  private projectMediaForLegacy(media: MediaItem[], overlay: Map<string, MaterializedImage>): MediaItem[] {
    const out: MediaItem[] = [];
    for (const m of media) {
      let path = m.path;
      let thumbPath = m.thumbPath;
      let size = m.size;
      let bytes = m.bytes;
      let mimeType = m.mimeType;
      if (isLazyImageRef(path)) {
        const mat = overlay.get(path);
        if (!mat || isLazyImageRef(mat.path)) continue;
        path = mat.path;
        if (mat.thumbPath) thumbPath = mat.thumbPath;
        if (mat.size) size = mat.size;
        if (mat.bytes > 0) bytes = mat.bytes;
        if (mat.mimeType) mimeType = mat.mimeType;
      } else if (m.lazy) {
        continue;
      }
      const aliases = m.aliases
        ?.map((a) => (isLazyImageRef(a) ? overlay.get(a)?.path ?? null : a))
        .filter((a): a is string => Boolean(a) && !isLazyImageRef(a) && a !== path);
      const next: MediaItem = {
        ...m,
        path,
        mimeType,
        size: size ? { ...size } : null,
        bytes,
        ...(thumbPath && !isLazyImageRef(thumbPath) ? { thumbPath } : {}),
        ...(aliases?.length ? { aliases: [...new Set(aliases)] } : {}),
      };
      delete next.lazy;
      if (!aliases?.length) delete next.aliases;
      if (!thumbPath || isLazyImageRef(thumbPath)) delete next.thumbPath;
      out.push(next);
    }
    return out;
  }

  /** Projects a broadcast patch per client capability (`lazyImages` vs legacy). */
  projectPatch(p: Patch, lazyImages: boolean): Patch {
    if (lazyImages) return p;
    const refs = this.collectLazyRefsFromWire(p.upsert);
    if (p.state.media?.length) {
      for (const m of p.state.media) {
        if (isLazyImageRef(m.path)) refs.push(m.path);
      }
    }
    const overlay = refs.length ? this.materializeRefsOverlay(refs, 16, 8 * 1024 * 1024) : new Map<string, MaterializedImage>();
    const state = p.state.media !== undefined
      ? { ...p.state, media: this.projectMediaForLegacy(p.state.media, overlay) }
      : p.state;
    const upsert = p.upsert.map((w) => this.projectWireItemForLegacy(w, overlay));
    return { state, upsert, remove: p.remove };
  }

  /** On-demand materialization RPC (`materialize_images`) for lazy-aware clients. Bounded to 16 refs per batch. */
  async materializeImages(
    refsArg: unknown,
    opts: { mode?: "thumb" | "full" } = {},
  ): Promise<{ resolved: Record<string, { path: string; thumbPath: string | null; size: ImageSize | null; bytes: number }>; failed: string[] }> {
    const resolved: Record<string, { path: string; thumbPath: string | null; size: ImageSize | null; bytes: number }> = {};
    const failed: string[] = [];
    if (!Array.isArray(refsArg) || !this.imageCache) return { resolved, failed };
    const wantThumb = opts.mode !== "full";
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const raw of refsArg) {
      if (typeof raw !== "string" || !isLazyImageRef(raw) || seen.has(raw)) continue;
      seen.add(raw);
      unique.push(raw);
      if (unique.length >= 16) break;
    }

    const tl = this.timeline;
    await Promise.all(unique.map(async (ref) => {
      const prev = this.resolvedLazy.get(ref);
      if (prev) {
        if (this.imageCache!.hasValidFile(prev.path)) {
          if (prev.thumbPath && !this.imageCache!.hasValidFile(prev.thumbPath)) {
            prev.thumbPath = null;
          }
          if (wantThumb && !prev.thumbPath) {
            const entryKey = prev.path.replace(/^.*\//, "").replace(/\.[^.]+$/, "");
            const thumb = await this.imageCache!.ensureThumb(entryKey, prev.path, prev.mimeType, prev.size);
            if (thumb && this.timeline === tl) prev.thumbPath = thumb;
          }
          resolved[ref] = { path: prev.path, thumbPath: prev.thumbPath, size: prev.size, bytes: prev.bytes };
          return;
        }
        // Cached file was evicted or corrupted on disk: drop stale entry and rehydrate below.
        this.resolvedLazy.delete(ref);
      }
      const entry = tl.lazyImages.get(ref);
      if (!entry) {
        failed.push(ref);
        return;
      }
      const mat = await this.imageCache!.materialize(entry.lazy, { thumb: wantThumb });
      if (!mat) {
        failed.push(ref);
        return;
      }
      if (this.timeline === tl) {
        tl.resolveLazyImage(ref, mat);
        this.media.resolveLazy(ref, mat);
        this.resolvedLazy.set(ref, mat);
        if (this.resolvedLazy.size > 1024) {
          const first = this.resolvedLazy.keys().next().value;
          if (first !== undefined) this.resolvedLazy.delete(first);
        }
      }
      resolved[ref] = { path: mat.path, thumbPath: mat.thumbPath, size: mat.size, bytes: mat.bytes };
    }));

    if (this.timeline === tl && this.media.consumeDirty()) {
      this.state.media = this.media.snapshot();
      this.dirtyState.add("media");
      this.schedule();
    }
    return { resolved, failed };
  }

  // ---------------------------------------------------------------- publishing

  private set(patch: Partial<ChatState>): void {
    for (const k of Object.keys(patch) as (keyof ChatState)[]) {
      const v = patch[k];
      if (JSON.stringify(this.state[k]) === JSON.stringify(v)) continue;
      (this.state as Record<string, unknown>)[k] = v;
      this.dirtyState.add(k);
      if (URGENT.has(k)) this.urgent();
    }
    this.schedule();
  }

  /** Something in the timeline changed: flush within 50 ms. */
  schedule(): void {
    if (this.flushTimer || this.urgentQueued) return;
    this.flushTimer = setTimeout(() => this.flush(), 50);
  }

  private urgent(): void {
    if (this.urgentQueued) return;
    this.urgentQueued = true;
    setImmediate(() => this.flush());
  }

  flush(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    this.urgentQueued = false;
    if (this.timeline.planChanged) {
      this.timeline.planChanged = false;
      this.state.plan = this.timeline.plan;
      this.dirtyState.add("plan");
    }
    if (!this.dirtyState.size && !this.timeline.dirty.size && !this.timeline.removed.size && !this.media.dirty) return;
    const state: Partial<ChatState> = {};
    for (const k of this.dirtyState) (state as Record<string, unknown>)[k] = this.state[k];
    this.dirtyState.clear();
    const upsert: Item[] = [];
    for (const it of this.timeline.items) if (this.timeline.dirty.has(it.id)) upsert.push(it);
    const lazyLookup = (ref: string) => this.timeline.lazyImages.get(ref)?.lazy;
    for (const it of upsert) {
      this.render.prepare(it);
      if (it.kind === "assistant" && !it.streaming && it.blocks?.length) this.media.onAssistantItem(it);
      else if (it.kind === "user" && it.imageFiles?.length) this.media.onUserItem(it, lazyLookup);
    }
    if (this.media.consumeDirty()) {
      this.state.media = this.media.snapshot();
      state.media = this.state.media;
    }
    const remove = [...this.timeline.removed];
    this.timeline.dirty.clear();
    this.timeline.removed.clear();
    const p = { state, upsert: upsert.map(toWire), remove };
    for (const s of this.sinks) s.patch(p);
  }

  snapshotData(opts: { lazyImages?: boolean } = {}): { state: ChatState; items: WireItem[]; hasOlder: boolean } {
    const all = this.timeline.items;
    const slice = all.slice(-MAX_SNAPSHOT_ITEMS);
    this.reconcileEvictedSlots(slice);
    const lazyLookup = (ref: string) => this.timeline.lazyImages.get(ref)?.lazy;
    for (const it of slice) {
      this.render.prepare(it);
      if (it.kind === "assistant" && !it.streaming && it.blocks?.length) this.media.onAssistantItem(it);
      else if (it.kind === "user" && it.imageFiles?.length) this.media.onUserItem(it, lazyLookup);
    }
    if (this.media.consumeDirty()) this.state.media = this.media.snapshot();
    const isLazy = opts.lazyImages === true;
    const overlay = isLazy ? null : this.materializeRefsOverlay(this.collectLazyRefsFromItems(slice), 32, 16 * 1024 * 1024);
    // The timeline's plan: `state.plan` catches up at the next flush.
    const state = structuredClone({ ...this.state, plan: this.timeline.plan });
    if (!isLazy && overlay) {
      state.media = this.projectMediaForLegacy(state.media, overlay);
    }
    // Enforce total snapshot byte budget so metadata/media can never exceed transport limits.
    const maxStateBytes = Math.floor(MAX_SNAPSHOT_BYTES * 0.6);
    let stateBytes = Buffer.byteLength(JSON.stringify(state));
    if (stateBytes > maxStateBytes && state.media.length > 0) {
      for (const m of state.media) delete m.aliases;
      stateBytes = Buffer.byteLength(JSON.stringify(state));
      while (stateBytes > maxStateBytes && state.media.length > 0) {
        const dropIdx = state.media.findIndex((m) => !m.autoTrigger);
        state.media.splice(dropIdx >= 0 ? dropIdx : 0, 1);
        stateBytes = Buffer.byteLength(JSON.stringify(state));
      }
    }
    const budget = Math.max(64 * 1024, MAX_SNAPSHOT_BYTES - stateBytes - 1024);
    const wireSlice = isLazy
      ? slice.map(toWire)
      : slice.map((it) => this.projectWireItemForLegacy(toWire(it), overlay!));
    const packed = packWireItems(wireSlice, budget, MAX_SNAPSHOT_RICH_TOOL_BYTES, MAX_SNAPSHOT_RICH_TOOL_TAIL);
    return { state, items: packed.items, hasOlder: packed.trimmed || slice.length < all.length };
  }

  /** Replace the whole timeline (new session, switch, resume). */
  private replaceTimeline(t: Timeline): void {
    this.plain.reset();
    this.resolvedLazy.clear();
    this.flush();
    const old = this.timeline;
    this.timeline = t;
    t.dirty.clear();
    t.planChanged = false;
    this.state.plan = t.plan;
    const lazyLookup = (ref: string) => t.lazyImages.get(ref)?.lazy;
    this.media.rebuildHistory(t.items, (id) => t.fullOutput.get(id), (it) => this.render.prepare(it), lazyLookup);
    this.media.consumeDirty();
    this.state.media = this.media.snapshot();
    this.dirtyState.clear();
    for (const s of this.sinks) s.snapshot();
    // Only unlink per-run image files positively written by this chat inside `imageDir`
    // (never unlink persistent image-cache files, user originals, or symlinks).
    const imageDir = this.opts.imageDir ? resolve(this.opts.imageDir) : null;
    const files = (it: Item) => (it.kind === "tool" || it.kind === "user" ? it.imageFiles ?? [] : []).map((f) => f.path);
    const keep = new Set([...t.items.flatMap(files), ...this.media.referencedPaths()]);
    for (const p of old.items.flatMap(files)) {
      if (!this.ownedImages.has(p) || isLazyImageRef(p) || keep.has(p)) continue;
      if (!imageDir || dirname(resolve(p)) !== imageDir) continue;
      try {
        const st = lstatSync(p);
        if (!st.isSymbolicLink() && st.isFile()) {
          unlinkSync(p);
          this.ownedImages.delete(p);
        }
      } catch {
        this.ownedImages.delete(p);
      }
    }
    if (this.plainEnabled) this.backfillPlain();
  }

  // ---------------------------------------------------------------- Plain-mode simplification

  private applyPlainSummary(itemId: string, summary: PlainSummary): void {
    const it = this.timeline.get(itemId);
    if (!it || it.kind !== "assistant") return;
    it.plain = this.plainSpace ? { ...summary, space: this.plainSpace } : summary;
    this.timeline.touch(it.id);
    this.schedule();
  }

  /** Preceding top-level user prompt text for context when simplifying an assistant reply. */
  private precedingUserPrompt(index: number): string | undefined {
    for (let i = index - 1; i >= 0; i--) {
      const it = this.timeline.items[i]!;
      if (it.parent) continue;
      if (it.kind === "user") {
        // Never borrow an earlier turn for a picture-only message or send
        // injected system notes, extension output or expanded skill content.
        if (it.skill || it.source === "extension" || it.source === "system" || it.source === "teammate") return;
        return it.text.trim() || undefined;
      }
    }
    return undefined;
  }

  /** True when an assistant item is play-by-play before more tool calls in its turn (plain.ts; the mod's rows.js folds the same ones). */
  private isIntermediateAssistant(index: number): boolean {
    return isIntermediateAssistant(this.timeline.items, index, { working: this.state.phase === "working" || this.state.phase === "compacting" });
  }

  /** At a run's end: its last words, when no answer came after them (an interrupted run), are its answer now. */
  private enqueueRunAnswer(): void {
    for (let i = this.timeline.items.length - 1; i >= 0; i--) {
      const it = this.timeline.items[i]!;
      if (it.parent) continue;
      if (it.kind === "user") return;
      if (it.kind === "assistant" && !it.streaming && it.text.trim()) { this.enqueuePlainAt(i, false); return; }
    }
  }

  private enqueuePlainAt(index: number, force = false, history = false): boolean {
    const it = this.timeline.items[index];
    if (!it || it.kind !== "assistant" || it.parent || it.streaming) return false;
    if (!it.text.trim() || it.error || ["aborted", "error", "length"].includes(it.stopReason ?? "")) return false;
    if (this.isIntermediateAssistant(index)) return false;
    return this.plain.enqueue({
      itemId: it.id,
      text: it.text,
      userPrompt: this.precedingUserPrompt(index),
      agent: this.adapter.id,
      space: this.plainSpace,
      force, history,
    });
  }

  /** Enqueues the newest settled final assistant replies when Plain mode turns on or history loads. */
  private backfillPlain(limit = 8): void {
    let queued = 0;
    for (let i = this.timeline.items.length - 1; i >= 0 && queued < limit; i--) {
      const it = this.timeline.items[i]!;
      if (it.kind !== "assistant" || it.parent || it.streaming || !it.text.trim()) continue;
      if (this.isIntermediateAssistant(i)) continue;
      queued++;
      this.enqueuePlainAt(i, false, true);
    }
  }

  setPlainMode(enabled: boolean, space?: string | null): { enabled: boolean } {
    const target = typeof space === "string" && validReplySpace(space) ? space : null;
    enabled = enabled && target !== null;
    const moved = this.plainSpace !== target;
    if (moved || (this.plainEnabled && !enabled)) {
      this.plain.reset();
      for (const it of this.timeline.items) {
        if (it.kind !== "assistant" || !it.plain) continue;
        delete it.plain;
        this.timeline.touch(it.id);
      }
      this.schedule();
    }
    this.plainSpace = target;
    this.plainEnabled = enabled;
    if (enabled) this.backfillPlain();
    return { enabled };
  }

  simplifyItem(itemId: string, space?: string | null, force = false): { queued: boolean } {
    if (!this.plainEnabled || !space || space !== this.plainSpace) return { queued: false };
    const idx = this.timeline.items.findIndex((x) => x.id === itemId);
    return { queued: idx >= 0 && this.enqueuePlainAt(idx, force, !force) };
  }

  private toast(level: "info" | "warning" | "error", text: string): void {
    for (const s of this.sinks) s.toast(level, text);
  }

  notice(level: NoticeItem["level"], text: string, source: NoticeItem["source"] = "host"): string {
    const n = this.timeline.addNotice(level, source, text);
    if (level === "error") this.urgent();
    this.schedule();
    return n.id;
  }

  // ---------------------------------------------------------------- agent lifecycle

  /** The adapter's view of this chat, bound to one start: events from an older process are dropped. */
  private hostFor(gen: number): AdapterHost {
    const chat = this;
    return {
      emit: (ev) => {
        if (gen === chat.generation) chat.onEvent(ev);
      },
      log: (msg) => chat.opts.log(msg),
      get running() {
        return chat.runActive;
      },
      get working() {
        return chat.state.phase === "working";
      },
    };
  }

  /**
   * Starts the agent on `sessionFile`, unless another live writer has it
   * (phase "conflict"). `agentGuard: false` skips the agent's own guard: after
   * a hand-off the holder is the chat's own TUI on its way out.
   */
  start(sessionFile: string | null = this.state.sessionFile, opts: { agentGuard?: boolean } = {}): void {
    const gen = ++this.generation;
    this.git.refresh();
    this.stopping = false;
    this.runActive = false;
    this.expectRun = 0;
    this.ready = new Promise((r) => (this.readyResolve = r));
    const conflict = sessionFile ? this.findConflict(sessionFile, opts.agentGuard !== false) : null;
    if (conflict) {
      this.enterConflict(sessionFile!, conflict);
      return;
    }
    this.lastSubstantiveActivityLog = [];
    this.set({ phase: "starting", error: null, sessionFile, conflict: null, activityText: null, activityLog: [] });
    void this.boot(gen, sessionFile);
  }

  // ---------------------------------------------------------------- one writer per session

  /** Another live chat's host holding the session lock. An older host of this same chat doesn't count. */
  private lockHolder(file: string): Conflict | null {
    const l = readLock(file);
    if (!l || !Number.isInteger(l.pid) || l.pid === process.pid || l.chat === this.opts.chat || !pidAlive(l.pid)) return null;
    return { chat: l.chat ?? null, terminal: l.terminal ?? null, pid: l.pid };
  }

  private findConflict(file: string, agentGuard: boolean): Conflict | null {
    const host = this.lockHolder(file);
    if (host) return host;
    if (!agentGuard) return null;
    const tui = this.opts.afterPid;
    if (tui && tui !== process.pid && file === this.opts.session && pidAlive(tui)) return { chat: null, terminal: null, pid: tui };
    // A live lock of this same chat is an older instance of it; its agent is not a stranger.
    const own = readLock(file);
    if (own && own.chat === this.opts.chat && own.pid !== process.pid && pidAlive(own.pid)) return null;
    const agent = this.adapter.sessionHolder?.(file);
    return agent ? { chat: null, terminal: null, pid: agent.pid } : null;
  }

  private enterConflict(file: string, c: Conflict, why?: string): void {
    for (const t of this.startupTimers) clearTimeout(t);
    this.releaseLock();
    if (file !== this.state.sessionFile && this.timeline.items.length) this.replaceTimeline(this.newTimeline());
    const again = this.state.phase === "conflict" && JSON.stringify(this.state.conflict) === JSON.stringify(c);
    this.lastSubstantiveActivityLog = [];
    this.set({ phase: "conflict", conflict: c, sessionFile: file, error: null, handoff: null, activityText: null, activityLog: [] });
    this.dropQueue();
    if (!again) this.notice("warning", `${why ? why + "\n" : ""}${this.conflictText(c)} ${this.conflictWayOut(c)}`);
    this.terminalState("idle");
    this.opts.onSessionFile?.(file);
    this.readyResolve?.();
  }

  private conflictText(c: Conflict): string {
    if (c.chat) return `This session is open in another chat${c.terminal ? ` (terminal ${c.terminal})` : ""}.`;
    return `This session is open in ${this.agent} outside a chat${c.pid ? ` (pid ${c.pid})` : ""}.`;
  }

  private conflictWayOut(c: Conflict): string {
    return c.chat ? "Go to that chat, or use take_over to move it here." : "Quit it there, then use resume.";
  }

  /** take_over: close the other chat's host (through its registry), then open the session here. */
  async takeOver(): Promise<void> {
    const file = this.state.sessionFile;
    if (this.state.phase !== "conflict" || !file) throw new Error("Nothing to take over: no other chat has this session.");
    const c = this.lockHolder(file) ?? this.state.conflict;
    if (c?.pid && pidAlive(c.pid)) {
      if (!c.chat) throw new Error(`${this.conflictText(c)} Quit it there, then use resume.`);
      await this.closeOtherChat(c);
    }
    this.set({ conflict: null });
    this.start(file);
    await this.whenReady(30_000);
    const phase = this.state.phase as Phase; // start() changed it
    if (phase === "conflict" && this.state.conflict) throw new Error(this.conflictText(this.state.conflict));
    if (phase === "error") throw new Error(this.state.error ?? `${this.agent} failed to start`);
  }

  private async closeOtherChat(c: Conflict): Promise<void> {
    const where = c.terminal ? `terminal ${c.terminal}` : c.chat;
    const reg = this.opts.stateDir && c.chat ? readRegistry(this.opts.stateDir, c.chat) : null;
    if (!reg?.port || reg.pid !== c.pid) throw new Error(`Can't reach the other chat (${where}). Close it there, then use resume.`);
    const client = await ChatClient.connect(reg.port, reg.token, "host", 5000);
    try {
      await client.req("shutdown", {}, 5000);
    } finally {
      client.close();
    }
    const t0 = Date.now();
    while (pidAlive(c.pid!)) {
      if (Date.now() - t0 > 15_000) throw new Error(`The other chat (${where}) did not close. Close it there, then use resume.`);
      await new Promise((r) => setTimeout(r, 100));
    }
    this.opts.log(`took the session over from chat ${c.chat} (pid ${c.pid})`);
  }

  private stalledPrefixes(): string[] {
    return ["An extension is waiting", `${this.agent} did not answer`];
  }

  private bootedAt = Date.now();

  private async boot(gen: number, sessionFile: string | null): Promise<void> {
    for (const t of this.startupTimers) clearTimeout(t);
    this.startupTimers = [
      setTimeout(() => {
        if (gen !== this.generation || this.state.phase !== "starting") return;
        const d = this.dialogs[0];
        if (d) {
          const msg = `An extension is waiting for input during startup, which ${this.agent} RPC can't deliver: "${d.title}". Disable that extension or answer it in the TUI${d.timeoutAt ? ` (${this.agent} will resolve it itself when its timeout runs out)` : ""}.`;
          this.set({ error: msg });
          this.notice("warning", msg);
        } else {
          this.notice("warning", `${this.agent} is taking a long time to start.`);
        }
      }, STARTUP_DIALOG_HINT_MS),
      setTimeout(() => {
        if (gen !== this.generation || this.state.phase !== "starting") return;
        if (this.dialogs.length) return; // the hint already explains it; keep waiting
        const msg = `${this.agent} did not answer within 45 s of starting.`;
        this.set({ error: msg });
        this.notice("error", msg);
      }, STARTUP_TIMEOUT_MS),
    ];
    let info: Awaited<ReturnType<ProviderAdapter["start"]>>;
    try {
      info = await this.adapter.start(sessionFile, this.hostFor(gen));
    } catch (e) {
      if (gen !== this.generation) return;
      if (e instanceof AgentError && e.sessionBusy && sessionFile) {
        // The agent's own guard refused a second writer (Codex "active writer").
        // Taking over a TUI that just quit (Continue as chat): its agent may hold
        // the session a while longer (Codex's daemon: up to a minute), so try again.
        if (this.opts.afterPid && sessionFile === this.opts.session && Date.now() - this.bootedAt < 90_000) {
          await this.stopAgent();
          this.opts.log(`session busy after the TUI quit: trying again in 5 s`);
          setTimeout(() => { if (gen === this.generation) this.start(sessionFile); }, 5000).unref();
          return;
        }
        await this.stopAgent();
        this.enterConflict(sessionFile, this.lockHolder(sessionFile) ?? { chat: null, terminal: null, pid: null }, errText(e));
        return;
      }
      if (this.adapter.alive) this.fatal(`${this.agent} failed to start: ${errText(e)}`);
      return;
    }
    if (gen !== this.generation) return;
    for (const t of this.startupTimers) clearTimeout(t);
    if (this.stalledPrefixes().some((p) => this.state.error?.startsWith(p))) this.set({ error: null });
    // A startup dialog with a timeout: the agent resolved it itself, which is how it got past startup.
    for (const d of this.dialogs.filter((d) => d.timeoutAt !== undefined)) this.removeDialog(d.id);
    this.refreshCommands();
    this.refreshStats();
    // Stay "starting" until the history is in, so a send can't race the timeline swap.
    if (sessionFile !== null || info.hasHistory) {
      try {
        const events = await this.adapter.history();
        if (gen !== this.generation) return;
        this.loadHistory(events);
      } catch (e) {
        this.notice("warning", `Could not load the session history: ${errText(e)}`);
      }
    }
    if (info.streaming && !this.runActive) {
      this.runActive = true;
      this.adapter.watchRun?.();
    }
    if (this.state.phase === "starting") this.set({ phase: this.runActive || info.streaming ? "working" : "idle" });
    this.readyResolve?.();
  }

  /** Terminal address used to scope caller provenance (`OriginStore`). */
  private originTerminal(): string | undefined {
    return this.opts.view ?? this.opts.terminal ?? undefined;
  }

  /** Enriches a `user_message` event with system-envelope classification, task metadata, skills, and caller provenance. */
  private enrichUserEvent(ev: EventOf<"user_message">, live: boolean): EventOf<"user_message"> {
    if (!ev.from && ev.source !== "teammate" && (ev.source === "system" || isSystemEnvelope(ev.text))) {
      const taskNotification = ev.taskNotification ?? parseTaskNotificationMeta(ev.text, { ts: ev.ts }) ?? undefined;
      return {
        ...ev,
        source: "system",
        ...(taskNotification ? { taskNotification } : {}),
      };
    }
    const base = { ...ev, ...this.withSkill(ev.text, ev.skill) };
    let via = cleanVia(ev.via);
    if (!via && !ev.from && ev.source !== "teammate") {
      via = this.origins.lookup(ev.text, { terminal: this.originTerminal(), ts: ev.ts, live });
      if (!via && live && ev.source === "external" && this.opts.view) via = "terminal";
    }
    return via ? { ...base, via } : base;
  }

  /** History's user messages with their skills, system envelopes, and caller origins applied, as live ones are. */
  private historyWithSkills(events: NormalizedEvent[]): NormalizedEvent[] {
    return events.map((ev) => (ev.type === "user_message" ? this.enrichUserEvent(ev, false) : ev));
  }

  private loadHistory(events: NormalizedEvent[]): void {
    const t = this.newTimeline();
    t.load(this.historyWithSkills(events));
    this.quickStore.restore(this.state.sessionFile, t.items);
    // Keep what arrived during startup (extension notices) after the history.
    const keep = this.timeline.items.filter((i) => i.kind === "notice");
    for (const it of keep) {
      t.items.push(it);
      t.byId.set(it.id, it);
    }
    this.replaceTimeline(t);
  }

  private setLock(file: string | null): void {
    if (file === this.lockedFile) return;
    if (this.lockedFile) releaseLock(this.lockedFile);
    this.lockedFile = null;
    // A terminal view only observes the attached TUI's session; never take a writer lock
    // (which would make Pi's herdr-chat-lock extension treat its own viewer as a conflicting writer).
    if (file && !this.opts.view) {
      this.lockedFile = file;
      const other = takeLock(file, { pid: process.pid, chat: this.opts.chat, terminal: this.opts.terminal, startedAt: Date.now() });
      if (other) this.notice("warning", `This session is also open in another chat (pid ${other.pid}${other.terminal ? `, terminal ${other.terminal}` : ""}). Two writers can corrupt it.`);
    }
    this.opts.onSessionFile?.(file);
  }

  releaseLock(): void {
    if (this.lockedFile) releaseLock(this.lockedFile);
    this.lockedFile = null;
  }

  private fatal(msg: string): void {
    this.set({ phase: "error", error: msg });
    this.notice("error", msg);
  }

  private onExit(ev: EventOf<"exited">): void {
    for (const t of this.startupTimers) clearTimeout(t);
    this.clearDialogs(false);
    const wasStarting = this.state.phase === "starting";
    this.runActive = false;
    this.expectRun = 0;
    this.timeline.autonomous = false;
    this.timeline.closeOpen("exited", this.agent);
    this.releaseLock();
    this.readyResolve?.();
    if (this.stopping) {
      this.schedule();
      return;
    }
    const why = ev.spawnError
      ? `Could not start ${this.agent} (${ev.command ?? this.adapter.id}): ${ev.spawnError}`
      : `${this.agent} ${wasStarting ? "failed to start" : "exited"} (${ev.signal ? `signal ${ev.signal}` : `code ${ev.code}`})`;
    const tail = stripAnsi(ev.stderrTail).trim().split("\n").filter(Boolean).slice(-3).join("\n");
    const msg = tail ? `${why}: ${tail}` : why;
    this.opts.log(msg);
    const settledLog = this.resolveSettledActivity();
    this.set({
      phase: wasStarting || ev.spawnError ? "error" : "exited",
      error: msg,
      activityText: null,
      ...(settledLog !== this.state.activityLog ? { activityLog: settledLog } : {}),
    });
    this.dropQueue();
    this.onTerminalState("error", why);
    this.notice("error", `${msg}\nSend a message or use /reload to restart ${this.agent} on this session.`);
  }

  async stopAgent(): Promise<void> {
    if (!this.adapter.alive) return;
    this.stopping = true;
    this.generation++;
    await this.adapter.dispose();
    this.runActive = false;
    this.expectRun = 0;
    this.clearDialogs(false);
    this.timeline.closeOpen("aborted", this.agent);
    this.releaseLock();
    this.dropQueue();
  }

  /** Synchronous last resort (process exit handlers). */
  killAgent(): void {
    this.adapter.kill();
  }

  /** Waits until the agent answered (or exited). */
  whenReady(timeoutMs = 60_000): Promise<void> {
    let timer: NodeJS.Timeout | null = null;
    return Promise.race([
      this.ready,
      new Promise<void>((r) => {
        timer = setTimeout(r, timeoutMs);
        timer.unref();
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  // ---------------------------------------------------------------- events

  private onEvent(ev: NormalizedEvent): void {
    switch (ev.type) {
      case "heartbeat":
        this.activity++;
        return;
      case "run_started":
        this.onRunStart();
        return;
      case "run_settled":
        this.settle(ev.aborted);
        return;
      case "run_cause":
        this.setCause(ev.text);
        return;
      case "turn_end":
        this.refreshStats();
        return;
      case "queue_changed":
        this.agentQueue = ev;
        this.publishQueue();
        if (!this.busy && !this.agentQueue.steering.length && this.held.length) this.drainHeld();
        return;
      case "user_message":
        if (ev.source || ev.parent) {
          const enriched = this.enrichUserEvent(ev, true);
          this.timeline.apply({ ...enriched, source: enriched.source ?? "extension" });
          this.schedule();
        } else this.onUserEcho(ev);
        return;
      case "send_failed":
        this.onSendFailed(ev.clientId, ev.reason);
        return;
      case "compaction":
        this.onCompaction(ev);
        return;
      case "retry":
        this.onRetry(ev);
        return;
      case "notice": {
        if (ev.once === "run") {
          const key = `${ev.source}:${ev.level}`;
          if (this.onceRun.get(key) === this.runSeq) return;
          this.onceRun.set(key, this.runSeq);
        }
        this.notice(ev.level, ev.text, ev.source);
        return;
      }
      case "ask":
        this.onAsk(ev.ask);
        return;
      case "ask_closed":
        this.removeDialog(ev.id);
        return;
      case "toast":
        this.toast(ev.level, ev.text);
        return;
      case "mod_ui":
        this.set({ modUi: prepareModUi(ev.ui, { svgDir: this.opts.imageDir ?? null, log: (m) => this.opts.log(m) }) });
        return;
      case "status":
        if (ev.text !== null) this.statusMap.set(ev.key, toSpans(ev.text.replace(/\n/g, " ")));
        else this.statusMap.delete(ev.key);
        this.set({ statuses: [...this.statusMap].map(([k, spans]) => ({ key: k, spans })) });
        return;
      case "widget":
        if (ev.lines) this.widgetMap.set(ev.key, { placement: ev.placement, lines: toSpanLines(ev.lines.slice(0, 200)) });
        else this.widgetMap.delete(ev.key);
        this.set({ widgets: [...this.widgetMap].map(([k, w]) => ({ key: k, ...w })) });
        return;
      case "title":
        this.set({ title: ev.text ? stripAnsi(ev.text) : null });
        return;
      case "editor_text":
        this.set({ editorText: ev.text });
        return;
      case "quota_warning":
        this.set({ quotaWarning: ev.warning });
        return;
      case "activity_text": {
        let shown = ev.text;
        if (ev.text) {
          this.pushActivity(ev.text, "status");
          if (this.state.activityText) {
            const cur = this.state.activityText.trim();
            const curBody = stripStepPrefix(activityStem(cur));
            const nextBody = stripStepPrefix(activityStem(ev.text));
            const nextHasEllipsis = TRAILING_DOTS_RE.test(stripTrailingElapsed(ev.text));
            const curEl = activityElapsed(cur);
            const nextEl = activityElapsed(ev.text);
            const timerReset = Boolean(curEl && nextEl && curEl.seconds - nextEl.seconds >= 2);
            if (!timerReset && curBody && nextBody && matchesThinkingSegment(nextBody, curBody, nextHasEllipsis)) {
              const prefix = LEADING_STEP_PREFIX_RE.exec(cur)?.[0] ?? "";
              shown = nextEl && (!curEl || nextEl.seconds >= curEl.seconds)
                ? `${prefix}${curBody} · ${nextEl.label}`
                : this.state.activityText;
            }
          }
        }
        this.set({ activityText: shown });
        return;
      }
      case "activity_entry":
        this.pushActivity(ev.text, ev.kind ?? "status");
        return;
      case "session": {
        const patch: Partial<ChatState> = {};
        if (ev.id !== undefined && ev.id !== this.sessionId) {
          this.beforePersistent = null;
          this.sessionId = ev.id;
        }
        if (ev.name !== undefined) patch.sessionName = ev.name;
        if (ev.file !== undefined) patch.sessionFile = ev.file;
        this.set(patch);
        if (ev.file !== undefined) this.setLock(ev.file);
        // The agent moved to another session by itself (the terminal view: /clear or /resume typed in its TUI).
        if (ev.reload) void this.afterSessionChange(true);
        return;
      }
      case "model":
        if (ev.model.id !== this.state.model?.id) {
          this.beforePersistent = null;
          if (this.state.thinking === "persistent") this.set({ thinking: null });
        }
        this.set({ model: ev.model });
        return;
      case "thinking":
        if (ev.level !== "persistent") this.beforePersistent = ev.level;
        this.set({ thinking: ev.level });
        return;
      case "permission_mode":
        this.set({ permissionMode: ev.mode });
        return;
      case "capabilities":
        this.set({ capabilities: { ...this.state.capabilities, ...ev.capabilities } });
        this.set({ commands: this.menu() });
        return;
      case "version":
        this.set({ agentVersion: ev.version });
        this.opts.onVersion?.(ev.version);
        return;
      case "limits":
        this.opts.onLimits?.(ev.limits);
        return;
      case "background":
        this.set({ background: ev.background });
        return;
      case "swarm":
        this.set({ swarm: ev.swarm });
        return;
      case "artifacts":
        this.set({ artifacts: ev.artifacts });
        return;
      case "btw":
        this.set({ btw: this.enrichBtwState(ev.btw) });
        this.urgent();
        return;
      case "exited":
        if (this.state.background || this.state.swarm || this.state.artifacts.length) this.set({ background: null, swarm: null, artifacts: [] });
        this.onExit(ev);
        return;
    }
    if (this.timeline.apply(ev)) {
      if (ev.type === "assistant_end" && ev.stopReason === "error") this.lastRunError = ev.error ?? "error";
      if (ev.type === "assistant_end" && this.plainEnabled && ev.stopReason !== "toolUse") {
        for (let i = this.timeline.items.length - 1; i >= 0; i--) {
          const it = this.timeline.items[i]!;
          if (it.kind === "assistant" && !it.parent && !it.streaming) {
            this.enqueuePlainAt(i, false);
            break;
          }
          if (it.kind === "user" && !it.parent) break;
        }
      }
      if (ev.type === "assistant_block_end" && ev.kind === "thinking" && !ev.parent) {
        let thought = typeof ev.text === "string" ? ev.text : "";
        if (!thought.trim()) {
          for (let i = this.timeline.items.length - 1; i >= 0; i--) {
            const it = this.timeline.items[i]!;
            if (it.kind === "thinking" && !it.parent) {
              thought = it.text;
              break;
            }
          }
        }
        if (thought.trim()) this.backfillActivityThinking(thought);
      }
      if (ev.type === "tool_started" || ev.type === "tool_call") {
        const tid = this.timeline.toolsByCall.get(ev.callId);
        const it = tid ? this.timeline.get(tid) : undefined;
        if (it && it.kind === "tool") {
          this.media.noteToolStarted(it);
          if (ev.type === "tool_started") this.pushActivity(it.title || it.name, "tool");
        }
      }
      if (ev.type === "tool_ended") {
        const tid = this.timeline.toolsByCall.get(ev.callId);
        const it = tid ? this.timeline.get(tid) : undefined;
        if (it && it.kind === "tool") {
          const added = this.media.onToolEnded(it, this.timeline.fullOutput.get(it.id) ?? it.output, {
            live: true,
            lazyLookup: (ref) => this.timeline.lazyImages.get(ref)?.lazy,
          });
          if (added.length) this.timeline.touch(it.id);
        }
      }
      this.schedule();
      if (ev.type === "tool_ended" && !this.busy && this.held.length && !this.adapter.bangActive?.()) {
        queueMicrotask(() => this.drainHeld());
      }
    }
  }

  /** Appends a live activity/status or tool line to the current run's scrollback history, collapsing progressive streaming prefixes and timer ticks. */
  private pushActivity(raw: string | null | undefined, kind: "status" | "tool" = "status"): void {
    if (this.adapter.id === "claude") return;
    const next = mergeActivityLog(this.state.activityLog, raw, kind);
    if (next) this.set({ activityLog: next });
  }

  /** Remembers the current run's substantive activity log before clearing it for a new turn. */
  private stashSubstantiveActivity(): void {
    const settled = settleActivityLog(this.state.activityLog);
    if (settled.length) this.lastSubstantiveActivityLog = settled;
  }

  /** Settles the current run's activity log, preserving the previous turn's substantive log if this turn produced none. */
  private resolveSettledActivity(): ActivityEntry[] {
    const settled = settleActivityLog(this.state.activityLog);
    if (settled.length) {
      this.lastSubstantiveActivityLog = settled;
      return settled;
    }
    return this.lastSubstantiveActivityLog.length ? this.lastSubstantiveActivityLog : settled;
  }

  /** Upgrades truncated live thinking entries in `activityLog` (and `activityText`) once the full thought lands. */
  private backfillActivityThinking(text: string): void {
    if (this.adapter.id === "claude" || this.adapter.id === "codex") return;
    const nextLog = backfillActivityThinking(this.state.activityLog, text);
    const curText = this.state.activityText;
    const nextTextEntry = curText ? backfillActivityThinking([{ text: curText, ts: 0, kind: "status" }], text) : null;
    const patch: Partial<ChatState> = {};
    if (nextLog) patch.activityLog = nextLog;
    if (nextTextEntry?.[0]) patch.activityText = nextTextEntry[0].text;
    if (patch.activityLog || patch.activityText !== undefined) this.set(patch);
  }

  /** The lanes: the agent's queue, then the follow-ups the host holds, with each one's id, sender and whether it can be taken back. */
  private publishQueue(): void {
    const ev = this.agentQueue;
    const steering = ev.steering;
    const followUp = [...ev.followUp, ...this.held.map((h) => withAudioNames(h.text, h.audio))];
    if (!steering.length && !followUp.length) {
      this.set({ queue: { steering: [], followUp: [] } });
      return;
    }
    const steeringIds = steering.map((_, i) => ev.steeringIds?.[i] ?? null);
    const followUpIds = [...ev.followUp.map((_, i) => ev.followUpIds?.[i] ?? null), ...this.held.map((h) => h.id)];
    const fromOf = (id: string | null): string | null => (id && (this.unconfirmed.get(id)?.from ?? this.held.find((h) => h.id === id)?.from)) || null;
    const steeringRemovable = steeringIds.map((id) => this.removable(id));
    const followUpRemovable = followUpIds.map((id) => this.removable(id));
    const steeringSendNow = steering.length > 0 && this.adapter.alive && Boolean(this.adapter.sendQueuedNow) && (this.adapter.canSendQueuedNow?.() ?? true);
    const followUpKinds: QueueKind[] = [...ev.followUp.map(() => "message" as const), ...this.held.map((h) => h.kind ?? "message")];
    const hasForkableRow =
      steeringRemovable.some(Boolean) ||
      followUpRemovable.some((ok, i) => ok && followUpKinds[i] === "message");
    const forkable = hasForkableRow && this.adapter.alive && Boolean(this.adapter.planForkToTab) && (this.adapter.canForkQueued?.() ?? true);
    const q: Queue = {
      steering, followUp, steeringIds, followUpIds,
      steeringRemovable, followUpRemovable,
      ...(steeringSendNow ? { steeringSendNow: true } : {}),
      ...(forkable ? { forkable: true, forkNative: this.adapter.nativeForkToTab !== false } : {}),
    };
    const steeringFrom = steeringIds.map(fromOf);
    const followUpFrom = followUpIds.map(fromOf);
    if ([...steeringFrom, ...followUpFrom].some(Boolean)) Object.assign(q, { steeringFrom, followUpFrom });
    if (followUpKinds.some((k) => k !== "message")) q.followUpKinds = followUpKinds;
    const steeringReplies = steeringIds.map((id) => this.quick.get(id));
    if (steeringReplies.some(Boolean)) q.steeringReplies = steeringReplies;
    this.set({ queue: q });
  }

  /** The host can take this queued message back now: one it holds, or the agent's where the agent allows it. */
  private removable(id: string | null): boolean {
    if (!id) return false;
    if (this.held.some((h) => h.id === id)) return true;
    return this.unconfirmed.has(id) && this.adapter.alive && (this.adapter.canRemoveQueued?.(id) ?? false);
  }

  /** The agent's queue is gone (it exited, or another writer has the session); held follow-ups go back to the composer. */
  private dropQueue(): void {
    this.quick.settle();
    this.agentQueue = NO_QUEUE;
    this.returnHeld();
    this.publishQueue();
  }

  /** The held follow-ups go back to the composer, unsent: the run was stopped or failed, or the agent went away. */
  private returnHeld(): void {
    if (!this.held.length) return;
    const texts = this.held.filter((h) => h.kind !== "tab").map((h) => h.text);
    this.held = [];
    if (texts.length) this.set({ editorText: [this.state.editorText, ...texts].filter(Boolean).join("\n\n") });
    this.publishQueue();
  }

  /** Idle with follow-ups held: send the next one as a prompt, or open a queued new-tab run. One per run; the next waits for this one's run to settle. */
  private drainHeld(): void {
    if (
      this.busy
      || this.heldSending
      || !this.held.length
      || !this.adapter.alive
      || this.dialogs.length > 0
      || this.agentQueue.steering.length > 0
      || this.adapter.bangActive?.()
    ) return;
    // Until `send` answers (it may wait for images before the phase says working), no second one goes.
    this.heldSending = true;
    const h = this.held.shift()!;
    this.publishQueue();
    if (h.kind === "tab" && h.tab) {
      for (const s of this.sinks) {
        s.runTab?.({
          id: h.id,
          commands: h.tab.commands,
          space: h.tab.space ?? null,
          folder: h.tab.folder ?? null,
          ...(h.ownerCid ? { ownerCid: h.ownerCid } : {}),
        });
      }
      this.heldSending = false;
      this.drainHeld();
      return;
    }
    let returned = false;
    const giveBack = () => {
      if (returned) return;
      returned = true;
      this.set({ editorText: [this.state.editorText, h.text].filter(Boolean).join("\n\n") });
    };
    this.send(
      {
        text: h.text,
        images: h.images,
        audio: h.audio,
        mode: "auto",
        source: "queued",
        from: h.from,
        ...(h.via ? { via: h.via } : {}),
        ...(h.echo === false ? { echo: false } : {}),
        ...(h.noBang ? { noBang: true } : {}),
      },
      { onRejected: giveBack },
    )
      .catch((e) => {
        if (!returned) this.notice("error", `Could not send the follow-up: ${errText(e)}`);
        giveBack();
      })
      .finally(() => {
        this.heldSending = false;
        this.drainHeld(); // its run may have settled already (unless a bang run is still active)
      });
  }

  private onCompaction(ev: EventOf<"compaction">): void {
    if (ev.phase === "start") {
      this.compactionNotice = this.timeline.addNotice("info", "compaction", ev.reason === "overflow" ? "Context overflow: compacting the conversation…" : "Compacting the conversation…").id;
      this.set({ phase: "compacting" });
      this.schedule();
      return;
    }
    const text = ev.outcome === "done"
      ? ev.tokensBefore === undefined
        ? "Compacted the conversation."
        : `Compacted the conversation: ${Math.round(ev.tokensBefore / 1000)}k → ${Math.round((ev.tokensAfter ?? 0) / 1000)}k tokens.`
      : ev.outcome === "aborted"
        ? "Compaction cancelled."
        : `Compaction failed: ${ev.error ?? "unknown error"}`;
    const level = ev.outcome === "failed" ? "error" : "info";
    if (this.compactionNotice) this.timeline.updateNotice(this.compactionNotice, { text, level });
    else this.timeline.addNotice(level, "compaction", text);
    this.compactionNotice = null;
    this.set({ phase: this.runActive ? "working" : "idle" });
    this.refreshStats();
    if (!this.runActive && this.held.length) this.drainHeld();
    else if (!this.runActive) this.terminalState("idle");
  }

  private onRetry(ev: EventOf<"retry">): void {
    if (ev.phase === "start") {
      const text = `Retrying (attempt ${ev.attempt}/${ev.maxAttempts ?? "?"}) in ${Math.round(ev.delayMs / 100) / 10} s: ${ev.error}`;
      if (this.retryNotice) this.timeline.updateNotice(this.retryNotice, { text, level: "warning" });
      else this.retryNotice = this.timeline.addNotice("warning", "retry", text).id;
      this.schedule();
      return;
    }
    const text = ev.success ? `Retry succeeded (attempt ${ev.attempt ?? "?"}).` : `Retry failed: ${ev.error ?? "error"}`;
    if (this.retryNotice) this.timeline.updateNotice(this.retryNotice, { text, level: ev.success ? "info" : "error" });
    else this.timeline.addNotice(ev.success ? "info" : "error", "retry", text);
    this.retryNotice = null;
    this.schedule();
  }

  private onRunStart(): void {
    if (this.runActive) return; // a nested low-level run (retry, follow-up) in the same session-level run
    this.runActive = true;
    this.runAborted = false;
    this.runSeq++;
    this.lastRunError = null;
    this.clearCommandHint();
    const activeSwarm = Boolean(this.adapter.id === "antigravity" && this.state.swarm && !this.state.swarm.done);
    if (this.expectRun > 0) {
      this.expectRun--;
      this.timeline.autonomous = false;
      this.autonomousNotice = null;
      this.stashSubstantiveActivity();
      this.set({ phase: "working", quotaWarning: null, activityLog: [] });
    } else if (activeSwarm) {
      // Swarm wakeups (workers posting to the board) are continuations of the live swarm,
      // not standalone autonomous runs: keep the live activity feed intact and avoid bogus notices.
      this.timeline.autonomous = false;
      this.autonomousNotice = null;
      this.set({ phase: "working", quotaWarning: null });
    } else {
      this.timeline.autonomous = true;
      this.autonomousCause = null;
      this.autonomousNotice = this.timeline.addNotice("info", "host", `${this.agent} started a run on its own.`).id;
      this.stashSubstantiveActivity();
      this.set({ phase: "working", quotaWarning: null, activityLog: [] });
    }
    this.terminalState("working");
  }

  private setCause(text: string): void {
    if (!this.autonomousNotice || this.autonomousCause) return;
    this.autonomousCause = text;
    this.timeline.updateNotice(this.autonomousNotice, { text });
  }

  /** A user message's skill: the adapter's, else the one its text starts with (by the chat's skill commands). */
  private withSkill(text: string, skill?: SkillRef): { text: string; skill?: SkillRef } {
    if (skill) return { text, skill };
    return splitSkill(text, this.state.commands.filter((c) => c.source === "skill").map((c) => c.name)) ?? { text };
  }

  /** The echo of a message: confirms (and enriches) the item `send` showed, adds a queued one's, or adds one from elsewhere. */
  private onUserEcho(ev: EventOf<"user_message">): void {
    const p = ev.clientId ? this.unconfirmed.get(ev.clientId) : undefined;
    if (p) this.unconfirmed.delete(ev.clientId!);
    const shown = p?.item ? this.timeline.get(p.item) : undefined;
    if (!p && !ev.from && isSystemEnvelope(ev.text)) {
      const enriched = this.enrichUserEvent(ev, true);
      this.timeline.addUser(enriched.text, ev.images, "system", undefined, ev.ts ?? Date.now(), ev.imageBlocks ?? [], undefined, {
        ...(enriched.taskNotification ? { taskNotification: enriched.taskNotification } : {}),
      });
      if (this.adapter.unsentMessageCause) this.setCause(this.adapter.unsentMessageCause);
      this.schedule();
      return;
    }
    const { text, skill } = this.withSkill(ev.text, ev.skill);
    const via = cleanVia(p?.via ?? ev.via);
    if (shown?.kind === "user") this.timeline.confirmUser(shown, text, ev.imageBlocks ?? [], ev.ts, skill);
    else {
      const item = this.timeline.addUser(text, ev.images, p ? p.source : "extension", p?.from, ev.ts ?? Date.now(), ev.imageBlocks ?? [], skill, via ? { via } : undefined);
      // Its quick reply moves from the queue's row to under the message.
      const quick = this.quick.get(ev.clientId);
      if (quick) {
        item.quickReply = quick;
        this.quickItems.set(ev.clientId!, item.id);
        this.quickStore.save(this.state.sessionFile, text, quick);
      }
    }
    if (p?.from) this.setCause(`Started by a message from ${p.from}.`);
    else if (!p && this.adapter.unsentMessageCause) this.setCause(this.adapter.unsentMessageCause);
    this.schedule();
  }

  /** Roll back an unconfirmed optimistic send that the TUI silently dropped after `prompt()` returned `"started"`. */
  private onSendFailed(clientId: string, reason: string): void {
    const p = this.unconfirmed.get(clientId);
    if (!p) return;
    this.unconfirmed.delete(clientId);
    if (p.item && this.timeline.remove(p.item)) this.schedule();
    if (p.counted && this.expectRun > 0 && !this.runActive) {
      this.expectRun--;
      if (this.expectRun === 0 && this.state.phase === "working") {
        const restoredLog = this.resolveSettledActivity();
        this.set({
          phase: "idle",
          activityText: null,
          ...(restoredLog !== this.state.activityLog ? { activityLog: restoredLog } : {}),
        });
        this.terminalState("idle");
      }
    }
    this.toast("error", reason);
    this.notice("error", `${this.agent} rejected the message: ${reason}`);
    for (const s of this.sinks) {
      s.sendRejected?.({ ...(p.clientSendId ? { clientSendId: p.clientSendId } : {}), text: p.text, images: p.images, reason });
    }
  }

  // ---------------------------------------------------------------- quick replies (quick-reply.ts)

  /** The agent's own answer beside its turn, where it gives one; else one written from what the chat shows. */
  private quickAnswer(m: QuickMessage, signal: AbortSignal, onText: (text: string) => void): Promise<string | null> {
    const question = quickQuestion(m.text, m.images);
    const own = this.adapter.quickReply?.({ id: m.id, question });
    if (own) return own;
    const ctx = this.adapter.btwContext?.();
    if (!ctx) return Promise.resolve(null);
    return digestReply(ctx, quickDigest(this.timeline.items, this.timeline.plan), question, {
      signal, onText, log: this.opts.log, ...(this.opts.quickRunner ? { runner: this.opts.quickRunner } : {}),
    });
  }

  /** Under the message once the agent has it, else in its row of the queue. */
  private showQuickReply(id: string, reply: QuickReply | null): void {
    const itemId = this.quickItems.get(id);
    if (!itemId) return this.publishQueue();
    const it = this.timeline.get(itemId);
    if (it?.kind !== "user") return;
    if (reply) it.quickReply = reply;
    else delete it.quickReply;
    if (reply) this.quickStore.save(this.state.sessionFile, it.text, reply);
    this.timeline.touch(itemId);
    this.schedule();
  }

  private settle(aborted: boolean): void {
    const wasRun = this.runActive || this.state.phase === "working";
    this.quick.settle();
    this.quickItems.clear();
    // A dialog opened inside this run can't outlive it (an aborted hook); cancel it.
    for (const [id, run] of [...this.dialogRun]) {
      if (run === this.runSeq) {
        this.adapter.answer(id, { cancelled: true });
        this.removeDialog(id);
      }
    }
    this.runActive = false;
    this.expectRun = 0;
    this.timeline.autonomous = false;
    this.autonomousNotice = null;
    const stopped = aborted || this.runAborted;
    this.timeline.closeOpen(stopped ? "aborted" : "settled", this.agent);
    const settledLog = this.resolveSettledActivity();
    const logChanged = settledLog !== this.state.activityLog;
    if (this.state.phase === "working" || this.state.phase === "starting") {
      this.set({ phase: "idle", activityText: null, ...(logChanged ? { activityLog: settledLog } : {}) });
    } else if (this.state.activityText !== null || logChanged) {
      this.set({ activityText: null, ...(logChanged ? { activityLog: settledLog } : {}) });
    }
    if (this.plainEnabled && wasRun) this.enqueueRunAnswer();
    this.clearCommandHint();
    this.refreshStats();
    this.git.refresh(); // a repo the run made, or a switch the watcher missed
    this.schedule();
    // Stopped (from elsewhere: our own abort took them already) or failed: the follow-ups wait in the composer.
    if (stopped || this.lastRunError) this.returnHeld();
    // The next follow-up continues the work: no "done" in between (unless only tab runs drained and no new turn started).
    if (this.held.length && this.adapter.alive) {
      this.drainHeld();
      if (this.busy || this.heldSending || this.held.length || this.adapter.bangActive?.()) return;
    }
    if (wasRun) this.terminalState(stopped ? "idle" : this.lastRunError ? "error" : "done", this.lastRunError ?? undefined);
  }

  // ---------------------------------------------------------------- dialogs (asks)

  private onAsk(ask: Ask): void {
    const id = ask.id;
    const title = stripAnsi(ask.title) || `${this.agent} asks`;
    let d: Dialog;
    switch (ask.kind) {
      case "permission": {
        let tool: PermissionDialog["tool"];
        if (ask.tool) {
          const p = presentTool(this.adapter.tools, ask.tool.name, ask.tool.args, this.opts.cwd);
          // An edit to approve shows its change, highlighted like an edit card's.
          const detail = p.detail.type === "edit" && p.detail.diff ? { ...p.detail, ...diffLinesOf(p.detail.diff, p.detail.path) } : p.detail;
          tool = { name: ask.tool.name, title: p.title, detail, ...(ask.tool.args !== undefined ? { args: prettyArgs(ask.tool.args) } : {}) };
        }
        d = {
          id, method: "permission", title, ...(ask.message !== undefined ? { message: stripAnsi(ask.message) } : {}),
          ...(tool ? { tool } : {}), choices: ask.choices.map((c) => ({ ...c, label: stripAnsi(c.label) })),
        };
        break;
      }
      case "questions":
        d = { id, method: "questions", title, questions: ask.questions, ...(ask.nonBlocking ? { nonBlocking: true } : {}) };
        break;
      case "artifact":
        d = { id, method: "artifact", title, artifacts: ask.artifacts };
        break;
      default: {
        const x: ExtensionDialog = { id, method: ask.kind, title };
        if (typeof ask.message === "string") x.message = stripAnsi(ask.message);
        if (Array.isArray(ask.options)) x.options = ask.options.map((o) => stripAnsi(o));
        if (typeof ask.placeholder === "string") x.placeholder = ask.placeholder;
        if (typeof ask.prefill === "string") x.prefill = ask.prefill;
        d = x;
      }
    }
    if (ask.timeoutAt !== undefined) {
      d.timeoutAt = ask.timeoutAt;
      // The agent resolves it itself at the timeout; drop it then.
      this.dialogTimers.set(id, setTimeout(() => this.removeDialog(id), Math.max(0, ask.timeoutAt - Date.now())));
    }
    const nonBlocking = d.method === "questions" && d.nonBlocking;
    const background = this.dialogs.findIndex(x => x.method === "questions" && x.nonBlocking);
    if (!nonBlocking && background >= 0) this.dialogs.splice(background, 0, d);
    else this.dialogs.push(d);
    if (this.runActive && !nonBlocking) this.dialogRun.set(id, this.runSeq);
    this.clearCommandHint();
    this.syncDialogs();
  }

  private syncDialogs(): void {
    this.set({ dialog: this.dialogs[0] ?? null, dialogsPending: this.dialogs.length });
    this.publishQueue();
    const d = this.dialogs.find(x => !(x.method === "questions" && x.nonBlocking));
    if (d) this.terminalState("blocked", d.title);
    else this.terminalState(this.runActive || this.state.phase === "working" || this.state.phase === "compacting" ? "working" : "idle");
  }

  private removeDialog(id: string): boolean {
    const i = this.dialogs.findIndex((d) => d.id === id);
    const t = this.dialogTimers.get(id);
    if (t) clearTimeout(t);
    this.dialogTimers.delete(id);
    this.dialogRun.delete(id);
    if (i < 0) return false;
    this.dialogs.splice(i, 1);
    this.syncDialogs();
    return true;
  }

  private clearDialogs(answer: boolean): void {
    for (const d of [...this.dialogs]) {
      if (answer) this.adapter.answer(d.id, { cancelled: true });
      this.removeDialog(d.id);
    }
  }

  /** The terminal title: session name, else the extension title, else the first prompt, else the agent's name. */
  chatTitle(): string {
    const pick = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
    const name = pick(this.state.sessionName) || pick(this.state.title);
    if (name) return name;
    const first = this.timeline.items.find((i) => i.kind === "user");
    const text = first && first.kind === "user" ? pick(first.text) || pick(first.skill && `/${first.skill.command}`) : "";
    if (text) return text.length > 60 ? text.slice(0, 59) + "…" : text;
    return this.agent;
  }

  // ---------------------------------------------------------------- terminal status hook

  onTerminalState: (state: "working" | "blocked" | "done" | "error" | "idle", msg?: string) => void = () => {};
  private terminalState(state: "working" | "blocked" | "done" | "error" | "idle", msg?: string): void {
    if (this.dialogs.length && state !== "blocked") {
      this.onTerminalState("blocked", this.dialogs[0]!.title);
      return;
    }
    // A turn's end: its last items reach the terminal first, so `hc wait` then `hc read` has the answer.
    if (state !== "working") this.flush();
    this.onTerminalState(state, msg ?? (state === "working" || state === "done" ? this.state.sessionName ?? undefined : undefined));
  }

  // ---------------------------------------------------------------- stats & commands

  private refreshStats(): void {
    if (!this.adapter.alive) return;
    if (this.statsBusy) {
      this.statsAgain = true;
      return;
    }
    this.statsBusy = true;
    this.adapter
      .usage()
      .then((u) => {
        this.set({
          usage: {
            contextTokens: u.contextTokens,
            contextWindow: u.contextWindow ?? this.state.model?.contextWindow ?? null,
            percent: u.percent,
            cost: u.cost,
          },
        });
      })
      .catch(() => {})
      .finally(() => {
        this.statsBusy = false;
        if (this.statsAgain) {
          this.statsAgain = false;
          this.refreshStats();
        }
      });
  }

  private refreshCommands(): void {
    if (!this.adapter.alive) return;
    this.adapter
      .commands()
      .then((list) => {
        this.agentCommands = list;
        this.set({ commands: this.menu() });
      })
      .catch(() => {});
  }

  private clearCommandHint(): void {
    if (this.commandHint) clearTimeout(this.commandHint);
    this.commandHint = null;
  }

  // ---------------------------------------------------------------- ops

  private requireAgent(): ProviderAdapter {
    if (!this.adapter.alive) {
      if (this.state.phase === "handoff") {
        const t = this.state.handoff?.terminal;
        throw new Error(`${this.agent} is open in the terminal UI${t ? ` (terminal ${t})` : ""}. Quit it there, or use resume (Return to chat) to come back.`);
      }
      if (this.state.phase === "conflict" && this.state.conflict) throw new Error(`${this.conflictText(this.state.conflict)} ${this.conflictWayOut(this.state.conflict)}`);
      throw new Error(`${this.agent} is not running. Use /reload to restart it.`);
    }
    return this.adapter;
  }

  private get busy(): boolean {
    return this.runActive || this.state.phase === "working" || this.state.phase === "compacting";
  }

  /** `onRejected`: the agent refused the message after it was sent (the timeline item is gone again). */
  /** `echo: false`: no message of the person's on the timeline and no run of the chat's: what the agent writes
   *  for it shows instead (the terminal view's `!command`, a Bash card from Claude Code's own records). */
  async send(args: { text?: string; images?: string[]; audio?: string[]; mode?: string; source?: UserSource; from?: string; via?: string; echo?: boolean; noBang?: boolean; clientSendId?: string }, opts: { onRejected?: () => void; waitForDelivery?: boolean } = {}): Promise<{ disposition: string }> {
    let text = String(args.text ?? "");
    const imagePaths = Array.isArray(args.images) ? args.images.map(String) : [];
    const audio = Array.isArray(args.audio) && args.audio.length ? this.opts.attachments.audioPaths(args.audio.map(String)) : undefined;
    if (audio && !this.state.capabilities.audio) throw new Error("Select a model that accepts audio or remove the recording.");
    if (!text.trim() && !imagePaths.length && !audio) throw new Error("Nothing to send");
    // Handle local controls before queuing. A follow-up carries the task alone,
    // and a report or another client's message cannot change the effort here.
    if (this.adapter.id === "codex" && (!args.source || args.source === "composer")) {
      const command = text.trim();
      const toggle = /^\/persistent(?:\s+(on|off))?$/.exec(command);
      const goal = this.state.capabilities.thinkingLevels.includes("persistent")
        ? /^\/goal(?:\s+([\s\S]*))?$/.exec(command) : null;
      const control = goal && /^(?:edit|pause|resume|clear)$/.test(goal[1] ?? "");
      if (control && !this.opts.view) throw new Error("Use /persistent off to leave Persistent mode.");
      if (!toggle && /^\/persistent(?:\s|$)/.test(command)) throw new Error("Use /persistent, /persistent on or /persistent off.");
      if (toggle && (audio || imagePaths.length)) throw new Error("Use the effort picker to keep your attachments.");
      if (toggle || (goal && !control)) {
        const task = goal?.[1] ?? "";
        if (/^[!/]/.test(task)) throw new Error("Send /goal on its own, then send the task as a message.");
        const on = goal ? true : toggle?.[1] ? toggle[1] === "on" : this.state.thinking !== "persistent";
        await this.setPersistent(on);
        if (!task && !imagePaths.length && !audio) return { disposition: "handled" };
        text = task;
      }
    }
    const via = cleanVia(args.via);
    if (via) this.origins.record(text, via, this.originTerminal());
    const trimmed = text.trim();
    const bangRe = this.adapter.id === "pi" ? /^!!?\s*([^\s=!].*)$/ : /^!\s*([^\s=!].*)$/;
    const isBang = !args.noBang && !/[\r\n]/.test(trimmed) && trimmed.length <= 4000 && bangRe.test(trimmed);
    const supportsBang = Boolean(this.opts.view) || this.state.capabilities.bash === true;
    // A follow-up while working (or a `!command` while working on a bang-capable chat): the host holds it and sends it when the run settles.
    if ((args.mode === "followUp" || (isBang && supportsBang)) && this.busy && this.adapter.alive) {
      const kind: QueueKind = isBang && (args.echo === false || supportsBang) ? "bang" : "message";
      const echo = kind === "bang" ? false : args.echo;
      this.held.push({
        id: randomUUID(),
        text,
        images: imagePaths, audio,
        ...(args.from ? { from: args.from } : {}),
        ...(via ? { via } : {}),
        ...(echo === false ? { echo: false } : {}),
        ...(args.noBang ? { noBang: true } : {}),
        kind,
      });
      this.publishQueue();
      return { disposition: "queued" };
    }
    const parsed = imagePaths.length || audio ? null : parseBuiltin(text, this.state.commands.filter((c) =>
      c.source === "builtin" && c.name !== "persistent" && c.name !== "goal"));
    // `/fork <task>` where it's the agent's own command goes to the agent as typed.
    const builtin = parsed && !(parsed.name === "fork" && parsed.rest && this.adapter.agentForkTask) ? parsed : null;
    if (builtin) {
      await this.runBuiltin(builtin.name, builtin.rest);
      // No run, so no settle sends the next follow-up (a compaction's end does).
      if (builtin.name !== "compact") this.drainHeld();
      return { disposition: "handled" };
    }
    if (this.state.phase === "exited" || (this.state.phase === "error" && !this.adapter.alive)) {
      this.start(this.state.sessionFile);
      await this.whenReady(30_000);
    }
    if (this.state.phase === "starting") await this.whenReady(30_000);
    const agent = this.requireAgent();
    let message = text;
    let images: ImageBlock[] = imagePaths.length ? (await loadImages(imagePaths)).map((i) => ({ data: i.data, mimeType: i.mimeType })) : [];
    if (images.length && !this.state.capabilities.images) {
      message += (message ? "\n\n" : "") + imagePaths.map((p) => `[Image available at: ${p}]`).join("\n");
      images = [];
    }
    const mode = args.mode === "steer" || args.mode === "followUp" ? args.mode : "auto";
    const working = this.busy;
    const source: UserSource = working ? "queued" : args.source ?? "composer";
    // The message is on the timeline at once (the agent may echo it seconds later, when its turn starts); the echo confirms it.
    const id = randomUUID();
    const shows = args.echo !== false && !(isBang && supportsBang);
    const counted = !working && shows;
    const sent: Sent = {
      source,
      text,
      images: imagePaths, audio,
      counted,
      ...(args.from ? { from: args.from } : {}),
      ...(via ? { via } : {}),
      ...(args.clientSendId ? { clientSendId: args.clientSendId } : {}),
    };
    if (!working && shows) {
      const shown = source === "system" ? { text: message } : this.withSkill(withAudioNames(message, audio));
      const taskNotification = source === "system" ? (parseTaskNotificationMeta(message) ?? undefined) : undefined;
      sent.item = this.timeline.addUser(shown.text, images.length, source, args.from, Date.now(), images, shown.skill, {
        ...(via ? { via } : {}),
        ...(taskNotification ? { taskNotification } : {}),
      }).id;
      this.urgent();
    }
    this.unconfirmed.set(id, sent);
    if (this.unconfirmed.size > MAX_UNCONFIRMED) this.unconfirmed.delete(this.unconfirmed.keys().next().value!);
    if (counted) {
      this.stashSubstantiveActivity();
      this.expectRun++;
      this.set({ phase: "working", quotaWarning: null, activityLog: [] });
      this.terminalState("working");
    }
    const isCommand = /^\/\S/.test(message);
    if (isCommand) {
      this.clearCommandHint();
      const rev = this.activity;
      this.commandHint = setTimeout(() => {
        if (rev === this.activity && !this.dialogs.length) {
          this.notice("warning", `${message.split(/\s/)[0]} hasn't answered. It may need ${this.agent}'s terminal UI: use /tui to open the session there, or press Esc to stop.`);
        }
      }, COMMAND_HINT_MS);
    }
    const undo = () => {
      this.unconfirmed.delete(id);
      this.quick.drop(id);
      if (sent.item && this.timeline.remove(sent.item)) this.schedule();
      if (counted && this.expectRun > 0 && !this.runActive) {
        this.expectRun--;
        if (this.expectRun === 0 && this.state.phase === "working") {
          const restoredLog = this.resolveSettledActivity();
          this.set({
            phase: "idle",
            activityText: null,
            ...(restoredLog !== this.state.activityLog ? { activityLog: restoredLog } : {}),
          });
          this.terminalState("idle");
        }
      }
    };
    const reply = agent.prompt({ id, text: message, images, ...(audio ? { audio } : {}), mode, busy: working, ...(args.noBang ? { noBang: true } : {}) }).then((d) => {
      if (isCommand) this.clearCommandHint();
      if (d.disposition === "handled") {
        undo();
        // An extension command answered without a run: no settle will send the next follow-up.
        if (!this.adapter.bangActive?.()) this.drainHeld();
      }
      return { disposition: String(d.disposition) };
    });
    // Asked once the message is on its way: Claude Code ties the answer to it.
    if (wantsQuickReply({ provider: agent.id, busy: working, text, ...(args.from ? { from: args.from } : {}), ...(args.source ? { source: args.source } : {}), ...(shows ? {} : { echo: false }) })) {
      this.quick.ask({ id, text, images: imagePaths.length });
    }
    const exited = (e: unknown) => e instanceof AgentError && e.agentExited;
    let raced = false;
    reply.catch((e) => {
      if (isCommand) this.clearCommandHint();
      undo();
      opts.onRejected?.();
      if (!exited(e)) {
        const reason = errText(e);
        this.toast("error", reason);
        this.notice("error", `${this.agent} rejected the message: ${reason}`);
        if (raced) {
          for (const s of this.sinks) {
            s.sendRejected?.({ ...(args.clientSendId ? { clientSendId: args.clientSendId } : {}), text, images: imagePaths, reason });
          }
        }
      }
    });
    if (opts.waitForDelivery) return reply;
    const pending = new Promise<{ disposition: string }>((r) => setTimeout(() => {
      raced = true;
      r({ disposition: "pending" });
    }, SEND_REPLY_WAIT_MS));
    // The agent exiting before it replies is reported by the exit notice, not as a failed send.
    const settled = reply.catch((e) => {
      if (exited(e)) return { disposition: "pending" };
      throw e;
    });
    return Promise.race([settled, pending]);
  }

  private async runBuiltin(name: string, rest: string): Promise<void> {
    switch (name) {
      case "compact":
        return this.compact(rest || undefined);
      case "new":
      case "clear":
        return this.newSession();
      case "name":
        if (!rest) throw new Error("Usage: /name <name>");
        return this.setName(rest);
      case "clone":
        await this.cloneSession();
        return;
      case "export":
        await this.exportSession(rest || undefined);
        return;
      case "session":
        await this.showSessionInfo();
        return;
      case "reload":
        return this.resume();
      case "model": {
        const m = /^([^/\s]+)\/(\S+)$/.exec(rest);
        if (m) return this.setModel(m[1]!, m[2]!);
        break;
      }
      case "thinking":
        if (rest) return this.setThinking(rest);
        break;
      case "btw":
        if (rest) {
          await this.btwAsk(rest);
          return;
        }
        break;
    }
    this.toast("info", `/${name} is available in the chat window.`);
  }

  async abort(): Promise<{ restored: string[] }> {
    if (!this.adapter.alive) return { restored: [] };
    // The held follow-ups first: none of them may start a run when this one settles.
    const held = this.held.filter((h) => h.kind !== "tab").map((h) => h.text);
    this.held = [];
    const restored = [...(await this.adapter.clearQueue()), ...held];
    // The queue is gone (its texts go back to the composer): none of it will be echoed.
    for (const [id, p] of this.unconfirmed) if (p.source === "queued") this.unconfirmed.delete(id);
    this.quick.settle();
    this.agentQueue = NO_QUEUE;
    this.publishQueue();
    this.clearDialogs(true);
    if (this.busy || this.expectRun > 0 || this.adapter.bangActive?.()) {
      if (this.busy || this.expectRun > 0) this.runAborted = true;
      this.adapter.abort();
    }
    return { restored };
  }

  // ---------------------------------------------------------------- the queue's rows

  /** Queues a new-tab command run to execute when the current turn settles (or runs it immediately if already idle). */
  queueTab(args: { commands?: unknown; space?: unknown; folder?: unknown; ownerCid?: string }): { disposition: string; id: string } {
    const commands = Array.isArray(args.commands) ? args.commands.map((c) => String(c ?? "").trim()).filter(Boolean) : [];
    if (!commands.length) throw new Error("queue_tab needs a non-empty `commands` array");
    const space = typeof args.space === "string" && args.space ? args.space : null;
    const folder = typeof args.folder === "string" && args.folder ? args.folder : null;
    const id = randomUUID();
    if (!this.busy && !this.held.length && !this.agentQueue.steering.length && !this.dialogs.length && !this.adapter.bangActive?.()) {
      for (const s of this.sinks) {
        s.runTab?.({ id, commands, space, folder, ...(args.ownerCid ? { ownerCid: args.ownerCid } : {}) });
      }
      return { disposition: "started", id };
    }
    const display = commands.length > 1 ? `${commands[0]} (+${commands.length - 1})` : commands[0]!;
    this.held.push({
      id,
      text: display,
      images: [],
      kind: "tab",
      tab: { commands, space, folder },
      ...(args.ownerCid ? { ownerCid: args.ownerCid } : {}),
    });
    this.publishQueue();
    return { disposition: "queued", id };
  }

  /** Pops a queued new-tab command so the caller can open and run it immediately without double-firing on settle. */
  queueRunNow(id: string): { id: string; commands: string[]; space: string | null; folder: string | null } {
    if (!id) throw new Error("queue_run_now needs `message`: its id from state.queue");
    const i = this.held.findIndex((h) => h.id === id);
    if (i < 0) throw new Error("That queued action is no longer waiting");
    const h = this.held[i]!;
    if (h.kind !== "tab" || !h.tab) throw new Error("Only queued new-tab commands can be run now from here");
    this.held.splice(i, 1);
    this.publishQueue();
    return { id: h.id, commands: h.tab.commands, space: h.tab.space ?? null, folder: h.tab.folder ?? null };
  }

  /** Takes a queued message out of its lane: a held follow-up, or one the agent lets go of. Its text and images are returned. */
  private async takeQueued(id: string): Promise<{ lane: "steer" | "followUp"; text: string; images: string[]; audio?: string[]; from?: string; via?: string; echo?: boolean; noBang?: boolean; kind?: QueueKind }> {
    if (!id) throw new Error("Which message? Pass `message`: its id from state.queue");
    const i = this.held.findIndex((h) => h.id === id);
    if (i >= 0) {
      const [h] = this.held.splice(i, 1);
      this.publishQueue();
      return {
        lane: "followUp",
        text: h!.text,
        images: h!.images, audio: h!.audio,
        ...(h!.from ? { from: h!.from } : {}),
        ...(h!.via ? { via: h!.via } : {}),
        ...(h!.echo === false ? { echo: false } : {}),
        ...(h!.noBang ? { noBang: true } : {}),
        ...(h!.kind ? { kind: h!.kind } : {}),
      };
    }
    const q = this.agentQueue;
    const lane = q.steeringIds?.includes(id) ? "steer" : q.followUpIds?.includes(id) ? "followUp" : null;
    const sent = this.unconfirmed.get(id);
    if (!lane || !sent) throw new Error("That message is no longer queued");
    if (!this.adapter.alive || !this.adapter.removeQueued || !(this.adapter.canRemoveQueued?.(id) ?? false)) {
      throw new Error(`${this.agent} can't take back a message it already has: it gets it at its next step.`);
    }
    if (!(await this.adapter.removeQueued(id))) throw new Error(`Too late: ${this.agent} already took that message.`);
    this.unconfirmed.delete(id);
    this.quick.drop(id);
    this.publishQueue();
    return { lane, text: sent.text, images: sent.images, audio: sent.audio, ...(sent.from ? { from: sent.from } : {}), ...(sent.via ? { via: sent.via } : {}) };
  }

  /** queue_remove: the row's ×. */
  async queueRemove(id: string): Promise<Record<string, never>> {
    await this.takeQueued(id);
    return {};
  }

  /** queue_edit: a click on the row. It leaves the queue; its text and images go back to the composer, and sending again re-queues it. */
  async queueEdit(id: string): Promise<{ text: string; images: string[]; audio?: string[] }> {
    const held = this.held.find((h) => h.id === id);
    if (held?.kind === "tab") throw new Error("Queued new-tab commands can be run now or removed, not edited in the composer.");
    const m = await this.takeQueued(id);
    return { text: m.text, images: m.images, ...(m.audio ? { audio: m.audio } : {}) };
  }

  /** queue_move: the row's ⇄. A follow-up becomes a steer now; a steer the agent gives back waits for the run's end. */
  async queueMove(id: string, to: string): Promise<Record<string, never>> {
    if (to !== "steer" && to !== "followUp") throw new Error("queue_move needs `to`: \"steer\" or \"followUp\"");
    const held = this.held.find((h) => h.id === id);
    if (to === "steer" && (held?.kind === "tab" || held?.kind === "bang")) {
      throw new Error("Commands can't steer mid-turn: they run after this turn finishes.");
    }
    const inLane = to === "steer" ? this.agentQueue.steeringIds?.includes(id) : this.held.some((h) => h.id === id) || this.agentQueue.followUpIds?.includes(id);
    if (inLane) return {};
    const m = await this.takeQueued(id);
    const args = { text: m.text, images: m.images, audio: m.audio, ...(m.from ? { from: m.from } : {}), ...(m.via ? { via: m.via } : {}), ...(m.echo === false ? { echo: false } : {}), ...(m.noBang ? { noBang: true } : {}) };
    if (to === "steer") await this.send({ ...args, mode: "steer" });
    else await this.send({ ...args, mode: "followUp" }); // held while working; sent now if the run just ended
    return {};
  }

  /** queue_send_now: ask the agent to deliver queued steering message(s) immediately instead of waiting for the turn to end. */
  async queueSendNow(id?: string): Promise<{ sent: boolean }> {
    if (!this.agentQueue.steering.length) return { sent: false };
    if (!this.adapter.alive) throw new Error(`${this.agent} is not running.`);
    if (!this.adapter.sendQueuedNow || !(this.adapter.canSendQueuedNow?.() ?? true)) {
      throw new Error(`${this.agent} can't send queued messages immediately from here.`);
    }
    const sent = await this.adapter.sendQueuedNow(id);
    return { sent };
  }

  /**
   * queue_fork: pop a removable queued message and return a sibling-tab launch plan
   * that forks this conversation (or links its transcript) and sends the message immediately.
   */
  async queueFork(id: string): Promise<ForkToTabPlan> {
    if (!id) throw new Error("Which message? Pass `message`: its id from state.queue");
    const held = this.held.find((h) => h.id === id);
    if (held?.audio || this.unconfirmed.get(id)?.audio) throw new Error("Edit the queued message to remove its audio before forking it.");
    if (held?.kind === "tab" || held?.kind === "bang") {
      throw new Error("Commands can't be forked into a new conversation tab.");
    }
    if (!this.adapter.alive) throw new Error(`${this.agent} is not running.`);
    if (!this.adapter.planForkToTab || !(this.adapter.canForkQueued?.() ?? true)) {
      throw new Error(`${this.agent} can't fork a queued message into a new tab right now.`);
    }
    const m = await this.takeQueued(id);
    try {
      const blocks = m.images.length ? (await loadImages(m.images)).map((i) => ({ data: i.data, mimeType: i.mimeType })) : [];
      return await this.adapter.planForkToTab({ text: m.text, images: blocks, imagePaths: m.images });
    } catch (e) {
      // Restore the message if planning failed so nothing typed by the user is ever lost.
      const args = {
        text: m.text,
        images: m.images,
        ...(m.from ? { from: m.from } : {}),
        ...(m.via ? { via: m.via } : {}),
        ...(m.echo === false ? { echo: false } : {}),
        ...(m.noBang ? { noBang: true } : {}),
      };
      try {
        await this.send({ ...args, mode: m.lane === "steer" ? "steer" : "followUp" });
      } catch {}
      throw e;
    }
  }

  dialogAnswer(args: { dialog?: string; value?: unknown; confirmed?: unknown; cancelled?: unknown; choice?: unknown; message?: unknown; answers?: unknown; artifactAction?: unknown; artifact?: unknown }): Record<string, never> {
    const id = String(args.dialog ?? "");
    const d = this.dialogs.find((x) => x.id === id);
    if (!d) throw new Error("That dialog is no longer open");
    const agent = this.requireAgent();
    let resp: AskAnswer;
    if (args.cancelled === true) resp = d.method === "artifact" ? { artifactAction: "dismiss" } : { cancelled: true };
    else if (d.method === "artifact") {
      const req = parseArtifactReviewRequest({ action: args.artifactAction, artifact: args.artifact, message: args.message });
      resp = { artifactAction: req.action, ...(req.artifact ? { artifact: req.artifact } : {}), ...(req.message ? { message: req.message } : {}) };
    } else if (d.method === "confirm") {
      if (typeof args.confirmed !== "boolean") throw new Error("confirm needs `confirmed: true|false`");
      resp = { confirmed: args.confirmed };
    } else if (d.method === "permission") {
      if (typeof args.choice !== "string" || !d.choices.some((c) => c.id === args.choice)) throw new Error("permission needs `choice`: one of the choice ids");
      resp = { choice: args.choice, ...(typeof args.message === "string" && args.message ? { message: args.message } : {}) };
    } else if (d.method === "questions") {
      const a = args.answers;
      if (!a || typeof a !== "object" || Array.isArray(a)) throw new Error("questions needs `answers: {questionId: string | string[]}`");
      const answers: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(a as Rec)) {
        if (typeof v === "string" || (Array.isArray(v) && v.every((x) => typeof x === "string"))) answers[k] = v;
        else throw new Error(`Answer for ${k} must be a string or a list of strings`);
      }
      resp = { answers };
    } else {
      if (typeof args.value !== "string") throw new Error(`${d.method} needs a string \`value\``);
      if (d.method === "select" && d.options && !d.options.includes(args.value)) throw new Error("Not one of the options");
      resp = { value: args.value };
    }
    agent.answer(id, resp);
    this.removeDialog(id);
    return {};
  }

  ackEditorText(): Record<string, never> {
    this.set({ editorText: null });
    return {};
  }

  async models(): Promise<{ models: AgentModel[] }> {
    return { models: await this.requireAgent().listModels() };
  }

  async setModel(provider: string, id: string): Promise<void> {
    try {
      await this.requireAgent().setModel(provider, id);
    } catch (e) {
      this.notice("warning", `Couldn't switch model to ${provider}/${id}: ${errText(e)}`);
      throw e;
    }
    this.refreshStats();
  }

  private async setPersistent(on: boolean): Promise<void> {
    const { thinkingLevels, defaultThinking } = this.state.capabilities;
    if (!thinkingLevels.includes("persistent")) throw new Error("Select a model with Persistent mode in /model first.");
    if (on === (this.state.thinking === "persistent")) return;
    const level = on ? "persistent" : [this.beforePersistent, defaultThinking, ...thinkingLevels]
      .find((v) => v && v !== "persistent" && thinkingLevels.includes(v));
    if (!level) throw new Error("Choose another model to leave Persistent mode.");
    await this.setThinking(level);
  }

  async setThinking(level: string): Promise<void> {
    if (this.adapter.id === "codex" && (level === "persistent" || this.state.thinking === "persistent") && this.busy) {
      throw new Error("Finish or stop the current turn before changing Persistent mode.");
    }
    await this.requireAgent().setThinking(level);
  }

  async setPermissionMode(mode: string): Promise<void> {
    if (!mode) throw new Error("set_permission_mode needs `mode`");
    const known = this.state.capabilities.permissionModes;
    if (!known.some((m) => m.id === mode)) throw new Error(known.length ? `Not one of the permission modes: ${known.map((m) => m.id).join(", ")}` : `${this.agent} has no permission modes`);
    await this.requireAgent().setPermissionMode(mode);
  }

  async compact(instructions?: string): Promise<void> {
    const agent = this.requireAgent();
    if (this.runActive) throw new Error(`Wait until ${this.agent} is done, or press Esc, before compacting.`);
    if (instructions && !this.state.capabilities.compactInstructions) throw new Error(`${this.agent} compacts without instructions: send /compact alone.`);
    agent.compact(instructions).catch((e) => {
      if (this.state.phase === "compacting") this.set({ phase: "idle" });
      this.drainHeld();
      this.toast("error", `Compaction failed: ${errText(e)}`);
      if (!this.compactionNotice) this.notice("error", `Compaction failed: ${errText(e)}`);
    });
  }

  private async afterSessionChange(preserveRun = false): Promise<void> {
    let events: NormalizedEvent[] = [];
    try {
      events = await this.requireAgent().history();
    } catch {}
    const t = this.newTimeline();
    t.load(this.historyWithSkills(events));
    this.quickStore.restore(this.state.sessionFile, t.items);
    // Extension statuses and widgets are UI state; they survive a session change like in the TUI.
    this.replaceTimeline(t);
    this.lastSubstantiveActivityLog = [];
    this.set({ usage: null, editorText: null, phase: preserveRun && this.runActive ? "working" : "idle", activityText: null, activityLog: [], swarm: null, btw: null });
    if (!this.adapter.btwAsk) this.btw.reset();
    this.adapter.swarmRefresh?.();
    this.refreshCommands();
    this.refreshStats();
  }

  async newSession(): Promise<void> {
    if (this.state.phase === "conflict") {
      this.replaceTimeline(this.newTimeline());
      this.start(null);
      await this.whenReady(30_000);
      return;
    }
    const agent = this.requireAgent();
    if (this.runActive) await this.abort();
    await agent.newSession();
    await this.afterSessionChange();
  }

  async switchSession(path: string): Promise<void> {
    if (!path) throw new Error("switch_session needs `path`");
    if (this.state.phase === "conflict") {
      if (path !== this.state.sessionFile) this.replaceTimeline(this.newTimeline());
      this.start(path);
      await this.whenReady(30_000);
      return;
    }
    const agent = this.requireAgent();
    const conflict = path === this.state.sessionFile ? null : this.findConflict(path, true);
    if (conflict) {
      if (this.runActive) await this.abort();
      await this.stopAgent();
      this.enterConflict(path, conflict);
      return;
    }
    if (this.runActive) await this.abort();
    try {
      await agent.switchSession(path);
    } catch (e) {
      if (!(e instanceof AgentError && e.sessionBusy)) throw e;
      await this.stopAgent();
      this.enterConflict(path, this.lockHolder(path) ?? { chat: null, terminal: null, pid: null }, errText(e));
      return;
    }
    await this.afterSessionChange();
  }

  async setName(name: string): Promise<void> {
    await this.requireAgent().setName(name);
  }

  /** Duplicates the current session at its current position and switches to the clone. */
  async cloneSession(): Promise<{ sessionFile: string | null }> {
    const agent = this.requireAgent();
    if (!agent.cloneSession) throw new Error(`${this.agent} can't clone from the chat`);
    if (this.runActive) throw new Error(`Wait until ${this.agent} is done, or press Esc, before cloning.`);
    await agent.cloneSession();
    await this.afterSessionChange();
    this.notice("info", "Cloned: now on a duplicate of this session. The original is unchanged (/resume).");
    return { sessionFile: this.state.sessionFile };
  }

  /** Exports the current session to an HTML file via the adapter. */
  async exportSession(outputPath?: string): Promise<{ path: string }> {
    const raw = (outputPath ?? "").trim();
    const cleaned = raw.replace(/^(['"])(.*)\1$/, "$2").trim();
    if (/\.jsonl$/i.test(cleaned)) {
      throw new Error(`JSONL export runs in ${this.agent}'s terminal UI: use /tui, then /export ${cleaned}`);
    }
    const agent = this.requireAgent();
    if (!agent.exportHtml) throw new Error(`${this.agent} can't export from the chat`);
    const { path } = await agent.exportHtml(cleaned || undefined);
    this.notice("info", `Exported session to ${path}`);
    return { path };
  }

  /** Formats and posts inline session info and stats as a timeline notice. */
  async showSessionInfo(): Promise<SessionStatsInfo> {
    const agent = this.requireAgent();
    if (!agent.sessionInfo) throw new Error(`${this.agent} has no inline session info`);
    const info = await agent.sessionInfo();
    const fmt = (n: number) => n.toLocaleString("en-US");
    const lines: string[] = [];
    if (this.state.sessionName) lines.push(`Session: ${this.state.sessionName}`);
    if (info.sessionId) lines.push(`ID: ${info.sessionId}`);
    if (info.sessionFile) lines.push(`File: ${info.sessionFile}`);
    lines.push(
      `Messages: ${fmt(info.totalMessages)} (${fmt(info.userMessages)} user, ${fmt(info.assistantMessages)} assistant, ${fmt(info.toolCalls)} tool calls)`,
    );
    const { input, output, cacheRead, cacheWrite, total } = info.tokens;
    const tokenParts = [`${fmt(input)} in`, `${fmt(output)} out`];
    if (cacheRead > 0) tokenParts.push(`${fmt(cacheRead)} cache read`);
    if (cacheWrite > 0) tokenParts.push(`${fmt(cacheWrite)} cache write`);
    lines.push(`Tokens: ${fmt(total)} total (${tokenParts.join(", ")})`);
    const ctx = info.contextUsage;
    if (ctx && ctx.contextWindow !== null) {
      const used = ctx.tokens !== null ? fmt(ctx.tokens) : "?";
      const pct = ctx.percent !== null ? ` (${ctx.percent.toFixed(1)}%)` : "";
      lines.push(`Context: ${used} / ${fmt(ctx.contextWindow)}${pct}`);
    }
    if (info.cost !== null) lines.push(`Cost: $${info.cost.toFixed(4)}`);
    this.notice("info", lines.join("\n"));
    return info;
  }

  /** /fork's list: the person's messages in this session, newest first. */
  async forkPoints(): Promise<{ points: ForkPoint[] }> {
    const agent = this.requireAgent();
    if (!agent.forkPoints || !agent.fork) throw new Error(`${this.agent} can't fork from the chat`);
    return { points: (await agent.forkPoints()).reverse().map((p) => ({ id: p.id, text: this.asTyped(p.text) })) };
  }

  /** A message as the person would type it again: a skill as its `/command`. */
  private asTyped(text: string): string {
    const s = this.withSkill(text);
    return typedText(s.text, s.skill);
  }

  /** A new session holding what came before that message; its text goes back to the client's composer. */
  async fork(point: string): Promise<{ text: string }> {
    if (!point) throw new Error("fork needs `point`: an id from fork_points");
    const agent = this.requireAgent();
    if (!agent.fork) throw new Error(`${this.agent} can't fork from the chat`);
    // A terminal's agent is the person's own: it says when it's busy rather than have its run stopped.
    if (this.runActive && !this.opts.view) await this.abort();
    const { text } = await agent.fork(point);
    await this.afterSessionChange();
    this.notice("info", "Forked: a new session up to that message. The original is unchanged (/resume).");
    return { text: this.asTyped(text) };
  }

  /** /resume's list (host/sessions.ts): `here` sessions switch this chat; another folder's opens a chat there (the client's). */
  async sessions(a: Rec): Promise<SessionList> {
    return this.catalog.list(a.scope === "all" ? "all" : "cwd", {
      query: typeof a.query === "string" ? a.query : "", refresh: a.refresh === true,
    });
  }

  async filesOp(query: string, limit?: number): Promise<{ files: string[] }> {
    return { files: await this.files.search(String(query ?? ""), typeof limit === "number" ? limit : 50) };
  }

  async clipboardImage(): Promise<ImageFile | { path: null }> {
    return (await this.opts.attachments.fromClipboard()) ?? { path: null };
  }

  /** detach_image: the chip's ✕. A held or queued message that lists the image keeps it (a guard for other clients: protocol.md "Attachments"). */
  detachImage(path: string): Record<string, never> {
    if (![...this.held, ...this.unconfirmed.values()].some((m) => m.images.includes(path))) this.opts.attachments.remove(path);
    return {};
  }

  /** detach_file: the file chip's ✕. Only copies inside this chat's attachments folder are removed, never while a held or queued message references them. */
  detachFile(path: string): Record<string, never> {
    if (![...this.held, ...this.unconfirmed.values()].some((m) => m.images.includes(path) || m.audio?.includes(path) || m.text.includes(path))) {
      this.opts.attachments.remove(path);
    }
    return {};
  }

  /** sweep_attachments: `open`, the chats with a pane in the app's layout (the mod's orphan sweep). */
  sweepAttachments(open: unknown): { removed: string[] } {
    if (!Array.isArray(open)) throw new Error("sweep_attachments needs open: the chats with a pane");
    const stateDir = this.opts.stateDir;
    const live = (chat: string) => {
      const r = stateDir ? readRegistry(stateDir, chat) : null;
      return Boolean(r?.pid && pidAlive(r.pid));
    };
    const removed = this.opts.attachments.sweepClosed(new Set(open.map(String)), live);
    if (removed.length) this.opts.log(`removed the attachments of closed chats: ${removed.join(", ")}`);
    return { removed };
  }

  history(before: string, limit?: number, opts: { lazyImages?: boolean } = {}): { items: WireItem[]; hasOlder: boolean } {
    const r = this.timeline.older(String(before ?? ""), typeof limit === "number" && limit > 0 ? Math.min(limit, 500) : 100);
    this.reconcileEvictedSlots(r.items);
    for (const it of r.items) this.render.prepare(it);
    const isLazy = opts.lazyImages === true;
    const overlay = isLazy ? null : this.materializeRefsOverlay(this.collectLazyRefsFromItems(r.items), 32, 16 * 1024 * 1024);
    const wireSlice = isLazy
      ? r.items.map(toWire)
      : r.items.map((it) => this.projectWireItemForLegacy(toWire(it), overlay!));
    const packed = packWireItems(wireSlice, MAX_SNAPSHOT_BYTES, MAX_SNAPSHOT_RICH_TOOL_BYTES, 8);
    return { items: packed.items, hasOlder: r.hasOlder || packed.trimmed };
  }

  toolOutput(itemId: string): { text: string } {
    const it = this.timeline.get(String(itemId ?? ""));
    if (!it || it.kind !== "tool") throw new Error("No such tool item");
    return { text: this.timeline.fullOutput.get(it.id) ?? it.output };
  }

  // ---------------------------------------------------------------- hand-off to the agent's TUI

  /** Where the TUI reports the session it is on (Pi's lock extension, HERDR_CHAT_HANDOFF). */
  private handoffPath(): string | null {
    return this.opts.stateDir ? join(this.opts.stateDir, "handoff", `${this.opts.chat}.json`) : null;
  }

  private readHandoffFile(): { sessionFile?: string; pid?: number } | null {
    const p = this.handoffPath();
    if (!p) return null;
    try {
      const r = JSON.parse(readFileSync(p, "utf8"));
      return r && typeof r === "object" ? r : null;
    } catch {
      return null;
    }
  }

  private handoffTimer: NodeJS.Timeout | null = null;
  private handoffBusy = false;
  private hcFailures = 0;

  private watchHandoff(): void {
    this.stopHandoffWatch();
    this.hcFailures = 0;
    this.handoffTimer = setInterval(() => void this.handoffTick(), this.opts.handoffPollMs ?? 2000);
    this.handoffTimer.unref();
  }

  private stopHandoffWatch(): void {
    if (this.handoffTimer) clearInterval(this.handoffTimer);
    this.handoffTimer = null;
  }

  /** One look at the hand-off: resume once the TUI's terminal is finished or gone and no TUI process is left. */
  private async handoffTick(): Promise<void> {
    const h = this.state.handoff;
    if (this.state.phase !== "handoff" || !h) return this.stopHandoffWatch();
    if (this.handoffBusy) return;
    this.handoffBusy = true;
    try {
      if (h.terminal && this.hcFailures < 5) {
        const t = await this.tuiTerminal(h.terminal);
        if (t === "live") return;
        if (t === "unknown") {
          this.hcFailures++;
          return;
        }
        // Finished or gone: resume once the TUI process is gone too (it may still be writing).
      } else if (Date.now() - h.since < (this.opts.handoffGraceMs ?? 60_000)) return;
      if (await this.tuiHolder()) return;
      if (this.state.phase !== "handoff" || this.state.handoff?.since !== h.since) return;
      this.opts.log(`hand-off over (${h.terminal ? `terminal ${h.terminal} ended` : "no TUI process left"}): resuming`);
      await this.resume({ auto: true }).catch((e) => this.opts.log(`resume after the hand-off failed: ${errText(e)}`));
    } finally {
      this.handoffBusy = false;
    }
  }

  /** `hc get <terminal>`: "live", "gone" (finished or no such terminal), or "unknown" (hc failed). */
  private tuiTerminal(address: string): Promise<"live" | "gone" | "unknown"> {
    return new Promise((resolve) => {
      execFile(this.opts.hcCommand ?? "hc", ["get", address, "--json"], { timeout: 5000 }, (err, stdout, stderr) => {
        for (const text of [stdout, stderr]) {
          let r: Rec;
          try {
            r = JSON.parse(String(text));
          } catch {
            continue;
          }
          if (r?.error?.kind === "not_found") return resolve("gone");
          if (r?.state === "finished") return resolve("gone");
          if (r?.state === "live") return resolve("live");
        }
        this.opts.log(`hc get ${address} failed: ${err ? errText(err) : "unexpected output"}`);
        resolve("unknown");
      });
    });
  }

  /** A live TUI process on the session: the pid the lock extension reported, the agent's own guard, else a process scan. */
  private async tuiHolder(): Promise<number | null> {
    const f = this.readHandoffFile();
    if (typeof f?.pid === "number" && f.pid !== process.pid && pidAlive(f.pid)) return f.pid;
    const file = this.state.sessionFile;
    const agent = file ? this.adapter.sessionHolder?.(file) : null;
    if (agent) return agent.pid;
    return this.processHolder(this.state.handoff?.argv ?? []);
  }

  /** A process whose argv names the TUI's session (its last argument) and the agent's program. */
  private processHolder(argv: string[]): Promise<number | null> {
    const token = argv.at(-1);
    let i = 0;
    if (argv[0] === "env") for (i = 1; argv[i]?.includes("="); i++);
    const program = argv[i];
    if (!token || !program) return Promise.resolve(null);
    const base = (p: string) => p.replace(/^.*\//, "").replace(/\.[mc]?[jt]s$/, "");
    const names = new Set(["pi", "claude", "codex", base(program)]);
    return new Promise((resolve) => {
      execFile("ps", ["-Ao", "pid=,args="], { timeout: 5000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
        if (err) return resolve(null);
        for (const line of String(stdout).split("\n")) {
          const m = /^\s*(\d+)\s+(.*)$/.exec(line);
          if (!m) continue;
          const pid = Number(m[1]);
          const args = m[2]!.split(/\s+/);
          if (pid === process.pid || !args.includes(token)) continue;
          if (args.some((a) => /herdr-chat-host$|host\/main\.ts$/.test(a))) continue; // a chat host, not a TUI
          if (args.slice(0, 3).some((a) => names.has(base(a)))) return resolve(pid);
        }
        resolve(null);
      });
    });
  }

  /** handoff_started: the client reports the TUI's terminal; the host watches it from now on. */
  handoffStarted(terminal: string): Record<string, never> {
    if (!terminal) throw new Error("handoff_started needs `terminal`");
    const h = this.state.handoff;
    if (this.state.phase !== "handoff" || !h) throw new Error(`${this.agent} is not open in its terminal UI.`);
    this.hcFailures = 0;
    if (h.terminal !== terminal) this.set({ handoff: { ...h, terminal } });
    return {};
  }

  /** Stops the agent so its TUI can take the session. `argv` is the TUI's command, run in the chat's cwd. */
  async handoff(): Promise<{ sessionFile: string; argv: string[] }> {
    const file = this.state.sessionFile;
    if (!file) throw new Error("This chat has no session file to hand off");
    if (this.state.phase === "handoff" && this.state.handoff) return { sessionFile: file, argv: this.state.handoff.argv };
    if (this.state.phase === "conflict" && this.state.conflict) throw new Error(`${this.conflictText(this.state.conflict)} ${this.conflictWayOut(this.state.conflict)}`);
    const hf = this.handoffPath();
    if (hf) rmSync(hf, { force: true });
    const argv = this.adapter.tuiCommand(this.sessionId ?? file, { handoffFile: hf });
    if (this.adapter.alive && this.busy) {
      const { restored } = await this.abort();
      if (restored.length) this.set({ editorText: restored.join("\n\n") });
      const t0 = Date.now();
      while (this.runActive && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 50));
    }
    await this.stopAgent();
    this.lastSubstantiveActivityLog = [];
    this.set({ phase: "handoff", error: null, activityText: null, activityLog: [], handoff: { argv, terminal: null, since: Date.now() } });
    this.watchHandoff();
    this.terminalState("idle");
    this.opts.onSessionFile?.(file);
    return { sessionFile: file, argv };
  }

  /**
   * Restarts the agent on the session. After a hand-off: on the session the
   * TUI ended on (a fork or /resume there), when it reported one. `auto`: the
   * hand-off watch saw the TUI end.
   */
  async resume(opts: { auto?: boolean } = {}): Promise<void> {
    this.stopHandoffWatch();
    const fromHandoff = this.state.phase === "handoff";
    let file = this.state.sessionFile;
    if (fromHandoff) {
      const holder = opts.auto ? null : await this.tuiHolder();
      const r = this.readHandoffFile();
      const hf = this.handoffPath();
      if (hf) rmSync(hf, { force: true });
      if (typeof r?.sessionFile === "string" && r.sessionFile !== file && existsSync(r.sessionFile)) {
        file = r.sessionFile;
        this.set({ sessionFile: file });
        this.opts.onSessionFile?.(file);
        this.notice("info", "Continuing on the session the terminal UI ended on.");
      }
      if (holder) this.notice("warning", `${this.agent}'s terminal UI is still running (pid ${holder}). Quit it there: two ${this.agent} processes writing one session corrupt it.`);
      this.set({ handoff: null });
    }
    if (this.adapter.alive) await this.stopAgent();
    this.start(file, { agentGuard: !fromHandoff });
    await this.whenReady(30_000);
    if (this.state.phase === "error") throw new Error(this.state.error ?? `${this.agent} failed to start`);
  }

  async shutdown(): Promise<void> {
    this.media.dispose();
    this.imageCache?.dispose();
    this.plain.reset();
    this.docPrep.cancelAll();
    this.quick.settle();
    void this.btw.dispose();
    this.stopHandoffWatch();
    for (const s of this.sinks) s.bye("shutdown");
    await this.stopAgent();
    this.opts.onShutdown?.();
  }

  // ---------------------------------------------------------------- /btw side questions

  /**
   * The host is ending: stops the side questions still answering and deletes their copies of the conversation.
   * Settles when that is done. (Antigravity's are its adapter's, ended with the agent.)
   */
  disposeBtw(): Promise<void> {
    this.quick.settle();
    return this.btw.dispose();
  }

  async btwAsk(question: string): Promise<{ thread: BtwThread; btw: BtwState | null }> {
    const thread = this.adapter.btwAsk ? await this.adapter.btwAsk(question) : await this.btw.ask(question);
    return { thread, btw: this.state.btw };
  }

  async btwFollow(threadId: string, question: string): Promise<{ thread: BtwThread; btw: BtwState | null }> {
    const thread = this.adapter.btwFollow ? await this.adapter.btwFollow(threadId, question) : await this.btw.follow(threadId, question);
    return { thread, btw: this.state.btw };
  }

  btwSelect(threadId: string | null): { btw: BtwState | null } {
    if (this.adapter.btwSelect) this.adapter.btwSelect(threadId);
    else this.btw.select(threadId);
    return { btw: this.state.btw };
  }

  async btwCancel(threadId: string): Promise<{ btw: BtwState | null }> {
    if (this.adapter.btwCancel) await this.adapter.btwCancel(threadId);
    else await this.btw.cancel(threadId);
    return { btw: this.state.btw };
  }

  async btwClose(threadId: string): Promise<{ btw: BtwState | null }> {
    if (this.adapter.btwClose) await this.adapter.btwClose(threadId);
    else await this.btw.close(threadId);
    return { btw: this.state.btw };
  }

  async btwCloseAll(): Promise<{ btw: BtwState | null }> {
    if (this.adapter.btwCloseAll) await this.adapter.btwCloseAll();
    else await this.btw.closeAll();
    return { btw: this.state.btw };
  }

  async btwPromote(threadId: string): Promise<ForkToTabPlan> {
    if (this.adapter.btwPromote) return this.adapter.btwPromote(threadId);
    return this.btw.promote(threadId);
  }

  /** Colors for host-rendered SVGs; the closed mermaid blocks are re-rendered and re-sent. */
  setTheme(colors: unknown, dark: unknown): void {
    if (!colors || typeof colors !== "object") throw new Error("set_theme needs `colors`");
    if (!this.render.setTheme(colors as Rec, dark !== false)) return;
    for (const it of this.timeline.items) if (this.render.hasMermaid(it)) this.timeline.touch(it.id);
    if (this.state.btw?.threads?.length) {
      this.set({ btw: this.enrichBtwState(this.state.btw) });
    }
    this.schedule();
  }

  /** Attaches syntax-highlighted/rich blocks (`Renderer.renderBlocks`) onto `/btw` answers so the split pane renders identically to `HerdrChat`. */
  private enrichBtwState(btw: BtwState | null): BtwState | null {
    if (!btw || !Array.isArray(btw.threads) || !btw.threads.length) return null;
    return {
      ...btw,
      threads: btw.threads.map((t) => ({
        ...t,
        exchanges: t.exchanges.map((ex) => {
          if (!ex.answer || !ex.answer.trim()) return ex;
          return { ...ex, blocks: this.render.renderBlocks(ex.answer, ex.state === "asking") };
        }),
      })),
    };
  }

  /** The `op` dispatcher used by the server. */
  async op(name: string, a: Rec): Promise<unknown> {
    switch (name) {
      case "send":
        return this.send({
          text: a.text,
          images: a.images,
          audio: a.audio,
          mode: a.mode,
          source: a.source === "external" ? "external" : a.source === "teammate" ? "teammate" : a.source === "system" ? "system" : "composer",
          from: typeof a.from === "string" ? a.from : undefined,
          via: typeof a.via === "string" ? a.via : undefined,
          echo: a.echo !== false,
          noBang: a.noBang === true,
          clientSendId: typeof a.clientSendId === "string" && a.clientSendId ? a.clientSendId : undefined,
        });
      case "note_origin": {
        const text = typeof a.text === "string" ? a.text : "";
        const via = cleanVia(a.via);
        const terminal = typeof a.terminal === "string" && a.terminal.trim() ? a.terminal.trim() : this.originTerminal();
        return { recorded: Boolean(text.trim() && via && this.origins.record(text, via, terminal)) };
      }
      case "abort":
        return this.abort();
      // `message`, not `id`: `id` is the request's own.
      case "queue_remove":
        return this.queueRemove(String(a.message ?? ""));
      case "queue_edit":
        return this.queueEdit(String(a.message ?? ""));
      case "queue_move":
        return this.queueMove(String(a.message ?? ""), String(a.to ?? ""));
      case "queue_send_now":
        return this.queueSendNow(typeof a.message === "string" && a.message ? a.message : undefined);
      case "queue_fork":
        return this.queueFork(String(a.message ?? ""));
      case "queue_tab":
        return this.queueTab({
          commands: a.commands,
          space: a.space,
          folder: a.folder,
          ownerCid: typeof a.ownerCid === "string" && a.ownerCid ? a.ownerCid : undefined,
        });
      case "queue_run_now":
        return this.queueRunNow(String(a.message ?? ""));
      case "dialog_answer":
        return this.dialogAnswer(a);
      case "ack_editor_text":
        return this.ackEditorText();
      case "models":
        return this.models();
      case "set_model": {
        // `id` is the request's own id, so the model id is `modelId` (or `model: "provider/id"`).
        let provider = String(a.provider ?? "");
        let modelId = String(a.modelId ?? "");
        const m = typeof a.model === "string" ? /^([^/]+)\/(.+)$/.exec(a.model) : null;
        if (m) [provider, modelId] = [m[1]!, m[2]!];
        if (!provider || !modelId) throw new Error("set_model needs `provider` and `modelId`");
        await this.setModel(provider, modelId);
        return {};
      }
      case "set_thinking":
        await this.setThinking(String(a.level ?? ""));
        return {};
      case "await_prompt": {
        // The terminal view: until the TUI is back at its prompt after a screen a command opened.
        const agent = this.requireAgent();
        return agent.awaitPrompt ? await agent.awaitPrompt() : { back: false };
      }
      case "set_permission_mode":
        await this.setPermissionMode(String(a.mode ?? ""));
        return {};
      case "mod_ui": {
        // Something a mod drew was used: a press, a field, a pick, a pane closed or picked (v3.10).
        const agent = this.requireAgent();
        if (!agent.modUi) throw new Error(`${this.agent} has no mods to draw`);
        return (await agent.modUi(String(a.action ?? ""), a)) ?? {};
      }
      case "compact":
        await this.compact(typeof a.instructions === "string" && a.instructions ? a.instructions : undefined);
        return {};
      case "new_session":
        await this.newSession();
        return {};
      case "set_name":
        await this.setName(String(a.name ?? ""));
        return {};
      case "clone":
        return this.cloneSession();
      case "export":
        return this.exportSession(typeof a.path === "string" && a.path ? a.path : undefined);
      case "session_info":
        return this.showSessionInfo();
      case "fork_points":
        return this.forkPoints();
      case "fork":
        return this.fork(String(a.point ?? ""));
      case "sessions":
        return this.sessions(a);
      case "switch_session":
        await this.switchSession(String(a.path ?? ""));
        return {};
      case "files":
        return this.filesOp(a.query, a.limit);
      case "clipboard_image":
        return this.clipboardImage();
      case "attach_image":
        return this.opts.attachments.fromFile(String(a.path ?? ""));
      case "detach_image":
        return this.detachImage(String(a.path ?? ""));
      case "attach_file":
        return this.opts.attachments.attachFile(String(a.path ?? ""), { copy: a.copy === true });
      case "attach_text":
        return this.opts.attachments.fromText(typeof a.text === "string" ? a.text : "", typeof a.name === "string" ? a.name : undefined);
      case "detach_file":
        return this.detachFile(String(a.path ?? ""));
      case "probe_file":
        return this.docPrep.probe(String(a.path ?? ""), typeof a.agent === "string" && a.agent ? a.agent : this.adapter.id);
      case "prepare_file": {
        const rawMode = String(a.mode ?? "auto");
        const mode: DocMode = rawMode === "markitdown" || rawMode === "ocr" || rawMode === "tesseract" ? rawMode : "auto";
        const rawPaused = String(a.pausedPolicy ?? "tesseract");
        const pausedPolicy: DocPausedPolicy = rawPaused === "ask" || rawPaused === "off" ? rawPaused : "tesseract";
        const jobId = typeof a.jobId === "string" && a.jobId ? a.jobId : `doc-${Date.now()}`;
        try {
          return await this.docPrep.prepare(
            {
              path: String(a.path ?? ""),
              mode,
              jobId,
              agent: typeof a.agent === "string" && a.agent ? a.agent : this.adapter.id,
              pausedPolicy,
              allowWake: a.allowWake === true,
              ...(typeof a.maxPages === "number" ? { maxPages: a.maxPages } : {}),
              ...(typeof a.dpi === "number" ? { dpi: a.dpi } : {}),
            },
            (ev) => {
              for (const s of this.sinks) s.docProgress?.(ev);
            },
          );
        } catch (err) {
          if (err instanceof DocPrepError) {
            return { ok: false, code: err.code, error: err.message };
          }
          return { ok: false, code: "convert_failed", error: err instanceof Error ? err.message : String(err) };
        }
      }
      case "cancel_prepare":
        return this.docPrep.cancel(String(a.jobId ?? ""));
      case "preview_attachment":
        return this.opts.attachments.readPreview(String(a.path ?? ""), typeof a.maxBytes === "number" ? a.maxBytes : undefined);
      case "sweep_attachments":
        return this.sweepAttachments(a.open);
      case "history":
        return this.history(a.before, a.limit, { lazyImages: a.lazyImages === true });
      case "materialize_images":
        return this.materializeImages(a.refs, { mode: a.mode === "full" ? "full" : "thumb" });
      case "search":
        return this.timeline.search(String(a.query ?? ""), typeof a.limit === "number" && a.limit > 0 ? Math.min(a.limit, 5000) : 2000);
      case "tool_output":
        return this.toolOutput(a.item);
      case "background_detail": {
        // A strip row opened (v3.9): null when it left the strip.
        const id = String(a.task ?? "");
        return { detail: this.adapter.backgroundDetail?.(id) ?? null };
      }
      case "background_stop": {
        const id = String(a.task ?? "");
        if (!this.adapter.backgroundStop) throw new Error(`${this.agent} can't stop that from here`);
        return { stopped: this.adapter.backgroundStop(id) };
      }
      case "swarm_refresh": {
        const swarm = this.adapter.swarmRefresh ? this.adapter.swarmRefresh() : this.state.swarm;
        return { swarm: swarm ?? null };
      }
      case "swarm_member": {
        const member = String(a.member ?? "");
        const limit = typeof a.limit === "number" && a.limit > 0 ? a.limit : undefined;
        return { detail: this.adapter.swarmMember?.(member, limit) ?? null };
      }
      case "swarm_action": {
        const agent = this.requireAgent();
        if (!agent.swarmAction) throw new Error(`${this.agent} doesn't support swarm actions from here`);
        const req = parseSwarmAction(a);
        await agent.swarmAction(req, async text => { await this.send({ text, noBang: true }, { waitForDelivery: true }); });
        return { ok: true, action: req.action };
      }
      case "swarm_graph": {
        const swarm = this.state.swarm ?? this.adapter.swarmRefresh?.() ?? null;
        if (!swarm) return { graph: null };
        const replaySeq = typeof a.replaySeq === "number" && Number.isSafeInteger(a.replaySeq) ? a.replaySeq : null;
        const graph = writeSwarmGraphSvg(
          swarm,
          { replaySeq, expandAll: a.expandAll === true, hideInactive: a.hideInactive === true },
          this.render.theme,
          this.opts.imageDir ?? null,
        );
        return { graph };
      }
      case "artifact_read": {
        const name = String(a.name ?? "").trim();
        if (!name) throw new Error("artifact_read needs `name`");
        const artifact = this.adapter.readArtifact?.(name) ?? null;
        if (!artifact) throw new Error(`Artifact not found: ${name}`);
        return { artifact };
      }
      case "artifact_review": {
        const agent = this.requireAgent();
        if (!agent.artifactReview) throw new Error(`${this.agent} doesn't support artifact review from here`);
        const req = parseArtifactReviewRequest(a);
        await agent.artifactReview(req, async text => { await this.send({ text, noBang: true }, { waitForDelivery: true }); });
        return { ok: true, action: req.action };
      }
      case "btw_ask":
        return this.btwAsk(String(a.question ?? ""));
      case "btw_follow":
        return this.btwFollow(String(a.thread ?? ""), String(a.question ?? ""));
      case "btw_select":
        return this.btwSelect(a.thread === null || a.thread === undefined ? null : String(a.thread));
      case "btw_cancel":
        return this.btwCancel(String(a.thread ?? ""));
      case "btw_close":
        return this.btwClose(String(a.thread ?? ""));
      case "btw_pane_closed":
        return this.btwCloseAll();
      case "btw_promote":
        return this.btwPromote(String(a.thread ?? ""));
      case "handoff":
        return this.handoff();
      case "handoff_started":
        return this.handoffStarted(String(a.terminal ?? ""));
      case "take_over":
        await this.takeOver();
        return {};
      case "utility": {
        // A terminal utility built-in (/login, /settings…): the argv to run, cwd = the chat's.
        const c = this.state.commands.find((x) => x.source === "builtin" && x.name === String(a.name ?? "") && x.argv);
        if (!c) throw new Error(`${this.agent} has no /${String(a.name ?? "")}`);
        return { argv: c.argv };
      }
      case "resume":
        await this.resume();
        return {};
      case "shutdown":
        setImmediate(() => void this.shutdown());
        return {};
      case "set_theme":
        this.setTheme(a.colors, a.dark);
        return {};
      case "set_plain_mode":
        return this.setPlainMode(a.enabled === true, typeof a.space === "string" ? a.space : a.space === null ? null : undefined);
      case "simplify_item":
        return this.simplifyItem(String(a.item ?? ""), typeof a.space === "string" ? a.space : null, a.force === true);
    }
    throw new Error(`Unknown op: ${name}`);
  }
}
