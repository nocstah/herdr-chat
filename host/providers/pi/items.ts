// Pi session JSONL parser and incremental live follower for the terminal view
// (terminal.ts).
//
// Pi persists sessions as a tree of JSONL entries (`id` / `parentId`, docs:
// session-format.md):
//   session | message | model_change | thinking_level_change | compaction |
//   branch_summary | custom_message | session_info | usage | label | custom |
//   context_edit
//
// On history load, `activeBranchEntries` walks from the current leaf (last tree
// entry) back to the root so abandoned `/tree` branches stay out of the timeline.
// During live tailing, `PiSessionFollower` converts each newly appended entry into
// NormalizedEvents and flags `branched = true` if a new entry's `parentId` jumps
// off the current leaf (triggering a clean reload onto the new branch).
import { contentText, countImages, echoText, imageBlocks, resultImages, resultText } from "./content.ts";
import { assistantEnd } from "./adapter.ts";
import { userText } from "./skill.ts";
import { imageLines } from "../sent-images.ts";
import { newId } from "../../timeline.ts";
import { isSystemEnvelope } from "../../envelopes.ts";
import type { ModelInfo, NormalizedEvent, UsageInfo } from "../types.ts";
import type { PiCatalogModel } from "./models.ts";

type Rec = Record<string, any>;

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}
function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}
function entryTs(entry: Rec): number {
  const mTs = num(entry.message?.timestamp);
  if (mTs !== undefined) return mTs;
  if (typeof entry.timestamp === "string") {
    const parsed = Date.parse(entry.timestamp);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

/** Strips `[Image available at: …]` / `@/path/img.png` mentions into real inline image thumbnails. */
export function withSentImages(ev: NormalizedEvent): NormalizedEvent {
  if (ev.type !== "user_message") return ev;
  const m = imageLines(ev.text);
  if (!m.images.length) return ev;
  const images = [...(ev.imageBlocks ?? []), ...m.images];
  return { ...ev, text: m.text, images: images.length, imageBlocks: images };
}

/**
 * Walks Pi's `id`/`parentId` session tree from the last tree entry (active leaf) back
 * to the root, returning entries in chronological order. Legacy v1 sessions without `id`
 * fields are returned as-is.
 */
export function activeBranchEntries(entries: Rec[]): { header: Rec | null; branch: Rec[]; leafId: string | null } {
  let header: Rec | null = null;
  const treeEntries: Rec[] = [];
  for (const e of entries) {
    if (!e || typeof e !== "object") continue;
    if (e.type === "session") {
      if (!header) header = e;
      continue;
    }
    treeEntries.push(e);
  }
  if (!treeEntries.length) return { header, branch: [], leafId: null };

  const byId = new Map<string, Rec>();
  let lastId: string | null = null;
  for (const e of treeEntries) {
    if (typeof e.id === "string" && e.id) {
      byId.set(e.id, e);
      lastId = e.id;
    }
  }
  if (!lastId) return { header, branch: treeEntries, leafId: null };

  const path: Rec[] = [];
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

export type FollowerOptions = {
  /** History replay omits live `tool_started` spinners (completed sessions load cleanly). */
  history?: boolean;
  /** Optional catalog lookup so model events carry contextWindow, reasoning, and image support. */
  lookupModel?: (provider: string, id: string) => PiCatalogModel | null;
};

export class PiSessionFollower {
  sessionId: string | null = null;
  sessionName: string | null = null;
  model: { provider: string; id: string } | null = null;
  thinking: string | null = null;
  lastId: string | null = null;
  branched = false;
  turn: "idle" | "open" | "ended" = "idle";

  private lastContextTokens: number | null = null;
  private contextWindow: number | null = null;
  private totalCost = 0;
  private hasCost = false;
  private readonly historyMode: boolean;
  private readonly lookupModel: (provider: string, id: string) => PiCatalogModel | null;

  constructor(opts: FollowerOptions = {}) {
    this.historyMode = Boolean(opts.history);
    this.lookupModel = opts.lookupModel ?? (() => null);
  }

  /** Copies accumulated state from a history replay pass into a live follower. */
  adoptFrom(past: PiSessionFollower): void {
    this.sessionId = past.sessionId;
    this.sessionName = past.sessionName;
    this.model = past.model ? { ...past.model } : null;
    this.thinking = past.thinking;
    this.lastId = past.lastId;
    this.turn = past.turn;
    this.lastContextTokens = past.lastContextTokens;
    this.contextWindow = past.contextWindow;
    this.totalCost = past.totalCost;
    this.hasCost = past.hasCost;
  }

  setContextWindow(cw: number | null): void {
    if (cw && cw > 0) this.contextWindow = cw;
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
      cost: this.hasCost ? this.totalCost : null,
    };
  }

  private buildModelInfo(provider: string, id: string): ModelInfo {
    const cat = this.lookupModel(provider, id);
    if (cat?.contextWindow) this.contextWindow = cat.contextWindow;
    return {
      provider,
      id,
      name: cat?.name ?? id,
      reasoning: cat ? cat.reasoning : true,
      contextWindow: cat?.contextWindow ?? this.contextWindow,
      input: cat ? (cat.images ? ["text", "image"] : ["text"]) : ["text", "image"],
    };
  }

  private addCost(u: unknown): void {
    if (!u || typeof u !== "object") return;
    const usage = u as Rec;
    const total = typeof usage.cost === "object" && usage.cost ? num(usage.cost.total) : num(usage.cost);
    if (total !== undefined && total >= 0) {
      this.totalCost += total;
      this.hasCost = true;
    }
  }

  private noteContextUsage(u: unknown): void {
    if (!u || typeof u !== "object") return;
    const usage = u as Rec;
    const total = num(usage.totalTokens);
    if (total !== undefined && total > 0) {
      this.lastContextTokens = total;
      return;
    }
    const input = num(usage.input) ?? 0;
    const output = num(usage.output) ?? 0;
    const cacheRead = num(usage.cacheRead) ?? 0;
    const cacheWrite = num(usage.cacheWrite) ?? 0;
    const sum = input + output + cacheRead + cacheWrite;
    if (sum > 0) this.lastContextTokens = sum;
  }

  feed(entry: Rec): NormalizedEvent[] {
    if (!entry || typeof entry !== "object") return [];
    const out: NormalizedEvent[] = [];

    if (entry.type === "session") {
      if (typeof entry.id === "string" && entry.id) this.sessionId = entry.id;
      return out;
    }

    // Track tree continuity during live tailing: if a new entry's parentId isn't our current
    // leaf (and isn't the first entry), the user branched via `/tree`.
    if (!this.historyMode && typeof entry.id === "string" && entry.id) {
      if (this.lastId !== null && entry.parentId !== undefined && entry.parentId !== this.lastId) {
        this.branched = true;
        return out;
      }
      this.lastId = entry.id;
    } else if (typeof entry.id === "string" && entry.id) {
      this.lastId = entry.id;
    }

    const ts = entryTs(entry);

    switch (entry.type) {
      case "model_change": {
        const provider = str(entry.provider);
        const modelId = str(entry.modelId);
        if (provider && modelId && (this.model?.provider !== provider || this.model?.id !== modelId)) {
          this.model = { provider, id: modelId };
          out.push({ type: "model", model: this.buildModelInfo(provider, modelId) });
        }
        return out;
      }
      case "thinking_level_change": {
        const level = str(entry.thinkingLevel);
        if (level && level !== this.thinking) {
          this.thinking = level;
          out.push({ type: "thinking", level });
        }
        return out;
      }
      case "session_info": {
        const name = typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : null;
        if (name !== this.sessionName) {
          this.sessionName = name;
          out.push({ type: "session", name });
        }
        return out;
      }
      case "usage": {
        this.addCost(entry.usage);
        return out;
      }
      case "compaction": {
        this.addCost(entry.usage);
        out.push({
          type: "notice",
          level: "info",
          source: "compaction",
          text: `Compacted the conversation (${Math.round((num(entry.tokensBefore) ?? 0) / 1000)}k tokens before).`,
          ts,
        });
        return out;
      }
      case "branch_summary": {
        this.addCost(entry.usage);
        out.push({
          type: "notice",
          level: "info",
          source: "host",
          text: "Continued from another branch.",
          ts,
        });
        return out;
      }
      case "custom_message": {
        if (entry.display !== false) {
          out.push({
            type: "custom",
            customType: str(entry.customType) ?? "custom",
            text: contentText(entry.content),
            ts,
          });
        }
        return out;
      }
      case "message": {
        const m: Rec = entry.message;
        if (!m || typeof m !== "object") return out;
        return this.feedMessage(m, ts);
      }
      default:
        return out;
    }
  }

  private feedMessage(m: Rec, ts: number): NormalizedEvent[] {
    const out: NormalizedEvent[] = [];
    switch (m.role) {
      case "system":
        return out;
      case "user": {
        this.turn = "open";
        const blocks = imageBlocks(m.content);
        const parsed = userText(blocks.length ? echoText(m.content) : contentText(m.content));
        const ev: NormalizedEvent = {
          type: "user_message",
          ...parsed,
          images: countImages(m.content),
          imageBlocks: blocks,
          source: isSystemEnvelope(parsed.text) ? "system" : "composer",
          ts,
        };
        out.push(withSentImages(ev));
        return out;
      }
      case "assistant": {
        const provider = str(m.provider);
        const modelId = str(m.model);
        if (provider && modelId && (this.model?.provider !== provider || this.model?.id !== modelId)) {
          this.model = { provider, id: modelId };
          out.push({ type: "model", model: this.buildModelInfo(provider, modelId) });
        }
        const level = str(m.thinkingLevel);
        if (level && level !== this.thinking) {
          this.thinking = level;
          out.push({ type: "thinking", level });
        }
        this.addCost(m.usage);
        if (m.stopReason !== "error" && m.stopReason !== "aborted") {
          this.noteContextUsage(m.usage);
        }
        const end = assistantEnd(m);
        out.push({ ...end, ts });
        if (!this.historyMode && end.stopReason === "toolUse") {
          for (const b of end.content) {
            if (b && b.type === "toolCall") {
              out.push({ type: "tool_started", callId: b.callId, name: b.name, args: b.args, ts });
            }
          }
        }
        this.turn = end.stopReason === "toolUse" ? "open" : "ended";
        return out;
      }
      case "toolResult": {
        this.addCost(m.usage);
        const result = { content: m.content, details: m.details };
        const durationMs = num(m.durationMs);
        out.push({
          type: "tool_ended",
          callId: String(m.toolCallId),
          name: str(m.toolName) ?? "tool",
          isError: m.isError === true,
          output: resultText(result),
          images: resultImages(result),
          result,
          ...(durationMs !== undefined ? { durationMs } : {}),
          ts,
        });
        return out;
      }
      case "bashExecution": {
        const callId = newId("you-bash");
        const args = { command: m.command };
        const output = String(m.output ?? "");
        const first = String(m.command ?? "").split(/\r?\n/, 1)[0] ?? "";
        const label = m.excludeFromContext === true ? `$ ${first} (not in context)` : undefined;
        out.push({ type: "tool_call", callId, name: "bash", args, ...(label ? { label } : {}), ts });
        out.push({
          type: "tool_ended",
          callId,
          name: "bash",
          isError: m.cancelled === true || (m.exitCode ?? 0) !== 0,
          output,
          result: { content: [{ type: "text", text: output }], structuredContent: { exit_code: m.exitCode ?? null } },
          ts,
        });
        return out;
      }
      case "custom":
        if (m.display !== false) {
          out.push({ type: "custom", customType: str(m.customType) ?? "custom", text: contentText(m.content), ts });
        }
        return out;
      case "compactionSummary":
        out.push({
          type: "notice",
          level: "info",
          source: "compaction",
          text: `Compacted the conversation (${Math.round((num(m.tokensBefore) ?? 0) / 1000)}k tokens before).`,
          ts,
        });
        return out;
      case "branchSummary":
        out.push({
          type: "notice",
          level: "info",
          source: "host",
          text: "Continued from another branch.",
          ts,
        });
        return out;
      default:
        return out;
    }
  }
}
