// A Claude Code transcript on disk → the normalized events that rebuild the
// timeline. `--resume` replays nothing on stdout, so this is the only history.
// The active branch is the parentUuid chain back from the last record;
// compaction boundaries continue through logicalParentUuid, so what came
// before a compaction stays visible (with a compaction notice), as live.
import { existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { bashEvents, CLAUDE_SKIP_HEAD_RE, imageFile, isHumanPrompt, readAgentMeta, readTranscript, promptText, queuedPrompt, sentImages } from "./sessions.ts";
import { readJsonlFrom } from "../../jsonl.ts";
import { imageLines } from "../sent-images.ts";
import { imagesOf, shownBlock, textOf, toolEnded, usageOf } from "./mapper.ts";
import { ReplScripts, endTexts, scriptEndTimes, type Relabel } from "./repl.ts";
import { isSystemEnvelope, launchInfoOf, parseTaskNotificationMeta, type LaunchInfo } from "../../envelopes.ts";
import type { ImageBlock, NormalizedEvent, AssistantBlock, StopReason, EventOf } from "../types.ts";

type Rec = Record<string, any>;

const STOP: Record<string, StopReason> = { end_turn: "stop", stop_sequence: "stop", tool_use: "toolUse", max_tokens: "length", refusal: "error" };

function tsOf(r: Rec): number | undefined {
  const t = typeof r.timestamp === "string" ? Date.parse(r.timestamp) : NaN;
  return Number.isFinite(t) ? t : undefined;
}

/** The records of the active branch, oldest first: back from the last record, or from `upTo`. */
export function activeBranch(records: Rec[], upTo?: string): Rec[] {
  const byUuid = new Map<string, Rec>();
  let leaf: Rec | null = null;
  for (const r of records) {
    if (typeof r.uuid !== "string" || r.isSidechain) continue;
    byUuid.set(r.uuid, r);
    if (r.type === "user" || r.type === "assistant" || r.type === "system" || r.type === "attachment") leaf = r;
  }
  if (upTo) leaf = byUuid.get(upTo) ?? null;
  const chain: Rec[] = [];
  const seen = new Set<string>();
  for (let r = leaf; r && !seen.has(r.uuid); ) {
    seen.add(r.uuid);
    chain.push(r);
    const up = r.parentUuid ?? r.logicalParentUuid;
    r = typeof up === "string" ? byUuid.get(up) ?? null : null;
  }
  return chain.reverse();
}

function localStdout(text: string): string | null {
  const m = /^\s*<local-command-stdout>([\s\S]*?)<\/local-command-stdout>\s*$/.exec(text);
  return m ? m[1]!.trim() : null;
}

/** A message the person typed: images sent as @ mentions (from this view or outside, e.g. OmaRelay) are shown as its images. */
function typedMessage(typed: string, content: unknown, t: { ts?: number }, extra: { via?: string } = {}): EventOf<"user_message"> {
  const sent = sentImages(typed);
  const mentioned = imageLines(sent.text);
  const images = [...imagesOf(content), ...sent.files.map(imageFile).filter((b): b is ImageBlock => b !== null), ...mentioned.images];
  return { type: "user_message", text: mentioned.text, images: images.length, ...(images.length ? { imageBlocks: images } : {}), source: "composer", ...(extra.via ? { via: extra.via } : {}), ...t };
}

type Ctx = {
  names: Map<string, string>;
  launches: Map<string, LaunchInfo>;
  out: NormalizedEvent[]; sessionDir: string; bash: { callId: string | null }; repl: ReplScripts;
  /**
   * Tool results off the active branch, by call id. Code Mode writes a REPL call's "(dispatched #N)" result beside the
   * branch (the branch goes on from the Poll made in the same message), so its row ends from here.
   */
  offBranch: Map<string, { b: Rec; r: Rec }>;
};

const relabel = (xs: Relabel[]): NormalizedEvent[] => xs.map((x) => ({ type: "tool_label", callId: x.callId, label: x.label }));

function emitAssistant(group: Rec[], ctx: Ctx, parent?: string): void {
  const first = group[0]!;
  const m: Rec = first.message ?? {};
  const blocks: Rec[] = group.flatMap((r) => (Array.isArray(r.message?.content) ? r.message.content : []));
  const last = group.at(-1)!.message ?? {};
  const ts = tsOf(first);
  const p = parent ? { parent } : {};
  const content: (AssistantBlock | null)[] = blocks.map((b) => {
    if (b.type === "text" || b.type === "thinking") return shownBlock(b);
    if (b.type === "tool_use") {
      ctx.names.set(String(b.id), String(b.name ?? "tool"));
      return { type: "toolCall", callId: String(b.id), name: String(b.name ?? "tool"), args: b.input };
    }
    return null;
  });
  if (parent) {
    // Live, a subagent's messages arrive one record at a time with no stop reason.
    for (const r of group) {
      const c: Rec[] = Array.isArray(r.message?.content) ? r.message.content : [];
      const texts = c.map(shownBlock);
      if (texts.some(Boolean)) ctx.out.push({ type: "assistant_end", content: texts, ...p, ...(tsOf(r) ? { ts: tsOf(r) } : {}) });
      for (const b of c) {
        if (b.type !== "tool_use") continue;
        ctx.names.set(String(b.id), String(b.name ?? "tool"));
        ctx.out.push({ type: "tool_call", callId: String(b.id), name: String(b.name ?? "tool"), args: b.input, ...p, ...(ts ? { ts } : {}) });
      }
    }
    return;
  }
  const synthetic = m.model === "<synthetic>";
  const stop = typeof last.stop_reason === "string" ? STOP[last.stop_reason] ?? "stop" : blocks.at(-1)?.type === "tool_use" ? "toolUse" : "stop";
  const isError = typeof first.error === "string" || first.isApiErrorMessage === true;
  const usage = synthetic ? undefined : usageOf(last.usage);
  ctx.out.push({
    type: "assistant_end", content, stopReason: isError ? "error" : stop, ...(isError ? { error: textOf(blocks) || String(first.error) } : {}),
    ...(usage ? { usage } : {}), ...(!synthetic && typeof m.model === "string" ? { model: m.model } : {}), ...(ts ? { ts } : {}),
  });
  for (const b of blocks) {
    if (b.type !== "tool_use") continue;
    const id = String(b.id);
    const name = String(b.name ?? "tool");
    ctx.launches.set(id, launchInfoOf(name, b.input, ts));
    const label = ctx.repl.call(id, name, b.input, ts);
    ctx.out.push({ type: "tool_call", callId: id, name, args: b.input, ...(label ? { label } : {}), ...(ts ? { ts } : {}) });
    const off = name === "REPL" ? ctx.offBranch.get(id) : undefined;
    if (off) {
      ctx.offBranch.delete(id);
      const at = tsOf(off.r);
      ctx.out.push({ ...toolEnded(off.b, name, off.r.toolUseResult, false), ...(at ? { ts: at } : {}) });
      ctx.out.push(...relabel(ctx.repl.result(id, off.b.content, at ?? 0)));
    }
  }
}

function emitRecords(records: Rec[], ctx: Ctx, parent?: string): void {
  let group: Rec[] = [];
  const flush = () => {
    if (group.length) emitAssistant(group, ctx, parent);
    group = [];
  };
  for (const r of records) {
    if (r.type === "assistant") {
      if (group.length && group[0]!.message?.id !== r.message?.id) flush();
      group.push(r);
      continue;
    }
    // A message typed while the agent worked, handed to it mid-turn (sessions.ts queuedPrompt): shown where it went in.
    if (r.type === "attachment") {
      // Events delivered beside a Poll (a Code Mode script's end among them).
      if (!parent) for (const s of endTexts(r)) ctx.out.push(...relabel(ctx.repl.text(s)));
      const q = parent ? null : queuedPrompt(r);
      if (!q) continue;
      flush();
      const ts = tsOf(r);
      ctx.out.push(typedMessage(q.text, q.content, ts ? { ts } : {}));
      continue;
    }
    if (r.type !== "user" && r.type !== "system") continue;
    flush();
    const ts = tsOf(r);
    const t = ts ? { ts } : {};
    const p = parent ? { parent } : {};
    if (r.type === "system") {
      if (parent) continue;
      if (r.subtype === "compact_boundary") {
        const md: Rec = r.compactMetadata ?? r.compact_metadata ?? {};
        const before = md.preTokens ?? md.pre_tokens;
        ctx.out.push({ type: "notice", level: "info", source: "compaction", text: `Compacted the conversation (${Math.round((typeof before === "number" ? before : 0) / 1000)}k tokens before).`, ...t });
      } else if (r.subtype === "oversized_stub") {
        const mb = typeof r.oversizedBytes === "number" ? (r.oversizedBytes / 1048576).toFixed(1) : ">64";
        ctx.out.push({ type: "notice", level: "info", source: "host", text: `Skipped an oversized transcript record (${mb} MiB).`, ...t });
      } else if (r.subtype === "local_command" && typeof r.content === "string") {
        const stdout = localStdout(r.content);
        if (stdout !== null) {
          if (stdout) ctx.out.push({ type: "assistant_end", content: [{ type: "text", text: stdout }], stopReason: "stop", ...t });
        } else {
          const cmd = promptText({ type: "user", message: { content: r.content } });
          if (cmd) ctx.out.push({ type: "user_message", text: cmd, images: 0, source: "composer", ...t });
        }
      }
      continue;
    }
    const c = r.message?.content;
    if (Array.isArray(c) && c.some((b: Rec) => b?.type === "tool_result")) {
      for (const b of c) {
        if (b?.type !== "tool_result") continue;
        const declined = r.permissionDecision?.decision === "reject" || r.toolDenialKind === "permission-rule";
        const name = ctx.names.get(String(b.tool_use_id)) ?? "tool";
        ctx.out.push({ ...toolEnded(b, name, r.toolUseResult, declined, parent), ...t });
        // A subagent's own steps live in their own file, nested under its card.
        const agentId = r.toolUseResult?.agentId;
        if ((name === "Agent" || name === "Task") && typeof agentId === "string") {
          const file = join(ctx.sessionDir, "subagents", `agent-${agentId}.jsonl`);
          if (existsSync(file)) {
            const sub = readTranscript(file).filter((x) => x.type === "assistant" || (x.type === "user" && Array.isArray(x.message?.content) && x.message.content.some((b: Rec) => b?.type === "tool_result")));
            // The subagent's final report is the Agent card's output; live it isn't sent as a message.
            while (sub.length && sub.at(-1)!.type === "assistant" && !sub.at(-1)!.message?.content?.some((b: Rec) => b?.type === "tool_use")) sub.pop();
            const at = ctx.out.length - 1;
            const nested: Ctx = { ...ctx, out: [] };
            emitRecords(sub, nested, String(b.tool_use_id));
            // Nested steps come before the card ends, as live.
            ctx.out.splice(at, 0, ...nested.out);
          }
        }
        if (!parent) ctx.out.push(...relabel(ctx.repl.result(String(b.tool_use_id), b.content, ts ?? 0)));
      }
      continue;
    }
    if (parent) continue;
    // A Code Mode script's end can come in a user message.
    for (const s of endTexts(r)) ctx.out.push(...relabel(ctx.repl.text(s)));
    // A `!` command the person ran in the TUI: a Bash card (sessions.ts bashEvents).
    const bash = bashEvents(r, ctx.bash, t);
    if (bash) { ctx.out.push(...bash); continue; }
    const typed = promptText(r);
    // Our /compact isn't a prompt (live it's a compaction, shown by the boundary's notice).
    if (typed === null || /^\/compact(\s|$)/.test(typed)) continue;
    const rawMeta = parseTaskNotificationMeta(typed);
    if (rawMeta || r.origin?.kind === "task-notification") {
      const launch = rawMeta?.toolUseId ? ctx.launches.get(rawMeta.toolUseId) : undefined;
      const agentMeta = rawMeta?.taskId ? readAgentMeta(ctx.sessionDir, rawMeta.taskId) : null;
      const taskNotification = parseTaskNotificationMeta(typed, { origin: r.origin, launch, agentMeta, ts }) ?? undefined;
      ctx.out.push({ type: "user_message", text: typed, images: 0, source: "system", ...(taskNotification ? { taskNotification } : {}), ...t, ...p });
      continue;
    }
    if (isSystemEnvelope(typed)) {
      ctx.out.push({ type: "user_message", text: typed, images: 0, source: "system", ...t, ...p });
      continue;
    }
    const via = r.promptSource === "suggestion_accepted" ? "suggestion accepted" : undefined;
    ctx.out.push({ ...typedMessage(typed, c, t, { via }), ...p });
  }
  flush();
}

/** `upTo`: the record the branch ends at (a fork's `--resume-session-at`), else the last one. */
export function historyEvents(path: string, upTo?: string): NormalizedEvent[] {
  return historyOf(readTranscript(path), path, upTo);
}

/** The same, from records already read (the terminal view reads the file once for the history and its follower). */
export function historyOf(records: Rec[], path: string, upTo?: string): NormalizedEvent[] {
  if (!records.length) return [];
  const branch = activeBranch(records, upTo);
  const on = new Set(branch.map((r) => r.uuid));
  const offBranch = new Map<string, { b: Rec; r: Rec }>();
  for (const r of records) {
    const c = r.message?.content;
    if (r.type !== "user" || r.isSidechain || on.has(r.uuid) || !Array.isArray(c)) continue;
    for (const b of c) if (b?.type === "tool_result") offBranch.set(String(b.tool_use_id), { b, r });
  }
  const ctx: Ctx = {
    names: new Map(), launches: new Map(), out: [], sessionDir: join(dirname(path), path.replace(/^.*\//, "").replace(/\.jsonl$/, "")), bash: { callId: null },
    repl: new ReplScripts(scriptEndTimes(records)), offBranch,
  };
  emitRecords(branch, ctx);
  return ctx.out;
}

/**
 * The person's prompts on the active branch, oldest first, each with `at`:
 * the last assistant message before it, where a fork resumes
 * (`--resume-session-at`); null for the first prompt (nothing before it).
 * `upTo`: the branch ends there (the terminal view's fork, until its next prompt).
 */
export function forkPoints(path: string, upTo?: string): { id: string; text: string; at: string | null }[] {
  return forkPointsOf(readTranscript(path), upTo);
}

/** The same, from records already read. */
export function forkPointsOf(records: Rec[], upTo?: string): { id: string; text: string; at: string | null }[] {
  const out: { id: string; text: string; at: string | null }[] = [];
  let at: string | null = null;
  for (const r of activeBranch(records, upTo)) {
    if (r.type === "assistant") at = r.uuid;
    const text = promptText(r);
    if (text !== null && r.type === "user" && isHumanPrompt(r, text)) out.push({ id: r.uuid, text, at });
  }
  return out;
}

/** Whether a transcript has anything to show (streams with early stop). */
export function hasMessages(path: string): boolean {
  if (!existsSync(path)) return false;
  let found = false;
  try {
    readJsonlFrom(
      path,
      { from: 0, completeOnly: false, skipHead: (h) => CLAUDE_SKIP_HEAD_RE.test(h) },
      ({ line }) => {
        if (!line.trim()) return;
        try {
          const r = JSON.parse(line);
          if (r && typeof r === "object" && !r.isSidechain && (r.type === "assistant" || promptText(r) !== null)) {
            found = true;
            return false;
          }
        } catch {}
      },
    );
  } catch {}
  return found;
}
