// The seam between the provider-neutral host core and one agent (docs/dev/providers.md).
//
// An adapter spawns and talks to its agent, turns the agent's records into
// NormalizedEvents, and carries out commands. The core owns everything a user
// sees: phase and settle, items, coalescing, blocks/highlighting/mermaid,
// images on disk, the transcript, OSC 7501, `hc send`, the registry, session
// locks and the built-in slash commands.
import type { ToolDetail, UserSource, StopReason, Usage, NoticeItem, PlanPhase, PlanStep } from "../timeline.ts";
import type { TaskNotificationMeta } from "../envelopes.ts";
import type { ToolMap } from "../tools.ts";
import type { SwarmSnapshot, SwarmMemberTranscript, SwarmActionRequest } from "./antigravity/swarm.ts";
import type { ArtifactEntry, ArtifactReviewAction, ArtifactReviewRequest, ArtifactReviewStatus } from "./antigravity/artifacts.ts";
import type { BtwContext, BtwExchange, BtwState, BtwThread, BtwToolStep } from "../btw-types.ts";
import type { ModUi } from "../modui.ts";
import type { ApiVendor, BillingInfo, BillingKind, ModelHandoffTarget } from "./billing.ts";

export type {
  ToolDetail, UserSource, StopReason, Usage, PlanPhase, PlanStep, TaskNotificationMeta,
  SwarmSnapshot, SwarmMemberTranscript, SwarmActionRequest,
  ArtifactEntry, ArtifactReviewAction, ArtifactReviewRequest, ArtifactReviewStatus,
  BtwContext, BtwExchange, BtwState, BtwThread, BtwToolStep,
  ApiVendor, BillingInfo, BillingKind, ModelHandoffTarget,
};

/** Provider ids. The core treats this as an opaque string; these are the known ones. */
export type ProviderId = "pi" | "claude" | "codex" | "antigravity" | "omp" | (string & {});

/** Base64 image content, as it arrives from the agent. The core saves it to a file. */
export type ImageBlock = { data: string; mimeType: string };

/** Severity of an omp advisor finding (`details.notes[].severity`). */
export type AdvisorSeverity = "blocker" | "concern" | "nit" | "note";

/** One parsed note emitted by an omp advisor (`custom_message`, `customType: "advisor"`). */
export type AdvisorNote = {
  note: string;
  severity: AdvisorSeverity;
  advisor?: string;
  turn?: number;
  turnsAgo?: number;
};

/** Structured omp advisor payload carried on `CustomItem` alongside clean fallback `text`. */
export type AdvisorData = {
  notes: AdvisorNote[];
  delayed?: boolean;
};

/** Internal brand preventing untrusted parsed JSON objects from spoofing a `LazyImage`. */
const LAZY_IMAGE_BRAND = Symbol("herdr.lazyImage");

/**
 * Deferred image reference extracted during transcript history scan.
 * Keeps only lightweight metadata and a byte-range loader in memory; the raw
 * base64 bytes are decoded and cached on disk only when rendered or zoomed.
 */
export type LazyImage = {
  readonly [LAZY_IMAGE_BRAND]?: true;
  lazy: true;
  /** Deterministic content key (SHA-1 hex) for cross-restart caching and dedup. */
  key: string;
  mimeType: string;
  size: { w: number; h: number } | null;
  bytes: number;
  sourcePath?: string;
  name?: string;
  /** Materializes the raw decoded image bytes on demand; returns null if unavailable. */
  load: () => Buffer | null;
};

export type AnyImageBlock = ImageBlock | LazyImage;

/** Constructs a branded, validated `LazyImage` that cannot be forged by `JSON.parse`. */
export function createLazyImage(spec: Omit<LazyImage, "lazy" | typeof LAZY_IMAGE_BRAND>): LazyImage {
  const img: LazyImage = { lazy: true, ...spec };
  Object.defineProperty(img, LAZY_IMAGE_BRAND, { value: true, enumerable: false, configurable: false });
  return img;
}

/** Safe runtime type guard: rejects primitives, null, and unbranded/malformed JSON objects. */
export function isLazyImage(b: unknown): b is LazyImage {
  if (!b || typeof b !== "object") return false;
  const x = b as Record<PropertyKey, unknown>;
  return (
    x[LAZY_IMAGE_BRAND] === true &&
    x.lazy === true &&
    typeof x.key === "string" &&
    x.key.length > 0 &&
    typeof x.mimeType === "string" &&
    x.mimeType.length > 0 &&
    typeof x.load === "function"
  );
}

/**
 * A skill a user message invokes (host/skill.ts). `command`: what the person
 * types to run it again, without the slash (Pi "skill:name", Claude Code and
 * Codex "name"). `path`: its SKILL.md. `body`: what the agent got, when known.
 */
export type SkillRef = { name: string; command: string; path?: string; body?: string };

export type ModelInfo = { provider: string; id: string; name: string; reasoning: boolean; contextWindow: number | null; input: string[] };

export type PermissionMode = { id: string; label: string; description?: string };
/** Non-blocking quota/usage-limit or fatal CLI error warning surfaced above the composer. */
export type QuotaWarning = {
  id: string;
  title: string;
  message: string;
  errorId?: string | null;
  links?: Array<{ label: string; url: string }>;
};

/** protocol.md v3 "ChatState additions". */
export type Capabilities = {
  /** A message mid-run is folded into the current run. */
  steer: boolean;
  /** A message mid-run can wait for the run to end. */
  followUp: boolean;
  /** The picker's levels for the current model; [] = no picker. */
  thinkingLevels: string[];
  /** The catalog's fallback when leaving per-chat Persistent mode. */
  defaultThinking?: string | null;
  /** Local audio blocks for models that advertise audio input. */
  audio?: boolean;
  /** The agent asks for approval itself (`ask` kind "permission"). */
  permissions: boolean;
  /** [] = no mode chip. */
  permissionModes: PermissionMode[];
  /** Statuses and widgets can arrive. */
  extensionUi: boolean;
  compact: boolean;
  /** /compact takes instructions (what the summary keeps). */
  compactInstructions: boolean;
  rename: boolean;
  /** /fork: the adapter has `forkPoints` and `fork`. */
  fork: boolean;
  /** The current model takes images. */
  images: boolean;
  /** usage.cost is meaningful. */
  cost: boolean;
  /** A TUI hand-off exists. */
  tui: boolean;
  /** Runs user `!cmd` / `!!cmd` shell commands directly through the adapter (Pi RPC). */
  bash?: boolean;
  /** `/clone`: duplicate the current session at its current position. */
  clone?: boolean;
  /** `/export [path]`: export the current session to HTML. */
  exportHtml?: boolean;
  /** `/session`: show session info and stats inline. */
  sessionInfo?: boolean;
};

// ---------------------------------------------------------------- background work

/**
 * What the agent runs in the background, as Claude Code's agents panel shows it (claude/background.ts reads it from
 * the session's files). Times in ms, by the host's clock.
 */
export type BackgroundState = "running" | "done" | "failed" | "stopped";

/** A row of the panel. */
export type BackgroundTask = {
  /** The agent's id, or the run's. */
  id: string;
  /** A shell: a command Claude Code runs now (claude/shells.ts); a monitor: a Monitor call's command. */
  kind: "agent" | "workflow" | "shell" | "monitor";
  /** An agent's type ("general-purpose"), a run's name, "shell" or "monitor". */
  name: string;
  /** An agent's task (the description it was given), a shell's command; null for a run. */
  title: string | null;
  /** What it does now: an agent's last tool call (its description, command, file…), a run's agents at work (their labels). */
  activity: string | null;
  /** The branch of the worktree an agent works in, when it has one of its own. */
  worktree: string | null;
  state: BackgroundState;
  startedAt: number;
  endedAt: number | null;
  /** A run's agents that answered, failed, and started; null for an agent. */
  done: number | null;
  failed: number | null;
  total: number | null;
  /** As the TUI counts them; null before the first model call. */
  tokens: number | null;
};

/** `at`: the host's time when it was read (a client works out the elapsed times from it). */
export type Background = { at: number; tasks: BackgroundTask[]; shells: number; monitors: number };

/**
 * One background task opened (protocol `background_detail`): a shell's output so far; an agent's last steps and words; a
 * run's agents. Read when asked, for the person's own view; never logged.
 */
export type BackgroundDetail = {
  id: string;
  kind: BackgroundTask["kind"];
  state: BackgroundState;
  /** A shell's command, an agent's task. */
  title: string | null;
  /** A shell's or monitor's output, its end (`cut`: earlier output not sent); null for others. */
  output: string | null;
  cut: boolean;
  /** Where the whole output is (a shell's output file). */
  outputFile: string | null;
  /** An agent's steps, oldest first: each tool call's title, and its words between them. */
  steps: { kind: "tool" | "text"; text: string }[];
  /** A run's agents (optional phase, live tool activity, and start timestamp while running). */
  agents: {
    label: string;
    state: "running" | "done" | "failed" | "stopped";
    phase?: string | null;
    activity?: string | null;
    startedAt?: number | null;
  }[];
  /** It can be stopped from here (a running shell). */
  stoppable: boolean;
};

// ---------------------------------------------------------------- asks

export type PermissionChoice = {
  id: string;
  label: string;
  kind: "allow" | "allow_always" | "deny" | "other";
  description?: string;
  /** Selecting this choice opens an interactive TUI screen in the attached terminal (flip to it, return when done). */
  openTerminal?: boolean;
  /** Whether a deny choice accepts an optional follow-up reason message (defaults to true). */
  takesReason?: boolean;
};
export type BooldeckCard = {
  name: string;
  title: string;
  context?: string;
  mermaid?: string;
  image?: string;
  imageAlt?: string;
};

export type Question = {
  id: string;
  header?: string;
  question: string;
  /** Optional rich context lines above the question (e.g. omp HTML form `<p>`, `<ul>`, `<pre>`). */
  context?: string;
  /** Control kind for omp HTML forms and `<booldeck>` triage cards (omitted = classic option list). */
  inputType?: "radio" | "checkbox" | "select" | "text" | "number" | "textarea" | "booldeck";
  placeholder?: string;
  defaultValue?: string;
  required?: boolean;
  /** When `inputType === "booldeck"`, the swipe/triage card deck. */
  booldeck?: { yesLabel: string; noLabel: string; cards: BooldeckCard[] };
  /**
   * `recommended`: the agent suggests this option (the card starts on it).
   * `preview`: what the option would do, in lines meant for a monospace box (AskUserQuestion's preview).
   */
  options: { label: string; value?: string; description?: string; recommended?: boolean; preview?: string }[];
  multiSelect: boolean;
  allowOther: boolean;
};

/**
 * One shape for extension dialogs, permission prompts and questions. Text may
 * hold ANSI; the core strips it. `timeoutAt`: the agent resolves the ask
 * itself then, and the core drops it.
 */
export type Ask =
  /** Extension dialogs (Pi): a select answers `value` (one of `options`), a confirm `confirmed`, input/editor `value`. */
  | { id: string; kind: "select" | "confirm" | "input" | "editor"; title: string; message?: string; options?: string[]; placeholder?: string; prefill?: string; timeoutAt?: number }
  | {
      id: string; kind: "permission"; title: string; message?: string;
      /** What will run. The core classifies it like a tool card header. */
      tool?: { name: string; args?: unknown; callId?: string };
      choices: PermissionChoice[];
      timeoutAt?: number;
    }
  | { id: string; kind: "questions"; title: string; questions: Question[]; timeoutAt?: number; nonBlocking?: boolean }
  | { id: string; kind: "artifact"; title: string; artifacts: ArtifactEntry[]; timeoutAt?: number };

/** The core validates an answer against its ask before passing it on. */
export type AskAnswer =
  | { cancelled: true }
  | { confirmed: boolean }
  | { value: string }
  | { choice: string; message?: string }
  | { answers: Record<string, string | string[]>; notes?: Record<string, string> }
  | { artifactAction: ArtifactReviewAction; artifact?: string; message?: string };

// ---------------------------------------------------------------- events

/** A block of a finished assistant message, at its content index. */
export type AssistantBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "toolCall"; callId: string; name: string; args: unknown };

/**
 * Fields every event may carry:
 * - `ts`: when it happened (history replay); live events use the time they arrive.
 * - `parent`: the callId of the tool call (a subagent) whose run produced it. The core nests the item under that tool's card.
 */
type Common = { ts?: number; parent?: string };

export type NormalizedEvent = Common &
  (
    // ---- run
    /** A run began. The core decides whether it was prompted or autonomous. */
    | { type: "run_started" }
    /** The run is over: nothing is running or queued. */
    | { type: "run_settled"; aborted: boolean }
    /** Why an autonomous run started ("Started by …"); shown once per run. */
    | { type: "run_cause"; text: string }
    /** One model turn inside the run ended (the core refreshes usage). */
    | { type: "turn_end" }
    /** `steeringIds`/`followUpIds`, aligned with the texts: the host's message id of each (`prompt`'s `id`), null = not the host's. */
    | { type: "queue_changed"; steering: string[]; followUp: string[]; steeringIds?: (string | null)[]; followUpIds?: (string | null)[] }
    /**
     * The agent did something. Emit one per agent record that isn't UI-only
     * (dialogs, statuses, notifications): the core's hung-command hint counts them.
     */
    | { type: "heartbeat" }

    // ---- messages
    /**
     * A user message the agent accepted. `clientId` is the host's message id
     * (`prompt`'s `id`) when it is the echo of one the host sent: the core
     * confirms that message's item. Without `clientId` or `source` it is from
     * elsewhere (the agent's own, an extension, another client). `skill`: the
     * skill it invokes, when the adapter knows it; `text` is then only what
     * the person wrote after it. Without it the core checks `text` itself.
     */
    | { type: "user_message"; text: string; images: number; imageBlocks?: AnyImageBlock[]; source?: UserSource; from?: string; via?: string; taskNotification?: TaskNotificationMeta; clientId?: string; skill?: SkillRef }
    /**
     * A message whose `prompt()` returned `"started"`, but which the underlying TUI
     * never accepted (e.g. swallowed by an inline TUI overlay or dropped paste).
     * Rolls back the optimistic timeline item, settles `expectRun`, and retains the draft.
     */
    | { type: "send_failed"; clientId: string; reason: string }
    /** Custom (extension) message, shown as its own item. `advisor` carries structured omp advisor notes. */
    | { type: "custom"; customType: string; text: string; advisor?: AdvisorData }
    | { type: "assistant_start" }
    | { type: "assistant_block_start"; index: number; kind: "text" | "thinking" }
    | { type: "assistant_delta"; index: number; kind: "text" | "thinking"; delta: string }
    /** `text`, when given, replaces what streamed. */
    | { type: "assistant_block_end"; index: number; kind: "text" | "thinking"; text?: string }
    /**
     * One assistant message (one model call) is complete. `content` is
     * authoritative, indexed like the deltas (null = a block with nothing to
     * show). `model` is "provider/id".
     */
    | { type: "assistant_end"; content: (AssistantBlock | null)[]; stopReason?: StopReason; error?: string; model?: string; usage?: Usage; durationMs?: number }

    // ---- tools
    /** A tool call is being written by the model (`index` = its content index). */
    | { type: "tool_call_start"; index: number; callId: string; name: string }
    | { type: "tool_call_delta"; index: number; delta: string }
    /** The call is complete; not running yet. */
    | { type: "tool_call"; index?: number; callId: string; name: string; args: unknown; label?: string }
    /** A better title for a call than its input gives (Claude Code's Code Mode Poll: the scripts it waits for, claude/repl.ts). */
    | { type: "tool_label"; callId: string; label: string }
    | { type: "tool_started"; callId: string; name: string; args?: unknown }
    /** `output` is the whole output so far, not a delta. */
    | { type: "tool_progress"; callId: string; name: string; args?: unknown; output?: string }
    /**
     * `result` is the agent's native result, read by the shared tool
     * classifier (exit codes, diffs). `declined`: permission denied or blocked
     * by a rule. `lostBytes`: the result was too large to receive.
     */
    | {
        type: "tool_ended"; callId: string; name: string; args?: unknown; isError: boolean; declined?: boolean;
        output: string; images?: AnyImageBlock[]; result?: unknown; durationMs?: number; lostBytes?: number;
      }
    /** What the agent runs in the background now (Claude Code's agents panel: claude/background.ts); null: nothing. */
    | { type: "background"; background: Background | null }
    /** Live Antigravity `/swarm` state; null when no swarm is active for this conversation. */
    | { type: "swarm"; swarm: SwarmSnapshot | null }
    /** Conversation artifacts tracked for review/approval (metadata only; content fetched on demand). */
    | { type: "artifacts"; artifacts: ArtifactEntry[] }
    /** Live `/btw` side-question state; null when no side questions are open. */
    | { type: "btw"; btw: BtwState | null }
    /** The agent's plan: it replaces the chat's plan. No steps: the plan is gone. */
    | { type: "plan"; parent?: undefined; explanation?: string; steps: PlanStep[]; phases?: PlanPhase[] }
    /** A subagent's plan: a card in the group of its `parent`, replaced in place per `key`. */
    | { type: "subagent_plan"; key: string; parent: string; explanation?: string; steps: PlanStep[]; phases?: PlanPhase[] }

    // ---- asks
    | { type: "ask"; ask: Ask }
    /** The agent withdrew or resolved an ask itself. */
    | { type: "ask_closed"; id: string }

    // ---- decoration
    /** `text: null` removes it. */
    | { type: "status"; key: string; text: string | null }
    | { type: "widget"; key: string; placement: "aboveEditor" | "belowEditor"; lines: string[] | null }
    | { type: "title"; text: string | null }
    | { type: "editor_text"; text: string | null }
    /** `warning: null` clears an active quota/usage-limit card above the composer. */
    | { type: "quota_warning"; warning: QuotaWarning | null }
    /** Live working status/thinking text from the agent's TUI (e.g. Antigravity); null clears it. */
    | { type: "activity_text"; text: string | null }
    /** Appends an activity log entry (e.g. live swarm worker thinking or board posts) without replacing the coordinator's live ticker. */
    | { type: "activity_entry"; text: string; kind?: "status" | "tool" }
    /** `once: "run"`: at most one such notice per run. */
    | { type: "notice"; level: NoticeItem["level"]; source: NoticeItem["source"]; text: string; once?: "run" }
    /** A passing message for the person (a mod's `$.ui.toast`): a toast, not a timeline item. */
    | { type: "toast"; level: "info" | "warning" | "error"; text: string }
    /** What the agent's mods draw now (Claude Code: panes and the band above the prompt); null: nothing. */
    | { type: "mod_ui"; ui: ModUi | null }

    // ---- session
    /**
     * Omitted fields are unchanged. `file` is what the session lock and hand-off use.
     * `reload`: the agent is on another session now (not one the core asked for): its history replaces the timeline.
     */
    | { type: "session"; id?: string | null; file?: string | null; name?: string | null; reload?: boolean }
    | { type: "model"; model: ModelInfo }
    | { type: "billing"; billing: BillingInfo | null }
    | { type: "thinking"; level: string }
    | { type: "permission_mode"; mode: string | null }
    | { type: "capabilities"; capabilities: Partial<Capabilities> }
    | { type: "version"; version: string | null }
    | { type: "limits"; limits: PlanLimits }
    | { type: "compaction"; phase: "start"; reason: "manual" | "overflow" | "auto" }
    | { type: "compaction"; phase: "end"; outcome: "done" | "aborted" | "failed"; tokensBefore?: number; tokensAfter?: number; error?: string }
    | { type: "retry"; phase: "start"; attempt: number; maxAttempts: number | null; delayMs: number; error: string }
    | { type: "retry"; phase: "end"; success: boolean; attempt: number | null; error?: string }

    // ---- lifecycle
    /** The agent process is gone. Reported once; not after `dispose`. */
    | { type: "exited"; code: number | null; signal: string | null; stderrTail: string; spawnError?: string; command?: string }
  );

export type EventOf<T extends NormalizedEvent["type"]> = Extract<NormalizedEvent, { type: T }>;

// ---------------------------------------------------------------- commands

export type PromptMode = "auto" | "steer" | "followUp";

/**
 * "started": a run begins; "handled": the agent answered without a run (a
 * local command); "queued": it waits for the current run.
 */
export type Disposition = "started" | "handled" | "queued" | (string & {});

export type AgentCommand = { name: string; description: string; source: "extension" | "prompt" | "skill" };
export type AgentModel = {
  persistent?: boolean;
  provider: string;
  id: string;
  name: string;
  reasoning: boolean;
  enabled: boolean;
  available?: boolean;
  /** Billing mode for this model option (`oauth`, `api`, `local`, `team`). */
  billing?: BillingKind;
  /** Present when selecting this model crosses a single-auth harness boundary and requires a guided tab handoff. */
  handoff?: ModelHandoffTarget;
};
/**
 * A saved session. `cwd`: the folder it ran in (null when the agent doesn't say);
 * `messageCount`: null when the agent's list doesn't count them (Codex).
 */
export type SessionInfo = { path: string; name: string | null; firstMessage: string; modified: number; messageCount: number | null; cwd: string | null };
/** Which sessions /resume lists: this chat's folder, or every folder (Pi's Tab in its own picker). */
export type SessionScope = "cwd" | "all";
/**
 * Where /resume's sessions come from (the core lists and searches them: host/sessions.ts).
 * `files`: session files the core reads with `describe` (synchronous, one file at a
 * time; it keeps the result until the file's size or mtime changes); `current` is the
 * session open now, null before one. `agent`: the agent lists them itself, every one, newest first (Codex's thread/list).
 */
export type SessionSource =
  | { kind: "files"; files(current: string | null, scope: SessionScope): string[]; describe(path: string): SessionInfo | null }
  | { kind: "agent"; list(scope: SessionScope): Promise<SessionInfo[]> };
export type UsageInfo = { contextTokens: number | null; contextWindow: number | null; percent: number | null; cost: number | null };
export type SessionStatsInfo = {
  sessionId: string | null;
  sessionFile: string | null;
  userMessages: number;
  assistantMessages: number;
  toolCalls: number;
  toolResults: number;
  totalMessages: number;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
  cost: number | null;
  contextUsage: { tokens: number | null; contextWindow: number | null; percent: number | null } | null;
};

/** Errors from commands. `agentExited`: the agent went away before answering (the exit is reported separately). */
export class AgentError extends Error {
  agentExited: boolean;
  /** The agent refused the session because another process writes it (Codex "active writer"). */
  sessionBusy: boolean;
  constructor(message: string, agentExited = false, sessionBusy = false) {
    super(message);
    this.agentExited = agentExited;
    this.sessionBusy = sessionBusy;
  }
}

/** What the core lets an adapter see. Bound to one `start`: events from an older process are dropped. */
export interface AdapterHost {
  emit(ev: NormalizedEvent): void;
  log(msg: string): void;
  /** A run is active (run_started seen, not settled). */
  readonly running: boolean;
  /** The core's phase is "working" (a run is active or one is expected). */
  readonly working: boolean;
}

export type StartInfo = {
  /** The agent is mid-run already (reattached to a busy session). */
  streaming: boolean;
  /** The session has messages to load with `history()`. */
  hasHistory: boolean;
};

export interface ProviderAdapter {
  readonly id: ProviderId;
  /** Display name: "Pi", "Claude Code", "Codex". */
  readonly name: string;
  /** Initial capabilities; `capabilities` events update them. */
  readonly capabilities: Capabilities;
  /** Its tools for the shared classifier (host/tools.ts): names and the hooks only it needs. */
  readonly tools: ToolMap;
  /** The agent process is up. */
  readonly alive: boolean;

  /**
   * Spawn the agent on `session` (null = a new one). Emits `version`,
   * `session`, `model` and `thinking` events as they become known. Resolves
   * when the agent answers; rejects when it doesn't start (an `exited` event
   * follows if the process died).
   */
  start(session: string | null, host: AdapterHost): Promise<StartInfo>;
  /** Close stdin, wait, then kill the process tree. No `exited` event follows. */
  dispose(): Promise<void>;
  /** Synchronous last resort (process exit handlers). */
  kill(): void;
  /** Optional: the core adopted the run `start` reported (`streaming`); watch for its end. */
  watchRun?(): void;

  // ---- turns
  /** `id`: the host's id for this message; the adapter puts it on the message's echo (`user_message.clientId`) and queue entries. */
  prompt(p: { id: string; text: string; images: ImageBlock[]; audio?: string[]; mode: PromptMode; busy: boolean; noBang?: boolean }): Promise<{ disposition: Disposition }>;
  /** Drops queued messages and returns their text (for the composer). Called before `abort`. */
  clearQueue(): Promise<string[]>;
  /**
   * Optional: the agent lets the host take back this queued message (the host's
   * id, from `prompt`) now. Without it, no queued message can be removed.
   */
  canRemoveQueued?(id: string): boolean;
  /** Takes the queued message back. Resolves false when the agent already took it. It emits the new `queue_changed`. */
  removeQueued?(id: string): Promise<boolean>;
  /**
   * Optional: the agent can flush/deliver queued steering message(s) immediately
   * without waiting for the current turn to end. Without it, no "Send now" control shows.
   */
  canSendQueuedNow?(): boolean;
  /**
   * Ask the agent to deliver queued steering message(s) immediately.
   * `id`: optional host message id when triggered for a specific entry.
   * Resolves true if delivered, false if nothing was waiting.
   */
  sendQueuedNow?(id?: string): Promise<boolean>;
  /** Stops the run. Fire and forget: `run_settled` follows. */
  abort(): void;
  /**
   * Optional: the agent answers `question` beside its running turn, about the message `id` just sent into it
   * (quick-reply.ts). Resolves null when there is no answer (the turn read the message first). Returns null when
   * this agent can't, and the host then writes the reply another way.
   */
  quickReply?(p: { id: string; question: string }): Promise<string | null> | null;
  /** Optional: true while a user-initiated `!` shell command is still running in the attached terminal. */
  bangActive?(): boolean;
  /** Optional: one background task's detail (`background` events' tasks), or null when it isn't known (any more). */
  backgroundDetail?(id: string): BackgroundDetail | null;
  /** Optional: stops a background task that `backgroundDetail` calls stoppable. Resolves false when it can't. */
  backgroundStop?(id: string): boolean;
  /** Optional: reads a swarm member's bounded live transcript. */
  swarmMember?(member: string, limit?: number): SwarmMemberTranscript | null;
  /** Optional: forces a fresh swarm snapshot read. */
  swarmRefresh?(): SwarmSnapshot | null;
  /** Optional: runs a validated swarm steering/lifecycle action via the attached agent. */
  swarmAction?(req: SwarmActionRequest, send: (text: string) => Promise<void>): Promise<void>;
  /** Optional: reads one conversation artifact's bounded Markdown content safely from disk. */
  readArtifact?(name: string): ArtifactEntry | null;
  /** Optional: submits an artifact review decision (`approve`, `approve_all`, `reject`, `comment`, `dismiss`). */
  artifactReview?(req: ArtifactReviewRequest, send: (text: string) => Promise<void>): Promise<void>;
  /** Optional: live provider context so the host's `/btw` manager can fork this conversation read-only. */
  btwContext?(): BtwContext;
  /** Optional: provider-owned `/btw` lifecycle (Antigravity native TUI `/btw` + side-transcript watcher). */
  btwAsk?(question: string): Promise<BtwThread>;
  btwFollow?(threadId: string, question: string): Promise<BtwThread>;
  btwSelect?(threadId: string | null): void;
  btwCancel?(threadId: string): Promise<void>;
  btwClose?(threadId: string): Promise<void>;
  btwCloseAll?(): Promise<void>;
  btwPromote?(threadId: string): Promise<ForkToTabPlan>;
  answer(askId: string, answer: AskAnswer): void;

  // ---- queries
  /** The normalized events that rebuild the current session's timeline. */
  history(): Promise<NormalizedEvent[]>;
  /**
   * /resume's sessions: this cwd's, or with `all` every folder's. The core keeps only
   * this folder's for `cwd`, by `SessionInfo.cwd` (a Pi --session-dir holds every folder's).
   */
  readonly sessions: SessionSource;
  listModels(): Promise<AgentModel[]>;
  commands(): Promise<AgentCommand[]>;
  usage(): Promise<UsageInfo>;
  /**
   * The argv of the agent's own TUI on this session, run in the chat's cwd.
   * `handoffFile`: where the TUI reports the session it is on (Pi's lock
   * extension reads HERDR_CHAT_HANDOFF), so the chat resumes that one.
   */
  tuiCommand(session: string, ctx?: { handoffFile?: string | null }): string[];
  /**
   * Optional: the agent's own guard. A live agent process (not this adapter's)
   * that has `session` open, e.g. Claude Code's ~/.claude/sessions registry.
   */
  sessionHolder?(session: string): { pid: number } | null;
  /**
   * Optional: a terminal utility for a built-in that runs outside the chat
   * ("login", "settings", "scoped-models"), or null when the agent has none.
   * The core lists only the built-ins this returns an argv for.
   */
  utilityCommand?(name: string): string[] | null;
  /**
   * Optional: the agent's commands that work only in its own TUI (Pi: tree,
   * export, hotkeys). The chat lists them; picked, it opens the TUI on this
   * session and types `/<name>` there (or `tuiInput(name)`).
   */
  tuiCommands?(): { name: string; description: string }[];
  readonly tuiOnlyCommands?: string[];
  /**
   * Optional: what the chat types into the agent's terminal once it is idle,
   * for a built-in that opens one (a utility, a TUI command), so
   * the person lands on that screen (Pi: "/login"). Null: nothing.
   */
  tuiInput?(name: string): string | null;
  /**
   * Optional: the cause of an autonomous run that a user message nobody sent
   * started (Pi: an extension's sendUserMessage). Without it, and without a
   * `run_cause`, the run reads "<name> started a run on its own."
   */
  readonly unsentMessageCause?: string;

  // ---- settings and sessions (each emits the events for what changed)
  setModel(provider: string, id: string): Promise<void>;
  setThinking(level: string): Promise<void>;
  /**
   * Optional (the terminal view): a command the chat typed into the agent's TUI opened a screen there
   * (a picker, a list); resolves `{back: true}` once the TUI shows its prompt again, `{back: false}`
   * when the command opened nothing there, the wait gave up, or a newer one replaced it.
   */
  awaitPrompt?(): Promise<{ back: boolean }>;
  setPermissionMode(mode: string): Promise<void>;
  /**
   * Optional: what the person did in something the agent's mods drew (protocol.md v3.10): `press`,
   * `input`, `select`, `close`, `show`, `focus`, `viewport`. Resolves with the op's data.
   */
  modUi?(action: string, args: Record<string, unknown>): Promise<unknown>;
  /** Resolves when compaction is done; rejects when it fails. */
  compact(instructions?: string): Promise<void>;
  newSession(): Promise<void>;
  switchSession(path: string): Promise<void>;
  setName(name: string): Promise<void>;
  /** Optional, with `clone`: duplicates the current session at its current position and switches to it. */
  cloneSession?(): Promise<void>;
  /** Optional, with `exportHtml`: exports the current session to an HTML file and returns its path. */
  exportHtml?(outputPath?: string): Promise<{ path: string }>;
  /** Optional, with `sessionInfo`: returns structured session stats for inline `/session` output. */
  sessionInfo?(): Promise<SessionStatsInfo>;

  // ---- fork (the person's messages, then a new session from before one of them)
  /** Optional, with `fork`: the person's messages in this session, oldest first. */
  forkPoints?(): Promise<ForkPoint[]>;
  /**
   * Switches to a new session holding everything before that message (the
   * one it was forked from stays as it was), and resolves with the message's
   * text for the composer. Emits the `session` events, like `switchSession`.
   */
  fork?(point: string): Promise<{ text: string }>;
  /**
   * Optional: `/fork <task>` is the agent's own command, typed to it as it is (Claude Code's: a copy of the
   * conversation works on the task in the background); `/fork` with nothing after it is still the chat's.
   */
  readonly agentForkTask?: boolean;

  // ---- fork queued message into a sibling tab (leaves the live run undisturbed)
  /** Optional: true when a queued message can be forked into a new sibling tab right now. */
  canForkQueued?(): boolean;
  /** Optional: true when `planForkToTab` performs a native conversation fork (false: transcript-linked new tab). */
  readonly nativeForkToTab?: boolean;
  /** Optional: prepare a sibling tab launch plan for a popped queued message. */
  planForkToTab?(p: { text: string; images: ImageBlock[]; imagePaths: string[] }): Promise<ForkToTabPlan>;
}

/** Launch plan for forking a queued message into a sibling tab and sending it immediately. */
export type ForkToTabPlan =
  | { kind: "terminal"; argv: string[]; folder: string; name: string; nativeFork: boolean }
  | {
      kind: "chat";
      provider: string;
      cwd: string;
      /** Forked session file to resume (e.g. Codex/Pi), or null when `forkFrom` forks on start (Claude). */
      session?: string | null;
      /** Source session file for providers that fork via CLI flags on start (Claude `--fork-session`). */
      forkFrom?: string | null;
      /** Queued prompt text and image paths to send immediately once the forked chat starts. */
      text: string;
      images: string[];
      nativeFork: boolean;
    };

/** A message the session can be forked before: the agent's id for it, and its text as typed. */
export type ForkPoint = { id: string; text: string };

export type AdapterOptions = {
  cwd: string;
  /** The agent's command (`pi`, `claude`, `codex`, or a test double). */
  command: string;
  /** Extra arguments for the agent (after `--` on the host's command line). */
  args: string[];
  /** Optional source session file to fork from on first start (native Claude `--fork-session`). */
  forkFrom?: string | null;
  log: (msg: string) => void;
};

/** One plan limit as Claude Code hands it to a status line: the % used (0-100) and its reset (seconds since 1970). */
export interface PlanWindow { used_percentage: number; resets_at: number | null }
/** The plan limits the agent last reported, by window (Claude Code's `rate_limit_event`). */
export interface PlanLimits { five_hour?: PlanWindow; seven_day?: PlanWindow }
