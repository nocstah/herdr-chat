// /fork in a terminal view: the chat forks the person's own TUI the way they would there. Each view knows
// its agent's way (providers/claude/terminal.ts: /branch then /rewind; providers/antigravity/terminal.ts:
// /fork then /rewind; providers/pi/terminal.ts: herdr-chat-lock's command, Pi's own fork). They share what
// the person sees: the same list of their messages (the chat's /fork picker), the message back in the chat's
// composer and out of the TUI's input, the same refusals, and an error that leaves the TUI where it was.
// Here: those refusals, and the walk up an agent's rewind list to the row of a message.
import { spawn } from "node:child_process";
import { AgentError } from "./types.ts";

/** Where a terminal view is, as /fork needs it. */
export type ForkGate = {
  agent: string;
  live: boolean;
  /** The agent runs in its terminal (not back at the shell). */
  runs: boolean;
  forking: boolean;
  status: string | null;
  /** What to say while the agent asks something (its card, or its terminal). */
  asking: string;
};

/** Throws why the TUI can't fork now, if it can't: it ended, it's forking, it isn't running, it works or asks. */
export function refuseFork(g: ForkGate): void {
  if (!g.live) throw new AgentError(`${g.agent}'s terminal has ended.`, true);
  if (g.forking) throw new Error(`${g.agent} is already forking in its terminal.`);
  if (!g.runs) throw new Error(`${g.agent} isn't running in its terminal. Start it there (Ctrl+Shift+J flips to it).`);
  // The person's run is theirs: the chat doesn't stop it to fork.
  if (g.status === "working") throw new Error(`${g.agent} is working: fork once it's done (or stop it first).`);
  if (g.status === "blocked") throw new Error(g.asking);
}

/**
 * Throws unless the TUI's input is empty (`input`: what it holds, null when the screen shows something else).
 * A command typed into it would go after what's there, and Enter would send both as a message.
 */
export function refuseInput(agent: string, input: string | null): void {
  if (input === null) throw new Error(`${agent} has something open in its terminal: close it there first (Ctrl+Shift+J shows it), then fork.`);
  if (input.trim()) throw new Error(`${agent}'s input has text in its terminal: send or clear it there first (Ctrl+Shift+J shows it), then fork.`);
}

/** Said to a message sent while the TUI forks. */
export const forkingNow = (agent: string) => `${agent} is forking in its terminal: send when it's done.`;

/** The error a fork that went wrong ends with: the TUI is back where it was. */
export const forkFailed = (agent: string, why: string, back: string) => `Couldn't fork in ${agent}'s terminal: ${why}. ${back}`;

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/** A row of a rewind list (or another message's label) shows that label: the same, or its start cut off with "…" or "...". */
export function sameRow(row: string, label: string): boolean {
  const t = row.trim();
  const cut = /(?:…|\.\.\.)$/.exec(t);
  const whole = squash(t);
  const head = cut ? squash(t.slice(0, -cut[0].length)) : whole;
  if (!head || !label) return false;
  return whole === label || (cut !== null && label.startsWith(head));
}

/** A rewind list as the screen shows it: the row under the cursor, where it is, and all its lines (a scroll changes them). */
export type RewindList = { selected: string; at: number; drawn: string };

/**
 * Up a rewind list, one row at a time from "(current)", to the row that shows `label`; `later` rows after it
 * show the same and are stepped over. On that row `pick` goes on (Enter and what comes after): null when it was
 * the message, or the list back on screen when it wasn't (another message that looks the same), to go on up.
 */
export async function stepToRow(o: {
  list: RewindList;
  read: (screen: string) => RewindList | null;
  until: <T>(f: (screen: string) => T | null, ms: number) => Promise<T | null>;
  keys: (keys: string[]) => Promise<void>;
  label: string;
  later: number;
  max: number;
  pick: () => Promise<RewindList | null>;
}): Promise<void> {
  let list = o.list;
  let later = o.later;
  for (let step = 0; step < o.max; step++) {
    const was = list;
    await o.keys(["up"]);
    const moved = await o.until((s): RewindList | null => {
      const l = o.read(s);
      return l && (l.at !== was.at || l.drawn !== was.drawn) ? l : null;
    }, 1500);
    // The cursor stays at the top: the message isn't listed.
    if (!moved) throw new Error("that message isn't in its /rewind list");
    list = moved;
    if (!sameRow(list.selected, o.label) || later-- > 0) continue;
    const back = await o.pick();
    if (!back) return;
    list = back;
  }
  throw new Error("its /rewind list is longer than it looks through");
}

/**
 * Types `text` into the terminal as a command, as `hc send` does (pasted, then Enter), until `done()` says it went
 * through. `hc send` goes on waiting seconds for a turn a command never starts: stopped then, as it is when the
 * command doesn't go through in time (it mustn't type later, after something else).
 */
export async function typeUntil(o: {
  hc: string;
  terminal: string;
  text: string;
  done: () => boolean | Promise<boolean>;
  /** What `hc send` printed when it failed, as words. */
  error: (out: string) => string;
  ms?: number;
}): Promise<void> {
  let failed: string | null = null;
  let out = "";
  const p = spawn(o.hc, ["send", "--json", o.terminal, o.text], { stdio: ["ignore", "pipe", "pipe"] });
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (out += d));
  p.on("error", (e) => (failed = e.message));
  p.on("close", (code) => {
    if (code) failed = o.error(out) || `hc send: exit ${code}`;
  });
  try {
    for (const t0 = Date.now(); ; await new Promise((r) => setTimeout(r, 100))) {
      if (await o.done()) return;
      if (failed) throw new Error(failed);
      if (Date.now() - t0 > (o.ms ?? 10_000)) throw new Error(`its ${o.text.split(" ")[0]} didn't go through`);
    }
  } finally {
    if (p.exitCode === null && p.signalCode === null) p.kill();
  }
}
