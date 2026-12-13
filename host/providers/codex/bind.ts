// Which conversation a Codex TUI shows, for the terminal view (terminal.ts).
//
// Since Codex 0.157 a TUI runs its threads in the shared app-server daemon,
// which holds the rollout files open, so the TUI's process no longer says
// which one is its. What does tell, in order:
//
// 1. a rollout the TUI's own processes hold open (`codex --no-daemon`, older
//    Codex): its own;
// 2. the threads loaded right now: Codex locks `thread-writer-locks/<id>.lock`
//    while a thread is loaded and removes it when it unloads (codex-rs
//    rollout/src/writer_lock.rs, as Ovis reads it: server/codex.ts
//    heldThreadIds), its change time is when it was loaded. A TUI's thread is
//    one of them, of its folder, interactive (not `codex exec`, not a
//    subagent), loaded since the TUI started, or the one its command line
//    resumed. With no other Codex TUI in the folder the newest is its (a /new
//    or /resume there loads another, which is newer);
// 3. with others in the folder, what its screen shows: the thread whose last
//    messages are on it. Nothing certain: no binding (the view says so and
//    waits), never a guess. Idle or reattached threads may have no current
//    writer: saved history is also eligible, but only with a unique screen match.
//
// Linux reads (/proc); elsewhere only the first and the command line.
import { closeSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { homedir } from "node:os";
import { processTree } from "../tui.ts";
import { codexAtPrompt, stripCodexSidebar } from "./screen.ts";

type Rec = Record<string, any>;

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const ROLLOUT = /\/rollout-[^/]*\.jsonl$/;
const LOCK = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.lock$/i;
/** Codex subcommands that aren't a TUI (a TUI's first argument is a flag, a prompt, `resume`, `fork` or `agents`). */
const NOT_TUI = new Set([
  "app-server", "exec-server", "exec", "e", "review", "mcp-server", "mcp", "plugin", "login", "logout", "apply", "a",
  "cloud", "completion", "sandbox", "debug", "features", "remote-control", "daemon", "proto", "responses-api-proxy",
  "stdio-to-uds", "help", "doctor", "update", "upgrade", "queue", "archive", "unarchive", "delete",
  "migrate-rollouts", "migrate-nfs-db",
]);
/** Codex flags that take the next word as their value. */
const VALUE_FLAGS = new Set([
  "-c", "--config", "-m", "--model", "-p", "--profile", "-C", "--cd", "-s", "--sandbox", "-a", "--ask-for-approval",
  "-i", "--image", "--enable", "--disable", "--remote", "--remote-auth-token-env", "--local-provider", "--add-dir", "--env",
]);
/** The native Codex binary name (`codex`, or its target triple release binary), never helpers like `codex-code-mode-host`. */
const NATIVE_CODEX_BIN = /^codex(?:-(?:x86_64|aarch64)-[a-z0-9._-]+)?(?:\.exe|\.opencodex-real)?$/i;
/** A thread loaded this long before its TUI started is an earlier TUI's. */
const SLACK_MS = 2000;

/** A rollout's first record: what thread, where, and whether a person talks to it. */
export type RolloutMeta = { id: string; cwd: string | null; interactive: boolean };
export type LoadedThread = { id: string; loadedAt: number; holder: number };
export type CodexTui = { pid: number; cwd: string | null; start: number | null };

/** What the binding reads, so tests can stand in for /proc. */
export interface BindIO {
  tree(pid: number): number[];
  argv(pid: number): string[];
  cwd(pid: number): string | null;
  /** When it started (ms since 1970), or null. */
  start(pid: number): number | null;
  env(pid: number, name: string): string | null;
  /** The rollouts these processes hold open. */
  openRollouts(pids: number[]): string[];
  /** Threads loaded now in this Codex home, with who holds each; null: can't be read here. */
  loaded(home: string): LoadedThread[] | null;
  /** A thread's rollout file, or null. */
  rolloutOf(home: string, id: string): string | null;
  meta(path: string): RolloutMeta | null;
  /** Every Codex TUI process on this computer of this home (the native one, not a launcher). */
  tuis(home: string): CodexTui[];
  /** The user messages of a rollout, oldest first. */
  prompts(path: string): string[];
  /** Recent saved conversation paths, including idle threads without a writer. */
  recorded?(home: string): string[];
  /** User and assistant text for identifying an idle screen (its last answer may fill it). */
  messages?(path: string): string[];
}

export type Binding =
  | { path: string; id: string; how: "open" | "resumed" | "loaded" | "screen" }
  | { path: null; why: "none" | "ambiguous"; candidates: string[] };

const real = (p: string | null) => {
  if (!p) return p;
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

/** Whether this argv is a Codex binary (TUI, app-server, or exec), never a helper like `codex-code-mode-host`. */
export function isCodexBinary(argv: string[]): boolean {
  const prog = basename(argv[0] ?? "");
  if (NATIVE_CODEX_BIN.test(prog)) return true;
  return /^(?:node|bun)$/.test(prog) && /\/codex(?:\.js)?$/.test(argv[1] ?? "");
}

/** Whether this argv is a Codex TUI's (the native binary or its npm launcher's script). */
export function isCodexTui(argv: string[]): boolean {
  const prog = basename(argv[0] ?? "");
  let rest: string[];
  if (NATIVE_CODEX_BIN.test(prog)) rest = argv.slice(1);
  else if (/^(?:node|bun)$/.test(prog) && /\/codex(?:\.js)?$/.test(argv[1] ?? "")) rest = argv.slice(2);
  else return false;
  // The first word that isn't a flag or a flag's value (`-c key=value app-server` is a server).
  let sub: string | null = null;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--") break;
    if (VALUE_FLAGS.has(a)) i++;
    else if (!a.startsWith("-")) {
      sub = a;
      break;
    }
  }
  return sub === null || !NOT_TUI.has(sub);
}

const isNativeTui = (argv: string[]): boolean => NATIVE_CODEX_BIN.test(basename(argv[0] ?? "")) && isCodexTui(argv);

/** The thread a command line resumes (`codex resume <id>`, `fork <id>` starts another). */
export function resumedId(argvs: string[][]): string | null {
  for (const argv of argvs) {
    const at = argv.indexOf("resume");
    const id = at < 0 ? undefined : argv[at + 1];
    if (id && UUID.test(id) && UUID.exec(id)![0] === id) return id.toLowerCase();
  }
  return null;
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim();

/** How many of the conversation's last messages show on the screen as Codex draws them (`› text` or `» text`). */
export function screenScore(screen: string, prompts: string[]): number {
  const lines = stripCodexSidebar(screen).split("\n").map((l) => norm(l.replace(/^\s*[›»]\s?/, "")));
  const shown = (p: string) => {
    const head = norm(p).slice(0, 48);
    return head.length >= 4 && lines.some((l) => l.length >= 4 && (l.startsWith(head) || head.startsWith(l)));
  };
  let score = 0;
  for (const p of prompts.slice(-3)) if (shown(p)) score++;
  return score;
}

/** Saved history needs a substantial matching line; a folder or a short "yes" isn't an identity. */
export function historyScreenScore(screen: string, messages: string[]): number {
  if (!codexAtPrompt(screen)) return 0;
  const clean = (s: string) => norm(s.replace(/^\s*[›»•>*#-]\s*/, "").replace(/[`*_]/g, ""));
  const lines = stripCodexSidebar(screen).split("\n");
  // The last composer line is an unsent draft/placeholder, not transcript evidence.
  const composer = lines.findLastIndex(l => /^\s*[›»](?:\s|$)/.test(l));
  if (composer >= Math.max(0, lines.length - 14)) lines.splice(composer);
  const shown = lines.map(clean).filter(l => l.length >= 32);
  const anchors = new Set(messages.slice(-6).flatMap(m => m.split("\n")).map(clean).filter(l => l.length >= 32));
  let score = 0;
  for (const anchor of anchors) {
    const head = anchor.slice(0, 96);
    if (shown.some(l => l.startsWith(head) || head.startsWith(l))) score++;
  }
  return score;
}

/**
 * The CODEX_HOME of the TUI under `pid`. Codex 0.177+ runs non-dumpable (PR_SET_DUMPABLE=0),
 * so `/proc/<tui>/environ` can return EACCES; its dumpable children (node_repl, MCP servers)
 * inherit `CODEX_HOME` set by account launchers, and ancestors (the shell) hold exported env.
 */
export function resolveCodexHome(pid: number, io: BindIO): string {
  const tree = io.tree(pid);
  const tuiIdx = tree.findIndex((p) => isNativeTui(io.argv(p)));
  const fallbackIdx = tuiIdx >= 0 ? tuiIdx : tree.findIndex((p) => isCodexTui(io.argv(p)));
  const idx = fallbackIdx >= 0 ? fallbackIdx : 0;
  const order = [...tree.slice(idx), ...tree.slice(0, idx)];
  for (const p of order) {
    const h = io.env(p, "CODEX_HOME");
    if (h) return h;
  }
  if (process.env.CODEX_HOME) return process.env.CODEX_HOME;
  for (const p of order) {
    const h = io.env(p, "HOME");
    if (h) return join(h, ".codex");
  }
  return join(homedir(), ".codex");
}

/**
 * The conversation the Codex TUI under `pid` (the terminal's foreground) shows.
 * `screen`: its screen now, read when the threads alone don't tell.
 * `fallbackCwd`: the terminal's known folder, used when the TUI process is non-dumpable.
 */
export function bindRollout(pid: number, io: BindIO, screen?: () => string | null, fallbackCwd?: string | null): Binding {
  const tree = io.tree(pid);
  const tui = tree.find((p) => isNativeTui(io.argv(p))) ?? tree.find((p) => isCodexTui(io.argv(p))) ?? pid;
  const home = resolveCodexHome(pid, io);
  const none = (why: "none" | "ambiguous", candidates: string[] = []): Binding => ({ path: null, why, candidates });

  // 1. One it holds open itself.
  const open = [...new Set(io.openRollouts(tree).filter((f) => ROLLOUT.test(f)))].filter((f) => io.meta(f)?.interactive !== false);
  if (open.length === 1) {
    const m = io.meta(open[0]!);
    return { path: open[0]!, id: m?.id ?? UUID.exec(basename(open[0]!))?.[0] ?? "", how: "open" };
  }

  // Non-dumpable Codex (0.177+) denies /proc/<tui>/cwd; fall back to the foreground shell or tab folder, never tool children.
  const cwd = real(io.cwd(tui) ?? io.cwd(pid) ?? fallbackCwd ?? null);
  const start = io.start(tui);
  const resumed = resumedId(tree.map((p) => io.argv(p)));
  const loaded = io.loaded(home);
  if (loaded === null && resumed) {
    const path = io.rolloutOf(home, resumed);
    return path ? { path, id: resumed, how: "resumed" } : none("none");
  }

  // 2. The threads loaded now, of its folder, since it started (or the one it resumed); not one another TUI holds itself.
  const tuiPids = new Set(io.tuis(home).map((t) => t.pid));
  type Cand = { id: string; path: string; loadedAt: number; holder: number };
  const own: Cand[] = [];
  const cands: Cand[] = [];
  const saved = new Map<string, { id: string; path: string }>();
  const other = new Set<string>();
  for (const t of loaded ?? []) {
    const mineHolder = tree.includes(t.holder);
    if (tuiPids.has(t.holder) && !mineHolder) { other.add(t.id); continue; } // another TUI's own (--no-daemon)
    const path = io.rolloutOf(home, t.id);
    if (!path) continue;
    const m = io.meta(path);
    if (!m || !m.interactive) continue;
    if (mineHolder) own.push({ id: t.id, path, loadedAt: t.loadedAt, holder: t.holder });
    if (cwd !== null && real(m.cwd) === cwd) saved.set(path, { id: t.id, path });
    const mine = mineHolder || t.id === resumed || (cwd !== null && real(m.cwd) === cwd && (start === null || t.loadedAt >= start - SLACK_MS));
    if (mine) cands.push({ id: t.id, path, loadedAt: t.loadedAt, holder: t.holder });
  }
  // A `--no-daemon` TUI holding its own writer flock in /proc/locks (even when non-dumpable hides /proc/<pid>/fd).
  if (own.length === 1) return { path: own[0]!.path, id: own[0]!.id, how: "open" };
  if (own.length > 1) {
    own.sort((a, b) => b.loadedAt - a.loadedAt);
    if (!screen) return none("ambiguous", own.map((c) => c.path));
    const text = screen();
    if (text) {
      const scored = own.map((c) => ({ c, s: screenScore(text, io.prompts(c.path)) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s);
      if (scored.length && (scored.length === 1 || scored[0]!.s > scored[1]!.s)) return { path: scored[0]!.c.path, id: scored[0]!.c.id, how: "screen" };
    }
    return { path: own[0]!.path, id: own[0]!.id, how: "loaded" };
  }
  cands.sort((a, b) => b.loadedAt - a.loadedAt);
  const peers = io.tuis(home).filter((t) => !tree.includes(t.pid) && cwd !== null && real(t.cwd) === cwd);
  if (cands.length && !peers.length) return { path: cands[0]!.path, id: cands[0]!.id, how: cands[0]!.id === resumed && cands.length === 1 ? "resumed" : "loaded" };

  // 3. Others in its folder: what its screen shows.
  const text = screen?.() ?? null;
  if (text) {
    const scored = cands.map((c) => ({ c, s: screenScore(text, io.prompts(c.path)) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s);
    if (scored.length && (scored.length === 1 || scored[0]!.s > scored[1]!.s)) return { path: scored[0]!.c.path, id: scored[0]!.c.id, how: "screen" };
    // A resumed idle thread can predate this TUI or have no writer lock at all.
    // Read the recent indexes only when the usual binding couldn't identify it.
    for (const path of io.recorded?.(home) ?? []) {
      const m = io.meta(path);
      if (m?.interactive && !other.has(m.id) && cwd !== null && real(m.cwd) === cwd) saved.set(path, { id: m.id, path });
    }
    const matches = [...saved.values()].filter(c => historyScreenScore(text, io.messages?.(c.path) ?? io.prompts(c.path)) > 0);
    if (matches.length === 1) return { ...matches[0]!, how: "screen" };
  }
  return none(cands.length || saved.size ? "ambiguous" : "none", [...new Set([...cands.map(c => c.path), ...saved.keys()])]);
}

// ---------------------------------------------------------------- this computer

const metaCache = new Map<string, RolloutMeta | null>();

function readHead(path: string, max = 256 * 1024): string {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(max);
    const n = readSync(fd, buf, 0, max, 0);
    return buf.subarray(0, n).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** A rollout's session_meta: thread, folder, whether it's a person's conversation. */
export function rolloutMeta(path: string): RolloutMeta | null {
  if (metaCache.has(path)) return metaCache.get(path)!;
  let out: RolloutMeta | null = null;
  try {
    const first = readHead(path).split("\n", 1)[0] ?? "";
    const r = JSON.parse(first);
    const p: Rec = r?.type === "session_meta" && r.payload && typeof r.payload === "object" ? r.payload : {};
    if (typeof p.id === "string") {
      const source = p.source;
      const exec = source === "exec" || p.originator === "codex_exec";
      const sub = (source && typeof source === "object") || p.thread_source === "subagent" || p.thread_source === "guardian_review";
      out = { id: p.id.toLowerCase(), cwd: typeof p.cwd === "string" ? p.cwd : null, interactive: !exec && !sub };
    }
  } catch {
    return null; // not written yet: ask again
  }
  if (out) metaCache.set(path, out);
  return out;
}

/** A UUIDv7's time (ms), for the day folder a thread's rollout is in. */
function uuidTime(id: string): number | null {
  const hex = id.replace(/-/g, "").slice(0, 12);
  const t = parseInt(hex, 16);
  return id[14] === "7" && Number.isFinite(t) ? t : null;
}

const rolloutPaths = new Map<string, string>();

/** The rollout of a thread: under sessions/YYYY/MM/DD, the day its id was made (and the days around it), then the last week. */
export function findRollout(home: string, id: string): string | null {
  const key = `${home}\0${id}`;
  const known = rolloutPaths.get(key);
  if (known) return known;
  const root = join(home, "sessions");
  const t = uuidTime(id);
  const now = Date.now();
  const seen = new Set<string>();
  const days = [...(t !== null ? [0, -1, 1].map((d) => new Date(t + d * 86_400_000)) : []), ...[0, -1, -2, -3, -4, -5, -6].map((d) => new Date(now + d * 86_400_000))];
  for (const d of days) {
    const day = d.toDateString();
    if (seen.has(day)) continue;
    seen.add(day);
    const dir = join(root, String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0"));
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    const f = names.find((n) => n.startsWith("rollout-") && n.toLowerCase().endsWith(`-${id.toLowerCase()}.jsonl`));
    if (f) {
      const path = join(dir, f);
      rolloutPaths.set(key, path);
      return path;
    }
  }
  return null;
}

/** Whether `pid` runs under our own effective UID (readable via /proc/<pid>/status even when non-dumpable). */
function sameUid(pid: number): boolean {
  const me = process.getuid?.();
  if (me === undefined) return false;
  try {
    const m = /^Uid:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
    return m !== null && Number(m[1]) === me;
  } catch {
    return false;
  }
}

/** Parent PID from /proc/<pid>/stat (readable even when non-dumpable), or null. */
function ppidOf(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const ppid = Number(fields[1]);
    return Number.isInteger(ppid) && ppid > 0 ? ppid : null;
  } catch {
    return null;
  }
}

/**
 * The threads loaded now: each lock file in `thread-writer-locks` the kernel
 * shows a write flock on (/proc/locks) by a process that has that very file
 * open (or, when Codex 0.177+ runs non-dumpable and /proc/<pid>/fd denies
 * EACCES, by one of our own Codex processes holding that lock's inode), with
 * when it was made and who holds it. null off Linux.
 */
export function loadedThreads(home: string): LoadedThread[] | null {
  if (process.platform !== "linux") return null;
  let folder: string;
  try {
    folder = realpathSync(join(home, "thread-writer-locks"));
  } catch {
    return [];
  }
  const byIno = new Map<string, { id: string; born: number }>();
  for (const name of readdirSync(folder)) {
    const m = LOCK.exec(name);
    if (!m) continue;
    try {
      const st = statSync(join(folder, name), { bigint: true });
      byIno.set(st.ino.toString(), { id: m[1]!.toLowerCase(), born: Number(st.ctimeMs) });
    } catch {}
  }
  if (!byIno.size) return [];
  const out = new Map<string, LoadedThread>();
  // A lock taken or dropped between two pages of /proc/locks can hide another: three reads.
  for (let read = 0; read < 3 && out.size < byIno.size; read++) {
    let table: string;
    try {
      table = readFileSync("/proc/locks", "utf8");
    } catch {
      return null;
    }
    // `Set<string>` when /proc/<pid>/fd was readable; `"codex"` when EACCES on our own Codex binary; `null` otherwise.
    const openBy = new Map<string, Set<string> | "codex" | null>();
    for (const line of table.split("\n")) {
      const m = /^\d+:\s+FLOCK\s+\S+\s+WRITE\s+(\d+)\s+[0-9a-f]+:[0-9a-f]+:(\d+)\s/.exec(line);
      const lock = m ? byIno.get(m[2]!) : undefined;
      if (!m || !lock || out.has(lock.id)) continue;
      const pidStr = m[1]!;
      const pidNum = Number(pidStr);
      let state = openBy.get(pidStr);
      if (state === undefined) {
        try {
          const names = new Set<string>();
          for (const fd of readdirSync(`/proc/${pidStr}/fd`)) {
            try {
              const target = readlinkSync(`/proc/${pidStr}/fd/${fd}`);
              if (target.startsWith(`${folder}/`)) names.add(basename(target));
            } catch {}
          }
          state = names;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          state = (code === "EACCES" || code === "EPERM") && sameUid(pidNum) && isCodexBinary(argvOf(pidNum)) ? "codex" : null;
        }
        openBy.set(pidStr, state);
      }
      const verified = state === "codex" || (state !== null && (state.has(`${lock.id}.lock`) || [...state].some((n) => n.toLowerCase() === `${lock.id}.lock`)));
      if (verified) out.set(lock.id, { id: lock.id, loadedAt: lock.born, holder: pidNum });
    }
  }
  return [...out.values()];
}

const argvOf = (pid: number): string[] => {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter((a, i, all) => a || i < all.length - 1);
  } catch {
    return [];
  }
};

function envOf(pid: number, name: string): string | null {
  try {
    for (const kv of readFileSync(`/proc/${pid}/environ`, "utf8").split("\0")) if (kv.startsWith(`${name}=`)) return kv.slice(name.length + 1) || null;
  } catch {}
  return null;
}

let ticks: number | null = null;
let boot: number | null = null;
/** When a process started (ms), from /proc/<pid>/stat and the boot time. */
export function startOf(pid: number): number | null {
  try {
    if (boot === null) boot = Number(/^btime (\d+)/m.exec(readFileSync("/proc/stat", "utf8"))?.[1]) * 1000;
    ticks ??= 100; // USER_HZ on Linux
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const t = Number(fields[19]);
    return Number.isFinite(t) && boot ? boot + (t * 1000) / ticks : null;
  } catch {
    return null;
  }
}

function openRolloutsOf(pids: number[]): string[] {
  const out: string[] = [];
  for (const pid of pids) {
    try {
      for (const fd of readdirSync(`/proc/${pid}/fd`)) {
        try {
          const t = readlinkSync(`/proc/${pid}/fd/${fd}`);
          if (ROLLOUT.test(t)) out.push(t);
        } catch {}
      }
    } catch {}
  }
  return out;
}

function codexTuis(home: string): CodexTui[] {
  const out: CodexTui[] = [];
  let pids: string[] = [];
  try {
    pids = readdirSync("/proc").filter((n) => /^\d+$/.test(n));
  } catch {
    return out;
  }
  for (const p of pids) {
    const pid = Number(p);
    const argv = argvOf(pid);
    // The native binary, not its npm launcher (node codex.js), so each TUI counts once.
    if (!isNativeTui(argv)) continue;
    const ppid = ppidOf(pid);
    const h = envOf(pid, "CODEX_HOME") ?? (ppid ? envOf(ppid, "CODEX_HOME") : null)
      ?? join(envOf(pid, "HOME") ?? (ppid ? envOf(ppid, "HOME") : null) ?? homedir(), ".codex");
    if (real(h) !== real(home)) continue;
    let cwd: string | null = null;
    try {
      cwd = readlinkSync(`/proc/${pid}/cwd`);
    } catch {
      if (ppid) {
        try { cwd = readlinkSync(`/proc/${ppid}/cwd`); } catch {}
      }
    }
    out.push({ pid, cwd, start: startOf(pid) });
  }
  return out;
}

/** Bounded reads of growing JSONL files; callers skip a partial first or last line. */
function readTail(path: string): string {
  let text: string;
  try {
    const size = statSync(path).size;
    const from = Math.max(0, size - 512 * 1024);
    const fd = openSync(path, "r");
    try {
      const buf = Buffer.alloc(size - from);
      readSync(fd, buf, 0, buf.length, from);
      text = buf.toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return "";
  }
  return text;
}

/** Recent indexes identify files to inspect, never which conversation a pane owns. */
export function recordedRollouts(home: string): string[] {
  const ids = new Set<string>();
  for (const name of ["history.jsonl", "session_index.jsonl"]) {
    for (const line of readTail(join(home, name)).split("\n").reverse()) {
      try {
        const r = JSON.parse(line);
        const id = r.session_id ?? r.id;
        if (typeof id === "string" && UUID.exec(id)?.[0] === id) ids.add(id.toLowerCase());
      } catch {}
      if (ids.size >= 128) break;
    }
    if (ids.size >= 128) break;
  }
  return [...ids].flatMap(id => { const path = findRollout(home, id); return path ? [path] : []; });
}

export function rolloutMessages(path: string, includeAssistant = false): string[] {
  const out: string[] = [];
  for (const line of readTail(path).split("\n")) {
    try {
      const r = JSON.parse(line);
      const it = r?.payload?.item;
      // Older saved turns use these events instead of completed ThreadItems.
      if (r.type === "event_msg" && (r.payload?.type === "user_message" || (includeAssistant && r.payload?.type === "agent_message"))) {
        const text = r.payload.message;
        if (typeof text === "string" && text.trim()) out.push(text.trim());
        continue;
      }
      if (it?.type !== "UserMessage" && !(includeAssistant && it?.type === "AgentMessage")) continue;
      if (!Array.isArray(it.content)) continue;
      const t = it.content.filter((c: Rec) => c?.type === "text" || c?.type === "Text").map((c: Rec) => String(c.text ?? "")).join("\n").trim();
      if (t) out.push(t);
    } catch {}
  }
  return out;
}

export const rolloutPrompts = (path: string): string[] => rolloutMessages(path);

export const LINUX_IO: BindIO = {
  tree: processTree,
  argv: argvOf,
  cwd: (pid) => {
    try {
      return readlinkSync(`/proc/${pid}/cwd`);
    } catch {
      return null;
    }
  },
  start: startOf,
  env: envOf,
  openRollouts: openRolloutsOf,
  loaded: loadedThreads,
  rolloutOf: findRollout,
  meta: rolloutMeta,
  tuis: codexTuis,
  prompts: rolloutPrompts,
  recorded: recordedRollouts,
  messages: path => rolloutMessages(path, true),
};
