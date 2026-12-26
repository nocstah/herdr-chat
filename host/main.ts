#!/usr/bin/env node
// herdr-chat-host: serve | run | tui-session | inspect | send | op | build
import { randomBytes } from "node:crypto";
import { appendFileSync, lstatSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { Chat } from "./chat.ts";
import type { Dialog } from "./chat.ts";
import { Attachments } from "./attachments.ts";
import { ChatServer } from "./server.ts";
import { Terminal } from "./terminal.ts";
import { writeRegistry, readRegistry, pidAlive, claimChat, releaseChat, servesChat } from "./registry.ts";
import type { RegistryEntry } from "./registry.ts";
import { ChatClient, parseWait } from "./client.ts";
import { createAdapter, DEFAULT_PROVIDER, providerNames, tuiSession } from "./providers/index.ts";
import { ClaudeTerminalAdapter } from "./providers/claude/terminal.ts";
import { CodexTerminalAdapter } from "./providers/codex/terminal.ts";
import { AntigravityTerminalAdapter } from "./providers/antigravity/terminal.ts";
import { PiTerminalAdapter } from "./providers/pi/terminal.ts";
import { OmpTerminalAdapter } from "./providers/omp/terminal.ts";
import { parseArgs } from "./args.ts";
import type { Args } from "./args.ts";
import { appHomeOf, assertNotInsideChat, labelSelf, newChatId, planSubagent } from "./subagent.ts";
import { readChatConfig } from "./settings.ts";
import { PaneWatch } from "./panewatch.ts";
import { hostBuild } from "./build.ts";
import { clipboardImage } from "./clipboard.ts";
import { saveLimits } from "./limits.ts";

const USAGE = `herdr-chat-host serve   --chat <id> --cwd <dir> --state-dir <dir> [--provider pi] [--session <file>] [--after-pid <pid> [--model <provider/id>] [--thinking <level>]] [--attach <terminal>] [--app-home <dir>] [--<provider> <cmd>] [-- <agent args>]
  (--app-home: the Herdr app's home, whose app it asks to close its hidden pane once its chat's pane is gone; default $HERDR_APP_HOME, else ~/.config/herdr-app)
  (--provider defaults to the chat's registered provider, else pi; --pi <cmd> or HERDR_CHAT_PI picks the pi binary)
  (--attach <terminal>: the terminal view, Claude Code, Codex, Antigravity or Pi: the agent is its own TUI in that terminal, which the chat reads and types into, never runs)
herdr-chat-host run     [--provider pi|claude|codex] [--session <file>] [--cwd <dir>] [-- <agent args>]
  (a sub-agent chat, for \`hc run\`: a fresh chat id, the app's state dir and the chat mod's config.json, labels its own terminal)
herdr-chat-host tui-session --provider <id> --pid <pid> --cwd <dir> [--label <session>]
  (Continue as chat: the session a running agent TUI has open, as JSON {session, model, thinking, args}; exit 1 with why not)
herdr-chat-host inspect --chat <id> --state-dir <dir> [--wait 'phase=idle,items>=3'] [--timeout <s>]
  (inspect/send/op wait up to --timeout seconds, default 10 s for connecting and 30 s for --wait, for a starting host)
herdr-chat-host send    --chat <id> --state-dir <dir> [--mode auto|steer|followUp] [--image <path>]... <text>
herdr-chat-host op      --chat <id> --state-dir <dir> <op> ['<json args>']
herdr-chat-host build
  (this host's {version, build} as JSON: the install records it, so a chat can tell a host older than the install)
herdr-chat-host clipboard-image --out <file>
  (this computer's clipboard image saved as a PNG, {path} as JSON, path null when it holds none: a chat whose host
   runs on another machine sends it there)`;

const SUBAGENT_USAGE = `herdr-chat-subagent [--provider pi|claude|codex] [--session <file>] [--cwd <dir>] [-- <agent args>]
  (runs as \`herdr-chat-host run\`; launch in its own terminal via \`hc run --bg --name <name> herdr-chat-subagent ...\`)`;

/** How long the host's exit waits for the /btw side questions to end and their copies to be deleted. */
const BTW_EXIT_WAIT_MS = 4_000;

function die(msg: string): never {
  process.stderr.write(`herdr-chat-host: ${msg}\n`);
  process.exit(2);
}

function defaultStateDir(): string {
  return join(homedir(), ".local", "state", "herdr-chat");
}

function resolveStateDir(a: Args): string {
  const raw = resolve(a.flags.get("state-dir")?.[0] ?? defaultStateDir());
  // Companion pop-out windows symlink `<popoutHome>/data/herdr-chat -> <mainHome>/data/herdr-chat`.
  // Resolve a symlinked state-dir so emitted image/gallery paths live under the main Herdr app home.
  try {
    if (lstatSync(raw).isSymbolicLink()) return realpathSync(raw);
  } catch {}
  return raw;
}

async function serve(a: Args, extra: { hint?: string; warning?: string | null } = {}): Promise<void> {
  const chatId = a.flags.get("chat")?.[0] ?? die("serve needs --chat");
  if (!/^[\w.-]+$/.test(chatId)) die("--chat must be [A-Za-z0-9_.-]");
  const cwd = resolve(a.flags.get("cwd")?.[0] ?? process.cwd());
  const stateDir = resolveStateDir(a);
  const sessionArg = a.flags.get("session")?.[0];
  const session = sessionArg ? resolve(sessionArg) : null;
  const forkFromArg = a.flags.get("fork-from")?.[0];
  const forkFrom = forkFromArg ? resolve(forkFromArg) : null;
  const previous = readRegistry(stateDir, chatId);
  const view = a.flags.get("attach")?.[0] ?? null;
  const provider = a.flags.get("provider")?.[0] ?? previous?.provider ?? DEFAULT_PROVIDER;
  const VIEW_PROVIDERS = new Set(["claude", "codex", "antigravity", "pi", "omp"]);
  if (view) {
    if (!VIEW_PROVIDERS.has(provider)) die(`--attach works with Claude Code, Codex, Antigravity, Pi and omp (not ${provider})`);
  } else if (!providerNames().includes(provider)) {
    die(`unknown --provider ${provider} (known: ${providerNames().join(", ")})`);
  }
  const agentCommand = a.flags.get(provider)?.[0];
  // --after-pid: the Pi TUI this chat takes over (chat-menu's Continue as
  // chat), waited for while it lives; --model provider/id and --thinking: the
  // TUI's, applied once the agent is up. Only on the hand-over (this chat's
  // first start, or that pid still alive): a restart of the chat later (its
  // tab keeps the props) keeps the chat's own choices.
  const afterPid = Number(a.flags.get("after-pid")?.[0]) || null;
  const handOver = Boolean(afterPid && session && (!previous || pidAlive(afterPid)));
  const handModel = handOver ? a.flags.get("model")?.[0] ?? null : null;
  const handThinking = handOver ? a.flags.get("thinking")?.[0] ?? null : null;
  const terminalId = process.env.HC_TERMINAL_ID ?? null;
  const token = randomBytes(32).toString("hex");
  const logDir = join(stateDir, "logs");
  mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const logFile = join(logDir, `${chatId}.log`);
  const log = (msg: string) => {
    try {
      appendFileSync(logFile, `${new Date().toISOString()} ${msg}\n`);
    } catch {}
  };
  // Another app showing this chat started its host a moment before this one (claimChat): that one
  // serves it, and this one leaves before touching the chat's files (its chat connects to the other).
  const serving = claimChat(stateDir, chatId, (pid) => servesChat(pid, chatId));
  if (serving) {
    log(`another host (pid ${serving}) serves chat=${chatId}: this one (pid ${process.pid}) steps aside`);
    process.exit(0);
  }
  process.on("exit", () => releaseChat(stateDir, chatId));
  // --attach <terminal>: the terminal view. The agent is the person's own TUI in that terminal;
  // this host reads its session and types into it (providers/claude|codex|antigravity|pi/terminal.ts), never runs it.
  const hcBin = process.env.HERDR_CHAT_HC || "hc";
  const imageDir = join(stateDir, "images", chatId);
  const adapter = view && provider === "omp"
    ? new OmpTerminalAdapter({ cwd, args: [], log, command: agentCommand ?? "omp", terminal: view, hc: hcBin, sentDir: join(stateDir, "sent") })
    : view && provider === "pi"
      ? new PiTerminalAdapter({ cwd, args: [], log, command: agentCommand ?? "pi", terminal: view, hc: hcBin, sentDir: join(stateDir, "sent") })
      : view && provider === "antigravity"
        ? new AntigravityTerminalAdapter({ cwd, args: [], log, command: agentCommand ?? "agy", terminal: view, hc: hcBin, sentDir: join(stateDir, "sent"), imageDir })
        : view && provider === "codex"
          ? new CodexTerminalAdapter({ cwd, args: [], log, command: "codex", terminal: view, hc: hcBin, sentDir: join(stateDir, "sent") })
          : view
            ? new ClaudeTerminalAdapter({ cwd, args: [], log, command: "claude", terminal: view, hc: hcBin, sentDir: join(stateDir, "sent") })
            : createAdapter(provider, { cwd, args: a.after, log, ...(agentCommand ? { command: agentCommand } : {}), ...(!previous && forkFrom ? { forkFrom } : {}) });
  log(`serve chat=${chatId} cwd=${cwd} session=${session ?? "-"} provider=${provider} cmd=${agentCommand ?? "(default)"}${view ? ` view=${view}` : ""} pid=${process.pid}`);

  // Images saved by an earlier run of this chat belong to items that no longer exist.
  rmSync(join(stateDir, "images", chatId), { recursive: true, force: true });
  rmSync(join(stateDir, "gallery", chatId), { recursive: true, force: true });
  const startedAt = Date.now();
  let entry: RegistryEntry = {
    v: 1, chat: chatId, pid: process.pid, port: null, wsPort: null, token, cwd,
    provider,
    // A session of another provider can't be resumed by this one.
    sessionFile: session ?? (previous?.provider === provider ? previous?.sessionFile ?? null : null),
    terminal: terminalId, startedAt, agentVersion: null, ...hostBuild(),
  };
  const save = (patch: Partial<RegistryEntry>) => {
    entry = { ...entry, ...patch };
    try {
      writeRegistry(stateDir, entry);
    } catch (e) {
      log(`registry write failed: ${e}`);
    }
  };

  let shuttingDown = false;
  const attachments = new Attachments(join(stateDir, "attachments", chatId));
  const term = new Terminal(process.stdout, process.stdin, provider);
  const appHome = resolve(a.flags.get("app-home")?.[0] ?? appHomeOf(process.env, homedir()));
  const chat = new Chat({
    chat: chatId, cwd, session, adapter, terminal: terminalId, log, view,
    afterPid: handOver ? afterPid : null,
    imageDir: join(stateDir, "images", chatId),
    attachments,
    stateDir,
    appHome,
    quickReplies: () => readChatConfig(appHome).quickReplies,
    hcCommand: process.env.HERDR_CHAT_HC || "hc",
    ...(Number(process.env.HERDR_CHAT_HANDOFF_POLL_MS) > 0 ? { handoffPollMs: Number(process.env.HERDR_CHAT_HANDOFF_POLL_MS) } : {}),
    ...(Number(process.env.HERDR_CHAT_HANDOFF_GRACE_MS) >= 0 && process.env.HERDR_CHAT_HANDOFF_GRACE_MS ? { handoffGraceMs: Number(process.env.HERDR_CHAT_HANDOFF_GRACE_MS) } : {}),
    onSessionFile: (f) => {
      if (f && f !== entry.sessionFile) save({ sessionFile: f });
    },
    onVersion: (v) => save({ agentVersion: v }),
    onLimits: (l) => {
      try {
        saveLimits(stateDir, provider, l);
      } catch (e) {
        log(`limits not saved: ${e}`);
      }
    },
    onShutdown: () => void exit(0),
  });
  const server = new ChatServer(chat, token, log);
  // The terminal view's host reports no status: the agent's own terminal does (one agent, listed once).
  if (!view) chat.onTerminalState = (s, m) => term.status(s, m);
  // Nor its questions: they're on that terminal's screen.
  const where = extra.hint ? "answer in the chat (in Herdr: right-click → Open as chat)" : "answer in the chat";
  const ask = (d: Dialog | null) => { if (!view) term.ask(d, where); };
  chat.sinks.push({
    patch: (p) => {
      term.observe(p.upsert);
      if (p.state.dialog !== undefined) ask(p.state.dialog);
      term.title(chat.chatTitle());
    },
    snapshot: () => {
      term.reset();
      term.observe(chat.timeline.items);
      ask(chat.state.dialog);
      term.title(chat.chatTitle());
    },
    toast: (level, text) => term.line(`${level === "info" ? "·" : "!"} ${text}`),
    bye: () => {},
  });
  term.onSubmit = (text, from, system) => {
    chat.send({ text, source: system ? "system" : "external", ...(from ? { from } : {}) }).catch((e) => term.line(`! ${e instanceof Error ? e.message : e}`));
  };
  term.onAbort = () => void chat.abort();

  // Its chat's pane closed: its own hidden pane (and the tab) closes, then it exits (panewatch.ts).
  // Only then is the chat closed: any other end (a restart, its kill, a take-over) leaves a composer
  // that still holds the attachments.
  const watch = terminalId
    ? new PaneWatch({ chat: chatId, terminal: terminalId, appHome,
        hc: process.env.HERDR_CHAT_HC || "hc", attached: view, log, onGone: () => {
          attachments.clear();
          void exit(0);
        } })
    : null;
  const exit = async (code: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log("shutting down");
    watch?.stop();
    // Side questions (/btw) still answering are stopped and their copies of the conversation deleted, while
    // the agent stops. Waited for, but not for long: an agent that will not end must not keep the host from exiting.
    const btwGone = chat.disposeBtw().catch(() => {});
    try {
      await chat.stopAgent();
    } catch {}
    await Promise.race([btwGone, new Promise((r) => setTimeout(r, BTW_EXIT_WAIT_MS))]);
    chat.releaseLock();
    save({ pid: null, port: null, wsPort: null });
    if (!view) term.status("idle");
    term.close();
    await server.close().catch(() => {});
    process.exit(code);
  };
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(sig, () => void exit(0));
  process.on("exit", () => chat.killAgent());
  process.on("uncaughtException", (e) => {
    log(`uncaught: ${e?.stack ?? e}`);
  });
  process.on("unhandledRejection", (e) => {
    log(`unhandled rejection: ${(e as Error)?.stack ?? e}`);
  });

  save(await server.listen());
  term.line(`herdr-chat-host · chat ${chatId} · ${cwd}`);
  if (extra.hint) term.line(extra.hint);
  if (extra.warning) term.line(`! ${extra.warning}`);
  if (!view) term.status("idle");
  term.title(chat.chatTitle());
  term.start();
  watch?.start();
  if (handOver && pidAlive(afterPid!)) {
    // Pi flushes and runs its session_shutdown handlers on SIGTERM; then a
    // live pid is a writer (a conflict, until resume).
    const waitMs = Number(process.env.HERDR_CHAT_AFTER_PID_WAIT_MS) || 10_000;
    log(`waiting up to ${waitMs} ms for pid ${afterPid} to exit`);
    for (const t0 = Date.now(); pidAlive(afterPid!) && Date.now() - t0 < waitMs; ) await new Promise((r) => setTimeout(r, 100));
  }
  chat.start(entry.sessionFile);
  if (handModel || handThinking) {
    void chat.whenReady().then(async () => {
      if (chat.state.phase === "conflict") return;
      const slash = handModel?.indexOf("/") ?? -1;
      if (handModel && slash > 0) await chat.setModel(handModel.slice(0, slash), handModel.slice(slash + 1)).catch((e) => log(`--model ${handModel}: ${e}`));
      if (handThinking) await chat.setThinking(handThinking).catch((e) => log(`--thinking ${handThinking}: ${e}`));
    });
  }
}

async function withClient<T>(a: Args, fn: (c: ChatClient) => Promise<T>): Promise<T> {
  const chatId = a.flags.get("chat")?.[0] ?? die("needs --chat");
  const stateDir = resolveStateDir(a);
  // The host may still be starting: wait for its registry entry and a welcome.
  const timeoutMs = Number(a.flags.get("timeout")?.[0] ?? "10") * 1000;
  const t0 = Date.now();
  let c: ChatClient;
  for (;;) {
    try {
      c = await ChatClient.fromRegistry(stateDir, chatId, "cli");
      break;
    } catch (e) {
      if (Date.now() - t0 > timeoutMs) throw e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  try {
    return await fn(c);
  } finally {
    c.close();
  }
}

async function main(): Promise<void> {
  const a = parseArgs(process.argv.slice(2));
  switch (a.cmd) {
    case "serve":
      return serve(a);
    case "build":
      process.stdout.write(JSON.stringify(hostBuild()) + "\n");
      return;
    case "run": {
      if (a.flags.has("help") || a.rest.includes("-h") || a.rest.includes("help")) {
        process.stdout.write(SUBAGENT_USAGE + "\n");
        return;
      }
      // A sub-agent chat (bin/herdr-chat-subagent): a fresh chat, the app's state dir, the mod's config, self-labels.
      let plan;
      try {
        const appHome = appHomeOf(process.env, homedir());
        plan = planSubagent({ args: a, env: process.env, cwd: process.cwd(), home: homedir(), config: readChatConfig(appHome), chat: newChatId() });
        assertNotInsideChat(plan);
      } catch (e) {
        die(e instanceof Error ? e.message : String(e));
      }
      Object.assign(process.env, plan.env);
      const warning = labelSelf(plan);
      return serve(plan.serve, { hint: plan.hint, warning });
    }
    case "clipboard-image": {
      const out = a.flags.get("out")?.[0];
      if (!out) die("clipboard-image needs --out <file>");
      try {
        mkdirSync(dirname(resolve(out)), { recursive: true });
        process.stdout.write(JSON.stringify({ path: await clipboardImage(resolve(out)) }) + "\n");
      } catch (e) {
        die(e instanceof Error ? e.message : String(e));
      }
      return;
    }
    case "tui-session": {
      const provider = a.flags.get("provider")?.[0] ?? "";
      const pid = Number(a.flags.get("pid")?.[0]);
      if (!(pid > 0)) die("tui-session needs --pid");
      try {
        const r = tuiSession(provider, { pid, cwd: resolve(a.flags.get("cwd")?.[0] ?? process.cwd()), label: a.flags.get("label")?.[0] || null });
        process.stdout.write(JSON.stringify(r) + "\n");
      } catch (e) {
        die(e instanceof Error ? e.message : String(e));
      }
      return;
    }
    case "inspect": {
      const startedAt = Date.now();
      return withClient(a, async (c) => {
        const spec = a.flags.get("wait")?.[0];
        if (spec) {
          const timeout = Number(a.flags.get("timeout")?.[0] ?? "30") * 1000 - (Date.now() - startedAt);
          await c.waitFor(parseWait(spec), timeout, spec).catch((e) => {
            process.stdout.write(JSON.stringify({ state: c.state, items: c.items, hasOlder: c.hasOlder }, null, 2) + "\n");
            die(e.message);
          });
        }
        process.stdout.write(JSON.stringify({ state: c.state, items: c.items, hasOlder: c.hasOlder }, null, 2) + "\n");
      });
    }
    case "send":
      return withClient(a, async (c) => {
        const text = a.rest.join(" ");
        const via = a.flags.get("via")?.[0];
        const from = a.flags.get("from")?.[0];
        const data = await c.req("send", {
          text,
          mode: a.flags.get("mode")?.[0] ?? "auto",
          images: a.flags.get("image") ?? [],
          ...(via ? { via } : {}),
          ...(from ? { from } : {}),
        });
        process.stdout.write(JSON.stringify(data) + "\n");
      });
    case "op":
      return withClient(a, async (c) => {
        const [op, json] = a.rest;
        if (!op) die("op needs a name");
        const data = await c.req(op, json ? JSON.parse(json) : {}, 120_000);
        process.stdout.write(JSON.stringify(data, null, 2) + "\n");
      });
    default:
      process.stdout.write(USAGE + "\n");
      process.exit(a.cmd === "help" || a.cmd === "--help" || a.cmd === "-h" ? 0 : 2);
  }
}

main().catch((e) => die(e instanceof Error ? e.message : String(e)));
