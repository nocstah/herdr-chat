// Small shared pieces: icons, colors, spans, text helpers.

import { div, image, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import * as herdr from "herdr";
import { appHome, settings } from "herdr";
import { resolveHomeRel } from "./gallery-logic.js";

export const MOD = "chat"; // the folder: mods/chat (also the pane title)
export const icon = (name, size = 14) => svg(`mods/${MOD}/icons/${name}.svg`).size(size).flex_none();

let _activeFrame = null;

/** Opens a per-render host-read memo scope for one View.render(cx) pass. */
export function beginChatFrame() {
  const prev = _activeFrame;
  _activeFrame = {
    settings: undefined,
    hasSettings: false,
    window: undefined,
    hasWindow: false,
    motionPaused: undefined,
    monoFont: undefined,
  };
  return prev;
}

/** Restores the enclosing per-render host-read scope (call from `finally`). */
export function endChatFrame(prev = null) {
  _activeFrame = prev;
}

/** Per-frame cached `herdr.settings()` read (falls back to direct read outside render). */
export function frameSettings() {
  if (_activeFrame) {
    if (!_activeFrame.hasSettings) {
      _activeFrame.settings = typeof settings === "function" ? (settings() ?? {}) : {};
      _activeFrame.hasSettings = true;
    }
    return _activeFrame.settings;
  }
  return typeof settings === "function" ? (settings() ?? {}) : {};
}

/** Per-frame cached `herdr.window()` read (falls back to direct read outside render). */
export function frameWindow() {
  if (_activeFrame) {
    if (!_activeFrame.hasWindow) {
      _activeFrame.window = typeof herdr.window === "function" ? herdr.window() : null;
      _activeFrame.hasWindow = true;
    }
    return _activeFrame.window;
  }
  return typeof herdr.window === "function" ? herdr.window() : null;
}

/** True when window motion should hold still (hidden, or unfocused with Paddock's pauseInactiveMotion enabled). */
export function motionPaused() {
  if (_activeFrame && _activeFrame.motionPaused !== undefined) return _activeFrame.motionPaused;
  const w = frameWindow();
  let paused = false;
  if (w?.visible === false) paused = true;
  else if (w?.active === false) {
    const prefs = typeof herdr.shared === "function" ? herdr.shared("paddock.prefs") : null;
    if (prefs?.pauseInactiveMotion) paused = true;
  }
  if (_activeFrame) _activeFrame.motionPaused = paused;
  return paused;
}
// Herdr's native spinner (`spin(900)`). Avoid tacking on an invisible opacity `.loop(...)`,
// which triggers continuous VSync full-window repaints (240 Hz on high-refresh displays).
export const spinner = (size = 12, color) => {
  let s = svg(`mods/${MOD}/icons/spinner.svg`).size(size).flex_none();
  if (!motionPaused()) s = s.spin(900);
  return color ? s.text_color(color) : s;
};
// An agent's mark: Herdr's program icons (copied into icons/providers/).
// Pi's is one color (tinted like text); the others keep their colors.
const FULL_COLOR = new Set(["claude", "codex", "antigravity", "omp"]);
// The agents a chat can run or view (host/providers/index.ts, host/main.ts): name and icon.
export const PROVIDER_NAMES = { pi: "Pi", claude: "Claude Code", codex: "Codex", antigravity: "Antigravity", omp: "omp" }; // until the host says (state.providerName)
export const PROVIDERS = Object.keys(PROVIDER_NAMES);
// A chat opened with no agent named (a layout block `{mod: "chat"}`) and no registry entry.
export const DEFAULT_PROVIDER = "pi";
export function providerIcon(provider, size = 14) {
  if (!PROVIDERS.includes(provider)) return icon("terminal", size).flex_none();
  const path = `mods/${MOD}/icons/providers/${provider}.svg`;
  return (FULL_COLOR.has(provider) ? image(path) : svg(path)).size(size).flex_none();
}

export function monoFont() {
  if (_activeFrame && _activeFrame.monoFont !== undefined) return _activeFrame.monoFont;
  const s = frameSettings();
  const font = s.font_family ?? s.font ?? "JetBrains Mono";
  if (_activeFrame) _activeFrame.monoFont = font;
  return font;
}

// "#rrggbb" + alpha (0..1) → "#rrggbbaa".
// A color that already has an alpha keeps it, scaled.
export function alpha(color, a) {
  if (typeof color !== "string" || !/^#[0-9a-fA-F]{6}/.test(color)) return color;
  const base = color.length >= 9 ? parseInt(color.slice(7, 9), 16) / 255 : 1;
  return color.slice(0, 7) + Math.round(Math.max(0, Math.min(1, a * base)) * 255).toString(16).padStart(2, "0");
}

// Syntax tokens (`syn:<token>` span colors from the host) → theme colors
// (visual-v2.md §3). Comments are also italic.
const SYN = {
  keyword: "ansi5", string: "ansi2", regexp: "ansi2", number: "ansi3", literal: "ansi3", symbol: "ansi3", bullet: "ansi3",
  function: "ansi4", title: "ansi4", section: "ansi4", link: "ansi4", type: "ansi6", class: "ansi6", built_in: "ansi6",
  comment: "dim", variable: "foreground", attr: "ansi6", property: "ansi6", params: "foreground",
  meta: "ansi1", tag: "ansi1", punctuation: "muted", operator: "muted", addition: "ansi2", deletion: "ansi1",
  emphasis: "ansi5", strong: "ansi3",
};

// A protocol color ("ansi0".."ansi15", "syn:<token>" or "#rrggbb") as a theme color.
export function spanColor(c, t) {
  if (!c) return null;
  const ch = c.charCodeAt(0);
  if (ch === 115 && c.startsWith("syn:")) return t[SYN[c.slice(4)] ?? "foreground"] ?? null;
  if (ch === 97 && /^ansi\d+$/.test(c)) return t[c] ?? null;
  return c;
}

function span(s, t, base) {
  let el = div().flex_none().child(s.text ?? "");
  const fg = spanColor(s.fg, t);
  const bg = spanColor(s.bg, t);
  if (fg) el = el.text_color(fg);
  else if (base) el = el.text_color(base);
  if (bg) el = el.bg(bg);
  if (s.bold || s.fg === "syn:strong" || s.fg === "syn:section") el = el.font_semibold();
  if (s.dim) el = el.opacity(0.6);
  if (s.italic || s.fg === "syn:comment" || s.fg === "syn:emphasis") el = el.italic();
  if (s.underline || s.fg === "syn:link") el = el.text_decoration_1();
  return el;
}

// Span[] → one row of styled text (wraps between spans).
export function spans(list, t, base) {
  return h_flex().flex_wrap().min_w(0).children((list ?? []).map((s) => span(s, t, base)));
}

// Adjacent spans that draw the same (same color and style, or blank) as one
// text run: fewer elements to lay out every frame.
function look(s, t, base) {
  return `${spanColor(s.fg, t) ?? base}|${s.bg ?? ""}|${s.bold || s.fg === "syn:strong" || s.fg === "syn:section" ? 1 : 0}|${s.dim ? 1 : 0}|${s.italic || s.fg === "syn:comment" || s.fg === "syn:emphasis" ? 1 : 0}|${s.underline || s.fg === "syn:link" ? 1 : 0}`;
}

const THEME_SPAN_KEY = new WeakMap();
const MERGE_SPANS_CACHE = new WeakMap();

function themeSpanKey(t) {
  if (!t || typeof t !== "object") return "";
  let key = THEME_SPAN_KEY.get(t);
  if (key !== undefined) return key;
  key = `${t.foreground ?? ""}|${t.muted ?? ""}|${t.dim ?? ""}|${t.ansi0 ?? ""}|${t.ansi1 ?? ""}|${t.ansi2 ?? ""}|${t.ansi3 ?? ""}|${t.ansi4 ?? ""}|${t.ansi5 ?? ""}|${t.ansi6 ?? ""}|${t.ansi7 ?? ""}|${t.ansi8 ?? ""}|${t.ansi9 ?? ""}|${t.ansi10 ?? ""}|${t.ansi11 ?? ""}|${t.ansi12 ?? ""}|${t.ansi13 ?? ""}|${t.ansi14 ?? ""}|${t.ansi15 ?? ""}`;
  THEME_SPAN_KEY.set(t, key);
  return key;
}

export function mergeSpans(list, t, base) {
  const len = list.length;
  if (!len) return [];
  const tKey = themeSpanKey(t);
  const first = list[0];
  const last = list[len - 1];
  const hit = MERGE_SPANS_CACHE.get(list);
  if (hit && hit.tKey === tKey && hit.base === base && hit.len === len && hit.first === first && hit.last === last) {
    return hit.out;
  }
  const out = [];
  let lastLook = null;
  for (const s of list) {
    const text = s.text ?? "";
    if (!text) continue;
    const blank = !s.bg && !s.underline && /^\s+$/.test(text);
    const l = blank ? lastLook : look(s, t, base);
    if (out.length && (blank || l === lastLook)) out[out.length - 1] = { ...out[out.length - 1], text: out[out.length - 1].text + text };
    else { out.push(blank ? { text } : s); lastLook = l; }
  }
  MERGE_SPANS_CACHE.set(list, { tKey, base, len, first, last, out });
  return out;
}

// Span[] → one line of code: no wrapping, whitespace kept, never empty.
export function codeLine(list, t, base) {
  const m = list?.length ? mergeSpans(list, t, base) : [];
  if (!m.length) return div().flex_none().whitespace_nowrap().child(" ");
  if (m.length === 1 && !m[0].fg && !m[0].bg) return div().flex_none().whitespace_nowrap().text_color(base).child(m[0].text);
  return h_flex().flex_none().whitespace_nowrap().children(m.map((s) => span(s, t, base)));
}

export const spansText = (list) => (list ?? []).map((s) => s.text ?? "").join("");

export function duration(ms) {
  if (ms == null) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)}s`;
  const m = Math.floor(ms / 60000);
  return `${m}m${Math.round((ms % 60000) / 1000)}s`;
}

// 1234 → "1.2k", 1234567 → "1.2M".
export function count(n) {
  if (n == null) return "";
  if (n < 1000) return String(Math.round(n));
  if (n < 1e6) return `${(n / 1000).toFixed(n < 10000 ? 1 : 0)}k`;
  return `${(n / 1e6).toFixed(1)}M`;
}

export function money(c) {
  if (c == null) return "";
  return c < 0.995 ? `$${c.toFixed(2)}` : `$${c.toFixed(c < 100 ? 2 : 0)}`;
}

// "2m" under an hour, "14:32" today, else "3 Nov 14:32".
export function relTime(ts, now = Date.now()) {
  if (!ts) return "";
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 45) return "now";
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m`;
  const d = new Date(ts);
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const n = new Date(now);
  if (d.toDateString() === n.toDateString()) return hm;
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${hm}`;
}
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function absTime(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;

// A path under the app home, relative to it (what image() takes), else null.
// Also resolves shared `data/herdr-chat/` paths across main Herdr and companion pop-out windows.
export function homeRel(p, appHomeDir) {
  return resolveHomeRel(p, appHomeDir);
}

/** True when `p` is an opaque deferred image token (`lazy-img://...`) not yet materialized on host disk. */
export function isLazyImage(p) {
  return typeof p === "string" && p.startsWith("lazy-img://");
}

// An image file as a w×h thumbnail that enlarges on click (`c`: the render context), or null when
// image() can't show it: it takes only app-home-relative paths. `size`: its pixel size from the
// host (protocol.md v3.7), for the viewer; null when unknown. Prefers a lightweight `thumbPath`
// (<= 480 px) for inline drawing while keeping `path` (full resolution) for click-to-zoom.
export function thumbnail(id, { path, thumbPath = null, size }, w, h, c) {
  const preview = thumbPath || c.imageThumb?.(path) || path;
  // c.imageRel: the view's (main.js): materializes lazy images on demand and mirrors remote files.
  const rel = c.imageRel
    ? (c.imageRel(preview) ?? (preview !== path ? c.imageRel(path) : null))
    : homeRel(preview, appHome());
  // Materializing on the host or mirroring from another machine: keep the exact w×h box so there is no layout shift.
  if (!rel && (c.imagePending?.(preview) || (preview !== path && c.imagePending?.(path)))) {
    return h_flex().id(id).flex_none().w(w).h(h).rounded(10).items_center().justify_center()
      .border_1().border_color(c.t.border).bg(c.t.hover)
      .when(w >= 28 && h >= 28, (e) => e.child(icon("image", Math.min(16, Math.round(Math.min(w, h) * 0.4))).text_color(c.t.dim)));
  }
  if (!rel) return null;
  c.traceThumb(preview, w, h);
  return h_flex().id(id).flex_none().cursor_pointer().rounded(10).overflow_hidden().border_1().border_color(c.t.border)
    .on_click((_e, cx) => c.enlarge(path, size, cx))
    .child(image(rel).w(w).h(h));
}

// A file or image chip: its icon and name.
export function fileChip(id, label, t, { iconEl = icon("image", 12), tip = null } = {}) {
  let el = h_flex().id(id).flex_none().h(26).px(8).gap(6).items_center().rounded(6).border_1().border_color(t.border)
    .text_size(11.5).text_color(t.muted).child(iconEl).child(div().max_w(220).truncate().child(label));
  if (tip) el = el.tooltip(tip);
  return el;
}

// A folder for a list row: under home as ~/…, a long one as …/its last two parts.
export function tildePath(p, homeDir) {
  const h = homeDir?.replace(/\/$/, "");
  const t = h && (p === h || p.startsWith(h + "/")) ? "~" + p.slice(h.length) : p;
  if (t.length <= 36) return t;
  return "…/" + t.split("/").filter(Boolean).slice(-2).join("/");
}

export function shortPath(p, cwd) {
  if (!p) return "";
  if (cwd && p.startsWith(cwd + "/")) return p.slice(cwd.length + 1);
  return p;
}

// `<hc from="t7 name">text</hc>` → {from, text} (hc send's envelope).
export function unwrapHc(text) {
  const m = /^\s*<hc from="([^"]*)"[^>]*>([\s\S]*?)<\/hc>\s*$/.exec(text ?? "");
  return m ? { from: m[1], text: m[2] } : { from: null, text: text ?? "" };
}

export { unwrapTeammate } from "./teammate.js";

// A user message as the person would type it again: a skill's `/command`, then the text.
export function typedText(it, text = it?.text ?? "") {
  const s = it?.skill;
  return s ? `/${s.command}${text ? ` ${text}` : ""}` : text;
}

export function message(e) {
  return String(e?.message ?? e ?? "error");
}

// A one-line label button.
export function pill(id, label, t, { onClick, active = false, title } = {}) {
  let el = h_flex().id(id).h(22).px(8).gap(5).items_center().rounded(6).text_size(12)
    .text_color(active ? t.foreground : t.muted).cursor_pointer()
    .hover((s) => s.bg(t.hover).text_color(t.foreground));
  if (active) el = el.bg(t.raised);
  if (onClick) el = el.on_click(onClick);
  if (title) el = el.tooltip(title);
  return el.child(label);
}
