import { div } from "gpui-kit";
import { h_flex } from "gpui-base";

export function conversationRows(v, t) {
  const m = v.memory, rows = [];
  if (!m) return rows;
  const button = (key, label, onClick) => div().id("conversation-" + key).px(6).py(3).rounded(5)
    .text_size(11.5).text_color(t.accent).cursor_pointer().hover(s => s.bg(t.hover))
    .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); }).child(label);
  const row = (id, label) => h_flex().id("conversation-" + id).px(8).py(4).gap(4).min_w(0)
    .items_center().rounded(7).bg(t.raised).text_size(12).text_color(t.muted)
    .child(div().min_w(0).flex_1().truncate().tooltip(label).child(label));
  const back = m.returned;
  if (back && !v.store.state.dialog) {
    const span = back.minutes < 60 ? back.minutes + "m" : Math.floor(back.minutes / 60) + "h";
    const n = back.count + (back.partial ? "+" : "");
    const label = `Since you left · ${span} · ${n} ${n === "1" ? "reply" : "replies"} · ~${back.words} words`;
    const jump = (id, cx) => { m.returned = null; v.jumpToItem(id, cx); cx.notify(); };
    rows.push(row("away", label)
      .child(button("first", "First new", cx => jump(back.first, cx)))
      .when(Boolean(back.prompt && v.colW() > 465), e => e.child(button("prompt", "Last prompt", cx => jump(back.prompt, cx))))
      .child(button("dismiss", "Dismiss", cx => { m.returned = null; cx.notify(); })));
  }
  const d = m.active?.saved;
  if (d && !v.store.state.dialog && !v.launch) {
    const label = "Saved draft · " + (d.text.trim().split("\n")[0].slice(0, 80) || "Attachments") + (d.files.length ? " · " + d.files.length + " files" : "");
    rows.push(row("draft", label)
      .child(button("restore", "Restore", cx => m.restore(cx)))
      .child(button("discard", "Discard", cx => m.remove(cx))));
  }
  const n = v.inflightSends.size;
  if (n) {
    const first = v.inflightSends.values().next().value;
    const state = first.waiting ? "Awaiting confirmation" : "Sending…";
    const summary = n > 1 ? n + " messages" : String(first.rawText || first.text || "Attachment").split("\n")[0].slice(0, 90);
    rows.push(row("sending", state + " · " + summary));
  } else if (m.delivery && !v.failedSends.length) {
    rows.push(div().id("conversation-delivery").px(8).text_size(11).text_color(t.muted).child(m.delivery.text));
  }
  return rows;
}
