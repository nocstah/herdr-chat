// What sits around the composer (visual-v2.md §1, §4): the footer row's
// controls (model and thinking chips, the context meter, extension status
// chips with their "+N" popover), the widget trays, the queue
// lanes, the plan strip, and the empty state's title.
// Extension-agnostic: statuses and widgets are shown by key, as sent.

import { styleLabel } from "./reply-style.js";
import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Popover, Scrollbar, TextView } from "gpui-base";
import { MOD, alpha, count, icon, money, monoFont, plural, providerIcon, spans, spansText, spinner, unwrapHc } from "./util.js";
import { keyHint, withKey } from "./shortcuts.js";
import { planProgress, planSteps } from "./cards.js";
import { selectablePlain } from "./rich.js";
import { planStripState } from "./plan-logic.js";
import { MAC } from "./platform.js";
import { BG_BAR_W, BG_ELAPSED_W, BG_TOKENS_W, bgAlignsProgressRow, bgBarSegments, bgDetailCanCopy, bgDetailEmpty, bgDetailLines, bgEstimateNameWidth, bgFoldedRollup, bgProgressNameWidth, bgPruneNameWidths, bgRowLayout, bgRows, bgStripWidth, bgSummary } from "./background.js";
import { flavorPalette, toolVerb } from "./flavor.js";
import { verbatimPlainMarkdown } from "./paste.js";
import { activityRowIds, visibleActivityEntries } from "./selcopy.js";
import { appZoom } from "./timeline.js";
import { galleryChromeChip } from "./gallery.js";
import { modelLabel } from "./model-label.js";
import { editingQueuedCopy, queuePreview } from "./queue-logic.js";
import { quickReplyView } from "./quick-reply.js";

export const ACTIVITY_HEIGHT_DEFAULT = 240;
export const ACTIVITY_HEIGHT_MIN = 48;
export const ACTIVITY_HEIGHT_MAX_FALLBACK = 640;
const ACTIVITY_RESIZE_DRAG_THRESHOLD = 2;
const ACTIVITY_RESIZE_DOUBLE_TAP_MS = 360;

function isLeftDragReleased(e) {
  if (!e || typeof e !== "object") return false;
  if ("pressed_button" in e) return e.pressed_button !== "left";
  if (e.modifiers && typeof e.modifiers === "object") return e.pressed_button !== "left";
  return false;
}

/** Maximum safe logical height for #activity-log inside the current chat pane. */
export function activityHeightMax({ paneH = 0, otherBottomH = 0 } = {}) {
  if (Number.isFinite(paneH) && paneH > 0) {
    const other = Number.isFinite(otherBottomH) && otherBottomH > 0 ? otherBottomH : 160;
    const avail = Math.floor(Math.min(paneH - other - 110, paneH * 0.75));
    return Math.max(ACTIVITY_HEIGHT_MIN, avail);
  }
  return ACTIVITY_HEIGHT_MAX_FALLBACK;
}

/** Clamps a desired logical #activity-log height into `[minH, maxH]`, or returns null for non-numeric input. */
export function clampActivityHeight(rawH, bounds = {}, minH = ACTIVITY_HEIGHT_MIN) {
  if (rawH == null || !Number.isFinite(Number(rawH))) return null;
  const maxH = activityHeightMax(bounds);
  const lo = Math.min(maxH, Math.max(28, Math.round(Number.isFinite(minH) ? minH : ACTIVITY_HEIGHT_MIN)));
  return Math.round(Math.max(lo, Math.min(maxH, Number(rawH))));
}

/** Resolves whether #activity-log uses a fixed dragged height or an auto-fit max height. */
export function resolveActivityDrawerHeight({ resize = null, pinnedHeight = null, prefHeight = null, paneH = 0, otherBottomH = 0 } = {}) {
  const bounds = { paneH, otherBottomH };
  const maxH = activityHeightMax(bounds);
  if (resize && resize.moved) {
    const dragMin = Number.isFinite(resize.minH) ? resize.minH : ACTIVITY_HEIGHT_MIN;
    const height = clampActivityHeight(resize.height, bounds, dragMin) ?? Math.min(ACTIVITY_HEIGHT_DEFAULT, maxH);
    return { mode: "fixed", height, maxH, isCustom: true };
  }
  if (pinnedHeight != null && Number.isFinite(Number(pinnedHeight))) {
    const height = clampActivityHeight(pinnedHeight, bounds) ?? Math.min(ACTIVITY_HEIGHT_DEFAULT, maxH);
    return { mode: "fixed", height, maxH, isCustom: true };
  }
  if (prefHeight != null && Number.isFinite(Number(prefHeight))) {
    const height = clampActivityHeight(prefHeight, bounds) ?? Math.min(ACTIVITY_HEIGHT_DEFAULT, maxH);
    return { mode: "max", height, maxH, isCustom: true };
  }
  return { mode: "max", height: Math.min(ACTIVITY_HEIGHT_DEFAULT, maxH), maxH, isCustom: false };
}

const ACTIVITY_ICON = { bash: "terminal", read: "file-text", edit: "pencil", write: "file-plus", search: "search", web: "globe", agent: "bot", script: "code", wait: "clock", generic: "wrench" };

const STATUS_MAX = 28;
const STATUS_W = (text) => Math.min(STATUS_MAX, [...text].length) * 6.3 + 18;

function ring(pct, t) {
  const p = Math.max(0, Math.min(100, Math.round((pct ?? 0) / 5) * 5));
  const color = pct > 90 ? t.ansi1 : pct > 75 ? t.blocked : t.muted;
  return svg(`mods/${MOD}/icons/ring/${p}.svg`).size(14).flex_none().text_color(color);
}

function chipEl(id, t, { tip, onClick, active } = {}) {
  let el = h_flex().id(id).h(28).px(8).gap(6).items_center().rounded(8).text_size(12).text_color(active ? t.foreground : t.muted)
    .flex_none();
  if (onClick) el = el.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(onClick);
  if (active) el = el.bg(t.hover);
  if (tip) el = el.tooltip(tip);
  return el;
}

function surface(t) {
  return v_flex().p(4).gap(1).rounded(10).border_1().border_color(t.border).bg(t.popover).shadow_md();
}

// Under the composer, as the Claude app has it: where the chat works on the left (its folder, the branch,
// extension statuses), what it runs with on the right (the context, the model with its effort, the
// permission mode). `v` is the view (main.js); `width` the column's. Narrow columns get less:
//   xs (< 200 px, a ~240 px column): the folder's icon, the context ring, the model;
//   sm (< 300 px): and the folder's name, the mode;   md (< 520 px): and the effort, the statuses as they fit;
//   full: and the context's % and the cost.
export function footerTier(width) {
  return width < 200 ? "xs" : width < 300 ? "sm" : width < 520 ? "md" : "full";
}

// The Claude app's words for the permission modes and effort levels: an agent's own labels (its
// capabilities) win; the terminal view, where the TUI owns them, has only the ids.
const MODE_LABELS = { default: "Manual", acceptEdits: "Accept edits", "accept-edits": "Accept edits", plan: "Plan", auto: "Auto", bypassPermissions: "Bypass", dontAsk: "Don't ask" };
const EFFORT_LABELS = { minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" };
const cap = (s) => String(s).charAt(0).toUpperCase() + String(s).slice(1);
function formatHomePath(p, homeDir) {
  const s = String(p ?? "");
  if (!s) return "";
  const h = String(homeDir ?? "").replace(/\/+$/, "");
  return h && (s === h || s.startsWith(h + "/")) ? "~" + s.slice(h.length) : s;
}
export const effortLabel = (level) => (level && level !== "default" ? EFFORT_LABELS[level] ?? cap(level) : null);
export const modeLabel = (id, modes) => (id ? modes?.find((m) => m.id === id)?.label ?? MODE_LABELS[id] ?? cap(id) : null);

// The model's name as the Claude app says it (model-label.js, shared with the /btw pane).
export { modelLabel };

function underChip(id, t, { tip, onClick, color } = {}) {
  let el = h_flex().id(id).h(24).px(6).gap(5).items_center().rounded(6).text_size(12.5).text_color(color ?? t.muted).flex_none();
  if (onClick) el = el.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(onClick);
  if (tip) el = el.tooltip(tip);
  return el;
}

// `lead`: the composer's +, drawn here first when the card is a reply's (composer.js `compact`), and
// `hint` (what the keys do now, or a flash) between the left and the right, where the Claude app has its line.
export function underRow(v, t, { width, lead = [], recap = false, hint = null, hintColor = null }) {
  const s = v.store.state;
  const caps = s.capabilities ?? null; // what this agent can do (null until the host says)
  const recapLabel = width >= 620;
  const recapWidth = recap ? (recapLabel ? 70 : 26) : 0;
  const resources = !v.sharedChat && !v.sub && !v.peekMode && v._hasInapseSpaces === true && v.memory;
  const resourcesWidth = resources ? (width >= 700 ? 94 : 36) : 0;
  const tier = footerTier(width - recapWidth - resourcesWidth);
  v.footerTier = tier;
  const tiny = tier === "xs", small = tiny || tier === "sm";
  const drawn = []; // what it draws, by name (the dump: footerChips)

  // Reserve the leading buttons even when long model and branch names compete for space.
  const left = [];
  const leadEls = lead.filter(Boolean);
  const leadWidth = leadEls.length * 26 + recapWidth + resourcesWidth;
  if (leadEls.length) drawn.push("lead");
  if (recap) {
    leadEls.push(underChip("chip-recap", t, {
      tip: "Show this chat’s recap", color: t.accent,
      onClick: (_e, cx) => { cx.stop_propagation(); v.control("recap:show", cx); },
    }).accessibility_label("Show this chat’s recap")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(svg("mods/inapse-spaces/icon-recap.svg").size(14).flex_none())
      .when(recapLabel, (e) => e.child("Recap")));
    drawn.push("recap");
  }
  if (resources) {
    const n = v.memory.resourceCount;
    leadEls.push(underChip("chip-resources", t, {
      tip: n ? `${n} new replies with possible links or files` : "Find links and files in this conversation",
      color: n ? t.accent : t.muted,
      onClick: (_e, cx) => { cx.stop_propagation(); v.control("chip:resources", cx); },
    }).accessibility_label("Chat resources").on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(icon("file-text", 13))
      .when(width >= 700, el => el.child("Resources"))
      .when(Boolean(n), el => el.child(n > 99 ? "99+" : String(n))));
    drawn.push("resources");
  }
  const rawCwd = s.cwd || v.cwd || "";
  const cwd = formatHomePath(rawCwd, v.homeDir);
  if (cwd) {
    const name = cwd === "~" || cwd === "/" ? cwd : cwd.split("/").filter(Boolean).at(-1) ?? cwd;
    left.push(underChip("folder", t, {
      tip: `${cwd} · Click to copy`,
      onClick: (_e, cx) => { cx.stop_propagation(); v.control("folder", cx); },
    }).on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .accessibility_label(`Copy path ${rawCwd || cwd}`)
      .flex_shrink(1).min_w(0)
      .child(icon("folder", 13))
      .when(!tiny, (e) => e.child(div().min_w(0).max_w(Math.max(60, Math.round(width * 0.3))).truncate().child(name))));
    drawn.push("folder");
  }
  const branch = tiny ? null : branchChip(v, t, { width: Math.round(width * 0.6) });
  if (branch) left.push(branch);

  // Right: Image Gallery chip, the reply style (this chat), context, model + effort, permission mode.
  const right = [];
  if (typeof v.sessionMedia === "function" && !v.hasPaneGalleryHeader?.()) {
    const media = v.sessionMedia();
    if (!tiny || media.length > 0 || v.galleryState?.open) {
      right.push(galleryChromeChip(v, t));
      drawn.push("gallery");
    }
  }
  const isShared = Boolean(v.sharedChat);
  if (!tiny && !isShared && typeof v.isPlainMode === "function") {
    const plain = v.isPlainMode();
    const label = styleLabel(plain ? "clean" : "full");
    const chip = underChip("chip-reply-style", t, {
      color: plain ? t.accent : t.dim,
      tip: `Reply style · ${label} for this chat · choose Full or Clean`,
      onClick: (_e, cx) => v.control("chip:reply-style", cx),
    })
      .when(plain, (e) => e.bg(alpha(t.accent, 0.14)))
      .child(icon("sparkles", 11.5).text_color(plain ? t.accent : t.dim))
      .accessibility_label("Reply style for this chat, " + label)
      .when(!small, (e) => e.child(label).child(icon("chevron-down", 10)));
    right.push(chip);
    drawn.push("replyStyle");
  }
  const u = s.usage;
  const suppressCost = caps?.cost === false || s.billing?.kind === "oauth" || s.billing?.kind === "local";
  const cost = suppressCost || tier !== "full" ? null : u?.cost ?? null;
  if (u && (u.percent != null || cost != null)) {
    const win = u.contextWindow ?? s.model?.contextWindow ?? null;
    const tip = [
      u.percent != null ? `${Math.round(u.percent)}% of the context window` : null,
      u.contextTokens != null ? `${count(u.contextTokens)}${win ? ` / ${count(win)}` : ""} tokens` : null,
      (!suppressCost ? u?.cost ?? null : null) != null ? `${money(u.cost)} this session` : null,
    ].filter(Boolean).join(" · ");
    right.push(underChip("chip-context", t, { tip })
      .when(u.percent != null, (e) => e.child(ring(u.percent, t)).when(tier === "full", (x) => x.child(div().text_size(11.5).child(`${Math.round(u.percent)}%`))))
      .when(cost != null, (e) => e.child(div().text_size(11.5).text_color(t.dim).child(money(cost)))));
    drawn.push("context", ...(cost != null ? ["cost"] : []));
  }
  const billing = s.billing?.label ? s.billing : null;
  if (billing && !tiny) {
    const isApi = billing.kind === "api";
    const isTeam = billing.kind === "team";
    const billColor = isApi ? (t.working ?? t.accent) : isTeam ? t.accent : t.dim;
    const billLabel = isApi && !billing.label.startsWith("$") ? `$ ${billing.label}` : billing.label;
    const billTip = isShared
      ? `Billing: ${billing.label} (controlled by host)`
      : `Billing: ${billing.label} · click to switch model or billing mode`;
    const chip = underChip("chip-billing", t, {
      color: billColor,
      tip: billTip,
      ...(isShared ? {} : { onClick: (_e, cx) => v.control("chip:model", cx) }),
    })
      .when(isApi, (e) => e.bg(alpha(billColor, 0.14)).border_1().border_color(alpha(billColor, 0.4)))
      .when(isTeam, (e) => e.bg(alpha(t.accent, 0.12)))
      .child(div().max_w(small ? 85 : 175).truncate().child(billLabel));
    right.push(chip);
    drawn.push("billing");
  }
  const name = s.model?.name ?? s.model?.id ?? null;
  const modelTip = isShared
    ? `${v.providerName()}${s.model ? ` · ${name}` : ""} (controlled by host)`
    : withKey(`${v.providerName()}${s.model ? ` · ${name} (${s.model.provider}/${s.model.id})` : ""} · /model`, "model");
  right.push(underChip("chip-model", t, { tip: modelTip, color: t.foreground, ...(isShared ? {} : { onClick: (_e, cx) => v.control("chip:model", cx) }) })
    .child(div().max_w(small ? 90 : 160).truncate().child(name ? modelLabel(name) : "Model")));
  drawn.push("model");
  // The effort: the chat's picker where the agent lists its levels (Claude Code's view sets it on the TUI's /effort
  // slider, for this session only); a view without levels opens the model picker, where such a TUI sets it.
  const pickEffort = !isShared && caps?.thinkingLevels?.length > 0;
  const supportsPersistentProvider = s.provider === "codex" || s.provider === "omp";
  const persistent = supportsPersistentProvider && s.thinking === "persistent";
  const supportsPersistent = supportsPersistentProvider && caps?.thinkingLevels?.includes("persistent");
  const effort = persistent ? "∞ Persistent" : effortLabel(s.thinking) ?? (pickEffort ? "Effort" : null);
  if (effort && (!small || persistent || (supportsPersistent && !tiny))) {
    right.push(underChip("chip-thinking", t, { color: persistent ? t.accent : t.dim,
      tip: !isShared && supportsPersistent
        ? withKey(persistent ? "Persistent mode · /persistent to restore previous effort" : `Effort: ${effort} · choose effort or Persistent mode`, "effort")
        : isShared ? `Effort: ${effort} (controlled by host)` : pickEffort ? withKey(withKey(`Effort: ${effort} · /thinking`, "effort"), "cycleEffort") : `Effort: ${effort} · /model in ${v.providerName()} changes it`,
      ...(isShared ? {} : { onClick: (_e, cx) => v.control(pickEffort ? "chip:thinking" : "chip:model", cx) }) })
      .when(persistent, (e) => e.bg(alpha(t.accent, 0.13)))
      .child(small && persistent ? "∞" : effort));
    drawn.push("thinking");
  }
  const modes = isShared ? [] : (caps?.permissionModes ?? []);
  const mode = modeLabel(s.permissionMode, modes);
  if (mode && !tiny) {
    const m = modes.find((x) => x.id === s.permissionMode);
    const modeColor = flavorPalette(t).mode(s.permissionMode);
    right.push(underChip("chip-permission", t, modes.length
      ? { color: modeColor, tip: withKey(withKey(`${mode}: ${m?.description ?? "Permission mode"} · click to change`, "mode"), "cycleMode"), onClick: (_e, cx) => v.control("chip:permission", cx) }
      : { color: modeColor, tip: `Permission mode: ${mode} · Shift+Tab in ${v.providerName()} changes it` })
      .ml(4).child(div().max_w(small ? 70 : 110).truncate().child(mode)));
    drawn.push("permission");
  }
  v.footerChips = drawn;

  // Statuses: as many chips as fit between the two sides, then "+N".
  const rightW = right.length * 70 + (name ? Math.min(modelLabel(name).length * 7, 160) : 40);
  const list = v.visibleStatuses().filter((x) => !(billing && x.key === "omp:billing"));
  // The steering hint lasts the whole run. Make room for Codex's short
  // mode and speed labels beside it. Limits stay in the popover if needed.
  const codex = s.provider === "codex";
  const omp = s.provider === "omp";
  if (codex) {
    const priority = (key) => key === "codex-tip" ? 2 : key === "codex-limits" ? 1 : 0;
    list.sort((a, b) => priority(a.key) - priority(b.key));
  } else if (omp) {
    const priority = (key) => key === "omp:billing" ? 0 : key === "omp:modes" ? 1 : key === "omp:tps" ? 2 : 3;
    list.sort((a, b) => priority(a.key) - priority(b.key));
  }
  const available = Math.max(0, width - rightW - 120 - (branch ? 100 : 0) - leadWidth);
  let room = small ? 0 : !hint ? available : (codex || omp) && !v.flashText ? Math.min(180, Math.max(0, available - 80)) : 0;
  const shown = [];
  for (const x of list) {
    const w = STATUS_W(x.text);
    if (w > room && shown.length < list.length) break;
    room -= w + 4;
    shown.push(x);
  }
  const extra = list.length - shown.length + v.hiddenStatuses().length;
  v.footerStatuses = { shown: shown.map((x) => x.key), extra }; // (the dump)
  const chips = shown.map((x) => {
    const short = [...x.text].length > STATUS_MAX ? [...x.text].slice(0, STATUS_MAX - 1).join("") + "…" : x.text;
    return chipEl(`status-${x.key}`, t, { tip: `${STATUS_LABELS[x.key] ?? x.key}: ${x.text}` }).h(24).px(6).text_size(11.5).cursor_pointer().hover((st) => st.bg(t.hover))
      .child(spans(short === x.text ? x.spans : [{ text: short }], t, t.dim));
  });
  if (extra > 0) chips.push(chipEl("status-more", t, { tip: "All statuses", active: v.statusesOpen }).h(24).px(6).text_size(11.5)
    .cursor_pointer().hover((st) => st.bg(t.hover).text_color(t.foreground)).child(`+${extra}`));
  // The chips are the popover's trigger: a click on any lists them all (and hides some).
  if (chips.length) {
    const open = Boolean(v.statusesOpen);
    left.push(Popover.new("statuses").anchor("bottom_left").open(open)
      .on_open_change((on, cx) => v.setStatusesOpen(on, cx))
      .trigger(h_flex().id("statuses").gap(2).items_center().children(chips))
      .when(open, (e) => e.content(statusesPopover(v, t))));
  }
  if (hint) {
    const isFlash = Boolean(v.flashText?.text);
    const flashRaw = v.flashText?.text ?? null;
    left.push(div().id("under-hint").flex_1().min_w(0).px(6).truncate().text_size(11.5).text_color(hintColor ?? t.dim)
      .tooltip(isFlash ? `${hint} · click to copy` : hint)
      .when(isFlash, (e) => e.cursor_pointer()
        .on_click((_e, cx) => {
          cx.stop_propagation();
          v.copy?.("flash", flashRaw, cx);
          v.flash?.("Copied message", cx);
        })
        .on_mouse_down("right", (_e, cx) => {
          cx.stop_propagation();
          v.openMessageMenu?.({ it: null, text: flashRaw });
        }))
      .child(hint));
    drawn.push("hint");
  }
  return h_flex().id("under-row").w_full().h(26).gap(8).items_center().overflow_hidden()
    .child(h_flex().flex_1().min_w(leadWidth).gap(2).items_center().overflow_hidden()
      .when(leadEls.length > 0, (el) => el.child(h_flex().id("under-lead").flex_none().gap(0).items_center().mr(2).children(leadEls)))
      .children(left))
    .child(h_flex().flex_none().gap(0).items_center().children(right));
}

// The composer's + (bottom left, as the Claude app has it): what can go into a message: uploaded files
// (native file picker), a workspace file mention (@), a command (/), or an image from the clipboard.
export function plusButton(v, t, { side = 30 } = {}) {
  const open = Boolean(v.plusOpen);
  const item = (id, name, label, hint) => h_flex().id(`plus-${id}`).h(30).px(8).gap(10).items_center().rounded(7).cursor_pointer().text_size(13)
    .hover((s) => s.bg(t.hover)).on_click((_e, cx) => v.control(`plus:${id}`, cx))
    .child(icon(name, 14).text_color(t.muted)).child(div().flex_1().child(label))
    .child(div().text_size(11.5).text_color(t.dim).child(hint));
  return Popover.new("plus").anchor("bottom_left").open(open)
    .on_open_change((on, cx) => v.setPlusOpen(on, cx))
    .trigger(h_flex().id("compose-plus").w(side).h(side).flex_none().rounded(side > 26 ? 8 : 6).items_center().justify_center().cursor_pointer()
      .text_color(open ? t.foreground : t.muted).when(open, (e) => e.bg(t.hover))
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Add to the message")
      .child(icon("plus", 16)))
    .when(open, (e) => e.content(surface(t).w(244)
      .child(item("upload", "file-plus", "Upload files…", ""))
      .child(item("upload-md", "file-text", "Upload & convert (MD)…", "OCR"))
      .child(item("file", "at-sign", "Mention a file", "@"))
      .when(Boolean(v.memory && !v.peekMode && !v.sub && !v.sharedChat && !v.remoteMachine?.()), el => el.child(item("drafts", "file-text",
        v.memory.enabled() ? "Stop and clear saved drafts" : "Save drafts on this PC", "")))
      .child(item("command", "square-slash", "Commands", "/"))
      .child(item("image", "image", "Paste an image", MAC ? "⌘V" : "Ctrl+V"))));
}

// The mic (where the Claude app has it): starts or stops the desktop's dictation, the toggle Omarchy's
// dictation keys run (omarchy-dictation), which types into the composer. None where there isn't one.
export function micButton(v, t, { side = 30 } = {}) {
  if (!v.dictation) return null;
  return h_flex().id("compose-mic").w(side).h(side).flex_none().rounded(side > 26 ? 8 : 6).items_center().justify_center().cursor_pointer()
    .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Dictate (starts or stops dictation)")
    .on_click((_e, cx) => v.control("dictate", cx)).child(icon("mic", 15));
}


const STATUS_LABELS = {
  "codex-mode": "Mode",
  "codex-tier": "Service tier",
  "codex-limits": "Usage limits",
  "codex-tip": "Codex tip",
  "omp:billing": "Billing",
  "omp:modes": "Mode",
  "omp:tps": "Speed",
};
function statusesPopover(v, t) {
  const all = v.store.state.statuses.filter((x) => spansText(x.spans).trim());
  const hidden = new Set(v.hiddenStatuses().map((x) => x.key));
  const rows = all.filter((x) => v.showHidden || !hidden.has(x.key)).map((x) => {
    const off = hidden.has(x.key);
    return h_flex().id(`st-row-${x.key}`).min_h(30).px(8).py(4).gap(10).items_start().rounded(7).hover((s) => s.bg(t.hover))
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(div().text_size(11).text_color(t.dim).child(STATUS_LABELS[x.key] ?? x.key))
        .child(div().text_size(12).opacity(off ? 0.5 : 1).child(spans(x.spans, t, t.foreground))))
      .child(div().id(`st-hide-${x.key}`).mt(2).p(3).rounded(5).cursor_pointer().text_color(t.dim).hover((s) => s.text_color(t.foreground).bg(t.raised))
        .tooltip(off ? "Show in the footer" : "Hide from the footer")
        .on_click((_e, cx) => v.control(`status:${off ? "show" : "hide"}:${x.key}`, cx)).child(icon(off ? "eye" : "eye-off", 12)));
  });
  return surface(t).w(340).max_h(360)
    .child(div().px(8).pt(4).pb(2).text_size(11).text_color(t.dim).child("Status"))
    .children(rows)
    .when(hidden.size > 0, (e) => e.child(h_flex().id("st-show-hidden").h(28).px(8).items_center().rounded(7).cursor_pointer().text_size(11.5).text_color(t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => v.control("status:toggle-hidden", cx))
      .child(v.showHidden ? "Hide the hidden ones" : `Show hidden (${hidden.size})`)));
}

// A widget's summary: its first line that says something (not only
// box-drawing, dashes or blanks).
const DECOR = /^[\s\u2500-\u259f\-=_~*·•.:|+#]*$/;
const RULED = /^[\u2500-\u259f\-=_~]{2,}.*[\u2500-\u259f\-=_~]{2,}$/; // "── queue ──": a heading rule
export function widgetSummary(w) {
  const line = w.lines.map((l) => spansText(l).trim()).find((x) => x && !DECOR.test(x) && !RULED.test(x));
  return line ?? w.key;
}

// Widgets (setWidget). All closed: one quiet line of their summaries.
// One open: a tray, each widget a row (summary, key dim) that opens to its lines.
export function widgetTray(v, list, t) {
  if (!list.length) return null;
  if (!list.some((w) => v.widgetOpen(w.key))) {
    return h_flex().w_full().h(22).px(6).gap(6).items_center().text_size(11.5).text_color(t.dim)
      .children(list.map((w, i) => h_flex().id(`widget-${w.key}`).min_w(0).gap(5).items_center().px(4).rounded(5).cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.muted)).tooltip(`${w.key} · click to open`)
        .on_click((_e, cx) => v.control(`widget:${w.key}`, cx))
        .child(icon("chevron-right", 10)).child(div().min_w(0).truncate().child(widgetSummary(w)))));
  }
  return v_flex().w_full().rounded(10).border_1().border_color(t.border).bg(t.surface).overflow_hidden()
    .children(list.map((w, i) => {
      const open = v.widgetOpen(w.key);
      return v_flex().when(i > 0, (e) => e.border_t_1().border_color(alpha(t.border, 0.6)))
        .child(h_flex().id(`widget-${w.key}`).h(28).px(10).gap(8).items_center().cursor_pointer().text_size(12)
          .hover((s) => s.bg(t.hover)).on_click((_e, cx) => v.control(`widget:${w.key}`, cx))
          .child(icon(open ? "chevron-down" : "chevron-right", 11).text_color(t.dim))
          .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(open ? "" : widgetSummary(w)))
          .child(div().flex_none().text_size(10.5).text_color(t.dim).child(w.key)))
        .when(open, (e) => e.child(v_flex().px(10).pb(8).pl(29).gap(1).text_size(12).children(w.lines.map((l) => spans(l, t, t.muted)))));
    }));
}

// Queued steers and follow-ups: [label, text]. A subagent's report (an
// `hc send`, queue.steeringFrom / followUpFrom in protocol v3.1, else the
// text's `<hc from=…>` envelope) says so: "Report from t7 review".
export function queueLabels(s) {
  const label = (k, x, from) => {
    const env = unwrapHc(x);
    const who = from ?? env.from;
    return who ? [`Report from ${who}`, (env.from ? env.text : x).trim()] : [k, x];
  };
  return [...s.queue.steering.map((x, i) => label("Steer", x, s.queue.steeringFrom?.[i])),
    ...s.queue.followUp.map((x, i) => label("Follow-up", x, s.queue.followUpFrom?.[i]))];
}

// The two lanes just above the composer (protocol v3.2), each first in,
// first out: steering (blue, the agent's next turn), then the follow-ups
// (yellow, after this run). A row the host can take back (queue.*Removable)
// opens for editing on a click, and has ⇄ (to the other lane) and ×.
// A report's row says who sent it. A message of several lines shows its first
// ones, each on its own line, and "Show all" opens the rest in place.
export function queueChips(v, s, t) {
  const q = s.queue ?? {};
  const mono = monoFont();
  const upTargetId = v.upQueuedId?.() ?? null;
  const canForkQueue = Boolean(q.forkable) && !v.sub;
  const forkNative = q.forkNative !== false;
  const forkingId = v.queueForkingId ?? null;
  const width = v.colW?.() ?? 720;
  // The lanes take a share of the pane at most, then scroll: the composer under them stays in view.
  const paneH = v.height > 0 ? v.height / appZoom() : 0;
  const lanesH = paneH ? Math.max(120, Math.round(paneH * 0.4)) : 480;
  const openH = Math.min(220, Math.max(54, lanesH - 80));
  const lane = (kind, texts, ids, removable, from, color, iconName, title, { sendNow = false, kinds = null, replies = null } = {}) => {
    if (!texts?.length) return null;
    const rows = texts.map((x, i) => {
      const id = ids?.[i] ?? null;
      const can = Boolean(id && removable?.[i]);
      const rowKind = kinds?.[i] ?? "message";
      const isTab = rowKind === "tab";
      const isBang = rowKind === "bang";
      const canEdit = can && !isTab;
      const isUpTarget = canEdit && id === upTargetId;
      const canMove = can && !isTab && !isBang;
      const canFork = can && canForkQueue && !isTab && !isBang;
      const isForking = Boolean(id && forkingId === id);
      const env = unwrapHc(x);
      const who = from?.[i] ?? env.from;
      const text = (env.from ? env.text : x).trim();
      const btn = (name, tip, what) => div().id(`queued-${name}-${kind}-${i}`).flex_none().p(3).rounded(5).cursor_pointer().text_color(t.dim)
        .hover((st) => st.text_color(t.foreground).bg(t.hover)).tooltip(tip)
        .on_click((_e, cx) => { cx.stop_propagation(); v.control(`queue:${what}:${id}`, cx); })
        .child(icon(name === "move" ? "arrow-left-right" : "x", 11.5));
      const forkTip = forkNative
        ? "Fork conversation to a new tab and send this immediately"
        : "Open a new tab linked to this transcript and send immediately";
      const forkBtn = canFork ? h_flex().id(`queued-fork-${kind}-${i}`).flex_none().h(20).px(6).gap(4).items_center().rounded(5)
        .bg(alpha(color, 0.14)).text_size(11).font_medium().text_color(color)
        .when(isForking, (e) => e.opacity(0.75))
        .when(!isForking, (e) => e.cursor_pointer().hover((st) => st.bg(alpha(color, 0.24)).text_color(t.foreground))
          .tooltip(forkTip)
          .on_click((_e, cx) => { cx.stop_propagation(); v.control(`queue:fork:${id}`, cx); }))
        .child(isForking ? spinner(10, color) : icon("git-branch", 10))
        .child(isForking ? "Forking…" : "Fork") : null;
      const editBtn = canEdit ? h_flex().id(`queued-edit-${kind}-${i}`).flex_none().h(20).px(6).gap(4).items_center().rounded(5).cursor_pointer()
        .bg(alpha(color, 0.14)).text_size(11).font_medium().text_color(color)
        .hover((st) => st.bg(alpha(color, 0.24)).text_color(t.foreground))
        .tooltip(isUpTarget ? "Put back in the composer to edit (↑)" : "Put back in the composer to edit")
        .on_click((_e, cx) => { cx.stop_propagation(); v.control(`queue:edit:${id}`, cx); })
        .child(icon("pencil", 10))
        .child("Edit") : null;
      const runNowBtn = can && isTab ? h_flex().id(`queued-run-now-${kind}-${i}`).flex_none().h(20).px(6).gap(4).items_center().rounded(5).cursor_pointer()
        .bg(alpha(color, 0.14)).text_size(11).font_medium().text_color(color)
        .hover((st) => st.bg(alpha(color, 0.24)).text_color(t.foreground))
        .tooltip("Open and run in a new tab now")
        .on_click((_e, cx) => { cx.stop_propagation(); v.control(`queue:run-now:${id}`, cx); })
        .child(icon("terminal", 10))
        .child("Run now") : null;
      const cmd = isTab || isBang;
      const pre = queuePreview(text, { cols: Math.floor((width - (can ? 170 : 24)) / (cmd ? 7 : 6.4)) });
      const openKey = `queued:${kind}:${id ?? `${text.length}-${text.slice(0, 48)}`}`;
      const open = pre.long && Boolean(v.expanded?.has(openKey));
      const block = pre.lines.length > 1 || pre.long;
      const more = pre.long ? h_flex().child(h_flex().id(`queued-more-${kind}-${i}`).h(18).gap(4).items_center().text_size(11).text_color(color).cursor_pointer()
        .hover((st) => st.text_color(t.foreground))
        .on_click((_e, cx) => { cx.stop_propagation(); v.toggle(openKey, cx); })
        .child(icon(open ? "chevron-up" : "chevron-down", 10.5))
        .child(open ? "Show less" : pre.total > 1 ? `Show all · ${plural(pre.total, "line")}` : "Show all")) : null;
      // Opened, its text can be selected, so a click there doesn't take it back for editing (Edit does).
      const said = open
        ? [div().id(`queued-text-${kind}-${i}`).w_full().max_h(openH).overflow_y_scroll().cursor_text()
          .child(selectablePlain(`queued-tv-${kind}-${i}`, text, { itemId: openKey, onSelect: (vid, sel, meta, cx) => v.onTextSelection?.(vid, sel, meta, cx) }))]
        : pre.lines.map((line) => div().w_full().min_w(0).truncate().child(line));
      const words = v_flex().flex_1().min_w(0).when(block, (e) => e.line_height("18px"))
        .when(cmd, (e) => e.font_family(mono).text_size(11.5)).text_color(t.foreground)
        .when(Boolean(who) && block, (e) => e.child(div().w_full().truncate().text_color(t.dim).child(`Report from ${who}`)))
        .children(said)
        .when(Boolean(more), (e) => e.child(more));
      const row = h_flex().id(`queued-${kind}-${i}`).min_h(26).pl(10).pr(4).gap(6).items_center().text_size(12)
        .when(block, (e) => e.items_start().pt(i > 0 ? 5 : 1).pb(6))
        .when(i > 0, (e) => e.border_t_1().border_color(alpha(color, 0.18)))
        .when(canEdit && !open, (e) => e.cursor_pointer().hover((st) => st.bg(alpha(color, 0.1))).tooltip(isUpTarget ? "Click or press ↑ to edit it in the composer" : "Click to edit it in the composer")
          .on_click((_e, cx) => v.control(`queue:edit:${id}`, cx)))
        .when(isTab, (e) => e.child(h_flex().flex_none().gap(4).items_center().text_size(11).text_color(t.dim).child(icon("terminal", 11)).child("New tab")))
        .when(isBang, (e) => e.child(icon("terminal", 11).text_color(t.dim)))
        .when(Boolean(who) && !block, (e) => e.child(div().flex_none().text_color(t.dim).child(`Report from ${who}`)))
        .child(words)
        .when(can, (e) => e.child(h_flex().flex_none().h(20).gap(6).items_center()
          .when(Boolean(runNowBtn), (x) => x.child(runNowBtn))
          .when(Boolean(forkBtn), (x) => x.child(forkBtn))
          .when(Boolean(editBtn), (x) => x.child(editBtn))
          .when(canMove, (x) => x.child(btn("move", kind === "steer" ? "Move to the follow-ups (after this run)" : "Steer with it now (next turn)", "move")))
          .child(btn("remove", "Remove from the queue", "remove"))));
      const reply = replies?.[i];
      return reply ? v_flex().w_full().child(row).child(div().w_full().px(10).pt(2).pb(8).child(quickReplyView(reply, id ?? `${kind}-${i}`, t, { size: 12, lineH: 18, waiting: true }))) : row;
    });
    const sending = Boolean(v.sendingNow);
    const enterKey = keyHint("steer");
    const enterLabel = enterKey === "↩" ? "Enter" : enterKey;
    const sendTip = withKey(
      enterLabel ? `Send queued message immediately (${enterLabel} when empty)` : "Send queued message immediately",
      "sendNow",
    );
    const sendBtn = sendNow ? h_flex().id(`queued-send-now-${kind}`).flex_none().h(18).px(6).gap(4).items_center().rounded(5)
      .bg(alpha(color, 0.16)).text_color(color).font_medium()
      .when(sending, (e) => e.opacity(0.75))
      .when(!sending, (e) => e.cursor_pointer().hover((st) => st.bg(alpha(color, 0.28)).text_color(t.foreground))
        .tooltip(sendTip)
        .on_click((_e, cx) => { cx.stop_propagation(); v.control("queue:send-now", cx); }))
      .child(sending ? spinner(10, color) : icon("arrow-up", 10.5))
      .child(sending ? "Sending…" : "Send immediately") : null;
    return v_flex().w_full().flex_none().rounded(10).border_1().border_color(alpha(color, 0.35)).bg(alpha(color, 0.07)).overflow_hidden()
      .child(h_flex().h(24).pl(10).pr(sendBtn ? 4 : 10).gap(6).items_center().text_size(11).text_color(color)
        .child(icon(iconName, 11))
        .child(div().min_w(0).truncate().child(title))
        .when(texts.length > 1, (e) => e.child(div().flex_none().text_color(t.dim).child(`· ${texts.length}`)))
        .when(Boolean(sendBtn), (e) => e.child(div().flex_1()).child(sendBtn)))
      .children(rows);
  };
  const steer = lane("steer", q.steering, q.steeringIds, q.steeringRemovable, q.steeringFrom, t.ansi4, "corner-up-right", "Steer: next turn", { sendNow: Boolean(q.steeringSendNow), replies: q.steeringReplies });
  const follow = lane("followUp", q.followUp, q.followUpIds, q.followUpRemovable, q.followUpFrom, t.ansi3, "clock", "Follow-up: after this run", { kinds: q.followUpKinds });
  if (!steer && !follow) return null;
  return v_flex().id("queue-lanes").w_full().max_h(lanesH).overflow_y_scroll().gap(6).children([steer, follow].filter(Boolean));
}

// Header strip inside the top of the composer card while editing a queued steer or follow-up:
// keeps the lane visible and offers a 1-click Delete action to discard it cleanly.
export function editingQueuedBar(v, t, { compact = true, working = false } = {}) {
  const edit = v.editingQueued;
  if (!edit) return null;
  const lane = edit.lane === "followUp" ? "followUp" : "steer";
  const color = lane === "followUp" ? t.ansi3 : t.ansi4;
  const iconName = lane === "followUp" ? "clock" : "corner-up-right";
  const enterKey = keyHint("steer");
  const enterLabel = !enterKey || enterKey === "↩" ? "Enter" : enterKey;
  const empty = !String(v.composer?.value ?? "").trim() && !(v.composer?.chips?.length > 0);
  const { title, hint, count } = editingQueuedCopy(edit, { working, empty, enterLabel });
  const stopDown = (_e, cx) => cx.stop_propagation();
  const delTip = count > 1 ? "Delete these queued messages" : "Delete this queued message";
  const delBtn = h_flex().id("composer-edit-delete").flex_none().h(20).px(7).gap(4).items_center().rounded(5).cursor_pointer()
    .bg(alpha(t.ansi1, 0.12)).text_size(11).font_medium().text_color(t.ansi1)
    .hover((st) => st.bg(alpha(t.ansi1, 0.24)).text_color(t.foreground))
    .tooltip(delTip)
    .on_mouse_down("left", stopDown)
    .on_click((_e, cx) => { cx.stop_propagation(); v.control("queue:edit-delete", cx); })
    .child(icon("x", 10.5))
    .child("Delete");
  return h_flex().id("composer-edit-bar").w_full().min_h(28).pl(12).pr(6).py(4).gap(6).items_center()
    .rounded_t(compact ? 13 : 17)
    .border_b_1().border_color(alpha(color, 0.22))
    .bg(alpha(color, 0.08))
    .child(icon(iconName, 11).text_color(color))
    .child(div().flex_none().text_size(11.5).font_medium().text_color(color).child(title))
    .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(`· ${hint}`))
    .child(delBtn);
}

// The plan strip, right above the composer: "2/5", a progress bar and the
// current step. Starts expanded in Antigravity and Codex. Clicking
// toggles the full list above the strip.
export function planStrip(v, s, t) {
  const plan = s.plan;
  if (!plan?.steps?.length) return null;
  const progress = planProgress(plan);
  const { done, total, current, skipped, failed, finished } = progress;
  const working = typeof v.isWorking === "function" ? v.isWorking() : Boolean(v.store?.working?.());
  const blocked = Boolean(s.dialog || v.viewStatus === "blocked");
  const { idle, waiting, countLabel, barTone } = planStripState(progress, { working, blocked });
  const open = v.planOpen;
  const BAR = 56;
  const barColor = barTone === "done" ? t.ansi2
    : barTone === "failed" ? t.ansi1
      : barTone === "waiting" ? (t.ansi3 ?? t.blocked)
        : barTone === "idle" ? t.dim
          : t.accent;
  const headIcon = finished ? "circle-check" : failed > 0 ? "alert" : waiting ? "clock" : "list-checks";
  const headIconColor = finished ? t.ansi2 : failed > 0 ? t.ansi1 : waiting ? (t.ansi3 ?? t.blocked) : t.dim;
  const tip = idle
    ? (open ? "Agent is idle — hide steps" : "Agent is idle — show every step")
    : (open ? "Hide the steps" : "Show every step");
  const head = h_flex().id("plan-strip").h(28).px(10).gap(8).items_center().text_size(12).cursor_pointer()
    .hover((st) => st.bg(t.hover)).tooltip(tip)
    .on_click((_e, cx) => v.control("plan", cx))
    .child(icon(headIcon, 12).text_color(headIconColor))
    .child(div().flex_none().text_color(waiting ? (t.ansi3 ?? t.blocked) : idle ? t.dim : t.muted).child(countLabel))
    .child(div().flex_none().w(BAR).h(4).rounded(2).bg(alpha(t.muted, 0.2))
      .child(div().h_full().rounded(2).w(Math.round((BAR * done) / total)).bg(barColor)))
    .when(failed > 0, (e) => e.child(div().flex_none().text_color(t.ansi1).child(`· ${failed} failed`)))
    .when(skipped > 0, (e) => e.child(div().flex_none().text_color(t.dim).child(`· ${skipped} skipped`)))
    .child(div().flex_1().min_w(0).truncate().text_color(idle ? t.muted : t.foreground).child(finished ? "" : current ?? ""))
    .child(icon(open ? "chevron-down" : "chevron-up", 11).text_color(t.dim));
  return v_flex().w_full().rounded(10).border_1().border_color(t.border).bg(t.surface).overflow_hidden()
    .when(open, (e) => e.child(div().id("plan-steps").max_h(240).overflow_y_scroll().px(12).py(10).border_b_1().border_color(alpha(t.border, 0.6))
      .child(planSteps(plan, t, {
        idle,
        idPrefix: "plan-strip",
        c: { onSelect: (vid, sel, meta, cx) => v.onTextSelection?.(vid, sel, meta, cx) },
      }))))
    .child(head);
}

const CLOCK_CACHE = new Map();
const CLOCK_CACHE_MAX = 128;

function clockTime(ts) {
  const sec = Math.floor(Number(ts) / 1000);
  if (Number.isFinite(sec)) {
    const hit = CLOCK_CACHE.get(sec);
    if (hit !== undefined) return hit;
  }
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, "0");
  const out = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  if (Number.isFinite(sec)) {
    if (CLOCK_CACHE.size >= CLOCK_CACHE_MAX) CLOCK_CACHE.delete(CLOCK_CACHE.keys().next().value);
    CLOCK_CACHE.set(sec, out);
  }
  return out;
}

// Expandable live activity/info scrollback above the composer (Ctrl+O), preserving
// every status/thinking update and tool call of the current or most recent run.
export function activityDrawer(v, s, t, precomputedEntries = null) {
  if (!v.supportsActivity?.() || !v.activityOpen) return null;
  const working = v.store.working();
  const entries = precomputedEntries ?? visibleActivityEntries(s.activityLog, working);
  if (!working && !entries.length) return null;
  const mono = monoFont();
  const hint = keyHint("expandInfo");
  const f = flavorPalette(t);
  const rowIds = activityRowIds(entries);
  const zoom = appZoom();
  const bounds = typeof v.activityLayoutBounds === "function"
    ? v.activityLayoutBounds(zoom)
    : (() => {
        const paneH = v.height > 0 ? v.height / zoom : 0;
        const bottomH = v.bottomH > 0 ? v.bottomH / zoom : 0;
        const measuredH = v.activityMeasuredH > 0 ? v.activityMeasuredH : 0;
        const otherBottomH = v.activityResize?.otherBottomH > 0
          ? v.activityResize.otherBottomH
          : (bottomH > 0 && measuredH > 0 && bottomH > measuredH + 80 ? Math.max(120, Math.round(bottomH - measuredH)) : 160);
        return { paneH, otherBottomH };
      })();
  const sizing = resolveActivityDrawerHeight({
    resize: v.activityResize ?? null,
    pinnedHeight: v.activityHeight ?? null,
    prefHeight: v.prefs?.activityHeight ?? null,
    paneH: bounds.paneH,
    otherBottomH: bounds.otherBottomH,
  });
  const fixedH = sizing.mode === "fixed";
  const activeResize = Boolean(v.activityResize);
  const resizeHover = Boolean(v.activityResizeHover);
  const handleLit = activeResize || resizeHover;
  // While following the bottom of a long activity log (streaming or idle), mount full selectable
  // TextView.markdown widgets on enough newest rows to cover the active scroll viewport
  // and render older off-screen rows as lightweight plain divs. Scrolling up, pressing inside
  // the log, or active text selection restores TextView.markdown everywhere without bursting
  // hundreds of TextView.markdown widgets in one frame when a turn ends.
  const tailRows = Math.max(20, Math.ceil(sizing.height / 16) + 4);
  const markdownFrom =
    entries.length > tailRows + 4
    && v.activityFollow
    && !v.activityPointerDown
    && v.textSelection?.itemId !== "activity"
      ? entries.length - tailRows
      : 0;
  const selectableText = (vid, text, isMono, live, lightweight = false) => {
    if (lightweight) {
      return div().flex_1().min_w(0).cursor_text()
        .when(isMono, (el) => el.font_family(mono).text_size(11.5))
        .text_color(live ? t.foreground : t.muted)
        .when(!live, (el) => el.opacity(0.78))
        .child(text || " ");
    }
    const md = verbatimPlainMarkdown(text) || " ";
    let view = TextView.markdown(vid, md).selectable(true);
    if (typeof view.raw_html === "function") view = view.raw_html(false);
    if (typeof view.on_selection_change === "function") {
      view = view.on_selection_change((sel, cx) => v.onTextSelection?.(vid, sel, { itemId: "activity" }, cx));
    }
    return div().flex_1().min_w(0).cursor_text()
      .when(isMono, (el) => el.font_family(mono).text_size(11.5))
      .text_color(live ? t.foreground : t.muted)
      .when(!live, (el) => el.opacity(0.78))
      .child(view);
  };
  const liveFallback = (() => {
    if (!working) return "No activity info recorded for this turn.";
    const liveText = typeof s.activityText === "string" && s.activityText.trim() ? s.activityText.trim() : null;
    if (liveText) return liveText;
    if (s.swarm && !s.swarm.done && Array.isArray(s.swarm.members)) {
      const lead = s.swarm.members.find((m) => !m.role_worker && !m.killed && m.name !== "coordinator" && m.status === "blocked")
        ?? s.swarm.members.find((m) => !m.role_worker && !m.killed && m.name !== "coordinator" && m.status === "working" && m.activity)
        ?? s.swarm.members.find((m) => !m.role_worker && !m.killed && m.name !== "coordinator" && m.status === "working")
        ?? null;
      if (lead) {
        const detail = lead.status === "blocked" ? (lead.failure?.message || lead.activity || "Needs approval") : (lead.activity || "Working…");
        return `@${lead.name} · ${detail}`;
      }
    }
    return "Waiting for activity updates…";
  })();
  const rows = entries.length
    ? entries.map((e, i) => {
      const newest = i === entries.length - 1;
      const live = newest && working;
      const lightweight = i < markdownFrom;
      const isTool = e.kind === "tool";
      const sp = isTool ? toolVerb(e.text) : null;
      const kind = sp?.kind ?? "generic";
      const verbCol = f.tool(kind);
      const vid = rowIds[i];
      const mark = live
        ? div().flex_none().pt(3).child(spinner(10, t.working))
        : isTool
          ? div().flex_none().pt(3).child(icon(ACTIVITY_ICON[kind] ?? "wrench", 10).text_color(verbCol))
          : div().flex_none().pt(6).child(div().size(4).rounded(2).bg(live ? f.thinking : f.thinkingRail));
      const body = sp && sp.rest
        ? h_flex().flex_1().min_w(0).gap(5).items_start().font_family(mono).text_size(11.5)
            .child(div().flex_none().font_medium().text_color(verbCol).child(sp.verb))
            .child(selectableText(vid, sp.rest, true, live, lightweight))
        : selectableText(vid, e.text, isTool, live, lightweight);
      return h_flex().id(`act-entry-${i}`).flex_none().w_full().min_w(0).gap(8).items_start().text_size(12).line_height("17px")
        .on_mouse_down("right", (_ev, cx) => { cx.stop_propagation(); v.openActivityMenu?.(e.text, cx); })
        .child(div().flex_none().font_family(mono).text_size(10.5).pt(1).text_color(t.dim).child(e.ts == null ? "Now" : clockTime(e.ts)))
        .child(mark)
        .child(body);
    })
    : [div().text_size(12).text_color(t.dim).child(liveFallback)];
  const copiedAll = Boolean(v.copiedAt?.has?.("activity:all"));
  let lastAssistant = null;
  const items = v.store?.items;
  if (!working && Array.isArray(items)) {
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i]?.kind === "assistant") { lastAssistant = items[i]; break; }
    }
  }
  const endedKind = working ? null
    : (s.phase === "error" || lastAssistant?.stopReason === "error") ? "error"
      : lastAssistant?.stopReason === "aborted" ? "stopped"
        : entries.length > 0 ? "done" : null;
  const headIcon = working ? spinner(11, t.working)
    : endedKind === "error" ? icon("alert", 12).text_color(t.ansi1)
      : endedKind === "done" ? icon("check", 12).text_color(t.ansi2)
        : icon("info", 12).text_color(f.bullet);
  const headStatus = endedKind === "error" ? { text: "· Error", color: t.ansi1 }
    : endedKind === "stopped" ? { text: "· Stopped", color: t.dim }
      : endedKind === "done" ? { text: "· Done", color: t.ansi2 }
        : null;
  const head = h_flex().id("activity-strip").h(28).px(10).gap(8).items_center().text_size(12).cursor_pointer()
    .border_t_1().border_color(alpha(t.border, 0.6))
    .hover((st) => st.bg(t.hover)).tooltip(withKey("Collapse activity log", "expandInfo"))
    .on_click((_e, cx) => v.control("activity:toggle", cx))
    .child(headIcon)
    .child(div().flex_none().font_medium().text_color(working ? f.thinking : t.muted).child("Activity"))
    .when(entries.length > 0, (el) => el.child(div().flex_none().text_size(11.5).text_color(t.dim).child(`· ${plural(entries.length, "update")}`)))
    .when(Boolean(headStatus), (el) => el.child(div().flex_none().text_size(11.5).text_color(headStatus.color).child(headStatus.text)))
    .child(div().flex_1())
    .when(entries.length > 0, (el) => el.child(h_flex().id("activity-copy-all").flex_none().h(20).px(5).gap(4).items_center().rounded(5).cursor_pointer()
      .text_size(11).text_color(copiedAll ? t.ansi2 : t.dim)
      .hover((st) => st.bg(t.hover).text_color(copiedAll ? t.ansi2 : t.foreground))
      .tooltip(copiedAll ? "Copied activity log" : "Copy all activity")
      .on_click((_e, cx) => { cx.stop_propagation(); v.control("activity:copy", cx); })
      .child(icon(copiedAll ? "check" : "copy", 11))
      .when(copiedAll, (x) => x.child("Copied"))))
    .when(!v.activityFollow && entries.length > 1, (el) => el.child(div().id("activity-latest").px(6).py(1).rounded(5).text_size(11).text_color(t.accent)
      .hover((st) => st.bg(t.hover)).on_click((_e, cx) => { cx.stop_propagation(); v.control("activity:latest", cx); }).child("↓ Latest")))
    .when(Boolean(hint), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(hint)))
    .child(icon("chevron-down", 11).text_color(t.dim));
  const finishResize = (_e, cx) => {
    const r = v.activityResize;
    if (!r) return;
    v.activityResize = null;
    if (r.moved) {
      v._activityResizeTapAt = 0;
      if (r.otherBottomH > 0) v._activityOtherBottomH = r.otherBottomH;
      const finalH = clampActivityHeight(r.height, { paneH: r.paneH, otherBottomH: r.otherBottomH });
      if (finalH != null) {
        if (typeof v.setActivityHeight === "function") v.setActivityHeight(finalH, cx);
        else v.activityHeight = finalH;
      }
      if (v.activityFollow && entries.length > 0) v.activityScroll?.scroll_to_item?.(entries.length - 1);
    }
    cx?.notify?.();
  };
  const moveResize = (e, cx) => {
    const r = v.activityResize;
    if (!r) return;
    if (isLeftDragReleased(e)) {
      finishResize(e, cx);
      return;
    }
    const posY = Number(e?.position?.y);
    if (!Number.isFinite(posY)) return;
    const rawDy = posY - r.startY;
    if (!r.moved && Math.abs(rawDy) < ACTIVITY_RESIZE_DRAG_THRESHOLD) return;
    const z = appZoom();
    const logicalDy = rawDy / z;
    // Never jump an already-compact auto-fit drawer taller when dragging downward.
    if (!r.moved && r.startH < ACTIVITY_HEIGHT_MIN && logicalDy > 0) return;
    const wasMoved = r.moved;
    r.moved = true;
    const livePaneH = v.height > 0 ? v.height / z : r.paneH;
    r.paneH = livePaneH;
    const nextH = clampActivityHeight(r.startH - logicalDy, { paneH: livePaneH, otherBottomH: r.otherBottomH }, r.minH);
    if (nextH != null && (nextH !== r.height || !wasMoved)) {
      r.height = nextH;
      if (v.activityFollow && entries.length > 0) v.activityScroll?.scroll_to_item?.(entries.length - 1);
      cx?.notify?.();
    }
  };
  const startResize = (e, cx) => {
    cx?.stop_propagation?.();
    const now = Date.now();
    const clickCount = Number(e?.click_count) || 0;
    const rapidTap = Boolean(v._activityResizeTapAt && now - v._activityResizeTapAt <= ACTIVITY_RESIZE_DOUBLE_TAP_MS);
    if (clickCount >= 2 || rapidTap) {
      v.activityResize = null;
      v._activityResizeTapAt = 0;
      if (typeof v.resetActivityHeight === "function") v.resetActivityHeight(cx);
      else { v.activityHeight = null; cx?.notify?.(); }
      return;
    }
    v._activityResizeTapAt = now;
    const z = appZoom();
    const measuredH = Number.isFinite(v.activityMeasuredH) && v.activityMeasuredH > 0 ? v.activityMeasuredH : null;
    const startH = fixedH ? sizing.height : (measuredH ?? sizing.height);
    const liveBounds = typeof v.activityLayoutBounds === "function" ? v.activityLayoutBounds(z) : bounds;
    v.activityResize = {
      startY: Number(e?.position?.y) || 0,
      startH,
      height: startH,
      minH: Math.min(ACTIVITY_HEIGHT_MIN, Math.max(28, Math.round(startH))),
      paneH: liveBounds.paneH,
      otherBottomH: liveBounds.otherBottomH,
      moved: false,
    };
    cx?.notify?.();
  };
  const resizeHandle = h_flex().id("activity-resize-handle").flex_none().w_full().h(10).items_center().justify_center()
    .cursor_ns_resize()
    .tooltip(sizing.isCustom ? "Drag to resize · Double-click to reset" : "Drag to resize")
    .when(handleLit, (el) => el.bg(alpha(t.accent, activeResize ? 0.12 : 0.06)))
    .on_hover((on, cx) => {
      const next = Boolean(on);
      if (next !== Boolean(v.activityResizeHover)) {
        v.activityResizeHover = next;
        cx?.notify?.();
      }
    })
    .on_mouse_down("left", startResize)
    .when(activeResize, (el) => el.on_window_mouse_move(moveResize))
    .on_window_mouse_up("left", finishResize)
    .child(div().w(activeResize ? 48 : 34).h(3).rounded(2)
      .bg(activeResize ? t.accent : resizeHover ? alpha(t.accent, 0.72) : alpha(t.muted, 0.28)));
  // Use plain overflow_y_scroll() + paired Scrollbar.vertical() rather than overflow_y_scrollbar():
  // gpui-kit's Scrollable wrapper clones max_h() onto both the viewport and inner content box, which clamps
  // content height to max_h and prevents scrolling when entries overflow.
  return v_flex().id("activity-drawer").w_full().rounded(10).border_1()
    .border_color(activeResize ? alpha(t.accent, 0.55) : t.border)
    .bg(t.surface).overflow_hidden()
    .child(resizeHandle)
    .child(v_flex().relative().w_full().when(fixedH, (el) => el.h(sizing.height))
      .child(v_flex().id("activity-log").w_full().min_w(0)
        .when(fixedH, (el) => el.flex_1().min_h(0))
        .when(!fixedH, (el) => el.max_h(sizing.height))
        .overflow_y_scroll().track_scroll(v.activityScroll).pl(10).pr(14).pt(2).pb(8).gap(4)
        .on_size_change((sz) => {
          const h = sz?.height > 0 ? Math.round(sz.height / appZoom()) : 0;
          if (h > 0) v.activityMeasuredH = h;
        })
        .on_mouse_down("left", () => { v.activityPointerDown = true; })
        .on_window_mouse_up("left", () => { v.activityPointerDown = false; })
        .on_scroll_wheel((e, cx) => {
          if (e.delta.y > 0 && v.activityFollow) {
            v.activityFollow = false;
            cx.notify();
          } else if (e.delta.y < 0 && !v.activityFollow && typeof v.activityScroll?.offset === "function") {
            const off = v.activityScroll.offset();
            const vp = v.activityScroll.viewport_size();
            const ct = v.activityScroll.content_size();
            if (ct.height > 0 && off.y + vp.height - e.delta.y >= ct.height - 8) {
              v.activityFollow = true;
              cx.notify();
            }
          }
        })
        .children(rows))
      .child(Scrollbar.vertical("activity-log").absolute().inset_0()))
    .child(head);
}

// What the agent runs in the background (protocol v3.8, state.background), right above the composer, as Claude Code's
// agents panel shows it under its prompt: "main", then a row per background agent (its type, its task, what it does
// now, the worktree's branch, the time, its tokens) and per workflow run (its name, a bar of the agents that
// answered, done/total, the time, the tokens); the shells and monitors are counted in the heading, as in the TUI's
// footer. An ended task stays a moment, marked. A click on the heading folds the rows. A command Claude Code runs is a
// row of its own (v3.9: its command, its last output line), as under the TUI's ↓; a click on a row opens it under
// itself, as the TUI's tasks list does: a command's output as it grows (Stop, the whole output in the file viewer), an
// agent's last steps, a run's agents (main.js bgOpen, read once a second while open).
export function backgroundStrip(v, s, t) {
  const b = s.background;
  if (!b?.tasks?.length && !b?.shells && !b?.monitors) return null;
  // Codex advertises only a count. Leave its /ps selection and /stop controls in the TUI.
  if (b.shells && !b.tasks.length && v.providerId() === "codex") {
    const label = b.shells === 1 ? "1 background terminal" : `${b.shells} background terminals`;
    return h_flex().id("bg-strip").h(26).px(10).gap(8).items_center().rounded(8).bg(t.surface)
      .text_size(12).text_color(t.muted)
      .child(icon("terminal", 12))
      .child(div().flex_1().min_w(0).truncate().child(label))
      .when(Boolean(v.view), (e) => e.cursor_pointer().hover((st) => st.bg(t.hover))
        .tooltip("Open the Codex terminal and use /ps to inspect running commands")
        .on_click((_e, cx) => v.control("view:terminal", cx))
        .child(div().text_color(t.accent).child("Open terminal ↗")));
  }
  // The host's clock: its time when it sent this, moved on by the time since it came.
  if (v.bgSeen !== b) {
    v.bgSeen = b;
    v.bgSkew = Date.now() - b.at;
  }
  const now = Date.now() - (v.bgSkew ?? 0);
  const rows = bgRows(b, now);
  v.bgShown = rows; // (the dump)
  const open = !v.bgClosed && rows.length > 0;
  const zoom = appZoom();
  const stripW = bgStripWidth(v, zoom);
  // Invalidate any in-flight layout callbacks from a prior render before early-returning while folded.
  const gen = (v.bgMeasureGen = (v.bgMeasureGen ?? 0) + 1);
  v.bgNameNotifyPending = false;
  const mono = monoFont();
  const rollup = !open ? bgFoldedRollup(b) : null;
  const narrowFold = stripW > 0 && stripW < 340;
  const tinyFold = stripW > 0 && stripW < 250;
  const head = h_flex().id("bg-strip").h(26).px(10).gap(8).items_center().text_size(12).cursor_pointer()
    .hover((st) => st.bg(t.hover)).tooltip(open ? "Fold the background tasks" : "Show the background tasks")
    .on_click((_e, cx) => v.control("background", cx))
    .child(icon("bot", 12).text_color(t.dim))
    .child(div().flex_shrink(1).min_w(0).truncate().text_color(t.muted).child(bgSummary(b)))
    .when(Boolean(rollup?.ratio) && !tinyFold, (e) => e.child(div().id("bg-rollup-ratio").flex_none().font_family(mono).text_size(11).text_color(t.dim).child(`· ${rollup.ratio}`)))
    .when(Boolean(rollup?.failed), (e) => e.child(div().id("bg-rollup-failed").flex_none().text_size(11).text_color(t.ansi1).child(tinyFold ? `· ${rollup.failed}!` : `· ${rollup.failed} failed`)))
    .when(Boolean(rollup?.tokens) && !narrowFold, (e) => e.child(div().id("bg-rollup-tokens").flex_none().font_family(mono).text_size(11).text_color(t.dim).child(`· ${rollup.tokens}`)))
    .child(div().flex_1().min_w(0))
    .when(rows.length > 0, (e) => e.child(icon(open ? "chevron-down" : "chevron-up", 11).text_color(t.dim)));
  if (!open) {
    return v_flex().w_full().rounded(10).border_1().border_color(t.border).bg(t.surface).overflow_hidden().child(head);
  }
  const BAR = BG_BAR_W;
  const working = v.store.working();
  if (!(v.bgNameWidths instanceof Map) || v.bgNameZoom !== zoom) {
    v.bgNameWidths = new Map();
    v.bgNameZoom = zoom;
  }
  const nameWidths = v.bgNameWidths;
  bgPruneNameWidths(nameWidths, rows);
  const layout = bgRowLayout(rows, { stripW, nameWidths, barW: BAR });
  // Track distinct names currently contributing to `layout.nameColW` so on_size_change runs in O(1) for non-shrinking or tied rows.
  const maxNames = new Set();
  if (layout.nameColW !== null) {
    for (const r of rows) {
      if (!bgAlignsProgressRow(r) || !r.name) continue;
      const m = nameWidths.get(r.name);
      const eff = Math.min(layout.maxNameW, Number.isFinite(m) && m > 0 ? Math.ceil(m + 0.5) : bgEstimateNameWidth(r.name));
      if (eff >= layout.nameColW) maxNames.add(r.name);
    }
  }
  const bullet = (state) => {
    const color = state === "failed" ? t.ansi1 : state === "stopped" ? t.blocked : state === "done" ? t.ansi2 : t.accent;
    return state === "done" ? icon("check", 11).text_color(color) : state === "failed" || state === "stopped" ? icon("x", 11).text_color(color)
      : div().flex_none().size(7).rounded(4).border_1().border_color(color);
  };
  const openId = v.bgOpenId ?? null;
  const nameEl = (r) => {
    if (r.command) return icon(r.kind === "monitor" ? "eye" : "terminal", 11).text_color(t.dim);
    const color = r.state === "running" ? t.muted : t.dim;
    if (!bgAlignsProgressRow(r) || layout.nameColW === null) {
      return div().flex_none().max_w(layout.maxNameW).truncate().text_color(color).child(r.name);
    }
    const onNameSize = (sz, cx) => {
      if (v.bgNameZoom !== zoom || v.bgMeasureGen !== gen) return;
      const w = sz?.width > 0 ? sz.width / zoom : 0;
      if (!(w > 0)) return;
      const prev = nameWidths.get(r.name);
      // Keep a previously measured wider natural width while a narrow pane temporarily clamps the label.
      const next = w >= layout.maxNameW - 0.5 && prev != null && prev > w ? prev : w;
      if (prev != null && Math.abs(next - prev) <= 0.5) return;
      const prevEff = Math.min(layout.maxNameW, prev != null && prev > 0 ? Math.ceil(prev + 0.5) : bgEstimateNameWidth(r.name));
      const nextEff = Math.min(layout.maxNameW, Math.ceil(next + 0.5));
      nameWidths.set(r.name, next);
      if (v.bgNameNotifyPending) return;
      if (nextEff > layout.nameColW) {
        v.bgNameNotifyPending = true;
        cx?.notify?.();
        return;
      }
      if (nextEff === layout.nameColW || prevEff < layout.nameColW) return;
      maxNames.delete(r.name);
      if (maxNames.size > 0) return;
      if (bgProgressNameWidth(rows, nameWidths, { maxW: layout.maxNameW }) !== layout.nameColW) {
        v.bgNameNotifyPending = true;
        cx?.notify?.();
      }
    };
    const label = div().id(`bg-name:${r.id}:${r.name}`).flex_none().max_w(layout.maxNameW).truncate().text_color(color)
      .on_size_change(onNameSize).child(r.name);
    return h_flex().id(`bg-name-col-${r.id}`).flex_none().w(layout.nameColW).items_center().overflow_x_hidden().child(label);
  };
  const line = (r) => {
    const isOpen = r.id === openId;
    const alignRow = layout.nameColW !== null && bgAlignsProgressRow(r);
    const segs = r.progress !== null ? bgBarSegments(r.done, r.failed, r.total, BAR) : null;
    const doneColor = r.state === "done" ? t.ansi2 : (r.state === "failed" && segs && segs.failedW === 0 ? t.ansi1 : t.accent);
    // An untitled shell/monitor falls back to its activity or kind name so narrow (<340px) rows never render bare icons.
    const rowTitle = r.command ? (r.title || r.activity || r.name) : r.title;
    const rowActivity = r.command && !r.title && r.activity ? "" : r.activity;
    const tip = [r.name, r.title, r.worktree && `worktree ${r.worktree}`, r.activity, r.meta, isOpen ? "Click to close" : "Click to inspect"].filter(Boolean).join(" · ");
    return h_flex().id(`bg-${r.id}`).h(22).px(10).gap(7).items_center().text_size(12).cursor_pointer()
      .when(isOpen, (e) => e.bg(t.hover)).hover((st) => st.bg(t.hover))
      .on_click((_e, cx) => v.control(`bg:open:${r.id}`, cx))
      .tooltip(tip)
      .child(div().flex_none().w(12).flex().justify_center().child(bullet(r.state)))
      .child(nameEl(r))
      .when(Boolean(rowTitle), (e) => e.child(div().id(`bg-title-${r.id}`).flex_shrink(1).min_w(0).max_w(r.command ? 320 : 260).truncate().when(r.command, (x) => x.font_family(mono).text_size(11.5))
        .text_color(r.state === "running" ? t.foreground : t.dim).child(rowTitle)))
      .when(segs !== null, (e) => e.child(h_flex().id(`bg-progress-${r.id}`).flex_none().gap(4).items_center()
        .when(layout.showBar, (bEl) => bEl.child(h_flex().id(`bg-bar-${r.id}`).flex_none().w(BAR).h(4).rounded(2).bg(alpha(t.muted, 0.2)).overflow_hidden()
          .when(segs.doneW > 0, (dEl) => dEl.child(div().id(`bg-bar-done-${r.id}`).h_full().w(segs.doneW).bg(doneColor)))
          .when(segs.failedW > 0, (fEl) => fEl.child(div().id(`bg-bar-failed-${r.id}`).h_full().w(segs.failedW).bg(t.ansi1)))))
        .child(div().id(`bg-ratio-${r.id}`).flex_none().w(layout.ratioW).truncate().font_family(mono).text_size(11)
          .text_color(r.failed > 0 && !layout.showFailedText ? t.ansi1 : t.dim).child(r.ratio))))
      .when(alignRow && segs === null && layout.ratioW > 0, (e) => e.child(div().flex_none().w((layout.showBar ? BAR + 4 : 0) + layout.ratioW)))
      .when(r.failed > 0 && layout.showFailedText, (e) => e.child(div().id(`bg-failed-${r.id}`).flex_none().text_size(11).text_color(t.ansi1).child(`${r.failed} failed`)))
      .when(r.state !== "running" && layout.showStateText, (e) => e.child(div().id(`bg-state-${r.id}`).flex_none().text_size(11)
        .text_color(r.state === "failed" ? t.ansi1 : r.state === "done" ? t.ansi2 : t.blocked).child(r.state)))
      .when(Boolean(r.worktree) && layout.showActivity, (e) => e.child(h_flex().flex_shrink(1).min_w(0).max_w(140).gap(3).items_center().text_size(11).text_color(t.dim)
        .child(icon("git-branch", 10)).child(div().min_w(0).truncate().child(r.worktree))))
      .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(layout.showActivity ? rowActivity : ""))
      .when(layout.showElapsed, (e) => e.child(div().id(`bg-elapsed-${r.id}`).flex_none().w(BG_ELAPSED_W).text_right().font_family(mono).text_size(11)
        .text_color(r.state === "failed" ? t.ansi1 : t.dim).child(r.elapsed)))
      .when(layout.showTokens, (e) => e.child(div().id(`bg-tokens-${r.id}`).flex_none().w(BG_TOKENS_W).text_right().font_family(mono).text_size(11)
        .text_color(t.dim).child(r.tokensLabel ?? "")));
  };
  const main = h_flex().id("bg-main").h(22).px(10).gap(7).items_center().text_size(12)
    .child(div().flex_none().w(12).flex().justify_center().child(div().size(7).rounded(4).bg(working ? t.accent : t.muted)))
    .child(div().text_color(t.foreground).child("main"))
    .child(div().text_size(11.5).text_color(t.dim).child(working ? "working" : "idle"));
  const shownOpen = rows.some((r) => r.id === openId);
  const rowsAndDetail = rows.flatMap((r) => (r.id === openId ? [line(r), bgDetail(v, r, t, mono, now, stripW)] : [line(r)]));
  return v_flex().w_full().rounded(10).border_1().border_color(t.border).bg(t.surface).overflow_hidden()
    .child(v_flex().relative().w_full().border_b_1().border_color(alpha(t.border, 0.6))
      .child(v_flex().id("bg-rows").w_full().min_w(0).py(4).pr(4).max_h(shownOpen ? 380 : 200).overflow_y_scroll()
        .child(main).children(rowsAndDetail))
      .child(Scrollbar.vertical("bg-rows").absolute().inset_0()))
    .child(head);
}

// An opened row (backgroundStrip): what it did so far, read from the host once a second (main.js bgFetch).
function bgDetail(v, r, t, mono, now, stripW = 0) {
  const d = v.bgDetail?.id === r.id ? v.bgDetail : null;
  // As many lines as the box shows without scrolling (12 × 17 px under its 240): the newest at its foot.
  const lines = d && !d.error ? bgDetailLines(d, 12, now) : [];
  const canCopy = bgDetailCanCopy(d);
  const copied = Boolean(v.copiedAt?.has?.(`bg-detail:${r.id}`));
  const compactActions = stripW > 0 && stripW < 340;
  const copyIsOutput = d?.kind === "shell" || d?.kind === "monitor" || (!d?.agents?.length && !d?.steps?.length);
  const copyTip = copyIsOutput && d?.cut
    ? "Copy tail buffer (includes lines above this preview; earlier output excluded)"
    : copyIsOutput
      ? "Copy command and output buffer (may include lines above this preview)"
      : "Copy background task details";
  const button = (id, label, iconName, what, { color = t.muted, tip = label } = {}) => {
    const base = div().id(id).h(22).flex_none().rounded(6).flex().items_center().justify_center().text_size(11.5).text_color(color)
      .cursor_pointer().hover((st) => st.bg(t.hover).text_color(t.foreground)).tooltip(tip).on_click((_e, cx) => v.control(what, cx));
    return compactActions ? base.w(24).child(icon(iconName, 11)) : base.px(8).child(label);
  };
  const command = r.command && d?.title;
  const body = lines.length
    ? v_flex().children(lines.map((l, i) => {
      if (l.kind === "output") return div().id(`bgl-${i}`).font_family(mono).text_size(11.5).line_height("17px").text_color(t.muted).truncate().child(l.text || " ");
      if (l.kind === "tool") return h_flex().gap(6).items_center().text_size(11.5).text_color(t.muted)
        .child(icon("wrench", 10).text_color(t.dim)).child(div().min_w(0).truncate().font_family(mono).child(l.text));
      if (l.kind === "text") return div().text_size(12).text_color(t.foreground).truncate().child(l.text);
      // A run's agent (1-line compact row: state, optional phase, label, live tool call, running elapsed).
      const agentIcon = l.kind === "running"
        ? spinner(10, t.working ?? t.accent)
        : icon(l.kind === "failed" || l.kind === "stopped" ? "x" : "check", 10).text_color(l.kind === "failed" ? t.ansi1 : l.kind === "stopped" ? t.blocked : t.ansi2);
      return h_flex().id(`bgl-${i}`).gap(6).items_center().text_size(12)
        .child(agentIcon)
        .when(Boolean(l.phase), (e) => e.child(div().flex_shrink(1).min_w(0).max_w(120).truncate().text_size(11).text_color(t.dim).child(l.phase)))
        .child(div().flex_shrink(1).min_w(0).max_w(220).truncate().text_color(l.kind === "running" ? t.foreground : t.dim).child(l.text))
        .child(div().flex_1().min_w(0).truncate().font_family(mono).text_size(11).text_color(t.dim).child(l.activity ?? ""))
        .when(Boolean(l.elapsed), (e) => e.child(div().flex_none().font_family(mono).text_size(11).text_color(t.dim).child(l.elapsed)));
    }))
    : div().text_size(11.5).text_color(t.dim).child(bgDetailEmpty(d));
  const actions = h_flex().id(`bg-actions-${r.id}`).gap(4).items_center().min_w(0)
    .when(Boolean(d?.cut), (e) => e.child(div().flex_shrink(1).min_w(0).truncate().text_size(11).text_color(t.dim)
      .tooltip("Earlier output omitted — open Whole output to see all")
      .child(compactActions ? "…" : "… earlier output")))
    .child(div().flex_1().min_w(0))
    .when(Boolean(d?.stoppable), (e) => e.child(button(`bg-stop-${r.id}`, "Stop", "square", `bg:stop:${r.id}`, { color: t.ansi1, tip: "Stop command" })))
    .when(canCopy, (e) => e.child(button(`bg-copy-${r.id}`, copied ? "Copied" : "Copy", copied ? "check" : "copy", `bg:copy:${r.id}`, { color: copied ? t.ansi2 : t.muted, tip: copyTip })))
    .when(Boolean(d?.outputFile), (e) => e.child(button(`bg-file-${r.id}`, "Whole output", "file-text", `bg:output:${r.id}`, { tip: "Open whole output file" })))
    .child(button(`bg-close-${r.id}`, "Close", "x", `bg:open:${r.id}`, { tip: "Close details" }));
  return v_flex().id(`bg-open-${r.id}`).mx(10).mt(2).mb(6).px(10).py(8).gap(6).rounded(8).bg(t.background).border_1().border_color(alpha(t.border, 0.8))
    .when(Boolean(command), (e) => e.child(h_flex().id(`bg-cmd-${r.id}`).gap(8).max_h(68).overflow_y_scroll().font_family(mono).text_size(11.5).line_height("17px")
      .child(div().flex_none().text_color(t.dim).child("$")).child(div().flex_1().min_w(0).text_color(t.foreground).child(command))))
    .child(div().id(`bg-body-${r.id}`).max_h(240).overflow_y_scroll().child(body))
    .child(actions);
}

// The branch of the chat's folder (host git.ts, state.git), beside the folder under the composer; a
// detached HEAD shows its commit. A click copies it.
export function branchChip(v, t, { width }) {
  const g = v.store.state.git;
  const name = g?.name ?? null;
  v.branchShown = name;
  if (!name) return null;
  const f = flavorPalette(t);
  return h_flex().id("branch").flex_shrink(1).max_w(Math.max(60, Math.round(width * 0.45))).min_w(0).h(24).px(6).gap(5).items_center()
    .rounded(6).text_size(12.5).text_color(f.branch).cursor_pointer().hover((st) => st.bg(t.hover).text_color(t.foreground))
    .on_click((_e, cx) => v.control("branch", cx))
    .child(icon(g.detached ? "git-commit" : "git-branch", 11))
    .child(div().min_w(0).truncate().child(name));
}

// A new chat: the agent's name and the folder it runs in (or host attribution for shared sessions).
export function emptyState(v, t) {
  const s = v.store.state;
  const m = v.sharedChat ? v.sharedMeta?.() : null;
  const rawCwd = v.sharedChat ? "" : (s.cwd || v.cwd || "");
  const sub = v.sharedChat
    ? [m?.hostName ? `Shared by ${m.hostName}` : "Shared session", m?.sessionTitle || null].filter(Boolean).join(" · ")
    : formatHomePath(rawCwd, v.homeDir);
  return v_flex().items_center().gap(6).pb(20)
    .child(h_flex().gap(10).items_center().text_color(t.foreground)
      .child(providerIcon(v.providerId(), 26))
      .child(div().text_size(28).font_semibold().child(v.providerName())))
    .when(Boolean(sub), (e) => e.child(
      v.sharedChat
        ? div().max_w(460).truncate().text_size(12.5).text_color(t.dim).child(sub)
        : div()
            .id("empty-folder")
            .max_w(460)
            .px(8)
            .py(2)
            .rounded(6)
            .truncate()
            .text_size(12.5)
            .text_color(t.dim)
            .cursor_pointer()
            .hover((st) => st.bg(t.hover).text_color(t.foreground))
            .tooltip(`${sub} · Click to copy`)
            .accessibility_label(`Copy path ${rawCwd || sub}`)
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => { cx.stop_propagation(); v.control("folder", cx); })
            .child(sub),
    ));
}

function sharedDiagBox(lines, t) {
  const list = Array.isArray(lines) && lines.length ? lines : ["No connection events recorded yet."];
  return v_flex().id("shared-diag-log").w_full().max_h(180).p(9).gap(3).rounded(8)
    .bg(t.background).border_1().border_color(alpha(t.border, 0.85)).overflow_y_scrollbar()
    .font_family(monoFont()).text_size(10.5).line_height("15px").text_color(t.muted)
    .children(list.map((line, i) => div().id(`shared-diag-line-${i}`).whitespace_normal().child(line)));
}

function sharedCardBtn(t, id, label, what, v, { primary = false, danger = false } = {}) {
  const bg = primary ? t.solid : t.raised;
  const fg = primary ? t.solid_foreground : (danger ? t.blocked : t.foreground);
  const border = primary ? t.solid : (danger ? alpha(t.blocked, 0.45) : t.input);
  return h_flex().id(id).flex_none().h(26).px(10).gap(5).items_center().rounded(6).cursor_pointer()
    .bg(bg).border_1().border_color(border).text_size(12).font_medium().text_color(fg)
    .hover((x) => (primary ? x.opacity(0.88) : x.bg(t.hover)))
    .on_click((_e, cx) => v.control(what, cx))
    .child(label);
}

// Initial load before the host's first snapshot arrives: centered with emptyState so the
// composer never flashes at the bottom of the pane and then jumps up to the center.
export function preparingState(v, t, info) {
  const isShared = Boolean(v.sharedChat);
  const logOpen = Boolean(isShared && v.sharedLogOpen);
  const cardW = Math.max(200, Math.min(isShared ? (logOpen ? 500 : 380) : 340, v.colW()));
  const trackW = Math.max(120, cardW - 32);
  const ratio = Math.max(0, Math.min(1, Number(info?.progress) || 0.25));
  const fillW = Math.max(12, Math.min(trackW, Math.round(trackW * ratio)));
  const pct = Math.round(ratio * 100);
  const diagLines = logOpen && typeof v.sharedDiagLines === "function" ? v.sharedDiagLines() : [];
  return v_flex().id("chat-preparing").items_center().gap(18)
    .child(emptyState(v, t))
    .child(v_flex().id("chat-preparing-card").w(cardW).px(16).py(14).gap(10).rounded(12)
      .border_1().border_color(alpha(t.border, 0.85)).bg(t.surface)
      .child(h_flex().w_full().items_center().gap(8)
        .child(spinner(13, t.accent))
        .child(div().id("chat-preparing-label").flex_1().min_w(0).truncate().text_size(13).font_medium().text_color(t.foreground)
          .child(info?.label ?? "Preparing…"))
        .child(div().flex_none().text_size(11.5).text_color(t.dim).child(`${pct}%`)))
      .child(div().id("chat-preparing-track").w(trackW).h(5).rounded(3).bg(alpha(t.border, 0.7)).overflow_hidden()
        .child(div().id("chat-preparing-bar").h_full().w(fillW).rounded(3).bg(t.accent)))
      .when(Boolean(info?.detail), (e) => e.child(div().id("chat-preparing-detail").text_size(11.5).cursor_text()
        .child(selectablePlain("chat-preparing-detail-tv", info.detail, {
          onSelect: (vid, sel, meta, cx) => v.onTextSelection?.(vid, sel, meta, cx),
        }))))
      .when(isShared, (e) => e.child(h_flex().pt(2).gap(6).items_center()
        .child(sharedCardBtn(t, "preparing-shared-log", logOpen ? "Hide log" : "Connection log", "shared:toggle-log", v))
        .when(logOpen, (r) => r.child(sharedCardBtn(t, "preparing-shared-copy-diag", "Copy log", "shared:copy-diag", v)))
        .child(div().flex_1())
        .child(sharedCardBtn(t, "preparing-shared-cancel", "Cancel & remove", "shared:close", v, { danger: true }))))
      .when(logOpen, (e) => e.child(sharedDiagBox(diagLines, t)))
      .when(Boolean(info?.showTerminal && v.view), (e) => e.child(h_flex().pt(2).justify_end()
        .child(h_flex().id("preparing-show-terminal").h(26).px(10).gap(6).items_center().rounded(6).cursor_pointer()
          .bg(t.raised).border_1().border_color(t.input).text_size(12).text_color(t.foreground)
          .hover((x) => x.bg(t.hover)).on_click((_e, cx) => v.control("view:terminal", cx))
          .child(icon("terminal", 12).text_color(t.muted)).child("Show terminal")))));
}

// Centered status & diagnostics card shown when a joined shared session fails, expires, or ends
// before its initial snapshot ever loaded (replaces rendering an empty timeline + dead composer).
export function sharedUnavailableState(v, t, info) {
  const logOpen = Boolean(v.sharedLogOpen);
  const cardW = Math.max(260, Math.min(500, v.colW()));
  const tone = info?.tone === "error" ? t.ansi1 : info?.tone === "warn" ? t.blocked : t.muted;
  const diagLines = logOpen && typeof v.sharedDiagLines === "function" ? v.sharedDiagLines() : [];
  return v_flex().id("shared-unavailable").items_center().gap(16)
    .child(emptyState(v, t))
    .child(v_flex().id("shared-unavailable-card").w(cardW).px(16).py(15).gap(11).rounded(12)
      .border_1().border_color(alpha(tone, 0.42)).bg(t.surface)
      .child(h_flex().w_full().items_center().gap(8)
        .child(icon(info?.tone === "error" || info?.tone === "warn" ? "alert" : "info", 15).text_color(tone))
        .child(div().id("shared-unavailable-title").flex_1().min_w(0).text_size(13.5).font_semibold().text_color(t.foreground)
          .child(info?.title ?? "Shared session unavailable")))
      .when(Boolean(info?.subtitle), (e) => e.child(div().text_size(11.5).text_color(t.dim).whitespace_normal().child(info.subtitle)))
      .child(div().id("shared-unavailable-message").text_size(12.5).line_height("18px").cursor_text()
        .on_mouse_down("right", (_e, cx) => {
          cx.stop_propagation();
          v.openMessageMenu?.({ it: null, text: info?.message ?? "This shared session is no longer connected." });
        })
        .child(selectablePlain("shared-unavailable-msg-tv", info?.message ?? "This shared session is no longer connected.", {
          onSelect: (vid, sel, meta, cx) => v.onTextSelection?.(vid, sel, meta, cx),
        })))
      .child(h_flex().pt(2).gap(6).items_center().flex_wrap()
        .child(sharedCardBtn(t, "shared-unavail-log", logOpen ? "Hide log" : "Connection log", "shared:toggle-log", v))
        .child(sharedCardBtn(t, "shared-unavail-copy", "Copy diagnostics", "shared:copy-diag", v))
        .child(div().flex_1())
        .when(Boolean(info?.retryable), (r) => r.child(sharedCardBtn(t, "shared-unavail-retry", "Retry", "shared:retry", v)))
        .child(sharedCardBtn(t, "shared-unavail-remove", "Remove tab", "shared:close", v, { primary: true })))
      .when(logOpen, (e) => e.child(sharedDiagBox(diagLines, t))));
}
