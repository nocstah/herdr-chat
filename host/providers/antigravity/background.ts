// Antigravity CLI's background tasks (`run_command` / `schedule` backgrounded into
// `.system_generated/tasks/task-<n>.log` and shown in the TUI's bottom tasks bar),
// mapped into herdr-chat's `Background` / `BackgroundDetail` strip above the composer.
import { closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs";
import { stripAnsi } from "../../ansi.ts";
import { presentTool } from "../../tools.ts";
import type { Background, BackgroundDetail, BackgroundState, BackgroundTask } from "../types.ts";
import type { AgyScreenBackground, AgyScreenSwarm } from "./screen.ts";
import { ANTIGRAVITY_TOOLS, decodeToolArgs } from "./tools.ts";

type Rec = Record<string, any>;

/** How long an ended background task lingers on the strip before disappearing. */
export const AGY_BG_LINGER_MS = 8_000;
/** Grace window before a transcript-started running task is considered gone from an empty main screen. */
const SCREEN_ABSENCE_GRACE_MS = 2_500;
const ACTIVITY_TAIL_BYTES = 4 * 1024;
const DETAIL_TAIL_BYTES = 16 * 1024;
const ACTIVITY_MAX = 160;

const BG_START_ID_RE = /Tool is running as a background task with task id:\s*(\S+)/i;
const BG_DESC_RE = /^Task Description:\s*(.+)$/im;
const BG_LOG_RE = /Task logs are available at:\s*(?:file:\/\/)?(\S+)/i;
const SYS_BG_END_RE = /Task id "([^"]+)" (finished|was canceled|failed) with result:/i;
const SYS_BG_LOG_RE = /^Log:\s*(?:file:\/\/)?(\S+)/im;
const SYS_EXIT_CODE_RE = /Command exited with code (\d+)\.?/i;
const CANCELLED_RE = /Task "([^"]+)" cancell?ed\./i;
const TASK_STATUS_RE = /^Task:\s*(\S+)\s*\nStatus:\s*(RUNNING|DONE|COMPLETED|FAILED|CANCELL?ED)/im;
const LIST_ZERO_RE = /You have 0 background task/i;
const LIST_JSON_RE = /You have \d+ background task\(s\) currently running:\s*\n(\[[\s\S]*?\])/;
const SUBAGENT_START_RE = /Created the following subagent:\s*\n(\{[\s\S]*?\})/i;
const SYS_SUBAGENT_MSG_RE = /\[Message\][^\n]*\bsender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i;

export type TrackedTask = {
  id: string;
  fullId: string;
  kind: "shell" | "monitor" | "agent";
  name?: string;
  title: string;
  activity?: string | null;
  outputFile: string | null;
  startedAt: number;
  endedAt: number | null;
  state: BackgroundState;
  fromScreen: boolean;
};

function shortTaskId(raw: string): string {
  const clean = raw.trim().replace(/^[("']+|[)"'.,;]+$/g, "");
  return clean.split("/").pop() || clean;
}

function decodeFilePath(raw: string): string {
  const stripped = raw.trim().replace(/^file:\/\//i, "").replace(/[.,;)]+$/, "");
  try {
    return decodeURIComponent(stripped);
  } catch {
    return stripped;
  }
}

function tsOf(r: Rec): number | null {
  const t = typeof r.created_at === "string" ? Date.parse(r.created_at) : NaN;
  return Number.isFinite(t) ? t : null;
}

function stableScreenId(clock: string, title: string): string {
  let h = 0x811c9dc5;
  const key = `${clock}|${title}`;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 0x01000193) >>> 0;
  return `screen-${h.toString(16).padStart(8, "0")}`;
}

function clockToEpoch(clock: string, now: number): number {
  const m = /^(\d{2}):(\d{2}):(\d{2})$/.exec(clock);
  if (!m) return now;
  const d = new Date(now);
  d.setHours(Number(m[1]), Number(m[2]), Number(m[3]), 0);
  let t = d.getTime();
  // Handle midnight wrap (e.g. task started at 23:59:50 and now is 00:00:10).
  if (t > now + 60_000) t -= 86_400_000;
  return t;
}

const normTitle = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

function titlesMatch(a: string, b: string): boolean {
  const na = normTitle(a).replace(/(?:\.{3}|…)$/, "").trim();
  const nb = normTitle(b).replace(/(?:\.{3}|…)$/, "").trim();
  if (!na || !nb) return false;
  if (na === nb) return true;
  const minLen = Math.min(na.length, nb.length);
  return minLen >= 10 && (na.startsWith(nb) || nb.startsWith(na));
}

function readTail(path: string, maxBytes: number): { text: string; cut: boolean } | null {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return null;
  }
  try {
    const size = fstatSync(fd).size;
    if (size <= 0) return { text: "", cut: false };
    const cut = size > maxBytes;
    const len = cut ? maxBytes : size;
    const start = size - len;
    const buf = Buffer.alloc(len);
    const got = readSync(fd, buf, 0, len, start);
    let text = buf.subarray(0, got).toString("utf8");
    if (cut) {
      const nl = text.indexOf("\n");
      if (nl >= 0 && nl < text.length - 1) text = text.slice(nl + 1);
    }
    return { text: stripAnsi(text.replace(/\r\n/g, "\n").replace(/\r/g, "\n")), cut };
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

function lastLogLine(path: string | null): string | null {
  if (!path || !existsSync(path)) return null;
  const tail = readTail(path, ACTIVITY_TAIL_BYTES);
  if (!tail?.text) return null;
  const lines = tail.text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line) continue;
    return line.length > ACTIVITY_MAX ? `${line.slice(0, ACTIVITY_MAX - 1).trimEnd()}…` : line;
  }
  return null;
}

function parseAgentLabel(label: string): { name: string; title: string } {
  const m = /^([a-z0-9_-]+):\s*(.+)$/i.exec(label.trim());
  if (m?.[1] && m[2]) return { name: m[1].trim(), title: m[2].trim() };
  return { name: "subagent", title: label.trim() || "subagent" };
}

function cleanAgentActivity(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/^[·•]\s*/, "").replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  return cleaned.length > ACTIVITY_MAX ? `${cleaned.slice(0, ACTIVITY_MAX - 1).trimEnd()}…` : cleaned;
}

function parseElapsedMs(raw: string | null | undefined): number {
  if (!raw) return 0;
  let ms = 0;
  const h = /(\d+)h/i.exec(raw);
  const m = /(\d+)m/i.exec(raw);
  const s = /(\d+(?:\.\d+)?)s/i.exec(raw);
  if (h?.[1]) ms += Number(h[1]) * 3_600_000;
  if (m?.[1]) ms += Number(m[1]) * 60_000;
  if (s?.[1]) ms += Number(s[1]) * 1_000;
  return Number.isFinite(ms) ? Math.round(ms) : 0;
}

function subagentMatches(t: TrackedTask, name: string, title: string, rawLabel: string): boolean {
  if (t.kind !== "agent") return false;
  if (titlesMatch(t.title, title)) return true;
  const combined = `${t.name ?? "subagent"}: ${t.title}`;
  return titlesMatch(combined, rawLabel) || titlesMatch(combined, `${name}: ${title}`);
}

function readAgentSteps(path: string | null, maxSteps = 20): { kind: "tool" | "text"; text: string }[] {
  if (!path || !existsSync(path)) return [];
  const tail = readTail(path, DETAIL_TAIL_BYTES * 2);
  if (!tail?.text) return [];
  const steps: { kind: "tool" | "text"; text: string }[] = [];
  for (const line of tail.text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let rec: Rec;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      rec = parsed as Rec;
    } catch {
      continue;
    }
    if (rec.type !== "PLANNER_RESPONSE") continue;
    if (Array.isArray(rec.tool_calls)) {
      for (const tc of rec.tool_calls) {
        if (!tc || typeof tc !== "object") continue;
        const toolName = typeof tc.name === "string" && tc.name ? tc.name : "tool";
        if (toolName === "update_steps") continue;
        const args = decodeToolArgs(tc.args);
        const presented = presentTool(ANTIGRAVITY_TOOLS, toolName, args, "");
        const label = presented.title || toolName;
        steps.push({ kind: "tool", text: label.length > ACTIVITY_MAX ? `${label.slice(0, ACTIVITY_MAX - 1).trimEnd()}…` : label });
      }
    }
    if (typeof rec.content === "string" && rec.content.trim()) {
      const first = rec.content.split("\n").find((l) => l.trim())?.trim() ?? "";
      if (first) {
        steps.push({ kind: "text", text: first.length > ACTIVITY_MAX ? `${first.slice(0, ACTIVITY_MAX - 1).trimEnd()}…` : first });
      }
    }
  }
  return steps.slice(-maxSteps);
}

export class AgyBackgroundTracker {
  private tasks = new Map<string, TrackedTask>();
  private recent = new Map<string, TrackedTask>();

  clear(): void {
    this.tasks.clear();
    this.recent.clear();
  }

  hasActive(now = Date.now()): boolean {
    this.prune(now);
    return this.tasks.size > 0;
  }

  hasRunning(now = Date.now()): boolean {
    this.prune(now);
    for (const t of this.tasks.values()) {
      if (t.state === "running") return true;
    }
    return false;
  }

  taskTitle(id: string): string | null {
    const t = this.tasks.get(id) ?? this.recent.get(id);
    return t?.title ?? null;
  }

  /**
   * Observe one transcript record (during history replay or live tailing).
   * `pendingCall` is the tool call paired with a `GENERIC` record, if known.
   */
  observeRecord(raw: unknown, pendingCall?: { name: string; args: Rec } | null, now = Date.now()): boolean {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    const r = raw as Rec;
    const content = typeof r.content === "string" ? r.content : "";
    if (!content) return false;
    const ts = tsOf(r) ?? now;

    if (r.type === "GENERIC") {
      // 1. Background task launched (`Tool is running as a background task with task id: ...`).
      const startId = BG_START_ID_RE.exec(content);
      if (startId?.[1]) {
        const fullId = startId[1].trim();
        const id = shortTaskId(fullId);
        const desc = BG_DESC_RE.exec(content)?.[1]?.trim() ?? "";
        const cmdArg = typeof pendingCall?.args?.CommandLine === "string" ? pendingCall.args.CommandLine.trim()
          : typeof pendingCall?.args?.command === "string" ? pendingCall.args.command.trim() : "";
        const summaryArg = typeof pendingCall?.args?.toolSummary === "string" ? pendingCall.args.toolSummary.trim() : "";
        const title = desc || cmdArg || summaryArg || id;
        const logMatch = BG_LOG_RE.exec(content)?.[1];
        const outputFile = logMatch ? decodeFilePath(logMatch) : null;
        const kind: "shell" | "monitor" = pendingCall?.name === "schedule" ? "monitor" : "shell";
        const task: TrackedTask = { id, fullId, kind, title, outputFile, startedAt: ts, endedAt: null, state: "running", fromScreen: false };
        // Drop any screen-synthesized duplicate for the same command.
        for (const [k, existing] of this.tasks) {
          if (existing.fromScreen && titlesMatch(existing.title, title)) this.tasks.delete(k);
        }
        this.tasks.set(id, task);
        this.recent.set(id, task);
        return true;
      }

      // 2. Task killed via `manage_task` (`Task "<id>" cancelled.`).
      const cancelled = CANCELLED_RE.exec(content);
      if (cancelled?.[1]) {
        return this.finish(shortTaskId(cancelled[1]), "stopped", ts);
      }

      // 3. `manage_task` status response reporting a terminal status.
      const st = TASK_STATUS_RE.exec(content);
      if (st?.[1] && st[2]) {
        const word = st[2].toUpperCase();
        if (word !== "RUNNING") {
          const state: BackgroundState = word === "FAILED" ? "failed" : word.startsWith("CANCEL") ? "stopped" : "done";
          return this.finish(shortTaskId(st[1]), state, ts);
        }
      }

      // 4. `manage_task` list response reconciling active task ids.
      if (LIST_ZERO_RE.test(content)) {
        let changed = false;
        for (const t of this.tasks.values()) {
          if (t.kind !== "agent" && t.state === "running") {
            t.state = "done";
            t.endedAt = ts;
            changed = true;
          }
        }
        return changed;
      }
      const listMatch = LIST_JSON_RE.exec(content);
      if (listMatch?.[1]) {
        try {
          const arr = JSON.parse(listMatch[1]);
          if (Array.isArray(arr)) {
            const liveIds = new Set<string>();
            for (const item of arr) {
              if (item && typeof item === "object" && typeof item.taskId === "string") {
                liveIds.add(shortTaskId(item.taskId));
              }
            }
            let changed = false;
            for (const t of this.tasks.values()) {
              if (t.kind !== "agent" && !t.fromScreen && t.state === "running" && !liveIds.has(t.id)) {
                t.state = "done";
                t.endedAt = ts;
                changed = true;
              }
            }
            return changed;
          }
        } catch {}
      }
      // 5. Subagent launched (`Created the following subagent: { "conversationId": ... }`).
      const subStart = SUBAGENT_START_RE.exec(content);
      if (subStart?.[1]) {
        try {
          const parsed = JSON.parse(subStart[1]) as Rec;
          const convId = typeof parsed.conversationId === "string" ? parsed.conversationId.trim() : "";
          if (convId) {
            const typeName = typeof pendingCall?.args?.TypeName === "string" && pendingCall.args.TypeName.trim()
              ? pendingCall.args.TypeName.trim()
              : "subagent";
            const role = typeof pendingCall?.args?.Role === "string" && pendingCall.args.Role.trim()
              ? pendingCall.args.Role.trim()
              : convId.slice(0, 8);
            const outputFile = typeof parsed.logAbsoluteUri === "string" && parsed.logAbsoluteUri.trim()
              ? decodeFilePath(parsed.logAbsoluteUri)
              : null;
            const task: TrackedTask = {
              id: convId,
              fullId: convId,
              kind: "agent",
              name: typeName,
              title: role,
              activity: null,
              outputFile,
              startedAt: ts,
              endedAt: null,
              state: "running",
              fromScreen: false,
            };
            for (const [k, existing] of this.tasks) {
              if (existing.fromScreen && subagentMatches(existing, typeName, role, `${typeName}: ${role}`)) {
                if (existing.activity) task.activity = existing.activity;
                this.tasks.delete(k);
              }
            }
            this.tasks.set(convId, task);
            this.recent.set(convId, task);
            return true;
          }
        } catch {}
      }

      // 6. Subagents stopped via `manage_subagents` (`kill` / `kill_all`).
      if (pendingCall?.name === "manage_subagents") {
        const action = typeof pendingCall.args?.Action === "string" ? pendingCall.args.Action.trim().toLowerCase() : "";
        if (action === "kill_all") {
          let changed = false;
          for (const t of this.tasks.values()) {
            if (t.kind === "agent" && t.state === "running") {
              t.state = "stopped";
              t.endedAt = ts;
              changed = true;
            }
          }
          return changed;
        }
        if (action === "kill") {
          const rawIds = pendingCall.args?.ConversationIds;
          const ids = Array.isArray(rawIds) ? rawIds.map((x) => String(x).trim()).filter(Boolean) : [];
          let changed = false;
          for (const id of ids) {
            if (this.finish(id, "stopped", ts)) changed = true;
          }
          return changed;
        }
      }

      // 7. Follow-up message sent to an existing subagent (`send_message`) reactivates it.
      if (pendingCall?.name === "send_message") {
        const recipient = typeof pendingCall.args?.Recipient === "string" ? pendingCall.args.Recipient.trim() : "";
        const existing = recipient ? (this.tasks.get(recipient) ?? this.recent.get(recipient)) : undefined;
        if (existing && existing.kind === "agent" && existing.state !== "running") {
          existing.state = "running";
          existing.endedAt = null;
          this.tasks.set(existing.id, existing);
          return true;
        }
      }

      return false;
    }

    if (r.type === "SYSTEM_MESSAGE") {
      const m = SYS_BG_END_RE.exec(content);
      if (m?.[1] && m[2]) {
        const id = shortTaskId(m[1]);
        const verb = m[2].toLowerCase();
        let state: BackgroundState = verb === "was canceled" ? "stopped" : verb === "failed" ? "failed" : "done";
        if (state === "done") {
          const exit = SYS_EXIT_CODE_RE.exec(content);
          if (exit?.[1] && Number(exit[1]) !== 0) state = "failed";
        }
        const logMatch = SYS_BG_LOG_RE.exec(content)?.[1];
        const outputFile = logMatch ? decodeFilePath(logMatch) : null;
        return this.finish(id, state, ts, outputFile);
      }
      const sub = SYS_SUBAGENT_MSG_RE.exec(content);
      if (sub?.[1]) {
        const existing = this.tasks.get(sub[1]);
        if (existing?.kind === "agent") return this.finish(sub[1], "done", ts);
      }
      return false;
    }

    return false;
  }

  /** Reconcile live background task rows parsed from Antigravity's TUI screen. */
  syncScreen(bg: AgyScreenBackground, now = Date.now(), opts: { dropStale?: boolean } = {}): boolean {
    if (!bg.atMainScreen) return false;
    let changed = false;
    const seenScreenIds = new Set<string>();

    for (const st of bg.tasks) {
      let matched: TrackedTask | null = null;
      for (const t of this.tasks.values()) {
        if (t.kind !== "agent" && !t.fromScreen && titlesMatch(t.title, st.title)) {
          matched = t;
          break;
        }
      }
      if (matched) {
        if (st.state !== "running" && matched.state === "running") {
          matched.state = st.state;
          matched.endedAt = now;
          changed = true;
        }
        continue;
      }
      if (st.state === "running") {
        const sid = stableScreenId(st.clock, st.title);
        seenScreenIds.add(sid);
        if (!this.tasks.has(sid)) {
          const task: TrackedTask = {
            id: sid,
            fullId: sid,
            kind: "shell",
            title: st.title,
            outputFile: null,
            startedAt: clockToEpoch(st.clock, now),
            endedAt: null,
            state: "running",
            fromScreen: true,
          };
          this.tasks.set(sid, task);
          this.recent.set(sid, task);
          changed = true;
        }
      }
    }

    // End any screen-synthesized shell/monitor tasks no longer shown on the live screen.
    for (const t of this.tasks.values()) {
      if (t.kind !== "agent" && t.fromScreen && t.state === "running" && !seenScreenIds.has(t.id)) {
        t.state = "done";
        t.endedAt = now;
        changed = true;
      }
    }

    // If the main screen definitively reports 0 background tasks, settle any transcript shell/monitor task past the paint grace window.
    if (bg.tasks.length === 0 && (bg.statusTaskCount === null || bg.statusTaskCount === 0)) {
      for (const [id, t] of [...this.tasks]) {
        if (t.kind !== "agent" && !t.fromScreen && t.state === "running" && now - t.startedAt >= SCREEN_ABSENCE_GRACE_MS) {
          if (opts.dropStale) {
            this.tasks.delete(id);
          } else {
            t.state = "done";
            t.endedAt = now;
          }
          changed = true;
        }
      }
    }

    return changed;
  }

  /** Reconcile live non-swarm subagent rows (`● Agent(...)`) parsed from Antigravity's TUI screen. */
  syncScreenSubagents(
    swarm: AgyScreenSwarm | null,
    atMainScreen: boolean,
    hasActiveSwarm: boolean,
    statusSubagentCount: number | null,
    now = Date.now(),
    opts: { dropStale?: boolean } = {},
  ): boolean {
    if (!atMainScreen) return false;
    let changed = false;
    const agents = hasActiveSwarm ? [] : (swarm?.agents ?? []).filter((a) => !a.swarmWorker);
    const seenScreenIds = new Set<string>();
    const seenTrackedIds = new Set<string>();

    for (const ag of agents) {
      const parsed = parseAgentLabel(ag.label);
      const activity = cleanAgentActivity(ag.activity);
      let matched: TrackedTask | null = null;
      for (const t of this.tasks.values()) {
        if (!t.fromScreen && subagentMatches(t, parsed.name, parsed.title, ag.label)) {
          matched = t;
          break;
        }
      }
      if (matched) {
        seenTrackedIds.add(matched.id);
        if (matched.state !== "running") {
          // Avoid flickering a just-finished subagent back to running on a stale screen frame;
          // only revive if the screen row persists past the paint grace window (intermediate message).
          if (matched.endedAt !== null && now - matched.endedAt < SCREEN_ABSENCE_GRACE_MS) continue;
          matched.state = "running";
          matched.endedAt = null;
          changed = true;
        }
        if (activity !== (matched.activity ?? null)) {
          matched.activity = activity;
          changed = true;
        }
        continue;
      }

      const sid = stableScreenId("agent", ag.label);
      seenScreenIds.add(sid);
      const existing = this.tasks.get(sid);
      if (!existing) {
        const elapsedMs = parseElapsedMs(ag.elapsed);
        const task: TrackedTask = {
          id: sid,
          fullId: sid,
          kind: "agent",
          name: parsed.name,
          title: parsed.title,
          activity,
          outputFile: null,
          startedAt: now - elapsedMs,
          endedAt: null,
          state: "running",
          fromScreen: true,
        };
        this.tasks.set(sid, task);
        this.recent.set(sid, task);
        changed = true;
      } else {
        if (existing.state !== "running") {
          existing.state = "running";
          existing.endedAt = null;
          changed = true;
        }
        if (activity !== (existing.activity ?? null)) {
          existing.activity = activity;
          changed = true;
        }
      }
    }

    for (const t of this.tasks.values()) {
      if (t.kind === "agent" && t.fromScreen && t.state === "running" && !seenScreenIds.has(t.id)) {
        t.state = "done";
        t.endedAt = now;
        changed = true;
      }
    }

    if (!hasActiveSwarm && agents.length === 0 && (statusSubagentCount === null || statusSubagentCount === 0)) {
      for (const [id, t] of [...this.tasks]) {
        if (t.kind === "agent" && !t.fromScreen && !seenTrackedIds.has(id) && t.state === "running" && now - t.startedAt >= SCREEN_ABSENCE_GRACE_MS) {
          if (opts.dropStale) {
            this.tasks.delete(id);
          } else {
            t.state = "done";
            t.endedAt = now;
          }
          changed = true;
        }
      }
    }

    return changed;
  }

  private finish(id: string, state: BackgroundState, endedAt: number, outputFile?: string | null): boolean {
    const t = this.tasks.get(id);
    if (!t) return false;
    if (outputFile && !t.outputFile) t.outputFile = outputFile;
    if (t.state === state && t.endedAt !== null) return false;
    t.state = state;
    t.endedAt = endedAt;
    return true;
  }

  private prune(now: number): void {
    for (const [id, t] of this.tasks) {
      if (t.state !== "running" && t.endedAt !== null && now - t.endedAt >= AGY_BG_LINGER_MS) {
        this.tasks.delete(id);
      }
    }
    if (this.recent.size > 60) {
      for (const k of this.recent.keys()) {
        if (!this.tasks.has(k)) {
          this.recent.delete(k);
          if (this.recent.size <= 40) break;
        }
      }
    }
  }

  /** Build the current `Background` payload (null when nothing is running or lingering). */
  snapshot(now = Date.now()): Background | null {
    this.prune(now);
    if (!this.tasks.size) return null;
    const list: BackgroundTask[] = [];
    let shells = 0;
    let monitors = 0;
    const ordered = [...this.tasks.values()].sort((a, b) => {
      if ((a.state === "running") !== (b.state === "running")) return a.state === "running" ? -1 : 1;
      return a.startedAt - b.startedAt;
    });
    for (const t of ordered) {
      if (t.state === "running") {
        if (t.kind === "monitor") monitors++;
        else if (t.kind === "shell") shells++;
      }
      const activity = t.state === "running"
        ? (t.kind === "agent" ? (t.activity ?? null) : lastLogLine(t.outputFile))
        : null;
      list.push({
        id: t.id,
        kind: t.kind,
        name: t.name ?? t.kind,
        title: t.title,
        activity,
        worktree: null,
        state: t.state,
        startedAt: t.startedAt,
        endedAt: t.endedAt,
        done: null,
        failed: null,
        total: null,
        tokens: null,
      });
    }
    return { at: now, tasks: list, shells, monitors };
  }

  /** Detail payload when the person expands a background task row in the strip. */
  detail(id: string): BackgroundDetail | null {
    const t = this.tasks.get(id) ?? this.recent.get(id);
    if (!t) return null;
    const hasFile = Boolean(t.outputFile && existsSync(t.outputFile));
    if (t.kind === "agent") {
      const steps = hasFile ? readAgentSteps(t.outputFile) : [];
      if (!steps.length && t.activity) steps.push({ kind: "text", text: t.activity });
      return {
        id: t.id,
        kind: "agent",
        state: t.state,
        title: t.title,
        output: null,
        cut: false,
        outputFile: hasFile ? t.outputFile : null,
        steps,
        agents: [],
        stoppable: false,
      };
    }
    const tail = hasFile ? readTail(t.outputFile!, DETAIL_TAIL_BYTES) : null;
    return {
      id: t.id,
      kind: t.kind,
      state: t.state,
      title: t.title,
      output: tail ? tail.text : "",
      cut: Boolean(tail?.cut),
      outputFile: hasFile ? t.outputFile : null,
      steps: [],
      agents: [],
      stoppable: false,
    };
  }
}
