// The short answer to a message sent while Claude Code works (host/quick-reply.ts): under the message in the
// timeline, and in its row of the queue while it waits. Set apart from the agent's own answers by a rule on its
// left and its caption: the task went on, and it is still the task that acts on the message.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { alpha, icon, spinner } from "./util.js";
import { prose } from "./rich.js";

/** The caption: what it is, or that it is being written. `waiting`: the task hasn't read the message yet. */
export function quickReplyCaption(reply, waiting = false) {
  if (reply.state === "asking") return "Claude is replying…";
  return waiting ? "Quick reply · the task goes on" : "Quick reply";
}

/**
 * @param {{ state: "asking" | "answered", text: string, at: number }} reply
 * @param {string} id
 * @param {any} t
 * @param {{ size?: number, lineH?: number, waiting?: boolean, onLink?: any, opts?: any }} [o]
 */
export function quickReplyView(reply, id, t, { size = 13, lineH = 20, waiting = false, onLink = undefined, opts = undefined } = {}) {
  const asking = reply.state === "asking";
  return v_flex().id(`quick-${id}`).w_full().min_w(0).pl(10).gap(2).border_l_2().border_color(alpha(t.accent, 0.45))
    .child(h_flex().gap(5).items_center().text_size(11).text_color(t.dim)
      .child(asking ? spinner(10, t.dim) : icon("message-circle", 10.5))
      .child(quickReplyCaption(reply, waiting)))
    .when(Boolean(reply.text), (e) => e.child(div().w_full().min_w(0).text_size(size).line_height(`${lineH}px`).text_color(t.foreground)
      .child(prose(`quick-md-${id}`, reply.text, onLink, { t, ...(opts ?? {}) }))));
}
