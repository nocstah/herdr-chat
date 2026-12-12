// Chat view right-click menu, opened as a popup at the pointer (main.js openContextMenu):
// combines context-specific copy actions (selcopy.js) with Herdr's pane actions (panemenu.js:
// Rename, Split right, Split down, Zoom/Unzoom, Switch to terminal, Agent menu ▸, Close pane).
// Matches Herdr's shipped terminal context menu (mods/menu/main.js): icons, shortcut hints,
// separators, cascading Agent menu submenu, and ↑/↓/→/Enter/Esc keyboard navigation.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { closeOverlay, panes, props, run, theme } from "herdr";
import * as herdr from "herdr";
import { icon } from "./util.js";
import { computeSubmenuPosition, planClosePane } from "./panemenu.js";

const AGENT_MENU_MOD = "inapse-spaces";
const AGENT_MENU_WIDTH = 276;
const HOVER_OPEN_MS = 110;
const HOVER_CLOSE_MS = 180;

function safeViewport(cx) {
  try { return cx?.window?.viewport_size?.() ?? null; }
  catch { return null; }
}

function safePointer(cx) {
  try { return cx?.window?.mouse_position?.() ?? null; }
  catch { return null; }
}

function safeZoom() {
  try { return Math.max(0.25, Number(herdr.settings?.()?.zoom) || 1); }
  catch { return 1; }
}

function isChecking() {
  try { return typeof herdr.checking === "function" && herdr.checking() === true; }
  catch { return false; }
}

function scheduleTimer(cx, ms, fn) {
  if (typeof cx?.timer?.after === "function") {
    const task = cx.timer.after(ms, (c2) => fn(c2));
    return () => { try { task?.cancel?.(); } catch {} };
  }
  const id = setTimeout(() => fn(cx), ms);
  return () => clearTimeout(id);
}

export class MessageMenu {
  /** @param {{ items?: any[], modName?: string }} menu @param {any} [cx] */
  constructor(menu, cx = null) {
    this.items = Array.isArray(menu?.items) ? menu.items : [];
    this.modName = typeof menu?.modName === "string" && menu.modName ? menu.modName : "chat";
    this.at = -1;
    this.handle = cx?.focus_handle?.() ?? null;
    this.handle?.focus?.();
    this.subOverlayId = null;
    this.cancelOpen = null;
    this.cancelClose = null;
    this.rowBounds = null;
    this.menuBounds = null;
    this.rowIndex = 0;
    this.viewport = safeViewport(cx);
    this.pointer = safePointer(cx);
    this.closed = false;

    if (!isChecking() && typeof herdr.nextCommand === "function" && typeof cx?.spawn === "function") {
      cx.spawn(async (c2) => {
        for (;;) {
          let cmd;
          try { cmd = await herdr.nextCommand(); }
          catch { return; }
          if (this.closed) return;
          this.handleCommand(cmd, c2 ?? cx);
        }
      });
    }
  }

  /** @param {string} cmd @param {any} cx */
  handleCommand(cmd, cx) {
    if (typeof cmd !== "string" || !cmd.startsWith("agent-menu-closed:")) return false;
    const closedId = cmd.slice("agent-menu-closed:".length);
    if (!this.subOverlayId || (closedId && this.subOverlayId !== closedId)) return true;
    this.clearCloseTimer();
    this.subOverlayId = null;
    try { this.handle?.focus?.(); } catch {}
    cx?.notify?.();
    return true;
  }

  clearOpenTimer() {
    if (this.cancelOpen) { this.cancelOpen(); this.cancelOpen = null; }
  }

  clearCloseTimer() {
    if (this.cancelClose) { this.cancelClose(); this.cancelClose = null; }
  }

  /** @param {any} item @param {number} rowIndex @param {any} cx @param {{ force?: boolean }} [opts] */
  openAgentSubmenu(item, rowIndex, cx, { force = false } = {}) {
    if (this.closed || !item?.target?.terminal) return null;
    this.clearOpenTimer();
    this.clearCloseTimer();
    this.rowIndex = rowIndex;
    if (this.subOverlayId) {
      if (!force) return this.subOverlayId;
      const prev = this.subOverlayId;
      this.subOverlayId = null;
      try { closeOverlay(prev); } catch {}
    }
    if (typeof herdr.openOverlay !== "function") return null;

    const viewport = safeViewport(cx) ?? this.viewport;
    const pointer = safePointer(cx) ?? this.pointer;
    if (viewport) this.viewport = viewport;
    if (pointer) this.pointer = pointer;

    const at = computeSubmenuPosition({
      rowBounds: this.rowBounds,
      menuBounds: this.menuBounds,
      pointer,
      viewport,
      zoom: safeZoom(),
      subWidth: AGENT_MENU_WIDTH,
      rowIndex,
    });
    const overlay = String(props()?.overlay ?? "");
    const t = item.target;
    const subId = herdr.openOverlay({
      mod: AGENT_MENU_MOD,
      kind: "popup",
      width: AGENT_MENU_WIDTH,
      ...(at ? { at } : {}),
      props: {
        view: "agent-menu",
        terminal: t.terminal,
        space: t.space ?? null,
        pane: t.pane ?? null,
        tab: t.tab ?? null,
        ...(t.plain ? { plain: true } : {}),
        ...(overlay ? { parentOverlay: overlay } : {}),
        parentMod: this.modName,
        fromPaneMenu: true,
      },
    });
    this.subOverlayId = subId || "agent-menu-open";
    cx?.notify?.();
    return this.subOverlayId;
  }

  /** @param {any} [cx] @param {{ refocus?: boolean }} [opts] */
  closeAgentSubmenu(cx = null, { refocus = false } = {}) {
    this.clearOpenTimer();
    this.clearCloseTimer();
    const prev = this.subOverlayId;
    this.subOverlayId = null;
    if (prev) {
      try { closeOverlay(prev); } catch {}
    }
    if (refocus && !this.closed) {
      try { this.handle?.focus?.(); } catch {}
    }
    if (prev) cx?.notify?.();
    return Boolean(prev);
  }

  /** @param {any} item @param {number} rowIndex @param {boolean} hovered @param {any} cx */
  onAgentRowHover(item, rowIndex, hovered, cx) {
    if (this.closed) return;
    this.rowIndex = rowIndex;
    const vp = safeViewport(cx);
    if (vp) this.viewport = vp;
    if (hovered) {
      this.clearCloseTimer();
      if (this.subOverlayId) return;
      this.clearOpenTimer();
      this.cancelOpen = scheduleTimer(cx, HOVER_OPEN_MS, (c2) => {
        this.cancelOpen = null;
        if (!this.closed) this.openAgentSubmenu(item, rowIndex, c2 ?? cx);
      });
    } else {
      this.clearOpenTimer();
    }
  }

  /** @param {boolean} hovered @param {any} cx */
  onSiblingHover(hovered, cx) {
    if (this.closed) return;
    if (hovered) {
      this.clearOpenTimer();
      if (!this.subOverlayId) return;
      this.clearCloseTimer();
      this.cancelClose = scheduleTimer(cx, HOVER_CLOSE_MS, (c2) => {
        this.cancelClose = null;
        if (!this.closed && this.subOverlayId) {
          this.closeAgentSubmenu(c2 ?? cx, { refocus: true });
        }
      });
    } else {
      this.clearCloseTimer();
    }
  }

  close() {
    this.closed = true;
    this.closeAgentSubmenu(null, { refocus: false });
    this.handle?.release?.();
    this.handle = null;
  }

  /** @param {number} i @param {any} cx */
  choose(i, cx) {
    const item = this.items[i];
    if (!item) return;
    if (item.kind === "agent-menu") {
      this.openAgentSubmenu(item, i, cx, { force: true });
      return;
    }
    this.closeAgentSubmenu(null, { refocus: false });
    const overlay = String(props()?.overlay ?? "");
    if (overlay) closeOverlay(overlay);
    if (item.kind === "close-pane") {
      for (const [cmd, args] of planClosePane(item.target, panes())) run(cmd, args);
      return;
    }
    if (item.kind === "command" && item.command) {
      run(item.command, item.args ?? {});
      return;
    }
    if (typeof item.text === "string") {
      cx.write_to_clipboard(item.text);
    }
  }

  /** @param {any} [cx] */
  render(cx = null) {
    const vp = safeViewport(cx);
    if (vp) this.viewport = vp;
    const t = theme();
    const len = this.items.length;
    let view = v_flex()
      .id("chat-msg-menu")
      .w_full()
      .min_h(0)
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .text_color(t.foreground);
    if (this.handle) view = view.track_focus(this.handle);
    if (typeof view.on_mouse_move === "function") {
      view = view.on_mouse_move((e, c2) => {
        if (e?.bounds) this.menuBounds = e.bounds;
        if (e?.position) this.pointer = e.position;
        const v2 = safeViewport(c2);
        if (v2) this.viewport = v2;
      });
    }
    view = view.on_key_down((e, c2) => {
      if (!len) return;
      if (e.key === "down") {
        this.at = this.at < 0 ? 0 : (this.at + 1) % len;
        if (this.items[this.at]?.kind !== "agent-menu") this.closeAgentSubmenu(c2);
      } else if (e.key === "up") {
        this.at = this.at < 0 ? len - 1 : (this.at + len - 1) % len;
        if (this.items[this.at]?.kind !== "agent-menu") this.closeAgentSubmenu(c2);
      } else if (e.key === "right") {
        const cur = this.at >= 0 ? this.items[this.at] : null;
        if (cur?.kind === "agent-menu") {
          this.openAgentSubmenu(cur, this.at, c2);
          c2?.stop_propagation?.();
        }
        return;
      } else if (e.key === "enter") {
        return this.choose(this.at >= 0 ? this.at : 0, c2);
      } else if (e.key === "escape") {
        if (this.closeAgentSubmenu(c2, { refocus: true })) {
          c2?.stop_propagation?.();
          return;
        }
        const overlay = String(props()?.overlay ?? "");
        if (overlay) closeOverlay(overlay);
        return;
      } else return;
      c2?.notify?.();
    });
    for (let i = 0; i < len; i++) {
      const item = this.items[i];
      if (i > 0 && item.separator) {
        view = view.child(div().mx(7).my(4).h(1).bg(t.border));
      }
      const ic = item.icon ?? "copy";
      const isAgentSub = item.kind === "agent-menu";
      const subOpen = isAgentSub && Boolean(this.subOverlayId);
      let row = h_flex()
        .id(`chat-msg-menu-${item.id}`)
        .flex_none()
        .h(31)
        .px(8)
        .gap(9)
        .rounded(7)
        .items_center()
        .justify_between()
        .cursor_pointer()
        .text_color(t.foreground)
        .when(i === this.at || subOpen, (el) => el.bg(t.selected))
        .hover((s) => s.bg(t.hover))
        .on_click((_e, c2) => this.choose(i, c2))
        .child(icon(ic, 14).text_color(t.muted))
        .child(div().flex_1().min_w(0).truncate().child(item.label))
        .when(Boolean(item.submenu), (el) => el.child(icon("chevron-right", 13).text_color(subOpen ? t.foreground : t.muted)))
        .when(!item.submenu && Boolean(item.hint), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(item.hint)));
      if (isAgentSub) {
        if (typeof row.on_mouse_move === "function") {
          row = row.on_mouse_move((e, c2) => {
            if (e?.bounds) this.rowBounds = e.bounds;
            if (e?.position) this.pointer = e.position;
            const v2 = safeViewport(c2);
            if (v2) this.viewport = v2;
          });
        }
        if (typeof row.on_mouse_down === "function") {
          row = row.on_mouse_down("left", (e) => {
            if (e?.bounds) this.rowBounds = e.bounds;
            if (e?.position) this.pointer = e.position;
          });
        }
        if (typeof row.on_hover === "function") {
          row = row.on_hover((h, c2) => this.onAgentRowHover(item, i, h, c2));
        }
      } else if (typeof row.on_hover === "function") {
        row = row.on_hover((h, c2) => this.onSiblingHover(h, c2));
      }
      view = view.child(row);
    }
    return view;
  }
}
