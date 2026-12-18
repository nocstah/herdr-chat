// System/automated XML envelopes injected into agent transcripts (Claude Code's
// `<task-notification>`, bare `hc` exit notices `<hc>…</hc>` without `from=`,
// and Shepherdr's `<herdr-news>` / `<herdr-setting>`).
//
// Pure and provider-neutral: no I/O, so both live followers, history replay,
// and tests can classify and enrich them identically.

export type TaskNotificationKind =
  | "command"
  | "agent"
  | "monitor"
  | "workflow"
  | "orphan"
  | "artifact"
  | "task";

export type TaskNotificationMeta = {
  kind: TaskNotificationKind;
  taskId?: string;
  taskIds?: string[];
  toolUseId?: string;
  status?: string;
  exitCode?: number | null;
  summary?: string;
  command?: string;
  agentType?: string;
  outputFile?: string;
  durationMs?: number;
  tokens?: number;
  toolUses?: number;
  worktreeBranch?: string;
  worktreePath?: string;
  note?: string;
  result?: string;
  event?: string;
  taskType?: string;
  producer?: string;
  runId?: string;
};

export type LaunchInfo = {
  name: string;
  ts?: number;
  command?: string;
  description?: string;
  agentType?: string;
};

type Rec = Record<string, any>;

const TASK_NOTIF_RE = /^\s*<task-notification>([\s\S]*?)<\/task-notification>\s*$/;
const BARE_HC_RE = /^\s*<hc(\s[^>]*)?>([\s\S]*?)<\/hc>\s*$/;
const HERDR_NEWS_BLOCK_RE = /^\s*(?:<herdr-news\b[^>]*>[\s\S]*?<\/herdr-news>\s*)+$/;
const HERDR_SETTING_BLOCK_RE = /^\s*(?:<herdr-setting\b[^>]*>[\s\S]*?<\/herdr-setting>\s*)+$/;

export function isTaskNotificationText(text: string): boolean {
  return TASK_NOTIF_RE.test(text);
}

/** `<hc>…</hc>` without a `from="…"` sender attribute (e.g. `hc run --notify` / `hc wait` exit notices). */
export function isBareHcEnvelope(text: string): boolean {
  const m = BARE_HC_RE.exec(text);
  if (!m) return false;
  const attrs = m[1] ?? "";
  return !/\bfrom="[^"]*"/.test(attrs);
}

export function isHerdrNewsEnvelope(text: string): boolean {
  return HERDR_NEWS_BLOCK_RE.test(text);
}

export function isHerdrSettingEnvelope(text: string): boolean {
  return HERDR_SETTING_BLOCK_RE.test(text);
}

/** True when `text` is an automated system/event XML envelope (not a human prompt or `<hc from>` report). */
export function isSystemEnvelope(text: string): boolean {
  const s = text.trimStart();
  if (!s.startsWith("<")) return false;
  return isTaskNotificationText(text)
    || isBareHcEnvelope(text)
    || isHerdrNewsEnvelope(text)
    || isHerdrSettingEnvelope(text);
}

function tagValue(body: string, tag: string): string | undefined {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`).exec(body);
  const v = m?.[1]?.trim();
  return v ? v : undefined;
}

function allTagValues(body: string, tag: string): string[] {
  const out: string[] = [];
  for (const m of body.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, "g"))) {
    const v = m[1]?.trim();
    if (v) out.push(v);
  }
  return out;
}

function numTag(body: string, tag: string): number | undefined {
  const raw = tagValue(body, tag);
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

function trimCommand(cmd: string | undefined, max = 320): string | undefined {
  if (!cmd) return undefined;
  const clean = cmd.trim();
  if (!clean) return undefined;
  return clean.length > max ? clean.slice(0, max - 1).trimEnd() + "…" : clean;
}

/** Pulls compact launch info from a Claude Code `tool_use` block so its later `<task-notification>` can reference it. */
export function launchInfoOf(name: string, input: unknown, ts?: number): LaunchInfo {
  const a: Rec = input && typeof input === "object" ? (input as Rec) : {};
  const command = typeof a.command === "string" ? trimCommand(a.command) : undefined;
  const description = typeof a.description === "string" && a.description.trim() ? a.description.trim() : undefined;
  const agentType = typeof a.subagent_type === "string" && a.subagent_type.trim()
    ? a.subagent_type.trim()
    : typeof a.agent_type === "string" && a.agent_type.trim()
      ? a.agent_type.trim()
      : undefined;
  return {
    name,
    ...(ts !== undefined ? { ts } : {}),
    ...(command ? { command } : {}),
    ...(description ? { description } : {}),
    ...(agentType ? { agentType } : {}),
  };
}

/**
 * Parses a Claude Code `<task-notification>…</task-notification>` message and optionally
 * enriches it with the JSONL record's `origin`, the originating `tool_use` launch info,
 * and background subagent metadata (`agent-<id>.meta.json`).
 */
export function parseTaskNotificationMeta(
  text: string,
  opts: { origin?: Rec | null; launch?: LaunchInfo | null; agentMeta?: Rec | null; ts?: number } = {},
): TaskNotificationMeta | null {
  const m = TASK_NOTIF_RE.exec(text);
  if (!m) return null;
  const body = m[1]!;

  const rawTaskIds = allTagValues(body, "task-id");
  const isOrphanSummary = rawTaskIds.some((id) => id.startsWith("__orphan_summary__"));
  const cleanTaskIds = rawTaskIds.filter((id) => !id.startsWith("__orphan_summary__"));
  const taskId = cleanTaskIds[0];
  const toolUseId = tagValue(body, "tool-use-id");
  const outputFile = tagValue(body, "output-file");
  const status = tagValue(body, "status");
  const summary = tagValue(body, "summary");
  const taskType = tagValue(body, "task-type");
  let note = tagValue(body, "note");
  const result = tagValue(body, "result");
  const event = tagValue(body, "event");

  // Some notifications (e.g. `artifact-auto-react`) place explanatory prose directly inside
  // `<task-notification>` outside any inner tags after `<summary>`.
  if (!note && !result && !event) {
    const stripped = body.replace(/<([a-zA-Z0-9_-]+)>[\s\S]*?<\/\1>/g, "").trim();
    if (stripped) note = stripped;
  }

  const exitMatch = summary ? /\(exit code (-?\d+)\)/.exec(summary) : null;
  const exitCode = exitMatch ? Number(exitMatch[1]) : undefined;

  const usageBody = tagValue(body, "usage") ?? body;
  const xmlDuration = numTag(usageBody, "duration_ms");
  const tokens = numTag(usageBody, "subagent_tokens") ?? numTag(usageBody, "total_tokens");
  const toolUses = numTag(usageBody, "tool_uses");

  const worktreeBranch = tagValue(body, "worktreeBranch")
    ?? (typeof opts.agentMeta?.worktreeBranch === "string" && opts.agentMeta.worktreeBranch.trim() ? opts.agentMeta.worktreeBranch.trim() : undefined);
  const worktreePath = tagValue(body, "worktreePath");

  const launch = opts.launch ?? null;
  const computedDuration = xmlDuration !== undefined
    ? xmlDuration
    : launch?.ts !== undefined && opts.ts !== undefined && opts.ts >= launch.ts
      ? opts.ts - launch.ts
      : undefined;

  const agentType = launch?.agentType
    ?? (typeof opts.agentMeta?.agentType === "string" && opts.agentMeta.agentType.trim() ? opts.agentMeta.agentType.trim() : undefined);
  const command = launch?.command;

  let kind: TaskNotificationKind = "task";
  if (taskType === "artifact-auto-react" || /artifact auto-reply/i.test(summary ?? "")) kind = "artifact";
  else if (isOrphanSummary || /didn't finish before the previous session ended/i.test(summary ?? "")) kind = "orphan";
  else if (/^(?:Dynamic )?workflow\b/i.test(summary ?? "") || taskId?.startsWith("w")) kind = "workflow";
  else if (/^Monitor\b/i.test(summary ?? "") || Boolean(event) || launch?.name === "Monitor") kind = "monitor";
  else if (/^(?:Background )?Agent\b/i.test(summary ?? "") || taskId?.startsWith("a") || launch?.name === "Agent" || launch?.name === "Task" || Boolean(agentType)) kind = "agent";
  else if (/^Background (?:shell )?command\b/i.test(summary ?? "") || launch?.name === "Bash" || taskId?.startsWith("b")) kind = "command";

  const origin = opts.origin && typeof opts.origin === "object" ? opts.origin : null;
  const producer = typeof origin?.producer === "string" && origin.producer.trim() ? origin.producer.trim() : undefined;
  const runId = typeof origin?.runId === "string" && origin.runId.trim() ? origin.runId.trim() : undefined;

  return {
    kind,
    ...(taskId ? { taskId } : {}),
    ...(cleanTaskIds.length > 1 ? { taskIds: cleanTaskIds } : {}),
    ...(toolUseId ? { toolUseId } : {}),
    ...(status ? { status } : {}),
    ...(exitCode !== undefined && Number.isFinite(exitCode) ? { exitCode } : {}),
    ...(summary ? { summary } : {}),
    ...(command ? { command } : {}),
    ...(agentType ? { agentType } : {}),
    ...(outputFile ? { outputFile } : {}),
    ...(computedDuration !== undefined ? { durationMs: computedDuration } : {}),
    ...(tokens !== undefined ? { tokens } : {}),
    ...(toolUses !== undefined ? { toolUses } : {}),
    ...(worktreeBranch ? { worktreeBranch } : {}),
    ...(worktreePath ? { worktreePath } : {}),
    ...(note ? { note } : {}),
    ...(result ? { result } : {}),
    ...(event ? { event } : {}),
    ...(taskType ? { taskType } : {}),
    ...(producer ? { producer } : {}),
    ...(runId ? { runId } : {}),
  };
}

/** Concise one-line `run_cause` text for an autonomous run woken by a `<task-notification>`. */
export function taskNotificationCause(meta: TaskNotificationMeta): string {
  switch (meta.kind) {
    case "command": return "Started by a background command.";
    case "agent": return "Started by a background agent.";
    case "monitor": return "Started by a monitor event.";
    case "workflow": return "Started by a workflow run.";
    case "artifact": return "Started by an artifact watch.";
    default: return "Started by a background task.";
  }
}
