// Chat view right-click menu, opened as a popup at the pointer (main.js openContextMenu):
// combines context-specific copy actions (selcopy.js) with Herdr's pane actions (panemenu.js:
// Rename, Split right, Split down, Zoom/Unzoom, Switch to terminal, Close pane).
// Matches Herdr's shipped terminal context menu (mods/menu/main.js): icons, shortcut hints,
// separators, and ↑/↓/Enter/Esc keyboard navigation.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { closeOverlay, panes, props, run, theme } from "herdr";
import { icon } from "./util.js";
import { planClosePane } from "./panemenu.js";

export class MessageMenu {
  /** @param {{ items?: any[] }} menu @param {any} [cx] */
  constructor(menu, cx = null) {
    this.items = Array.isArray(menu?.items) ? menu.items : [];
    this.at = -1;
    this.handle = cx?.focus_handle?.() ?? null;
    this.handle?.focus?.();
  }

  close() {
    this.handle?.release?.();
    this.handle = null;
  }

  /** @param {number} i @param {any} cx */
  choose(i, cx) {
    const item = this.items[i];
    if (!item) return;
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

  render() {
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
    view = view.on_key_down((e, cx) => {
      if (!len) return;
      if (e.key === "down") this.at = this.at < 0 ? 0 : (this.at + 1) % len;
      else if (e.key === "up") this.at = this.at < 0 ? len - 1 : (this.at + len - 1) % len;
      else if (e.key === "enter") return this.choose(this.at >= 0 ? this.at : 0, cx);
      else if (e.key === "escape") {
        const overlay = String(props()?.overlay ?? "");
        if (overlay) closeOverlay(overlay);
        return;
      } else return;
      cx.notify();
    });
    for (let i = 0; i < len; i++) {
      const item = this.items[i];
      if (i > 0 && item.separator) {
        view = view.child(div().mx(7).my(4).h(1).bg(t.border));
      }
      const ic = item.icon ?? "copy";
      const row = h_flex()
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
        .when(i === this.at, (el) => el.bg(t.selected))
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.choose(i, cx))
        .child(icon(ic, 14).text_color(t.muted))
        .child(div().flex_1().min_w(0).truncate().child(item.label))
        .when(Boolean(item.hint), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(item.hint)));
      view = view.child(row);
    }
    return view;
  }
}
