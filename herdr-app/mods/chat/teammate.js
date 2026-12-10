// Team Chat Sharing collaborator message attribution helpers (pure, no GPUI imports).

/** `[teammate: Name]\ntext` → {author, text} (Team Chat Sharing collaborator attribution). */
export function unwrapTeammate(text) {
  const m = /^\[teammate:\s*([^\]]{1,40})\]\r?\n([\s\S]*)$/.exec(text ?? "");
  if (!m) return { author: null, text: text ?? "" };
  const author = m[1].trim();
  return author ? { author, text: m[2] } : { author: null, text: text ?? "" };
}
