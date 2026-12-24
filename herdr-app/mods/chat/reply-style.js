// The two reply styles: Full shows a reply with its work steps; Clean shows the same reply, exactly as the agent
// wrote it, with the work behind it tucked into one line (rows.js, where it goes by `plainMode`).

export const REPLY_STYLES = [
  { value: "full", label: "Full", detail: "Original answer and work history" },
  { value: "clean", label: "Clean", detail: "Same answer, work steps tucked away" },
];
export function styleLabel(style) { return REPLY_STYLES.find(r => r.value === style)?.label ?? "Full"; }
export function styleOptions(override, fallback) {
  return [...REPLY_STYLES.map(r => ({ ...r, current: r.value === override })),
    { value: "default", label: "Use default", detail: styleLabel(fallback), current: override == null }];
}

export const REPLY_STYLE_SHARED = "herdr-chat.reply-style";
export const DEFAULT_REPLY_STYLE = "full";

/** A saved style; Plain and Simple, which rewrote replies until December 2026, read as Clean. @param {unknown} v @returns {"full" | "clean"} */
export function normalizeReplyStyle(v) {
  return v === "clean" || v === "plain" || v === "simple" ? "clean" : "full";
}
