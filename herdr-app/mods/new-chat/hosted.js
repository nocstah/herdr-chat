// A terminal that is itself a chat's host, not an agent's TUI: a sub-agent
// another agent started with `hc run … claude-chat` (bin/herdr-chat-subagent labels
// its terminal herdr-chat.chat, herdr-chat.role=subagent). Its questions exist only
// in that chat: a chat view attached to the terminal, as for a TUI (faces.js), would
// read a transcript and never show one. So the flip key opens the chat itself.
//
// No imports, so tests/host/hosted.test.ts can load it.

// As connection.js runsHost: after herdr-core restarts, a kept terminal comes back as
// a login shell with the same labels. That shell is no host.
const HOST_BIN = /herdr-chat-(host|subagent)\b/;

/** The chat a live terminal is the sub-agent host of: {chat, provider}, else null. */
export function hostedChat(t) {
  const l = t?.labels ?? {};
  if (t?.state !== "live" || !l["herdr-chat.chat"] || l["herdr-chat.role"] !== "subagent") return null;
  if (Array.isArray(t.argv) && !t.argv.some((a) => HOST_BIN.test(a))) return null;
  return { chat: l["herdr-chat.chat"], provider: l["herdr-chat.provider"] ?? null };
}

/** The dialog that shows it, as chat-menu's Open as chat and the agents list's row open it. */
export function hostedDialog(hosted, address) {
  return { mod: "chat", kind: "dialog", width: 0.8, height: 0.8, props: { chat: hosted.chat, peek: address, ...(hosted.provider ? { provider: hosted.provider } : {}) } };
}
