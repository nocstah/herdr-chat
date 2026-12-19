// The environment an agent CLI runs in under the chat host.

/**
 * Marked as run by the host (HERDR_CHAT_HOST), without Herdr's hook variables: the
 * agent's own Herdr hook would report this host's pane status beside our OSC 7501.
 */
export function agentEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HERDR_CHAT_HOST: "1", ...extra };
  delete env.HERDR_PANE_ID;
  delete env.HERDR_SOCKET_PATH;
  delete env.HERDR_ENV;
  return env;
}

/**
 * A `/btw` side agent's environment: without Herdr's hook variables, as the chat's agent runs, but not marked
 * as it (no HERDR_CHAT_HOST). A hook takes that mark to mean the chat shows an approval card beside it and
 * waits long for a device's answer; a side agent has no card, so its hook must give up soon and let it answer.
 */
export function sideAgentEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = agentEnv(extra);
  if (extra.HERDR_CHAT_HOST === undefined) delete env.HERDR_CHAT_HOST;
  return env;
}
