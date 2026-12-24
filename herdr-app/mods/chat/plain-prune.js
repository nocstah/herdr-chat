// What the chat shows for a reply in each style. Full and Clean show it exactly as the agent wrote it; Clean only
// tucks the work behind it into one line (rows.js). Plain and Simple show the Recap model's rewrite once there is
// one, and the reply as written until then.
import { checkEvidence } from "./plain-policy.js";

export const REPLY_STYLES = [
  { value: "full", label: "Full", detail: "Original answer and work history" },
  { value: "clean", label: "Clean", detail: "Same answer, work steps tucked away · no AI" },
  { value: "plain", label: "Plain", detail: "Everyday language with explanations" },
  { value: "simple", label: "Simple", detail: "Main result, risks and decisions" },
];
export function usesRewrite(style) { return style === "plain" || style === "simple"; }
export function styleLabel(style) { return REPLY_STYLES.find(r => r.value === style)?.label ?? "Full"; }
export function styleOptions(override, fallback) {
  return [...REPLY_STYLES.map(r => ({ ...r, current: r.value === override })),
    { value: "default", label: "Use default", detail: styleLabel(fallback), current: override == null }];
}

export const REPLY_STYLE_SHARED = "herdr-chat.reply-style";
export const DEFAULT_REPLY_STYLE = "full";

/** @param {unknown} v @returns {"full" | "clean" | "plain" | "simple"} */
export function normalizeReplyStyle(v) {
  return v === "plain" || v === "clean" || v === "simple" ? v : "full";
}

const EVIDENCE = new WeakMap();

/** What a reply says about its own checks, read once per text (the view asks on every draw). @param {any} it */
function evidenceOf(it) {
  const hit = EVIDENCE.get(it);
  if (hit?.text === it.text) return hit.out;
  const out = checkEvidence(it.text);
  EVIDENCE.set(it, { text: it.text, out });
  return out;
}

/**
 * What to draw for an assistant item in a reply style, and whether the person asked for the original (`showRaw`).
 * @param {any} it assistant item
 * @param {{ style?: string, plainMode?: boolean, showRaw?: boolean }} [opts]
 */
export function plainDisplayOf(it, opts = {}) {
  const style = opts.style ?? (opts.plainMode ? "plain" : "full");
  const text = String(it?.text ?? "");
  const p = it?.plain;
  const written = {
    mode: "full",
    blocks: it?.blocks?.length ? it.blocks : [{ type: "markdown", text }],
    text,
    status: null,
    verified: null,
    hasIssues: false,
    model: null,
    canToggle: false,
    keyPrefix: "",
  };
  // An interrupted reply can have partial text. Never summarize it or show a success badge.
  const interrupted = Boolean(it?.error) || ["aborted", "length", "error"].includes(it?.stopReason);
  if (!usesRewrite(style) || !text.trim() || p?.literal || interrupted) return written;
  if (opts.showRaw) return { ...written, canToggle: true };

  const shorter = Boolean(p?.simpleText && p.simpleText !== p.text);
  if (it.streaming || p?.state !== "ready" || !p.text?.trim() || (p.text.trim() === text.trim() && !shorter)) {
    return { ...written, mode: "plain", status: it.streaming ? null : (p?.state ?? null) };
  }
  const simple = style === "simple" && shorter;
  const rewrite = simple ? p.simpleText : p.text;
  const blocks = simple ? p.simpleBlocks : p.blocks;
  const evidence = evidenceOf(it);
  return {
    mode: "plain",
    blocks: blocks?.length ? blocks : [{ type: "markdown", text: rewrite }],
    text: rewrite,
    status: "ready",
    verified: evidence.label,
    hasIssues: evidence.hasIssues,
    model: p.model ?? null,
    canToggle: true,
    keyPrefix: simple ? "simple:" : "plain:",
  };
}

/** Whole-message copy and quote include the verification pill shown beside the prose. */
export function displayedText(display) {
  return display.verified && !display.text.includes(display.verified)
    ? display.text + "\n\n" + display.verified : display.text;
}
