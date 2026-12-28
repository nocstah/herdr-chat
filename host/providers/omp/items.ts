// Oh My Pi (`omp`) session JSONL parser and incremental live follower for the
// terminal view (terminal.ts).
//
// omp persists Pi v3 tree JSONL entries (`id` / `parentId`) plus omp-specific records:
//   - Line 1 padded `{"type":"title","v":1,"title":"..."}` and `{"type":"title_change",...}`
//   - `model_change` with `"model": "provider/id"`
//   - `thinking_level_change` with `"thinkingLevel": "..."`
//   - `custom` (`customType: "tool_execution_start"`) carrying `toolCallId`, `toolName`,
//     `args`, `startedAt`, and `intent` (`i`) immediately as a tool starts (including
//     `ask` HTML `<form>` / `<booldeck>` payloads before blocking!)
//   - `message` (`user`, `assistant` with `thinking`/`text`/`toolCall` + exact `duration`/`ttft`/`usage`,
//     `toolResult` with `details.phases` for phased `todo` checklists and lazy cached images for `eval`/`read`)
//   - `compaction`, `branch_summary`, `model_usage`
import { isSystemEnvelope } from "../../envelopes.ts";
import { imageLines } from "../sent-images.ts";
import { contentText, countImages, echoText, imageBlocks, resultImages, resultText } from "../pi/content.ts";
import type {
  AssistantBlock,
  ModelInfo,
  NormalizedEvent,
  PlanPhase,
  PlanStep,
  StopReason,
  Usage,
  UsageInfo,
} from "../types.ts";
import { isPlainObject } from "./bind.ts";
import { parseOmpAdvisorMessage } from "./advisor.ts";
import { formatOmpModelName, parseOmpModelRef, type OmpBillingInfo, type OmpCatalogModel } from "./models.ts";

const SIDE_BRANCH_TYPES: Record<string, true> = {
  model_usage: true,
  title: true,
  title_change: true,
};

/**
 * Walks omp's `id`/`parentId` session tree from the latest real conversation leaf
 * back to the root, ignoring auxiliary side-branch metadata (`model_usage`, `title`,
 * `title_change`) whose `parentId` can point to an earlier turn without representing
 * a `/tree` branch switch.
 */
export function activeBranchEntries(entries: Record<string, unknown>[]): {
  header: Record<string, unknown> | null;
  branch: Record<string, unknown>[];
  leafId: string | null;
} {
  let header: Record<string, unknown> | null = null;
  const treeEntries: Record<string, unknown>[] = [];
  for (const e of entries) {
    if (!e || typeof e !== "object") continue;
    if (e.type === "session") {
      if (!header) header = e;
      continue;
    }
    treeEntries.push(e);
  }
  if (!treeEntries.length) return { header, branch: [], leafId: null };

  const byId = new Map<string, Record<string, unknown>>();
  let lastId: string | null = null;
  for (const e of treeEntries) {
    if (typeof e.id !== "string" || !e.id) continue;
    byId.set(e.id, e);
    const t = typeof e.type === "string" ? e.type : "";
    if (!Object.hasOwn(SIDE_BRANCH_TYPES, t)) lastId = e.id;
  }
  if (!lastId) return { header, branch: treeEntries, leafId: null };

  const path: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  let cur: string | null = lastId;
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const node = byId.get(cur);
    if (!node) break;
    path.push(node);
    cur = typeof node.parentId === "string" && node.parentId ? node.parentId : null;
  }
  path.reverse();
  return { header, branch: path, leafId: lastId };
}

export interface PendingOmpAsk {
  callId: string;
  html: string;
  intent: string | null;
  startedAt: number;
}

export interface TrackedOmpTask {
  callId: string;
  kind: "agent" | "shell" | "monitor";
  name: string;
  title: string | null;
  startedAt: number;
  endedAt: number | null;
  state: "running" | "done" | "failed";
}

function numVal(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function entryTs(entry: Record<string, unknown>): number {
  if (isPlainObject(entry.message)) {
    const mTs = numVal(entry.message.timestamp);
    if (mTs !== undefined) return mTs;
  }
  if (typeof entry.timestamp === "string") {
    const parsed = Date.parse(entry.timestamp);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

function normalizeStepStatus(raw: unknown): PlanStep["status"] {
  const s = String(raw ?? "pending").toLowerCase();
  if (s === "completed" || s === "done") return "completed";
  if (s === "in_progress" || s === "active" || s === "running") return "in_progress";
  if (s === "skipped" || s === "abandoned") return "skipped";
  if (s === "failed" || s === "error") return "failed";
  return "pending";
}

/** Extracts omp's structured phased todo list from a `todo` toolResult's `details.phases`. */
export function extractOmpTodoPlan(details: unknown): { steps: PlanStep[]; phases: PlanPhase[] } | null {
  if (!isPlainObject(details) || !Array.isArray(details.phases)) return null;
  const phases: PlanPhase[] = [];
  const steps: PlanStep[] = [];
  for (const ph of details.phases) {
    if (!isPlainObject(ph)) continue;
    const name = typeof ph.name === "string" && ph.name.trim() ? ph.name.trim() : "Tasks";
    const rawTasks = Array.isArray(ph.tasks) ? ph.tasks : Array.isArray(ph.items) ? ph.items : [];
    const phSteps: PlanStep[] = [];
    for (const t of rawTasks) {
      if (!isPlainObject(t)) continue;
      const text = typeof t.content === "string" ? t.content.trim() : typeof t.text === "string" ? t.text.trim() : "";
      if (!text) continue;
      const step: PlanStep = { text, status: normalizeStepStatus(t.status) };
      phSteps.push(step);
      steps.push(step);
    }
    if (phSteps.length) phases.push({ name, steps: phSteps });
  }
  return { steps, phases };
}

function usageOf(m: Record<string, unknown>): Usage | undefined {
  if (!isPlainObject(m.usage)) return undefined;
  const u = m.usage;
  const costObj = isPlainObject(u.cost) ? u.cost : null;
  let cost: number | null = costObj ? (numVal(costObj.total) ?? null) : (numVal(u.cost) ?? null);
  if (cost === null && costObj) {
    const parts = [numVal(costObj.input), numVal(costObj.output), numVal(costObj.cacheRead), numVal(costObj.cacheWrite)]
      .filter((n): n is number => n !== undefined);
    if (parts.length) cost = parts.reduce((a, b) => a + b, 0);
  }
  return {
    input: numVal(u.input) ?? 0,
    output: numVal(u.output) ?? 0,
    cacheRead: numVal(u.cacheRead) ?? 0,
    cacheWrite: numVal(u.cacheWrite) ?? 0,
    cost,
  };
}

function mapAssistantBlocks(rawContent: unknown): (AssistantBlock | null)[] {
  if (typeof rawContent === "string") return [{ type: "text", text: rawContent }];
  if (!Array.isArray(rawContent)) return [];
  return rawContent.map((b): AssistantBlock | null => {
    if (!isPlainObject(b)) return null;
    if (b.type === "text") return { type: "text", text: String(b.text ?? "") };
    if (b.type === "thinking") return { type: "thinking", text: String(b.thinking ?? "") };
    if (b.type === "toolCall") {
      return {
        type: "toolCall",
        callId: String(b.id ?? ""),
        name: String(b.name ?? "tool"),
        args: b.arguments,
      };
    }
    return null;
  });
}

function withSentImages(ev: NormalizedEvent): NormalizedEvent {
  if (ev.type !== "user_message") return ev;
  const m = imageLines(ev.text);
  if (!m.images.length) return ev;
  const images = [...(ev.imageBlocks ?? []), ...m.images];
  return { ...ev, text: m.text, images: images.length, imageBlocks: images };
}

export interface OmpFollowerOptions {
  history?: boolean;
  lookupModel?: (provider: string, id: string) => OmpCatalogModel | null;
  /** Returns `"oauth" | "api" | "local" | "unknown"` for a turn's provider so OAuth/Local turns don't add notional `$`. */
  classifyBilling?: (provider: string) => OmpBillingInfo["kind"];
}

export class OmpSessionFollower {
  sessionId: string | null = null;
  sessionName: string | null = null;
  model: { provider: string; id: string } | null = null;
  thinking: string | null = null;
  lastId: string | null = null;
  branched = false;
  turn: "idle" | "open" | "ended" = "idle";
  tokensPerSecond: number | null = null;
  /** Count of assistant turns billed under an OAuth subscription or local runtime (not API credits). */
  nonApiTurnCount = 0;

  /** Live `ask` tool calls seen via `tool_execution_start` / `toolCall` with no `toolResult` yet. */
  pendingAsks = new Map<string, PendingOmpAsk>();
  /** Subagent (`task`) and named service (`bash` with `name`) calls tracked from the session JSONL. */
  trackedTasks = new Map<string, TrackedOmpTask>();
  /** Last known tool intents (`i`) keyed by toolCallId so tool_ended preserves crisp titles. */
  private intents = new Map<string, string>();
  private startedCalls = new Set<string>();
  private lastContextTokens: number | null = null;
  private contextWindow: number | null = null;
  /** Cumulative spend strictly from API-billed turns (excludes notional list-price `$` on OAuth/Local turns). */
  private apiCost = 0;
  private hasApiCost = false;
  private readonly historyMode: boolean;
  private readonly lookupModel: (provider: string, id: string) => OmpCatalogModel | null;
  private readonly classifyBilling: (provider: string) => OmpBillingInfo["kind"];

  constructor(opts: OmpFollowerOptions = {}) {
    this.historyMode = Boolean(opts.history);
    this.lookupModel = opts.lookupModel ?? (() => null);
    this.classifyBilling = opts.classifyBilling ?? (() => "unknown");
  }

  adoptFrom(past: OmpSessionFollower): void {
    this.sessionId = past.sessionId;
    this.sessionName = past.sessionName;
    this.model = past.model ? { ...past.model } : null;
    this.thinking = past.thinking;
    this.lastId = past.lastId;
    this.turn = past.turn;
    this.tokensPerSecond = past.tokensPerSecond;
    this.nonApiTurnCount = past.nonApiTurnCount;
    this.lastContextTokens = past.lastContextTokens;
    this.contextWindow = past.contextWindow;
    this.apiCost = past.apiCost;
    this.hasApiCost = past.hasApiCost;
    this.pendingAsks = new Map(past.pendingAsks);
    this.trackedTasks = new Map(past.trackedTasks);
    this.intents = new Map(past.intents);
    this.startedCalls = new Set(past.startedCalls);
  }

  setContextWindow(cw: number | null): void {
    if (cw && cw > 0) this.contextWindow = cw;
  }

  /** Real API-credit spend accrued in this session (null when no API-billed turns occurred). */
  apiSpend(): number | null {
    return this.hasApiCost && this.apiCost > 0 ? this.apiCost : null;
  }

  usage(): UsageInfo {
    const contextTokens = this.lastContextTokens;
    const contextWindow = this.contextWindow;
    const percent = contextTokens !== null && contextWindow
      ? Math.round((contextTokens / contextWindow) * 100)
      : null;
    return {
      contextTokens,
      contextWindow,
      percent,
      cost: this.hasApiCost ? this.apiCost : null,
    };
  }

  private buildModelInfo(provider: string, id: string): ModelInfo {
    const cat = this.lookupModel(provider, id);
    if (cat?.contextWindow) this.contextWindow = cat.contextWindow;
    return {
      provider,
      id,
      name: cat?.name ?? formatOmpModelName(id),
      reasoning: cat ? cat.reasoning : true,
      contextWindow: cat?.contextWindow ?? this.contextWindow,
      input: cat ? cat.input : ["text", "image"],
    };
  }

  private trackPendingTool(callId: string, toolName: string, args: unknown, ts: number): void {
    const lower = toolName.toLowerCase();
    const argObj = isPlainObject(args) ? args : null;
    if (lower === "ask" && argObj && typeof argObj.html === "string") {
      this.pendingAsks.set(callId, {
        callId,
        html: argObj.html,
        intent: typeof argObj.i === "string" ? argObj.i : (this.intents.get(callId) ?? null),
        startedAt: ts,
      });
    } else if (lower === "task" && argObj) {
      const list = Array.isArray(argObj.tasks) ? argObj.tasks.filter(isPlainObject) : [];
      const label = list.length === 1
        ? String(list[0]?.name ?? list[0]?.agent ?? "subagent")
        : list.length > 1
          ? `${list.length} subagents`
          : "subagent";
      this.trackedTasks.set(callId, {
        callId,
        kind: "agent",
        name: label,
        title: typeof argObj.i === "string" ? argObj.i : (typeof list[0]?.solutionSpace === "string" ? list[0].solutionSpace : null),
        startedAt: ts,
        endedAt: null,
        state: "running",
      });
    } else if (lower === "bash" && argObj && typeof argObj.name === "string" && argObj.name.trim()) {
      this.trackedTasks.set(callId, {
        callId,
        kind: "shell",
        name: argObj.name.trim(),
        title: typeof argObj.command === "string" ? argObj.command.slice(0, 200) : null,
        startedAt: ts,
        endedAt: null,
        state: "running",
      });
    }
  }

  /** Consumes one omp JSONL entry and returns normalized events. */
  feed(entry: Record<string, unknown>): NormalizedEvent[] {
    if (!entry || typeof entry !== "object") return [];
    const type = typeof entry.type === "string" ? entry.type : "";
    const out: NormalizedEvent[] = [];
    const ts = entryTs(entry);

    // Auxiliary metadata entries can attach off earlier parentIds without switching the active branch
    if (type === "title" || type === "title_change") {
      const title = typeof entry.title === "string" ? entry.title.trim() : "";
      if (title && title !== this.sessionName) {
        this.sessionName = title;
        out.push({ type: "session", name: title, ts });
      }
      return out;
    }

    if (type === "model_usage") {
      return out;
    }

    if (type === "session") {
      const id = typeof entry.id === "string" ? entry.id : null;
      if (id) {
        this.sessionId = id;
        out.push({ type: "session", id, ts });
      }
      return out;
    }

    // Track active tree leaf; detect `/tree` branch switch during live tailing
    if (typeof entry.id === "string" && entry.id) {
      if (!this.historyMode && this.lastId !== null && typeof entry.parentId === "string" && entry.parentId !== this.lastId) {
        this.branched = true;
      }
      this.lastId = entry.id;
    }

    if (type === "model_change") {
      const ref = typeof entry.model === "string"
        ? parseOmpModelRef(entry.model)
        : (typeof entry.modelId === "string" ? { provider: String(entry.provider ?? ""), id: entry.modelId } : null);
      if (ref) {
        this.model = ref;
        out.push({ type: "model", model: this.buildModelInfo(ref.provider, ref.id), ts });
      }
      return out;
    }

    if (type === "thinking_level_change") {
      const level = typeof entry.thinkingLevel === "string" ? entry.thinkingLevel : null;
      if (level) {
        this.thinking = level;
        out.push({ type: "thinking", level, ts });
      }
      return out;
    }

    if (type === "session_info") {
      const name = typeof entry.name === "string" ? entry.name.trim() : "";
      if (name && name !== this.sessionName) {
        this.sessionName = name;
        out.push({ type: "session", name, ts });
      }
      return out;
    }

    if (type === "compaction") {
      const tokensBefore = numVal(entry.tokensBefore);
      const summary = typeof entry.summary === "string" ? entry.summary : "";
      out.push({ type: "compaction", phase: "end", outcome: "done", ...(tokensBefore !== undefined ? { tokensBefore } : {}), ts });
      if (summary) out.push({ type: "custom", customType: "compaction", text: summary, ts });
      return out;
    }

    if (type === "branch_summary") {
      const summary = typeof entry.summary === "string" ? entry.summary : "";
      if (summary) out.push({ type: "custom", customType: "branch_summary", text: summary, ts });
      return out;
    }

    if (type === "custom") {
      const customType = typeof entry.customType === "string" ? entry.customType : "";
      if (customType === "tool_execution_start" && isPlainObject(entry.data)) {
        const d = entry.data;
        const callId = typeof d.toolCallId === "string" ? d.toolCallId : "";
        const toolName = typeof d.toolName === "string" ? d.toolName : "";
        const intent = typeof d.intent === "string" && d.intent.trim() ? d.intent.trim() : null;
        if (callId && toolName) {
          if (intent) this.intents.set(callId, intent);
          this.trackPendingTool(callId, toolName, d.args, ts);
          if (!this.historyMode) {
            this.startedCalls.add(callId);
            out.push({ type: "tool_started", callId, name: toolName, ...(d.args !== undefined ? { args: d.args } : {}), ts });
            if (intent) out.push({ type: "tool_label", callId, label: intent, ts });
          }
        }
      }
      return out;
    }

    if (type === "custom_message") {
      if (entry.display === false) return out;
      const customType = String(entry.customType ?? "extension");
      const rawText = contentText(entry.content);
      if (customType === "advisor") {
        const parsed = parseOmpAdvisorMessage(entry.details, rawText);
        if (parsed) {
          out.push({ type: "custom", customType, text: parsed.text, advisor: parsed.advisor, ts });
        }
        return out;
      }
      if (rawText) {
        out.push({ type: "custom", customType, text: rawText, ts });
      }
      return out;
    }

    if (type !== "message" || !isPlainObject(entry.message)) return out;
    const m = entry.message;
    const role = typeof m.role === "string" ? m.role : "";

    if (role === "user") {
      this.turn = "open";
      const text = echoText(m.content);
      const imgs = imageBlocks(m.content);
      const count = Math.max(countImages(m.content), imgs.length);
      const env = isSystemEnvelope(text);
      const ev: NormalizedEvent = {
        type: "user_message",
        text,
        images: count,
        ...(imgs.length ? { imageBlocks: imgs } : {}),
        ...(env ? { source: "system" as const } : {}),
        ts,
      };
      out.push(withSentImages(ev));
      return out;
    }

    if (role === "assistant") {
      const provider = typeof m.provider === "string" ? m.provider : (this.model?.provider ?? "");
      const modelId = typeof m.model === "string" ? m.model : (this.model?.id ?? "");
      if (modelId && (!this.model || this.model.id !== modelId || this.model.provider !== provider)) {
        this.model = { provider, id: modelId };
        out.push({ type: "model", model: this.buildModelInfo(provider, modelId), ts });
      }

      const content = mapAssistantBlocks(m.content);
      const rawUsage = usageOf(m);
      const billingKind = provider ? this.classifyBilling(provider) : "unknown";
      const isNonApi = billingKind === "oauth" || billingKind === "local";
      if (isNonApi) this.nonApiTurnCount++;
      const usage = rawUsage && isNonApi ? { ...rawUsage, cost: null } : rawUsage;
      if (usage) {
        const ctxTok = isPlainObject(m.contextSnapshot) && typeof m.contextSnapshot.promptTokens === "number"
          ? m.contextSnapshot.promptTokens
          : usage.input + usage.cacheRead + usage.cacheWrite;
        if (ctxTok > 0) this.lastContextTokens = ctxTok;
        if (usage.cost !== null && !isNonApi) {
          this.apiCost += usage.cost;
          this.hasApiCost = true;
        }
      }

      const durationMs = numVal(m.duration);
      const ttft = numVal(m.ttft);
      if (usage && usage.output > 0 && durationMs !== undefined) {
        const genMs = ttft !== undefined && durationMs > ttft ? durationMs - ttft : durationMs;
        if (genMs >= 50) {
          this.tokensPerSecond = Math.round((usage.output / (genMs / 1000)) * 10) / 10;
        }
      }

      const stopReason = typeof m.stopReason === "string" ? (m.stopReason as StopReason) : undefined;
      const error = typeof m.errorMessage === "string" ? m.errorMessage : undefined;
      out.push({
        type: "assistant_end",
        content,
        ...(stopReason ? { stopReason } : {}),
        ...(error ? { error } : {}),
        ...(modelId ? { model: provider ? `${provider}/${modelId}` : modelId } : {}),
        ...(usage ? { usage } : {}),
        ...(durationMs !== undefined ? { durationMs: Math.round(durationMs) } : {}),
        ts,
      });

      let hasToolCalls = false;
      for (const b of content) {
        if (b?.type !== "toolCall") continue;
        hasToolCalls = true;
        this.trackPendingTool(b.callId, b.name, b.args, ts);
        const intent = this.intents.get(b.callId)
          ?? (isPlainObject(b.args) && typeof b.args.i === "string" && b.args.i.trim() ? b.args.i.trim() : null);
        if (intent) out.push({ type: "tool_label", callId: b.callId, label: intent, ts });
        if (!this.historyMode && !this.startedCalls.has(b.callId)) {
          this.startedCalls.add(b.callId);
          out.push({ type: "tool_started", callId: b.callId, name: b.name, args: b.args, ts });
        }
      }
      this.turn = hasToolCalls ? "open" : "ended";
      return out;
    }

    if (role === "toolResult") {
      const callId = typeof m.toolCallId === "string" ? m.toolCallId : "";
      const toolName = typeof m.toolName === "string" ? m.toolName : "tool";
      const isError = m.isError === true;
      const output = resultText(m.content);
      const imgs = resultImages(m.content);

      if (callId) {
        this.pendingAsks.delete(callId);
        const tracked = this.trackedTasks.get(callId);
        if (tracked) {
          tracked.endedAt = ts;
          tracked.state = isError ? "failed" : "done";
        }
      }

      out.push({
        type: "tool_ended",
        callId,
        name: toolName,
        isError,
        output,
        ...(imgs.length ? { images: imgs } : {}),
        ...(m.details !== undefined ? { result: m.details } : {}),
        ts,
      });

      // Phased `todo` checklist updates come straight from `details.phases`
      if (toolName.toLowerCase() === "todo" && m.details !== undefined) {
        const plan = extractOmpTodoPlan(m.details);
        if (plan) {
          out.push({ type: "plan", steps: plan.steps, phases: plan.phases, ts });
        }
      }
      return out;
    }

    if (role === "bashExecution") {
      const command = typeof m.command === "string" ? m.command : "";
      const output = typeof m.output === "string" ? m.output : "";
      const exitCode = numVal(m.exitCode);
      const isError = m.cancelled === true || (exitCode !== undefined && exitCode !== 0);
      const callId = `omp-bang-${typeof entry.id === "string" ? entry.id : ts}`;
      out.push({ type: "tool_call", callId, name: "bash", args: { command }, ts });
      out.push({
        type: "tool_ended",
        callId,
        name: "bash",
        args: { command },
        isError,
        output,
        result: exitCode !== undefined ? { exitCode } : undefined,
        ts,
      });
      return out;
    }

    return out;
  }
}
