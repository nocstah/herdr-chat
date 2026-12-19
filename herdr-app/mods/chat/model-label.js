// A model's name as the footer shows it. No GPUI or Herdr imports: the chat's footer (chrome.js) and the /btw pane
// (btw.js) both use it, and Node tests import it directly.

const cap = (s) => String(s).charAt(0).toUpperCase() + String(s).slice(1);

// "Claude Haiku 4.5" → "Haiku 4.5"; "GPT-5.6 Luna" → "GPT-5.6 Luna" (no vendor word to drop).
function shortModel(name) {
  return String(name).replace(/^(Claude|Anthropic|OpenAI|Google)\s+/i, "");
}

// "claude-opus-5-5" (a terminal's transcript names the model by its id) → "Opus 5.5"; "Claude Haiku 4.5" →
// "Haiku 4.5", as the Claude app says them; any other name as it is.
export function modelLabel(name) {
  const id = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(?:\[1m\])?$/i.exec(String(name));
  return id ? `${cap(id[1].toLowerCase())} ${id[2]}${id[3] ? `.${id[3]}` : ""}` : shortModel(name);
}
