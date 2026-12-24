// Continue as chat: the session a running agent TUI has open, so a chat can
// take it over (mod new-chat continueAsChat, via `herdr-chat-host tui-session`).
// Each agent's module says how it finds it (providers/index.ts `tuiSession`).
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";

/**
 * session: the file a chat resumes; model ("provider/id") and thinking: the
 * TUI's, for a chat taking over in place; args: the agent's own arguments for
 * the same, for a sub-agent's new host (its command line is all it gets).
 */
export type TuiSession = { session: string; model?: string | null; thinking?: string | null; args?: string[] };
/** pid: the TUI's process (the terminal's foreground); cwd: its folder; label: the terminal's `herdr-chat.session` label, if any. */
export type TuiQuery = { pid: number; cwd: string; label: string | null };

/** The children of `pid` in /proc, from every thread's list (a spawn can come from any); [] when it has ended. */
export function childrenOf(pid: number, proc = "/proc"): number[] {
  const out = new Set<number>();
  let threads: string[];
  try {
    threads = readdirSync(`${proc}/${pid}/task`);
  } catch {
    return [];
  }
  for (const t of threads) {
    let s = "";
    try {
      s = readFileSync(`${proc}/${pid}/task/${t}/children`, "utf8");
    } catch {
      continue;
    }
    for (const w of s.split(/\s+/)) if (/^\d+$/.test(w)) out.add(Number(w));
  }
  return [...out];
}

let boot: number | null | undefined;
/** The boot time (ms), for process start times. */
function bootTime(proc: string): number | null {
  if (boot !== undefined && proc === "/proc") return boot;
  let b: number | null = null;
  try {
    const m = /^btime (\d+)$/m.exec(readFileSync(`${proc}/stat`, "utf8"));
    b = m ? Number(m[1]) * 1000 : null;
  } catch {}
  if (proc === "/proc") boot = b;
  return b;
}

/** A process's start (ms): /proc/<pid>/stat's starttime, in clock ticks (100 a second on Linux) after boot. */
export function startOf(pid: number, proc = "/proc"): number | null {
  try {
    const s = readFileSync(`${proc}/${pid}/stat`, "utf8");
    // The name is in parentheses and may hold spaces: the fields after its closing one.
    const rest = s.slice(s.lastIndexOf(")") + 2).split(" ");
    const ticks = Number(rest[19]); // field 22 overall
    const b = bootTime(proc);
    return Number.isFinite(ticks) && b !== null ? b + ticks * 10 : null;
  } catch {
    return null;
  }
}

/** The children of `pid` where /proc doesn't list them (macOS). */
function pgrepChildren(pid: number): number[] {
  try {
    return execFileSync("pgrep", ["-P", String(pid)], { encoding: "utf8", timeout: 3000 }).split("\n").map(Number).filter((c) => c > 0);
  } catch {
    return []; // pgrep exits 1 with no children
  }
}

/**
 * The process and its descendants (an agent's launcher may run the real one as a child), parents first, each one's
 * children by pid; no further down once it has 64. The terminal views walk it a few times on every session check, so
 * where /proc lists children it starts no process: a pgrep for each one blocked the host about 200 ms a walk.
 */
export function processTree(pid: number, proc = "/proc"): number[] {
  const listed = existsSync(`${proc}/thread-self/children`); // Linux, but not every kernel (CONFIG_PROC_CHILDREN)
  const out = [pid];
  for (let i = 0; i < out.length && out.length < 64; i++) {
    out.push(...(listed ? childrenOf(out[i]!, proc).sort((a, b) => a - b) : pgrepChildren(out[i]!)));
  }
  return out;
}

/** When the process started (ms), or null. */
export function processStart(pid: number): number | null {
  const start = startOf(pid);
  if (start !== null) return start;
  try {
    const s = Number(execFileSync("ps", ["-o", "etime=", "-p", String(pid)], { encoding: "utf8", timeout: 3000 }).trim().replace(/^(\d+)-/, (_m, d) => `${d * 24}:`).split(":").reduce((a, x) => a * 60 + Number(x), 0));
    return Number.isFinite(s) ? Date.now() - s * 1000 : null;
  } catch {
    return null;
  }
}

/** The files the processes have open (`lsof`), or []. */
export function openFiles(pids: number[]): string[] {
  try {
    return execFileSync("lsof", ["-p", pids.join(","), "-Fn"], { encoding: "utf8", timeout: 5000 }).split("\n").filter((l) => l.startsWith("n")).map((l) => l.slice(1));
  } catch (e) {
    const out = (e as { stdout?: string }).stdout;
    return typeof out === "string" ? out.split("\n").filter((l) => l.startsWith("n")).map((l) => l.slice(1)) : [];
  }
}
