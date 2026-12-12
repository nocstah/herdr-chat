// Pane right-click menu builder and close planner for the Chat view (pure logic, no herdr/gpui imports).
// Mirrors Herdr's shipped terminal context menu (mods/menu/main.js: Rename, Split right, Split down,
// Zoom, Close pane) so right-clicking anywhere in Chat view offers the same pane operations as CLI mode,
// combined cleanly with message/activity/selection copy items when right-clicking text.

const GLYPH = { cmd: "⌘", ctrl: "⌃", alt: "⌥", shift: "⇧" };
const WORD = { cmd: "Super", ctrl: "Ctrl", alt: "Alt", shift: "Shift" };
const ORDER = ["ctrl", "alt", "shift", "cmd"];
const MAC_KEYS = { tab: "⇥", enter: "↩", escape: "Esc", up: "↑", down: "↓", left: "←", right: "→", space: "Space", backspace: "⌫", pageup: "⇞", pagedown: "⇟", home: "↖", end: "↘" };
const LINUX_KEYS = { tab: "Tab", enter: "Enter", escape: "Esc", up: "↑", down: "↓", left: "←", right: "→", space: "Space", backspace: "Backspace", pageup: "Page Up", pagedown: "Page Down", home: "Home", end: "End" };

/** Formats a Herdr keystroke chord for display ("Ctrl+Shift+O" on Linux, "⇧⌘O" on macOS).
 *  @param {string | null | undefined} chord @param {boolean} [mac] */
export function formatChord(chord, mac = false) {
  const s = String(chord ?? "").trim();
  if (!s) return "";
  return s.split(/\s+/).map((step) => {
    const parts = step.split("-");
    const rawKey = parts[parts.length - 1] === "" ? "-" : parts.pop();
    if (parts[parts.length - 1] === "") parts.pop();
    const key = String(rawKey ?? "").toLowerCase();
    const mods = ORDER.filter((m) => parts.some((p) => p.toLowerCase() === m));
    const names = mac ? MAC_KEYS : LINUX_KEYS;
    const label = names[key] ?? (key.length === 1 ? key.toUpperCase() : key ? key[0].toUpperCase() + key.slice(1) : "");
    return mac ? mods.map((m) => GLYPH[m]).join("") + label : [...mods.map((m) => WORD[m]), label].join("+");
  }).join(" ");
}

/** Finds the first global key binding for a Herdr command (e.g. "pane.split" with argValue "right").
 *  @param {Array<{ section?: string, keys?: string, action?: string }> | null | undefined} bindings
 *  @param {string} command
 *  @param {string | null} [argValue]
 *  @param {boolean} [mac] */
export function shortcutFor(bindings, command, argValue = null, mac = false) {
  if (!Array.isArray(bindings)) return "";
  const exact = argValue != null ? `${command}:${argValue}` : command;
  const hit = bindings.find((b) => b?.section === "global" && b.action === exact && typeof b.keys === "string" && b.keys.trim());
  return hit ? formatChord(hit.keys, mac) : "";
}

/** Resolves the Chat view's live PaneInfo in `allPanes` (returns null in peek overlays or when not in a tab).
 *  @param {{
 *    place?: { pane?: string | null } | null,
 *    allPanes?: any[],
 *    focused?: { pane?: string | null } | null,
 *    view?: string | null,
 *    hostAddr?: string | null,
 *    viewPanes?: Record<string, string> | null,
 *    showPanes?: Record<string, string> | null,
 *    peekMode?: boolean,
 *    mod?: string,
 *  }} ctx */
export function resolveChatPane({
  place = null,
  allPanes = [],
  focused = null,
  view = null,
  hostAddr = null,
  viewPanes = null,
  showPanes = null,
  peekMode = false,
  mod = "chat",
} = {}) {
  if (peekMode || !Array.isArray(allPanes)) return null;
  const byId = (id) => (id ? allPanes.find((p) => p?.pane === id) ?? null : null);
  if (place?.pane) {
    const found = byId(place.pane);
    if (found) return found;
  }
  if (view && viewPanes && typeof viewPanes === "object") {
    for (const [paneId, addr] of Object.entries(viewPanes)) {
      if (addr === view) {
        const found = byId(paneId);
        if (found) return found;
      }
    }
  }
  if (hostAddr && showPanes && typeof showPanes === "object") {
    for (const [paneId, addr] of Object.entries(showPanes)) {
      if (addr === hostAddr) {
        const found = byId(paneId);
        if (found) return found;
      }
    }
  }
  if (focused?.pane) {
    const found = byId(focused.pane);
    if (found && found.mod === mod) return found;
  }
  return null;
}

/**
 * Pane actions for a Chat view pane, mirroring Herdr's CLI right-click menu.
 * @typedef {{ terminal: string, space?: string | null, pane?: string | null, tab?: string | null, plain?: boolean }} AgentMenuTarget
 * @typedef {{ pane: string, tab?: string | null, zoomed?: boolean, view?: string | null, host?: string | null, sub?: boolean, agentMenu?: AgentMenuTarget | null }} PaneMenuTarget
 * @param {PaneMenuTarget | null | undefined} target
 * @param {{ keyBindings?: Array<{ section?: string, keys?: string, action?: string }>, mac?: boolean, flipKey?: string | null }} [opts]
 */
export function paneMenuItems(target, { keyBindings = [], mac = false, flipKey = null } = {}) {
  if (!target?.pane) return [];
  const pane = target.pane;
  /** @type {any[]} */
  const items = [
    {
      id: "pane-rename",
      kind: "command",
      icon: "square-pen",
      label: "Rename",
      command: "pane.rename",
      args: { pane },
      hint: shortcutFor(keyBindings, "pane.rename", null, mac),
    },
    {
      id: "pane-split-right",
      kind: "command",
      icon: "panel-right",
      label: "Split right",
      command: "pane.split",
      args: { direction: "right", pane },
      hint: shortcutFor(keyBindings, "pane.split", "right", mac),
    },
    {
      id: "pane-split-down",
      kind: "command",
      icon: "panel-bottom",
      label: "Split down",
      command: "pane.split",
      args: { direction: "down", pane },
      hint: shortcutFor(keyBindings, "pane.split", "down", mac),
    },
    {
      id: "pane-zoom",
      kind: "command",
      icon: "square",
      label: target.zoomed ? "Unzoom" : "Zoom",
      command: "pane.zoom",
      args: { pane },
      hint: shortcutFor(keyBindings, "pane.zoom", null, mac),
    },
  ];
  if (target.view) {
    items.push({
      id: "pane-terminal",
      kind: "command",
      icon: "square-terminal",
      label: "Switch to terminal",
      command: `new-chat.flip:${target.view}`,
      args: {},
      hint: flipKey || shortcutFor(keyBindings, "new-chat.flip", null, mac),
    });
  }
  if (target.agentMenu?.terminal) {
    items.push({
      id: "pane-agent-menu",
      kind: "agent-menu",
      icon: "bot",
      label: "Agent menu",
      submenu: true,
      separator: true,
      target: {
        terminal: target.agentMenu.terminal,
        space: target.agentMenu.space ?? null,
        pane: target.agentMenu.pane ?? pane,
        tab: target.agentMenu.tab ?? target.tab ?? null,
        ...(target.agentMenu.plain ? { plain: true } : {}),
      },
    });
  }
  items.push({
    id: "pane-close",
    kind: "close-pane",
    icon: "x",
    label: "Close pane",
    target: {
      pane,
      tab: target.tab ?? null,
      view: target.view ?? null,
      host: target.host ?? null,
      sub: Boolean(target.sub),
    },
    separator: true,
    hint: shortcutFor(keyBindings, "pane.close", null, mac),
  });
  return items;
}

/**
 * Plans the Herdr command sequence to close a Chat view pane cleanly:
 * - Sub-agent tab: closes only the chat pane (its parent owns the host).
 * - Terminal view or standalone chat alone in its tab: closes the tab (ends both the chat pane and its hidden
 *   terminal/host atomically without triggering panewatch's unhide-on-view-close fallback).
 * - Terminal view or standalone chat sharing a split tab: closes the hidden paired terminal pane and the chat pane,
 *   leaving sibling panes intact.
 * @param {PaneMenuTarget | null | undefined} target
 * @param {any[]} [allPanes]
 * @returns {Array<[string, Record<string, unknown>]>}
 */
export function planClosePane(target, allPanes = []) {
  if (!target?.pane) return [];
  const list = Array.isArray(allPanes) ? allPanes : [];
  if (target.sub) return [["pane.close", { pane: target.pane }]];
  const self = list.find((p) => p?.pane === target.pane) ?? null;
  const tabId = target.tab ?? self?.tab ?? null;
  const pairedAddr = target.view || target.host || null;
  const pairedPane = pairedAddr
    ? (list.find((p) => p?.terminal === pairedAddr && (!tabId || p.tab === tabId))
      ?? list.find((p) => p?.terminal === pairedAddr)
      ?? null)
    : null;
  if (!pairedPane) return [["pane.close", { pane: target.pane }]];
  const otherPanes = tabId
    ? list.filter((p) => p?.tab === tabId && p.pane !== target.pane && p.pane !== pairedPane.pane)
    : [];
  if (tabId && otherPanes.length === 0) return [["tab.close", { id: tabId }]];
  return [
    ["pane.close", { pane: pairedPane.pane }],
    ["pane.close", { pane: target.pane }],
  ];
}

/** Combines context-specific copy items with pane items and computes popup dimensions.
 *  @param {Array<{ id: string, label: string, text: string, icon?: string }>} [copyItems]
 *  @param {any[]} [paneItems] */
export function buildChatMenu(copyItems = [], paneItems = []) {
  const copy = (Array.isArray(copyItems) ? copyItems : []).map((it) => ({
    ...it,
    kind: "copy",
    icon: it.icon ?? "copy",
  }));
  const pane = (Array.isArray(paneItems) ? paneItems : []).map((it, i) => (
    i === 0 && copy.length > 0 ? { ...it, separator: true } : { ...it }
  ));
  const items = [...copy, ...pane];
  if (!items.length) return { items: [], width: 0, height: 0 };
  const separators = items.filter((it, i) => i > 0 && it.separator).length;
  const hasCopySnippet = copy.some((it) => it.id === "copy");
  const width = hasCopySnippet ? 276 : 244;
  // p(5) top+bottom = 10, each row h(31), each separator my(4)+h(1) = 9, +4 safety margin
  const height = 14 + items.length * 31 + separators * 9;
  return { items, width, height };
}

/** Computes window-pixel `{ x, y }` coordinates for the cascading `AgentMenu` flyout beside a row,
 *  flipping cleanly to the left side when expanding right would overflow the window viewport.
 *  @param {{
 *    rowBounds?: { x: number, y: number, width: number, height: number } | null,
 *    menuBounds?: { x: number, y: number, width: number, height: number } | null,
 *    pointer?: { x: number, y: number } | null,
 *    viewport?: { width: number, height: number } | null,
 *    zoom?: number,
 *    subWidth?: number,
 *    menuWidth?: number,
 *    rowIndex?: number,
 *  }} [opts] */
export function computeSubmenuPosition({
  rowBounds = null,
  menuBounds = null,
  pointer = null,
  viewport = null,
  zoom = 1,
  subWidth = 276,
  menuWidth = 244,
  rowIndex = 0,
} = {}) {
  const z = Number.isFinite(zoom) && zoom > 0 ? Math.max(0.25, zoom) : 1;
  const subPxW = subWidth * z;
  const menuPxW = menuWidth * z;
  const gap = 2 * z;
  const padY = 5 * z;
  const margin = 8 * z;
  const rowPxH = 31 * z;
  const vpW = Number(viewport?.width) || 0;

  const pickX = (leftEdge, rightEdge) => {
    const rightX = rightEdge + gap;
    if (vpW > 0 && rightX + subPxW + margin > vpW) {
      return Math.max(margin, leftEdge - subPxW - gap);
    }
    return Math.max(margin, rightX);
  };

  if (rowBounds && Number.isFinite(rowBounds.x) && Number.isFinite(rowBounds.y) && Number(rowBounds.width) > 0) {
    return {
      x: Math.round(pickX(rowBounds.x, rowBounds.x + rowBounds.width)),
      y: Math.round(Math.max(margin, rowBounds.y - padY)),
    };
  }
  if (menuBounds && Number.isFinite(menuBounds.x) && Number.isFinite(menuBounds.y) && Number(menuBounds.width) > 0) {
    return {
      x: Math.round(pickX(menuBounds.x, menuBounds.x + menuBounds.width)),
      y: Math.round(Math.max(margin, menuBounds.y + Math.max(0, rowIndex) * rowPxH)),
    };
  }
  if (pointer && Number.isFinite(pointer.x) && Number.isFinite(pointer.y)) {
    return {
      x: Math.round(pickX(pointer.x, pointer.x + menuPxW)),
      y: Math.round(Math.max(margin, pointer.y)),
    };
  }
  return null;
}
