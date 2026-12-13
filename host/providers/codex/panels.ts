// The terminal stays the sole Codex client. Reconstruct the panels from
// public, completed thread items, never from private reasoning or sibling files.
import { createHash } from "node:crypto";
import { basename } from "node:path";
import type { ArtifactEntry, ArtifactReviewRequest, SwarmActionRequest, SwarmMemberTranscript, SwarmSnapshot } from "../types.ts";
import type { SwarmMemberView, SwarmMessageView } from "../antigravity/swarm.ts";
import { formatArtifactReviewSubmission } from "../antigravity/artifacts.ts";
import { threadItem } from "./items.ts";

type Rec = Record<string, any>;
const clean = (v: unknown) => typeof v === "string" ? v.trim() : "";
const short = (text: string, n: number) => text.length > n ? text.slice(0, n - 1) + "…" : text;
const coord = "coordinator";
const maxPosts = 120;
const maxBytes = 128 * 1024;

export class CodexPanels {
  private thread: string;
  private workers = new Map<string, SwarmMemberView>();
  private posts: SwarmMessageView[] = [];
  private seq = 0;
  private docs = new Map<string, ArtifactEntry>();
  private revision = 0;
  constructor(thread: string) { this.thread = thread; }

  // Changes are batched once per rollout read, including when reopening a long session.
  get version() { return this.revision; }
  feed(record: unknown): void {
    const r = record as Rec | null;
    if (r?.type !== "event_msg" || r.payload?.type !== "item_completed") return;
    const raw = r.payload.item;
    if (!/^(SubAgentActivity|CollabAgentToolCall|Plan|ExitedReviewMode|UserMessage|AgentMessage|FileChange|Extension)$/.test(raw?.type)) return;
    if (raw.type === "Extension" && !/^(collab_agent_tool_call|sub_agent_activity)$/.test(raw.kind)) return;
    const item = threadItem(raw);
    if (!item) return;
    const when = Date.parse(r.timestamp);
    const ts = Number.isFinite(when) ? when : null;
    const type = item.type;
    if (type === "subAgentActivity") {
      this.worker(item.agentThreadId || item.agentPath, item, item.kind, "", ts);
    } else if (type === "collabAgentToolCall") {
      const states = item.agentsStates ?? {};
      const ids = new Set([...(Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : []), ...Object.keys(states)]);
      for (const id of ids) {
        if (typeof id !== "string") continue;
        const state = states[id];
        const phase = clean(state?.status) || (item.status === "failed" ? "errored" :
          item.tool === "closeAgent" ? "shutdown" : item.tool === "interruptAgent" ? "interrupted" :
          item.tool === "spawnAgent" || item.tool === "resumeAgent" || item.tool === "followupTask" ? "running" : "");
        this.worker(id, item, phase, clean(state?.message), ts);
      }
    } else if (type === "plan") {
      this.document("Plan", item.id, clean(item.text), ts);
    } else if (type === "exitedReviewMode") {
      this.document("Review", item.id, clean(item.review), ts);
    } else if (type === "agentMessage") {
      const plan = /^<proposed_plan>([\s\S]+)<\/proposed_plan>$/.exec(clean(item.text));
      if (plan) this.document("Plan", item.id, plan[1]!.trim(), ts);
    } else if (type === "fileChange" && item.status === "completed") {
      for (const change of item.changes) {
        const name = basename(change.path).replace(/[^a-zA-Z0-9._-]/g, "_");
        if (!/^(?:implementation[-_])?(?:plan|report|walkthrough|review)(?:[-_][\w-]+)?\.md$/i.test(name)) continue;
        if (change.kind.type === "delete") {
          if (this.docs.delete(change.path)) this.revision++;
        } else {
          const body = clean(change.diff);
          if (body) this.document(name, item.id, change.kind.type === "add" ? body : "Changes to " + name + "\n\n```diff\n" + body + "\n```", ts, change.path);
        }
      }
    } else if (type === "userMessage" && this.docs.size) {
      const message = item.content.map((c: Rec) => clean(c.text)).join("\n");
      this.applyReview(message);
    }
  }

  private document(label: string, id: string, body: string, ts: number | null, key = label) {
    if (!body) return;
    // Include the revision in the review target. An old modal cannot sign off on a replacement.
    const rev = createHash("sha256").update(JSON.stringify([this.thread, key, id, body])).digest("hex").slice(0, 10);
    const name = short(label, 36) + " · " + rev;
    if (this.docs.get(key)?.name === name) return;
    const bytes = Buffer.from(body);
    this.docs.delete(key);
    this.docs.set(key, { name, path: "", updatedAt: ts, status: "pending", sizeBytes: bytes.length,
      truncated: bytes.length > maxBytes, content: bytes.subarray(0, maxBytes).toString("utf8"),
      summary: "Review feedback is sent to Codex as a chat message. Terminal permissions are handled separately." });
    if (this.docs.size > 12) this.docs.delete(this.docs.keys().next().value!);
    this.revision++;
  }

  artifacts(): ArtifactEntry[] {
    return Array.from(this.docs.values(), ({ content, ...meta }) => meta);
  }
  read(name: string) {
    const doc = [...this.docs.values()].find(a => a.name === name);
    return doc ? { ...doc } : null;
  }
  review(req: ArtifactReviewRequest): string {
    if (req.action === "dismiss") return "";
    const doc = this.read(req.artifact ?? "");
    if (!doc || req.action === "approve_all") throw new Error("Select the current Codex artifact to review.");
    if (doc.truncated && req.action === "approve") throw new Error("The preview is truncated. Review the full document in Codex.");
    return formatArtifactReviewSubmission(req, [], doc.name);
  }
  applyReview(message: string) {
    const first = /^\[(Approved|Rejected)\] ([^\n]+)(?:\n\n|$)/.exec(message);
    if (!first) return;
    for (const doc of this.docs.values()) if (doc.name === first[2]) {
      const status = first[1] === "Approved" ? "approved" : "rejected";
      if (doc.status !== status) { doc.status = status; this.revision++; }
    }
  }

  private worker(id: unknown, item: Rec, phase: string, report: string, ts: number | null) {
    if (typeof id !== "string" || !/^[a-zA-Z0-9._/-]{1,180}$/.test(id) || id === this.thread || id === "/root") return;
    let m = this.workers.get(id);
    if (!m) {
      if (this.workers.size >= 64) return;
      const path = clean(item.agentPath).replace(/^\/root\//, "");
      let name = path.toLowerCase().replace(/[^a-z0-9_-]/g, "-").slice(0, 24);
      const used = new Set([coord, "all", ...Array.from(this.workers.values(), w => w.name)]);
      let i = this.workers.size;
      while (!/^[a-z0-9]/.test(name) || used.has(name)) name = "worker-" + (++i);
      m = { name, conversation_id: id, model: "", role: path || "worker", role_worker: false, status: "working",
        wake_mode: "", wait_since: 0, last_read_seq: 0, killed: false, channels: ["main"], workspace_mode: "",
        workspace: null, steps: 0, posts: 0, unread: 0, activity: null, failure: null, last_active_at: ts };
      this.workers.set(id, m);
    }
    if (clean(item.model)) m.model = clean(item.model);
    if (clean(item.agentPath)) m.role = clean(item.agentPath);
    const note = clean(item.prompt);
    if (note) this.post(coord, m.name, note, ts);
    const before = m.activity;
    if (phase) {
      const closed = ["shutdown", "interrupted", "notFound", "not_found"].includes(phase);
      const failed = phase === "errored" || phase === "failed";
      m.killed = closed;
      m.status = closed ? "killed" : failed ? "blocked" : phase === "completed" ? "waiting" : "working";
      m.failure = failed ? { kind: "error", message: short(report || "Worker failed", 280), at: ts ?? 0 } : null;
      m.activity = failed ? "Failed" : closed ? "Stopped" : phase === "completed" ? "Completed" : phase === "interacted" ? "Responding" : "Working";
    }
    if (report || before !== m.activity) {
      this.post(m.name, coord, report || m.activity || "Working", ts);
      m.posts++;
    }
    m.last_active_at = ts;
    m.steps++;
    this.revision++;
  }

  private post(agent: string, target: string, text: string, ts: number | null) {
    this.posts.push({ seq: ++this.seq, agent, text: short(text, 4000), time: "", ts, channel: "main",
      mentions: [target], all_targets: [], has_all: false, channel_mentions: [], screenshots: [] });
    if (this.posts.length > maxPosts) this.posts.shift();
  }

  private coordinator(): SwarmMemberView {
    return { name: coord, conversation_id: this.thread, model: "", role: "Codex", role_worker: false,
      status: "waiting", wake_mode: "", wait_since: 0, last_read_seq: this.seq, killed: false,
      channels: ["main"], workspace_mode: "", workspace: null, steps: this.seq,
      posts: this.posts.filter(p => p.agent === coord).length, unread: 0,
      activity: "Coordinator", last_active_at: this.posts.at(-1)?.ts ?? null, failure: null };
  }

  snapshot(): SwarmSnapshot | null {
    if (!this.workers.size) return null;
    const members = Array.from(this.workers.values(), w => ({ ...w }));
    const count = (s: string) => members.filter(w => w.status === s).length;
    const working = count("working"), blocked = count("blocked"), killed = count("killed");
    const last = this.posts.at(-1);
    const done = working + blocked === 0;
    return {
      coordinator_id: this.thread, me: coord, title: "Codex agents", done, head_seq: this.seq, members: [this.coordinator(), ...members],
      latest_post: last ? { ...last } : null, total_messages: this.seq, messages_truncated: this.seq > this.posts.length,
      messages: [...this.posts], channels: [{ name: "main", topic: "Codex agent activity", archived: false,
        members: [coord, ...members.map(m => m.name)], message_count: this.seq, last_seq: this.seq }],
      counts: { active: members.length + 1 - killed, working, waiting: count("waiting"), blocked, killed, role_workers: 0,
        attention: blocked, workers_working: working, workers_total: members.length, coordinator_status: "waiting" },
      narrator: { status: "none", member: null, as_of_seq: null, updated_at: null, headline: null, goal: null,
        running_summary: null, phase: null, now: {}, attention: [], threads: [], milestones: [], risks: [],
        workstreams: members.map(w => ({ id: w.name, title: "@" + w.name, owners: [w.name], refs: [],
          state: w.failure ? "failed" : w.status === "working" ? "active" : "done", note: w.activity ?? "" })) },
      plan: null, edges: [], frames: [], system_attention: [], models: [], etag: this.thread + ":" + this.revision,
    };
  }
  member(name: string, limit = maxPosts): SwarmMemberTranscript | null {
    const member = name === coord && this.workers.size ? this.coordinator() : [...this.workers.values()].find(m => m.name === name);
    if (!member) return null;
    const rows = this.posts.filter(p => p.agent === name || p.mentions.includes(name));
    const events = rows.slice(-Math.max(1, limit)).map(p => ({
      step_index: p.seq, kind: p.agent === name ? "assistant" as const : "user" as const,
      text: p.text, status: "done", ts: p.ts === null ? null : new Date(p.ts).toISOString(),
    }));
    return { member: { ...member }, events, total_steps: rows.length, truncated: events.length < rows.length || this.seq > this.posts.length };
  }

  // These are requests to the coordinator, not claims that a lifecycle change succeeded.
  request(req: SwarmActionRequest): string {
    if (req.action === "start") return "Use parallel Codex subagents for this task. Coordinate their work and summarize the results.\n\n" + req.task;
    if (req.action === "add") return "Please delegate to a Codex subagent named " + req.name +
      (req.model ? " using " + req.model : "") + ".\n\n" + req.brief;
    if (req.action === "model" || req.action === "title") throw new Error("Use the Codex terminal for this action.");
    const key = req.action === "post" ? req.target : req.member;
    const target = [...this.workers.values()].find(w => w.name === key);
    if (!target && key !== coord && key !== "all") throw new Error("This agent is no longer available.");
    const who = target ? "subagent @" + target.name + " (" + target.conversation_id + ")" : "all active subagents";
    if (req.action === "post") return (key === coord ? "Coordinator update" : "Please relay to " + who) + ":\n\n" + req.message;
    if (!target) throw new Error("Select a Codex subagent.");
    if (req.action === "kill") return "Please stop " + who + " and confirm its status.";
    return "Please ask " + who + " for a progress update." + (req.note ? "\n\n" + req.note : "");
  }
}
