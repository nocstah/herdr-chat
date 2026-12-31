// The face a terminal shows when Claude Code or Codex starts in it:
// settings.json's `claude.face` and `codex.face`, "chat" for its chat view
// (the terminal view, faces.js) or "terminal" for the terminal as it is;
// DEFAULT_FACE without one. The commands block (main.js FirstFace) looks at
// the terminals every half second and flips one where the agent just
// started, as the flip key does: a new terminal, or `claude` or `codex` typed
// in a shell. Once per start: flipping back to the terminal stays until the
// agent starts there again. Terminals that already ran it when the app
// started keep the face the layout document kept.
//
// Another machine's terminal (a space of `hc machine`'s) is that machine's own
// app's to flip, with that machine's setting: its face is in its own layout
// document, which every app showing the space reads. While that app isn't
// running (only its core is: a closed lid's laptop, a server), the app that
// sees the start flips it there instead, with that machine's setting all the
// same (REMOTE_CHECK asks it). Never both: the check is that machine's app's
// socket, which answers while that app runs.
// No imports, so the tests load it (tests/host/first-face.test.ts).

/** How recent a start is to count: a terminal made, or its agent's first report, within this. */
export const RECENT_MS = 60_000;

/** The agents with a chat view of their terminal (their ids in settings.json and herdr-chat's providers). */
export const VIEW_AGENTS = ["claude", "codex", "antigravity", "pi", "omp"];

/** The launcher's shared map survives restarts. Ignore stale and nonlocal requests. */
export function freshLaunch(r, address, now = Date.now()) {
  return r?.terminal === address && [address, r?.space, r?.tab].every((id) =>
    typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id))
    && VIEW_AGENTS.includes(r.provider) && Number.isSafeInteger(r.at)
    && r.at <= now && now - r.at < 15000;
}

/** The face without a `claude.face` (or `codex.face`, or with one that's neither): its chat view. Other mods read this line as it is
 *  (OmaRelay's Settings window, to show the face a file without one gives): keep it one line. */
export const DEFAULT_FACE = "chat";

/** The command that shows every agent here in one face, now and from now on ("chat", "terminal" or "toggle" after a colon;
 *  main.js allFaces). Other mods read this line as it is: keep it one line. */
export const ALL_FACES_COMMAND = "new-chat.all-faces";

/** Default chat reply style. Other mods read this line and the next as they are: keep each on one line. */
export const DEFAULT_REPLY_STYLE = "full";
export const REPLY_STYLES = ["full", "clean"];

/** Shared state key broadcasting the live global reply style across open chat panes. */
export const REPLY_STYLE_SHARED = "herdr-chat.reply-style";

/** Default whether Recap predefined-answer buttons show above the Chat composer. Other mods read this line as it is: keep it one line. */
export const DEFAULT_RECAP_REPLIES = true;

/** Shared state key broadcasting live whether Recap predefined-answer buttons show above the Chat composer. */
export const RECAP_REPLIES_SHARED = "herdr-chat.recap-replies";

/** Default in-stream end-of-turn Recap card mode in Chat view ("smart" | "expanded" | "compact" | "off"). Other mods read this line as it is: keep it one line. */
export const DEFAULT_RECAP_FOOTER = "smart";

/** Shared state key broadcasting live the in-stream end-of-turn Recap card mode across open chat panes. */
export const RECAP_FOOTER_SHARED = "herdr-chat.recap-footer";

/** Valid display.recapFooter values. */
export const RECAP_FOOTER_MODES = ["smart", "expanded", "compact", "off"];

/** Default Image Gallery auto-trigger mode in Chat view ("auto" | "manual" | "off"). Other mods read this line as it is: keep it one line. */
export const DEFAULT_IMAGE_GALLERY = "auto";

/** Shared state key broadcasting live the Image Gallery auto-trigger mode across open chat panes. */
export const IMAGE_GALLERY_SHARED = "herdr-chat.image-gallery";

/** Valid display.imageGallery values. */
export const IMAGE_GALLERY_MODES = ["auto", "manual", "off"];

/** Default PDF attachment handling in Chat view ("auto" | "raw" | "markdown" | "ocr"). One-line export for external mods. */
export const DEFAULT_ATTACHMENTS_PDF = "auto";

/** Default Office document handling in Chat view ("markdown" | "raw"). One-line export for external mods. */
export const DEFAULT_ATTACHMENTS_OFFICE = "markdown";

/** Default OCR fallback when Local AI is paused ("tesseract" | "ask" | "off"). One-line export for external mods. */
export const DEFAULT_ATTACHMENTS_PAUSED_OCR = "tesseract";

/** Shared state key broadcasting live attachment preparation policy across open chat panes. */
export const ATTACHMENTS_POLICY_SHARED = "herdr-chat.attachments-policy";

export const ATTACHMENTS_PDF_MODES = ["auto", "raw", "markdown", "ocr"];
export const ATTACHMENTS_OFFICE_MODES = ["markdown", "raw"];
export const ATTACHMENTS_PAUSED_MODES = ["tesseract", "ask", "off"];

/** Plain and Simple, which rewrote replies until December 2026, read as Clean (the chat mod's reply-style.js too).
 *  @param {any} settings data/herdr-chat/settings.json, null when it can't be read @returns {"full" | "clean"} */
export function replyStyleOf(settings) {
  const style = settings?.display?.replyStyle;
  return style === "clean" || style === "plain" || style === "simple" ? "clean" : DEFAULT_REPLY_STYLE;
}

/** settings.json with `display.replyStyle` set, the rest as it was. @param {any} settings @param {"full" | "clean"} style */
export function withReplyStyle(settings, style) {
  const s = settings && typeof settings === "object" && !Array.isArray(settings) ? settings : {};
  const display = s.display && typeof s.display === "object" && !Array.isArray(s.display) ? s.display : {};
  return { ...s, display: { ...display, replyStyle: style } };
}

/** @param {any} settings data/herdr-chat/settings.json, null when it can't be read @returns {boolean} */
export function recapRepliesOf(settings) {
  const on = settings?.display?.recapReplies;
  return typeof on === "boolean" ? on : DEFAULT_RECAP_REPLIES;
}

/** settings.json with `display.recapReplies` set, the rest as it was. @param {any} settings @param {boolean} on */
export function withRecapReplies(settings, on) {
  const s = settings && typeof settings === "object" && !Array.isArray(settings) ? settings : {};
  const display = s.display && typeof s.display === "object" && !Array.isArray(s.display) ? s.display : {};
  return { ...s, display: { ...display, recapReplies: Boolean(on) } };
}

/** @param {any} settings data/herdr-chat/settings.json, null when it can't be read @returns {"smart" | "expanded" | "compact" | "off"} */
export function recapFooterOf(settings) {
  const mode = settings?.display?.recapFooter;
  return RECAP_FOOTER_MODES.includes(mode) ? mode : DEFAULT_RECAP_FOOTER;
}

/** settings.json with `display.recapFooter` set, the rest as it was. @param {any} settings @param {"smart" | "expanded" | "compact" | "off"} mode */
export function withRecapFooter(settings, mode) {
  const s = settings && typeof settings === "object" && !Array.isArray(settings) ? settings : {};
  const display = s.display && typeof s.display === "object" && !Array.isArray(s.display) ? s.display : {};
  const valid = RECAP_FOOTER_MODES.includes(mode) ? mode : DEFAULT_RECAP_FOOTER;
  return { ...s, display: { ...display, recapFooter: valid } };
}

/** @param {any} settings data/herdr-chat/settings.json, null when it can't be read @returns {"auto" | "manual" | "off"} */
export function imageGalleryOf(settings) {
  const mode = settings?.display?.imageGallery;
  return IMAGE_GALLERY_MODES.includes(mode) ? mode : DEFAULT_IMAGE_GALLERY;
}

/** settings.json with `display.imageGallery` set, the rest as it was. @param {any} settings @param {"auto" | "manual" | "off"} mode */
export function withImageGallery(settings, mode) {
  const s = settings && typeof settings === "object" && !Array.isArray(settings) ? settings : {};
  const display = s.display && typeof s.display === "object" && !Array.isArray(s.display) ? s.display : {};
  const valid = IMAGE_GALLERY_MODES.includes(mode) ? mode : DEFAULT_IMAGE_GALLERY;
  return { ...s, display: { ...display, imageGallery: valid } };
}

/** @param {any} settings data/herdr-chat/settings.json */
export function attachmentsPolicyOf(settings) {
  const a = settings?.attachments && typeof settings.attachments === "object" ? settings.attachments : {};
  const pdf = ATTACHMENTS_PDF_MODES.includes(a.pdf) ? a.pdf : DEFAULT_ATTACHMENTS_PDF;
  const office = ATTACHMENTS_OFFICE_MODES.includes(a.office) ? a.office : DEFAULT_ATTACHMENTS_OFFICE;
  const images = a.images === "ocr" ? "ocr" : "raw";
  const autoOcrWhenPaused = ATTACHMENTS_PAUSED_MODES.includes(a.autoOcrWhenPaused) ? a.autoOcrWhenPaused : DEFAULT_ATTACHMENTS_PAUSED_OCR;
  const threshold = Number(a.pdfAutoPageThreshold);
  const pdfAutoPageThreshold = Number.isFinite(threshold) && threshold >= 1 && threshold <= 500 ? Math.round(threshold) : 12;
  return { pdf, office, images, autoOcrWhenPaused, pdfAutoPageThreshold };
}

/** settings.json with `attachments` merged cleanly, the rest as it was. */
export function withAttachmentsPolicy(settings, patch) {
  const s = settings && typeof settings === "object" && !Array.isArray(settings) ? settings : {};
  const cur = attachmentsPolicyOf(s);
  const next = attachmentsPolicyOf({ attachments: { ...cur, ...(patch && typeof patch === "object" ? patch : {}) } });
  return { ...s, attachments: next };
}

/** @param {any} settings data/herdr-chat/settings.json, null when it can't be read @param {string} [agent] @returns {"chat" | "terminal"} */
export function faceOf(settings, agent = "claude") {
  const face = settings?.[agent]?.face;
  return face === "chat" || face === "terminal" ? face : DEFAULT_FACE;
}

/** settings.json with the agent's `face` set, the rest as it was. @param {any} settings @param {"chat" | "terminal"} face @param {string} [agent] */
export function withFace(settings, face, agent = "claude") {
  const s = settings && typeof settings === "object" && !Array.isArray(settings) ? settings : {};
  const own = s[agent] && typeof s[agent] === "object" && !Array.isArray(s[agent]) ? s[agent] : {};
  return { ...s, [agent]: { ...own, face } };
}

/** settings.json with every agent's `face` set, the rest as it was. @param {any} settings @param {"chat" | "terminal"} face */
export function withAllFaces(settings, face) {
  return VIEW_AGENTS.reduce((s, agent) => withFace(s, face, agent), settings);
}

/** The face `new-chat.all-faces:<arg>` asks for; null when it's none. A toggle goes to the chat views only from "every agent opens in its terminal".
 *  @param {string} arg @param {any} settings @returns {"chat" | "terminal" | null} */
export function allFacesTarget(arg, settings) {
  if (arg === "chat" || arg === "terminal") return arg;
  if (arg !== "toggle" && arg !== "") return null;
  return VIEW_AGENTS.every((agent) => faceOf(settings, agent) === "terminal") ? "chat" : "terminal";
}

/** What the switch says when it's done. @param {"chat" | "terminal"} face @param {{ closed: string[], kept: string[], opened: string[] }} r */
export function allFacesSaid(face, r) {
  const n = (count, one, many) => `${count} ${count === 1 ? one : many}`;
  if (face === "chat") return `Every agent opens in its chat view from now on.${r.opened.length ? ` ${n(r.opened.length, "terminal", "terminals")} switched.` : ""}`;
  return `Every agent opens in its terminal from now on.${r.closed.length ? ` ${n(r.closed.length, "chat view", "chat views")} closed to free memory.` : ""}${
    r.kept.length ? ` ${n(r.kept.length, "is only hidden: it holds", "are only hidden: they hold")} something unsent.` : ""}`;
}

/**
 * Which terminals an agent started in since the last look: [address…]. `was`: address → ran it at the last look
 * (null at the first: nothing then). `list`: this computer's terminals as the app gives them; `runs(t)`: whether t
 * runs it now. A terminal counts when it runs it now and didn't at the last look, and its start is recent
 * (made, or its status last changed, within RECENT_MS: the core's created_ms and status_ms), so one the app only
 * lists late as it starts, running it for hours, doesn't. Without those times, only a change seen here counts.
 * @param {Map<string, boolean> | null} was @param {any[]} list @param {(t: any) => boolean} runs @param {number} now
 */
export function started(was, list, runs, now) {
  if (!was) return [];
  const out = [];
  for (const t of list) {
    if (!t?.address || !runs(t) || was.get(t.address)) continue;
    const times = [t.created_ms, t.status_ms].filter((x) => typeof x === "number");
    if (times.length ? Math.max(...times) >= now - RECENT_MS : was.has(t.address)) out.push(t.address);
  }
  return out;
}

/**
 * What a machine says of its own first face, run there with /bin/sh (BSD sed too): whether its herdr-chat has the
 * setting (this file), whether its Herdr app runs (its socket answers a connection: tried with the node its install
 * named; a socket that can't be tried counts as running, so the two apps never both flip), its default (this file's
 * DEFAULT_FACE line, the terminal for a build from before it had one), the agents it has a view for (its VIEW_AGENTS
 * line, Claude Code alone before it had one), then its settings.json after a \x1e line.
 */
export const REMOTE_CHECK = [
  'h="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"; h="${h%/}"; f="$h/mods/new-chat/first-face.js"',
  '[ -f "$f" ] || { echo "herdr-chat=0"; exit 0; }',
  "d=$(sed -nE 's/^export const DEFAULT_FACE = \"(chat|terminal)\";$/\\1/p' \"$f\" | head -n 1)",
  "v=$(sed -nE 's/^export const VIEW_AGENTS = \\[(.*)\\];$/\\1/p' \"$f\" | head -n 1 | tr -d '\" ')",
  "n=$(sed -nE 's/^[[:space:]]*\"node\":[[:space:]]*\"([^\"]+)\".*/\\1/p' \"$h/mods/chat/config.json\" 2>/dev/null | head -n 1)",
  'a=0; if [ -S "$h/herdr-app.sock" ]; then a=1; "${n:-node}" -e \'const s=require("net").connect(process.argv[1]); s.on("connect",()=>process.exit(0)); s.on("error",()=>process.exit(1)); setTimeout(()=>process.exit(2),3000)\' "$h/herdr-app.sock" >/dev/null 2>&1; [ $? = 1 ] && a=0; fi',
  'printf "herdr-chat=1 app=%s default=%s agents=%s\\n\\036\\n" "$a" "${d:-terminal}" "${v:-claude}"',
  'cat "$h/data/herdr-chat/settings.json" 2>/dev/null; exit 0',
].join("\n");

/**
 * REMOTE_CHECK's answer: {herdrChat, app, agents, faces}, `faces` the face that machine's setting gives each agent
 * it has a view for (faceOf with its own default). Null when it isn't one (nothing then flips there from here).
 * @param {string} out @returns {{herdrChat: boolean, app: boolean, agents: string[], faces: Record<string, "chat" | "terminal">} | null}
 */
export function remoteAnswer(out) {
  const [head = "", rest = ""] = String(out ?? "").split("\n\x1e\n");
  const fields = Object.fromEntries(head.trim().split(/\s+/).map((w) => w.split("=")).filter((kv) => kv.length === 2));
  if (fields["herdr-chat"] === "0") return { herdrChat: false, app: false, agents: [], faces: {} };
  if (fields["herdr-chat"] !== "1" || !["0", "1"].includes(fields.app)) return null;
  let settings = null;
  try { settings = rest.trim() ? JSON.parse(rest) : {}; } catch {}
  const fallback = fields.default === "chat" ? "chat" : "terminal";
  const agents = (fields.agents || "claude").split(",").filter((a) => /^[a-z]+$/.test(a));
  /** @type {Record<string, "chat" | "terminal">} */
  const faces = {};
  for (const agent of agents) {
    const face = settings?.[agent]?.face;
    faces[agent] = face === "chat" || face === "terminal" ? face : fallback;
  }
  return { herdrChat: true, app: fields.app === "1", agents, faces };
}

/** Whether this app flips `agent`'s start on another machine: that machine's herdr-chat has a view for it and the
 *  setting, its own app doesn't run, and its setting for that agent is the chat view.
 *  @param {ReturnType<typeof remoteAnswer>} a @param {string} [agent] */
export function flipsThere(a, agent = "claude") {
  return Boolean(a?.herdrChat && !a.app && a.faces[agent] === "chat");
}
