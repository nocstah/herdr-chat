// Chat view companion pet (reads live config + multi-pet crew from shared("herdr.pet")
// published by Inapse Spaces). Supports:
//   - Per-harness Crew pets (Claude Code, Antigravity, Codex, Pi) + Random-per-tab mode
//   - Direct 1:1 2D drag-and-park anywhere inside the Chat pane (including wide side margins & top corners),
//     with walk-direction animation, per-chat spot memory, double-click reset, and hover quick-controls
//   - Autonomous composer roaming when unparked (walks left/right along the composer edge, sprints to wave when blocked)
//   - Tool-aware micro speech & thought bubbles with automatic edge-aware flipping (above / left / right / right-aligned)
//   - Swarm & sub-agent Companion Party (up to 4 smaller crew pets working alongside the main pet)
// Completely inert and zero-overhead when no pet is enabled.
import { div, image, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import * as herdr from "herdr";
import { toolVerb } from "./flavor.js";

export const PET_SHARED = "herdr.pet";
export const PET_CHAT_VISIBLE_SHARED = "herdr.pet.chatVisible";
export const PET_CHAT_SPOTS_SHARED = "herdr.pet.chatSpots";

const CELL_W = 192;
const CELL_H = 208;
const DONE_LINGER_MS = 10_000;
const REVIEW_SETTLE_MS = 90_000;
const HEARTBEAT_MS = 1_500;
const DRAG_THRESHOLD_PX = 4;
const MAX_SAVED_SPOTS = 32;
const POKE_QUIPS = ["hey!", "let's go!", "on it!", "hi!", "ready!", "boop!"];

const ROWS = {
  idle: { loop: true, label: "Napping", durations: [1680, 660, 660, 840, 840, 1920] },
  "running-right": { loop: true, label: "Walking", durations: [120, 120, 120, 120, 120, 120, 120, 220] },
  "running-left": { loop: true, label: "Walking", durations: [120, 120, 120, 120, 120, 120, 120, 220] },
  waving: { loop: false, label: "Waving", durations: [140, 140, 140, 280] },
  jumping: { loop: false, label: "Celebrating!", durations: [140, 140, 140, 140, 280] },
  failed: { loop: true, label: "Ran into trouble", durations: [200, 180, 200, 260, 340, 240, 220, 380] },
  waiting: { loop: true, label: "Waiting for you", durations: [240, 220, 220, 220, 240, 380] },
  running: { loop: true, label: "Working", durations: [320, 280, 280, 320, 320, 440] },
  review: { loop: true, label: "Ready to review", durations: [340, 280, 280, 300, 300, 480] },
};

function clamp(v, lo, hi, fb) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : fb;
}

function tint(color, aa = "26") {
  if (typeof color !== "string") return color;
  if (/^#[0-9a-f]{6}$/i.test(color)) return `${color}${aa}`;
  if (/^#[0-9a-f]{8}$/i.test(color)) return `${color.slice(0, 7)}${aa}`;
  return color;
}

function isChecking() {
  try { return typeof herdr.checking === "function" && herdr.checking() === true; }
  catch { return false; }
}

function unzoomDelta(px, explicitZoom = null) {
  const z = Number(explicitZoom) > 0 ? Number(explicitZoom) : Number(herdr.settings?.()?.zoom);
  return Number.isFinite(z) && z > 0 ? px / z : px;
}

function readSavedChatSpot(spotKey) {
  if (!spotKey || typeof herdr.shared !== "function") return null;
  const map = herdr.shared(PET_CHAT_SPOTS_SHARED);
  const raw = map && typeof map === "object" ? map[spotKey] : null;
  if (!raw || typeof raw !== "object") return null;
  const x = Number(raw.x);
  const y = Number(raw.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x: Math.round(x), y: Math.round(y) };
}

function writeSavedChatSpot(spotKey, pos) {
  if (!spotKey || isChecking() || typeof herdr.setShared !== "function") return;
  try {
    const cur = typeof herdr.shared === "function" ? herdr.shared(PET_CHAT_SPOTS_SHARED) : null;
    const entries = cur && typeof cur === "object" && !Array.isArray(cur)
      ? Object.entries(cur).filter(([k, v]) => k !== spotKey && v && typeof v === "object")
      : [];
    while (entries.length >= MAX_SAVED_SPOTS) entries.shift();
    const next = Object.fromEntries(entries);
    if (pos && Number.isFinite(Number(pos.x)) && Number.isFinite(Number(pos.y))) {
      next[spotKey] = { x: Math.round(pos.x), y: Math.round(pos.y), at: Date.now() };
    }
    herdr.setShared(PET_CHAT_SPOTS_SHARED, next);
  } catch {}
}

function stableHash(str) {
  let h = 2166136261;
  const s = String(str ?? "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function normalizeProvider(raw) {
  const s = String(raw ?? "").toLowerCase().trim();
  if (!s) return null;
  if (s.includes("claude")) return "claude";
  if (s.includes("antigravity") || s === "agy") return "antigravity";
  if (s.includes("codex")) return "codex";
  if (s === "pi" || s.startsWith("pi ")) return "pi";
  return null;
}

function durMs(rowKey, frameIdx, speed) {
  const row = ROWS[rowKey] ?? ROWS.idle;
  const idx = ((frameIdx % row.durations.length) + row.durations.length) % row.durations.length;
  return Math.max(35, Math.round(row.durations[idx] / clamp(speed, 0.25, 4, 1)));
}

/** Resolves the crew pet for this chat tab (or a distinct companion pet for a swarm/sub-agent worker). */
export function resolveChatPetAsset(cfg, { providerId = null, chatKey = null, slotIndex = 0, excludeId = null } = {}) {
  if (!cfg || typeof cfg !== "object") return null;
  const map = cfg.pets && typeof cfg.pets === "object" ? cfg.pets : {};
  const ready = Object.values(map).filter((p) => p && p.ready && p.cacheBase);
  const fallback = cfg.active?.ready && cfg.active?.cacheBase ? cfg.active : (ready[0] ?? null);
  if (!fallback) return null;

  if (slotIndex > 0) {
    const others = excludeId ? ready.filter((p) => p.id !== excludeId) : ready;
    const pool = others.length > 0 ? others : ready;
    if (!pool.length) return fallback;
    const idx = chatKey ? stableHash(`${chatKey}:${slotIndex}`) % pool.length : (slotIndex - 1) % pool.length;
    return pool[idx] ?? fallback;
  }
  if (cfg.randomPerTab && ready.length > 1 && chatKey) {
    return ready[stableHash(chatKey) % ready.length] ?? fallback;
  }
  const prov = normalizeProvider(providerId);
  const crewId = prov ? cfg.crew?.[prov] : null;
  if (crewId && map[crewId]?.ready && map[crewId]?.cacheBase) {
    return map[crewId];
  }
  return fallback;
}

/** Derives the chat tab's live pet status from HerdrChat's store state + attached terminal status (Claude Code, Antigravity, Codex, Pi). */
export function deriveChatPetStatus({ working = false, hasDialog = false, hasRunAsk = false, viewStatus = null, phase = null, lastStopReason = null } = {}) {
  if (hasDialog || hasRunAsk || viewStatus === "blocked") return "blocked";
  if (working || viewStatus === "working") return "working";
  if (phase === "error" || lastStopReason === "error" || viewStatus === "failed") return "failed";
  return "idle";
}

/** Extracts the active tool verb & text from live running tool items (active=true) or recent activity log entries. */
export function extractLiveTool(activityLog, items) {
  if (Array.isArray(items)) {
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (it?.kind === "tool" && !it.parent && (it.status === "running" || it.status === "pending")) {
        const sp = toolVerb(it.title || it.name || "", it.display);
        return { active: true, kind: sp?.kind ?? it.display?.type ?? "generic", text: `${it.title || it.name || ""} ${sp?.rest || ""}`.trim() };
      }
    }
  }
  if (Array.isArray(activityLog) && activityLog.length > 0) {
    for (let i = activityLog.length - 1; i >= 0; i--) {
      const e = activityLog[i];
      if (e?.kind === "tool" && e.text) {
        const sp = toolVerb(e.text, null);
        return { active: false, kind: sp?.kind ?? "generic", text: e.text };
      }
    }
  }
  return null;
}

/** Derives a compact 1-3 word cartoon speech or thinking bubble for the chat pet. */
export function deriveChatBubble({ state, tool, hasRunAsk = false, poked = false, pokeCount = 0 } = {}) {
  if (poked) return { text: POKE_QUIPS[Math.abs(pokeCount) % POKE_QUIPS.length], tone: "accent", kind: "speech" };
  if (state === "blocked") return { text: hasRunAsk ? "run this?" : "need you!", tone: "blocked", kind: "speech" };
  if (state === "failed") return { text: "uh oh!", tone: "failed", kind: "speech" };
  if (state === "working") {
    if (tool) {
      const k = String(tool.kind ?? "").toLowerCase();
      const txt = String(tool.text ?? "").toLowerCase();
      if (k === "bash" && /\b(test|pytest|vitest|jest|mocha|cargo\s+test|bun\s+test|unittest)\b/.test(txt)) return { text: "testing…", tone: "working", kind: "thought" };
      if (k === "bash" && /\b(build|compile|tsc|cargo\s+build|vite|webpack)\b/.test(txt)) return { text: "building…", tone: "working", kind: "thought" };
      if (k === "bash" && /\b(git\s+(commit|push|pull|rebase|merge))\b/.test(txt)) return { text: "shipping…", tone: "working", kind: "thought" };
      if (k === "edit" || k === "write") return { text: "coding!", tone: "working", kind: "speech" };
      if (k === "read") return { text: "reading…", tone: "working", kind: "thought" };
      if (k === "search") return { text: "hunting…", tone: "working", kind: "thought" };
      if (k === "web") return { text: "browsing…", tone: "working", kind: "thought" };
      if (k === "agent") return { text: "teamwork!", tone: "accent", kind: "speech" };
      if (k === "bash" || k === "script") return { text: "running…", tone: "working", kind: "thought" };
    }
    return { text: "thinking…", tone: "working", kind: "thought" };
  }
  if (state === "done") return { text: "done!", tone: "done", kind: "speech" };
  return null;
}

/** Collects up to 4 active swarm workers or running sub-agents for the Swarm Party companions. */
export function collectPartyWorkers(swarm, items) {
  const out = [];
  const seen = new Set();
  if (Array.isArray(swarm?.members)) {
    for (const m of swarm.members) {
      if (!m || m.killed || m.role_worker || m.name === "coordinator") continue;
      if (!["working", "blocked", "waiting"].includes(m.status)) continue;
      const key = `swarm:${m.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        id: key,
        name: m.name,
        status: m.status === "blocked" ? "blocked" : m.status === "working" ? "working" : "idle",
        activity: m.activity || "",
      });
      if (out.length >= 4) return out;
    }
  }
  if (Array.isArray(items)) {
    const hasKids = new Set();
    for (const it of items) if (it?.parent) hasKids.add(it.parent);
    for (const it of items) {
      if (!it || it.parent || it.kind !== "tool") continue;
      if (it.status !== "running" && it.status !== "pending") continue;
      const isSub = it.display?.type === "agent" || it.name === "Agent" || it.name === "invoke_subagent" || hasKids.has(it.id);
      if (!isSub) continue;
      const key = `sub:${it.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        id: key,
        name: it.display?.title || it.title || it.name || "Sub-agent",
        status: "working",
        activity: it.display?.subtitle || "",
      });
      if (out.length >= 4) return out;
    }
  }
  return out;
}

class MiniAnimator {
  constructor(now) {
    this.state = "idle";
    this.row = "idle";
    this.frame = 0;
    this.frameAt = now;
    this.oneShotNext = null;
    this.doneAt = null;
    this.hadActiveTurn = false;
    this.walkingDir = null;
  }

  _enter(rowKey, now, oneShotNext = null) {
    const k = ROWS[rowKey] ? rowKey : "idle";
    if (this.row !== k || this.oneShotNext !== oneShotNext) {
      this.row = k;
      this.frame = 0;
      this.frameAt = now;
      this.oneShotNext = oneShotNext;
    }
  }

  _steady(now) {
    if (this.state === "working") return "running";
    if (this.state === "blocked") return "waiting";
    if (this.state === "failed") return "failed";
    if (this.state === "done") return this.doneAt !== null && now - this.doneAt >= REVIEW_SETTLE_MS ? "idle" : "review";
    return "idle";
  }

  setWalk(dir, now) {
    if (!dir) {
      if (this.walkingDir) {
        this.walkingDir = null;
        this._enter(this._steady(now), now);
      }
      return;
    }
    this.walkingDir = dir;
    this._enter(dir === "left" ? "running-left" : "running-right", now);
  }

  poke(now) {
    this.walkingDir = null;
    const steady = this._steady(now);
    const anim = this.state === "idle" || this.state === "done" ? "waving" : "jumping";
    this._enter(anim, now, steady);
  }

  sync(rawStatus, transitions, now) {
    let next = rawStatus;
    if (next === "working" || next === "blocked") {
      this.hadActiveTurn = true;
      this.doneAt = null;
    } else if (next === "idle" && this.hadActiveTurn) {
      if (this.state === "working" || this.state === "blocked") this.doneAt = now;
      if (this.doneAt !== null && now - this.doneAt < REVIEW_SETTLE_MS) next = "done";
    }
    const prev = this.state;
    this.state = next;
    if (this.walkingDir) return;
    if (next === prev) {
      if (next === "done" && this.row === "review" && this.doneAt !== null && now - this.doneAt >= REVIEW_SETTLE_MS) {
        this._enter("idle", now);
      }
      return;
    }
    if (next === "done") {
      if (transitions && (prev === "working" || prev === "blocked")) this._enter("jumping", now, "review");
      else this._enter("review", now);
      return;
    }
    if (next === "blocked") {
      if (transitions && prev !== "blocked") this._enter("waving", now, "waiting");
      else this._enter("waiting", now);
      return;
    }
    this._enter(this._steady(now), now);
  }

  tick(speed, now) {
    if (!this.frameAt || now < this.frameAt) this.frameAt = now;
    let steps = 0;
    while (steps < 20) {
      const meta = ROWS[this.row] ?? ROWS.idle;
      const d = durMs(this.row, this.frame, speed);
      const elapsed = now - this.frameAt;
      if (elapsed < d) return { row: this.row, frame: this.frame, nextDelayMs: Math.max(35, d - elapsed), label: meta.label };
      steps += 1;
      const nf = this.frame + 1;
      if (nf >= meta.durations.length) {
        if (!meta.loop && this.oneShotNext) {
          const settled = this.oneShotNext === "review" && this.state === "done" ? this._steady(now) : this.oneShotNext;
          this.row = ROWS[settled] ? settled : this._steady(now);
          this.frame = 0;
          this.oneShotNext = null;
          this.frameAt = now;
          continue;
        }
        this.frame = 0;
      } else {
        this.frame = nf;
      }
      this.frameAt += d;
    }
    this.frameAt = now;
    const meta = ROWS[this.row] ?? ROWS.idle;
    return { row: this.row, frame: this.frame, nextDelayMs: durMs(this.row, this.frame, speed), label: meta.label };
  }
}

class ChatRoamer {
  constructor(now = Date.now(), seed = 17) {
    this.minX = 12;
    this.maxX = 640;
    this.x = 640;
    this.targetX = 640;
    this.walking = false;
    this.dir = "left";
    this.lastStepAt = now;
    this.nextWalkAt = now + 5_500;
    this.lastState = "idle";
    this.rng = seed >>> 0;
  }

  _rand() {
    this.rng = (Math.imul(this.rng ^ 0x9e3779b9, 1664525) + 1013904223) >>> 0;
    return this.rng / 0xffffffff;
  }

  setBounds(minX, maxX) {
    const lo = Math.max(0, Number(minX) || 0);
    const hi = Math.max(lo, Number(maxX) || lo);
    const oldSpan = this.maxX - this.minX;
    const rel = oldSpan > 8 ? (this.x - this.minX) / oldSpan : 1;
    this.minX = lo;
    this.maxX = hi;
    this.x = lo + rel * (hi - lo);
    this.targetX = clamp(this.targetX, lo, hi, this.x);
  }

  _walkTo(dest, now) {
    const clamped = clamp(dest, this.minX, this.maxX, this.x);
    if (Math.abs(clamped - this.x) < 14) { this.walking = false; this.targetX = this.x; return; }
    this.targetX = clamped;
    this.dir = clamped >= this.x ? "right" : "left";
    this.walking = true;
    this.lastStepAt = now;
  }

  step({ state, busyTool, now }) {
    const span = this.maxX - this.minX;
    if (span < 40) {
      this.walking = false;
      this.x = this.maxX;
      this.lastState = state;
      this.lastStepAt = now;
      return { x: Math.round(this.x), walking: false, dir: this.dir, nextMoveMs: null };
    }
    const prev = this.lastState;
    this.lastState = state;

    if (state === "blocked" && prev !== "blocked") {
      const spot = this.minX + span * 0.82;
      if (Math.abs(spot - this.x) > 34) this._walkTo(spot, now);
      else this.walking = false;
    } else if (state === "done" || state === "failed") {
      this.walking = false;
      this.targetX = this.x;
    } else if (state === "working" && busyTool) {
      this.walking = false;
      this.targetX = this.x;
      this.nextWalkAt = Math.max(this.nextWalkAt, now + 4_500);
    }

    if (this.walking) {
      const dt = Math.min(0.25, Math.max(0, (now - this.lastStepAt) / 1000));
      this.lastStepAt = now;
      const speedPx = state === "blocked" ? 135 : state === "working" ? 56 : 38;
      const diff = this.targetX - this.x;
      const stepPx = speedPx * dt;
      if (Math.abs(diff) <= stepPx + 1.5) {
        this.x = this.targetX;
        this.walking = false;
        this.nextWalkAt = now + (state === "working" ? 7_500 + Math.round(this._rand() * 5_500) : 14_000 + Math.round(this._rand() * 10_000));
      } else {
        this.x += Math.sign(diff) * stepPx;
        this.dir = diff >= 0 ? "right" : "left";
      }
      return { x: Math.round(this.x), walking: this.walking, dir: this.dir, nextMoveMs: this.walking ? 50 : null };
    }

    this.lastStepAt = now;
    if ((state === "working" && !busyTool) || state === "idle") {
      if (now >= this.nextWalkAt) {
        const jump = (0.22 + this._rand() * 0.42) * span;
        const goRight = this.x - this.minX < span * 0.3 ? true : this.maxX - this.x < span * 0.3 ? false : this._rand() >= 0.5;
        this._walkTo(goRight ? this.x + jump : this.x - jump, now);
        if (this.walking) return { x: Math.round(this.x), walking: true, dir: this.dir, nextMoveMs: 50 };
        this.nextWalkAt = now + 8_000;
      }
    }
    return { x: Math.round(this.x), walking: false, dir: this.dir, nextMoveMs: null };
  }
}

function cartoonPalette(bubble, kind) {
  if (kind === "thought") {
    return { paper: "#f5f8ff", ink: "#22283e", text: "#1a2034" };
  }
  switch (bubble?.tone) {
    case "blocked":
      return { paper: "#fff2df", ink: "#b83714", text: "#962409" };
    case "failed":
      return { paper: "#ffecef", ink: "#b91c3a", text: "#981131" };
    case "done":
      return { paper: "#eefdf3", ink: "#176937", text: "#14532d" };
    case "working":
      return { paper: "#fffbeb", ink: "#8a3610", text: "#6f290a" };
    default:
      return { paper: "#fffdf5", ink: "#241f2d", text: "#1a1624" };
  }
}

function estimateTextWidth(text, fontSize = 11) {
  const s = String(text ?? "");
  const fs = Number(fontSize) > 0 ? Number(fontSize) : 11;
  let units = 0;
  for (const ch of s) {
    if ("ilI1!.,:'|· ".includes(ch)) units += 0.36;
    else if ("fjrt()[]-".includes(ch)) units += 0.44;
    else if ("mwMW@…".includes(ch)) units += 0.88;
    else if (ch.charCodeAt(0) > 0x2ff) units += 1.04;
    else if (ch >= "A" && ch <= "Z") units += 0.72;
    else units += 0.60;
  }
  return Math.ceil(units * fs * 1.12);
}

function thoughtDot(id, d, border, pal, shX = 1, shY = 2) {
  const inner = Math.max(2, d - border * 2);
  return div()
    .id(id)
    .relative()
    .w(d + shX)
    .h(d + shY)
    .child(div().absolute().top(shY).left(shX).w(d).h(d).rounded_full().bg("#08050f6e"))
    .child(div().absolute().top(0).left(0).w(d).h(d).rounded_full().bg(pal.ink))
    .child(div().absolute().top(border).left(border).w(inner).h(inner).rounded_full().bg(pal.paper));
}

function renderBubble(_t, id, bubble, scale = 1, { tail = "bottom", align = "start", anchorX = null, anchorRight = null } = {}) {
  if (!bubble?.text) return null;
  const s = clamp(scale, 0.8, 3.5, 1.0);
  const txt = String(bubble.text);
  const kind = bubble.kind === "thought" || bubble.kind === "speech"
    ? bubble.kind
    : (txt.endsWith("…") || txt.endsWith("...") ? "thought" : "speech");
  const pal = cartoonPalette(bubble, kind);
  const leftTail = tail === "left";
  const rightTail = tail === "right";
  const alignEnd = align === "end";
  const fs = Math.max(9.5, Math.round(10.5 * s * 10) / 10);
  const borderW = Math.max(2, Math.round(2.5 * s));
  const shX = Math.max(2, Math.round(2.5 * s));
  const shY = Math.max(3, Math.round(3.5 * s));
  const urgent = bubble.tone === "blocked" || bubble.tone === "failed";
  const estTextW = estimateTextWidth(txt, fs);

  if (kind === "thought") {
    const cloudH = Math.max(48, Math.round(54 * s));
    const capW = Math.round((cloudH * 66) / 120);
    const midW = Math.round((cloudH * 74) / 120);
    const usableCaps = Math.round(capW * 1.08);
    const midCount = Math.max(1, Math.min(8, Math.ceil(Math.max(1, estTextW + Math.round(14 * s) - usableCaps) / midW)));
    const cloudW = capW * 2 + midW * midCount;
    const midIndices = Array.from({ length: midCount }, (_, i) => i);

    const tileRow = (suffix, color, ox = 0, oy = 0) => h_flex()
      .absolute()
      .top(oy)
      .left(ox)
      .w(cloudW)
      .h(cloudH)
      .items_center()
      .child(svg(`mods/chat/icons/pet-cloud-left-${suffix}.svg`).flex_none().w(capW).h(cloudH).text_color(color))
      .children(midIndices.map(() => svg(`mods/chat/icons/pet-cloud-mid-${suffix}.svg`).flex_none().w(midW).h(cloudH).text_color(color)))
      .child(svg(`mods/chat/icons/pet-cloud-right-${suffix}.svg`).flex_none().w(capW).h(cloudH).text_color(color));

    const cloudBody = div()
      .id(`${id}-body`)
      .relative()
      .flex_none()
      .w(cloudW + shX)
      .h(cloudH + shY)
      .child(tileRow("fill", "#08050f6b", shX, shY))
      .child(tileRow("fill", pal.paper, 0, 0))
      .child(
        div()
          .absolute()
          .top(Math.round(cloudH * 0.20))
          .left(Math.max(2, capW - 2))
          .w(Math.max(4, cloudW - capW * 2 + 4))
          .h(Math.round(cloudH * 0.60))
          .bg(pal.paper),
      )
      .child(tileRow("stroke", pal.ink, 0, 0))
      .child(
        h_flex()
          .absolute()
          .top(0)
          .left(0)
          .w(cloudW)
          .h(cloudH)
          .items_center()
          .justify_center()
          .child(div().whitespace_nowrap().text_size(fs).font_semibold().text_color(pal.text).child(txt)),
      );

    const d1 = Math.max(10, Math.round(12.5 * s));
    const d2 = Math.max(7, Math.round(8.5 * s));
    const d3 = Math.max(5, Math.round(5.8 * s));
    const dotGap = Math.max(2, Math.round(3.2 * s));
    const bw1 = Math.max(2, Math.round(2.1 * s));
    const bw2 = Math.max(1, Math.round(1.6 * s));
    const bw3 = Math.max(1, Math.round(1.2 * s));
    const dShX = Math.max(1, Math.round(shX * 0.5));
    const dShY = Math.max(1, Math.round(shY * 0.5));

    if (leftTail) {
      const sidePad = d1 + dotGap + d2 + dotGap + d3 + dotGap + Math.max(2, Math.round(2 * s));
      return {
        width: cloudW + shX + sidePad,
        height: cloudH + shY,
        el: v_flex()
          .id(id)
          .relative()
          .flex_none()
          .pl(sidePad)
          .child(cloudBody)
          .child(thoughtDot(`${id}-dot-1`, d1, bw1, pal, dShX, dShY).absolute().left(d3 + dotGap + d2 + dotGap).bottom(Math.max(8, Math.round(11 * s))))
          .child(thoughtDot(`${id}-dot-2`, d2, bw2, pal, dShX, dShY).absolute().left(d3 + dotGap).bottom(Math.max(4, Math.round(6 * s))))
          .child(thoughtDot(`${id}-dot-3`, d3, bw3, pal, dShX, dShY).absolute().left(0).bottom(Math.max(1, Math.round(2 * s)))),
      };
    }

    if (rightTail) {
      const sidePad = d1 + dotGap + d2 + dotGap + d3 + dotGap + Math.max(2, Math.round(2 * s));
      return {
        width: cloudW + shX + sidePad,
        height: cloudH + shY,
        el: v_flex()
          .id(id)
          .relative()
          .flex_none()
          .pr(sidePad)
          .child(cloudBody)
          .child(thoughtDot(`${id}-dot-1`, d1, bw1, pal, dShX, dShY).absolute().right(d3 + dotGap + d2 + dotGap).bottom(Math.max(8, Math.round(11 * s))))
          .child(thoughtDot(`${id}-dot-2`, d2, bw2, pal, dShX, dShY).absolute().right(d3 + dotGap).bottom(Math.max(4, Math.round(6 * s))))
          .child(thoughtDot(`${id}-dot-3`, d3, bw3, pal, dShX, dShY).absolute().right(0).bottom(Math.max(1, Math.round(2 * s)))),
      };
    }

    const tailDrop = d1 + dotGap + d2 + dotGap + d3 + Math.max(3, Math.round(3 * s));
    if (alignEnd) {
      const rightAnchor = Number.isFinite(Number(anchorRight)) ? Math.max(10, Math.round(Number(anchorRight) - d3 / 2)) : Math.max(14, Math.round(22 * s));
      const maxRight = Math.max(10, cloudW - d1 - Math.round(18 * s));
      const dotBaseRight = Math.min(maxRight, rightAnchor);
      return {
        width: cloudW + shX,
        height: cloudH + shY + tailDrop,
        el: v_flex()
          .id(id)
          .relative()
          .flex_none()
          .pb(tailDrop)
          .child(cloudBody)
          .child(thoughtDot(`${id}-dot-1`, d1, bw1, pal, dShX, dShY).absolute().bottom(d2 + dotGap + d3 + dotGap).right(dotBaseRight + Math.round(12 * s)))
          .child(thoughtDot(`${id}-dot-2`, d2, bw2, pal, dShX, dShY).absolute().bottom(d3 + dotGap).right(dotBaseRight + Math.round(5 * s)))
          .child(thoughtDot(`${id}-dot-3`, d3, bw3, pal, dShX, dShY).absolute().bottom(0).right(dotBaseRight)),
      };
    }

    const defaultDotLeft = Math.max(14, Math.round(22 * s));
    const maxDotLeft = Math.max(10, cloudW - d1 - Math.round(18 * s));
    const dotBaseLeft = anchorX !== null && Number.isFinite(Number(anchorX))
      ? Math.max(8, Math.min(maxDotLeft, Math.round(Number(anchorX) - d3 / 2)))
      : Math.min(maxDotLeft, defaultDotLeft);

    return {
      width: cloudW + shX,
      height: cloudH + shY + tailDrop,
      el: v_flex()
        .id(id)
        .relative()
        .flex_none()
        .pb(tailDrop)
        .child(cloudBody)
        .child(thoughtDot(`${id}-dot-1`, d1, bw1, pal, dShX, dShY).absolute().bottom(d2 + dotGap + d3 + dotGap).left(dotBaseLeft + Math.round(12 * s)))
        .child(thoughtDot(`${id}-dot-2`, d2, bw2, pal, dShX, dShY).absolute().bottom(d3 + dotGap).left(dotBaseLeft + Math.round(5 * s)))
        .child(thoughtDot(`${id}-dot-3`, d3, bw3, pal, dShX, dShY).absolute().bottom(0).left(dotBaseLeft)),
    };
  }

  const px = Math.max(12, Math.round(15 * s));
  const bodyH = Math.max(24, Math.round(27 * s));
  const sideMode = leftTail || rightTail;
  const rad = sideMode ? Math.max(10, Math.round(12 * s)) : Math.max(14, Math.round(19 * s));
  const innerRad = Math.max(6, rad - borderW);
  const estBodyW = estTextW + px * 2;
  const body = h_flex()
    .id(`${id}-body`)
    .relative()
    .flex_none()
    .h(bodyH)
    .px(px)
    .items_center()
    .justify_center()
    .rounded(innerRad)
    .bg(pal.paper)
    .child(
      div()
        .whitespace_nowrap()
        .text_size(fs)
        .when(urgent, (el) => el.font_bold())
        .when(!urgent, (el) => el.font_semibold())
        .text_color(pal.text)
        .child(txt),
    );

  if (leftTail) {
    const tailH = Math.max(16, Math.round(20 * s));
    const tailW = Math.round((tailH * 20) / 26);
    const overlap = Math.max(borderW + 3, Math.round(tailW * 0.30));
    const tailPad = Math.max(6, tailW - overlap);
    const tailShadow = v_flex()
      .absolute()
      .top(shY)
      .bottom(0)
      .left(shX)
      .justify_center()
      .child(svg("mods/chat/icons/pet-tail-left-fill.svg").w(tailW).h(tailH).text_color("#08050f6e"));
    const tailBox = v_flex()
      .id(`${id}-tail`)
      .absolute()
      .top(0)
      .bottom(shY)
      .left(0)
      .justify_center()
      .child(
        div()
          .relative()
          .w(tailW)
          .h(tailH)
          .child(svg("mods/chat/icons/pet-tail-left-fill.svg").absolute().top(0).left(0).w(tailW).h(tailH).text_color(pal.paper))
          .child(svg("mods/chat/icons/pet-tail-left-stroke.svg").absolute().top(0).left(0).w(tailW).h(tailH).text_color(pal.ink)),
      );
    return {
      width: estBodyW + tailPad + borderW * 2 + shX,
      height: bodyH + borderW * 2 + shY,
      el: v_flex()
        .id(id)
        .relative()
        .flex_none()
        .pt(borderW)
        .pb(borderW + shY)
        .pl(tailPad + borderW)
        .pr(borderW + shX)
        .child(div().absolute().top(shY).bottom(0).left(tailPad + shX).right(0).rounded(rad).bg("#08050f6e"))
        .child(tailShadow)
        .child(div().absolute().top(0).bottom(shY).left(tailPad).right(shX).rounded(rad).bg(pal.ink))
        .child(body)
        .child(tailBox),
    };
  }

  if (rightTail) {
    const tailH = Math.max(16, Math.round(20 * s));
    const tailW = Math.round((tailH * 20) / 26);
    const overlap = Math.max(borderW + 3, Math.round(tailW * 0.30));
    const tailPad = Math.max(6, tailW - overlap);
    const tailShadow = v_flex()
      .absolute()
      .top(shY)
      .bottom(0)
      .right(0)
      .justify_center()
      .child(svg("mods/chat/icons/pet-tail-right-fill.svg").w(tailW).h(tailH).text_color("#08050f6e"));
    const tailBox = v_flex()
      .id(`${id}-tail`)
      .absolute()
      .top(0)
      .bottom(shY)
      .right(shX)
      .justify_center()
      .child(
        div()
          .relative()
          .w(tailW)
          .h(tailH)
          .child(svg("mods/chat/icons/pet-tail-right-fill.svg").absolute().top(0).left(0).w(tailW).h(tailH).text_color(pal.paper))
          .child(svg("mods/chat/icons/pet-tail-right-stroke.svg").absolute().top(0).left(0).w(tailW).h(tailH).text_color(pal.ink)),
      );
    return {
      width: estBodyW + tailPad + borderW * 2 + shX,
      height: bodyH + borderW * 2 + shY,
      el: v_flex()
        .id(id)
        .relative()
        .flex_none()
        .pt(borderW)
        .pb(borderW + shY)
        .pl(borderW)
        .pr(tailPad + borderW + shX)
        .child(div().absolute().top(shY).bottom(0).left(shX).right(tailPad).rounded(rad).bg("#08050f6e"))
        .child(tailShadow)
        .child(div().absolute().top(0).bottom(shY).left(0).right(tailPad + shX).rounded(rad).bg(pal.ink))
        .child(body)
        .child(tailBox),
    };
  }

  const tailH = Math.max(15, Math.round(18 * s));
  const tailW = Math.round((tailH * 28) / 20);
  const overlap = Math.max(borderW + 2, Math.round(tailH * 0.24));
  const tailDrop = Math.max(8, tailH - overlap);
  if (alignEnd) {
    const defaultTailRight = Math.max(14, Math.round(20 * s));
    const tailRight = anchorRight !== null && Number.isFinite(Number(anchorRight))
      ? Math.max(10, Math.min(defaultTailRight, Math.round(Number(anchorRight) - tailW * 0.35)))
      : defaultTailRight;
    const tailShadow = div()
      .absolute()
      .bottom(0)
      .right(Math.max(0, tailRight - shX))
      .w(tailW)
      .h(tailH)
      .child(svg("mods/chat/icons/pet-tail-fill.svg").absolute().top(0).left(0).w(tailW).h(tailH).text_color("#08050f6e"));
    const tailBox = div()
      .id(`${id}-tail`)
      .absolute()
      .bottom(shY)
      .right(tailRight)
      .w(tailW)
      .h(tailH)
      .child(svg("mods/chat/icons/pet-tail-fill.svg").absolute().top(0).left(0).w(tailW).h(tailH).text_color(pal.paper))
      .child(svg("mods/chat/icons/pet-tail-stroke.svg").absolute().top(0).left(0).w(tailW).h(tailH).text_color(pal.ink));
    return {
      width: estBodyW + borderW * 2 + shX,
      height: bodyH + borderW * 2 + tailDrop + shY,
      el: v_flex()
        .id(id)
        .relative()
        .flex_none()
        .pt(borderW)
        .pb(tailDrop + borderW + shY)
        .pl(borderW)
        .pr(borderW + shX)
        .child(div().absolute().top(shY).bottom(tailDrop).left(shX).right(0).rounded(rad).bg("#08050f6e"))
        .child(tailShadow)
        .child(div().absolute().top(0).bottom(tailDrop + shY).left(0).right(shX).rounded(rad).bg(pal.ink))
        .child(body)
        .child(tailBox),
    };
  }

  const defaultTailLeft = Math.max(16, Math.round(22 * s));
  const tailLeft = anchorX !== null && Number.isFinite(Number(anchorX))
    ? Math.max(10, Math.min(defaultTailLeft, Math.round(Number(anchorX) - tailW * 0.15)))
    : defaultTailLeft;
  const tailShadow = div()
    .absolute()
    .bottom(0)
    .left(tailLeft + shX)
    .w(tailW)
    .h(tailH)
    .child(svg("mods/chat/icons/pet-tail-fill.svg").absolute().top(0).left(0).w(tailW).h(tailH).text_color("#08050f6e"));
  const tailBox = div()
    .id(`${id}-tail`)
    .absolute()
    .bottom(shY)
    .left(tailLeft)
    .w(tailW)
    .h(tailH)
    .child(svg("mods/chat/icons/pet-tail-fill.svg").absolute().top(0).left(0).w(tailW).h(tailH).text_color(pal.paper))
    .child(svg("mods/chat/icons/pet-tail-stroke.svg").absolute().top(0).left(0).w(tailW).h(tailH).text_color(pal.ink));
  return {
    width: estBodyW + borderW * 2 + shX,
    height: bodyH + borderW * 2 + tailDrop + shY,
    el: v_flex()
      .id(id)
      .relative()
      .flex_none()
      .pt(borderW)
      .pb(tailDrop + borderW + shY)
      .pl(borderW)
      .pr(borderW + shX)
      .child(div().absolute().top(shY).bottom(tailDrop).left(shX).right(0).rounded(rad).bg("#08050f6e"))
      .child(tailShadow)
      .child(div().absolute().top(0).bottom(tailDrop + shY).left(0).right(shX).rounded(rad).bg(pal.ink))
      .child(body)
      .child(tailBox),
  };
}

function spriteBox(id, asset, row, frame, height, { preload = true, tip = null, onPress = null, gazeIndex = null, overlayChild = null } = {}) {
  const base = String(asset.cacheBase).replace(/\/+$/, "");
  const cw = Number(asset.cellW) > 0 ? Number(asset.cellW) : CELL_W;
  const ch = Number(asset.cellH) > 0 ? Number(asset.cellH) : CELL_H;
  const width = Math.max(20, Math.round((height * cw) / ch));
  const useGaze = gazeIndex !== null && gazeIndex !== undefined && asset.hasGaze === true;
  const src = useGaze ? `${base}/gaze-${((gazeIndex % 16) + 16) % 16}.png` : `${base}/${row}-${frame}.png`;
  const meta = ROWS[row] ?? ROWS.idle;
  const prewarm = preload
    ? (useGaze
      ? [0, 2, 4, 12, 14].map((i) => `${base}/gaze-${i}.png`).filter((p) => p !== src)
      : meta.durations.map((_, i) => `${base}/${row}-${i}.png`).filter((p) => p !== src))
    : [];
  const shadowW = Math.max(16, Math.round(width * 0.62));
  const shadowH = Math.max(3, Math.round(height * 0.08));
  let el = div()
    .id(id)
    .relative()
    .flex_none()
    .w(width)
    .h(height)
    .when(Boolean(tip), (n) => n.tooltip(tip))
    .child(div().absolute().bottom(1).left(Math.round((width - shadowW) / 2)).w(shadowW).h(shadowH).rounded_full().bg("#00000038"))
    .child(image(src).w(width).h(height))
    .when(Boolean(overlayChild), (n) => n.child(overlayChild))
    .when(prewarm.length > 0, (n) => n.child(
      h_flex().absolute().left(0).top(0).w(1).h(1).overflow_hidden().opacity(0.004)
        .children(prewarm.map((p) => image(p).w(1).h(1))),
    ));
  if (onPress) {
    el = el.on_mouse_down("left", onPress);
  }
  return { el, width, height };
}

/** Per-chat-tab Codex pet controller & zero-flicker sprite renderer (with 2D Drag-and-Park, Roaming, Bubbles, Crew, and Swarm Party). */
export class ChatPet {
  constructor() {
    this.anim = new MiniAnimator(Date.now());
    this.roamer = new ChatRoamer(Date.now(), Math.floor(Math.random() * 100_000) + 1);
    this.partyAnims = new Map();
    this.timerPending = false;
    this.lastHeartbeatAt = 0;
    this.lastReportedVisible = null;
    this.lastReportedPane = null;
    this.wasFocused = false;
    this.pokedUntil = 0;
    this.pokeCount = 0;
    this.lastToolKey = null;
    this.lastToolAt = 0;
    this.gazeDir = null;
    this.gazeUntil = 0;
    this.nextGazeAt = Date.now() + 6_500;

    // 2D drag, per-chat parked spot, hover bar, and temporary tuck state
    this.hovered = false;
    this.dragging = false;
    this.dragMoved = false;
    this.dragDir = null;
    this.dragStartWinX = 0;
    this.dragStartWinY = 0;
    this.dragLastWinX = 0;
    this.dragOriginX = 0;
    this.dragOriginY = 0;
    this.pressedPartyId = null;
    this.parkedPos = null; // { x, y } relative to bottomWithPet top-left (`y = 0` is composer perch)
    this.loadedSpotKey = null;
    this.tuckedForTurn = false;
    this.wasActiveTurn = false;
  }

  get state() { return this.anim.state; }
  get doneAt() { return this.anim.doneAt; }
  get isParked() { return this.parkedPos !== null; }

  poke(now = Date.now()) {
    this.pokeCount += 1;
    this.pokedUntil = now + 2_400;
    this.roamer.walking = false;
    this.anim.poke(now);
  }

  resetSpot(spotKey = null, now = Date.now()) {
    this.parkedPos = null;
    this.dragging = false;
    this.dragMoved = false;
    this.dragDir = null;
    this.tuckedForTurn = false;
    this.anim.setWalk(null, now);
    if (spotKey) writeSavedChatSpot(spotKey, null);
  }

  _ensureSavedSpotLoaded(spotKey) {
    if (!spotKey || this.loadedSpotKey === spotKey) return;
    this.loadedSpotKey = spotKey;
    const saved = readSavedChatSpot(spotKey);
    if (saved) this.parkedPos = saved;
  }

  _schedule(cx, delayMs, isClosed) {
    if (this.timerPending || isClosed()) return;
    if (!cx?.timer?.after) return;
    this.timerPending = true;
    const ms = Math.max(40, Math.min(2200, Math.round(Number(delayMs) || 180)));
    cx.timer.after(ms, (cx) => {
      this.timerPending = false;
      if (isClosed()) return;
      if (herdr.window?.()?.visible === false) {
        this._schedule(cx, 1200, isClosed);
        return;
      }
      cx.notify();
    });
  }

  _reportVisibility(paneId, visible, now) {
    if (!paneId || typeof herdr.setShared !== "function") return;
    const vis = Boolean(visible);
    const focusedPane = typeof herdr.focused === "function" ? herdr.focused()?.pane : null;
    const isFocused = Boolean(focusedPane && focusedPane === paneId);
    const gainedFocus = isFocused && !this.wasFocused;
    this.wasFocused = isFocused;

    const cur = typeof herdr.shared === "function" ? herdr.shared(PET_CHAT_VISIBLE_SHARED) : null;
    const existingEntry = cur?.panes?.[paneId];
    const changed = gainedFocus
      || this.lastReportedVisible !== vis
      || this.lastReportedPane !== paneId
      || existingEntry?.visible !== vis;
    const staleHeartbeat = vis && now - this.lastHeartbeatAt >= HEARTBEAT_MS;
    if (!changed && !staleHeartbeat) return;

    this.lastReportedVisible = vis;
    this.lastReportedPane = paneId;
    this.lastHeartbeatAt = now;

    const panesMap = {};
    if (cur?.panes && typeof cur.panes === "object") {
      for (const [k, v] of Object.entries(cur.panes)) {
        if (!v || typeof v !== "object") continue;
        const at = Number(v.at) || 0;
        if (k !== paneId && now - at <= 60_000) panesMap[k] = v;
      }
    }
    panesMap[paneId] = { visible: vis, at: now };
    const topPane = vis ? paneId : (cur?.pane === paneId ? null : (cur?.pane ?? null));
    const topAt = vis ? now : (cur?.pane === paneId ? 0 : (Number(cur?.at) || 0));
    try {
      herdr.setShared(PET_CHAT_VISIBLE_SHARED, { pane: topPane, at: topAt, panes: panesMap });
    } catch {}
  }

  /**
   * Renders the inline Chat view pet + optional Swarm Party companions above (or anywhere inside) the Chat pane.
   * Returns `{ el, width, height, spriteHeight, left, top, parked }` or `null` when hidden.
   */
  render({
    working,
    hasDialog,
    hasRunAsk,
    viewStatus = null,
    phase,
    lastStopReason,
    providerId = null,
    provider = null,
    chatKey = null,
    colW = 760,
    colOuterW = null,
    paneW = null,
    paneH = null,
    bottomH = 110,
    zoom = null,
    activityLog = null,
    items = null,
    swarm = null,
    t = null,
    paneId,
    cx,
    isClosed,
  }) {
    const now = Date.now();
    const cfg = typeof herdr.shared === "function" ? herdr.shared(PET_SHARED) : null;
    if (!cfg || typeof cfg !== "object" || cfg.enabled === false) {
      this._reportVisibility(paneId, false, now);
      return null;
    }
    const mode = cfg.chatView ?? "working";
    if (mode === "off") {
      this._reportVisibility(paneId, false, now);
      return null;
    }

    const asset = resolveChatPetAsset(cfg, { providerId: providerId || provider, chatKey });
    if (!asset?.ready || !asset?.cacheBase) {
      this._reportVisibility(paneId, false, now);
      return null;
    }

    const spotKey = String(chatKey || paneId || "");
    this._ensureSavedSpotLoaded(spotKey);

    const transitions = cfg.transitions !== false;
    const speed = clamp(cfg.speed, 0.25, 4, 1);
    const raw = deriveChatPetStatus({ working, hasDialog, hasRunAsk, viewStatus, phase, lastStopReason });
    const activeTurnNow = raw === "working" || raw === "blocked" || raw === "failed";
    if (activeTurnNow && !this.wasActiveTurn) {
      // Automatically wake a temporarily-tucked pet on the start of a brand-new turn
      this.tuckedForTurn = false;
    }
    this.wasActiveTurn = activeTurnNow;

    this.anim.sync(raw, transitions, now);

    const partyWorkers = cfg.swarmParty !== false ? collectPartyWorkers(swarm, items) : [];

    if (mode === "working") {
      const lingeringDone = this.anim.state === "done" && this.anim.doneAt !== null && now - this.anim.doneAt < DONE_LINGER_MS;
      const activeNow = this.anim.state === "working" || this.anim.state === "blocked" || this.anim.state === "failed" || lingeringDone || partyWorkers.length > 0;
      if (!activeNow) {
        this.tuckedForTurn = false;
        this._reportVisibility(paneId, false, now);
        return null;
      }
    }

    if (this.tuckedForTurn) {
      // Keep Floating Pet yielded while user explicitly tucked this Chat pane's pet away
      this._reportVisibility(paneId, true, now);
      return null;
    }

    // Track live tool for busyTool (park while typing) + micro speech bubble
    const liveTool = this.anim.state === "working" ? extractLiveTool(activityLog, items) : null;
    if (liveTool) {
      const tk = `${liveTool.kind}:${liveTool.text.slice(0, 40)}`;
      if (tk !== this.lastToolKey) {
        this.lastToolKey = tk;
        this.lastToolAt = now;
      }
    } else {
      this.lastToolKey = null;
    }

    const height = Math.round(clamp(Math.round((Number(cfg.size) || 84) * 0.72), 44, 96, 62));
    const cw = Number(asset.cellW) > 0 ? Number(asset.cellW) : CELL_W;
    const ch = Number(asset.cellH) > 0 ? Number(asset.cellH) : CELL_H;
    const width = Math.max(24, Math.round((height * cw) / ch));
    const miniH = Math.max(32, Math.round(height * 0.66));
    const partyReserve = partyWorkers.length > 0 ? partyWorkers.length * (Math.round((miniH * cw) / ch) + 4) : 0;

    const effColW = Math.max(160, Number(colW) || 720);
    const effColOuterW = Math.max(effColW, Number(colOuterW) || effColW);
    const effPaneW = Math.max(effColOuterW, Number(paneW) || effColOuterW);
    const effBottomH = Math.max(64, Number(bottomH) || 110);
    const effPaneH = Math.max(effBottomH + height + 60, Number(paneH) || (effBottomH + 520));
    const marginLeft = Math.max(0, Math.round((effPaneW - effColOuterW) / 2));

    // Full 2D drag bounds across the entire Chat pane (including left/right margins outside the 800px column)
    const minPaneX = -marginLeft + 6;
    const maxPaneX = Math.max(minPaneX, Math.round(effColOuterW + marginLeft - width - partyReserve - 6));
    const minPaneY = -Math.max(64, Math.round(effPaneH - effBottomH - height - 10));
    const maxPaneY = Math.max(12, Math.round(effBottomH - height + 4));

    const bubbleScale = clamp(cfg.bubbleScale, 0.8, 3.5, 1.0);
    let spriteLeft;
    let offsetY = 0;
    let nextDelay = null;
    const roamOn = cfg.roam !== false;

    if (this.parkedPos !== null) {
      spriteLeft = Math.round(clamp(this.parkedPos.x, minPaneX, maxPaneX, 14));
      offsetY = Math.round(clamp(this.parkedPos.y, minPaneY, maxPaneY, 0));
      if (this.dragging && this.dragMoved && this.dragDir) {
        this.anim.setWalk(this.dragDir, now);
      } else {
        this.anim.setWalk(null, now);
      }
    } else if (roamOn) {
      const bubbleReserve = cfg.bubbles !== false ? Math.max(width, Math.round(92 * bubbleScale)) : width;
      this.roamer.setBounds(14, Math.max(14, effColOuterW - bubbleReserve - partyReserve - 14));
      const busyTool = Boolean(liveTool) && now - this.lastToolAt < 6_000;
      const step = this.roamer.step({ state: this.anim.state, busyTool, now });
      spriteLeft = step.x;
      if (step.walking && now >= this.pokedUntil) {
        this.anim.setWalk(step.dir, now);
      } else {
        this.anim.setWalk(null, now);
      }
      if (step.nextMoveMs) nextDelay = step.nextMoveMs;
    } else {
      this.anim.setWalk(null, now);
      spriteLeft = Math.max(14, effColOuterW - width - partyReserve - 14);
    }

    const frame = this.anim.tick(speed, now);
    if (nextDelay === null || frame.nextDelayMs < nextDelay) nextDelay = frame.nextDelayMs;

    if (mode === "working" && this.anim.state === "done" && this.anim.doneAt !== null) {
      const rem = DONE_LINGER_MS - (now - this.anim.doneAt);
      if (rem > 0 && rem < nextDelay) nextDelay = rem + 25;
    }

    // Advance Swarm Party mini-companion animators
    const livePartyIds = new Set();
    const partyEls = [];
    for (let i = 0; i < partyWorkers.length; i++) {
      const w = partyWorkers[i];
      livePartyIds.add(w.id);
      let pa = this.partyAnims.get(w.id);
      if (!pa) {
        pa = new MiniAnimator(now);
        this.partyAnims.set(w.id, pa);
      }
      if (this.dragging && this.dragMoved && this.dragDir) {
        pa.setWalk(this.dragDir, now);
      } else {
        pa.setWalk(null, now);
        pa.sync(w.status, transitions, now);
      }
      const pf = pa.tick(speed, now);
      if (pf.nextDelayMs < nextDelay) nextDelay = pf.nextDelayMs;
      const companionAsset = resolveChatPetAsset(cfg, {
        chatKey: `${chatKey || ""}:${w.id}`,
        slotIndex: i + 1,
        excludeId: asset.id,
      }) ?? asset;
      const miniTip = `${companionAsset.label} · ${w.name}${w.activity ? ` (${w.activity})` : ""} · ${pf.label}\nDrag to move · Click to play`;
      const mini = spriteBox(`chat-pet-party-${i}`, companionAsset, pf.row, pf.frame, miniH, {
        preload: false,
        tip: miniTip,
        onPress: () => { this.pressedPartyId = w.id; },
      });
      partyEls.push(mini.el);
    }
    for (const k of [...this.partyAnims.keys()]) {
      if (!livePartyIds.has(k)) this.partyAnims.delete(k);
    }

    this._schedule(cx, nextDelay, isClosed);

    // Immediately publish per-pane visibility so the Floating Pet yields on Frame 0 with zero blink
    this._reportVisibility(paneId, true, now);

    const themeObj = t ?? (typeof herdr.theme === "function" ? herdr.theme() : {});
    const showToolBubble = Boolean(liveTool) && (liveTool.active || now - this.lastToolAt < 6_000);
    const bubble = cfg.bubbles !== false
      ? deriveChatBubble({
        state: this.anim.state,
        tool: showToolBubble ? liveTool : null,
        hasRunAsk,
        poked: now < this.pokedUntil,
        pokeCount: this.pokeCount,
      })
      : null;

    // Subtle idle look-around glances for Codex V2 / OpenPets spritesheets (`hasGaze`)
    let idleGaze = null;
    if (asset.hasGaze && !this.dragging && frame.row === "idle" && !this.roamer.walking && now >= this.pokedUntil) {
      if (now < this.gazeUntil && this.gazeDir !== null) {
        idleGaze = this.gazeDir;
      } else if (now >= this.nextGazeAt) {
        const dirs = [0, 2, 4, 12, 14];
        this.gazeDir = dirs[Math.floor((now / 97) % dirs.length)];
        this.gazeUntil = now + 1_900;
        this.nextGazeAt = now + 7_500;
        idleGaze = this.gazeDir;
      }
    } else {
      this.gazeDir = null;
      this.gazeUntil = 0;
    }

    // Decide edge-aware bubble placement so bubbles never clip off the top or right edges of split panes
    const spriteLeftInPane = spriteLeft + marginLeft;
    const spriteTopInPane = (effPaneH - effBottomH) + (6 - height) + offsetY;
    const estBubbleH = Math.max(76, Math.round(88 * bubbleScale));
    const estBubbleW = Math.max(110, Math.round(145 * bubbleScale));
    const nearTop = spriteTopInPane < estBubbleH + 8;
    const onRightHalf = spriteLeftInPane + width / 2 > effPaneW * 0.54;
    const overflowsRight = spriteLeftInPane + estBubbleW > effPaneW - 10 && spriteLeftInPane + width >= Math.min(effPaneW * 0.45, estBubbleW * 0.55);

    let bubbleSide = "above"; // "above" | "left" | "right"
    let bubbleAlign = "start";
    if (bubble) {
      if (nearTop) {
        bubbleSide = onRightHalf ? "left" : "right";
      } else if (overflowsRight) {
        bubbleAlign = "end";
      }
    }

    const bubbleInfo = bubble
      ? renderBubble(themeObj, "chat-pet-bubble", bubble, bubbleScale, {
        tail: bubbleSide === "left" ? "right" : bubbleSide === "right" ? "left" : "bottom",
        align: bubbleAlign,
        anchorX: Math.round(width * 0.48),
        anchorRight: Math.round(width * 0.48),
      })
      : null;

    const stopDown = (_e, cx) => cx.stop_propagation();
    const miniPillBtn = (id, glyph, tipText, onClick) => div()
      .id(id)
      .h(16)
      .min_w(16)
      .px(3)
      .flex_none()
      .flex()
      .items_center()
      .justify_center()
      .rounded(4)
      .cursor_pointer()
      .text_size(10)
      .font_semibold()
      .text_color(themeObj.muted ?? "#a0aab4")
      .hover((s) => s.bg(themeObj.hover ?? "#ffffff1f").text_color(themeObj.foreground ?? "#ffffff"))
      .tooltip(tipText)
      .on_mouse_down("left", stopDown)
      .on_click(onClick)
      .child(glyph);

    const hoverBar = this.hovered && !this.dragging
      ? h_flex()
        .id("chat-pet-bar")
        .absolute()
        .bottom(0)
        .left(0)
        .h(18)
        .px(3)
        .gap(1)
        .items_center()
        .rounded(9)
        .border_1()
        .border_color(themeObj.border ?? "#ffffff24")
        .bg(tint(themeObj.popover ?? themeObj.surface ?? "#161b22", "eb"))
        .shadow_sm()
        .on_mouse_down("left", stopDown)
        .child(miniPillBtn("chat-pet-nudge", "⇄", "Move pet to the other side", (_e, cx) => {
          cx.stop_propagation();
          const targetX = onRightHalf ? minPaneX + 8 : Math.max(minPaneX + 8, maxPaneX - 8);
          this.parkedPos = { x: Math.round(targetX), y: offsetY };
          writeSavedChatSpot(spotKey, this.parkedPos);
          cx.notify();
        }))
        .when(this.parkedPos !== null, (bar) => bar.child(miniPillBtn("chat-pet-reset", "↺", "Return to composer perch (or double-click pet)", (_e, cx) => {
          cx.stop_propagation();
          this.resetSpot(spotKey, Date.now());
          cx.notify();
        })))
        .child(miniPillBtn("chat-pet-settings", "⚙", "Pet settings", (_e, cx) => {
          cx.stop_propagation();
          try { herdr.run?.("inapse-spaces.pet-settings"); } catch {}
        }))
        .child(miniPillBtn("chat-pet-hide", "✕", "Tuck pet away for this run", (_e, cx) => {
          cx.stop_propagation();
          this.tuckedForTurn = true;
          this.hovered = false;
          cx.notify();
        }))
      : null;

    const resetHint = this.parkedPos !== null ? " · Double-click to reset spot" : "";
    const tip = `${asset.label || asset.id}${provider ? ` · ${provider}` : ""} · ${frame.label}\nDrag anywhere in chat${resetHint} · Click to play · Right-click for Pet settings`;
    const mainSprite = spriteBox("chat-pet-companion", asset, frame.row, frame.frame, height, {
      preload: true,
      gazeIndex: idleGaze,
      tip,
      overlayChild: hoverBar,
    });

    const finishDrag = (e, cx) => {
      if (!this.dragging) return;
      const wasDrag = this.dragMoved;
      const partyId = this.pressedPartyId;
      this.dragging = false;
      this.dragMoved = false;
      this.dragDir = null;
      this.pressedPartyId = null;
      const ts = Date.now();
      if (wasDrag) {
        this.anim.setWalk(null, ts);
        for (const pa of this.partyAnims.values()) pa.setWalk(null, ts);
        if (this.parkedPos) {
          this.roamer.x = clamp(this.parkedPos.x, this.roamer.minX, this.roamer.maxX, this.roamer.x);
          writeSavedChatSpot(spotKey, this.parkedPos);
        }
      } else if ((Number(e?.click_count) || 0) >= 2 && this.parkedPos !== null) {
        this.resetSpot(spotKey, ts);
      } else if (partyId && this.partyAnims.has(partyId)) {
        this.partyAnims.get(partyId).poke(ts);
      } else {
        this.poke(ts);
      }
      cx.notify();
    };

    const onDown = (e, cx) => {
      cx.stop_propagation();
      this.dragging = true;
      this.dragMoved = false;
      this.dragDir = null;
      this.dragStartWinX = Number(e?.position?.x) || 0;
      this.dragStartWinY = Number(e?.position?.y) || 0;
      this.dragLastWinX = this.dragStartWinX;
      this.dragOriginX = spriteLeft;
      this.dragOriginY = offsetY;
      cx.notify();
    };

    const onMove = (e, cx) => {
      if (!this.dragging) return;
      if (e && "pressed_button" in e && e.pressed_button !== undefined && e.pressed_button !== "left") {
        finishDrag(e, cx);
        return;
      }
      const winX = Number(e?.position?.x) || 0;
      const winY = Number(e?.position?.y) || 0;
      const rawDx = winX - this.dragStartWinX;
      const rawDy = winY - this.dragStartWinY;
      const stepDx = winX - this.dragLastWinX;
      this.dragLastWinX = winX;
      if (!this.dragMoved && Math.hypot(rawDx, rawDy) < DRAG_THRESHOLD_PX) return;
      this.dragMoved = true;
      if (stepDx < -1) this.dragDir = "left";
      else if (stepDx > 1) this.dragDir = "right";
      else if (!this.dragDir) this.dragDir = rawDx < 0 ? "left" : "right";
      const nextX = Math.round(clamp(this.dragOriginX + unzoomDelta(rawDx, zoom), minPaneX, maxPaneX, this.dragOriginX));
      const nextY = Math.round(clamp(this.dragOriginY + unzoomDelta(rawDy, zoom), minPaneY, maxPaneY, this.dragOriginY));
      this.parkedPos = { x: nextX, y: nextY };
      this.anim.setWalk(this.dragDir, Date.now());
      cx.notify();
    };

    const onRightDown = (_e, cx) => {
      cx.stop_propagation();
      try { herdr.run?.("inapse-spaces.pet-settings"); } catch {}
    };

    const sideGap = 4;
    let coreGroup;
    let anchorTopOffset;
    let groupLeft = spriteLeft;
    let totalH = height;

    if (bubbleInfo && bubbleSide === "left") {
      coreGroup = h_flex()
        .items_start()
        .gap(sideGap)
        .child(div().pt(Math.max(0, Math.round(height * 0.04))).child(bubbleInfo.el))
        .child(mainSprite.el);
      anchorTopOffset = height - 6;
      groupLeft = spriteLeft - (bubbleInfo.width + sideGap);
      totalH = Math.max(height, bubbleInfo.height);
    } else if (bubbleInfo && bubbleSide === "right") {
      coreGroup = h_flex()
        .items_start()
        .gap(sideGap)
        .child(mainSprite.el)
        .child(div().pt(Math.max(0, Math.round(height * 0.04))).child(bubbleInfo.el));
      anchorTopOffset = height - 6;
      totalH = Math.max(height, bubbleInfo.height);
    } else if (bubbleInfo && bubbleAlign === "end") {
      const shiftLeft = Math.max(0, bubbleInfo.width - width);
      coreGroup = v_flex()
        .items_end()
        .gap(2)
        .child(bubbleInfo.el)
        .child(mainSprite.el);
      anchorTopOffset = bubbleInfo.height + 2 + height - 6;
      groupLeft = spriteLeft - shiftLeft;
      totalH = height + 2 + bubbleInfo.height;
    } else {
      coreGroup = v_flex()
        .items_start()
        .gap(2)
        .when(Boolean(bubbleInfo), (n) => n.child(bubbleInfo.el))
        .child(mainSprite.el);
      anchorTopOffset = (bubbleInfo ? bubbleInfo.height + 2 : 0) + height - 6;
      totalH = height + (bubbleInfo ? 2 + bubbleInfo.height : 0);
    }

    const groupEl = h_flex()
      .id("chat-pet-group")
      .items_end()
      .gap(4)
      .cursor_grab()
      .on_hover((h, cx) => {
        if (this.hovered !== h) {
          this.hovered = h;
          cx.notify();
        }
      })
      .on_mouse_down("left", onDown)
      .on_mouse_down("right", onRightDown)
      .on_window_mouse_move(onMove)
      .on_window_mouse_up("left", finishDrag)
      .child(coreGroup)
      .when(partyEls.length > 0, (n) => n.children(partyEls));

    const topPx = -anchorTopOffset + offsetY;
    return {
      el: groupEl,
      width,
      height: totalH,
      spriteHeight: height,
      left: groupLeft,
      top: topPx,
      offsetY,
      parked: this.parkedPos !== null,
      bubbleSide,
      row: frame.row,
      frame: frame.frame,
      state: this.anim.state,
      partyCount: partyEls.length,
    };
  }
}
