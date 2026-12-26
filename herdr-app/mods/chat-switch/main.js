// The top bar's Chat / Terminal toggle, as in Ovis's LensToggle (its icons: lucide's
// message-circle and square-terminal): for the agent whose pane has the keyboard, a
// Claude Code, Codex, Antigravity or Pi terminal or its chat view (the terminal view,
// mods/chat/faces.js), its compact status mark and a single button showing the other
// face to flip to. The installer puts it in the layout's top bar row with the tabs
// block (install/layout.ts); the chat view then leaves out its own pill. Herdr draws a
// terminal pane itself, so a mod can't put the toggle on the pane: this is the nearest
// place that shows in both faces.
//
// Which agent a chat view shows: the chat's pane says (shared
// "herdr-chat.views", pane → terminal, written by mods/chat/main.js). A flip
// is new-chat's (`new-chat.flip:<terminal>`, its always-shown copy in the
// layout's floating list), with its errors.

import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { focused, keys, layout, run, shared, terminals, theme, window as appWindow } from "herdr";

function findNode(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const child of node.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

const VIEWS = "herdr-chat.views";
const GLASS = "herdr.glass";
// Herdr's names for the agents with a chat view → how the switch names them.
const AGENTS = { claude: "Claude Code", "claude-code": "Claude Code", codex: "Codex", antigravity: "Antigravity", agy: "Antigravity", pi: "Pi", omp: "omp", "oh-my-pi": "omp" };
const agentName = (t) => [t?.program?.key, t?.app, t?.status?.app, t?.report?.app, t?.agent].map((a) => AGENTS[a]).find(Boolean) ?? null;
const stop = (_e, cx) => cx.stop_propagation();

function tint(color, aa = "26") {
  if (typeof color !== "string") return color;
  if (/^#[0-9a-f]{6}$/i.test(color)) return `${color}${aa}`;
  if (/^#[0-9a-f]{8}$/i.test(color)) return `${color.slice(0, 7)}${aa}`;
  return color;
}

// Compact status mark matching Herdr's Agents list and Paddock: spinning wheel while
// working, red ! badge when needing you, filled dot when done, hollow ring when idle.
function statusMark(st, t, color) {
  if (st === "blocked") {
    return div().size(14).flex_none().rounded(4).bg(tint(t.blocked, "26"))
      .text_size(10.5).font_bold().text_color(t.blocked).flex().items_center().justify_center().child("!");
  }
  const box = h_flex().size(14).flex_none().items_center().justify_center();
  if (st === "working") {
    const w = typeof appWindow === "function" ? appWindow() : null;
    const still = w?.visible === false || (w?.active === false && Boolean(shared("paddock.prefs")?.pauseInactiveMotion));
    const sp = svg("mods/chat/icons/spinner.svg").size(12).flex_none().text_color(color);
    return box.child(still ? sp : sp.spin(900));
  }
  if (st === "done") return box.child(div().size(7).flex_none().rounded(4).bg(color));
  if (st === "ended") return box.child(div().text_color(color).child("·"));
  return box.child(div().size(7).flex_none().rounded(4).border(1.5).border_color(t.idle ?? t.dim));
}

function barGlassBg(t) {
  const bg = String(t.background ?? "");
  const under = /^#[0-9a-f]{8}$/i.test(bg) && !/ff$/i.test(bg) ? parseInt(bg.slice(7, 9), 16) / 255 : null;
  if (under === null) return t.chrome;
  const cfg = shared(GLASS);
  const rgb = String(t.chrome ?? "#000000").slice(0, 7);
  if (!cfg || cfg.enabled === false) return rgb;
  const isLight = (0.2126 * parseInt(bg.slice(1, 3), 16) + 0.7152 * parseInt(bg.slice(3, 5), 16) + 0.0722 * parseInt(bg.slice(5, 7), 16)) / 255 > 0.5;
  if (isLight && cfg.light === false) return rgb;
  const src = isLight && cfg.lightTheme ? cfg.lightTheme : cfg;
  if (src.areas?.bars?.enabled !== true) return rgb;
  const raw = typeof src.areas.bars.opacity === "number" ? src.areas.bars.opacity / 100 : (isLight ? 0.88 : 0.78);
  const target = Math.max(0, Math.min(1, raw));
  if (target >= 0.995) return rgb;
  if (target <= under + 0.002) return "#00000000";
  const add = Math.max(0, Math.min(1, (target - under) / (1 - under)));
  return rgb + Math.round(add * 255).toString(16).padStart(2, "0");
}

// Herdr's binding for the flip ("ctrl-shift-j"), as Herdr writes keys for people.
function flipKey() {
  const k = (keys() ?? []).find((b) => b.action === "new-chat.flip")?.keys;
  if (!k) return null;
  const mac = appWindow()?.platform === "macos";
  const GLYPH = { cmd: "⌘", ctrl: "⌃", alt: "⌥", shift: "⇧" };
  const WORD = { cmd: "Super", ctrl: "Ctrl", alt: "Alt", shift: "Shift" };
  return k.split(" ").map((step) => {
    const parts = step.split("-");
    const key = parts.pop() ?? "";
    const name = key.length === 1 ? key.toUpperCase() : key[0].toUpperCase() + key.slice(1);
    const mods = ["ctrl", "alt", "shift", "cmd"].filter((m) => parts.includes(m));
    return mac ? mods.map((m) => GLYPH[m]).join("") + name : [...mods.map((m) => WORD[m]), name].join("+");
  }).join(" ");
}

export default class ChatSwitch extends View {
  // The agent of the pane with the keyboard: {address, face, term}, or null (no switch).
  target() {
    const f = focused();
    if (!f?.pane) return null;
    // Another machine's ("cypherpunk/t5") too: its view flips in that machine's document (faces.js).
    const address = f.terminal ?? shared(VIEWS)?.[f.pane] ?? null;
    if (!address) return null;
    const term = terminals().find((x) => x.address === address);
    if (!term) return null;
    const name = agentName(term);
    if (f.terminal && (term.state !== "live" || !name)) return null;
    return { address, face: f.terminal ? "terminal" : "chat", term, name: name ?? "Claude Code" };
  }

  render() {
    const t = theme();
    const isSheet = Boolean(typeof layout === "function" && findNode(layout(), "sheet"));
    const bar = h_flex().id("chat-switch").size_full().pl(2).pr(6)
      .when(isSheet, (el) => el.pt(11))
      .items_center().justify_start().bg(barGlassBg(t))
      .when(!isSheet, (el) => el.border_b(1).border_color(t.border));
    const it = this.target();
    if (!it) return bar;
    const live = it.term.state === "live";
    const st = live ? it.term.status ?? null : "ended";
    const color = st === "blocked" ? t.blocked : st === "ended" ? t.dim : t[st] ?? t.dim;
    const said = { working: "working", blocked: "needs you", done: "finished", idle: "idle", ended: "terminal ended" }[st] ?? "";
    const flip = () => run(`new-chat.flip:${it.address}`);
    const key = flipKey();
    // Single face toggle (matching Ovis's LensToggle): shows the face a click switches to.
    const toTerminal = it.face === "chat";
    const nextIcon = toTerminal ? "square-terminal" : "message-circle";
    const nextName = toTerminal ? "terminal" : "chat";
    const tip = `Switch to ${nextName}${key ? ` · ${key}` : ""}`;
    const toggle = h_flex().id("switch-toggle").flex_none().size(26).items_center().justify_center().rounded(6)
      .tooltip(tip).accessibility_label(tip)
      .bg("#00000000").text_color(t.muted)
      .cursor_pointer().hover((x) => x.bg(t.hover).text_color(t.foreground)).on_click(flip)
      .child(svg(`mods/chat/icons/${nextIcon}.svg`).size(14));
    return bar.child(h_flex().id("switch-pill").flex_none().h(26).gap(2).items_center().text_size(12).on_mouse_down("left", stop)
      .child(h_flex().id("switch-status").flex_none().size(26).items_center().justify_center()
        .tooltip(`${it.name}${said ? ` · ${said}` : ""}`)
        .child(statusMark(st, t, color)))
      .child(toggle));
  }
}
