// `! <command>` lines in an answer, as OmaRelay's "Run what it asked" (Ctrl+!)
// finds them: lines of fenced blocks that start with `!` (one after another:
// a group, run in order) and inline code spans that do. The chat offers each
// to run in the agent (the terminal view types `!command` into Claude Code,
// which runs it and sees what it printed) or in a new tab of the space (for a
// command that asks something, such as sudo's password). No imports:
// tests/host/bang.test.ts runs it in Node.

/** `! <command>` (space after `!` required so code negations like `!stopped` never match): never `!=`, `!!` or nothing. */
const BANG = /^!\s+([^\s=!].*)$/;
const FENCE = /^\s*(`{3,}|~{3,})/;
const placeholder = (/** @type {string} */ c) => /^<[^<>]+>$/.test(c);

/**
 * A fenced block's code → its `!` commands as runs: lines one after another
 * (blank lines between them too) are one run; a line that is no `!` command
 * ends it. A line ending in a backslash goes on in the next.
 * @param {string} code @returns {string[][]}
 */
export function runsInCode(code) {
  /** @type {string[][]} */
  const runs = [];
  /** @type {string[] | null} */
  let run = null;
  const lines = String(code).replace(/\n$/, "").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = BANG.exec(lines[i].trim());
    if (!m) { if (lines[i].trim()) run = null; continue; }
    let command = m[1].trim();
    while (/\\$/.test(command) && i + 1 < lines.length) command = `${command.slice(0, -1).trimEnd()} ${lines[++i].trim()}`;
    if (!command || command.length > 4000 || placeholder(command)) { run = null; continue; }
    if (!run) runs.push(run = []);
    run.push(command);
  }
  return runs;
}

/** An inline code span's text → its command, when it's `! <command>`; else null. @param {string} span */
export function bangOf(span) {
  const m = BANG.exec(String(span).trim());
  const c = m ? m[1].trim() : "";
  return c && c.length <= 4000 && !placeholder(c) ? c : null;
}

/** Whether a command ends cleanly where ` && ` would join it to the next (no comment, open quote, here-document or trailing `&;|\`). @param {string} command */
function joins(command) {
  /** @type {string | null} */
  let quote = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote === "'") { if (ch === "'") quote = null; continue; }
    if (ch === "\\") { i++; continue; }
    if (quote) { if (ch === '"') quote = null; continue; }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "#" && (i === 0 || /[\s;&|(]/.test(command[i - 1]))) return false;
  }
  return quote === null && !/(^|[^<])<<(?!<)/.test(command) && !/[&;|\\]\s*$/.test(command);
}

/** A run as the one line typed after `!`: `a && b`, in one shell, stopping at the first that fails; null when it can't be joined. @param {string[]} commands */
export function oneLine(commands) {
  return commands.every(joins) ? commands.join(" && ") : null;
}

const quoted = (/** @type {string} */ s) => `'${s.replaceAll("'", "'\\''")}'`;

/** First line of every run tab's script so the closing step verifies this terminal belongs to it. */
export const RUN_MARK = "# herdr-chat: a command an agent asked for";

/**
 * The script a new tab runs (bash -c): RUN_MARK, then each command shown and run,
 * stopping at the first that fails; then its exit status, open until Enter. Keys typed
 * before that (the tab opens focused, so typing meant for elsewhere lands here) are
 * dropped, so only an Enter pressed once it shows the status closes it.
 * Enter closes the tab: Herdr wraps tab.new programs in an interactive shell that
 * stays open after the command exits (and herdr-core may have `keep` on), so the
 * script disables `keep` and kills its own terminal once `hc get` confirms RUN_MARK
 * in its argv (leaving any other terminal, such as a test runner, untouched).
 * @param {string[]} commands
 */
export function tabScript(commands) {
  const end = `set +eu 2>/dev/null || true
printf '\\n[exit %s] Enter closes this tab.' "$status"
if [ -t 0 ]; then while read -r -t 0.2 _; do :; done; fi 2>/dev/null
read -r _ || true
__hc_t=\${HC_TERMINAL_ID-}
if [ -n "$__hc_t" ]; then
  [ -z "\${HC_TERMINAL_SOCKET-}" ] || export HC_SOCKET="$HC_TERMINAL_SOCKET"
  __hc_bin=$(command -v hc 2>/dev/null || true)
  if [ -z "$__hc_bin" ]; then
    for __hc_p in "$HOME/.local/bin/hc" /opt/homebrew/bin/hc /usr/local/bin/hc "$HOME/.cargo/bin/hc"; do
      [ -x "$__hc_p" ] && { __hc_bin=$__hc_p; break; }
    done
  fi
  if [ -n "$__hc_bin" ] && "$__hc_bin" get "$__hc_t" --json 2>/dev/null | grep -qF ${quoted(RUN_MARK)}; then
    "$__hc_bin" keep "$__hc_t" --off >/dev/null 2>&1 || true
    "$__hc_bin" kill "$__hc_t" >/dev/null 2>&1 || true
    sleep 2
  fi
fi`;
  const steps = commands.map((c, i) => `${i ? '[ "$status" -ne 0 ] || ' : ""}{ printf '${i ? "\\n" : ""}$ %s\\n' ${quoted(c)}; {\n${c}\n}; status=$?; }`);
  return `${RUN_MARK}\nstatus=0\n${steps.join("\n")}\n${end}`;
}

/**
 * The script a standalone spawned OS terminal window runs (for pop-out chats such as
 * Jarvis F10 where `tab.new` cannot display a tab). Restores color/pager if inherited
 * from an agent environment, sets an OSC 2 title, runs each command stopping at the
 * first failure, drains typeahead, and waits for Enter before the window closes.
 * Never calls `hc kill` so it cannot touch any Herdr terminal.
 * @param {string[]} commands
 * @param {{ title?: string }} [opts]
 */
export function terminalScript(commands, { title = "Run command" } = {}) {
  const cleanTitle = String(title || "Run command").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 80) || "Run command";
  const head = `${RUN_MARK}
if [ "\${NO_COLOR:-}" = "1" ] && [ "\${PAGER:-}" = "cat" ]; then
  unset NO_COLOR PAGER
  [ "\${GIT_PAGER:-}" = "cat" ] && unset GIT_PAGER
fi
printf '\\033]2;%s\\007' ${quoted(cleanTitle)}
status=0`;
  const end = `set +eu 2>/dev/null || true
printf '\\n[exit %s] Enter closes this window.' "$status"
if [ -t 0 ]; then while read -r -t 0.2 _; do :; done; fi 2>/dev/null
read -r _ || true`;
  const steps = commands.map((c, i) => `${i ? '[ "$status" -ne 0 ] || ' : ""}{ printf '${i ? "\\n" : ""}$ %s\\n' ${quoted(c)}; {\n${c}\n}; status=$?; }`);
  return `${head}\n${steps.join("\n")}\n${end}`;
}

/** Whether a Herdr layout tree has a tab container (`content.tab`) that can display `tab.new`. @param {any} root */
export function hasTabBlock(root) {
  let found = false;
  const walk = (/** @type {any} */ node) => {
    if (found || !node || typeof node !== "object") return;
    if (typeof node.content?.tab === "string" && node.content.tab) { found = true; return; }
    if (Array.isArray(node.children)) for (const c of node.children) walk(c);
    if (Array.isArray(node.floating)) for (const f of node.floating) walk(f);
  };
  walk(root);
  return found;
}

/**
 * Whether `!` commands from this chat view should spawn a standalone OS terminal window
 * instead of `tab.new`: true in popped-out chats (standalone OS windows like Jarvis F10
 * or in-window floating chat overlays) and in any layout without a tab block.
 * @param {any} layoutRoot
 * @param {{ external?: boolean } | null | undefined} [extHost]
 * @param {boolean} [popoutMode]
 */
export function shouldSpawnTerminalWindow(layoutRoot, extHost = null, popoutMode = false) {
  if (popoutMode) return true;
  if (extHost && typeof extHost === "object" && extHost.external === true) return true;
  if (layoutRoot && typeof layoutRoot === "object" && !hasTabBlock(layoutRoot)) return true;
  return false;
}

const SPAWN_TERMINAL_LINUX_SH = `dir=$1; title=$2; script=$3
[ -d "$dir" ] || dir="$HOME"
cd "$dir" 2>/dev/null || true
if [ "\${NO_COLOR:-}" = "1" ] && [ "\${PAGER:-}" = "cat" ]; then
  unset NO_COLOR PAGER
  [ "\${GIT_PAGER:-}" = "cat" ] && unset GIT_PAGER
fi
unset HC_TERMINAL_ID HC_TERMINAL_SOCKET
base="\${XDG_RUNTIME_DIR:-/tmp}"
[ -d "$base" ] && [ -w "$base" ] || base="/tmp"
tmp=$(mktemp "$base/herdr-chat-run.XXXXXX") || { echo 'Could not create temporary script.' >&2; exit 1; }
chmod 700 "$tmp" || { rm -f -- "$tmp"; exit 1; }
{
  printf '%s\\n' '#!/usr/bin/env bash'
  printf '%s\\n' "trap 'rm -f -- \\"\\$0\\" 2>/dev/null || true' EXIT"
  printf '%s\\n' "$script"
} > "$tmp" || { rm -f -- "$tmp"; exit 1; }
if command -v omarchy-launch-terminal >/dev/null 2>&1; then
  omarchy-launch-terminal --dir="$dir" --app-id=org.omarchy.bash -e bash "$tmp" && exit 0
fi
if command -v xdg-terminal-exec >/dev/null 2>&1; then
  setsid -f xdg-terminal-exec --dir="$dir" --app-id=org.omarchy.bash -- bash "$tmp" >/dev/null 2>&1 && exit 0
fi
if command -v ghostty >/dev/null 2>&1; then
  setsid -f ghostty --working-directory="$dir" --title="$title" -e bash "$tmp" >/dev/null 2>&1 && exit 0
fi
if command -v foot >/dev/null 2>&1; then
  setsid -f foot --working-directory="$dir" --app-id=org.omarchy.bash --title="$title" -- bash "$tmp" >/dev/null 2>&1 && exit 0
fi
if command -v kitty >/dev/null 2>&1; then
  setsid -f kitty --directory "$dir" --title="$title" bash "$tmp" >/dev/null 2>&1 && exit 0
fi
if command -v alacritty >/dev/null 2>&1; then
  setsid -f alacritty --working-directory="$dir" --title="$title" -e bash "$tmp" >/dev/null 2>&1 && exit 0
fi
if command -v wezterm >/dev/null 2>&1; then
  setsid -f wezterm start --cwd "$dir" -- bash "$tmp" >/dev/null 2>&1 && exit 0
fi
if command -v gnome-terminal >/dev/null 2>&1; then
  setsid -f gnome-terminal --working-directory="$dir" -- bash "$tmp" >/dev/null 2>&1 && exit 0
fi
if command -v konsole >/dev/null 2>&1; then
  setsid -f konsole --workdir "$dir" -e bash "$tmp" >/dev/null 2>&1 && exit 0
fi
if command -v x-terminal-emulator >/dev/null 2>&1; then
  setsid -f x-terminal-emulator -e bash "$tmp" >/dev/null 2>&1 && exit 0
fi
rm -f -- "$tmp"
echo 'No terminal emulator found on PATH.' >&2
exit 1`;

const SPAWN_TERMINAL_MACOS_SH = `dir=$1; script=$2
[ -d "$dir" ] || dir="$HOME"
base="\${TMPDIR:-/tmp}"
base="\${base%/}"
[ -d "$base" ] && [ -w "$base" ] || base="/tmp"
raw=$(mktemp "$base/herdr-chat-run.XXXXXX") || { echo 'Could not create temporary script.' >&2; exit 1; }
tmp="\${raw}.command"
mv -- "$raw" "$tmp" || { rm -f -- "$raw"; exit 1; }
chmod 700 "$tmp" || { rm -f -- "$tmp"; exit 1; }
{
  printf '%s\\n' '#!/usr/bin/env bash'
  printf '%s\\n' "trap 'rm -f -- \\"\\$0\\" 2>/dev/null || true' EXIT"
  printf 'cd -- %s 2>/dev/null || cd "$HOME"\\n' "$(printf "'%s'" "$(printf '%s' "$dir" | sed "s/'/'\\\\''/g")")"
  printf '%s\\n' "$script"
} > "$tmp" || { rm -f -- "$tmp"; exit 1; }
open -a Terminal "$tmp" || open "$tmp" || { rm -f -- "$tmp"; exit 1; }`;

/**
 * Builds the platform command to spawn a visible interactive OS terminal window
 * running `script` (via a private 0700 self-cleaning script file so multiline
 * commands and quotes never break terminal launchers or leak into argv/WM titles).
 * @param {{ script: string, cwd?: string | null, platform: string, title?: string }} opts
 * @returns {{ program: string, args: string[] }}
 */
export function pickSpawnTerminalCommand({ script, cwd = null, platform, title = "Run command" }) {
  const dir = typeof cwd === "string" && cwd.trim() ? cwd.trim() : "";
  const cleanTitle = String(title || "Run command").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 80) || "Run command";
  if (platform === "darwin" || platform === "macos") {
    return { program: "/bin/sh", args: ["-c", SPAWN_TERMINAL_MACOS_SH, "spawn-terminal", dir, script] };
  }
  if (platform === "win32" || platform === "windows") {
    const psQuote = (/** @type {string} */ s) => "'" + String(s).replace(/'/g, "''") + "'";
    const ps = `$d=${psQuote(dir)}; if (-not $d -or -not (Test-Path -LiteralPath $d)) { $d=$HOME }; `
      + `$f=[IO.Path]::Combine([IO.Path]::GetTempPath(),"herdr-chat-run-$([Guid]::NewGuid().ToString('N')).sh"); `
      + `[IO.File]::WriteAllText($f, ${psQuote(`trap 'rm -f -- "$0" 2>/dev/null || true' EXIT\n${script}\n`)}); `
      + `if (Get-Command wt.exe -ErrorAction SilentlyContinue) { Start-Process wt.exe -ArgumentList @('-d',$d,'bash',$f) } `
      + `else { Start-Process bash -WorkingDirectory $d -ArgumentList @($f) }`;
    return { program: "powershell.exe", args: ["-NoProfile", "-NoLogo", "-Command", ps] };
  }
  return { program: "/bin/sh", args: ["-c", SPAWN_TERMINAL_LINUX_SH, "spawn-terminal", dir, cleanTitle, script] };
}

/** An inline `! command` in prose is a link to this (paths.js linkPaths); the chat asks where to run it. */
export const RUN_LINK = "herdr-chat-run:";
/** @param {string} command */
export const runHref = (command) => RUN_LINK + encodeURIComponent(command);
/** @param {string} url @returns {string | null} */
export function runLink(url) {
  if (!url?.startsWith(RUN_LINK)) return null;
  try { return decodeURIComponent(url.slice(RUN_LINK.length)) || null; } catch { return null; }
}

const normCmd = (/** @type {string} */ c) => String(c ?? "").replace(/\s+/g, " ").trim();

/** Normalized canonical key for a `!` command run. @param {string | string[]} commands */
export function bangKey(commands) {
  const list = Array.isArray(commands) ? commands : [commands];
  return list.map(normCmd).filter(Boolean).join("\n");
}

/** Compact non-reversible FNV-1a hash so persisted run markers never write raw command text to localStorage. @param {string} text */
export function bangHash(text) {
  let h = 0x811c9dc5;
  const s = String(text ?? "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `b-${h.toString(16).padStart(8, "0")}`;
}

/**
 * The hash a run's mark is kept under: a run bar's own (its message's block and run, with its commands, since item
 * ids restart with the host and the key alone could later name another message's bar), else the commands' (an
 * inline `! command` link). A bar never takes another bar's mark: a command asked for again shows unrun until run
 * from there (or the agent's own records show it ran after that message: findAutoRan).
 * @param {string | string[]} commands @param {string | null} [barKey]
 */
export function runMarkKey(commands, barKey = null) {
  const cmds = bangKey(commands);
  return bangHash(barKey ? `k:${barKey}\n${cmds}` : cmds);
}

/**
 * Checks whether `commands` has already been executed in the conversation timeline after `afterMessageId`
 * (e.g. via a clicked Run button, an automatically drained Follow-up queue item, Ctrl+!, Wrap up, or manual `!cmd`).
 * @param {any[]} items
 * @param {string | null | undefined} afterMessageId
 * @param {string[]} commands
 * @returns {{ ran: true, where: "agent" } | null}
 */
export function findAutoRan(items, afterMessageId, commands) {
  if (!Array.isArray(items) || !items.length || !Array.isArray(commands) || !commands.length) return null;
  let start = 0;
  if (afterMessageId) {
    const idx = items.findIndex((it) => it?.id === afterMessageId);
    if (idx >= 0) start = idx + 1;
  }
  const joined = oneLine(commands);
  const joinedNorm = joined ? normCmd(joined) : null;
  const parts = commands.map(normCmd).filter(Boolean);
  if (!parts.length) return null;
  const seenParts = new Set();
  for (let i = start; i < items.length; i++) {
    const it = items[i];
    if (!it || it.kind !== "tool") continue;
    if (it.status === "pending") continue;
    const isBash = it.detail?.type === "bash" || /^bash$/i.test(String(it.name ?? "")) || String(it.toolCallId ?? "").startsWith("you-bash");
    if (!isBash) continue;
    const cmd = normCmd(it.detail?.command ?? it.args?.command ?? "");
    if (!cmd) continue;
    if (joinedNorm && cmd === joinedNorm) return { ran: true, where: "agent" };
    if (parts.length === 1 && cmd === parts[0]) return { ran: true, where: "agent" };
    for (const p of parts) if (cmd === p) seenParts.add(p);
  }
  return seenParts.size === parts.length ? { ran: true, where: "agent" } : null;
}

/**
 * Picks a space of this computer to run a remote session's `!` command locally:
 * the most recently visited local space in `inapse-spaces.history`, else the first
 * local space (`!s.machine`), or null if this computer has no local space yet.
 * @param {Array<{ id?: string, machine?: string | null }>} spaceList
 * @param {{ list?: Array<{ space?: string }>, at?: number } | null | undefined} history
 * @returns {string | null}
 */
export function pickLocalSpace(spaceList, history = null) {
  const local = (Array.isArray(spaceList) ? spaceList : []).filter((s) => s && typeof s.id === "string" && s.id && !s.machine && !s.id.includes("/"));
  if (!local.length) return null;
  const ids = new Set(local.map((s) => s.id));
  const list = Array.isArray(history?.list) ? history.list : [];
  if (list.length) {
    const start = Number.isInteger(history?.at) && history.at >= 0 && history.at < list.length ? history.at : list.length - 1;
    for (let i = start; i >= 0; i--) {
      const sp = list[i]?.space;
      if (typeof sp === "string" && ids.has(sp)) return sp;
    }
  }
  return local[0].id;
}

/**
 * Ordered candidate local working directories when running a remote session's command
 * on this computer: the remote path as-is (when paths match across Linux machines),
 * the same home-relative path under `localHome` (for Linux ↔ macOS `/home/<u >/…` vs
 * `/Users/<u>/…`), and finally `localHome` itself.
 * @param {string | null | undefined} remoteCwd
 * @param {string | null | undefined} localHome
 * @returns {string[]}
 */
export function localFolderCandidates(remoteCwd, localHome) {
  /** @type {string[]} */
  const out = [];
  const add = (/** @type {string | null | undefined} */ p) => {
    const s = typeof p === "string" ? p.trim().replace(/\/+$/, "") : "";
    if (s && s.startsWith("/") && !out.includes(s)) out.push(s);
  };
  const h = typeof localHome === "string" ? localHome.trim().replace(/\/+$/, "") : "";
  add(remoteCwd);
  if (typeof remoteCwd === "string" && h) {
    const m = /^\/(?:home|Users)\/[^/]+(\/.*)$/.exec(remoteCwd.trim());
    if (m?.[1]) add(`${h}${m[1]}`);
  }
  add(h);
  return out;
}
