// Pi as a provider: `pi --mode rpc`. Spawns and supervises Pi, turns its RPC
// events and `get_messages` history into normalized events, and carries out
// the core's commands. The settle fallback (a `get_state` probe after a quiet
// spell) lives here because it is Pi's.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname } from "node:path";
import { PiProcess } from "./rpc.ts";
import type { PiRecord, Oversized } from "./rpc.ts";
import { contentText, echoText, countImages, imageBlocks, resultText, resultImages } from "./content.ts";
import { agentDir, clonePiSessionForFork, describeSession, readPiEntriesFrom, readSettings, sessionDirs } from "./sessions.ts";
import { activeBranchEntries, PiSessionFollower } from "./items.ts";
import { probeLocalModelAvailability } from "./models.ts";
import { jsonlFiles } from "../../jsonl.ts";
import { newId } from "../../timeline.ts";
import type {
  ProviderAdapter, AdapterHost, AdapterOptions, Capabilities, StartInfo, NormalizedEvent, AssistantBlock, AskAnswer, ImageBlock, BtwContext,
  ModelInfo, AgentCommand, AgentModel, SessionSource, UsageInfo, SessionStatsInfo, PromptMode, Disposition, StopReason, Usage, EventOf, ForkPoint, ForkToTabPlan,
} from "../types.ts";
import { PI_TOOLS } from "./tools.ts";
import { resolvePiBilling } from "../billing.ts";
import { userText } from "./skill.ts";
import { typedText } from "../../skill.ts";
import { isSystemEnvelope } from "../../envelopes.ts";

/** A message as the person typed it: Pi's expanded skill block back to `/skill:name rest`. */
const typed = (text: string) => {
  const u = userText(text);
  return typedText(u.text, u.skill);
};

type Rec = Record<string, any>;

export const PI_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"];

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}
function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

export function mapModel(m: Rec | undefined | null): ModelInfo | null {
  if (!m || typeof m !== "object" || typeof m.id !== "string") return null;
  return {
    provider: String(m.provider ?? ""),
    id: m.id,
    name: String(m.name ?? m.id),
    reasoning: m.reasoning === true,
    contextWindow: typeof m.contextWindow === "number" ? m.contextWindow : null,
    input: Array.isArray(m.input) ? m.input.map(String) : ["text"],
  };
}

/** Whether `provider/id` matches Pi's `enabledModels` patterns (globs, `:level` suffixes). */
export function modelEnabled(patterns: unknown, provider: string, id: string): boolean {
  if (!Array.isArray(patterns)) return false;
  const full = `${provider}/${id}`;
  for (const raw of patterns) {
    if (typeof raw !== "string") continue;
    const candidates = [raw, raw.replace(/:(off|minimal|low|medium|high|xhigh|max)$/, "")];
    for (const p of candidates) {
      if (p === full || p === id) return true;
      if (p.includes("*")) {
        const re = new RegExp("^" + p.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$");
        if (re.test(full) || re.test(id)) return true;
      }
    }
  }
  return false;
}

/** Pi message usage in protocol form (`cost` is Pi's `cost.total`). */
function usageOf(m: Rec): Usage | undefined {
  const u = m.usage;
  if (!u || typeof u !== "object") return undefined;
  const n = (v: unknown) => num(v) ?? 0;
  const cost = typeof u.cost === "object" && u.cost ? num(u.cost.total) ?? null : num(u.cost) ?? null;
  return { input: n(u.input), output: n(u.output), cacheRead: n(u.cacheRead), cacheWrite: n(u.cacheWrite), cost };
}

/** A finished Pi assistant message → `assistant_end`. */
export function assistantEnd(m: Rec): EventOf<"assistant_end"> {
  const raw: Rec[] = Array.isArray(m.content) ? m.content : typeof m.content === "string" ? [{ type: "text", text: m.content }] : [];
  const content: (AssistantBlock | null)[] = raw.map((b) => {
    if (!b || typeof b !== "object") return null;
    if (b.type === "text") return { type: "text", text: String(b.text ?? "") };
    if (b.type === "thinking") return { type: "thinking", text: String(b.thinking ?? "") };
    if (b.type === "toolCall") return { type: "toolCall", callId: String(b.id), name: String(b.name ?? "tool"), args: b.arguments };
    return null;
  });
  let stopReason = str(m.stopReason) as StopReason | undefined;
  const error = str(m.errorMessage);
  // Pi 1.5 ends an aborted request with stopReason "error" and "This operation was aborted".
  if (stopReason === "error" && error && /\babort(ed)?\b/i.test(error)) stopReason = "aborted";
  const usage = usageOf(m);
  const durationMs = num(m.durationMs);
  const model = str(m.provider) && str(m.model) ? `${m.provider}/${m.model}` : undefined;
  return {
    type: "assistant_end", content,
    ...(stopReason ? { stopReason } : {}), ...(error ? { error } : {}), ...(model ? { model } : {}),
    ...(usage ? { usage } : {}), ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

/** `get_messages` → the events that rebuild the timeline. */
export function historyEvents(messages: Rec[]): NormalizedEvent[] {
  const out: NormalizedEvent[] = [];
  for (const m of messages) {
    const ts = num(m.timestamp) ?? Date.now();
    switch (m.role) {
      case "user": {
        const parsed = userText(contentText(m.content));
        out.push({ type: "user_message", ...parsed, images: countImages(m.content), imageBlocks: imageBlocks(m.content), source: isSystemEnvelope(parsed.text) ? "system" : "composer", ts });
        break;
      }
      case "assistant":
        out.push({ ...assistantEnd(m), ts });
        break;
      case "toolResult": {
        const result = { content: m.content, details: m.details };
        const durationMs = num(m.durationMs);
        out.push({
          type: "tool_ended", callId: String(m.toolCallId), name: str(m.toolName) ?? "tool", isError: m.isError === true,
          output: resultText(result), images: resultImages(result), result, ...(durationMs !== undefined ? { durationMs } : {}), ts,
        });
        break;
      }
      case "custom":
        if (m.display !== false) out.push({ type: "custom", customType: str(m.customType) ?? "custom", text: contentText(m.content), ts });
        break;
      case "bashExecution": {
        const callId = newId("you-bash"); // "you-": the person's run, a card of its own (rows.js)
        const args = { command: m.command };
        const output = String(m.output ?? "");
        const first = String(m.command ?? "").split(/\r?\n/, 1)[0] ?? "";
        const label = m.excludeFromContext === true ? `$ ${first} (not in context)` : undefined;
        out.push({ type: "tool_call", callId, name: "bash", args, ...(label ? { label } : {}), ts });
        out.push({
          type: "tool_ended", callId, name: "bash", isError: m.cancelled === true || (m.exitCode ?? 0) !== 0, output,
          result: { content: [{ type: "text", text: output }], structuredContent: { exit_code: m.exitCode ?? null } }, ts,
        });
        break;
      }
      case "compactionSummary":
        out.push({ type: "notice", level: "info", source: "compaction", text: `Compacted the conversation (${Math.round((num(m.tokensBefore) ?? 0) / 1000)}k tokens before).`, ts });
        break;
      case "branchSummary":
        out.push({ type: "notice", level: "info", source: "host", text: "Continued from another branch.", ts });
        break;
    }
  }
  return out;
}

export class PiAdapter implements ProviderAdapter {
  readonly id = "pi";
  readonly name = "Pi";
  readonly tools = PI_TOOLS;
  readonly capabilities: Capabilities = {
    steer: true, followUp: true, thinkingLevels: PI_THINKING_LEVELS, permissions: false, permissionModes: [],
    extensionUi: true, compact: true, compactInstructions: true, rename: true, fork: true, images: true, cost: true, tui: true,
    bash: true, clone: true, exportHtml: true, sessionInfo: true,
  };
  private opts: AdapterOptions;
  private proc: PiProcess | null = null;
  private host: AdapterHost | null = null;
  private sessionFile: string | null = null;
  private currentModel: ModelInfo | null = null;
  private currentThinking: string | null = null;
  private activity = 0;
  private probeTimer: NodeJS.Timeout | null = null;
  /**
   * The host's messages Pi hasn't echoed yet, oldest first. Pi has no message
   * ids, so its echoes are matched in the order it delivers them: a prompt at
   * once, then steers, then follow-ups (Pi drains the steers before a follow-up).
   */
  private unechoed: { id: string; kind: "prompt" | "steer" | "followUp"; text: string; images: ImageBlock[] }[] = [];
  /** Every entry of Pi's last queue_update is one of ours: a steer can be taken back (clear, re-add the others). */
  private queueOurs = false;
  /** Number of steering messages reported by Pi's last `queue_update`. */
  private steeringCount = 0;
  /** Open extension UI asks (`select`/`confirm`/`input`/`editor`): Send immediately waits until answered. */
  private openAsks = new Set<string>();
  /** True while Pi is compacting (Send immediately waits for compaction to finish). */
  private compacting = false;
  /** True while `sendQueuedNow` runs `clear_queue -> abort -> prompt` so the internal abort stays inside the active run. */
  private sendingNow = false;
  /** In-flight `sendQueuedNow` promise so concurrent `prompt()` calls wait until the new run starts. */
  private sendNowInFlight: Promise<unknown> | null = null;
  /** Steers rescued by `sendQueuedNow` while awaiting `abort`; returned by `clearQueue()` if the user presses Esc. */
  private rescuedSteers: { id: string | null; text: string; images: ImageBlock[] }[] = [];
  /** Set by `abort()`/`clearQueue()`/`dispose()` to cancel an in-flight `sendQueuedNow` before it re-prompts. */
  private sendNowCancelled = false;
  /** Set when `agent_settled` arrived during `sendingNow` and was absorbed; emitted if re-prompting doesn't start a run. */
  private suppressedSettle = false;
  /** Queue mutations (removals and send-now) run one at a time so `clear_queue` sequences never interleave. */
  private queueOp: Promise<unknown> = Promise.resolve();
  /** Active user `!cmd` / `!!cmd` shell executions, keyed by Pi RPC request id for `bash_execution_update`. */
  private activeBangs = new Map<string, { callId: string; command: string; output: string; startedAt: number }>();

  constructor(opts: AdapterOptions) {
    this.opts = opts;
  }

  get alive(): boolean {
    return !!this.proc && !this.proc.exited;
  }

  private emit(ev: NormalizedEvent): void {
    this.host?.emit(ev);
  }

  private require(): PiProcess {
    if (!this.proc) throw new Error("Pi is not running. Use /reload to restart it.");
    return this.proc;
  }

  // ---------------------------------------------------------------- lifecycle

  async start(session: string | null, host: AdapterHost): Promise<StartInfo> {
    this.host = host;
    this.unechoed = [];
    this.queueOurs = false;
    this.steeringCount = 0;
    this.openAsks.clear();
    this.compacting = false;
    this.sendingNow = false;
    this.sendNowInFlight = null;
    this.rescuedSteers = [];
    this.sendNowCancelled = false;
    this.suppressedSettle = false;
    this.activeBangs.clear();
    const args = ["--mode", "rpc", ...this.opts.args, ...(session ? ["--session", session] : [])];
    host.log(`spawn ${this.opts.command} ${args.join(" ")}`);
    const env = { ...process.env, HERDR_CHAT_HOST: "1" };
    const pi = new PiProcess({ command: this.opts.command, args, cwd: this.opts.cwd, env });
    this.proc = pi;
    pi.onEvent = (rec) => this.proc === pi && this.onRecord(rec);
    pi.onOversized = (o) => this.proc === pi && this.onOversized(o);
    pi.onBadLine = (line) => host.log(`pi stdout (not JSON): ${line.slice(0, 200)}`);
    pi.onExit = (info) => {
      if (this.proc !== pi) return;
      this.proc = null;
      this.steeringCount = 0;
      this.openAsks.clear();
      this.compacting = false;
      this.sendingNow = false;
      this.suppressedSettle = false;
      this.rescuedSteers = [];
      this.sendNowCancelled = true;
      for (const [reqId, b] of [...this.activeBangs]) {
        const output = b.output ? `${b.output}\n\nPi exited while command was running.` : "Pi exited while command was running.";
        this.finishBang(reqId, {
          isError: true,
          output,
          result: { content: [{ type: "text", text: output }], structuredContent: { exit_code: null } },
          durationMs: Date.now() - b.startedAt,
        });
      }
      host.emit({
        type: "exited", code: info.code, signal: info.signal, stderrTail: info.stderr,
        ...(info.spawnError ? { spawnError: info.spawnError } : {}), command: this.opts.command,
      });
    };
    this.probeVersion(host);
    const st = (await pi.request("get_state", {}, 0)) as Rec;
    this.applyState(st);
    return { streaming: st.isStreaming === true, hasHistory: (st.messageCount ?? 0) > 0 };
  }

  /** The core adopted the run Pi reported at start; settle it by probe if Pi never says so. */
  watchRun(): void {
    this.probe(3000);
  }

  private probeVersion(host: AdapterHost): void {
    execFile(this.opts.command, ["--version"], { timeout: 10_000, env: { ...process.env, HERDR_CHAT_HOST: "1" } }, (err, stdout) => {
      const v = err ? null : (/\d+\.\d+\.\d+[\w.-]*/.exec(stdout)?.[0] ?? null);
      host.emit({ type: "version", version: v });
      if (v && /^(0\.|1\.[0-4]\.)/.test(v)) host.emit({ type: "notice", level: "warning", source: "host", text: `Pi ${v} is older than 1.5; the chat needs Pi 1.5 or newer.` });
    });
  }

  private applyState(st: Rec): void {
    const model = mapModel(st.model);
    if (model) this.emitModel(model);
    if (typeof st.thinkingLevel === "string") {
      this.currentThinking = st.thinkingLevel;
      this.emit({ type: "thinking", level: st.thinkingLevel });
    }
    this.sessionFile = typeof st.sessionFile === "string" ? st.sessionFile : null;
    this.emit({ type: "session", file: this.sessionFile, name: typeof st.sessionName === "string" ? st.sessionName : null });
  }

  private emitModel(model: ModelInfo): void {
    this.currentModel = model;
    const billing = resolvePiBilling({ provider: model.provider, agentDir: agentDir(), env: process.env });
    this.emit({ type: "model", model });
    this.emit({ type: "billing", billing });
    this.emit({
      type: "capabilities",
      capabilities: {
        images: model.input.includes("image"),
        cost: billing?.kind !== "oauth" && billing?.kind !== "local",
      },
    });
  }

  private async refreshState(): Promise<void> {
    if (!this.proc) return;
    try {
      this.applyState((await this.proc.request("get_state", {}, 10_000)) as Rec);
    } catch {}
  }

  async dispose(): Promise<void> {
    this.sendNowCancelled = true;
    const pi = this.proc;
    if (!pi) return;
    this.proc = null;
    if (this.probeTimer) clearTimeout(this.probeTimer);
    this.probeTimer = null;
    await pi.stop();
  }

  kill(): void {
    this.proc?.killNow();
  }

  // ---------------------------------------------------------------- events

  private onRecord(rec: PiRecord): void {
    const ev = rec as Rec;
    const t = ev.type;
    if (t !== "extension_ui_request" && t !== "response") {
      this.activity++;
      this.emit({ type: "heartbeat" });
    }
    switch (t) {
      case "response":
        if (ev.command === "parse" && ev.success === false) this.host?.log(`pi parse error: ${ev.error}`);
        return;
      case "agent_start":
        this.emit({ type: "run_started" });
        return;
      case "agent_end":
        if (!this.sendingNow) this.probe(3000);
        return;
      case "agent_settled":
        if (this.probeTimer) clearTimeout(this.probeTimer);
        this.probeTimer = null;
        this.openAsks.clear();
        // A prompt's echo comes inside its run.
        this.unechoed = this.unechoed.filter((u) => u.kind !== "prompt");
        if (this.sendingNow) {
          this.suppressedSettle = true;
          return;
        }
        this.emit({ type: "run_settled", aborted: ev.aborted === true });
        return;
      case "turn_end":
        this.emit({ type: "turn_end" });
        return;
      case "message_start": {
        const m: Rec = ev.message ?? {};
        if (m.role === "user") {
          const clientId = this.takeEchoed();
          this.emit({ type: "user_message", ...userText(echoText(m.content)), images: countImages(m.content), imageBlocks: imageBlocks(m.content), ...(clientId ? { clientId } : {}) });
        } else if (m.role === "custom" && m.display !== false) {
          this.emit({ type: "custom", customType: String(m.customType ?? "custom"), text: contentText(m.content) });
          this.emit({ type: "run_cause", text: `Started by ${m.customType ?? "an extension"}.` });
        } else if (m.role === "assistant") {
          this.emit({ type: "assistant_start" });
        }
        return;
      }
      case "message_update":
        this.onMessageUpdate(ev.assistantMessageEvent ?? {});
        return;
      case "message_end":
        if (ev.message?.role === "assistant") this.emit(assistantEnd(ev.message));
        return;
      case "tool_execution_start":
        this.emit({ type: "tool_started", callId: String(ev.toolCallId), name: str(ev.toolName) ?? "tool", args: ev.args });
        return;
      case "tool_execution_update":
        this.emit({
          type: "tool_progress", callId: String(ev.toolCallId), name: str(ev.toolName) ?? "tool", args: ev.args,
          ...(ev.partialResult !== undefined ? { output: resultText(ev.partialResult) } : {}),
        });
        return;
      case "tool_execution_end": {
        const durationMs = num(ev.durationMs);
        this.emit({
          type: "tool_ended", callId: String(ev.toolCallId), name: str(ev.toolName) ?? "tool", args: ev.args, isError: ev.isError === true,
          output: resultText(ev.result), images: resultImages(ev.result), result: ev.result, ...(durationMs !== undefined ? { durationMs } : {}),
        });
        return;
      }
      case "bash_execution_update": {
        const reqId = str(ev.id);
        const b = reqId ? this.activeBangs.get(reqId) : (this.activeBangs.size === 1 ? [...this.activeBangs.values()][0] : undefined);
        if (b && typeof ev.delta === "string") {
          b.output += ev.delta;
          this.emit({ type: "tool_progress", callId: b.callId, name: "bash", args: { command: b.command }, output: b.output });
        }
        return;
      }
      case "queue_update": {
        const steering = (ev.steering ?? []).map(String);
        const followUp = (ev.followUp ?? []).map(String);
        this.steeringCount = steering.length;
        // Ours, in order, when Pi's queue holds only ours.
        const ids = (kind: "steer" | "followUp", texts: string[]) => {
          const mine = this.unechoed.filter((u) => u.kind === kind);
          return mine.length === texts.length ? mine.map((u) => u.id) : texts.map(() => null);
        };
        const steeringIds = ids("steer", steering);
        const followUpIds = ids("followUp", followUp);
        this.queueOurs = [...steeringIds, ...followUpIds].every(Boolean);
        this.emit({ type: "queue_changed", steering, followUp, steeringIds, followUpIds });
        return;
      }
      case "compaction_start": {
        this.compacting = true;
        const reason = String(ev.reason ?? "manual");
        this.emit({ type: "compaction", phase: "start", reason: reason === "overflow" ? "overflow" : reason === "manual" ? "manual" : "auto" });
        return;
      }
      case "compaction_end":
        this.compacting = false;
        this.emit({
          type: "compaction", phase: "end", outcome: ev.result ? "done" : ev.aborted ? "aborted" : "failed",
          ...(ev.result ? { tokensBefore: ev.result.tokensBefore ?? 0, tokensAfter: ev.result.estimatedTokensAfter ?? 0 } : {}),
          ...(ev.errorMessage !== undefined && ev.errorMessage !== null ? { error: String(ev.errorMessage) } : {}),
        });
        return;
      case "auto_retry_start":
        this.emit({ type: "retry", phase: "start", attempt: ev.attempt ?? 1, maxAttempts: ev.maxAttempts ?? null, delayMs: ev.delayMs ?? 0, error: String(ev.errorMessage ?? "error") });
        return;
      case "auto_retry_end":
        this.emit({ type: "retry", phase: "end", success: !!ev.success, attempt: ev.attempt ?? null, ...(ev.finalError !== undefined && ev.finalError !== null ? { error: String(ev.finalError) } : {}) });
        return;
      case "extension_error": {
        const ext = typeof ev.extensionPath === "string" ? basename(ev.extensionPath) : "an extension";
        this.emit({ type: "notice", level: "error", source: "extension_error", text: `Extension error in ${ext}${ev.event ? ` (${ev.event})` : ""}: ${ev.error ?? ""}` });
        return;
      }
      case "extension_ui_request":
        this.onUi(ev);
        return;
      case "session_info_changed":
        this.emit({ type: "session", name: typeof ev.name === "string" && ev.name ? ev.name : null });
        return;
      case "thinking_level_changed":
        if (typeof ev.level === "string") this.emit({ type: "thinking", level: ev.level });
        return;
    }
  }

  private onMessageUpdate(u: Rec): void {
    const index = num(u.contentIndex) ?? 0;
    switch (u.type) {
      case "text_start":
      case "thinking_start":
        this.emit({ type: "assistant_block_start", index, kind: u.type === "text_start" ? "text" : "thinking" });
        return;
      case "text_delta":
      case "thinking_delta": {
        const kind = u.type === "text_delta" ? "text" : "thinking";
        if (typeof u.delta === "string") this.emit({ type: "assistant_delta", index, kind, delta: u.delta });
        else this.emit({ type: "assistant_block_start", index, kind });
        return;
      }
      case "text_end":
      case "thinking_end":
        this.emit({ type: "assistant_block_end", index, kind: u.type === "text_end" ? "text" : "thinking", ...(typeof u.content === "string" ? { text: u.content } : {}) });
        return;
      case "toolcall_start":
        this.emit({ type: "tool_call_start", index, callId: str(u.id) ?? `call-${index}`, name: str(u.toolName) ?? "tool" });
        return;
      case "toolcall_delta":
        this.emit({ type: "tool_call_delta", index, delta: str(u.delta) ?? "" });
        return;
      case "toolcall_end": {
        const call: Rec = u.toolCall ?? {};
        this.emit({ type: "tool_call", index, callId: str(call.id) ?? `call-${index}`, name: str(call.name) ?? "tool", args: call.arguments });
        return;
      }
    }
  }

  private onUi(ev: Rec): void {
    const id = String(ev.id ?? "");
    switch (ev.method) {
      case "select":
      case "confirm":
      case "input":
      case "editor":
        this.openAsks.add(id);
        this.emit({
          type: "ask",
          ask: {
            id, kind: ev.method, title: String(ev.title ?? ""),
            ...(typeof ev.message === "string" ? { message: ev.message } : {}),
            ...(Array.isArray(ev.options) ? { options: ev.options.map((o: unknown) => String(o)) } : {}),
            ...(typeof ev.placeholder === "string" ? { placeholder: ev.placeholder } : {}),
            ...(typeof ev.prefill === "string" ? { prefill: ev.prefill } : {}),
            ...(typeof ev.timeout === "number" && ev.timeout > 0 ? { timeoutAt: Date.now() + ev.timeout } : {}),
          },
        });
        return;
      case "notify": {
        const level = ev.notifyType === "error" ? "error" : ev.notifyType === "warning" ? "warning" : "info";
        this.emit({ type: "notice", level, source: "notify", text: String(ev.message ?? "") });
        return;
      }
      case "setStatus":
        this.emit({ type: "status", key: String(ev.statusKey ?? ""), text: typeof ev.statusText === "string" && ev.statusText.length ? ev.statusText : null });
        return;
      case "setWidget":
        this.emit({
          type: "widget", key: String(ev.widgetKey ?? ""), placement: ev.widgetPlacement === "belowEditor" ? "belowEditor" : "aboveEditor",
          lines: Array.isArray(ev.widgetLines) ? ev.widgetLines.slice(0, 200).map(String) : null,
        });
        return;
      case "setTitle":
        this.emit({ type: "title", text: typeof ev.title === "string" && ev.title ? ev.title : null });
        return;
      case "set_editor_text":
        this.emit({ type: "editor_text", text: typeof ev.text === "string" ? ev.text : null });
        return;
      default:
        // An unknown method that may await an answer: cancel it so Pi doesn't hang.
        if (id) this.proc?.write({ type: "extension_ui_response", id, cancelled: true });
    }
  }

  /**
   * Settle fallback: if Pi shows no activity for `delay` ms while the core
   * thinks a run is on, ask get_state and settle when Pi is idle.
   */
  private probe(delay: number): void {
    if (this.probeTimer) clearTimeout(this.probeTimer);
    const rev = this.activity;
    this.probeTimer = setTimeout(async () => {
      this.probeTimer = null;
      const pi = this.proc;
      const host = this.host;
      if (!pi || !host || rev !== this.activity || this.sendingNow) return;
      if (!host.running && !host.working) return;
      let st: Rec;
      try {
        st = (await pi.request("get_state", {}, 10_000)) as Rec;
      } catch {
        return;
      }
      if (rev !== this.activity) return;
      if (!st.isStreaming && !st.isCompacting && !(st.pendingMessageCount > 0)) {
        host.log("settled by get_state probe");
        host.emit({ type: "run_settled", aborted: false });
      } else {
        this.probe(Math.max(delay, 2000));
      }
    }, delay);
  }

  /** A record over the 8 MiB cap: recover what it was from its head, so the timeline stays consistent. */
  private onOversized(o: Oversized): void {
    this.activity++;
    this.emit({ type: "heartbeat" });
    const type = /^\{"type":"([a-z_]+)"/.exec(o.head)?.[1] ?? null;
    const mb = (o.size / 1048576).toFixed(1);
    this.host?.log(`dropped an oversized Pi record (${type ?? "unknown"}, ${o.size} bytes)`);
    const tool = /^\{"type":"tool_execution_(start|update|end)","toolCallId":"([^"\\]+)","toolName":"([^"\\]+)"/.exec(o.head);
    if (tool) {
      const [, phase, callId, name] = tool as unknown as [string, string, string, string];
      this.emit({ type: "tool_started", callId, name });
      if (phase === "end") {
        const durationMs = Number(/"durationMs":(\d+)/.exec(o.head)?.[1]);
        this.emit({ type: "tool_ended", callId, name, isError: false, output: "", lostBytes: o.size, ...(Number.isFinite(durationMs) ? { durationMs } : {}) });
      }
    } else if (type === "message_end" && /^\{"type":"message_end","message":\{"role":"assistant"/.test(o.head)) {
      this.emit({ type: "assistant_end", content: [] });
    } else if (type === "message_start" && /"role":"user"/.test(o.head.slice(0, 64))) {
      this.emit({ type: "user_message", text: `[message too large to show: ${mb} MiB]`, images: 0, source: "extension" });
    }
    this.emit({ type: "notice", level: "warning", source: "host", text: `Pi sent an update too large to show (${mb} MiB), so part of this turn is missing here.`, once: "run" });
    if (this.host?.running) this.probe(3000);
  }

  // ---------------------------------------------------------------- commands

  bangActive(): boolean {
    return this.activeBangs.size > 0;
  }

  private finishBang(reqId: string, end: { isError: boolean; output: string; result: unknown; durationMs: number }): void {
    const b = this.activeBangs.get(reqId);
    if (!b) return;
    this.activeBangs.delete(reqId);
    this.emit({
      type: "tool_ended",
      callId: b.callId,
      name: "bash",
      args: { command: b.command },
      isError: end.isError,
      output: end.output,
      result: end.result,
      durationMs: end.durationMs,
    });
  }

  async prompt(p: { id: string; text: string; images: ImageBlock[]; mode: PromptMode; busy: boolean; noBang?: boolean }): Promise<{ disposition: Disposition }> {
    let busy = p.busy;
    if (this.sendNowInFlight) {
      await this.sendNowInFlight.catch(() => {});
      busy = this.host?.working ?? p.busy;
    }
    return this.sendPromptDirect({ ...p, busy });
  }

  private async sendPromptDirect(p: { id: string; text: string; images: ImageBlock[]; mode: PromptMode; busy: boolean; noBang?: boolean }): Promise<{ disposition: Disposition }> {
    const pi = this.require();
    const trimmed = p.text.trim();
    const bang = !p.noBang && !/[\r\n]/.test(trimmed) && trimmed.length <= 4000 ? /^(!!?)\s*([^\s=!].*)$/.exec(trimmed) : null;
    if (bang) {
      if (p.busy) throw new Error("Pi is working: run the command when it's done, or in a new tab.");
      if (p.images.length) throw new Error("Images go with a message, not a command: send them on their own or with words.");
      const command = bang[2]!.trim();
      const excludeFromContext = bang[1] === "!!";
      const callId = newId("you-bash");
      const startedAt = Date.now();
      const label = excludeFromContext ? `$ ${command} (not in context)` : undefined;
      this.emit({ type: "tool_call", callId, name: "bash", args: { command }, ...(label ? { label } : {}) });
      this.emit({ type: "tool_started", callId, name: "bash", args: { command } });
      const { id: reqId, promise } = pi.startRequest("bash", { command, ...(excludeFromContext ? { excludeFromContext: true } : {}) }, 0);
      const run = { callId, command, output: "", startedAt };
      this.activeBangs.set(reqId, run);
      promise.then(
        (res) => {
          const r = (res && typeof res === "object" ? res : {}) as Rec;
          const output = typeof r.output === "string" ? r.output : run.output;
          const cancelled = r.cancelled === true;
          const exitCode = typeof r.exitCode === "number" ? r.exitCode : null;
          const isError = cancelled || (exitCode !== null && exitCode !== 0);
          const trimmedOut = output.replace(/\n+$/, "");
          const text = cancelled ? (trimmedOut ? `${trimmedOut}\n\nCommand cancelled` : "Command cancelled") : output;
          const truncatedNote = r.truncated && typeof r.fullOutputPath === "string" ? `\n\n[Output truncated — full output at ${r.fullOutputPath}]` : "";
          const finalOutput = `${text}${truncatedNote}`;
          this.finishBang(reqId, {
            isError,
            output: finalOutput,
            result: {
              content: [{ type: "text", text: finalOutput }],
              structuredContent: { exit_code: exitCode, ...(cancelled ? { cancelled: true } : {}) },
            },
            durationMs: Date.now() - run.startedAt,
          });
        },
        (err) => {
          const msg = err instanceof Error ? err.message : String(err);
          const output = run.output ? `${run.output}\n\n${msg}` : msg;
          this.finishBang(reqId, {
            isError: true,
            output,
            result: { content: [{ type: "text", text: output }], structuredContent: { exit_code: null } },
            durationMs: Date.now() - run.startedAt,
          });
        },
      );
      return { disposition: "handled" };
    }
    const behavior: "steer" | "followUp" | undefined = p.busy ? (p.mode === "followUp" ? "followUp" : "steer") : undefined;
    const images = p.images.map((i) => ({ type: "image", data: i.data, mimeType: i.mimeType }));
    // Before the request: the echo can come before the reply.
    const entry: (typeof this.unechoed)[number] = { id: p.id, kind: behavior ?? "prompt", text: p.text, images: p.images };
    this.unechoed.push(entry);
    const forget = () => {
      const i = this.unechoed.indexOf(entry);
      if (i >= 0) this.unechoed.splice(i, 1);
    };
    const d = (await pi.request("prompt", { message: p.text, ...(images.length ? { images } : {}), ...(behavior ? { streamingBehavior: behavior } : {}) }, 0).catch((e) => {
      forget();
      throw e;
    })) as Rec;
    const disposition = String(d?.disposition ?? "started");
    if (disposition === "handled") forget(); // an extension command: no message
    if (disposition === "started") this.probe(5000);
    return { disposition };
  }

  /** The host's message a user echo is, in Pi's delivery order. */
  private takeEchoed(): string | undefined {
    const next = this.unechoed.find((u) => u.kind === "prompt") ?? this.unechoed.find((u) => u.kind === "steer") ?? this.unechoed.find((u) => u.kind === "followUp");
    if (!next) return undefined;
    this.unechoed.splice(this.unechoed.indexOf(next), 1);
    return next.id;
  }

  async clearQueue(): Promise<string[]> {
    this.sendNowCancelled = true;
    const rescued = this.rescuedSteers.splice(0).map((r) => r.text);
    const pi = this.proc;
    if (!pi) return rescued;
    try {
      const q = (await pi.request("clear_queue", {}, 5_000)) as Rec;
      this.unechoed = this.unechoed.filter((u) => u.kind === "prompt");
      return [...rescued, ...(q?.steering ?? []), ...(q?.followUp ?? [])].map(String);
    } catch {
      return rescued;
    }
  }

  // Pi's RPC has no per-message removal: clear its queue and re-add the rest.
  // Their order holds only while the whole queue is ours (we have their images too).
  canRemoveQueued(id: string): boolean {
    return this.queueOurs && this.unechoed.some((u) => u.id === id && u.kind === "steer");
  }

  removeQueued(id: string): Promise<boolean> {
    const run = this.queueOp.then(() => this.clearAndReadd(id));
    this.queueOp = run.catch(() => {});
    return run;
  }

  private async clearAndReadd(id: string): Promise<boolean> {
    const pi = this.require();
    const q = (await pi.request("clear_queue", {}, 5_000)) as Rec;
    const steering = (q?.steering ?? []).map(String);
    const followUp = (q?.followUp ?? []).map(String);
    // Pi delivers its oldest steers first: the ones it gave back are our newest.
    const mine = this.unechoed.filter((u) => u.kind === "steer");
    const back = steering.length <= mine.length ? mine.slice(mine.length - steering.length) : [];
    const ours = new Set(back.map((u) => u.id));
    this.unechoed = this.unechoed.filter((u) => !ours.has(u.id) && u.kind !== "followUp");
    const found = ours.has(id);
    const busy = this.host?.running ?? true;
    if (back.length === steering.length) {
      for (const u of back) if (u.id !== id) await this.sendPromptDirect({ id: u.id, text: u.text, images: u.images, mode: "steer", busy });
    } else {
      // Not all ours after all (an extension queued one meanwhile): put back what Pi returned, as text.
      for (const text of steering) await pi.request("prompt", { message: text, streamingBehavior: "steer" }, 0);
    }
    for (const text of followUp) await pi.request("prompt", { message: text, streamingBehavior: "followUp" }, 0);
    return found;
  }

  canSendQueuedNow(): boolean {
    return this.alive && !this.sendingNow && !this.compacting && this.openAsks.size === 0 && this.steeringCount > 0;
  }

  /**
   * Deliver queued steering message(s) immediately by popping Pi's queue (`clear_queue`),
   * aborting the active turn until idle (`abort`), and submitting the steer(s) as a fresh
   * prompt without exposing an intermediate settle to the chat (preserving held follow-ups).
   */
  sendQueuedNow(id?: string): Promise<boolean> {
    const run = this.queueOp.then(() => this.flushSteerNow(id));
    this.queueOp = run.catch(() => {});
    return run;
  }

  private async requeueSteer(pi: PiProcess, e: { id: string | null; text: string; images: ImageBlock[] }, busy: boolean): Promise<void> {
    if (e.id) {
      await this.sendPromptDirect({ id: e.id, text: e.text, images: e.images, mode: "steer", busy });
      return;
    }
    const images = e.images.map((i) => ({ type: "image", data: i.data, mimeType: i.mimeType }));
    await pi.request("prompt", { message: e.text, ...(images.length ? { images } : {}), ...(busy ? { streamingBehavior: "steer" } : {}) }, 0);
  }

  private async flushSteerNow(id?: string): Promise<boolean> {
    const pi = this.require();
    if (this.openAsks.size > 0) throw new Error("Pi is asking something: answer its card above the composer first, then send.");
    if (this.compacting) throw new Error("Pi is compacting: wait until compaction finishes.");
    if (this.steeringCount === 0) return false;
    let doneInFlight!: () => void;
    const inFlight = new Promise<void>((r) => (doneInFlight = r));
    this.sendNowInFlight = inFlight;
    this.sendingNow = true;
    this.sendNowCancelled = false;
    this.suppressedSettle = false;
    this.rescuedSteers = [];
    if (this.probeTimer) {
      clearTimeout(this.probeTimer);
      this.probeTimer = null;
    }
    try {
      const q = (await pi.request("clear_queue", {}, 5_000)) as Rec;
      const steering: string[] = (q?.steering ?? []).map(String);
      const followUp: string[] = (q?.followUp ?? []).map(String);
      const mine = this.unechoed.filter((u) => u.kind === "steer");
      const back = steering.length <= mine.length ? mine.slice(mine.length - steering.length) : [];
      const ours = new Set(back.map((u) => u.id));
      this.unechoed = this.unechoed.filter((u) => !ours.has(u.id) && u.kind !== "followUp");

      if (!steering.length) {
        for (const text of followUp) await pi.request("prompt", { message: text, streamingBehavior: "followUp" }, 0).catch(() => {});
        return false;
      }

      const entries: { id: string | null; text: string; images: ImageBlock[] }[] =
        back.length === steering.length
          ? back.map((u) => ({ id: u.id, text: u.text, images: u.images }))
          : steering.map((text) => ({ id: null, text, images: [] }));

      let toSend: { id: string | null; text: string; images: ImageBlock[] }[];
      let keepSteers: { id: string | null; text: string; images: ImageBlock[] }[];
      if (id) {
        const hit = entries.find((e) => e.id === id);
        if (!hit) {
          for (const e of entries) await this.requeueSteer(pi, e, this.host?.running ?? true);
          for (const text of followUp) await pi.request("prompt", { message: text, streamingBehavior: "followUp" }, 0).catch(() => {});
          return false;
        }
        toSend = [hit];
        keepSteers = entries.filter((e) => e !== hit);
      } else {
        toSend = entries;
        keepSteers = [];
      }

      this.rescuedSteers = [...toSend, ...keepSteers];
      if (this.sendNowCancelled || !this.alive) return false;

      // Abort the active turn and wait until Pi's session settles to idle.
      await pi.request("abort", {}, 30_000);
      if (this.sendNowCancelled || !this.alive) return false;

      const combinedText = toSend.map((e) => e.text).join("\n\n");
      const combinedImages = toSend.flatMap((e) => e.images);
      const primaryId = toSend[0]?.id ?? null;
      const wireImages = combinedImages.map((i) => ({ type: "image", data: i.data, mimeType: i.mimeType }));
      const promptEntry = primaryId
        ? { id: primaryId, kind: "prompt" as const, text: combinedText, images: combinedImages }
        : null;
      if (promptEntry) this.unechoed.push(promptEntry);
      this.rescuedSteers = [];

      let d: Rec;
      try {
        d = (await pi.request("prompt", { message: combinedText, ...(wireImages.length ? { images: wireImages } : {}) }, 0)) as Rec;
      } catch (e) {
        if (promptEntry) {
          const idx = this.unechoed.indexOf(promptEntry);
          if (idx >= 0) this.unechoed.splice(idx, 1);
        }
        throw e;
      }

      const disposition = String(d?.disposition ?? "started");
      if (disposition === "handled") {
        if (promptEntry) {
          const idx = this.unechoed.indexOf(promptEntry);
          if (idx >= 0) this.unechoed.splice(idx, 1);
        }
        for (const e of keepSteers) await this.requeueSteer(pi, e, false);
        for (const text of followUp) await pi.request("prompt", { message: text }, 0).catch(() => {});
        return true;
      }

      this.suppressedSettle = false;
      if (disposition === "started") this.probe(5000);
      for (const e of keepSteers) await this.requeueSteer(pi, e, true);
      for (const text of followUp) await pi.request("prompt", { message: text, streamingBehavior: "followUp" }, 0).catch(() => {});
      return true;
    } finally {
      const shouldSettle = this.suppressedSettle && this.alive;
      this.sendingNow = false;
      this.suppressedSettle = false;
      this.rescuedSteers = [];
      if (this.sendNowInFlight === inFlight) this.sendNowInFlight = null;
      doneInFlight();
      if (shouldSettle) this.emit({ type: "run_settled", aborted: true });
    }
  }

  abort(): void {
    this.sendNowCancelled = true;
    const pi = this.proc;
    if (!pi) return;
    if (this.activeBangs.size > 0) {
      pi.request("abort_bash", {}, 5_000).catch(() => {});
    }
    if (this.host?.running || this.host?.working || this.activeBangs.size === 0) {
      pi.request("abort", {}, 0)
        .then(() => this.probe(300))
        .catch(() => {});
      this.probe(5000);
    }
  }

  answer(askId: string, a: AskAnswer): void {
    this.openAsks.delete(askId);
    const resp = "cancelled" in a || "confirmed" in a || "value" in a ? a : { cancelled: true };
    this.proc?.write({ type: "extension_ui_response", id: askId, ...resp });
  }

  async history(): Promise<NormalizedEvent[]> {
    try {
      const data = (await this.require().request("get_messages", {}, 30_000)) as Rec;
      return historyEvents(Array.isArray(data?.messages) ? data.messages : []);
    } catch (e) {
      // Fallback when Pi RPC hits its 8 MiB line framing limit on a large session:
      // stream the JSONL transcript directly on disk with lazy image refs.
      const file = this.sessionFile;
      if (!file || !existsSync(file)) throw e;
      this.host?.log(`get_messages RPC failed (${e instanceof Error ? e.message : String(e)}); streaming ${basename(file)} from disk`);
      const { records } = readPiEntriesFrom(file, { from: 0, completeOnly: false });
      const { header, branch } = activeBranchEntries(records);
      const past = new PiSessionFollower({ history: true });
      if (header) past.feed(header);
      const out: NormalizedEvent[] = [];
      for (const entry of branch) {
        for (const ev of past.feed(entry)) {
          if (ev.type !== "model" && ev.type !== "thinking" && ev.type !== "session") out.push(ev);
        }
      }
      return out;
    }
  }

  // As Pi's own picker (Tab for `all`), plus the current session's folder (a --session given by path).
  readonly sessions: SessionSource = {
    kind: "files",
    files: (current, scope) => jsonlFiles([...sessionDirs(this.opts.cwd, this.opts.args, scope), ...(current ? [dirname(current)] : [])]),
    describe: describeSession,
  };

  async listModels(): Promise<AgentModel[]> {
    const d = (await this.require().request("get_available_models", {}, 30_000)) as Rec;
    const enabled = readSettings(this.opts.cwd).enabledModels;
    const hasScoped = Array.isArray(enabled) && enabled.length > 0;
    const list = Array.isArray(d?.models) ? d.models : [];
    const { availability } = await probeLocalModelAvailability(
      list.map((m: Rec) => ({ provider: String(m.provider), id: String(m.id), baseUrl: m.baseUrl })),
      { agentDirPath: agentDir() },
    );
    const dir = agentDir();
    return list.map((m: Rec) => {
      const provider = String(m.provider);
      const id = String(m.id);
      const avail = availability.get(`${provider}/${id}`);
      const billing = resolvePiBilling({ provider, agentDir: dir, env: process.env })?.kind;
      return {
        provider,
        id,
        name: String(m.name ?? m.id),
        reasoning: m.reasoning === true,
        enabled: hasScoped ? modelEnabled(enabled, provider, id) : true,
        ...(billing ? { billing } : {}),
        ...(avail !== undefined ? { available: avail } : {}),
      };
    });
  }

  async commands(): Promise<AgentCommand[]> {
    const d = (await this.require().request("get_commands", {}, 15_000)) as Rec;
    const list = Array.isArray(d?.commands) ? d.commands : [];
    return list
      .filter((c: Rec) => c && typeof c === "object" && typeof c.name === "string")
      .map((c: Rec) => ({ name: c.name, description: typeof c.description === "string" ? c.description : "", source: c.source === "prompt" || c.source === "skill" ? c.source : "extension" }));
  }

  async usage(): Promise<UsageInfo> {
    const s = (await this.require().request("get_session_stats", {}, 15_000)) as Rec;
    const cu: Rec = s?.contextUsage ?? {};
    return {
      contextTokens: typeof cu.tokens === "number" ? cu.tokens : null,
      contextWindow: typeof cu.contextWindow === "number" ? cu.contextWindow : null,
      percent: typeof cu.percent === "number" ? cu.percent : null,
      cost: typeof s?.cost === "number" ? s.cost : null,
    };
  }

  tuiCommand(session: string, ctx?: { handoffFile?: string | null }): string[] {
    // The lock extension writes the session the TUI ends on to HERDR_CHAT_HANDOFF (a fork, a /resume).
    const env = ctx?.handoffFile ? ["env", `HERDR_CHAT_HANDOFF=${ctx.handoffFile}`] : [];
    return [...env, this.opts.command, "--session", session];
  }

  /** Pi's built-in commands its RPC mode doesn't run and the chat has no way of its own for (Pi's BUILTIN_SLASH_COMMANDS). */
  tuiCommands(): { name: string; description: string }[] {
    return [
      { name: "tree", description: "Navigate the session tree (switch branches)" },
      { name: "import", description: "Import a JSONL session" },
      { name: "share", description: "Share the session" },
      { name: "llama", description: "Manage llama.cpp router models" },
      { name: "mcp", description: "Manage MCP servers" },
      { name: "changelog", description: "Show Pi's changelog" },
      { name: "hotkeys", description: "Show Pi's keyboard shortcuts" },
      { name: "trust", description: "Save the project trust decision" },
      { name: "logout", description: "Remove provider authentication" },
      { name: "bug", description: "Report a bug to the Pi developers" },
    ];
  }
  readonly unsentMessageCause = "Started by an extension message.";

  /** /login, /settings and /scoped-models run in Pi's TUI with no session. */
  utilityCommand(name: string): string[] | null {
    return ["login", "settings", "scoped-models"].includes(name) ? [this.opts.command, "--no-session"] : null;
  }

  /** Pi's TUI has a command for each utility: typed, it opens that screen. */
  tuiInput(name: string): string | null {
    return ["login", "settings", "scoped-models"].includes(name) ? `/${name}` : null;
  }

  async setModel(provider: string, id: string): Promise<void> {
    const m = (await this.require().request("set_model", { provider, modelId: id }, 30_000)) as Rec;
    const model = mapModel(m);
    if (model) this.emitModel(model);
    await this.refreshState();
  }

  async setThinking(level: string): Promise<void> {
    await this.require().request("set_thinking_level", { level }, 15_000);
    this.currentThinking = level;
    this.emit({ type: "thinking", level });
    await this.refreshState();
  }

  async setPermissionMode(): Promise<void> {
    throw new Error("Pi has no permission modes");
  }

  async compact(instructions?: string): Promise<void> {
    await this.require().request("compact", instructions ? { customInstructions: instructions } : {}, 0);
  }

  private async afterSessionChange(): Promise<void> {
    this.applyState((await this.require().request("get_state", {}, 15_000)) as Rec);
  }

  async newSession(): Promise<void> {
    const d = (await this.require().request("new_session", {}, 30_000)) as Rec;
    if (d?.cancelled) throw new Error("An extension cancelled the new session");
    await this.afterSessionChange();
  }

  async switchSession(path: string): Promise<void> {
    const d = (await this.require().request("switch_session", { sessionPath: path }, 30_000)) as Rec;
    if (d?.cancelled) throw new Error("An extension cancelled the switch");
    await this.afterSessionChange();
  }

  async setName(name: string): Promise<void> {
    await this.require().request("set_session_name", { name }, 15_000);
    this.emit({ type: "session", name: name || null });
  }

  async cloneSession(): Promise<void> {
    const d = (await this.require().request("clone", {}, 30_000)) as Rec;
    if (d?.cancelled) throw new Error("An extension cancelled the clone");
    await this.afterSessionChange();
  }

  async exportHtml(outputPath?: string): Promise<{ path: string }> {
    const d = (await this.require().request("export_html", outputPath ? { outputPath } : {}, 30_000)) as Rec;
    const path = typeof d?.path === "string" ? d.path : "";
    if (!path) throw new Error("Pi did not return an export path");
    return { path };
  }

  async sessionInfo(): Promise<SessionStatsInfo> {
    const s = (await this.require().request("get_session_stats", {}, 15_000)) as Rec;
    const t: Rec = s?.tokens && typeof s.tokens === "object" ? s.tokens : {};
    const cu: Rec | null = s?.contextUsage && typeof s.contextUsage === "object" ? s.contextUsage : null;
    return {
      sessionId: str(s?.sessionId) ?? null,
      sessionFile: str(s?.sessionFile) ?? this.sessionFile,
      userMessages: num(s?.userMessages) ?? 0,
      assistantMessages: num(s?.assistantMessages) ?? 0,
      toolCalls: num(s?.toolCalls) ?? 0,
      toolResults: num(s?.toolResults) ?? 0,
      totalMessages: num(s?.totalMessages) ?? 0,
      tokens: {
        input: num(t.input) ?? 0,
        output: num(t.output) ?? 0,
        cacheRead: num(t.cacheRead) ?? 0,
        cacheWrite: num(t.cacheWrite) ?? 0,
        total: num(t.total) ?? 0,
      },
      cost: num(s?.cost) ?? null,
      contextUsage: cu ? {
        tokens: num(cu.tokens) ?? null,
        contextWindow: num(cu.contextWindow) ?? null,
        percent: num(cu.percent) ?? null,
      } : null,
    };
  }

  async forkPoints(): Promise<ForkPoint[]> {
    const d = (await this.require().request("get_fork_messages", {}, 15_000)) as Rec;
    const list: Rec[] = Array.isArray(d?.messages) ? d.messages : [];
    return list.filter((m) => typeof m?.entryId === "string").map((m) => ({ id: m.entryId, text: typed(String(m.text ?? "")) }));
  }

  /** Pi's own fork: a new session file up to that entry; Pi switches to it. */
  async fork(point: string): Promise<{ text: string }> {
    const d = (await this.require().request("fork", { entryId: point }, 30_000)) as Rec;
    if (d?.cancelled) throw new Error("An extension cancelled the fork");
    await this.afterSessionChange();
    return { text: typed(String(d?.text ?? "")) };
  }

  readonly nativeForkToTab = true;

  canForkQueued(): boolean {
    return Boolean(this.proc && this.sessionFile && existsSync(this.sessionFile));
  }

  /** Clones Pi's current session JSONL atomically with a fresh session id + parentSession so a sibling tab opens the fork without touching the live run. */
  async planForkToTab(p: { text: string; images: ImageBlock[]; imagePaths: string[] }): Promise<ForkToTabPlan> {
    const src = this.sessionFile;
    if (!src || !existsSync(src)) throw new Error("No active Pi session file to fork yet.");
    const dest = clonePiSessionForFork(src, this.opts.cwd);
    return {
      kind: "chat",
      provider: "pi",
      cwd: this.opts.cwd,
      session: dest,
      text: p.text,
      images: p.imagePaths,
      nativeFork: true,
    };
  }

  btwContext(): BtwContext {
    return {
      provider: "pi",
      command: this.opts.command,
      cwd: this.opts.cwd,
      sessionFile: this.sessionFile,
      model: this.currentModel
        ? (this.currentModel.provider ? `${this.currentModel.provider}/${this.currentModel.id}` : this.currentModel.id)
        : null,
      thinking: this.currentThinking,
      terminalView: false,
    };
  }
}
