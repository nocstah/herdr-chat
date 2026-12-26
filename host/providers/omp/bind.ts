// Which session an Oh My Pi (`omp`) TUI in a Herdr terminal has open, for the
// terminal view (terminal.ts).
//
// Binding priority:
//   1. Live `herdr-chat-omp` runtime snapshot (`$XDG_RUNTIME_DIR/herdr-chat-omp/<tid>.json`)
//      or `herdr-chat.session` / `revive.session` terminal label.
//   2. `omp`'s own PTY binding file (`~/.omp/agent/terminal-sessions/<pts>`), resolved
//      from `/proc/<pid>/fd/0` -> `/dev/pts/N` -> `pts-N`: holds exact `cwd` and
//      active session JSONL path written natively by `omp`.
//   3. `--session` / `--resume` / `--session-id` / `--restore` CLI flags on argv.
//   4. Newest `.jsonl` in `~/.omp/agent/sessions/<cwd-slug>/` created or modified
//      since the TUI process started.
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { realDir } from "../../jsonl.ts";

/** omp subcommands that are not the interactive TUI. */
const NOT_TUI: Record<string, true> = {
  agents: true, auth: true, config: true, install: true, list: true, login: true,
  logout: true, mcp: true, plugins: true, remove: true, setup: true, stats: true,
  uninstall: true, update: true, usage: true,
};

const VALUE_FLAGS: Record<string, true> = {
  "--model": true, "--smol": true, "--slow": true, "--plan": true, "--preset": true,
  "--goal": true, "--prewalk-into": true, "--plan-yolo-into": true, "--provider": true,
  "--api-key": true, "--provider-session-id": true, "--prompt-cache-key": true,
  "--system-prompt": true, "--system-prompt-template": true, "--append-system-prompt": true,
  "--agent-name": true, "--profile": true, "--alias": true, "--cwd": true, "--mode": true,
  "--config": true, "--add-dir": true, "-r": true, "--resume": true, "--session": true,
  "--restore": true, "--fork": true, "--session-dir": true, "--session-id": true,
  "--models": true, "--tools": true, "--thinking": true, "--service-tier": true,
  "--hook": true, "-e": true, "--extension": true, "--trusted-extension": true,
  "--plugin-dir": true, "--skills": true, "--skill": true, "--only-mcp": true,
  "--export": true, "--spinner-interval": true, "--max-fps": true, "--motion": true,
  "--prepaint": true,
};

const HEADLESS_FLAGS: readonly string[] = [
  "-p", "--print", "--export", "--list-models", "--version", "-v", "--help", "-h", "--alias",
];

const UUID_IN_NAME = /_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface OmpRuntimeSnapshot {
  version: number;
  pid: number;
  terminal: string;
  cwd: string | null;
  sessionFile: string | null;
  sessionId: string | null;
  sessionName: string | null;
  model: {
    provider: string;
    id: string;
    name: string;
    reasoning: boolean;
    contextWindow: number | null;
    input: string[];
    thinkingLevels?: string[];
  } | null;
  thinkingLevel: string | null;
  modes: Record<string, unknown> | null;
  contextUsage: { tokens: number | null; contextWindow: number | null; percent: number | null } | null;
  asyncJobs: OmpAsyncJob[];
  pendingApprovals: OmpPendingApproval[];
  pendingPlanReview: { active: boolean; title: string } | null;
  isIdle: boolean | null;
  updatedAt: number;
}

export interface OmpAsyncJob {
  id: string;
  kind: string;
  name: string;
  title: string | null;
  activity: string | null;
  state: string;
  startedAt: number;
  endedAt: number | null;
  outputFile: string | null;
  tokens: number | null;
  stoppable: boolean;
}

export interface OmpPendingApproval {
  id: string;
  toolName: string | null;
  title: string | null;
  message: string | null;
}

export interface OmpBindIO {
  home(): string;
  runtimeDir(): string;
  argv(pid: number): string[];
  env(pid: number, name: string): string | null;
  cwd(pid: number): string | null;
  ptyName(pid: number): string | null;
  children(pid: number): number[];
  startedAt(pid: number): number | null;
  listDir(dir: string): string[];
  stat(path: string): { mtimeMs: number; size: number } | null;
  exists(path: string): boolean;
  readText(path: string, maxBytes?: number): string | null;
}

export type OmpBinding =
  | {
      id: string | null;
      path: string;
      agentDir: string;
      tuiPid: number;
      argv: string[];
      how: "snapshot" | "label" | "pty" | "argv" | "newest";
    }
  | {
      id: null;
      path: null;
      agentDir: string;
      tuiPid: number | null;
      argv: string[];
      why: "not_running" | "no_session" | "none" | "ambiguous";
    };

/** Canonical plain-object type guard shared by the omp provider modules. */
export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

/** Extracts the value of a CLI flag (`--flag val` or `--flag=val`) from `argv`. */
export function flagValue(argv: string[], ...flags: string[]): string | null {
  let found: string | null = null;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") break;
    for (const f of flags) {
      if (a === f && i + 1 < argv.length) {
        found = argv[++i]!;
        break;
      }
      if (a.startsWith(`${f}=`)) {
        found = a.slice(f.length + 1);
        break;
      }
    }
  }
  return found;
}

/** Whether `argv` contains any of the given boolean flags before `--`. */
export function hasFlag(argv: string[], ...flags: string[]): boolean {
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") break;
    if (flags.includes(a)) return true;
  }
  return false;
}

/** Whether `argv` is an interactive `omp` TUI process (not `--mode rpc|json|text|acp`, `-p`, or a subcommand). */
export function isOmpTui(argv: string[]): boolean {
  if (!argv.length) return false;
  let prog = basename(argv[0] ?? "").toLowerCase().replace(/\.exe$/, "");
  let start = 1;
  if (prog === "node" || prog === "bun" || prog === "env") {
    for (let i = 1; i < argv.length; i++) {
      const a = argv[i]!;
      if (a.startsWith("-") || a.includes("=")) continue;
      prog = basename(a).toLowerCase().replace(/\.(?:js|mjs|cjs|ts|exe)$/, "");
      start = i + 1;
      break;
    }
  }
  if (prog !== "omp" && prog !== "oh-my-pi") return false;
  if (hasFlag(argv, ...HEADLESS_FLAGS)) return false;
  const mode = flagValue(argv, "--mode");
  if (mode && mode !== "tui" && mode !== "interactive") return false;
  for (let i = start; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") break;
    if (a.startsWith("-")) {
      if (Object.hasOwn(VALUE_FLAGS, a)) i++;
      continue;
    }
    if (Object.hasOwn(NOT_TUI, a)) return false;
    break;
  }
  return true;
}

/** Computes omp's session folder slug for `cwd` (`~/.omp/agent/sessions/<slug>`). */
export function ompSessionSlug(cwd: string, home: string): string {
  const real = realDir(cwd);
  const rel = real === home
    ? ""
    : real.startsWith(`${home}/`)
      ? real.slice(home.length)
      : real;
  const base = rel || real;
  return base.replace(/^[/\\]+/, "-").replace(/[/\\:]+/g, "-").replace(/^-+/, "-");
}

/** Where omp keeps its agent state for `pid` (respecting `PI_CODING_AGENT_DIR` / `--profile`). */
export function ompAgentDirOf(pid: number, argv: string[], io: OmpBindIO): string {
  const home = io.home();
  const envDir = io.env(pid, "PI_CODING_AGENT_DIR");
  if (envDir) {
    const expanded = envDir.replace(/^~(?=\/|$)/, home);
    return isAbsolute(expanded) ? expanded : resolve(home, expanded);
  }
  const profile = flagValue(argv, "--profile") ?? io.env(pid, "OMP_PROFILE");
  if (profile && /^[A-Za-z0-9._-]+$/.test(profile)) {
    return join(home, ".omp", "profiles", profile, "agent");
  }
  return join(home, ".omp", "agent");
}

/** Session storage directory for an omp process. */
export function ompSessionDirOf(_pid: number, argv: string[], cwd: string, agentDir: string, io: OmpBindIO): string {
  const explicit = flagValue(argv, "--session-dir");
  if (explicit) {
    const expanded = explicit.replace(/^~(?=\/|$)/, io.home());
    return isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
  }
  const home = io.home();
  const sessionsRoot = join(agentDir, "sessions");
  const slug = ompSessionSlug(cwd, home);
  const direct = join(sessionsRoot, slug);
  if (io.exists(direct)) return direct;
  // Also check full-path slug (`--home-user-dir--` style used by Pi)
  const fullSlug = `--${realDir(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  const alt = join(sessionsRoot, fullSlug);
  if (io.exists(alt)) return alt;
  return direct;
}

/** Reads `omp`'s native `~/.omp/agent/terminal-sessions/<pts>` binding file. */
export function readTerminalSessionBinding(
  agentDir: string,
  ptyName: string | null,
  io: Pick<OmpBindIO, "readText" | "exists">,
): { cwd: string; sessionFile: string } | null {
  if (!ptyName) return null;
  const safePts = ptyName.replace(/^\/dev\//, "").replace(/\//g, "-");
  if (!/^[A-Za-z0-9._-]+$/.test(safePts)) return null;
  const file = join(agentDir, "terminal-sessions", safePts);
  const raw = io.readText(file, 4096);
  if (!raw) return null;
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) return null;
  const cwd = lines[0]!;
  const sessionFile = lines[1]!;
  if (!sessionFile.endsWith(".jsonl") || !isAbsolute(sessionFile)) return null;
  return { cwd, sessionFile };
}

/** Reads the `herdr-chat-omp.ts` runtime snapshot for `terminal` if fresh and belonging to `pid` (when given). */
export function readExtensionRuntimeSnapshot(
  terminal: string,
  expectedPid: number | null,
  io: Pick<OmpBindIO, "runtimeDir" | "readText">,
): OmpRuntimeSnapshot | null {
  const safe = terminal.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 128);
  const raw = io.readText(join(io.runtimeDir(), "herdr-chat-omp", `${safe}.json`), 128 * 1024);
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || typeof parsed.pid !== "number") return null;
  if (expectedPid !== null && parsed.pid !== expectedPid) return null;
  const rawModel = isPlainObject(parsed.model) && typeof parsed.model.id === "string"
    ? {
        provider: String(parsed.model.provider ?? ""),
        id: parsed.model.id,
        name: String(parsed.model.name ?? parsed.model.id),
        reasoning: parsed.model.reasoning === true,
        contextWindow: typeof parsed.model.contextWindow === "number" ? parsed.model.contextWindow : null,
        input: Array.isArray(parsed.model.input) ? parsed.model.input.map(String) : ["text"],
        ...(Array.isArray(parsed.model.thinkingLevels) ? { thinkingLevels: parsed.model.thinkingLevels.map(String) } : {}),
      }
    : null;
  const rawUsage = isPlainObject(parsed.contextUsage)
    ? {
        tokens: typeof parsed.contextUsage.tokens === "number" ? parsed.contextUsage.tokens : null,
        contextWindow: typeof parsed.contextUsage.contextWindow === "number" ? parsed.contextUsage.contextWindow : null,
        percent: typeof parsed.contextUsage.percent === "number" ? parsed.contextUsage.percent : null,
      }
    : null;
  const asyncJobs: OmpAsyncJob[] = Array.isArray(parsed.asyncJobs)
    ? parsed.asyncJobs.filter(isPlainObject).map((j) => ({
        id: String(j.id ?? ""),
        kind: String(j.kind ?? "job"),
        name: String(j.name ?? j.id ?? "job"),
        title: typeof j.title === "string" ? j.title : null,
        activity: typeof j.activity === "string" ? j.activity : null,
        state: String(j.state ?? "running"),
        startedAt: typeof j.startedAt === "number" ? j.startedAt : Date.now(),
        endedAt: typeof j.endedAt === "number" ? j.endedAt : null,
        outputFile: typeof j.outputFile === "string" ? j.outputFile : null,
        tokens: typeof j.tokens === "number" ? j.tokens : null,
        stoppable: j.stoppable === true,
      })).filter((j) => Boolean(j.id))
    : [];
  const pendingApprovals: OmpPendingApproval[] = Array.isArray(parsed.pendingApprovals)
    ? parsed.pendingApprovals.filter(isPlainObject).map((a) => ({
        id: String(a.id ?? ""),
        toolName: typeof a.toolName === "string" ? a.toolName : null,
        title: typeof a.title === "string" ? a.title : null,
        message: typeof a.message === "string" ? a.message : null,
      })).filter((a) => Boolean(a.id))
    : [];
  const planRev = isPlainObject(parsed.pendingPlanReview) && parsed.pendingPlanReview.active === true
    ? { active: true, title: String(parsed.pendingPlanReview.title ?? "Plan review") }
    : null;
  return {
    version: typeof parsed.version === "number" ? parsed.version : 1,
    pid: parsed.pid,
    terminal: String(parsed.terminal ?? terminal),
    cwd: typeof parsed.cwd === "string" ? parsed.cwd : null,
    sessionFile: typeof parsed.sessionFile === "string" ? parsed.sessionFile : null,
    sessionId: typeof parsed.sessionId === "string" ? parsed.sessionId : null,
    sessionName: typeof parsed.sessionName === "string" ? parsed.sessionName : null,
    model: rawModel,
    thinkingLevel: typeof parsed.thinkingLevel === "string" ? parsed.thinkingLevel : null,
    modes: isPlainObject(parsed.modes) ? parsed.modes : null,
    contextUsage: rawUsage,
    asyncJobs,
    pendingApprovals,
    pendingPlanReview: planRev,
    isIdle: typeof parsed.isIdle === "boolean" ? parsed.isIdle : null,
    updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
  };
}

/** Extracts the session UUID from an omp JSONL filename or its header records. */
export function ompSessionIdOf(path: string, io?: Pick<OmpBindIO, "readText">): string | null {
  const m = UUID_IN_NAME.exec(basename(path));
  if (m) return m[1]!;
  const head = io?.readText(path, 4096);
  if (!head) return null;
  for (const line of head.split("\n").slice(0, 4)) {
    if (!line.trim()) continue;
    try {
      const r: unknown = JSON.parse(line);
      if (isPlainObject(r) && r.type === "session" && typeof r.id === "string" && r.id) return r.id;
    } catch {}
  }
  return null;
}

/** Walks `pid` and descendants (BFS, max 32) to locate the live omp TUI process. */
function findOmpProcess(rootPid: number, io: OmpBindIO): { pid: number; argv: string[] } | null {
  const queue = [rootPid];
  const seen = new Set<number>();
  while (queue.length && seen.size < 32) {
    const p = queue.shift()!;
    if (seen.has(p)) continue;
    seen.add(p);
    const argv = io.argv(p);
    if (isOmpTui(argv)) return { pid: p, argv };
    for (const c of io.children(p)) {
      if (!seen.has(c)) queue.push(c);
    }
  }
  return null;
}

function resolveSessionArg(raw: string, cwd: string, sessionDir: string, io: OmpBindIO): string | null {
  const expanded = raw.replace(/^~(?=\/|$)/, io.home());
  const direct = isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
  if (direct.endsWith(".jsonl") && io.exists(direct)) return direct;
  // Match by UUID or prefix inside sessionDir
  const needle = raw.toLowerCase();
  const files = io.listDir(sessionDir).filter((f) => f.endsWith(".jsonl"));
  const hits: { path: string; mtimeMs: number }[] = [];
  for (const f of files) {
    const full = join(sessionDir, f);
    const id = ompSessionIdOf(full);
    if (id && (id.toLowerCase() === needle || id.toLowerCase().startsWith(needle))) {
      hits.push({ path: full, mtimeMs: io.stat(full)?.mtimeMs ?? 0 });
    }
  }
  if (!hits.length) return null;
  hits.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return hits[0]!.path;
}

/**
 * Finds the session currently open in the `omp` TUI running under `pid`.
 */
export function bindOmpSession(
  pid: number,
  fallbackCwd: string,
  terminal: string | null,
  labelSession: string | null,
  io: OmpBindIO,
): OmpBinding {
  const found = findOmpProcess(pid, io);
  const home = io.home();
  if (!found) {
    return { id: null, path: null, agentDir: join(home, ".omp", "agent"), tuiPid: null, argv: [], why: "not_running" };
  }
  const { pid: tuiPid, argv } = found;
  const agentDir = ompAgentDirOf(tuiPid, argv, io);
  if (hasFlag(argv, "--no-session")) {
    return { id: null, path: null, agentDir, tuiPid, argv, why: "no_session" };
  }
  const cwd = flagValue(argv, "--cwd") ?? io.cwd(tuiPid) ?? fallbackCwd;
  const sessionDir = ompSessionDirOf(tuiPid, argv, cwd, agentDir, io);

  // 1a. Live extension runtime snapshot (authoritative & tracks /new, /resume, /fork, /tree immediately)
  if (terminal) {
    const snap = readExtensionRuntimeSnapshot(terminal, tuiPid, io);
    if (snap?.sessionFile && snap.sessionFile.endsWith(".jsonl")) {
      return {
        id: snap.sessionId ?? ompSessionIdOf(snap.sessionFile, io),
        path: snap.sessionFile,
        agentDir,
        tuiPid,
        argv,
        how: "snapshot",
      };
    }
  }

  // 1b. Terminal label (`herdr-chat.session` or `revive.session`)
  if (labelSession) {
    if (labelSession.endsWith(".jsonl") && isAbsolute(labelSession)) {
      return { id: ompSessionIdOf(labelSession, io), path: labelSession, agentDir, tuiPid, argv, how: "label" };
    }
    if (UUID_RE.test(labelSession)) {
      const resolved = resolveSessionArg(labelSession, cwd, sessionDir, io);
      if (resolved) return { id: labelSession, path: resolved, agentDir, tuiPid, argv, how: "label" };
    }
  }

  // 2. Native omp PTY binding (`~/.omp/agent/terminal-sessions/<pts>`)
  const pty = io.ptyName(tuiPid);
  const ptyBind = readTerminalSessionBinding(agentDir, pty, io);
  if (ptyBind?.sessionFile) {
    return {
      id: ompSessionIdOf(ptyBind.sessionFile, io),
      path: ptyBind.sessionFile,
      agentDir,
      tuiPid,
      argv,
      how: "pty",
    };
  }

  // 3. Explicit CLI session flags
  const cliTarget = flagValue(argv, "--session", "--resume", "-r", "--restore", "--session-id");
  if (cliTarget) {
    const resolved = resolveSessionArg(cliTarget, cwd, sessionDir, io);
    if (resolved) {
      return { id: ompSessionIdOf(resolved, io), path: resolved, agentDir, tuiPid, argv, how: "argv" };
    }
  }

  // 4. Newest JSONL in sessionDir modified at/after process start
  const startedAt = io.startedAt(tuiPid);
  const candidates: { path: string; mtimeMs: number }[] = [];
  for (const f of io.listDir(sessionDir)) {
    if (!f.endsWith(".jsonl")) continue;
    const full = join(sessionDir, f);
    const st = io.stat(full);
    if (!st) continue;
    if (startedAt !== null && st.mtimeMs + 5000 < startedAt) continue;
    candidates.push({ path: full, mtimeMs: st.mtimeMs });
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (candidates.length) {
    const best = candidates[0]!;
    return { id: ompSessionIdOf(best.path, io), path: best.path, agentDir, tuiPid, argv, how: "newest" };
  }

  return { id: null, path: null, agentDir, tuiPid, argv, why: "none" };
}

// ---------------------------------------------------------------- Linux /proc

function argvOf(pid: number): string[] {
  try {
    const raw = readFileSync(`/proc/${pid}/cmdline`);
    return raw.toString("utf8").split("\0").filter(Boolean);
  } catch {
    return [];
  }
}

function envOf(pid: number, name: string): string | null {
  try {
    const entries = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
    const prefix = `${name}=`;
    for (const e of entries) {
      if (e.startsWith(prefix)) return e.slice(prefix.length);
    }
  } catch {}
  return null;
}

function ptyNameOf(pid: number): string | null {
  for (const fd of ["0", "1", "2"]) {
    try {
      const target = readlinkSync(`/proc/${pid}/fd/${fd}`);
      const m = /^\/dev\/(pts\/\d+)$/.exec(target);
      if (m) return m[1]!;
    } catch {}
  }
  return null;
}

function childrenOf(pid: number): number[] {
  try {
    const tasks = readdirSync(`/proc/${pid}/task`);
    const out = new Set<number>();
    for (const t of tasks) {
      try {
        const text = readFileSync(`/proc/${pid}/task/${t}/children`, "utf8").trim();
        for (const tok of text.split(/\s+/)) {
          const n = Number(tok);
          if (Number.isInteger(n) && n > 0) out.add(n);
        }
      } catch {}
    }
    return [...out];
  } catch {
    return [];
  }
}

let bootTimeMsCache: number | null = null;
function bootTimeMs(): number | null {
  if (bootTimeMsCache !== null) return bootTimeMsCache;
  try {
    const stat = readFileSync("/proc/stat", "utf8");
    const m = /^btime\s+(\d+)/m.exec(stat);
    if (m) bootTimeMsCache = Number(m[1]) * 1000;
  } catch {}
  return bootTimeMsCache;
}

function startedAtOf(pid: number): number | null {
  try {
    const s = readFileSync(`/proc/${pid}/stat`, "utf8");
    const rparen = s.lastIndexOf(")");
    if (rparen < 0) return null;
    const fields = s.slice(rparen + 2).split(" ");
    const ticks = Number(fields[19]);
    const btime = bootTimeMs();
    if (!Number.isFinite(ticks) || btime === null) return null;
    // Linux USER_HZ is 100 on x86_64/arm64
    return btime + (ticks / 100) * 1000;
  } catch {
    return null;
  }
}

function readTextBounded(path: string, maxBytes = 64 * 1024): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    const len = Math.min(st.size, maxBytes);
    if (len <= 0) return "";
    const buf = Buffer.allocUnsafe(len);
    const n = readSync(fd, buf, 0, len, 0);
    return buf.subarray(0, n).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch {}
    }
  }
}

export const LINUX_IO: OmpBindIO = {
  home: () => homedir(),
  runtimeDir: () => process.env.XDG_RUNTIME_DIR || tmpdir(),
  argv: argvOf,
  env: envOf,
  cwd: (pid) => {
    try { return readlinkSync(`/proc/${pid}/cwd`); } catch { return null; }
  },
  ptyName: ptyNameOf,
  children: childrenOf,
  startedAt: startedAtOf,
  listDir: (dir) => {
    try { return readdirSync(dir); } catch { return []; }
  },
  stat: (p) => {
    try {
      const s = statSync(p);
      return { mtimeMs: s.mtimeMs, size: s.size };
    } catch {
      return null;
    }
  },
  exists: (p) => existsSync(p),
  readText: readTextBounded,
};
