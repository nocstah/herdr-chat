// Which session a Pi TUI in a Herdr terminal has open, for the terminal view
// (terminal.ts).
//
// In a Herdr terminal, the installed `herdr-chat-lock` extension labels the
// terminal `herdr-chat.session=<file>` on startup and on every session switch
// (/new, /resume, /fork, /tree). That label is authoritative even before the
// first message writes the JSONL file to disk, and disambiguates multiple Pi
// terminals open in the same folder. When the label is absent (extension not
// loaded yet or disabled), we fall back to `--session <path|id>` on the Pi
// process's argv and finally to the newest session JSONL created/modified in
// Pi's session folder for `cwd` since the TUI process started.
import { closeSync, constants as fsConstants, existsSync, fstatSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, statSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import { processStart, processTree } from "../tui.ts";
import { realDir } from "../../jsonl.ts";

/** Pi subcommands that aren't the interactive TUI. */
const NOT_TUI = new Set([
  "install", "remove", "uninstall", "update", "list", "config", "auth", "mcp",
]);

/** Flags that take the next word as their value. */
const VALUE_FLAGS = new Set([
  "--provider", "--model", "--api-key", "--system-prompt", "--append-system-prompt",
  "--mode", "--session", "--session-id", "--fork", "--session-dir", "--agent-dir",
  "--name", "-n", "--models", "--tools", "-t", "--exclude-tools", "-xt",
  "--thinking", "--extension", "-e", "--skill", "--prompt-template", "--theme",
  "--use-theme", "--tui-mode",
]);

/** Flags that indicate headless / non-TUI invocations. */
const HEADLESS_FLAGS = new Set(["-p", "--print", "--export", "--list-models", "--version", "-v", "--help", "-h"]);

const UUID_IN_NAME = /_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

export interface PiBindIO {
  tree(pid: number): number[];
  argv(pid: number): string[];
  cwd(pid: number): string | null;
  env(pid: number, name: string): string | null;
  startTimeMs(pid: number): number | null;
  exists(path: string): boolean;
  readDir(dir: string): string[];
  mtime(path: string): number | null;
  readText(path: string): string | null;
}

export type PiBinding =
  | { id: string | null; path: string; agentDir: string; tuiPid: number; argv: string[]; how: "label" | "argv" | "newest" }
  | { id: null; path: null; agentDir: string; tuiPid: number | null; argv: string[]; why: "not_running" | "no_session" | "none" | "ambiguous" };

const tilde = (p: string, home: string) => p.replace(/^~(?=\/|$)/, home);

/** Extracts the value of a CLI flag (`--flag val` or `--flag=val`) from `argv`. */
export function flagValue(argv: string[], ...flags: string[]): string | null {
  const set = new Set(flags);
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") break;
    if (set.has(a) && i + 1 < argv.length) return argv[i + 1]!;
    for (const f of flags) {
      if (a.startsWith(`${f}=`)) return a.slice(f.length + 1);
    }
  }
  return null;
}

/** Whether `argv` contains any of the given boolean flags before `--`. */
export function hasFlag(argv: string[], ...flags: string[]): boolean {
  const set = new Set(flags);
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") break;
    if (set.has(a)) return true;
  }
  return false;
}

/** Whether `argv` is an interactive Pi TUI process (not `--mode rpc|json|text`, `-p`, or a subcommand). */
export function isPiTui(argv: string[]): boolean {
  if (!argv.length) return false;
  const prog = basename(argv[0] ?? "");
  let rest: string[];
  if (prog === "pi") {
    rest = argv.slice(1);
  } else if ((prog === "node" || prog === "bun") && argv.length >= 2 && basename(argv[1] ?? "") === "pi") {
    rest = argv.slice(2);
  } else {
    return false;
  }
  let sub: string | null = null;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--") break;
    const eq = a.indexOf("=");
    const flag = eq > 0 ? a.slice(0, eq) : a;
    if (HEADLESS_FLAGS.has(flag)) return false;
    if (flag === "--mode") {
      const val = eq > 0 ? a.slice(eq + 1) : rest[i + 1];
      if (val && val !== "interactive") return false;
      if (eq < 0) i++;
      continue;
    }
    if (VALUE_FLAGS.has(flag)) {
      if (eq < 0) i++;
      continue;
    }
    if (!a.startsWith("-")) {
      sub = a;
      break;
    }
  }
  return sub === null || !NOT_TUI.has(sub);
}

/** Where Pi keeps its config/settings for `pid` (default `~/.pi/agent`). */
export function piAgentDirOf(pid: number, argv: string[], io: PiBindIO): string {
  const home = io.env(pid, "HOME") ?? homedir();
  const flag = flagValue(argv, "--agent-dir");
  if (flag) {
    const cwd = io.cwd(pid) ?? process.cwd();
    return isAbsolute(flag) || flag.startsWith("~") ? tilde(flag, home) : resolve(cwd, flag);
  }
  const envDir = io.env(pid, "PI_CODING_AGENT_DIR") ?? process.env.PI_CODING_AGENT_DIR;
  if (envDir) return tilde(envDir, home);
  return join(home, ".pi", "agent");
}

/** Session storage folder for this Pi TUI process. */
export function piSessionDirOf(pid: number, argv: string[], cwd: string, agentDir: string, io: PiBindIO): string {
  const home = io.env(pid, "HOME") ?? homedir();
  const flag = flagValue(argv, "--session-dir");
  const envDir = io.env(pid, "PI_CODING_AGENT_SESSION_DIR");
  let fromSettings: string | null = null;
  if (!flag && !envDir) {
    for (const p of [join(agentDir, "settings.json"), join(cwd, ".pi", "settings.json")]) {
      const txt = io.readText(p);
      if (!txt) continue;
      try {
        const parsed = JSON.parse(txt);
        if (typeof parsed?.sessionDir === "string" && parsed.sessionDir) fromSettings = parsed.sessionDir;
      } catch {}
    }
  }
  const custom = flag ?? (envDir ? tilde(envDir, home) : null) ?? (fromSettings ? tilde(fromSettings, home) : null);
  if (custom) return resolve(cwd, tilde(custom, home));
  return join(agentDir, "sessions", `--${realDir(resolve(cwd)).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
}

/** Session ID from a Pi session filename (`..._<uuid>.jsonl`), or from the file's header line. */
export function piSessionIdOf(path: string, io?: Pick<PiBindIO, "readText">): string | null {
  const m = UUID_IN_NAME.exec(basename(path));
  if (m) return m[1]!;
  const txt = io?.readText(path);
  if (txt) {
    const nl = txt.indexOf("\n");
    const first = nl >= 0 ? txt.slice(0, nl) : txt;
    try {
      const h = JSON.parse(first);
      if (h?.type === "session" && typeof h.id === "string" && h.id) return h.id;
    } catch {}
  }
  return null;
}

/**
 * Find the session currently open in the Pi TUI running under `pid` (the terminal's
 * foreground process or a descendant).
 */
export function bindPiSession(pid: number, fallbackCwd: string, labelSession: string | null, io: PiBindIO): PiBinding {
  const tree = io.tree(pid);
  let tui: number | null = null;
  let argv: string[] = [];
  for (const p of tree) {
    const a = io.argv(p);
    if (isPiTui(a)) {
      tui = p;
      argv = a;
      break;
    }
  }
  const agentDir = piAgentDirOf(tui ?? pid, argv, io);
  if (tui === null) return { id: null, path: null, agentDir, tuiPid: null, argv: [], why: "not_running" };

  if (hasFlag(argv, "--no-session")) {
    return { id: null, path: null, agentDir, tuiPid: tui, argv, why: "no_session" };
  }

  // 1. Authoritative: herdr-chat-lock extension's terminal label (`herdr-chat.session=<path>`).
  if (labelSession && labelSession.trim()) {
    const p = labelSession.trim();
    return { id: piSessionIdOf(p, io), path: p, agentDir, tuiPid: tui, argv, how: "label" };
  }

  const cwd = io.cwd(tui) ?? fallbackCwd;
  const sessionDir = piSessionDirOf(tui, argv, cwd, agentDir, io);

  // 2. Explicit `--session <path|id>` on Pi's command line.
  const sessArg = flagValue(argv, "--session");
  if (sessArg) {
    const candidate = isAbsolute(sessArg) ? sessArg : resolve(cwd, sessArg);
    if (sessArg.endsWith(".jsonl") || io.exists(candidate)) {
      return { id: piSessionIdOf(candidate, io), path: candidate, agentDir, tuiPid: tui, argv, how: "argv" };
    }
    const matches = io.readDir(sessionDir)
      .filter((f) => f.endsWith(".jsonl") && f.includes(sessArg))
      .map((f) => join(sessionDir, f));
    if (matches.length === 1) {
      return { id: piSessionIdOf(matches[0]!, io), path: matches[0]!, agentDir, tuiPid: tui, argv, how: "argv" };
    }
  }

  // 3. Fallback when herdr-chat-lock is absent: newest `.jsonl` written in `sessionDir` since the TUI started.
  const started = io.startTimeMs(tui);
  const files = io.readDir(sessionDir)
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => {
      const p = join(sessionDir, f);
      return { path: p, mtime: io.mtime(p) ?? 0 };
    })
    .filter((x) => started === null || x.mtime >= started - 2000)
    .sort((a, b) => b.mtime - a.mtime);

  if (files.length === 1) {
    return { id: piSessionIdOf(files[0]!.path, io), path: files[0]!.path, agentDir, tuiPid: tui, argv, how: "newest" };
  }
  if (files.length > 1) {
    // If the newest file is clearly separated in mtime (> 5 s newer than runner-up), prefer it; otherwise ambiguous.
    if (files[0]!.mtime - files[1]!.mtime > 5000) {
      return { id: piSessionIdOf(files[0]!.path, io), path: files[0]!.path, agentDir, tuiPid: tui, argv, how: "newest" };
    }
    return { id: null, path: null, agentDir, tuiPid: tui, argv, why: "ambiguous" };
  }

  return { id: null, path: null, agentDir, tuiPid: tui, argv, why: "none" };
}

// ---------------------------------------------------------------- Linux /proc

function argvOf(pid: number): string[] {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter((a, i, all) => a || i < all.length - 1);
  } catch {
    return [];
  }
}

function envOf(pid: number, name: string): string | null {
  try {
    for (const kv of readFileSync(`/proc/${pid}/environ`, "utf8").split("\0")) if (kv.startsWith(`${name}=`)) return kv.slice(name.length + 1) || null;
  } catch {}
  return null;
}

export const LINUX_IO: PiBindIO = {
  tree: processTree,
  argv: argvOf,
  cwd: (pid) => {
    try {
      return readlinkSync(`/proc/${pid}/cwd`);
    } catch {
      return null;
    }
  },
  env: envOf,
  startTimeMs: processStart,
  exists: existsSync,
  readDir: (dir) => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  },
  mtime: (p) => {
    try {
      return statSync(p).mtimeMs;
    } catch {
      return null;
    }
  },
  readText: (p) => {
    // Bounded regular-file read (256 KiB): covers settings.json and line 1 of huge JSONL transcripts.
    const MAX_BIND_READ = 256 * 1024;
    let fd: number | null = null;
    try {
      fd = openSync(p, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
      const st = fstatSync(fd);
      if (!st.isFile() || st.size < 0) return null;
      const len = Math.min(st.size, MAX_BIND_READ);
      if (len === 0) return "";
      const buf = Buffer.allocUnsafe(len);
      let got = 0;
      while (got < len) {
        const n = readSync(fd, buf, got, len - got, got);
        if (n <= 0) break;
        got += n;
      }
      return buf.subarray(0, got).toString("utf8");
    } catch {
      return null;
    } finally {
      if (fd !== null) {
        try { closeSync(fd); } catch {}
      }
    }
  },
};
