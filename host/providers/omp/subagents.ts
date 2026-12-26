// Tracks Oh My Pi (`omp`) subagents (`task` / `agent://`) and background jobs/services
// (`bash` with `name` / `&` / `proc://`) for Chat View's Background drawer.
//
// Sources (merged, live extension snapshot wins):
//   1. `herdr-chat-omp.ts` `asyncJobs` snapshot (`ctx.getAsyncJobSnapshot()`).
//   2. Session JSONL `trackedTasks` (from `task` and named `bash` calls).
import { closeSync, constants as fsConstants, fstatSync, openSync, readSync } from "node:fs";
import type { Background, BackgroundDetail, BackgroundState, BackgroundTask } from "../types.ts";
import type { OmpAsyncJob } from "./bind.ts";
import type { TrackedOmpTask } from "./items.ts";

const MAX_OUTPUT_BYTES = 128 * 1024;

function mapState(raw: string): BackgroundState {
  const s = raw.toLowerCase();
  if (s === "running" || s === "active" || s === "pending" || s === "starting") return "running";
  if (s === "done" || s === "completed" || s === "succeeded" || s === "finished") return "done";
  if (s === "stopped" || s === "cancelled" || s === "canceled" || s === "killed") return "stopped";
  return "failed";
}

function mapKind(raw: string): BackgroundTask["kind"] {
  const s = raw.toLowerCase();
  if (s === "agent" || s === "subagent" || s === "task") return "agent";
  if (s === "workflow") return "workflow";
  if (s === "monitor" || s === "watch") return "monitor";
  return "shell";
}

function readTailFile(path: string): { text: string; cut: boolean } | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    const cut = st.size > MAX_OUTPUT_BYTES;
    const len = Math.min(st.size, MAX_OUTPUT_BYTES);
    const offset = cut ? st.size - len : 0;
    const buf = Buffer.allocUnsafe(len);
    const n = readSync(fd, buf, 0, len, offset);
    return { text: buf.subarray(0, n).toString("utf8"), cut };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch {}
    }
  }
}

export class OmpSubagentTracker {
  private extJobs = new Map<string, OmpAsyncJob>();
  private lastKey = "";

  updateFromExtension(jobs: OmpAsyncJob[]): void {
    this.extJobs.clear();
    for (const j of jobs) {
      if (j.id) this.extJobs.set(j.id, j);
    }
  }

  /** Builds a `Background` snapshot (or `null` when nothing is running or tracked). */
  snapshot(jsonlTasks: Map<string, TrackedOmpTask>, now = Date.now()): { changed: boolean; background: Background | null } {
    const byId = new Map<string, BackgroundTask>();

    for (const t of jsonlTasks.values()) {
      byId.set(t.callId, {
        id: t.callId,
        kind: t.kind,
        name: t.name,
        title: t.title,
        activity: t.state === "running" ? "Running…" : null,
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

    for (const j of this.extJobs.values()) {
      const state = mapState(j.state);
      byId.set(j.id, {
        id: j.id,
        kind: mapKind(j.kind),
        name: j.name,
        title: j.title,
        activity: j.activity,
        worktree: null,
        state,
        startedAt: j.startedAt,
        endedAt: j.endedAt,
        done: null,
        failed: null,
        total: null,
        tokens: j.tokens,
      });
    }

    const tasks = [...byId.values()].sort((a, b) => {
      if (a.state === "running" && b.state !== "running") return -1;
      if (a.state !== "running" && b.state === "running") return 1;
      return b.startedAt - a.startedAt;
    });

    if (!tasks.length) {
      const changed = this.lastKey !== "";
      this.lastKey = "";
      return { changed, background: null };
    }

    const shells = tasks.filter((t) => t.kind === "shell" && t.state === "running").length;
    const monitors = tasks.filter((t) => t.kind === "monitor" && t.state === "running").length;
    const key = tasks.map((t) => `${t.id}:${t.state}:${t.activity ?? ""}:${t.tokens ?? ""}`).join("|");
    const changed = key !== this.lastKey;
    this.lastKey = key;

    return {
      changed,
      background: { at: now, tasks, shells, monitors },
    };
  }

  /** Reads bounded live detail for one tracked subagent or `proc://` job. */
  detail(id: string, jsonlTasks: Map<string, TrackedOmpTask>): BackgroundDetail | null {
    const ext = this.extJobs.get(id);
    if (ext) {
      const fileOut = ext.outputFile ? readTailFile(ext.outputFile) : null;
      return {
        id: ext.id,
        kind: mapKind(ext.kind),
        state: mapState(ext.state),
        title: ext.title ?? ext.name,
        output: fileOut ? fileOut.text : ext.activity,
        cut: fileOut?.cut ?? false,
        outputFile: ext.outputFile,
        steps: ext.activity ? [{ kind: "text", text: ext.activity }] : [],
        agents: [],
        stoppable: ext.stoppable && mapState(ext.state) === "running",
      };
    }

    const t = jsonlTasks.get(id);
    if (t) {
      return {
        id: t.callId,
        kind: t.kind,
        state: t.state,
        title: t.title ?? t.name,
        output: null,
        cut: false,
        outputFile: null,
        steps: [],
        agents: [],
        stoppable: false,
      };
    }
    return null;
  }

  isStoppable(id: string): boolean {
    const ext = this.extJobs.get(id);
    return Boolean(ext && ext.stoppable && mapState(ext.state) === "running");
  }
}
