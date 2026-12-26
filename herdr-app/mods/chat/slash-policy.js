// Terminal-view slash command routing policy: decides whether typing `/cmd [args]`
// in Chat View stays in place or temporarily visits the underlying TUI (`visitTerminal`)
// for commands that open an interactive terminal picker/editor or terminal-only screen.
// (Zero toolkit imports so Node tests run it directly.)

export const VIEW_IN_PLACE = new Set([
  "persistent", "compact", "clear", "context", "init", "review", "memory",
  "export", "new", "plan", "goal", "grill-me", "learn", "boost", "swarm",
  "btw", "reload", "clone",
]);

/** Additional `omp` slash commands that toggle modes or execute in place without opening a TUI screen. */
const OMP_IN_PLACE = new Set([
  ...VIEW_IN_PLACE,
  "fast", "ultrafast", "slow", "guided-goal", "loop", "prewalk",
  "extended-context", "computer", "skillful", "text-tools", "browser",
  "autoresearch", "ratchet", "fresh", "shake", "handoff", "retry",
  "commit", "rename", "pin", "unpin", "move", "wt", "add-dir",
  "remove-dir", "force", "forget-approvals", "share", "security",
]);

/** Commands that apply in place when given arguments, and open a TUI screen only when invoked bare. */
const BASE_IN_PLACE_WITH_ARGS = new Set(["model", "effort", "thinking", "name"]);
const OMP_IN_PLACE_WITH_ARGS = new Set([
  ...BASE_IN_PLACE_WITH_ARGS,
  "switch", "modelpreset", "sampling", "todo", "jobs", "session",
]);

/**
 * True when running `/<cmd> <args>` from a terminal-backed Chat View should
 * temporarily flip to the underlying TUI (`visitTerminal`).
 *
 * @param {string | null | undefined} provider
 * @param {string} cmd
 * @param {string} [args]
 * @returns {boolean}
 */
export function shouldVisitTerminalForSlash(provider, cmd, args = "") {
  const name = String(cmd ?? "").trim().toLowerCase();
  const rest = String(args ?? "").trim();
  if (!name) return false;

  if (provider === "omp") {
    if (name === "advisor") {
      // `/advisor`, `/advisor on|off`, `/advisor status`, `/advisor dump [raw]` stay in Chat View
      // (host captures omp's report box inline); only `/advisor configure` opens an interactive TUI editor.
      const sub = rest.split(/\s+/)[0]?.toLowerCase() ?? "";
      return sub === "configure";
    }
    if (OMP_IN_PLACE.has(name)) return false;
    if (OMP_IN_PLACE_WITH_ARGS.has(name) && Boolean(rest)) return false;
    return true;
  }

  if (VIEW_IN_PLACE.has(name)) return false;
  if (BASE_IN_PLACE_WITH_ARGS.has(name) && Boolean(rest)) return false;
  return true;
}
