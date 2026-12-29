// Chat view companion pet (reads live config + multi-pet crew from shared("herdr.pet")
// published by Inapse Spaces). Supports:
//   - Per-harness Crew pets (Claude Code, Antigravity, Codex, Pi) + Random-per-tab mode
//   - Direct 1:1 2D drag-and-park anywhere inside the Chat pane (including wide side margins & top corners),
//     with walk-direction animation, per-chat spot memory, double-click reset, and right-click quick-controls
//   - Living on a box: carried by the floating layer (pet-boxes.js) and let go on a card of this chat, it stands on that
//     card, inside its row, and walks along it; let go on a box anywhere else in Herdr, it lives there and no chat draws it
//   - Autonomous composer roaming when unparked (walks left/right along the composer edge, sprints to wave when blocked)
//   - Tool-aware micro speech & thought bubbles with automatic edge-aware flipping (above / left / right / right-aligned)
//   - Swarm & sub-agent Companion Party (up to 4 smaller crew pets working alongside the main pet)
// Completely inert and zero-overhead when no pet is enabled.
import { div, image, svg } from "gpui-kit";
import { Popup, h_flex, v_flex } from "gpui-base";
import * as herdr from "herdr";
import { toolVerb } from "./flavor.js";
import { COMPOSER_BOX, LEFT_MARGIN_BOX, RIGHT_MARGIN_BOX, carriedPet, offerPet } from "./pet-boxes.js";

export const PET_SHARED = "herdr.pet";
export const PET_CHAT_VISIBLE_SHARED = "herdr.pet.chatVisible";
export const PET_CHAT_SPOTS_SHARED = "herdr.pet.chatSpots";
export const PET_TEAM_SEEN_SHARED = "herdr.pet.teamSeen";
export const PANE_COMM_SHARED = "herdr.pane.comm";
export const TEAM_ROOM_SUMMARY_KEY = "inapse-spaces.teamRoomSummary";
export const TEAM_ROOM_CHANNEL_KEY = "inapse-spaces.teamRoomChannel";

const READ_TEAM_STATUS_SCRIPT = [
  'app_home="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"',
  'cfg="$app_home/mods/inapse-spaces/config.json"',
  'ctl=""',
  'if [ -f "$cfg" ]; then',
  '  ctl=$(sed -nE \'s/.*"agentctl"[[:space:]]*:[[:space:]]*"([^"]+)".*/\\1/p\' "$cfg" | head -n 1)',
  'fi',
  'if [ -z "$ctl" ] || [ ! -x "$ctl" ]; then',
  '  if [ -x "$HOME/.local/bin/agentctl" ]; then ctl="$HOME/.local/bin/agentctl"',
  '  elif command -v agentctl >/dev/null 2>&1; then ctl="agentctl"',
  '  else exit 3; fi',
  'fi',
  'exec "$ctl" team-room status --json',
].join("\n");

const GENERIC_DISPLAY_NAMES = new Set([
  "default", "user", "admin", "root", "ubuntu", "arch", "linux", "owner", "guest", "teammate", "local", "localhost",
]);

const COMM_BURST_MS = 4_500;
const COMM_SNAP_TTL_MS = 60_000;
const ANCHOR_THROTTLE_MS = 1_500;
const ANCHOR_MIN_DELTA_PX = 16;

const CELL_W = 192;
const CELL_H = 208;
const DONE_LINGER_MS = 10_000;
const REVIEW_SETTLE_MS = 90_000;
const HEARTBEAT_MS = 12_000;
export const TEAM_PREVIEW_DURATION_MS = 12_000;
export const TEAM_ATTENTION_DURATION_MS = 15_000;
export const TEAM_ALERT_DURATION_MS = 20_000;
export const TEAM_PREVIEW_STALE_AGE_MS = 15 * 60_000;
const MAX_TEAM_SEEN_ENTRIES = 24;
const DRAG_THRESHOLD_PX = 4;
const HOVER_STILL_MS = 8_000;
/** Its box is out of sight for this long: it falls. Not at once, as the rows settle for a frame when the chat's width
 *  changes; and longer while it wasn't seen on that box yet, in a chat that just opened. */
const PERCH_OUT_MS = 100;
const PERCH_UNSEEN_MS = 1_200;
/** It comes in from this far above the timeline: from behind the pane's top edge, under its header. */
const DROP_IN_PX = 48;
/** The floating layer takes a pet it's offered in its next frame; after this long there's no such layer. */
const OFFER_MS = 450;
const DOUBLE_TAP_MS = 380;
const DOUBLE_TAP_PX = 12;
const GRAVITY_PX_S2 = 2400;
const DONE_PARK_SPEED_X = 340;
const DONE_PARK_SPEED_Y = 540;
const JUMP_UP_MIN_MS = 320;
const JUMP_UP_MAX_MS = 580;
const MAX_SAVED_SPOTS = 32;
const FORBIDDEN_SPOT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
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

class DragVelocityTracker {
  constructor(windowMs = 80) {
    this.windowMs = windowMs;
    this.samples = [];
  }

  reset(x = 0, y = 0, now = Date.now()) {
    this.samples = [{ x: Number(x) || 0, y: Number(y) || 0, t: Number(now) || 0 }];
  }

  push(x, y, now = Date.now()) {
    const ts = Number(now) || 0;
    this.samples.push({ x: Number(x) || 0, y: Number(y) || 0, t: ts });
    const cutoff = ts - this.windowMs;
    while (this.samples.length > 2 && this.samples[0].t < cutoff) this.samples.shift();
  }

  velocity(now = Date.now(), { zoom = 1, maxVx = 950, maxVy = 950 } = {}) {
    if (this.samples.length < 2) return { vx: 0, vy: 0 };
    const ts = Number(now) || 0;
    const last = this.samples[this.samples.length - 1];
    if (ts - last.t > 90) return { vx: 0, vy: 0 };
    const cutoff = last.t - this.windowMs;
    let first = this.samples[0];
    for (let i = 0; i < this.samples.length - 1; i++) {
      if (this.samples[i].t >= cutoff) {
        first = this.samples[i];
        break;
      }
    }
    const dtSec = (last.t - first.t) / 1000;
    if (dtSec < 0.008) return { vx: 0, vy: 0 };
    const z = Number(zoom) > 0 ? Number(zoom) : 1;
    return {
      vx: clamp(((last.x - first.x) / z) / dtSec, -maxVx, maxVx, 0),
      vy: clamp(((last.y - first.y) / z) / dtSec, -maxVy, maxVy, 0),
    };
  }
}

export function resolveChatLedgeY({ x = 0, prevY = 0, width = 60, colOuterW = 800, floorY = 100 } = {}) {
  const centerX = x + width * 0.5;
  const overComposer = centerX >= -10 && centerX <= colOuterW + 10;
  if (overComposer && prevY <= 18) return 0;
  return floorY;
}

/** Tallest a 208 px Jarvis frame can be drawn without enlarging it on a 1.6667x screen (208 / 1.6667). */
const JARVIS_NATIVE_H = 124;

/**
 * Computes the rendered inline Chat pet sprite height in layout px, honoring `cfg.jarvisSize`
 * independently for Jarvis (`jarvis-echo` / `inapse-pi` or the pinned Jarvis chat).
 */
export function resolveChatPetHeight(cfg, asset = null, isJarvis = false) {
  const jarvisSized = Boolean(isJarvis || ["jarvis-echo", "inapse-pi"].includes(asset?.id));
  const petSize = jarvisSized
    ? (Number(cfg?.jarvisSize) || Number(cfg?.size) || 84)
    : (Number(cfg?.size) || 84);
  if (jarvisSized) return Math.round(clamp(petSize, 44, JARVIS_NATIVE_H, 62));
  return Math.round(clamp(Math.round(petSize * 0.72), 44, 220, 62));
}

/**
 * Computes the vertical perch offset (`y < 0`, relative to the composer top edge `y = 0`)
 * for sitting on top of the latest user message bubble above the agent's reply, or `null`
 * when no user message bubble with a reply below it is available (or the conversation is short
 * enough that the composer perch already sits clear of the reply without headroom above the bubble).
 */
export function resolveDoneUserBubblePerch({
  rows,
  rowHeight,
  viewH = 0,
  top = 0,
  sticky = true,
  hasOlder = false,
  petHeight = 62,
  bottomGap = 20,
  isUserBubble = null,
} = {}) {
  if (!Array.isArray(rows) || rows.length === 0 || !(Number(viewH) > 0)) return null;
  const effViewH = Number(viewH);
  const effTop = Math.max(0, Number(top) || 0);
  const effGap = Math.max(0, Number(bottomGap) || 0);
  const effPetH = Math.max(24, Number(petHeight) || 62);
  if (effViewH + effGap <= effPetH + 16) return null;

  const checkUser = typeof isUserBubble === "function"
    ? isUserBubble
    : (r) => r?.kind === "item" && r.item?.kind === "user";
  const getH = typeof rowHeight === "function"
    ? (r) => Math.max(0, Number(rowHeight(r)) || 0)
    : (r) => Math.max(0, Number(r?.height ?? r?.estH) || 0);

  let userIdx = -1;
  let sawReplyAfter = false;
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (!r) continue;
    if (checkUser(r)) {
      if (sawReplyAfter) userIdx = i;
      break;
    }
    if (r.kind !== "activity") sawReplyAfter = true;
  }
  if (userIdx < 0) return null;

  let total = 0;
  let userOff = 0;
  for (let i = 0; i < rows.length; i++) {
    if (i === userIdx) userOff = total;
    total += getH(rows[i]);
  }
  const bubbleGap = Math.max(0, Number(rows[userIdx]?.gap) || 0);
  const bubbleContentY = userOff + bubbleGap;

  let yInTimeline;
  let contentBottomY;
  if (total <= effViewH && !hasOlder) {
    yInTimeline = bubbleContentY;
    contentBottomY = total;
  } else if (sticky || total <= effViewH) {
    yInTimeline = effViewH - (total - bubbleContentY);
    contentBottomY = effViewH;
  } else {
    yInTimeline = bubbleContentY - effTop;
    contentBottomY = Math.min(effViewH, total - effTop);
  }

  // User scrolled far above the latest user bubble so it lies below the visible timeline viewport.
  if (yInTimeline > effViewH) return null;

  // Short top-pinned conversation where the composer perch does not touch any reply text and
  // there is no headroom above the top-of-pane user bubble: stay clear on the composer.
  const composerHeadY = effViewH + effGap + 6 - effPetH;
  if (yInTimeline < effPetH - 16 && contentBottomY <= composerHeadY - 12) {
    return null;
  }

  const rawY = -(effGap + (effViewH - yInTimeline));
  const minTimelineY = -Math.max(effGap, Math.round(effViewH + effGap - effPetH - 6));
  const y = Math.round(Math.max(minTimelineY, Math.min(-effGap, rawY)));
  return {
    y,
    rowId: rows[userIdx]?.id ?? null,
    bubbleY: Math.round(yInTimeline),
    clampedTop: rawY < minTimelineY,
  };
}

/**
 * Computes a text-safe resting spot for the Chat pet when the agent finishes (`done`),
 * preferring an empty side margin beside the composer (outside the centered text column)
 * so neither the pet nor its "done!" speech bubble covers the summary text.
 * For Jarvis on narrow panes/pop-outs without side margins, jumps up onto the user message
 * bubble above his reply so the reply (and any Recap card) underneath stays unobstructed.
 * Falls back to the far-right composer corner with a low-tucked side bubble on narrow panes.
 */
export function resolveChatDoneSpot({
  paneW = 800,
  colOuterW = 800,
  colPad = 24,
  width = 60,
  partyReserve = 0,
  floorY = 100,
  isEmpty = false,
  currentX = null,
  preferredSide = null,
  isJarvis = false,
  userBubblePerch = null,
} = {}) {
  const effColOuterW = Math.max(160, Number(colOuterW) || 800);
  const effPaneW = Math.max(effColOuterW, Number(paneW) || effColOuterW);
  const effPad = Math.max(0, Math.min(48, Number(colPad) || 0));
  const marginLeft = Math.max(0, Math.round((effPaneW - effColOuterW) / 2));
  const marginRight = Math.max(0, effPaneW - effColOuterW - marginLeft);
  const footprintW = Math.max(20, Number(width) || 60) + Math.max(0, Number(partyReserve) || 0);
  const minPaneX = -marginLeft + 6;
  const maxPaneX = Math.max(minPaneX, Math.round(effColOuterW + marginRight - footprintW - 6));
  const marginGap = 12;
  const minMarginNeeded = footprintW + marginGap + 6;

  const canRight = marginRight >= minMarginNeeded;
  const canLeft = marginLeft >= minMarginNeeded;
  const marginY = isEmpty ? 0 : Math.max(0, Math.round(Number(floorY) || 0));

  if (canRight || canLeft) {
    let useLeft = false;
    if (preferredSide === "left" && canLeft) useLeft = true;
    else if (preferredSide === "right" && canRight) useLeft = false;
    else if (!canRight) useLeft = true;
    else if (canLeft && currentX !== null && Number.isFinite(Number(currentX))) {
      const centerX = Number(currentX) + (Number(width) || 60) * 0.5;
      useLeft = centerX < effColOuterW * 0.35;
    }
    if (useLeft) {
      const x = Math.round(clamp(-footprintW - marginGap, minPaneX, -footprintW - 8, minPaneX));
      return { x, y: marginY, zone: "left-margin" };
    }
    const x = Math.round(clamp(effColOuterW + marginGap, effColOuterW + 8, maxPaneX, maxPaneX));
    return { x, y: marginY, zone: "right-margin" };
  }

  const perchY = Number(userBubblePerch?.y);
  if (isJarvis && !isEmpty && Number.isFinite(perchY) && perchY < 0) {
    const bubbleRightX = effColOuterW - effPad - footprintW - 4;
    const x = Math.round(clamp(bubbleRightX, minPaneX, maxPaneX, maxPaneX));
    return { x, y: Math.round(perchY), zone: "user-bubble" };
  }

  return { x: maxPaneX, y: 0, zone: "right-corner" };
}

class PetDropBody {
  constructor({ x = 0, y = 0, vx = 0, vy = 0, now = Date.now(), gravity = GRAVITY_PX_S2 } = {}) {
    this.x = Number(x) || 0;
    this.y = Number(y) || 0;
    this.vx = Number(vx) || 0;
    this.vy = Number(vy) || 0;
    this.gravity = gravity;
    this.startedAt = Number(now) || 0;
    this.lastAt = this.startedAt;
    this.bounces = 0;
    this.settled = false;
  }

  snapToRest({ minX = -Infinity, maxX = Infinity, minY = -Infinity, maxY = Infinity, resolveFloorY } = {}) {
    this.x = clamp(this.x, minX, maxX, this.x);
    const floorY = typeof resolveFloorY === "function" ? resolveFloorY(this.x, this.y, this.y) : maxY;
    this.y = clamp(floorY, minY, maxY, floorY);
    this.vx = 0;
    this.vy = 0;
    this.settled = true;
    return { x: Math.round(this.x), y: Math.round(this.y), settled: true, airborne: false, nextDelayMs: null };
  }

  step(now, { minX = -Infinity, maxX = Infinity, minY = -Infinity, maxY = Infinity, resolveFloorY } = {}) {
    const ts = Number(now) || this.lastAt;
    if (this.settled) {
      return { x: Math.round(this.x), y: Math.round(this.y), settled: true, airborne: false, nextDelayMs: null };
    }
    if (ts - this.startedAt >= 2200) {
      return this.snapToRest({ minX, maxX, minY, maxY, resolveFloorY });
    }
    const rawDt = Math.max(0, (ts - this.lastAt) / 1000);
    this.lastAt = ts;
    const totalDt = Math.min(0.08, rawDt);
    const steps = totalDt <= 0 ? 0 : Math.max(1, Math.ceil(totalDt / 0.016));
    const h = steps > 0 ? totalDt / steps : 0;

    for (let i = 0; i < steps && !this.settled; i++) {
      const prevY = this.y;
      this.x += this.vx * h;
      this.vx *= Math.pow(0.08, h);
      if (this.x < minX) {
        this.x = minX;
        this.vx = Math.abs(this.vx) > 20 ? -this.vx * 0.35 : 0;
      } else if (this.x > maxX) {
        this.x = maxX;
        this.vx = Math.abs(this.vx) > 20 ? -this.vx * 0.35 : 0;
      }
      if (Math.abs(this.vx) < 12) this.vx = 0;

      this.vy = Math.min(1800, this.vy + this.gravity * h);
      this.y += this.vy * h;
      if (this.y < minY) {
        this.y = minY;
        if (this.vy < 0) this.vy = -this.vy * 0.25;
      }
      const floorRaw = typeof resolveFloorY === "function" ? resolveFloorY(this.x, this.y, prevY) : maxY;
      const floorY = clamp(floorRaw, minY, maxY, maxY);
      if (this.vy >= 0 && this.y >= floorY) {
        this.y = floorY;
        const rebound = Math.min(320, Math.abs(this.vy) * 0.24);
        if (rebound >= 55 && this.bounces < 2) {
          this.vy = -rebound;
          this.vx *= 0.45;
          this.bounces += 1;
        } else if (Math.abs(this.vx) < 28) {
          this.vx = 0;
          this.vy = 0;
          this.settled = true;
        } else {
          this.vy = 0;
          this.vx *= Math.pow(0.0005, h);
        }
      }
    }

    const curFloor = typeof resolveFloorY === "function" ? resolveFloorY(this.x, this.y, this.y) : maxY;
    const altitude = Math.max(0, curFloor - this.y);
    return {
      x: Math.round(this.x),
      y: Math.round(this.y),
      settled: this.settled,
      airborne: !this.settled && altitude > 8,
      nextDelayMs: this.settled ? null : 16,
    };
  }
}

function isLeftDragReleased(e) {
  if (!e || typeof e !== "object") return false;
  if ("pressed_button" in e) return e.pressed_button !== "left";
  if (e.modifiers && typeof e.modifiers === "object") return e.pressed_button !== "left";
  return false;
}

function sanitizeSpotKey(raw) {
  const s = String(raw ?? "").trim();
  if (!s || s.length > 128 || FORBIDDEN_SPOT_KEYS.has(s)) return "";
  return s;
}

function readSavedChatSpot(rawKey) {
  const spotKey = sanitizeSpotKey(rawKey);
  if (!spotKey || typeof herdr.shared !== "function") return null;
  const map = herdr.shared(PET_CHAT_SPOTS_SHARED);
  if (!map || typeof map !== "object" || Array.isArray(map) || !Object.prototype.hasOwnProperty.call(map, spotKey)) {
    return null;
  }
  const raw = map[spotKey];
  if (!raw || typeof raw !== "object") return null;
  const x = Number(raw.x);
  const y = Number(raw.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const perch = savedPerch(raw.on);
  return { x: Math.round(clamp(x, -4000, 8000, 0)), y: Math.round(clamp(y, -4000, 4000, 0)), ...(perch ? { on: perch } : {}) };
}

const shortText = (v, max) => (typeof v === "string" && v && v.length <= max ? v : null);

/** The box a chat's pet was given, as it's saved: a row's own box with its place in the row, the composer or a margin. */
function savedPerch(raw) {
  if (!raw || typeof raw !== "object") return null;
  const x = Math.round(clamp(raw.x, -4000, 8000, 0));
  if (raw.box === LEFT_MARGIN_BOX || raw.box === RIGHT_MARGIN_BOX || raw.box === COMPOSER_BOX) return { box: raw.box, x };
  const row = shortText(raw.row, 200), box = shortText(raw.box, 240);
  if (!row || !box || !(Number(raw.iw) >= 8)) return null;
  return {
    row, box, x, label: shortText(raw.label, 60) ?? "",
    ix: clamp(raw.ix, -2000, 8000, 0), iy: clamp(raw.iy, -2000, 20_000, 0), iw: clamp(raw.iw, 8, 8000, 60),
  };
}

function writeSavedChatSpot(rawKey, pos) {
  const spotKey = sanitizeSpotKey(rawKey);
  if (!spotKey || isChecking() || typeof herdr.setShared !== "function") return;
  try {
    const cur = typeof herdr.shared === "function" ? herdr.shared(PET_CHAT_SPOTS_SHARED) : null;
    const entries = cur && typeof cur === "object" && !Array.isArray(cur)
      ? Object.entries(cur).filter(([k, v]) => {
        const cleanK = sanitizeSpotKey(k);
        return Boolean(cleanK) && cleanK !== spotKey && v && typeof v === "object"
          && Number.isFinite(Number(v.x)) && Number.isFinite(Number(v.y));
      })
      : [];
    const adding = Boolean(pos && Number.isFinite(Number(pos.x)) && Number.isFinite(Number(pos.y)));
    const cap = adding ? MAX_SAVED_SPOTS - 1 : MAX_SAVED_SPOTS;
    if (entries.length > cap) {
      entries.sort((a, b) => (Number(a[1]?.at) || 0) - (Number(b[1]?.at) || 0));
      entries.splice(0, entries.length - cap);
    }
    const next = {};
    for (const [k, v] of entries) {
      next[k] = {
        x: Math.round(clamp(v.x, -4000, 8000, 0)),
        y: Math.round(clamp(v.y, -4000, 4000, 0)),
        at: Number.isFinite(Number(v.at)) ? Number(v.at) : 0,
        ...(savedPerch(v.on) ? { on: savedPerch(v.on) } : {}),
      };
    }
    if (adding) {
      next[spotKey] = {
        x: Math.round(clamp(pos.x, -4000, 8000, 0)),
        y: Math.round(clamp(pos.y, -4000, 4000, 0)),
        at: Date.now(),
        ...(savedPerch(pos.on) ? { on: savedPerch(pos.on) } : {}),
      };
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
  if (s === "omp" || s.includes("oh-my-pi")) return "pi";
  if (s === "pi" || s.startsWith("pi ")) return "pi";
  return null;
}

function durMs(rowKey, frameIdx, speed) {
  const row = ROWS[rowKey] ?? ROWS.idle;
  const idx = ((frameIdx % row.durations.length) + row.durations.length) % row.durations.length;
  return Math.max(35, Math.round(row.durations[idx] / clamp(speed, 0.25, 4, 1)));
}

/** Resolves the crew pet for this chat tab (or a distinct companion pet for a swarm/sub-agent worker). `jarvis`: the
 *  pinned Jarvis chat, which always has his own pet, over the crew and over random pets. */
export function resolveChatPetAsset(cfg, { providerId = null, chatKey = null, slotIndex = 0, excludeId = null, jarvis = false } = {}) {
  if (!cfg || typeof cfg !== "object") return null;
  if (jarvis && !(slotIndex > 0) && cfg.jarvisPet?.ready && cfg.jarvisPet.cacheBase) return cfg.jarvisPet;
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

/** Maps a vector `(dx, dy)` to a Codex V2 16-direction clockwise gaze frame index (`0..15`, 0 = up). */
function gazeDirFromVector(dx, dy) {
  const x = Number(dx) || 0;
  const y = Number(dy) || 0;
  let deg = (Math.atan2(x, -y) * 180) / Math.PI;
  if (deg < 0) deg += 360;
  return Math.floor(((deg + 11.25) % 360) / 22.5) % 16;
}

/** Reads the highest-priority active same-tab HC comm link touching `paneId` from `shared("herdr.pane.comm")`. */
export function readPaneCommForPane(paneId, now = Date.now(), rawOverride = undefined) {
  if (!paneId) return null;
  const raw = rawOverride !== undefined
    ? rawOverride
    : (typeof herdr.shared === "function" ? herdr.shared(PANE_COMM_SHARED) : null);
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.edges) || !raw.edges.length) return null;
  const snapAt = Number(raw.at) || 0;
  if (snapAt > 0 && now - snapAt > COMM_SNAP_TTL_MS) return null;
  for (const e of raw.edges) {
    if (!e || typeof e !== "object") continue;
    if (e.state !== "active" && e.state !== "blocked") continue;
    const isSender = e.fromPane === paneId;
    const isReceiver = e.toPane === paneId;
    if (!isSender && !isReceiver) continue;
    const at = Number(e.at) || 0;
    const selfX = isSender ? Number(e.fromX) : Number(e.toX);
    const selfY = isSender ? Number(e.fromY) : Number(e.toY);
    const peerX = isSender ? Number(e.toX) : Number(e.fromX);
    const peerY = isSender ? Number(e.toY) : Number(e.fromY);
    const dx = Number.isFinite(peerX - selfX) ? peerX - selfX : 0;
    const dy = Number.isFinite(peerY - selfY) ? peerY - selfY : 0;
    const rawGaze = isSender ? e.fromGaze : e.toGaze;
    const gazeIndex = Number.isInteger(rawGaze) && rawGaze >= 0 && rawGaze < 16
      ? rawGaze
      : (Math.hypot(dx, dy) >= 12 ? gazeDirFromVector(dx, dy) : null);
    const rawPeerLabel = String(isSender ? (e.toLabel ?? "") : (e.fromLabel ?? "")).trim();
    const peerLabel = rawPeerLabel.length > 12 ? `${rawPeerLabel.slice(0, 11)}…` : (rawPeerLabel || "peer");
    const kind = typeof e.kind === "string" ? e.kind : "send";
    const isBurst = kind === "send" && at > 0 && now - at <= COMM_BURST_MS;
    return {
      key: e.key ?? "",
      isSender,
      peerLabel,
      kind,
      state: e.state,
      bidirectional: Boolean(e.bidirectional),
      at,
      isBurst,
      gazeIndex,
      dx,
      dy,
    };
  }
  return null;
}

/** Sanitizes a Team Chat message body into a concise comic-bubble preview (kept strictly in memory). */
export function formatTeamPreviewText(raw, maxChars = 64) {
  let s = String(raw ?? "").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u200b-\u200d\ufeff]/g, "");
  if (!s.trim()) return "";
  const hadFence = /```/.test(s);
  s = s
    .replace(/```[a-zA-Z0-9_+-]*\r?\n?/g, " ")
    .replace(/```/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt) => (String(alt || "").trim() ? `[${String(alt).trim()}]` : "[image]"))
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/(^|\s)\*([^*\n]+)\*(?=\s|[.,!?;:]|$)/g, "$1$2")
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+)/, "").trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) return hadFence ? "[code]" : "";
  const limit = Math.max(16, Math.round(Number(maxChars) || 64));
  if (s.length <= limit) return s;
  let cut = s.slice(0, limit - 1);
  const lastSpace = cut.lastIndexOf(" ");
  if (lastSpace >= Math.floor(limit * 0.55)) cut = cut.slice(0, lastSpace);
  cut = cut.replace(/[,;:\-\s]+$/, "");
  return `${cut || s.slice(0, limit - 1).trim()}…`;
}

function friendlyTeamName(raw, machine = "") {
  const cleanMachine = String(machine ?? "").trim();
  const titled = cleanMachine ? cleanMachine.charAt(0).toUpperCase() + cleanMachine.slice(1) : "Teammate";
  const cleaned = String(raw ?? "").trim();
  if (!cleaned || GENERIC_DISPLAY_NAMES.has(cleaned.toLowerCase())) return titled;
  return cleaned;
}

function findLayoutNode(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const ch of node.children ?? []) {
    const hit = findLayoutNode(ch, id);
    if (hit) return hit;
  }
  return null;
}

function showsTeamPanelContent(content) {
  for (let cur = content; cur && typeof cur === "object"; cur = cur.props?.replaces) {
    if (cur.mod === "inapse-spaces" && cur.props?.view === "team-panel") return true;
  }
  return false;
}

function findTeamPanelNode(node) {
  if (!node || typeof node !== "object") return null;
  if (showsTeamPanelContent(node.content)) return node;
  for (const ch of node.children ?? []) {
    const hit = findTeamPanelNode(ch);
    if (hit) return hit;
  }
  return null;
}

function isDockedTeamPanelVisible(layoutOverride = undefined) {
  const tree = layoutOverride !== undefined
    ? layoutOverride
    : (typeof herdr.layout === "function" ? herdr.layout() : null);
  if (!tree || typeof tree !== "object") return false;
  const panel = findLayoutNode(tree, "panel");
  const body = findLayoutNode(tree, "panel-body");
  const inPanel = body ? findTeamPanelNode(body) : null;
  if (inPanel) return Boolean(panel && !panel.hidden && body.active === inPanel.id);
  const standalone = findTeamPanelNode(tree);
  return Boolean(standalone && !standalone.hidden);
}

/** Deterministic pointer-only change signature for `inapse-spaces.teamRoomSummary`, or null when caught up. */
export function teamSummarySignature(summary) {
  if (!summary || typeof summary !== "object") return null;
  const alerts = Math.max(0, Number(summary.pendingAlerts || 0));
  const attn = Math.max(0, Number(summary.totalAttention || summary.totalMentions || 0));
  const unread = Math.max(0, Number(summary.totalUnread || 0));
  if (alerts <= 0 && attn <= 0 && unread <= 0) return null;
  return [
    alerts,
    attn,
    unread,
    Math.max(0, Number(summary.openAsks || 0)),
    String(summary.topChannelId || ""),
    Number(summary.topLastSeq || 0),
    Number(summary.topUpdatedAt || 0),
    Number(summary.topAlertSeq || 0),
    String(summary.topSender || ""),
  ].join(":");
}

/** Stable pointer-only identity of the top Team Chat item shown on pets (ignores volatile daemon `rev`). */
export function teamPreviewKey(summary) {
  if (!summary || typeof summary !== "object") return null;
  const alerts = Math.max(0, Number(summary.pendingAlerts || 0));
  const attn = Math.max(0, Number(summary.totalAttention || summary.totalMentions || 0));
  const unread = Math.max(0, Number(summary.totalUnread || 0));
  if (alerts <= 0 && attn <= 0 && unread <= 0) return null;
  const ch = String(summary.topChannelId || "");
  if (alerts > 0) {
    return `alert:${ch}:${Number(summary.topAlertSeq || 0)}:${Number(summary.topLastSeq || 0)}:${Number(summary.topUpdatedAt || 0)}`;
  }
  return `msg:${ch}:${Number(summary.topLastSeq || 0)}:${Number(summary.topUpdatedAt || 0)}:${Math.max(0, Number(summary.openAsks || 0))}:${String(summary.topSender || "")}`;
}

function teamPreviewDurationMs({ alerts = 0, attention = 0 } = {}) {
  if (Number(alerts) > 0) return TEAM_ALERT_DURATION_MS;
  if (Number(attention) > 0) return TEAM_ATTENTION_DURATION_MS;
  return TEAM_PREVIEW_DURATION_MS;
}

function normalizeTeamPreviewSeen(raw) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) && raw.items && typeof raw.items === "object" && !Array.isArray(raw.items)
    ? raw.items
    : {};
  const entries = [];
  for (const [k, v] of Object.entries(src)) {
    if (!k || k.length > 240 || FORBIDDEN_SPOT_KEYS.has(k)) continue;
    if (!v || typeof v !== "object" || Array.isArray(v)) continue;
    const shownAt = Number(v.shownAt);
    const until = Number(v.until);
    if (!Number.isFinite(shownAt) || !Number.isFinite(until) || shownAt <= 0 || until <= 0) continue;
    entries.push([k, { shownAt: Math.round(shownAt), until: Math.round(until) }]);
  }
  if (entries.length > MAX_TEAM_SEEN_ENTRIES) {
    entries.sort((a, b) => a[1].shownAt - b[1].shownAt);
    entries.splice(0, entries.length - MAX_TEAM_SEEN_ENTRIES);
  }
  const items = {};
  for (const [k, v] of entries) items[k] = v;
  return { version: 1, items };
}

function mergeTeamPreviewSeen(a, b) {
  const na = normalizeTeamPreviewSeen(a).items;
  const nb = normalizeTeamPreviewSeen(b).items;
  const merged = { ...na };
  for (const [k, v] of Object.entries(nb)) {
    if (Object.prototype.hasOwnProperty.call(merged, k)) {
      merged[k] = {
        shownAt: Math.min(merged[k].shownAt, v.shownAt),
        until: Math.min(merged[k].until, v.until),
      };
    } else {
      merged[k] = v;
    }
  }
  return normalizeTeamPreviewSeen({ version: 1, items: merged });
}

function resolveChatTeamPreviewWindow(
  host,
  summary,
  { alerts = 0, attention = 0, unread = 0, now = Date.now(), canStart = true } = {},
) {
  const key = teamPreviewKey(summary);
  const hasAny = Number(alerts) > 0 || Number(attention) > 0 || Number(unread) > 0;
  if (!key || !hasAny) {
    return { key: null, active: false, fresh: false, shownAt: 0, until: 0, remainingMs: null };
  }
  let sharedSeen = null;
  try {
    sharedSeen = typeof herdr.shared === "function" ? herdr.shared(PET_TEAM_SEEN_SHARED) : null;
  } catch {}
  const combined = mergeTeamPreviewSeen(sharedSeen, host?._teamSeen);
  const items = combined.items;
  const ts = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const durationMs = teamPreviewDurationMs({ alerts, attention });
  const existing = Object.prototype.hasOwnProperty.call(items, key) ? items[key] : null;
  if (existing) {
    if (host && sharedSeen && typeof sharedSeen === "object") host._teamSeen = combined;
    const effUntil = existing.until > ts + durationMs + 5_000 ? ts + durationMs : existing.until;
    const effShownAt = existing.shownAt > ts ? ts : existing.shownAt;
    if (ts < effUntil) {
      return {
        key,
        active: true,
        fresh: false,
        shownAt: effShownAt,
        until: effUntil,
        remainingMs: Math.max(1, effUntil - ts),
      };
    }
    return { key, active: false, fresh: false, shownAt: effShownAt, until: effUntil, remainingMs: null };
  }
  const updatedAt = Number(summary?.topUpdatedAt || 0);
  if (updatedAt >= 1_000_000_000_000 && ts - updatedAt > TEAM_PREVIEW_STALE_AGE_MS) {
    return { key, active: false, fresh: false, shownAt: 0, until: 0, remainingMs: null };
  }
  if (!canStart) {
    return { key, active: false, fresh: false, shownAt: 0, until: 0, remainingMs: null };
  }
  const shownAt = Math.round(ts);
  const until = shownAt + durationMs;
  const nextSeen = normalizeTeamPreviewSeen({
    version: 1,
    items: { ...items, [key]: { shownAt, until } },
  });
  if (host) host._teamSeen = nextSeen;
  if (!isChecking() && typeof herdr.setShared === "function") {
    try { herdr.setShared(PET_TEAM_SEEN_SHARED, nextSeen); } catch {}
  }
  return { key, active: true, fresh: true, shownAt, until, remainingMs: durationMs };
}

/** Extracts the highest-priority unread Team Chat message preview from `agentctl team-room status --json` (RAM only). */
export function extractTeamPreviewFromStatus(status) {
  if (!status || typeof status !== "object") return null;
  const channels = Array.isArray(status.channels) ? status.channels : [];
  const alerts = Array.isArray(status.pendingAlerts) ? status.pendingAlerts.filter(Boolean) : [];
  const asks = Array.isArray(status.openAsks) ? status.openAsks.filter(Boolean) : [];
  const totalUnread = Number(status.totalUnread || 0);
  const totalAttention = Number(status.totalAttention || status.totalMentions || 0);
  if (alerts.length === 0 && totalAttention <= 0 && totalUnread <= 0) return null;

  const alertChIds = new Set(alerts.map((a) => a?.channelId).filter(Boolean));
  const candidates = channels.filter(
    (c) => c && (alertChIds.has(c.id) || Number(c.attentionCount || 0) > 0 || (c.notifyLevel !== "none" && c.notifyLevel !== "mentions" && Number(c.unread || 0) > 0)),
  );
  candidates.sort((a, b) => {
    const aAlert = alertChIds.has(a.id) ? 1 : 0;
    const bAlert = alertChIds.has(b.id) ? 1 : 0;
    if (aAlert !== bAlert) return bAlert - aAlert;
    const aAttn = Number(a.attentionCount || 0);
    const bAttn = Number(b.attentionCount || 0);
    if ((aAttn > 0) !== (bAttn > 0)) return bAttn > 0 ? 1 : -1;
    if (aAttn !== bAttn) return bAttn - aAttn;
    return Number(b.updatedAt || 0) - Number(a.updatedAt || 0);
  });
  const topCh = candidates[0] ?? null;
  const ownMachine = String(status.machine || "");
  const peers = Array.isArray(status.peers) ? status.peers : [];
  const labelForChannel = (ch) => {
    if (!ch) return "";
    if (ch.kind === "dm") {
      const other = Array.isArray(ch.dmMembers) ? ch.dmMembers.find((m) => m && m !== ownMachine) : null;
      const peer = other ? peers.find((p) => p?.machine === other) : null;
      return peer?.displayName
        || (ch.lastAuthor && ch.lastAuthor !== status.displayName ? ch.lastAuthor : null)
        || (other ? friendlyTeamName("", other) : (ch.name || "DM"));
    }
    return `#${ch.name || ch.id}`;
  };
  const topSender = topCh ? (String(topCh.lastAuthor || "").trim() || (topCh.kind === "dm" ? labelForChannel(topCh) : "")) : "";
  const liveSig = teamSummarySignature({
    rev: Number(status.rev || 0),
    pendingAlerts: alerts.length,
    totalAttention,
    totalUnread,
    openAsks: asks.length,
    topChannelId: topCh?.id ?? null,
    topLastSeq: Number(topCh?.lastSeq || 0),
    topUpdatedAt: Number(topCh?.updatedAt || 0),
    topAlertSeq: alerts[0] ? Number(alerts[0].seq || 0) : 0,
    topSender,
  });

  if (alerts.length > 0) {
    const a = alerts[0];
    const sender = friendlyTeamName(a.authorName, a.senderMachine || "");
    const chKind = a.channelKind === "dm" ? "dm" : "channel";
    const chLabel = chKind === "dm" ? sender : `#${a.channelName || a.channelId || "general"}`;
    const meetTitle = a.meet?.title ? `Google Meet: ${a.meet.title}` : (a.meet ? "Google Meet invite" : "");
    const body = String(a.text ?? "").trim();
    const attachCount = Number(a.attachmentsCount || 0);
    const attachFallback = attachCount > 0 ? (attachCount === 1 ? "[file attachment]" : `[${attachCount} files]`) : "";
    return {
      sig: liveSig,
      channelId: a.channelId || topCh?.id || null,
      channelLabel: chLabel,
      channelKind: chKind,
      sender,
      text: meetTitle || body || attachFallback,
      kind: "alert",
    };
  }

  if (!topCh) {
    if (asks.length > 0) {
      const ask = asks[0];
      return {
        sig: liveSig,
        channelId: ask.channelId || null,
        channelLabel: `#${ask.channelName || ask.channelId || "general"}`,
        channelKind: "channel",
        sender: String(ask.fromLabel || "").trim() || "Agent",
        text: String(ask.text ?? "").trim(),
        kind: "ask",
      };
    }
    return null;
  }

  const chLabel = labelForChannel(topCh);
  const ask = asks.find((a) => a?.channelId === topCh.id) ?? null;
  const hasUnread = Number(topCh.unread || 0) > 0 || Number(topCh.unreadMentions || 0) > 0;
  const previewText = hasUnread
    ? String(topCh.lastPreview ?? "").trim() || String(ask?.text ?? "").trim()
    : String(ask?.text ?? "").trim() || String(topCh.lastPreview ?? "").trim();
  const sender = hasUnread
    ? String(topSender || ask?.fromLabel || "").trim()
    : String(ask?.fromLabel || topSender || "").trim();
  const kind = topCh.kind === "dm"
    ? "dm"
    : !hasUnread && ask
      ? "ask"
      : Number(topCh.unreadMentions || 0) > 0
        ? "mention"
        : "channel";
  return {
    sig: liveSig,
    channelId: topCh.id,
    channelLabel: chLabel,
    channelKind: topCh.kind === "dm" ? "dm" : "channel",
    sender,
    text: previewText,
    kind,
  };
}

let memTeamPreview = null;
let memTeamPreviewInFlight = null;
let memTeamRetrySig = null;
let memTeamRetryAt = 0;

export function resetTeamPreviewCacheForTests() {
  memTeamPreview = null;
  memTeamPreviewInFlight = null;
  memTeamRetrySig = null;
  memTeamRetryAt = 0;
}

async function fetchLocalTeamStatus(fetchOverride = null) {
  if (typeof fetchOverride === "function") return await fetchOverride();
  if (typeof herdr.exec !== "function") return null;
  try {
    const res = await herdr.exec("/bin/sh", ["-c", READ_TEAM_STATUS_SCRIPT], { timeout: 6000 });
    if (!res || res.code !== 0 || !res.stdout?.trim()) return null;
    const parsed = JSON.parse(res.stdout);
    if (!parsed || parsed.ok === false || !parsed.status) return null;
    return parsed.status;
  } catch {
    return null;
  }
}

function resolveChatTeamPreview(summary, { cx = null, isClosed = null, now = Date.now(), fetchTeamStatus = null, clearCache = true } = {}) {
  const sig = teamSummarySignature(summary);
  if (!sig) {
    if (clearCache) {
      memTeamPreview = null;
      memTeamRetrySig = null;
      memTeamRetryAt = 0;
    }
    return { sig: null, preview: null };
  }
  if (memTeamPreview && (memTeamPreview.sig === sig || memTeamPreview.requestedSig === sig)) {
    return { sig, preview: memTeamPreview };
  }
  const retryReady = memTeamRetrySig !== sig || (now - memTeamRetryAt >= 5_000);
  if (!isChecking() && retryReady && typeof cx?.spawn === "function") {
    const canExec = typeof fetchTeamStatus === "function" || typeof herdr.exec === "function";
    if (canExec) {
      let promise;
      if (memTeamPreviewInFlight && memTeamPreviewInFlight.sig === sig && !fetchTeamStatus) {
        promise = memTeamPreviewInFlight.promise;
      } else {
        const wantedSig = sig;
        promise = (async () => {
          const st = await fetchLocalTeamStatus(fetchTeamStatus);
          const extracted = st ? extractTeamPreviewFromStatus(st) : null;
          if (extracted) {
            memTeamPreview = { ...extracted, sig: extracted.sig || wantedSig, requestedSig: wantedSig, at: Date.now() };
            memTeamRetrySig = null;
            return memTeamPreview;
          }
          memTeamRetrySig = wantedSig;
          memTeamRetryAt = Date.now();
          return null;
        })();
        if (!fetchTeamStatus) {
          memTeamPreviewInFlight = { sig: wantedSig, promise };
          promise.finally(() => {
            if (memTeamPreviewInFlight?.promise === promise) memTeamPreviewInFlight = null;
          });
        }
      }
      cx.spawn(async (spawnCx) => {
        try { await promise; } catch {}
        if (!isClosed?.()) (spawnCx ?? cx)?.notify?.();
      });
    }
  }
  const usable = memTeamPreview
    && (!summary?.topChannelId || memTeamPreview.channelId === summary.topChannelId)
    ? memTeamPreview
    : null;
  return { sig, preview: usable };
}

/** Derives a compact cartoon speech or thinking bubble (or Team Chat message preview) for the chat pet. */
export function deriveChatBubble({
  state,
  tool,
  hasRunAsk = false,
  poked = false,
  pokeCount = 0,
  paneComm = null,
  teamAttention = 0,
  teamAlerts = 0,
  teamUnread = 0,
  teamSender = "",
  teamChannelKind = null,
  teamChannelLabel = "",
  teamPreview = "",
} = {}) {
  if (poked) return { text: POKE_QUIPS[Math.abs(pokeCount) % POKE_QUIPS.length], tone: "accent", kind: "speech" };
  const cleanTeamWho = (() => {
    const raw = String(teamSender ?? "").trim();
    if (!raw) return "";
    return raw.length > 12 ? `${raw.slice(0, 11)}…` : raw;
  })();
  const cleanTeamChannel = (() => {
    const raw = String(teamChannelLabel ?? "").trim();
    if (!raw) return "";
    return raw.length > 16 ? `${raw.slice(0, 15)}…` : raw;
  })();
  const cleanTeamPreview = formatTeamPreviewText(teamPreview, 64);
  const alertN = Math.max(0, Number(teamAlerts) || 0);
  const attnN = Math.max(0, Number(teamAttention) || 0);
  const unreadN = Math.max(0, Number(teamUnread) || 0);
  if (alertN > 0) {
    return {
      text: cleanTeamWho ? `${cleanTeamWho} · alert!` : "team alert!",
      ...(cleanTeamPreview ? { preview: cleanTeamPreview } : {}),
      tone: "blocked",
      kind: "speech",
    };
  }
  if (state === "blocked") return { text: hasRunAsk ? "run this?" : "need you!", tone: "blocked", kind: "speech" };
  if (state === "failed") return { text: "uh oh!", tone: "failed", kind: "speech" };
  if (attnN > 0) {
    if (cleanTeamPreview) {
      let header;
      if (teamChannelKind === "dm") {
        header = cleanTeamWho ? `${cleanTeamWho} · DM` : "Team DM";
      } else if (cleanTeamWho && cleanTeamChannel && cleanTeamChannel.toLowerCase() !== cleanTeamWho.toLowerCase()) {
        header = `${cleanTeamWho} · ${cleanTeamChannel}`;
      } else if (cleanTeamWho) {
        header = `${cleanTeamWho} · ping!`;
      } else if (cleanTeamChannel) {
        header = cleanTeamChannel;
      } else {
        header = attnN === 1 ? "Team ping" : `Team · ${attnN}`;
      }
      return { text: header, preview: cleanTeamPreview, tone: "blocked", kind: "speech" };
    }
    const label = cleanTeamWho
      ? `${cleanTeamWho} · ${teamChannelKind === "dm" ? "DM!" : "ping!"}`
      : attnN === 1
        ? "team DM!"
        : `team · ${attnN}!`;
    return { text: label, tone: "blocked", kind: "speech" };
  }
  if (unreadN > 0) {
    let header;
    if (teamChannelKind === "dm") {
      header = cleanTeamWho ? `${cleanTeamWho} · DM` : "Team DM";
    } else if (cleanTeamWho && cleanTeamChannel && cleanTeamChannel.toLowerCase() !== cleanTeamWho.toLowerCase()) {
      header = `${cleanTeamWho} · ${cleanTeamChannel}`;
    } else if (cleanTeamWho) {
      header = `${cleanTeamWho} · team`;
    } else if (cleanTeamChannel) {
      header = unreadN > 1 ? `${cleanTeamChannel} · ${unreadN}` : cleanTeamChannel;
    } else {
      header = unreadN === 1 ? "Team chat" : `Team · ${unreadN}`;
    }
    return {
      text: header,
      ...(cleanTeamPreview ? { preview: cleanTeamPreview } : {}),
      tone: "team",
      kind: "speech",
    };
  }
  if (paneComm?.isBurst && !(state === "working" && tool)) {
    return {
      text: paneComm.isSender ? `→ ${paneComm.peerLabel}!` : `from ${paneComm.peerLabel}!`,
      tone: "accent",
      kind: "speech",
    };
  }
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
  if (paneComm?.kind === "wait" && paneComm.isSender) {
    return { text: `waiting on ${paneComm.peerLabel}…`, tone: "working", kind: "thought" };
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
    this.falling = false;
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
        if (!this.falling) this._enter(this._steady(now), now);
      }
      return;
    }
    this.falling = false;
    this.walkingDir = dir;
    this._enter(dir === "left" ? "running-left" : "running-right", now);
  }

  setFalling(active, now) {
    const on = Boolean(active);
    if (on) {
      this.walkingDir = null;
      if (!this.falling) {
        this.falling = true;
        this._enter("jumping", now);
      }
      return;
    }
    if (!this.falling) return;
    this.falling = false;
    if (!this.walkingDir) this._enter(this._steady(now), now);
  }

  poke(now) {
    this.walkingDir = null;
    this.falling = false;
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
    if (this.walkingDir || this.falling) return;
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

  /** `pace`: how much faster a big pet walks, so its feet don't slide. */
  step({ state, busyTool, now, pace = 1 }) {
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
      const speedPx = (state === "blocked" ? 135 : state === "working" ? 56 : 38) * pace;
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
      return { x: Math.round(this.x), walking: this.walking, dir: this.dir, nextMoveMs: this.walking ? 80 : null };
    }

    this.lastStepAt = now;
    if ((state === "working" && !busyTool) || state === "idle") {
      if (now >= this.nextWalkAt) {
        const jump = (0.22 + this._rand() * 0.42) * span;
        const goRight = this.x - this.minX < span * 0.3 ? true : this.maxX - this.x < span * 0.3 ? false : this._rand() >= 0.5;
        this._walkTo(goRight ? this.x + jump : this.x - jump, now);
        if (this.walking) return { x: Math.round(this.x), walking: true, dir: this.dir, nextMoveMs: 80 };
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
    case "team":
      return { paper: "#eef6ff", ink: "#1d4ed8", text: "#162447" };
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

function estimateBubbleDims(bubble, scale = 1, { tail = "bottom" } = {}) {
  if (!bubble?.text) return { width: 0, height: 0 };
  const s = clamp(scale, 0.8, 3.5, 1.0);
  const txt = String(bubble.text);
  const kind = bubble.kind === "thought" || bubble.kind === "speech"
    ? bubble.kind
    : (txt.endsWith("…") || txt.endsWith("...") ? "thought" : "speech");
  const fs = Math.max(9.5, Math.round(10.5 * s * 10) / 10);
  const borderW = Math.max(2, Math.round(2.5 * s));
  const shX = Math.max(2, Math.round(2.5 * s));
  const shY = Math.max(3, Math.round(3.5 * s));
  const estTextW = estimateTextWidth(txt, fs);
  const sideMode = tail === "left" || tail === "right";

  if (kind === "thought") {
    const cloudH = Math.max(48, Math.round(54 * s));
    const capW = Math.round((cloudH * 66) / 120);
    const midW = Math.round((cloudH * 74) / 120);
    const usableCaps = Math.round(capW * 1.08);
    const midCount = Math.max(1, Math.min(8, Math.ceil(Math.max(1, estTextW + Math.round(14 * s) - usableCaps) / midW)));
    const cloudW = capW * 2 + midW * midCount;
    const d1 = Math.max(10, Math.round(12.5 * s));
    const d2 = Math.max(7, Math.round(8.5 * s));
    const d3 = Math.max(5, Math.round(5.8 * s));
    const dotGap = Math.max(2, Math.round(3.2 * s));
    if (sideMode) {
      const sidePad = d1 + dotGap + d2 + dotGap + d3 + dotGap + Math.max(2, Math.round(2 * s));
      return { width: cloudW + shX + sidePad, height: cloudH + shY };
    }
    const tailDrop = d1 + dotGap + d2 + dotGap + d3 + Math.max(3, Math.round(3 * s));
    return { width: cloudW + shX, height: cloudH + shY + tailDrop };
  }

  const px = Math.max(12, Math.round(15 * s));
  const previewTxt = typeof bubble.preview === "string" ? bubble.preview.trim() : "";
  const metaFs = Math.max(8.5, Math.round(9.2 * s * 10) / 10);
  const maxPreviewW = Math.max(150, Math.round(215 * s));
  const previewLineHNum = Math.max(12, Math.round(fs * 1.28));
  const metaLineHNum = Math.max(11, Math.round(metaFs * 1.25));
  const bodyPadY = Math.max(5, Math.round(6.5 * s));
  const bodyGap = Math.max(2, Math.round(2.5 * s));
  const rawPreviewW = previewTxt ? estimateTextWidth(previewTxt, fs) : 0;
  const previewLines = previewTxt ? Math.max(1, Math.min(3, Math.ceil(rawPreviewW / Math.max(1, maxPreviewW)))) : 0;
  const estContentW = previewTxt
    ? Math.max(estimateTextWidth(txt, metaFs), Math.min(maxPreviewW, rawPreviewW))
    : estTextW;
  const bodyH = previewTxt
    ? Math.max(Math.max(24, Math.round(28 * s)), bodyPadY * 2 + metaLineHNum + bodyGap + previewLines * previewLineHNum)
    : Math.max(24, Math.round(28 * s));
  const rad = sideMode ? Math.max(8, Math.round(9.5 * s)) : Math.max(12, Math.round(14.5 * s));
  if (sideMode) {
    const tailH = Math.max(15, Math.round(17.5 * s));
    const tailW = Math.round((tailH * 20) / 26);
    const overlap = Math.max(borderW + 2, Math.round(tailW * 0.21 + borderW / 2));
    const tailPad = Math.max(6, tailW - overlap);
    const estBodyW = estContentW + px * 2;
    return { width: estBodyW + tailPad + borderW * 2 + shX, height: bodyH + borderW * 2 + shY };
  }
  const tailH = Math.max(15, Math.round(18 * s));
  const tailW = Math.round((tailH * 28) / 20);
  const overlap = Math.max(borderW + 2, Math.round(tailH * 0.175 + borderW / 2));
  const tailDrop = Math.max(8, tailH - overlap);
  const stemBaseW = Math.ceil((18.8 / 28) * tailW);
  const minOuterW = rad * 2 + stemBaseW + 6;
  const minBodyW = Math.max(0, minOuterW - borderW * 2);
  const estBodyW = Math.max(minBodyW, estContentW + px * 2);
  return { width: estBodyW + borderW * 2 + shX, height: bodyH + borderW * 2 + tailDrop + shY };
}

export function renderBubble(_t, id, bubble, scale = 1, { tail = "bottom", align = "start", anchorX = null, anchorRight = null } = {}) {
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
      const rightAnchor = Number.isFinite(Number(anchorRight)) ? Math.max(8, Math.round(Number(anchorRight) - d3 / 2)) : Math.max(14, Math.round(22 * s));
      const maxRight = Math.max(8, cloudW - d1 - Math.round(14 * s) - dShX);
      const dotBaseRight = Math.max(8, Math.min(maxRight, rightAnchor));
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
    const maxDotLeft = Math.max(8, cloudW - d1 - Math.round(14 * s) - dShX);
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

  // Layer order: pill shadow -> clipped tail shadow -> pill ink -> tail fill+stroke -> body paper+text.
  // Painting `body` last cleanly masks tail inner stubs at the exact border edge across all scales & DPIs,
  // while corner-radius clamping + `min_w`/`h` guarantee the tail always sits on a flat pill edge.
  const px = Math.max(12, Math.round(15 * s));
  const previewTxt = typeof bubble.preview === "string" ? bubble.preview.trim() : "";
  const metaFs = Math.max(8.5, Math.round(9.2 * s * 10) / 10);
  const maxPreviewW = Math.max(150, Math.round(215 * s));
  const previewLineHNum = Math.max(12, Math.round(fs * 1.28));
  const metaLineHNum = Math.max(11, Math.round(metaFs * 1.25));
  const bodyPadY = Math.max(5, Math.round(6.5 * s));
  const bodyGap = Math.max(2, Math.round(2.5 * s));
  const rawPreviewW = previewTxt ? estimateTextWidth(previewTxt, fs) : 0;
  const previewLines = previewTxt ? Math.max(1, Math.min(3, Math.ceil(rawPreviewW / Math.max(1, maxPreviewW)))) : 0;
  const estContentW = previewTxt
    ? Math.max(estimateTextWidth(txt, metaFs), Math.min(maxPreviewW, rawPreviewW))
    : estTextW;
  const bodyH = previewTxt
    ? Math.max(Math.max(24, Math.round(28 * s)), bodyPadY * 2 + metaLineHNum + bodyGap + previewLines * previewLineHNum)
    : Math.max(24, Math.round(28 * s));
  const sideMode = leftTail || rightTail;
  const rad = sideMode ? Math.max(8, Math.round(9.5 * s)) : Math.max(12, Math.round(14.5 * s));
  const innerRad = Math.max(5, rad - borderW);
  const makeBody = (minBodyW = 0) => {
    if (previewTxt) {
      return v_flex()
        .id(`${id}-body`)
        .relative()
        .flex_none()
        .min_h(bodyH)
        .when(minBodyW > 0, (el) => el.min_w(minBodyW))
        .px(px)
        .py(bodyPadY)
        .gap(bodyGap)
        .items_start()
        .justify_center()
        .rounded(innerRad)
        .bg(pal.paper)
        .child(
          div()
            .id(`${id}-sender`)
            .whitespace_nowrap()
            .text_size(metaFs)
            .font_bold()
            .text_color(pal.ink)
            .child(txt),
        )
        .child(
          div()
            .id(`${id}-preview`)
            .max_w(maxPreviewW)
            .text_size(fs)
            .line_height(`${previewLineHNum}px`)
            .when(urgent, (el) => el.font_bold())
            .when(!urgent, (el) => el.font_semibold())
            .text_color(pal.text)
            .child(previewTxt),
        );
    }
    return h_flex()
      .id(`${id}-body`)
      .relative()
      .flex_none()
      .h(bodyH)
      .when(minBodyW > 0, (el) => el.min_w(minBodyW))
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
  };

  if (leftTail) {
    const tailH = Math.max(15, Math.round(17.5 * s));
    const tailW = Math.round((tailH * 20) / 26);
    const overlap = Math.max(borderW + 2, Math.round(tailW * 0.21 + borderW / 2));
    const tailPad = Math.max(6, tailW - overlap);
    const estBodyW = estContentW + px * 2;
    const tailShadow = v_flex()
      .absolute()
      .top(shY)
      .bottom(0)
      .left(shX)
      .w(tailPad)
      .overflow_hidden()
      .justify_center()
      .child(
        div()
          .relative()
          .flex_none()
          .w(tailPad)
          .h(tailH)
          .child(svg("mods/chat/icons/pet-tail-left-shadow.svg").absolute().top(0).left(0).w(tailW).h(tailH).text_color("#08050f6e")),
      );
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
        .child(tailBox)
        .child(makeBody()),
    };
  }

  if (rightTail) {
    const tailH = Math.max(15, Math.round(17.5 * s));
    const tailW = Math.round((tailH * 20) / 26);
    const overlap = Math.max(borderW + 2, Math.round(tailW * 0.21 + borderW / 2));
    const tailPad = Math.max(6, tailW - overlap);
    const estBodyW = estContentW + px * 2;
    const tailShadow = v_flex()
      .absolute()
      .top(shY)
      .bottom(0)
      .right(0)
      .w(tailPad)
      .overflow_hidden()
      .justify_center()
      .child(
        div()
          .relative()
          .flex_none()
          .w(tailPad)
          .h(tailH)
          .child(svg("mods/chat/icons/pet-tail-right-shadow.svg").absolute().top(0).right(0).w(tailW).h(tailH).text_color("#08050f6e")),
      );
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
        .child(tailBox)
        .child(makeBody()),
    };
  }

  const tailH = Math.max(15, Math.round(18 * s));
  const tailW = Math.round((tailH * 28) / 20);
  const overlap = Math.max(borderW + 2, Math.round(tailH * 0.175 + borderW / 2));
  const tailDrop = Math.max(8, tailH - overlap);
  // Outer stroke base spans x in [4.8, 23.6] of viewBox 28 (mirrored [4.4, 23.2] for align="end").
  const stemL = ((alignEnd ? 4.4 : 4.8) / 28) * tailW;
  const stemR = ((alignEnd ? 23.2 : 23.6) / 28) * tailW;
  const stemBaseW = Math.ceil(stemR - stemL);
  const minOuterW = rad * 2 + stemBaseW + 6;
  const minBodyW = Math.max(0, minOuterW - borderW * 2);
  const estBodyW = Math.max(minBodyW, estContentW + px * 2);
  const conservativePillW = Math.max(minOuterW, Math.round(estContentW * 0.72) + px * 2 + borderW * 2);
  const body = makeBody(minBodyW);

  if (alignEnd) {
    const minInsetRight = Math.ceil(rad - (tailW - stemR)) + 1;
    const maxInsetRight = Math.max(minInsetRight, Math.floor(conservativePillW - rad - (tailW - stemL)) - 1);
    const defaultInsetRight = Math.max(minInsetRight, Math.min(maxInsetRight, Math.round(16 * s)));
    const tipFromRight = (2.8 / 28) * tailW;
    const insetRight = anchorRight !== null && Number.isFinite(Number(anchorRight))
      ? Math.max(minInsetRight, Math.min(maxInsetRight, Math.round(Number(anchorRight) - tipFromRight)))
      : defaultInsetRight;
    const tailShadow = div()
      .absolute()
      .bottom(0)
      .right(insetRight)
      .w(tailW)
      .h(tailDrop)
      .overflow_hidden()
      .child(svg("mods/chat/icons/pet-tail-end-shadow.svg").absolute().bottom(0).left(0).w(tailW).h(tailH).text_color("#08050f6e"));
    const tailBox = div()
      .id(`${id}-tail`)
      .absolute()
      .bottom(shY)
      .right(insetRight + shX)
      .w(tailW)
      .h(tailH)
      .child(svg("mods/chat/icons/pet-tail-end-fill.svg").absolute().top(0).left(0).w(tailW).h(tailH).text_color(pal.paper))
      .child(svg("mods/chat/icons/pet-tail-end-stroke.svg").absolute().top(0).left(0).w(tailW).h(tailH).text_color(pal.ink));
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
        .child(tailBox)
        .child(body),
    };
  }

  const minTailLeft = Math.ceil(rad - stemL) + 1;
  const maxTailLeft = Math.max(minTailLeft, Math.floor(conservativePillW - rad - stemR) - 1);
  const defaultTailLeft = Math.max(minTailLeft, Math.min(maxTailLeft, Math.round(20 * s)));
  const tailLeft = anchorX !== null && Number.isFinite(Number(anchorX))
    ? Math.max(minTailLeft, Math.min(maxTailLeft, Math.round(Number(anchorX) - tailW * 0.15)))
    : defaultTailLeft;
  const tailShadow = div()
    .absolute()
    .bottom(0)
    .left(tailLeft + shX)
    .w(tailW)
    .h(tailDrop)
    .overflow_hidden()
    .child(svg("mods/chat/icons/pet-tail-shadow.svg").absolute().bottom(0).left(0).w(tailW).h(tailH).text_color("#08050f6e"));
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
      .child(tailBox)
      .child(body),
  };
}

/**
 * A pet frame with its outer 1px ring clipped away. GPUI packs images edge to edge in one texture and
 * samples it linearly, so an enlarged frame's last pixel row blends in whatever image is packed beside it:
 * a razor-thin line that comes and goes with the frames. The clip hides that row without rescaling the art.
 */
function petFrameImage(src, width, height) {
  return div()
    .absolute()
    .top(1)
    .left(1)
    .w(width - 2)
    .h(height - 2)
    .overflow_hidden()
    .child(image(src).absolute().top(-1).left(-1).w(width).h(height));
}

function spriteBox(id, asset, row, frame, height, { preload = true, tip = null, onPress = null, gazeIndex = null, overlayChild = null, airborne = false } = {}) {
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
  const shadowW = Math.max(12, Math.round(width * (airborne ? 0.42 : 0.62)));
  const shadowH = Math.max(2, Math.round(height * (airborne ? 0.05 : 0.08)));
  const shadowColor = airborne ? "#0000001c" : "#00000038";
  let el = div()
    .id(id)
    .relative()
    .flex_none()
    .w(width)
    .h(height)
    .when(Boolean(tip), (n) => n.tooltip(tip))
    .child(div().absolute().bottom(1).left(Math.round((width - shadowW) / 2)).w(shadowW).h(shadowH).rounded_full().bg(shadowColor))
    .child(petFrameImage(src, width, height))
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
    this.lastAnchorAt = 0;
    this.lastCommBurstAt = 0;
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

    // 2D drag, per-chat parked spot, right-click quick menu, and temporary tuck state
    this.menuOpen = false;
    this.menuClosedAt = 0;
    this.dragging = false;
    this.dragMoved = false;
    this.dragDir = null;
    this.dragStartWinX = 0;
    this.dragStartWinY = 0;
    this.dragLastWinX = 0;
    this.dragOriginX = 0;
    this.dragOriginY = 0;
    this.dragDownClickCount = 0;
    this.pressedPartyId = null;
    this.partyPressAt = 0;
    this.lastTapAt = 0;
    this.lastTapX = 0;
    this.lastTapY = 0;
    this.parkedPos = null; // { x, y } relative to bottomWithPet top-left (`y = 0` is composer perch)
    this.donePark = null; // temporary text-safe parking spot when the agent finishes (`done`)
    this.vel = new DragVelocityTracker(80);
    this.fall = null;
    this.lastFallBounds = null;
    this.lastSpotKey = "";
    this.loadedSpotKey = null;
    this.tuckedForTurn = false;
    this.wasActiveTurn = false;
    this.lastCfgWakeSig = null;
    this.lastTeamKey = null;
    this.teamPreviewUntil = 0;
    this.hasRenderedTeam = false;

    // The box it was let go on, and the floating layer that carries it there (pet-boxes.js)
    this.perch = null; // { row, box, label, ix, iy, iw, x } on a row's box; { box, x } on the composer or in a margin
    this.perchRoamer = new ChatRoamer(Date.now(), Math.floor(Math.random() * 100_000) + 7);
    this.perchPlaced = null;
    this.perchOutAt = 0;
    this.perchSeen = false; // its box was in view: out of view again, it falls
    this.dropFrom = null; // it does: where its box went, in the timeline
    this.caught = null; // pressed in mid-air: the fall that goes on when it's only a click
    this.lastLeft = null;
    this.offer = null; // { id, at, taken }: the pet was offered to the floating layer
    this.noLayerUntil = 0; // no layer answered: it's dragged inside the chat for a while
    this.lastHeight = 62;
    this.lastWidth = 57;
    this.lastShift = 0;
    this.hovered = false; // the pointer is over it: it covers what's behind it, for the press
    this.hoveredAt = 0;
  }

  /** The row its box is in: main.js draws the pet in that row. */
  get perchRow() { return this.perch?.row && this.dropFrom === null ? this.perch.row : null; }

  /** The box it stands on: only that one keeps listening for where it is (pet-boxes.js). */
  get perchBox() { return this.perch?.row ? { row: this.perch.row, box: this.perch.box } : null; }

  /** Let go on one of this chat's boxes: that's where it lives now, also while the agent rests. */
  land(at, spotKey, now = Date.now()) {
    this._clearTransientState(now, null);
    this.offer = null;
    this.tuckedForTurn = false;
    this.loadedSpotKey = sanitizeSpotKey(spotKey);
    this._settleOn(at, spotKey, now);
  }

  /** It falls from where it is. `lives`: what it lands on is its place from then on. */
  _drop(now, lives = true) {
    const { x, y } = this.parkedPos;
    this.fall = Object.assign(new PetDropBody({ x, y, now }), { lives, top: y });
    this.anim.setFalling(true, now);
    for (const pa of this.partyAnims.values()) pa.setFalling(true, now);
  }

  /** At rest after a fall, at `parkedPos`. */
  _landed(lives, spotKey, now) {
    if (lives && this.parkedPos.y === 0) this._settleOn({ box: COMPOSER_BOX, x: this.parkedPos.x + this.lastWidth / 2 }, spotKey, now);
    else if (spotKey) writeSavedChatSpot(spotKey, this.parkedPos);
  }

  /** This box is its place from now on. */
  _settleOn(at, spotKey, now) {
    this.parkedPos = null;
    this.perchOutAt = 0;
    this.perchSeen = false;
    this.dropFrom = null;
    this.perchPlaced = null;
    this.perch = { ...at };
    this.perchRoamer.walking = false;
    this.perchRoamer.nextWalkAt = now + 2_500;
    if (spotKey) this._savePerch(spotKey);
  }

  _savePerch(spotKey = this.lastSpotKey) {
    if (this.perch) writeSavedChatSpot(spotKey, { x: 0, y: 0, on: this.perch });
  }

  /** Its box moved in its row (a wider window, a longer message). True when that's news. */
  perchMoved(inset) {
    const p = this.perch;
    if (!p?.row || !inset || ["ix", "iy", "iw"].every((k) => Math.abs((p[k] ?? 0) - inset[k]) < 1)) return false;
    this.perch = { ...p, ...inset };
    return true;
  }

  /**
   * Where its box's top edge is in the timeline (`edgeY`, null: its row isn't there), once per render of the chat.
   * Scrolled out of view, the pet loses its footing: render() lets it fall from there, onto the message box. Returns how
   * long until the chat has to look again, or null.
   */
  trackPerch(edgeY, viewH, now = Date.now()) {
    if (!this.perch?.row || this.dropFrom !== null || this.dragging || this.offer || !(viewH > 0)) return null;
    if (edgeY !== null && edgeY >= this.lastHeight * 0.4 && edgeY <= viewH + 2) {
      this.perchOutAt = 0;
      this.perchSeen = true;
      return null;
    }
    this.perchOutAt ||= now;
    const left = (this.perchSeen && edgeY !== null ? PERCH_OUT_MS : PERCH_UNSEEN_MS) - (now - this.perchOutAt);
    if (left > 0) return left;
    this.dropFrom = clamp(edgeY ?? -Infinity, -DROP_IN_PX, viewH, -DROP_IN_PX);
    return null;
  }

  get state() { return this.anim.state; }
  get doneAt() { return this.anim.doneAt; }
  get isParked() { return this.parkedPos !== null || this.perch !== null; }
  get isFalling() { return Boolean(this.fall && !this.fall.settled); }

  _clearTransientState(now = Date.now(), spotKey = this.lastSpotKey) {
    const wasDragging = this.dragging || this.dragMoved || this.dragDir !== null;
    const wasFalling = Boolean(this.fall);
    if (this.fall && this.lastFallBounds) {
      const landed = this.fall.snapToRest(this.lastFallBounds);
      this.parkedPos = { x: landed.x, y: landed.y };
      this._landed(this.fall.lives, spotKey, now);
    }
    this.fall = null;
    this.caught = null;
    this.donePark = null;
    this.dragging = false;
    this.dragMoved = false;
    this.dragDir = null;
    this.dragDownClickCount = 0;
    this.pressedPartyId = null;
    this.partyPressAt = 0;
    this.menuOpen = false;
    if (wasDragging || wasFalling) {
      this.anim.setWalk(null, now);
      this.anim.setFalling(false, now);
      for (const pa of this.partyAnims.values()) {
        pa.setWalk(null, now);
        pa.setFalling(false, now);
      }
    }
  }

  disable(paneId = null, now = Date.now(), focusedPaneOverride = undefined) {
    this.teamPreviewUntil = 0;
    this._clearTransientState(now);
    this.tuckedForTurn = false;
    if (paneId && this.lastReportedVisible === true) {
      this._reportVisibility(paneId, false, now, null, { focusedPane: focusedPaneOverride });
    }
  }

  poke(now = Date.now()) {
    this.pokeCount += 1;
    this.pokedUntil = now + 2_400;
    this.roamer.walking = false;
    this.anim.poke(now);
  }

  resetSpot(spotKey = null, now = Date.now()) {
    this.perch = null;
    this.dropFrom = null;
    this.perchPlaced = null;
    this.parkedPos = null;
    this.donePark = null;
    this.fall = null;
    this.dragging = false;
    this.dragMoved = false;
    this.dragDir = null;
    this.dragDownClickCount = 0;
    this.pressedPartyId = null;
    this.partyPressAt = 0;
    this.tuckedForTurn = false;
    this.lastTapAt = 0;
    this.anim.setWalk(null, now);
    this.anim.setFalling(false, now);
    for (const pa of this.partyAnims.values()) {
      pa.setWalk(null, now);
      pa.setFalling(false, now);
    }
    if (spotKey) writeSavedChatSpot(spotKey, null);
  }

  _ensureSavedSpotLoaded(spotKey) {
    if (!spotKey || this.loadedSpotKey === spotKey) return;
    this.loadedSpotKey = spotKey;
    const saved = readSavedChatSpot(spotKey);
    if (saved?.on) this.perch = saved.on;
    else if (saved) this.parkedPos = { x: saved.x, y: saved.y };
  }

  _schedule(cx, delayMs, isClosed) {
    if (this.timerPending || isClosed()) return;
    if (!cx?.timer?.after) return;
    this.timerPending = true;
    const ms = Math.max(16, Math.min(2200, Math.round(Number(delayMs) || 180)));
    cx.timer.after(ms, (cx) => {
      this.timerPending = false;
      if (isClosed()) return;
      const win = typeof herdr.window === "function" ? herdr.window() : null;
      if (win?.visible === false) {
        this._schedule(cx, 1200, isClosed);
        return;
      }
      const fallingNow = Boolean(this.fall && !this.fall.settled);
      const jumpingNow = Boolean(this.donePark && !this.donePark.settled);
      const teamExpiringNow = this.teamPreviewUntil > 0 && Date.now() >= this.teamPreviewUntil;
      if (win?.active === false && !this.dragging && !fallingNow && !jumpingNow && !teamExpiringNow) {
        const prefs = typeof herdr.shared === "function" ? herdr.shared("paddock.prefs") : null;
        if (prefs?.pauseInactiveMotion) {
          this._schedule(cx, 1200, isClosed);
          return;
        }
      }
      cx.notify();
    });
  }

  /**
   * Whether the floating layer carries this chat's pet: 0 = no, else > 0, ms until this chat looks again. A layer that
   * never answered (there's none in this window) leaves it here.
   */
  _carriedAway(now) {
    const o = this.offer;
    if (!o) return 0;
    if (carriedPet() === o.id) {
      if (!o.taken) {
        // Out of this chat's hands: whatever place it had here is given up.
        o.taken = true;
        this.resetSpot(this.lastSpotKey, now);
        this.roamer.walking = false;
        this.menuOpen = false;
        this.hovered = false;
      }
      return 1_000;
    }
    if (o.taken) {
      this.offer = null; // let go: it landed here (land()), or on a box outside this chat
      return 0;
    }
    if (now - o.at < OFFER_MS) return 0;
    this.offer = null;
    this.noLayerUntil = now + 10_000;
    return 0;
  }

  _reportVisibility(paneId, visible, now, anchor = null, { trackAnchor = false, floatingYields = false, focusedPane: focusedPaneOverride = undefined } = {}) {
    if (!paneId || typeof herdr.setShared !== "function") return;
    const vis = Boolean(visible);
    const focusedPane = focusedPaneOverride !== undefined
      ? focusedPaneOverride
      : (typeof herdr.focused === "function" ? herdr.focused()?.pane : null);
    const isFocused = Boolean(focusedPane && focusedPane === paneId);
    const gainedFocus = isFocused && !this.wasFocused;
    this.wasFocused = isFocused;

    const cur = typeof herdr.shared === "function" ? herdr.shared(PET_CHAT_VISIBLE_SHARED) : null;
    const existingEntry = cur?.panes?.[paneId];
    const hasAnchor = Boolean(vis && anchor && Number.isFinite(anchor.x) && Number.isFinite(anchor.y));
    const prevAx = Number(existingEntry?.x);
    const prevAy = Number(existingEntry?.y);
    const prevPaneW = Number(existingEntry?.paneW);
    const prevPaneH = Number(existingEntry?.paneH);
    const prevChatW = Number(existingEntry?.chatW);
    const missingAnchor = hasAnchor && !(Number.isFinite(prevAx) && Number.isFinite(prevAy));
    const anchorDist = hasAnchor && Number.isFinite(prevAx) && Number.isFinite(prevAy)
      ? Math.hypot(anchor.x - prevAx, anchor.y - prevAy)
      : 0;
    const anchorSizeChanged = hasAnchor && (
      (Number.isFinite(anchor.paneW) && (!Number.isFinite(prevPaneW) || Math.abs(anchor.paneW - prevPaneW) >= ANCHOR_MIN_DELTA_PX))
      || (Number.isFinite(anchor.paneH) && (!Number.isFinite(prevPaneH) || Math.abs(anchor.paneH - prevPaneH) >= ANCHOR_MIN_DELTA_PX))
      || (Number.isFinite(anchor.chatW) !== Number.isFinite(prevChatW))
      || (Number.isFinite(anchor.chatW) && Number.isFinite(prevChatW) && Math.abs(anchor.chatW - prevChatW) >= ANCHOR_MIN_DELTA_PX)
    );
    // Never publish anchor coordinates mid-animation (roaming, dragging, falling, or donePark sliding):
    // every `setShared` refreshes every mod in the window, so only sync once the pet has settled.
    const petSettled = !this.dragging
      && !this.fall
      && !(this.perch ? this.perchRoamer : this.roamer).walking
      && !(this.donePark && !this.donePark.settled);
    const anchorMoved = hasAnchor
      && trackAnchor
      && petSettled
      && (anchorDist >= ANCHOR_MIN_DELTA_PX || anchorSizeChanged)
      && now - (this.lastAnchorAt || 0) >= ANCHOR_THROTTLE_MS;
    const changed = gainedFocus
      || this.lastReportedVisible !== vis
      || this.lastReportedPane !== paneId
      || existingEntry?.visible !== vis
      || missingAnchor
      || anchorMoved;
    // Updating just the timestamp redraws the whole window. Only the floating
    // layer avoiding a duplicate and live pane links need a fresh timestamp.
    const staleHeartbeat = vis && (floatingYields || trackAnchor) && now - this.lastHeartbeatAt >= HEARTBEAT_MS;
    if (!changed && !staleHeartbeat) return;

    this.lastReportedVisible = vis;
    this.lastReportedPane = paneId;
    this.lastHeartbeatAt = now;
    if (hasAnchor) this.lastAnchorAt = now;

    const panesMap = {};
    if (cur?.panes && typeof cur.panes === "object") {
      for (const [k, v] of Object.entries(cur.panes)) {
        if (!v || typeof v !== "object") continue;
        const at = Number(v.at) || 0;
        if (k !== paneId && now - at <= 60_000) panesMap[k] = v;
      }
    }
    panesMap[paneId] = hasAnchor
      ? {
          visible: vis,
          at: now,
          x: anchor.x,
          y: anchor.y,
          w: anchor.w,
          h: anchor.h,
          paneW: anchor.paneW,
          paneH: anchor.paneH,
          ...(Number.isFinite(anchor.chatW) ? { chatW: anchor.chatW } : {}),
        }
      : { visible: vis, at: now };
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
    isJarvis = false,
    jarvisChat = false,
    userBubblePerch = null,
    perchRow = null,
    perchRoom = 0,
    colW = 760,
    colOuterW = null,
    colPad = 24,
    paneW = null,
    outerPaneW = null,
    paneH = null,
    bottomH = 110,
    isEmpty = false,
    zoom = null,
    activityLog = null,
    items = null,
    swarm = null,
    t = null,
    paneId,
    cx,
    isClosed,
    cfg: cfgOverride = undefined,
    rawPaneComm = undefined,
    rawTeamSummary = undefined,
    focusedPane = undefined,
    win: winOverride = undefined,
    layout: layoutOverride = undefined,
    fetchTeamStatus = null,
  }) {
    const now = Date.now();
    const cfg = cfgOverride !== undefined
      ? cfgOverride
      : (typeof herdr.shared === "function" ? herdr.shared(PET_SHARED) : null);
    if (!cfg || typeof cfg !== "object" || cfg.enabled === false) {
      this._clearTransientState(now);
      this.tuckedForTurn = false;
      this._reportVisibility(paneId, false, now, null, { focusedPane });
      return null;
    }
    const mode = cfg.chatView ?? "working";
    const cfgWakeSig = `${cfg.enabled !== false}:${mode}:${cfg.pet ?? ""}`;
    if (this.lastCfgWakeSig !== null && this.lastCfgWakeSig !== cfgWakeSig) {
      this.tuckedForTurn = false;
    }
    this.lastCfgWakeSig = cfgWakeSig;
    if (mode === "off") {
      this._clearTransientState(now);
      this.tuckedForTurn = false;
      this._reportVisibility(paneId, false, now, null, { focusedPane });
      return null;
    }

    const asset = resolveChatPetAsset(cfg, { providerId: providerId || provider, chatKey, jarvis: jarvisChat });
    if (!asset?.ready || !asset?.cacheBase) {
      this._clearTransientState(now);
      this._reportVisibility(paneId, false, now, null, { focusedPane });
      return null;
    }

    const spotKey = sanitizeSpotKey(chatKey || paneId || "");
    this.lastSpotKey = spotKey;
    this._ensureSavedSpotLoaded(spotKey);
    if (cfg.areas === false) this.perch = this.dropFrom = null;

    // The floating layer has it: carried, or living on a box outside the chat.
    const carried = this._carriedAway(now);
    if (carried) {
      if (carried > 0) this._schedule(cx, carried, isClosed);
      return null;
    }
    const floatingYields = cfg.floating !== false && cfg.avoidDuplicateInChat !== false;
    if (cfg.home === "herdr" && cfg.areas !== false && floatingYields) {
      this._clearTransientState(now, null);
      this._reportVisibility(paneId, false, now, null, { focusedPane });
      return null;
    }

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

    const paneComm = readPaneCommForPane(paneId, now, rawPaneComm);
    if (paneComm?.isBurst && paneComm.at !== this.lastCommBurstAt) {
      this.lastCommBurstAt = paneComm.at;
      if (transitions && !this.dragging && !this.fall && (this.anim.state === "idle" || this.anim.state === "done")) {
        this.anim._enter("waving", now, this.anim._steady(now));
      }
    }

    const winNow = winOverride !== undefined ? winOverride : (typeof herdr.window === "function" ? herdr.window() : null);
    const windowVisible = winNow?.visible !== false;
    const teamSummary = rawTeamSummary !== undefined
      ? rawTeamSummary
      : (typeof herdr.shared === "function" ? herdr.shared(TEAM_ROOM_SUMMARY_KEY) : null);
    const rawTeamAlerts = Number(teamSummary?.pendingAlerts || 0);
    const rawTeamAttn = Number(teamSummary?.totalAttention || teamSummary?.totalMentions || 0);
    const rawTeamUnread = Number(teamSummary?.totalUnread || 0);
    const rawHasTeam = rawTeamAlerts > 0 || rawTeamAttn > 0 || rawTeamUnread > 0;
    if (!rawHasTeam) {
      memTeamPreview = null;
      memTeamRetrySig = null;
      memTeamRetryAt = 0;
    }
    let teamVisibleOnPet = false;
    if (rawHasTeam) {
      const teamPanelVisible = isDockedTeamPanelVisible(layoutOverride);
      const activeTeamCh = teamPanelVisible
        ? ((typeof herdr.shared === "function" ? herdr.shared(TEAM_ROOM_CHANNEL_KEY) : null) || "general")
        : null;
      const viewingTopTeamChannel = Boolean(
        teamPanelVisible
        && teamSummary?.topChannelId
        && teamSummary.topChannelId === activeTeamCh,
      );
      teamVisibleOnPet = !teamPanelVisible || (Boolean(teamSummary?.topChannelId) && !viewingTopTeamChannel);
    }
    const candAlerts = teamVisibleOnPet ? rawTeamAlerts : 0;
    const candAttn = teamVisibleOnPet ? rawTeamAttn : 0;
    const candUnread = teamVisibleOnPet ? rawTeamUnread : 0;
    const rawTeamPreviewActive = candAlerts > 0 || ((candAttn > 0 || candUnread > 0) && this.anim.state !== "blocked" && this.anim.state !== "failed");

    const partyWorkers = cfg.swarmParty !== false ? collectPartyWorkers(swarm, items) : [];
    const lingeringDone = this.anim.state === "done" && this.anim.doneAt !== null && now - this.anim.doneAt < DONE_LINGER_MS;
    // One that was given a box stays on it between turns: it was put there.
    const baseActive = this.perch !== null || this.dragging || Boolean(this.fall) || this.anim.state === "working" || this.anim.state === "blocked" || this.anim.state === "failed" || lingeringDone || partyWorkers.length > 0 || Boolean(paneComm);
    const willRenderForTeam = !this.tuckedForTurn && (mode !== "working" || baseActive || (cfg.floating === false && rawTeamPreviewActive));

    const teamWindow = resolveChatTeamPreviewWindow(
      this,
      rawTeamPreviewActive ? teamSummary : null,
      {
        alerts: candAlerts,
        attention: candAttn,
        unread: candUnread,
        now,
        canStart: willRenderForTeam && windowVisible,
      },
    );
    const teamAlerts = teamWindow.active ? candAlerts : 0;
    const teamAttn = teamWindow.active ? candAttn : 0;
    const teamUnread = teamWindow.active ? candUnread : 0;
    const teamHasMessage = teamAlerts > 0 || teamAttn > 0 || teamUnread > 0;
    const teamPreviewActive = teamAlerts > 0 || ((teamAttn > 0 || teamUnread > 0) && this.anim.state !== "blocked" && this.anim.state !== "failed");

    if (mode === "working") {
      const teamWakesIdle = cfg.floating === false && teamPreviewActive;
      const activeNow = baseActive || teamWakesIdle;
      if (!activeNow) {
        this.hasRenderedTeam = true;
        this.lastTeamKey = teamWindow.active ? teamWindow.key : null;
        this.teamPreviewUntil = 0;
        this._clearTransientState(now, spotKey);
        this.tuckedForTurn = false;
        this._reportVisibility(paneId, false, now, null, { focusedPane });
        return null;
      }
    }

    if (this.tuckedForTurn) {
      // Keep Floating Pet yielded while user explicitly tucked this Chat pane's pet away
      this.teamPreviewUntil = 0;
      this._clearTransientState(now, spotKey);
      this._reportVisibility(paneId, true, now, null, { focusedPane, floatingYields });
      return null;
    }

    const { preview: teamPreview } = resolveChatTeamPreview(
      teamHasMessage ? teamSummary : null,
      { cx, isClosed, now, fetchTeamStatus, clearCache: !rawHasTeam },
    );
    const activeTeamKey = teamWindow.active ? teamWindow.key : null;
    if (this.hasRenderedTeam && activeTeamKey && activeTeamKey !== this.lastTeamKey && (now - teamWindow.shownAt) < 1_500 && teamPreviewActive && transitions && !this.dragging && !this.fall) {
      this.anim._enter("waving", now, this.anim._steady(now));
    }
    this.hasRenderedTeam = true;
    this.lastTeamKey = activeTeamKey;
    this.teamPreviewUntil = teamWindow.active ? teamWindow.until : 0;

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

    const isJarvisPet = Boolean(isJarvis || asset?.id === "jarvis-echo");
    const height = resolveChatPetHeight(cfg, asset, isJarvisPet);
    const cw = Number(asset.cellW) > 0 ? Number(asset.cellW) : CELL_W;
    const ch = Number(asset.cellH) > 0 ? Number(asset.cellH) : CELL_H;
    const width = Math.max(24, Math.round((height * cw) / ch));
    const miniH = Math.max(32, Math.round(height * 0.66));
    const partyReserve = partyWorkers.length > 0 ? partyWorkers.length * (Math.round((miniH * cw) / ch) + 4) : 0;

    const effColW = Math.max(160, Number(colW) || 720);
    const effColOuterW = Math.max(effColW, Number(colOuterW) || effColW);
    const effPaneW = Math.max(effColOuterW, Number(paneW) || effColOuterW);
    const anchorPaneW = Math.max(effPaneW, Number(outerPaneW) || effPaneW);
    const effBottomH = Math.max(64, Number(bottomH) || 110);
    const effPaneH = Math.max(effBottomH + height + 60, Number(paneH) || (effBottomH + 520));
    const marginLeft = Math.max(0, Math.round((effPaneW - effColOuterW) / 2));
    const marginRight = Math.max(0, effPaneW - effColOuterW - marginLeft);

    // Full 2D drag bounds across the entire Chat pane (including left/right margins & bottom floor)
    const minPaneX = -marginLeft + 6;
    const maxPaneX = Math.max(minPaneX, Math.round(effColOuterW + marginRight - width - partyReserve - 6));
    const anchorBaseY = isEmpty ? Math.round(effPaneH * 0.50) : (effPaneH - effBottomH);
    const minPaneY = -Math.max(48, Math.round(anchorBaseY - height - 10));
    const floorY = isEmpty
      ? Math.max(24, Math.round(effPaneH - anchorBaseY - 10))
      : Math.max(12, Math.round(effBottomH - 10));
    const maxPaneY = floorY;
    const resolveFloorY = (x, _y, prevY) => resolveChatLedgeY({ x, prevY, width, colOuterW: effColOuterW, floorY });
    this.lastHeight = height;
    this.lastWidth = width;
    const pace = clamp(height / 62, 0.7, 2.6, 1);
    const bubbleScale = clamp(cfg.bubbleScale, 0.8, 3.5, 1.0);
    let nextDelay = null;
    let airborneNow = Boolean(this.dragging && this.dragMoved);
    const sink = Math.max(2, Math.round(height * 0.055));
    const lean = Math.round(width * 0.2);
    if (this.dropFrom !== null && this.perch) {
      // Its box was scrolled away: it falls from where that went, and lives where it lands.
      const p = this.perch;
      const x = this.perchPlaced === p.box && this.lastLeft !== null ? this.lastLeft : p.ix - marginLeft + p.x - width / 2;
      this.parkedPos = { x: clamp(x, minPaneX, maxPaneX, 14), y: Math.min(0, Math.round(this.dropFrom - (effPaneH - effBottomH) + sink - 6)) };
      this.perch = null;
      this.donePark = null;
      this._drop(now);
    }
    this.dropFrom = null;
    // It may come in from above the pane's top edge, where its box went.
    const fallBounds = { minX: minPaneX, maxX: maxPaneX, minY: Math.min(minPaneY, this.fall?.top ?? 0), maxY: maxPaneY, resolveFloorY };
    this.lastFallBounds = fallBounds;

    if (!this.dragging && this.fall) {
      const winNow = winOverride !== undefined ? winOverride : herdr.window?.();
      const hidden = winNow?.visible === false;
      const step = hidden ? this.fall.snapToRest(fallBounds) : this.fall.step(now, fallBounds);
      this.parkedPos = { x: step.x, y: step.y };
      if (step.settled) {
        const { lives } = this.fall;
        this.fall = null;
        this.anim.setFalling(false, now);
        this.roamer.x = clamp(this.parkedPos.x, this.roamer.minX, this.roamer.maxX, this.roamer.x);
        this._landed(lives, spotKey, now);
      } else {
        airborneNow = step.airborne;
        this.anim.setFalling(step.airborne, now);
        nextDelay = step.nextDelayMs;
      }
    }

    // Its own box, when it stands on one: a card's top edge (drawn in that card's row), the composer's, or a margin's floor.
    const inRow = Boolean(this.perch?.row && perchRow === this.perch.row);
    const side = !inRow && this.perch && !isEmpty
      ? (this.perch.box === LEFT_MARGIN_BOX ? marginLeft : this.perch.box === RIGHT_MARGIN_BOX ? marginRight : 0) : 0;
    const inSide = side >= width + 8;
    const ledge = inRow
      ? { x0: this.perch.ix - marginLeft - lean, w: this.perch.iw + 2 * lean, y: Math.round(perchRoom - (effPaneH - effBottomH) + sink - 6) }
      : this.perch?.box === COMPOSER_BOX ? { x0: colPad - lean, w: effColOuterW - 2 * colPad + 2 * lean, y: 0 }
      : inSide ? { x0: this.perch.box === LEFT_MARGIN_BOX ? minPaneX : effColOuterW + 2, w: side - 8, y: floorY } : null;
    let glide = false;
    let spriteLeft;
    let offsetY = 0;
    const roamOn = cfg.roam !== false;
    // Under the pointer it stands still, to be picked up; not for ever, as the app may never say that the pointer left.
    const held = this.hovered && now - this.hoveredAt < HOVER_STILL_MS;

    const jarvisIdlePerch = Boolean(
      isJarvisPet
      && this.anim.state === "idle"
      && !isEmpty
      && userBubblePerch
      && Number.isFinite(Number(userBubblePerch.y))
      && Number(userBubblePerch.y) < 0,
    );
    const shouldDonePark = !isEmpty && (
      this.anim.state === "done"
      || (this.anim.state === "idle" && (this.donePark !== null || jarvisIdlePerch))
    );

    if (ledge) {
      this.donePark = null;
      const room = Math.max(0, ledge.w - width - partyReserve);
      const r = this.perchRoamer;
      r.setBounds(0, room);
      if (this.perchPlaced !== this.perch.box) {
        // `x` is where its feet were let go, from the box's left edge (the column's, for the composer).
        this.perchPlaced = this.perch.box;
        r.x = clamp(this.perch.x - width / 2 + (inRow ? lean : this.perch.box === COMPOSER_BOX ? lean - colPad : 0), 0, room, room / 2);
        r.targetX = r.x;
        r.walking = false;
      }
      let at = clamp(r.x, 0, room, 0);
      if (ledge.w < width + partyReserve) at = (ledge.w - width - partyReserve) / 2;
      else if (roamOn && room >= 40 && !this.menuOpen && !paneComm && !held) {
        const step = r.step({ state: this.anim.state, busyTool: Boolean(liveTool) && now - this.lastToolAt < 6_000, now, pace });
        at = step.x;
        glide = step.walking;
        this.anim.setWalk(step.walking && now >= this.pokedUntil ? step.dir : null, now);
        if (step.nextMoveMs) nextDelay = step.nextMoveMs;
      } else {
        r.walking = false;
        this.anim.setWalk(null, now);
      }
      this.anim.setFalling(false, now);
      spriteLeft = Math.round(ledge.x0 + at);
      offsetY = ledge.y;
    } else if (this.parkedPos !== null) {
      this.donePark = null;
      spriteLeft = Math.round(clamp(this.parkedPos.x, minPaneX, maxPaneX, 14));
      offsetY = Math.round(clamp(this.parkedPos.y, fallBounds.minY, maxPaneY, 0));
      if (this.dragging && this.dragMoved && this.dragDir) {
        this.anim.setWalk(this.dragDir, now);
      } else if (!this.fall) {
        this.anim.setWalk(null, now);
        this.anim.setFalling(false, now);
      }
    } else if (shouldDonePark) {
      // Park clear of the summary text column (empty side margin beside the composer when wide enough,
      // user message bubble above Jarvis's reply on narrow Jarvis panes, or flush-right corner with
      // a low-tucked side bubble on other narrow split panes).
      const preferredSide = this.donePark?.zone === "left-margin"
        ? "left"
        : this.donePark?.zone === "right-margin"
          ? "right"
          : null;
      const startX = roamOn
        ? Math.round(clamp(this.roamer.x, minPaneX, maxPaneX, 14))
        : Math.max(14, effColOuterW - width - partyReserve - 14);
      const spot = resolveChatDoneSpot({
        paneW: effPaneW,
        colOuterW: effColOuterW,
        colPad,
        width,
        partyReserve,
        floorY,
        isEmpty,
        currentX: this.donePark ? this.donePark.x : startX,
        preferredSide,
        isJarvis: isJarvisPet,
        userBubblePerch,
      });
      const winNow = winOverride !== undefined ? winOverride : herdr.window?.();
      const hiddenNow = winNow?.visible === false;
      const coldPerch = this.anim.state === "idle" && !this.donePark;
      if (!this.donePark) {
        const instant = spot.zone === "user-bubble"
          ? (!transitions || coldPerch || isChecking() || hiddenNow || (Math.abs(spot.x - startX) < 12 && Math.abs(spot.y) < 12))
          : (!roamOn || coldPerch || isChecking() || hiddenNow || (Math.abs(spot.x - startX) < 12 && spot.y === 0));
        const jumpDist = Math.hypot(spot.x - startX, spot.y);
        this.donePark = {
          zone: spot.zone,
          x: instant ? spot.x : startX,
          y: instant ? spot.y : 0,
          startX,
          startY: 0,
          targetX: spot.x,
          targetY: spot.y,
          jumpStartedAt: spot.zone === "user-bubble" && !instant ? now : null,
          jumpDurationMs: spot.zone === "user-bubble" && !instant
            ? Math.round(clamp(280 + jumpDist * 0.45, JUMP_UP_MIN_MS, JUMP_UP_MAX_MS, 420))
            : null,
          settled: instant,
          lastStepAt: now,
        };
      } else {
        const prevZone = this.donePark.zone;
        const freshTurnJustEnded = this.anim.state === "done"
          && this.anim.doneAt !== null
          && now - this.anim.doneAt < 1_500;
        if (
          prevZone !== "user-bubble"
          && spot.zone === "user-bubble"
          && !Number.isFinite(this.donePark.jumpStartedAt)
          && freshTurnJustEnded
          && transitions
          && !hiddenNow
          && !isChecking()
          && Math.abs(spot.y - this.donePark.y) >= 16
        ) {
          const sx = this.donePark.x;
          const sy = this.donePark.y;
          const jumpDist = Math.hypot(spot.x - sx, spot.y - sy);
          this.donePark.startX = sx;
          this.donePark.startY = sy;
          this.donePark.jumpStartedAt = now;
          this.donePark.jumpDurationMs = Math.round(clamp(280 + jumpDist * 0.45, JUMP_UP_MIN_MS, JUMP_UP_MAX_MS, 420));
          this.donePark.settled = false;
          this.donePark.lastStepAt = now;
        }
        this.donePark.zone = spot.zone;
        this.donePark.targetX = spot.x;
        this.donePark.targetY = spot.y;
      }

      if (this.donePark.settled) {
        this.donePark.x = spot.x;
        this.donePark.y = spot.y;
        this.anim.setWalk(null, now);
        this.anim.setFalling(false, now);
      } else if (this.menuOpen || this.dragging) {
        this.donePark.lastStepAt = now;
        this.anim.setWalk(null, now);
        this.anim.setFalling(false, now);
      } else if (hiddenNow || now - this.donePark.lastStepAt >= 2_000) {
        this.donePark.x = spot.x;
        this.donePark.y = spot.y;
        this.donePark.settled = true;
        this.donePark.lastStepAt = now;
        this.anim.setWalk(null, now);
        this.anim.setFalling(false, now);
      } else if (this.donePark.zone === "user-bubble" && Number.isFinite(this.donePark.jumpStartedAt)) {
        const elapsed = Math.max(0, now - this.donePark.jumpStartedAt);
        const dur = Math.max(120, Number(this.donePark.jumpDurationMs) || 420);
        const p = clamp(elapsed / dur, 0, 1, 1);
        this.donePark.lastStepAt = now;
        if (p >= 1) {
          this.donePark.x = this.donePark.targetX;
          this.donePark.y = this.donePark.targetY;
          this.donePark.settled = true;
          this.anim.setWalk(null, now);
          this.anim.setFalling(false, now);
          if (this.anim.state === "done") {
            this.anim._enter(this.anim._steady(now), now);
          }
        } else {
          const ease = 1 - Math.pow(1 - p, 2.2);
          const sx = Number(this.donePark.startX) || 0;
          const sy = Number(this.donePark.startY) || 0;
          const tx = this.donePark.targetX;
          const ty = this.donePark.targetY;
          const arcLift = Math.min(48, Math.max(20, Math.abs(ty - sy) * 0.16));
          this.donePark.x = sx + (tx - sx) * ease;
          this.donePark.y = Math.max(minPaneY, sy + (ty - sy) * ease - Math.sin(p * Math.PI) * arcLift);
          this.anim.setFalling(true, now);
          airborneNow = true;
          nextDelay = 16;
        }
      } else {
        const dt = Math.min(0.25, Math.max(0, (now - this.donePark.lastStepAt) / 1000));
        this.donePark.lastStepAt = now;
        const dx = this.donePark.targetX - this.donePark.x;
        const stepX = DONE_PARK_SPEED_X * dt;
        let walkDir = null;
        if (Math.abs(dx) <= stepX + 1) {
          this.donePark.x = this.donePark.targetX;
        } else {
          this.donePark.x += Math.sign(dx) * stepX;
          walkDir = dx > 0 ? "right" : "left";
        }
        const clearedComposer = this.donePark.x >= effColOuterW
          || this.donePark.x + width + partyReserve <= 0
          || this.donePark.x === this.donePark.targetX;
        let hoppingDown = false;
        if (clearedComposer) {
          const dy = this.donePark.targetY - this.donePark.y;
          const stepY = DONE_PARK_SPEED_Y * dt;
          if (Math.abs(dy) <= stepY + 1) {
            this.donePark.y = this.donePark.targetY;
          } else {
            this.donePark.y += Math.sign(dy) * stepY;
            hoppingDown = true;
          }
        }
        if (this.donePark.x === this.donePark.targetX && this.donePark.y === this.donePark.targetY) {
          this.donePark.settled = true;
          this.anim.setWalk(null, now);
          this.anim.setFalling(false, now);
          if (transitions && this.anim.state === "done") {
            this.anim._enter("jumping", now, "review");
          }
        } else if (hoppingDown) {
          this.anim.setFalling(true, now);
          airborneNow = true;
          nextDelay = 32;
        } else if (walkDir) {
          this.anim.setWalk(walkDir, now);
          nextDelay = 32;
        } else {
          nextDelay = 32;
        }
      }
      spriteLeft = Math.round(clamp(this.donePark.x, minPaneX, maxPaneX, spot.x));
      offsetY = Math.round(clamp(this.donePark.y, minPaneY, maxPaneY, spot.y));
    } else if (roamOn) {
      const bubbleReserve = cfg.bubbles !== false ? Math.max(width, Math.round(92 * bubbleScale)) : width;
      this.roamer.setBounds(14, Math.max(14, effColOuterW - bubbleReserve - partyReserve - 14));
      if (this.donePark) {
        // Returning from a text-safe done margin spot when a new turn begins
        this.roamer.x = clamp(this.donePark.x, this.roamer.minX, this.roamer.maxX, this.roamer.maxX);
        this.donePark = null;
      }
      if (this.menuOpen || paneComm || held) {
        // Pause autonomous composer pacing while menu is open, the pointer is on it, or actively tethered to a peer pet via HC.
        this.roamer.walking = false;
        this.anim.setWalk(null, now);
        spriteLeft = Math.round(clamp(this.roamer.x, this.roamer.minX, this.roamer.maxX, 14));
      } else {
        const busyTool = Boolean(liveTool) && now - this.lastToolAt < 6_000;
        const step = this.roamer.step({ state: this.anim.state, busyTool, now, pace });
        spriteLeft = step.x;
        glide = step.walking;
        if (step.walking && now >= this.pokedUntil) {
          this.anim.setWalk(step.dir, now);
        } else {
          this.anim.setWalk(null, now);
        }
        if (step.nextMoveMs) nextDelay = step.nextMoveMs;
      }
    } else {
      this.donePark = null;
      this.anim.setWalk(null, now);
      spriteLeft = Math.max(14, effColOuterW - width - partyReserve - 14);
    }

    const frame = this.anim.tick(speed, now);
    if (nextDelay === null || frame.nextDelayMs < nextDelay) nextDelay = frame.nextDelayMs;

    if (mode === "working" && this.anim.state === "done" && this.anim.doneAt !== null) {
      const rem = DONE_LINGER_MS - (now - this.anim.doneAt);
      if (rem > 0 && rem < nextDelay) nextDelay = rem + 25;
    }
    if (teamWindow.active && teamWindow.remainingMs !== null) {
      const rem = teamWindow.remainingMs + 25;
      if (nextDelay === null || rem < nextDelay) nextDelay = rem;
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
      } else if (this.fall && airborneNow) {
        pa.setFalling(true, now);
      } else {
        pa.setWalk(null, now);
        pa.setFalling(false, now);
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
        airborne: airborneNow,
        onPress: () => {
          this.pressedPartyId = w.id;
          this.partyPressAt = Date.now();
        },
      });
      partyEls.push(mini.el);
    }
    for (const k of [...this.partyAnims.keys()]) {
      if (!livePartyIds.has(k)) this.partyAnims.delete(k);
    }

    this._schedule(cx, nextDelay, isClosed);

    const themeObj = t ?? (typeof herdr.theme === "function" ? herdr.theme() : {});
    const showToolBubble = Boolean(liveTool) && (liveTool.active || now - this.lastToolAt < 6_000);
    const partyFootprint = partyEls.length > 0 ? partyReserve + 4 : 0;
    const inRightMargin = spriteLeft >= effColOuterW;
    const inLeftMargin = spriteLeft + width + partyFootprint <= 0;
    const overTextColumn = !inRightMargin && !inLeftMargin;
    const movingToClearDone = Boolean(this.anim.state === "done" && this.donePark && !this.donePark.settled && overTextColumn);
    const pokedNow = now < this.pokedUntil;
    // Not while it falls: past the lines of the chat the bubble would change sides on the way.
    const bubble = cfg.bubbles !== false && !this.fall?.lives && (!movingToClearDone || pokedNow || teamAlerts > 0 || teamAttn > 0)
      ? deriveChatBubble({
        state: this.anim.state,
        tool: showToolBubble ? liveTool : null,
        hasRunAsk,
        poked: pokedNow,
        pokeCount: this.pokeCount,
        paneComm,
        teamAttention: teamAttn,
        teamAlerts,
        teamUnread,
        teamSender: teamPreview?.sender || teamSummary?.topSender || teamSummary?.topChannelLabel || "",
        teamChannelKind: teamPreview?.channelKind || teamSummary?.topChannelKind || null,
        teamChannelLabel: teamPreview?.channelLabel || teamSummary?.topChannelLabel || "",
        teamPreview: teamPreview?.text || "",
      })
      : null;
    const teamTargetChannel = teamPreview?.channelId || teamSummary?.topChannelId || null;

    // Subtle idle look-around glances (or locked peer-pet gaze during active same-tab HC comm!) for Codex V2 sprites
    let idleGaze = null;
    if (
      asset.hasGaze
      && !this.dragging
      && !glide
      && now >= this.pokedUntil
      && paneComm
      && (frame.row === "idle" || frame.row === "review")
      && Number.isInteger(paneComm.gazeIndex)
    ) {
      idleGaze = paneComm.gazeIndex;
    } else if (asset.hasGaze && !this.dragging && frame.row === "idle" && !glide && now >= this.pokedUntil) {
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

    // Decide edge-aware bubble placement & adaptive scale so bubbles never clip off narrow split panes
    // and never spill back over the readable text column when parked in a side margin or when `done`.
    const sideGap = 4;
    const spriteLeftInPane = spriteLeft + marginLeft;
    const spriteTopInPane = anchorBaseY + (6 - height) + offsetY;
    // Publish per-pane visibility + settled pet center so Floating Pet yields cleanly and
    // in-tab HC communication arcs attach directly to this pet without mid-animation refresh storms.
    this._reportVisibility(
      paneId,
      true,
      now,
      {
        x: Math.round(spriteLeftInPane + width / 2),
        y: Math.round(spriteTopInPane + height * 0.48),
        w: width,
        h: height,
        paneW: Math.round(anchorPaneW),
        paneH: Math.round(effPaneH),
        ...(anchorPaneW > effPaneW + 2 ? { chatW: Math.round(effPaneW) } : {}),
      },
      { trackAnchor: Boolean(paneComm), focusedPane, floatingYields },
    );
    const onRightHalf = spriteLeftInPane + width / 2 > effPaneW * 0.54;

    let bubbleSide = "above"; // "above" | "left" | "right"
    let bubbleAlign = "start";
    let effBubbleScale = bubbleScale;
    let clampedShift = 0;
    let tuckBubbleLow = false;

    if (bubble) {
      const aboveFull = estimateBubbleDims(bubble, bubbleScale, { tail: "bottom" });
      // In a row, the timeline's own top edge cuts off what's above it.
      const nearTop = (inRow ? perchRoom + sink - height : spriteTopInPane) < aboveFull.height + 8;
      if (nearTop) {
        const availLeftW = Math.max(40, spriteLeftInPane - sideGap - 8);
        const availRightW = Math.max(40, effPaneW - (spriteLeftInPane + width + partyFootprint) - sideGap - 8);
        bubbleSide = availLeftW >= availRightW ? "left" : "right";
        const availSideW = bubbleSide === "left" ? availLeftW : availRightW;
        const sideFull = estimateBubbleDims(bubble, bubbleScale, { tail: bubbleSide === "left" ? "right" : "left" });
        if (sideFull.width > availSideW) {
          effBubbleScale = clamp(bubbleScale * (availSideW / sideFull.width), 0.8, bubbleScale, bubbleScale);
        }
      } else if (this.anim.state === "done" && overTextColumn && !pokedNow && !inRow) {
        // Narrow pane (or pet perched over the text column) while `done`: tuck the "done!" bubble beside the pet
        // at composer-top level instead of stacking it vertically over the summary lines above.
        const availLeftW = Math.max(40, spriteLeftInPane - sideGap - 8);
        const availRightW = Math.max(40, effPaneW - (spriteLeftInPane + width + partyFootprint) - sideGap - 8);
        bubbleSide = availLeftW >= 72 || availLeftW >= availRightW ? "left" : "right";
        tuckBubbleLow = true;
        const availSideW = bubbleSide === "left" ? availLeftW : availRightW;
        const sideFull = estimateBubbleDims(bubble, bubbleScale, { tail: bubbleSide === "left" ? "right" : "left" });
        let scaleCap = bubbleScale;
        if (sideFull.width > availSideW) {
          scaleCap = Math.min(scaleCap, bubbleScale * (availSideW / sideFull.width));
        }
        if (sideFull.height > height) {
          scaleCap = Math.min(scaleCap, bubbleScale * (height / sideFull.height));
        }
        effBubbleScale = clamp(scaleCap, 0.8, bubbleScale, bubbleScale);
      } else if (inRightMargin) {
        // Keep bubbles strictly inside the empty right margin rather than flipping left over the text column.
        const availRightMarginW = Math.max(56, (effPaneW - 8) - spriteLeftInPane);
        if (aboveFull.width > availRightMarginW) {
          effBubbleScale = clamp(bubbleScale * (availRightMarginW / aboveFull.width), 0.8, bubbleScale, bubbleScale);
        }
        const effAbove = estimateBubbleDims(bubble, effBubbleScale, { tail: "bottom" });
        const rightOverflow = (spriteLeftInPane + effAbove.width) - (effPaneW - 8);
        if (rightOverflow > 0) {
          bubbleAlign = "end";
          const idealShift = Math.max(0, effAbove.width - width);
          const maxShiftInMargin = Math.max(0, spriteLeft - (effColOuterW + 6));
          clampedShift = Math.round(Math.min(idealShift, maxShiftInMargin));
        }
      } else if (inLeftMargin) {
        // Align right edge of bubble with pet in the left margin so it grows leftward away from the text column.
        const availLeftMarginW = Math.max(56, (spriteLeftInPane + width) - 8);
        if (aboveFull.width > availLeftMarginW) {
          effBubbleScale = clamp(bubbleScale * (availLeftMarginW / aboveFull.width), 0.8, bubbleScale, bubbleScale);
        }
        const effAbove = estimateBubbleDims(bubble, effBubbleScale, { tail: "bottom" });
        bubbleAlign = "end";
        const idealShift = Math.max(0, effAbove.width - width);
        const maxShiftLeft = Math.max(0, spriteLeft - minPaneX);
        clampedShift = Math.round(Math.min(idealShift, maxShiftLeft));
      } else {
        const maxAboveW = Math.max(96, effPaneW - 16);
        if (aboveFull.width > maxAboveW) {
          effBubbleScale = clamp(bubbleScale * (maxAboveW / aboveFull.width), 0.8, bubbleScale, bubbleScale);
        }
        const effAbove = estimateBubbleDims(bubble, effBubbleScale, { tail: "bottom" });
        const rightOverflow = (spriteLeftInPane + effAbove.width) - (effPaneW - 8);
        if (rightOverflow > 0) {
          bubbleAlign = "end";
          const idealShift = Math.max(0, effAbove.width - width);
          const maxShiftLeft = Math.max(0, spriteLeft - minPaneX);
          clampedShift = Math.round(Math.min(idealShift, maxShiftLeft));
        }
      }
    }

    const effBubbleDims = bubble
      ? estimateBubbleDims(bubble, effBubbleScale, {
        tail: bubbleSide === "left" ? "right" : bubbleSide === "right" ? "left" : "bottom",
      })
      : null;
    const anchorRightAbove = bubbleAlign === "end" && effBubbleDims
      ? Math.max(12, Math.round(effBubbleDims.width - clampedShift - width * 0.52))
      : Math.round(width * 0.48);

    const bubbleInfo = bubble
      ? renderBubble(themeObj, "chat-pet-bubble", bubble, effBubbleScale, {
        tail: bubbleSide === "left" ? "right" : bubbleSide === "right" ? "left" : "bottom",
        align: bubbleAlign,
        anchorX: Math.round(width * 0.48),
        anchorRight: anchorRightAbove,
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

    const menuBar = this.menuOpen && !this.dragging
      ? h_flex()
        .id("chat-pet-bar")
        .absolute()
        .bottom(0)
        .when(onRightHalf, (bar) => bar.right(0))
        .when(!onRightHalf, (bar) => bar.left(0))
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
        .on_mouse_down("right", stopDown)
        .on_mouse_down_out((e, cx) => {
          if (!this.menuOpen) return;
          this.menuOpen = false;
          if (!e?.button || e.button === "right") this.menuClosedAt = Date.now();
          cx.notify();
        })
        .when(this.perch === null, (bar) => bar.child(miniPillBtn("chat-pet-nudge", "⇄", "Move pet to the other side", (_e, cx) => {
          cx.stop_propagation();
          this.menuOpen = false;
          this.menuClosedAt = Date.now();
          this.donePark = null;
          const targetX = Math.round(onRightHalf ? minPaneX + 8 : Math.max(minPaneX + 8, maxPaneX - 8));
          const targetY = resolveChatLedgeY({ x: targetX, prevY: 0, width, colOuterW: effColOuterW, floorY });
          this.fall = null;
          this.parkedPos = { x: targetX, y: targetY };
          writeSavedChatSpot(spotKey, this.parkedPos);
          cx.notify();
        })))
        .when(this.isParked, (bar) => bar.child(miniPillBtn("chat-pet-reset", "↺", "Back to the message box (or double-click the pet)", (_e, cx) => {
          cx.stop_propagation();
          this.menuOpen = false;
          this.menuClosedAt = Date.now();
          this.resetSpot(spotKey, Date.now());
          cx.notify();
        })))
        .child(miniPillBtn("chat-pet-settings", "⚙", "Pet settings", (_e, cx) => {
          cx.stop_propagation();
          this.menuOpen = false;
          this.menuClosedAt = Date.now();
          cx.notify();
          try { herdr.run?.("inapse-spaces.pet-settings"); } catch {}
        }))
        .child(miniPillBtn("chat-pet-hide", "✕", "Tuck pet away for this run", (_e, cx) => {
          cx.stop_propagation();
          this.menuOpen = false;
          this.menuClosedAt = Date.now();
          this.tuckedForTurn = true;
          this._clearTransientState(Date.now());
          cx.notify();
        }))
      : null;

    const boxes = cfg.areas === true && now >= this.noLayerUntil;
    const resetHint = this.isParked ? " · Double-click to send it back to the message box" : "";
    const clickHint = teamPreviewActive ? "Click to open Team Chat" : "Click to play";
    const tip = this.menuOpen
      ? null
      : `${asset.label || asset.id}${provider ? ` · ${provider}` : ""} · ${frame.label}\n${boxes ? "Drag it onto any box, here or anywhere in Herdr: it lives there" : "Drag anywhere in chat"}${resetHint} · ${clickHint} · Right-click for preferences`;
    // The app selects text from any press on, whatever is over it, unless something covers the text: under the pointer
    // the pet does. (Only then: a popup is over the app's dialogs too. It opens under what it hangs from: one pixel.)
    const cover = this.hovered && !this.menuOpen && !this.dragging
      ? div().absolute().top(-1).left(0).w(1).h(1).child(Popup.new("chat-pet-cover", div().w(1).h(1)).anchor("top_left")
        .content(div().id("chat-pet-cover-box").w(width).h(height).cursor_grab().when(Boolean(tip), (n) => n.tooltip(tip))
          .on_mouse_down("left", (e, cx) => onDown(e, cx, true))
          .on_mouse_down("right", (e, cx) => onRightDown(e, cx))
          .on_window_mouse_move((e, cx) => {
            const p = e?.position, b = e?.bounds;
            const over = p && b && p.x >= b.x && p.x <= b.x + b.width && p.y >= b.y && p.y <= b.y + b.height;
            if (!over && this.hovered) { this.hovered = false; cx.notify(); }
          })
          .on_hover((on, cx) => { if (!on && this.hovered) { this.hovered = false; cx.notify(); } })))
      : null;
    const mainSprite = spriteBox("chat-pet-companion", asset, frame.row, frame.frame, height, {
      preload: true,
      gazeIndex: idleGaze,
      tip,
      overlayChild: menuBar ?? cover,
      airborne: airborneNow,
    });

    const effZoom = Number(zoom) > 0 ? Number(zoom) : (Number(herdr.settings?.()?.zoom) || 1);

    const finishDrag = (e, cx, { cancelled = false } = {}) => {
      if (!this.dragging) return;
      const wasDrag = this.dragMoved;
      const partyId = this.pressedPartyId;
      const downClicks = this.dragDownClickCount;
      const { caught } = this;
      this.caught = null;
      this.dragging = false;
      this.dragMoved = false;
      this.dragDir = null;
      this.dragDownClickCount = 0;
      this.pressedPartyId = null;
      this.partyPressAt = 0;
      const ts = Date.now();
      if (wasDrag && this.offer && !this.offer.taken) offer(e, { up: true });
      if (wasDrag) {
        this.lastTapAt = 0;
        this.anim.setWalk(null, ts);
        for (const pa of this.partyAnims.values()) pa.setWalk(null, ts);
        if (this.parkedPos) {
          const { vx, vy } = this.vel.velocity(ts, { zoom: effZoom });
          const targetFloorY = resolveFloorY(this.parkedPos.x, this.parkedPos.y, this.parkedPos.y);
          const needsGravity = this.parkedPos.y < targetFloorY - 2 || Math.abs(vx) >= 28 || vy < -30;
          if (needsGravity && !isChecking()) {
            this.fall = new PetDropBody({
              x: this.parkedPos.x,
              y: this.parkedPos.y,
              vx,
              vy,
              now: ts,
            });
            if (targetFloorY - this.parkedPos.y >= 20 || vy < -120) {
              this.anim.setFalling(true, ts);
              for (const pa of this.partyAnims.values()) pa.setFalling(true, ts);
            }
          } else {
            this.fall = null;
            this.parkedPos = { x: this.parkedPos.x, y: Math.round(targetFloorY) };
          }
          this.roamer.x = clamp(this.parkedPos.x, this.roamer.minX, this.roamer.maxX, this.roamer.x);
          writeSavedChatSpot(spotKey, this.parkedPos);
        }
      } else if (cancelled) {
        this.lastTapAt = 0;
      } else {
        const upX = Number(e?.position?.x);
        const upY = Number(e?.position?.y);
        const tapX = Number.isFinite(upX) ? upX : this.dragStartWinX;
        const tapY = Number.isFinite(upY) ? upY : this.dragStartWinY;
        const clickCount = Math.max(Number(e?.click_count) || 0, downClicks);
        const rapidDoubleTap = this.lastTapAt > 0
          && ts - this.lastTapAt <= DOUBLE_TAP_MS
          && Math.hypot(tapX - this.lastTapX, tapY - this.lastTapY) <= DOUBLE_TAP_PX;
        if ((clickCount >= 2 || rapidDoubleTap) && this.isParked) {
          this.lastTapAt = 0;
          this.resetSpot(spotKey, ts);
        } else {
          this.lastTapAt = ts;
          this.lastTapX = tapX;
          this.lastTapY = tapY;
          if (partyId && this.partyAnims.has(partyId)) {
            this.partyAnims.get(partyId).poke(ts);
          } else if (teamPreviewActive) {
            if (teamTargetChannel) {
              try { herdr.setShared?.(TEAM_ROOM_CHANNEL_KEY, teamTargetChannel); } catch {}
            }
            try { herdr.run?.("inapse-spaces.team-room-open"); } catch {}
            this.anim.poke(ts);
          } else {
            this.poke(ts);
          }
        }
      }
      if (caught && !wasDrag && this.parkedPos) this._drop(ts, caught.lives);
      cx.notify();
    };

    const onDown = (e, cx, onSprite = false) => {
      cx.stop_propagation();
      const ts = Date.now();
      if (this.fall) {
        this.caught = this.fall;
        this.fall = null;
        this.anim.setFalling(false, ts);
        for (const pa of this.partyAnims.values()) pa.setFalling(false, ts);
      }
      this.dragging = true;
      this.dragMoved = false;
      this.dragDir = null;
      this.menuOpen = false;
      this.dragDownClickCount = Number(e?.click_count) || 0;
      if (!this.pressedPartyId || ts - this.partyPressAt > 50) {
        this.pressedPartyId = null;
        this.partyPressAt = 0;
      }
      this.dragStartWinX = Number(e?.position?.x) || 0;
      this.dragStartWinY = Number(e?.position?.y) || 0;
      this.dragLastWinX = this.dragStartWinX;
      this.vel.reset(this.dragStartWinX, this.dragStartWinY, ts);
      this.dragOriginX = spriteLeft;
      this.dragOriginY = offsetY;
      // Where on the pet it was taken: it hangs from that point while it's carried.
      const b = e?.bounds;
      const inX = (this.dragStartWinX - (Number(b?.x) || 0)) / effZoom - (onSprite ? 0 : spriteLeft - groupLeft);
      const inY = (this.dragStartWinY - (Number(b?.y) || 0)) / effZoom - (onSprite ? 0 : spriteInGroupY);
      this.grip = b && Number.isFinite(Number(b.x))
        ? { fx: clamp(inX / width, 0, 1, 0.5), fy: clamp(inY / height, 0, 1, 0.5) } : { fx: 0.5, fy: 0.5 };
      cx.notify();
    };

    /** Offers the pet to the floating layer, which carries it anywhere in the window. */
    const offer = (e, { up = false } = {}) => {
      const id = offerPet({
        id: this.offer?.id ?? 0,
        px: (Number(e?.position?.x) || 0) / effZoom,
        py: (Number(e?.position?.y) || 0) / effZoom,
        fx: this.grip?.fx ?? 0.5, fy: this.grip?.fy ?? 0.5,
        w: width, h: height, petId: asset.id ?? null, up,
      });
      if (id) this.offer = { id, at: Date.now(), taken: false };
    };

    const onMove = (e, cx) => {
      if (!this.dragging) return;
      if (isLeftDragReleased(e)) {
        finishDrag(e, cx, { cancelled: true });
        return;
      }
      const winX = Number(e?.position?.x) || 0;
      const winY = Number(e?.position?.y) || 0;
      const nowMove = Date.now();
      this.vel.push(winX, winY, nowMove);
      const rawDx = winX - this.dragStartWinX;
      const rawDy = winY - this.dragStartWinY;
      const stepDx = winX - this.dragLastWinX;
      this.dragLastWinX = winX;
      if (!this.dragMoved && Math.hypot(rawDx, rawDy) < DRAG_THRESHOLD_PX) return;
      if (boxes && !this.offer) offer(e);
      // On its box it waits there to be taken; one from the composer comes along at once.
      if (this.perch) { this.dragMoved = true; cx.notify(); return; }
      this.dragMoved = true;
      this.donePark = null;
      if (stepDx < -1) this.dragDir = "left";
      else if (stepDx > 1) this.dragDir = "right";
      else if (!this.dragDir) this.dragDir = rawDx < 0 ? "left" : "right";
      const nextX = Math.round(clamp(this.dragOriginX + unzoomDelta(rawDx, zoom), minPaneX, maxPaneX, this.dragOriginX));
      const nextY = Math.round(clamp(this.dragOriginY + unzoomDelta(rawDy, zoom), minPaneY, maxPaneY, this.dragOriginY));
      this.parkedPos = { x: nextX, y: nextY };
      this.anim.setWalk(this.dragDir, nowMove);
      cx.notify();
    };

    const onRightDown = (_e, cx) => {
      cx.stop_propagation();
      if (this.menuOpen) {
        this.menuOpen = false;
        this.menuClosedAt = Date.now();
      } else if (Date.now() - this.menuClosedAt < 250) {
        return;
      } else {
        this.menuOpen = true;
      }
      cx.notify();
    };

    const makePartyWrap = () => (partyEls.length > 0
      ? h_flex().items_end().gap(4).h(height).children(partyEls)
      : null);

    let coreGroup;
    let anchorTopOffset;
    let groupLeft = spriteLeft;
    let totalH = height;

    if (bubbleInfo && bubbleSide === "left") {
      coreGroup = h_flex()
        .when(tuckBubbleLow, (n) => n.items_end())
        .when(!tuckBubbleLow, (n) => n.items_start())
        .gap(sideGap)
        .child(tuckBubbleLow
          ? div().pb(Math.max(2, Math.round(height * 0.12))).child(bubbleInfo.el)
          : div().pt(Math.max(0, Math.round(height * 0.04))).child(bubbleInfo.el))
        .child(mainSprite.el)
        .when(partyEls.length > 0, (n) => n.child(makePartyWrap()));
      anchorTopOffset = (tuckBubbleLow ? Math.max(height, bubbleInfo.height) : height) - 6;
      groupLeft = spriteLeft - (bubbleInfo.width + sideGap);
      totalH = Math.max(height, bubbleInfo.height);
    } else if (bubbleInfo && bubbleSide === "right") {
      coreGroup = h_flex()
        .when(tuckBubbleLow, (n) => n.items_end())
        .when(!tuckBubbleLow, (n) => n.items_start())
        .gap(sideGap)
        .child(mainSprite.el)
        .when(partyEls.length > 0, (n) => n.child(makePartyWrap()))
        .child(tuckBubbleLow
          ? div().pb(Math.max(2, Math.round(height * 0.12))).child(bubbleInfo.el)
          : div().pt(Math.max(0, Math.round(height * 0.04))).child(bubbleInfo.el));
      anchorTopOffset = (tuckBubbleLow ? Math.max(height, bubbleInfo.height) : height) - 6;
      totalH = Math.max(height, bubbleInfo.height);
    } else if (bubbleInfo && bubbleAlign === "end") {
      const spriteRow = h_flex()
        .items_end()
        .gap(4)
        .child(mainSprite.el)
        .when(partyEls.length > 0, (n) => n.children(partyEls));
      coreGroup = v_flex()
        .items_start()
        .gap(2)
        .child(bubbleInfo.el)
        .child(clampedShift > 0 ? div().pl(clampedShift).child(spriteRow) : spriteRow);
      anchorTopOffset = bubbleInfo.height + 2 + height - 6;
      groupLeft = spriteLeft - clampedShift;
      totalH = height + 2 + bubbleInfo.height;
    } else {
      const spriteRow = h_flex()
        .items_end()
        .gap(4)
        .child(mainSprite.el)
        .when(partyEls.length > 0, (n) => n.children(partyEls));
      coreGroup = v_flex()
        .items_start()
        .gap(2)
        .when(Boolean(bubbleInfo), (n) => n.child(bubbleInfo.el))
        .child(spriteRow);
      anchorTopOffset = (bubbleInfo ? bubbleInfo.height + 2 : 0) + height - 6;
      totalH = height + (bubbleInfo ? 2 + bubbleInfo.height : 0);
    }

    // A step glides into the next one, unless the bubble moved it aside: that is no step.
    const shift = groupLeft - spriteLeft;
    const gliding = glide && shift === this.lastShift;
    this.lastShift = shift;
    const spriteInGroupY = bubbleInfo && bubbleSide !== "above"
      ? (tuckBubbleLow ? Math.max(0, bubbleInfo.height - height) : 0) : (bubbleInfo ? bubbleInfo.height + 2 : 0);

    const groupEl = h_flex()
      .id("chat-pet-group")
      .when(bubbleSide === "above" || tuckBubbleLow, (n) => n.items_end())
      .when(bubbleSide !== "above" && !tuckBubbleLow, (n) => n.items_start())
      .when(this.dragging, (n) => n.cursor_grabbing())
      .when(!this.dragging, (n) => n.cursor_grab())
      .on_mouse_down("left", (e, cx) => onDown(e, cx))
      .on_mouse_down("right", onRightDown)
      .on_hover((on, cx) => { if (on && !this.hovered) { this.hovered = true; this.hoveredAt = Date.now(); cx.notify(); } })
      .when(this.dragging, (n) => n.on_window_mouse_move(onMove))
      .on_window_mouse_up("left", finishDrag)
      .child(coreGroup);

    this.lastLeft = spriteLeft;
    const topPx = -anchorTopOffset + offsetY;
    return {
      el: groupEl,
      // Where it goes in its box's row (main.js draws it there), instead of over the composer.
      ...(inRow ? { rowLeft: groupLeft + marginLeft, rowTop: -anchorTopOffset + this.perch.iy + sink - 6 } : {}),
      glide: gliding,
      width,
      height: totalH,
      spriteHeight: height,
      left: groupLeft,
      top: topPx,
      offsetY,
      parked: this.isParked,
      box: this.perch && ledge ? this.perch.box : null,
      doneZone: this.donePark?.zone ?? null,
      falling: Boolean(this.fall && !this.fall.settled),
      bubbleSide,
      bubbleScale: effBubbleScale,
      row: frame.row,
      frame: frame.frame,
      state: this.anim.state,
      partyCount: partyEls.length,
    };
  }
}
