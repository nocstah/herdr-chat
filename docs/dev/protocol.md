# herdr-chat wire protocol (v1)

The contract between **herdr-chat-host** (Node, owns `pi --mode rpc`) and its
clients (the Herdr mod `chat` (folder `herdr-app/mods/chat`), the `herdr-chat-host inspect` CLI, tests).
Both sides change only together. Bump `v` on breaking changes.

## Transport

The host listens on `127.0.0.1`, on two OS-assigned ports that carry the same
records:

- **`port`: JSONL over TCP**, for Node clients (`inspect`, the tests, another
  host taking a session over). One JSON object per record, UTF-8, terminated by
  `\n`. Split on `\n` only. Never treat U+2028/U+2029 as separators.
- **`wsPort`: WebSocket**, for the mod. A handshake with an `Origin` header (a
  web page) is refused before the token.
  - Host → mod: a text message carries one or more records, separated by
    `\n` (as in JSONL, with no trailing `\n`). A message is at most 8 MiB.
  - Mod → host: one record per text message, plus `{"t":"ack"}`, which the mod
    sends for each message as soon as it reads it, before applying it. An ACK
    is transport only: it isn't a request and gets no reply.
  - The host keeps at most 4 messages unacknowledged per client. Records it
    can't send yet wait in order; when an ACK frees a slot, everything waiting
    goes out in one message (split at 8 MiB). Herdr's runtime closes a
    WebSocket when 8 messages wait unread, which happens whenever any mod keeps
    the app's JS thread busy while the agent streams. A link that missed an ACK
    never gets that slot back, so the mod reconnects when an ACK fails to send.

The mod uses the WebSocket because of how Herdr frees a mod's sockets. A mod
reload (an install) leaves the old build's objects to QuickJS's cycle collector,
which can take hours. A socket of Herdr's `net` module (3 descriptors) is freed
only with its object; after about 80 the app can't open a file or connect.
A WebSocket is freed as soon as it's closed, so each new build of the mod closes
the links older builds left open (`transport.js`), and a closed chat closes its
own. A host from before 0.4 has no `wsPort`, and the mod reaches it over TCP.

On either transport:

- The first client record must be `hello` within 5 s, else the host closes the
  connection. A wrong token closes it without a reply. Compare tokens in
  constant time.
- Several clients may be connected at once. They all get the same records.
- A client whose unsent records pass 64 MiB (it stopped reading, or stopped
  ACKing) is cut off.

## Chat registry (discovery)

The host writes `<stateDir>/chats/<chat>.json` with mode 0600:

```json
{ "v": 1, "chat": "c-1a2b3c4d", "pid": 4242, "port": 51234, "wsPort": 51235, "token": "<64 hex>",
  "cwd": "/abs/dir", "sessionFile": "/abs/x.jsonl" | null, "terminal": "t7" | null,
  "startedAt": 1793700000000, "agentVersion": "1.5.0" | null }
```

- `stateDir` is passed on the host command line (`--state-dir`). The mod uses
  `appHome() + "/data/herdr-chat"`.
- **Atomic write:** write a temp file, then rename it over the old one.
- `terminal` is `$HC_TERMINAL_ID` of the host's terminal.
- On clean exit the host rewrites the file with `pid: null, port: null, wsPort: null` and
  keeps `sessionFile`, so a client can restart the chat on the same session.
- A client treats the host as alive only after a successful `hello`/`welcome`.
  A `pid` alone doesn't prove it.

## Records: client → host

```jsonc
{"t":"hello","v":1,"token":"…","client":"mod"|"cli"|"test"}
{"t":"req","id":"r1","op":"<op>", ...args}          // see Ops
{"t":"ack"}                                        // WebSocket only: one per message read (see Transport)
```

## Records: host → client

```jsonc
{"t":"welcome","v":1,"chat":"c-…","host":{"pid":1,"version":"0.3.0","build":"9b33f09757a7","startedAt":1793700000000}}   // build, startedAt: v3.5
{"t":"snapshot","seq":12,"state":ChatState,"items":Item[],"hasOlder":false}
{"t":"patch","seq":13,"state":{…partial ChatState},"upsert":[Item…],"remove":["id"]}
{"t":"res","id":"r1","ok":true,"data":…}            // or {"ok":false,"error":"text"}
{"t":"toast","level":"info"|"warning"|"error","text":"…"}
{"t":"bye","reason":"…"}
{"t":"ping"}                                      // TCP only, every 15 s; clients ignore it (keeps a mod's idle TCP socket readable)
```

- `snapshot` is sent right after `welcome`, and again whenever the host
  replaces its whole timeline (new session, switch session). `items` holds the
  newest `MAX_SNAPSHOT_ITEMS` (200) items, oldest first. `hasOlder` says
  whether more exist; fetch them with `history`.
- `seq` grows by 1 for every snapshot and patch.
- A `patch` applies to the client's copy in this order:
  1. Shallow-merge `state` into the client's `ChatState`. A key set to `null`
     clears it.
  2. Upsert each item by `id`: replace it whole if known, else append. New
     items always come after existing ones in timeline order.
  3. Drop the `remove` ids.
- **Ordering:** before every `res`, the host flushes pending state and items, so
  an op's effects (e.g. `phase: "handoff"`) arrive before its `res`.
- **Coalescing:** the host flushes changed items and state at most every
  50 ms. Changes to `phase`, `dialog`, `queue` and errors flush immediately.
  An item is always sent whole (bounded, see Limits), never as a diff.

## ChatState

```ts
type ChatState = {
  phase: "starting" | "idle" | "working" | "compacting" | "handoff" | "exited" | "error";
  error: string | null;          // last fatal or startup error, plain text
  cwd: string;
  sessionFile: string | null;
  sessionName: string | null;
  agentVersion: string | null;
  model: { provider: string; id: string; name: string; reasoning: boolean; contextWindow: number | null;
           input: string[] } | null;
  thinking: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | null;
  plan: { explanation?: string;  // the agent's current plan, shown above the composer (v3.6); null: none
          steps: { text: string; status: "pending" | "in_progress" | "completed" }[] } | null;
  usage: { contextTokens: number | null; contextWindow: number | null; percent: number | null;
           cost: number | null } | null;
  queue: { steering: string[]; followUp: string[] };
  dialog: Dialog | null;         // the oldest blocking dialog, else the oldest non-blocking question
  dialogsPending: number;        // open dialogs, including `dialog`
  statuses: { key: string; spans: Span[] }[];             // extension setStatus, key order
  widgets: { key: string; placement: "aboveEditor" | "belowEditor"; lines: Span[][] }[];
  title: string | null;          // extension setTitle (ANSI stripped)
  editorText: string | null;     // extension set_editor_text; client puts it in the composer, then calls ack_editor_text
  commands: Command[];           // the slash menu, built-ins first
};

type Span = { text: string; fg?: string; bg?: string; bold?: true; dim?: true; italic?: true; underline?: true };
// fg/bg: "ansi0".."ansi15" (the theme's ANSI colors), "#rrggbb", or (v2) "syn:<token>" for syntax highlighting.
// Tokens: keyword, string, number, literal, function, title, type, class, comment, variable, attr, property,
// meta, tag, punctuation, operator, regexp, symbol, built_in, params, section, bullet, link, emphasis, strong,
// addition, deletion. The client maps them to theme colors (visual-v2.md §3).

type Dialog = {
  id: string;                    // Pi's extension_ui_request id
  method: "select" | "confirm" | "input" | "editor";
  title: string; message?: string; options?: string[]; placeholder?: string; prefill?: string;
  timeoutAt?: number;            // epoch ms, when Pi auto-resolves it
};

type Command = {
  name: string;                  // without "/"
  description: string;
  source: "builtin" | "extension" | "prompt" | "skill";
  handler: "host" | "client";    // client: the mod handles it (pickers, terminal hand-offs)
  args?: string;                 // hint, e.g. "[instructions]"
  argv?: string[];               // a terminal utility's command (/login, /settings)
  input?: string;                // a command that opens the agent's terminal: typed there once it's idle ("/login")
};
```

## Item (timeline)

Each item has `id` (stable for its lifetime), `kind` and `ts` (epoch ms).

```ts
type Item =
  | { id; kind: "user"; ts; text: string; images: number; imagePaths?: string[];
      imageSizes?: ({ w: number; h: number } | null)[];   // v3.7: pixel size of each of imagePaths
      source: "composer" | "external" | "queued" | "extension" | "teammate" | "system";
      from?: string; via?: string; taskNotification?: TaskNotificationMeta;
      skill?: { name: string; command: string; path?: string; body?: string } }
  | { id; kind: "assistant"; ts; text: string; streaming: boolean;
      stopReason?: "stop" | "length" | "toolUse" | "error" | "aborted"; error?: string; autonomous?: true;
      blocks?: Block[];           // v2: `text` split for rendering; absent = one markdown block
      model?: string;             // v2: "provider/id" that produced it
      durationMs?: number;        // v2: message_start → message_end
      usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number | null } }
  | { id; kind: "thinking"; ts; text: string; streaming: boolean; durationMs?: number }
  | { id; kind: "tool"; ts; toolCallId: string; name: string;
      title: string;              // one line: "$ ls -la", "Read src/x.ts:10-40", "Edit src/x.ts", "mcp figma · get_file"
      status: "pending" | "running" | "done" | "error";
      args: string;               // pretty JSON, bounded
      output: string;             // text output, bounded (tail kept); ANSI stripped
      outputTruncated: boolean;   // full text via op "tool_output"
      durationMs?: number;
      images?: string[];          // absolute paths of images in the result, saved by the host
      imageSizes?: ({ w: number; h: number } | null)[];   // v3.7: pixel size of each of images
      outputLines?: Span[][];     // v2: `output` as styled lines: bash keeps ANSI colors, read is syntax highlighted
                                  //     by the file's extension (same bounds as `output`)
      detail: ToolDetail }
  | { id; kind: "notice"; ts; level: "info" | "warning" | "error";
      source: "notify" | "retry" | "compaction" | "extension_error" | "host" | "queue" | "plan";
      text: string; spans?: Span[] }
  | { id; kind: "custom"; ts; customType: string; text: string;
      advisor?: { notes: { note: string; severity: "blocker" | "concern" | "nit" | "note"; advisor?: string; turn?: number; turnsAgo?: number }[]; delayed?: boolean } };   // display:true custom messages

// v2: assistant text split into render blocks by the host (fences in the order they appear).
type Block =
  | { type: "markdown"; text: string }
  | { type: "code"; lang: string | null; code: string; open: boolean;   // open: fence not closed yet (streaming)
      lines?: Span[][] }                                                // syntax highlighted, one Span[] per line (≤ 2000 lines)
  | { type: "mermaid"; source: string; open: boolean;
      svg?: string;                 // abs path of the rendered SVG (closed blocks only), themed by `set_theme`
      ascii?: Span[][];             // box-drawing fallback (when SVG fails)
      error?: string }
  | { type: "image"; alt: string; src: string;   // v3.11: a picture on a line of its own; alt and destination as written
      path: string;                 // abs path of the host's copy (under <stateDir>/images/<chat>)
      size: { w: number; h: number } | null };   // a raster's pixel size; null for an SVG (the mod reads its viewBox)

type ToolDetail =
  | { type: "bash"; command: string; exitCode?: number | null }
  | { type: "read"; path: string; offset?: number; limit?: number }
  | { type: "edit"; path: string; diff: string | null;             // unified diff text when known
      added?: number; removed?: number;                             // v2: line counts
      diffLines?: { kind: "hunk" | "add" | "del" | "ctx" | "meta"; old?: number; new?: number; spans: Span[] }[] }  // v2: highlighted
  | { type: "write"; path: string; bytes?: number }
  | { type: "search"; tool: string; query?: string; path?: string } // grep, find, ls
  | { type: "generic"; server?: string; tool: string };             // MCP (mcp__server__tool) and anything else
```

- **Order:** items are in timeline order. For one assistant response, the
  thinking, text and tool items appear in Pi's `contentIndex` order. A tool
  item is created at `toolcall_start`, or at `tool_execution_start` if that
  comes first, and finished at `tool_execution_end`.
- **History:** the same items are rebuilt from history (`get_messages` on
  resume), so live and resumed timelines look the same.
- **Images:**
  - The host saves the images in tool results, and those attached to user messages, as files: `<stateDir>/images/<chat>/<item id>-<n>.<png|jpg|gif|webp>`.
  - It lists them in `images` / `imagePaths` (absolute paths). These are at most 8 per item.
  - `imageSizes` (v3.7) gives each one's pixel size, in the same order.
  - The mod shows them with `image()`, using a path relative to the app home when it can.
  - Base64 never goes over the wire.
- **Attachments** (the composer's images, `host/attachments.ts`):
  - When `capabilities.audio` is true, `send.audio` accepts MP3 and WAV paths returned by `attach_file` with `copy: true` in the same chat (32 MiB combined). The host sends them as `localAudio` with the prompt or steer. File mentions remain text. Queue edits return the paths and the timeline shows only file names.
  - A pasted image (`clipboard_image`) and a copy of a dropped one (`attach_image`) are files of the chat's own: `<stateDir>/attachments/<chat>/`. The app's `image()` and viewer take only files under its home, so this is what lets the composer show an image before it's sent. The chip holds that path, and `send` sends it.
  - They live with the chat, not one host. The chip's ✕ removes one (`detach_image`). Sending keeps it: a queued message taken back (`queue_edit`) and an agent without image input (`[Image available at: …]`) read it later.
  - `detach_image` keeps a file a held follow-up or a queued steer lists. The bundled composer never holds such a path (`send` clears it, `queue_edit` takes the message out of its lane first), so this guards other clients, and only as far as the host remembers queued messages (`unconfirmed` forgets its oldest past 100).
  - The folder goes only when the chat closes, which is when its pane is gone. The host's pane watch removes it before the host exits. Every other end of a host keeps it, because the chat's composer may still hold its files: `shutdown` (a restart, a take-over), a signal (a restart that falls back to a kill), a crash.
  - A chat whose pane closed while its host was down (crashed, killed, between a restart's two hosts) has no host left to see it go. Every open chat's view asks its host to sweep (`sweep_attachments`, with the mod's orphan sweep, every 30 s): a folder whose chat has no pane in the layout and no live host (its registry pid) goes once two sweeps in a row agree. So the attachments on disk are bounded by the open chats' composers and sent messages, plus at most a minute for a closed one.
  - Not bounded within an open chat: every image sent stays, as the original bytes (up to 64 MiB each), until the chat closes. Downscaling the copies is a later change.
- **Skills:** a message that runs a skill carries `skill`, and `text` is only
  what the person wrote after it. The mod draws the skill as a pill (a click
  shows `body`, what the agent got). `command` is what the person types to run
  it again, without the slash: Pi `skill:<name>`, Claude Code and Codex
  `<name>`. The host takes it from Pi's expanded `<skill …>` block, Codex's
  `skill` input item, or a leading `/<command>` that names one of the chat's
  `skill` commands (`host/skill.ts`). The transcript prints `/<command> text`.
- **Autonomous runs:** an assistant response whose run the user didn't start
  gets `autonomous: true`, preceded by a notice (`source: "host"`) naming the
  cause when known. Examples: an extension wake, a queued follow-up, a
  subagent report.

## Ops (`{"t":"req","id","op",...}`)

| op | args | data | notes |
|---|---|---|---|
| `send` | `text`, `images?: string[]` (abs paths), `audio?: string[]`, `mode?: "auto"\|"steer"\|"followUp"` | `{disposition: "started"\|"queued"\|"handled"\|"pending"}` | `auto`: steer while working, else prompt. `followUp` while working: held by the host until the run settles (v3.2). A leading `/name` that is a host built-in runs that built-in. Pi's prompt reply can come late or never (an extension command waiting on a dialog or `custom()`), so the host answers with Pi's `disposition` if it arrives within 1.5 s, else `pending`. Later failures arrive as a toast + notice |
| `abort` | | `{restored: string[]}` | `clear_queue` then `abort`. `restored` is the queued text, for the composer: the steers, then the follow-ups |
| `dialog_answer` | `dialog`, one of `value` / `confirmed` / `cancelled: true` | `{}` | |
| `ack_editor_text` | | `{}` | clears `state.editorText` |
| `models` | | `{models: {provider,id,name,reasoning,enabled,persistent?:boolean}[]}` | `enabled` = in the user's `enabledModels` |
| `set_model` | `provider`, `modelId` (or `model: "provider/id"`) | `{}` | not `id`: that is the request's own id |
| `set_thinking` | `level` | `{}` | |
| `await_prompt` | | `{back: boolean}` | the terminal view: after a command the chat typed opened a screen in the TUI, answers once the TUI shows its prompt again (`back: true`); `false` when it opened nothing there, a newer wait replaced this one, or after 15 min. Other agents: `{back: false}` at once |
| `compact` | `instructions?` | `{}` | |
| `new_session` | | `{}` | then a new snapshot |
| `set_name` | `name` | `{}` | |
| `sessions` | `scope?` (`cwd` \| `all`), `query?`, `refresh?` | `{sessions: {path,name,firstMessage,modified,messageCount,cwd,here}[], loading}` | every session of this cwd (or of every folder), newest first; `query`: words that must all be in the name or first message, or (`all`) the folder; name/first message matches first. `messageCount` null when the agent doesn't count (Codex); `here`: ran in this chat's folder (else the client opens a chat in `cwd`). The host reads session files in the background and remembers them until they change: `refresh` reads again (the picker opening); `loading: {done, total}` while reading (`total` 0: not known yet, Codex's pages), null once done, so the client asks again |
| `switch_session` | `path` | `{}` | then a new snapshot |
| `fork_points` | | `{points: {id, text}[]}` | the person's messages in this session, newest first, as typed (a skill as its `/command`). Refused when the agent can't fork (`capabilities.fork`) |
| `fork` | `point` | `{text}` | a new session holding what came before that message (the agent's own fork: Pi `fork`, Claude Code `--fork-session --resume-session-at`, its terminal view `/branch` then `/rewind` in the TUI, Antigravity's terminal view `/fork` then `/rewind`, Pi's `/herdr-chat-fork` from the lock extension, Codex `thread/fork`); the original is unchanged. Then a new snapshot, and `text` (the message, as typed) is the client's to put in its composer |
| `files` | `query`, `limit?` | `{files: string[]}` | cwd-relative paths, fuzzy-ranked. `git ls-files` (else a bounded walk), cached and refreshed every 30 s |
| `clipboard_image` | | `{path: string \| null, size?}` | saves the clipboard image as an attachment, `<stateDir>/attachments/<chat>/<ms>-<hex>-paste.png` (macOS: osascript «class PNGf»); null when the clipboard holds none. `size` (v3.7): its pixel size `{w, h}`, or null |
| `attach_image` | `path` | `{path, size}` | a copy of an image file (a drop) as an attachment, `<ms>-<hex>-<name>` (a name over 200 bytes is shortened, its extension kept). It checks the file as `send` does and fails with the same messages (type, unreadable or over 64 MiB, not a valid PNG/JPEG/GIF/WebP). `size` (v3.7): its pixel size `{w, h}`, or null |
| `detach_image` | `path` | `{}` | the chip's ✕: removes an attachment, unless a held or queued message lists it. Any path outside the chat's attachments is left alone |
| `sweep_attachments` | `open: string[]` | `{removed: string[]}` | `open`: the chats with a pane in the app's layout. Removes the attachments of other chats that have no pane and no live host, once two calls in a row agree (see "Attachments") |
| `history` | `before` (item id), `limit?` | `{items, hasOlder}` | older items |
| `search` | `query`, `limit?` (2000) | `{matches: [{id, n}], total, capped}` | find in the chat: the chat's own items (not a subagent's) whose shown text (a message, a notice, a tool's title) holds `query` in any case, oldest first, `n` times each; `capped` when it stopped at `limit` |
| `tool_output` | `item` | `{text}` | full output, up to 1 MiB |
| `handoff` | | `{sessionFile}` | stops Pi (aborts first if working), releases the lock, phase → `handoff` |
| `resume` | | `{}` | after a handoff, or to restart Pi: `--session <sessionFile>` (re-reads auth and settings) |
| `shutdown` | | `{}` | stop Pi and the host. The mod's restart and another chat's take-over send it while the chat's pane stays open, so its attachments stay |
| `set_theme` | `colors: {background, foreground, muted, border, accent, ansi0..ansi15}`, `dark: boolean` | `{}` | v2: colors for host-rendered SVGs (mermaid). Re-renders the closed mermaid blocks and sends them as upserts |

## Built-in slash commands (in `state.commands`, `source: "builtin"`)

| name | handler | does |
|---|---|---|
| `model` | client | opens the model picker (`models` / `set_model`) |
| `thinking` | client | opens the thinking picker (`set_thinking`) |
| `persistent` | host | On supported Codex models, toggle Persistent for this chat while idle. Optional `on` or `off`. Restore the previous supported effort or the model default on exit. |
| `goal` | host | On supported Codex models, enable Persistent. An optional task becomes a message. |
| `compact` | host | `compact` with the rest of the line as instructions |
| `new` (alias `clear`) | host | `new_session` |
| `name` | host | `set_name` |
| `resume` | client | sessions picker (`sessions` / `switch_session`) |
| `reload` | host | `resume` (restart Pi on the same session) |
| `copy` | client | last assistant text to the clipboard |
| `tui` | client | hand off to Pi's TUI in a terminal pane (`handoff`, then `resume` when it exits) |
| `login`, `settings`, `scoped-models` | client | run `pi --no-session` in a terminal pane, then `resume` once it exits |
| `fork` | client | a picker of `fork_points`, then `fork`. With `args` (`[task]`, the agent's `agentForkTask`): `/fork <task>` is sent to the agent as typed |
| `tree`, `export`, `hotkeys` | client | like `tui` (they need the session in Pi's TUI) |

Anything else starting with `/` goes to Pi as prompt text: extension
commands, prompt templates and `skill:` commands.

## Host ↔ Herdr (the host's own terminal)

- **Status (stdout):** OSC 7501, same states as Pi's TUI:
  `working` (run or compaction), `blocked` (open dialog; `msg` = its title),
  `done`, `error`, `idle`. Always `app=pi`. Format:
  `ESC ] 7501 ; state=…:app=pi[:msg=<base64>] ESC \`.
- **Input (stdin, raw mode, bracketed paste on with `ESC[?2004h`):** text
  pasted by `hc send` is submitted on `\r` as `send` with
  `source: "external"`. A leading `<hc from="t7 name">…</hc>` sets `from`.
  `ESC` alone or `Ctrl-C` → `abort`.
- **Title (stdout):** OSC 0 with the chat's title. That is the session name, else the extension `setTitle`, else the first user message trimmed to 60 chars, else "Pi". Herdr names notifications after it.
- **Screen:** an append-only plain transcript for `hc read`:
  `> user text`, the final assistant text, one line per tool
  (`· $ ls -la ✓`), notices. No full-screen redraw. An open dialog prints
  `? <title>`, what it asks and `Waiting for you: answer in the chat`, before the
  `blocked` status; `· no longer waiting: <title>` once none is open. Text sent to
  the terminal never answers one. (Not in the terminal view: its terminal shows them.)

## Limits

| What | Limit |
|---|---|
| tool `output` in an item | tail 16 KiB (`outputTruncated: true`) |
| `args` | 4 KiB |
| tool output kept by the host | 1 MiB |
| assistant/thinking text per item | 256 KiB (head kept, then a truncation marker) |
| snapshot items | 200 |
| record size, both directions | 8 MiB; larger records are dropped and logged |
| code block highlighting | 2000 lines per block, 60k spans per item |
| `diffLines` | 256 KiB of diff |
| mermaid source | 32 KiB |

v2 wire details:
- `diffLines[].spans` exclude the `+`/`-`/space marker; `kind` says which.
- `old`/`new` are omitted when the hunk header has no line positions.
- A code or mermaid block is `open` only while its item is streaming.
- A tool-only assistant message's `usage`/`durationMs` carry over to the next item with text, so a run's assistant items add up to the run.
- Mermaid SVGs are flattened for native renderers (resvg): no `var()`, `color-mix`, `@import` or `foreignObject`; generic font families; a background rect.


## v3: providers (Pi, Claude Code, Codex)

The wire stays the same. Everything below is additive, and Pi chats keep
working unchanged.

### ChatState additions

```ts
provider: "pi" | "claude" | "codex";
providerName: string;                 // "Pi", "Claude Code", "Codex"
capabilities: {
  steer: boolean;                     // a message mid-run is folded into the current run
  followUp: boolean;                  // a message mid-run can wait for the run to end
  thinkingLevels: string[];           // the picker's levels for the current model; [] = no picker
  defaultThinking?: string | null;    // Codex model default, when known
  audio?: boolean;                    // native Codex model accepts localAudio
  permissions: boolean;               // the agent asks for approval itself (permission dialogs)
  permissionModes: { id: string; label: string; description?: string }[];  // [] = no mode chip
  extensionUi: boolean;               // statuses/widgets can arrive (Pi extensions)
  compact: boolean; rename: boolean; fork: boolean;
  compactInstructions: boolean;       // /compact takes instructions (Codex: no)
  images: boolean;                    // the current model takes images
  cost: boolean;                      // usage.cost is meaningful (Codex: tokens only)
  tui: boolean;                       // a TUI hand-off exists
};
permissionMode: string | null;        // current id from capabilities.permissionModes
```

`state.commands` (the slash menu) is per provider. The host merges its
built-ins with the agent's commands:
- Pi: `get_commands`;
- Claude: `initialize.commands`, minus the terminal-only ones;
- Codex: skills plus `~/.codex/prompts`.

### Dialog additions

```ts
// method "permission": the agent asks before running a tool.
{ id; method: "permission"; title: string; message?: string;
  tool?: { name: string; title: string; detail?: ToolDetail; args?: string };   // what will run, rendered like a tool card header
  choices: { id: string; label: string; kind: "allow" | "allow_always" | "deny" | "other"; description?: string }[];
  timeoutAt?: number }
// method "questions": the agent asks the user (Claude AskUserQuestion, Codex requestUserInput).
{ id; method: "questions"; title: string; nonBlocking?: boolean;
  questions: { id: string; header?: string; question: string;
               options: { label: string; description?: string; recommended?: boolean }[]; multiSelect: boolean; allowOther: boolean }[] }
```

An option's `recommended` marks the one the agent suggests: the card's highlight starts there. Claude
marks it with a "(Recommended)" suffix, which stays in the label because the answer must echo the label.

`dialog_answer` takes, as well as `value` / `confirmed` / `cancelled`:
- for `permission`: `choice` (a choice id), plus an optional `message` (the reason for a deny, or feedback for the agent);
- for `questions`: `answers: { [questionId]: string | string[] }`.

Codex's queued asynchronous questions set `nonBlocking: true`: they do not
mark the host blocked, survive turn completion, and yield to blocking dialogs.
Their answers go through the TUI's structured question reply envelope after
checking its composer is open. Answers made in the terminal close the chat card;
history restores only unanswered questions.

### Item additions

```ts
// any item: `parent?: string`, the id of the tool item (a subagent) whose run produced it.
// The client nests it under that card, collapsed.
| { id; kind: "plan"; ts; explanation?: string;
    steps: { text: string; status: "pending" | "in_progress" | "completed" }[] }      // a subagent's todo list (always with `parent`), replaced in place; the chat's own plan is `state.plan` (v3.6)
// tool items: status may be "declined" (a permission was denied or the tool was blocked by a rule)
ToolDetail +=
  | { type: "web"; tool: "fetch" | "search"; url?: string; query?: string }
  | { type: "agent"; description: string; agentType?: string }                        // subagent (Claude Agent/Task, Codex collab)
```

### Ops

| op | args | notes |
|---|---|---|
| `set_permission_mode` | `mode` | one of `capabilities.permissionModes` |
| `models` | | as before. The list is the provider's, and `set_model` takes that provider's ids |

### The launcher and the registry

- Chat props become `{chat, cwd, provider}`, default `pi`. The host is started as `serve --provider <p>`.
- The registry records `provider`.
- OSC 7501 reports `app=<provider>`.
- The TUI hand-off argv comes from the adapter: `pi --session <f>`, `claude --resume <id>`, `codex resume <threadId>`.


### Built-in commands per provider (v3)

- **Wording.** `state.commands` built-ins depend on the provider. Descriptions use `providerName`, e.g. "/reload restarts Claude Code".
- **Offered by capability:**
  - `thinking` needs `thinkingLevels`;
  - `compact` needs `compact` (its `[instructions]` argument `compactInstructions`; without it, `/compact <text>` is refused);
  - `name` needs `rename`;
  - `fork` needs `fork` (the adapter has `forkPoints` and `fork`);
  - `tui` needs `tui`.
- **Terminal utilities** (`login`, `settings`, `scoped-models`) are offered only when the adapter has an argv for them. The menu entry carries it as `Command.argv`, and the client runs that argv in a terminal in the chat's cwd (no pane: a dialog over the chat shows it), then sends `resume`.
- **What to type** (`Command.input`): for a utility or a TUI command, the client types it into the terminal once the agent is idle (`hc wait`, then `hc send --if idle`), so the person lands on that screen. A TUI command's is `/<name>`; a utility's is the adapter's `tuiInput(name)` (Pi: `/login`, `/settings`, `/scoped-models`; Claude Code: `/config` for `settings`).

  | provider | login | settings |
  |---|---|---|
  | Pi | `pi --no-session` | `pi --no-session` |
  | Claude | `claude auth login` | `claude` |
  | Codex | `codex login` | not offered |

  Pi also offers `scoped-models` (`pi --no-session`).
- **TUI commands**: the agent's commands that work only in its own TUI, from the adapter's `tuiCommands()` (Pi: its built-ins RPC doesn't run, such as `tree`, `export`, `share`, `session`; Claude Code: its terminal-only commands such as `doctor`, `theme`, `statusline`; Codex: its TUI's, such as `init`, `status`, `review`, `diff`, `mcp`; each minus those the chat has its own way for). Offered when `tui`; each is a `/tui`-style hand-off that types `/<name>`.
- **Op `utility {name}`** returns `{argv}`, or errors with "<Agent> has no /<name>".
- An agent command named like a built-in stays hidden. A built-in that isn't offered is sent to the agent as text.


## v3.1: hand-off watch, session conflicts, report senders (feedback round 1)

## ChatState

```ts
phase: … | "conflict";               // new value: another live writer has the session; the agent is not started
handoff: { argv: string[]; terminal: string | null; since: number } | null;
  // set by `handoff` (argv = the TUI command, terminal = null until `handoff_started`), cleared on resume
conflict: { chat: string | null; terminal: string | null; pid: number | null } | null;
  // chat/terminal/pid of the other chat's host (from its session lock);
  // chat: null = an agent process outside any chat (Claude Code's ~/.claude/sessions registry, Codex "active writer"; pid null when Codex doesn't say)
queue: { steering: string[]; followUp: string[];
         steeringFrom?: (string | null)[]; followUpFrom?: (string | null)[] };
  // aligned with the texts: the `from` of an `hc send` report (e.g. "t7 review"), null = the user. Present only when some entry has a sender.
```
`handoff` and `conflict` flush immediately (like `phase`).

## Ops

| op | args | data | notes |
|---|---|---|---|
| `handoff` | | `{sessionFile, argv}` | as before, plus: `state.handoff` is set and the host watches the hand-off. Pi's argv is now `["env", "HERDR_CHAT_HANDOFF=<stateDir>/handoff/<chat>.json", "pi", "--session", <file>]`. Asking again during a hand-off returns the same argv. Refused in `conflict` |
| `handoff_started` | `terminal` (the TUI terminal's hc address) | `{}` | from then on the host polls `hc get <terminal> --json` every 2 s. Idempotent: a reloaded mod can send it again. Error if not in a hand-off |
| `resume` | | `{}` | works at any time. From a hand-off: reads `<stateDir>/handoff/<chat>.json`; if its `sessionFile` differs and exists, resumes that one (registry updated, an info notice). If the TUI still runs, resumes anyway with a warning notice. In `conflict`: re-checks, stays in conflict (no error) if still held |
| `take_over` | | `{}` | in `conflict` with another chat: connects to it through its registry, sends `shutdown`, waits for its pid to exit (15 s), then opens the session. Errors: "…outside a chat (pid N). Quit it there, then use resume." when `conflict.chat` is null; "Can't reach the other chat…" / "…did not close…" |
| `new_session` | | `{}` | in `conflict`: leaves it and starts a new session |
| `switch_session` | `path` | `{}` | a path another chat holds → stops the agent, phase `conflict` on that path (timeline emptied). In `conflict`: tries `path` |

## Hand-off watch (host)

- `terminal` reported: `hc` says `finished` or `not_found` → wait until the TUI pid (from the hand-off file) and any process on the session are gone → resume by itself. `hc` errors 5x in a row → falls back to the process watch below.
- No terminal within 60 s: resume when no live process is on the session: the hand-off file's pid, the agent's guard (Claude registry), else a `ps` scan for a pi/claude/codex process whose argv has the session (the argv's last arg).
- Independent of clients: works with no mod connected.
- Refused ops in `handoff`: "Pi is open in the terminal UI (terminal t7). Quit it there, or use resume (Return to chat) to come back."
- Refused ops in `conflict`: "This session is open in another chat (terminal t7). Go to that chat, or use take_over to move it here." / "This session is open in Claude Code outside a chat (pid N). Quit it there, then use resume."

## Built-ins

`transcript` (handler `client`, "Show the plain transcript"), after `copy`, for every provider.

## Host env (tests, tuning)

`HERDR_CHAT_HC` (hc binary, default `hc`), `HERDR_CHAT_HANDOFF_POLL_MS` (2000), `HERDR_CHAT_HANDOFF_GRACE_MS` (60000).

## Notes for the mod

1. Send `handoff_started {terminal}` right after `hc run` returns the TUI's address, and again after a reload if `state.handoff` is set. You can drop the mod's own TUI watch and its `resume` on exit: the host resumes by itself.
2. The settings' `<agent>.tui` replaces the program after the `env K=V…` prefix (Pi's argv starts `env HERDR_CHAT_HANDOFF=…`).
3. Show the "Return to chat" banner from `phase === "handoff"` / `state.handoff`. Show the conflict banner from `state.conflict`: "Go to that chat" when `conflict.chat` is set (registry `<chat>.json` → its terminal), else only "Quit it there"; "Take over" → `take_over`.
4. After `take_over`, the other chat's host sends `bye {reason: "shutdown"}` and exits. Its mod should treat that as the chat being closed.
5. Report cards: the queued user item keeps `from` (source `queued`), and the queue chip can read `queue.steeringFrom[i]`.

## v3.2: the steering and follow-up lanes

Steering goes to the agent as before. **Follow-ups are held by the host**: a
`send {mode: "followUp"}` while the agent works never reaches the agent. When
the run settles, the host sends the oldest one as the next prompt (its user
item has `source: "queued"`), one per run: the next waits for that run to
settle. Between them the terminal status stays `working` (no `done`). The
same for every provider, so remove, edit and move work alike.

- **Stopped or failed run:** the follow-ups are not sent. `abort` returns them
  in `restored`, after the steers. A run stopped from elsewhere, a failed run,
  an agent exit, `resume`, a conflict: they go to `state.editorText` (the
  composer).
- **Idle:** `mode: "followUp"` just sends. A held command (`/compact`, `/name …`)
  runs when its turn comes; one that answers without a run lets the next go.
- **Reconnect:** the held follow-ups are in `state.queue`, so a snapshot has them.
- **Host restart:** they live in the host's memory only and are lost, like the
  steers in the agent's queue (the agent restarts too).

### ChatState

```ts
queue: {
  steering: string[]; followUp: string[];          // the texts, oldest first; followUp = the agent's own, then the host's
  // Present when a lane has something, aligned with the texts:
  steeringIds?: (string | null)[]; followUpIds?: (string | null)[];  // the host's message id; null = not the host's (no ×, ⇄ or edit)
  steeringRemovable?: boolean[]; followUpRemovable?: boolean[];      // the host can take it back now (show ×, allow edit and ⇄)
  steeringFrom?: (string | null)[]; followUpFrom?: (string | null)[]; // as in v3.1
  steeringSendNow?: boolean;                                         // true when the agent can deliver queued steering message(s) immediately
};
```

Which steers can be taken back, per provider (`ProviderAdapter.canRemoveQueued` / `removeQueued`):

| Provider | How | When |
|---|---|---|
| Pi | `clear_queue`, then the others re-sent as steers, in order | every entry of Pi's queue is the host's (it has their text and images) |
| Claude Code | `control cancel_async_message {message_uuid}` | until the CLI dequeues it (`cancelled: false` → "Too late") |
| Codex | no: `turn/steer` has no way back | never; only a follow-up the adapter holds (sent while compacting or between turns) |

Held follow-ups can always be taken back.

### Ops

`message`, not `id`: `id` is the request's own.

| op | args | data | notes |
|---|---|---|---|
| `queue_remove` | `message` (an id from `state.queue`) | `{}` | the row's ×. Errors: "That message is no longer queued", "<Agent> can't take back a message it already has…", "Too late: <Agent> already took that message." |
| `queue_edit` | `message` | `{text, images: string[], audio?: string[]}` | the row leaves the queue; the client puts `text` and the image paths in the composer. Sending again queues it anew |
| `queue_move` | `message`, `to: "steer" \| "followUp"` | `{}` | the row's ⇄. A follow-up is sent as a steer now; a steer the agent gives back joins the follow-ups' tail. Already in that lane: nothing happens |
| `queue_send_now` | `message?` (optional id from `state.queue`) | `{sent: boolean}` | the steering lane's "Send immediately" button: asks the agent to deliver queued steering message(s) now (Antigravity TUI's `alt+m` / custom send-immediately key, Claude Code TUI's `ctrl+x ctrl+s`, Claude Code RPC's `interrupt {send_now: true}` when `interrupt_send_now_v1` is advertised). `{sent: false}` when nothing is waiting |

## v3.3: sub-agent chats (no wire change)

The wire protocol is unchanged. What's new is how a host starts and how the mod
finds and treats it ([research/subagent-chat.md](research/subagent-chat.md)).

### The host as a sub-agent: `herdr-chat-host run`

`bin/herdr-chat-subagent [--provider pi|claude|codex] [--session <f>] [--cwd <d>] [-- <agent args>]`
(= `herdr-chat-host run …`) is what a parent agent's `hc run` starts, directly or
through the hc templates `pi-chat`, `claude-chat`, `codex-chat`. It `serve`s with:

- `--chat c-<8 hex>`: a fresh id each time (`--chat` is refused: a known id resumes that chat's session);
- `--state-dir ${HERDR_APP_HOME:-~/.config/herdr-app}/data/herdr-chat`, where the mod reads the registry;
- the agent from install's `mods/chat/config.json` and the person's `data/herdr-chat/settings.json`
  (host/settings.ts: `<agent>.command`, `<agent>.args` before the caller's args, `env` and
  `<agent>.env` for keys the caller didn't set), and `node` and `hc` from install's config;
- `--cwd`: the terminal's folder unless given.

Before it serves, it labels its own terminal (`hc label $HC_TERMINAL_ID …`):

| Label | Value | Read by |
|---|---|---|
| `herdr-chat.chat` | the chat id | the mod (`hostTerminal`), chat-agents, chat-menu |
| `herdr-chat.role` | `subagent` (a chat's own host: `host`) | `sweepOrphans` ends only `role=host` terminals |
| `herdr-chat.provider` | `pi` / `claude` / `codex` | the dialog's `provider` prop |

A failed label is a `! hc label …` line on the transcript; the host serves its parent anyway.
The transcript's second line is a hint: `sub-agent chat · in Herdr: right-click → Open as chat`.

### Mod props for a sub-agent's chat

| Props | Where | The view |
|---|---|---|
| `{chat, peek: <address>, provider?}` | a `dialog` overlay 0.8 × 0.8 (chat-agents' row click, chat-menu's Open as chat); `then: "tab"` goes straight on to Open as tab | no place lookup, no layout-document writes, no tab rename, no seen marks |
| `{chat, subagent: <address>, provider?, cwd?}` | a tab (Open as tab): `tab.new` in the parent's space, the chat pane alone | the host is never adopted as the tab's pane (closing a tab ends its panes' terminals) |

Both: the connection only attaches (never starts a host); `close()` never reaps,
and `healHost` never restarts, a host that has a `parent`; hand-offs (`/tui`,
`/login`…) are refused with a hint; a gone host shows "The sub-agent ended" with
no Restart; the header bar shows name, status, "from <parent>" (and in the
dialog ↗ Open as tab, ✕). In the dialog Esc stops a run, cancels a dialog or
closes a menu as in a tab, and closes the dialog when there's nothing to stop.
The flip key (or `new-chat.flip:<address>`) on the sub-agent's own terminal opens the
dialog too, never a chat view of the terminal, which would show no question
(new-chat's hosted.js); in the dialog the key closes it.
The dialog's debug dump is `debug/<chat>.peek.json`. Commands:
`chat.click:peek:tab|peek:close`, `chat-agents.peek:<address>` (a row's
click), `chat-agents.menu:<address>` (the right-click menu for a terminal),
`chat-menu.pick:<n>` (its n-th chat item).

## v3.4: the branch (additive)

### ChatState

```ts
git: { name: string;             // the branch, or the short commit when detached
       detached: boolean }
   | null;                       // null: the folder isn't in a repo (or there's no git)
```

The host (`host/git.ts`) reads it when the agent starts, when a run settles
(a repo the agent made), and when the repo's `HEAD` changes, so a switch
from the agent's bash or another terminal shows without a turn. Read-only:
no op switches branches. The mod shows it beside the folder under the
composer; a click copies it.

## v3.5: updates (additive)

- **The host's build.** `welcome.host` is `{pid, version, build, startedAt}`: `version` from package.json, `build` a hash of the host's own code (`host/build.ts`), `startedAt` the process start (ms). The registry records `version` and `build` (it has `startedAt`). `herdr-chat-host build` prints `{version, build}`; the install writes them into `mods/chat/config.json` with `installedAt` (ms), `channel` (`release` when the one-liner installed it, else `clone`) and `update` (the command that updates a release).
- **An outdated chat.** A host that started before `installedAt` and whose `build` differs (or has none: before 0.3) runs older code. A host started after the install never counts, so in a clone, edited code isn't an update until `./install.sh`. The chat (`mods/chat/update.js`, one `Updater`) restarts it on the same session (`shutdown`, then a new host, as `healHost` does) once the person asks and the chat is quiet: idle (or the agent exited), no dialog, nothing queued, no live sub-agent of its own (their reports go to the host's terminal). Never a sub-agent's chat. One try per install build.
- **The questions** (`mods/new-chat/update.js`, the layout's floating block; each one a window, never a dialog, so the app stays usable while nobody answers, and one at a time: asking again replaces it in place): after an install, "Restart N chats?" (Restart sets the shared `herdr-chat.update.restart` to the build: every chat restarts when quiet; Later sets `herdr-chat.update.later`: a bar in each chat, its Restart and `/reload` still work). It is asked once about each chat, whatever the answer: the chats it was put for are kept in the shared `herdr-chat.update.asked` while their hosts run (`update-rule.js`), so a later install (which makes even restarted chats outdated again) asks only about a chat it hasn't asked about, and the others keep their own bars; `new-chat.update-check` and the end of an update started from the question ask regardless. For a release install, once a day (or `new-chat.update-check`), GitHub's latest release (tags `X.Y.Z` only): "X is available" → Update runs `update --version X` in a core terminal, with a PATH holding the node, hc and agents config.json names (a core terminal lacks the login PATH). The update is done when that terminal ends (shared `herdr-chat.update.running`, then `.result`); on success the restart question follows. Settings: `"updates": {"check": false}` turns the lookup off; `feed` points it elsewhere.
- **Shutdown** cuts a client that doesn't close its side within 500 ms, so a restart never waits on a client.

## v3.6: the plan (state, not an item)

### ChatState

```ts
plan: { explanation?: string;
        steps: { text: string; status: "pending" | "in_progress" | "completed" }[] }
    | null;                      // null: no plan (Pi has none)
```

The agent's current plan: Claude Code's task list or TodoWrite, Codex's `update_plan`. The host keeps one per chat (`Timeline.plan`; the timeline reports each change and the next flush sends it). A new plan (a `plan` event) replaces it, whichever tool made it. A plan with no steps clears it. A plan whose steps are all completed stays until the next top-level user message, which clears it. A message the agent rejects or handles without a run puts it back. History rebuilds it as live:
- Claude Code's transcript. A plan made by a subagent's step (the shared task list) is placed in time against the top-level items, so a background agent's change after the next user message comes after it.
- Codex's rollout files (`thread/turns/list` has no item for `update_plan` calls): each call after the user message of its turn it came after, a steer being a second one. A fork's history is its source's rollout up to the fork (`session_meta.history_base`).

A subagent's plan (a `subagent_plan` event, with `parent` and a `key`) is a `plan` item with `parent`, a card in its group, replaced in place per key. One whose subagent card isn't on the timeline (cut from the history) is dropped.

### The marker row

The transcript gets a notice (`source: "plan"`, `level: "info"`) instead of a card, at most one per turn (from one top-level user message to the next):
- `Plan created · N steps` when the plan starts: no plan before, or no step text carried over from the last one.
- `Plan updated · N steps` when steps were added, removed or renamed.
- `Plan cleared` when a plan with no steps ends it.
- A later change in the same turn edits that row to the turn's last plan (`created` wins). A change of status or explanation only makes no row.

The mod shows the plan as a strip above the composer (`2/5`, a progress bar, the step in progress, else the first pending one). A click opens the full list above it, another closes it. All done: `N/N done`.

## v3.7: image sizes (additive)

- Items with saved images carry `imageSizes`: user items next to `imagePaths`, tool items next to `images`. Entry `i` is the pixel size `{w, h}` of path `i` as `image()` draws it, read by the host from the image's header when it saves it (`host/imagesize.ts`: PNG, JPEG, GIF, WebP; a JPEG whose EXIF orientation turns it a quarter, 5–8, has w and h swapped). It is `null` when the header can't be read. Inside the host an item keeps one `{path, size}` list (`imageFiles`); `toWire()` splits it into these arrays.
- The mod draws each thumbnail at that aspect ratio from the first frame (`cards.js` `images()`), within 320 × 320 points and 60 % of the column, never enlarged. A row with images then has its final height when it first appears, so the rows above it never jump. The size also goes to the viewer when a thumbnail is enlarged.
- The composer's images carry theirs too: `clipboard_image` and `attach_image` answer `{path, size}`, the size read from the attachment's bytes. A chip keeps its fixed 64 × 48 box (the composer's height doesn't wait on the host's answer), so its size only goes to the viewer when the chip is enlarged. A message sent with chips gets sizes as any user item does, from the images the host saved for it.
- The mod can't read raster files itself (the manifest grants no `fs.read`). An image without a size (a `null`, or a host older than v3.7) gets a 16:10 box as wide as a thumbnail may be, and the viewer opens it at a 1600 × 1000 guess. SVGs (mermaid blocks) are still sized by the mod, from the file's `viewBox`.

## v3.8: background work (state, additive)

### ChatState

```ts
background: {
  at: number;                    // the host's time when it read this (ms); a client works the elapsed times out from it
  tasks: {
    id: string;                  // the agent's id, or the workflow run's
    kind: "agent" | "workflow";
    name: string;                // an agent's type ("general-purpose"), a run's name
    title: string | null;        // an agent's task (its description); null for a run
    activity: string | null;     // what it does now: an agent's last tool call ("Bash · Run the tests"), a run's agents at work (their labels)
    worktree: string | null;     // the branch of the worktree an agent works in, when it has one of its own
    state: "running" | "done" | "failed" | "stopped";
    startedAt: number; endedAt: number | null;
    done: number | null; failed: number | null; total: number | null;   // a run's agents: answered, failed, started
    tokens: number | null;       // as Claude Code's TUI counts them: each agent's last model call (input + cache + output), summed over a run's agents
  }[];
  shells: number;                // background shells (a Bash call with run_in_background) still running
  monitors: number;              // monitors (Monitor calls) still watching
} | null;                        // null: nothing runs in the background (Pi and Codex: always)
```

What Claude Code's TUI shows in its agents panel under the prompt (`● main`, then `○ <type> <task> · <time> · ↓ <tokens> tokens` per background agent and `○ <name> <bar> <done>/<total> · <time> · ↓ <tokens> tokens` per workflow run; shells and monitors only counted in its footer). The TUI keeps it in memory, so the host reads the same from the session's files (`host/providers/claude/background.ts`), for a chat's own Claude Code and for the terminal view, Code Mode or not, once a second:
- A background agent: `<session>/subagents/agent-<id>.meta.json` with `requestShape: "background"` (its `agentType`, `description`, `worktreeBranch`; `finished: true` once it ended), its transcript beside it (the first record's time is its start, the last call's usage its tokens, the last tool call its activity).
- A workflow run: `<session>/subagents/workflows/<run>/journal.jsonl` (`started` per agent with its id and label, then `result` or `failed`), the agents' transcripts beside it, the script saved as it started (`<session>/workflows/scripts/<name>-<run>.js`: its name and start), and `<session>/workflows/<run>.json` once it ended. Total is the agents started: the TUI also counts those its script queued, which no file names, so its total can be higher for a while.
- Shells and monitors, and every end: the session transcript (a Bash result's `backgroundTaskId`, a Monitor result's `taskId` and `timeoutMs`, a `<task-notification>` with `<task-id>` and `<status>`, a TaskStop result).
- Only work that started after the agent process did counts (background work dies with its process: the terminal view takes the start from Claude Code's registry entry). An ended task stays 8 s, marked `done`, `failed` or `stopped`; one that had ended when the host first looked never shows. Of the files only these fields are read: never a prompt, an answer or a result.

The TUI's agent rows show a summary of what the agent does that a model writes as it works; it is kept in the TUI's memory only, so `activity` is the agent's last tool call instead. The TUI's token count for a run adds what an agent used before a retry, which the files don't keep.

The mod shows it as a strip above the composer (`chrome.js` `backgroundStrip`, words in `background.js`): a heading like the TUI's footer ("3 background tasks · 1 shell"), and while open (a click on the heading folds it) `main` (working or idle) and a row per task. The times move on once a second while something runs.

## v3.8: messages typed while the agent works (Claude Code, no wire change)

Claude Code 2.1.3xx hands a message typed while it works to the agent between two steps as an attachment record (`{"type":"attachment","attachment":{"type":"queued_command","prompt":…,"commandMode":"prompt","origin":{"kind":"human"}}}`), not a user record. History and the terminal view show it as the person's message where it went in (`sessions.ts` `queuedPrompt`); its `@` image mentions show as images, as for any message the terminal view sent. A task's notification (`commandMode: "task-notification"`) and another session's message (`origin.kind: "peer"`) are not messages and don't show. In the terminal view, the TUI's queue (its `queue-operation` records: `enqueue` with what was typed, `remove` as the agent takes it) is the steering lane while it waits (`tui-queue.ts`): what the agent queues by itself there (`<task-notification>`, Code Mode's `<event kind=…>`) never shows.

## v3.9: commands in the background strip, a task's detail, Code Mode's calls (additive)

### ChatState

`background.tasks[].kind` adds `"shell"` and `"monitor"`: a command Claude Code runs, as a row of its own. `name` is the kind, `title` the command (its first line, terminal codes and control characters taken out; null when the host can't read it), `activity` its output's last line. In the terminal view, `shells` and `monitors` count these rows.

Where they come from (`host/providers/claude/shells.ts`, Linux only, the terminal view only: it knows Claude Code's pid): Claude Code runs each command as a child `/bin/bash -c "… eval '<command>' < /dev/null && pwd -P >| …"` whose stdout and stderr go to `<tmp>/claude-<uid>/<project>/<session>/tasks/<task id>.output`. The host lists the pid's children once a second (`/proc/<pid>/task/*/children`), keeps those whose fd 1 is such a file, and reads the command from the `eval` word of their argv and the start from `/proc/<pid>/stat`.
- Which show: in Code Mode (a `repl-mode` record in the transcript, or `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1` in the process's environment) every command that has run 2 s, as the TUI counts each running `$` as a background task; otherwise only those the transcript put in the background (a Bash call with `run_in_background`, a Monitor), as before.
- An ended command stays 4 s: `stopped` when it was stopped from the chat, else its notification's status (`failed` too for a nonzero "(exit code N)"), else `done`.
- Read: the command line and the output's end. Neither is logged; the debug dump counts lines only.

### Ops

```ts
{ op: "background_detail", task: string }  →  { detail: BackgroundDetail | null }   // null: no such task now
{ op: "background_stop",   task: string }  →  { stopped: boolean }                  // false: it had ended, or isn't a command

type BackgroundDetail = {
  id: string; kind: "agent" | "workflow" | "shell" | "monitor"; state: "running" | "done" | "failed" | "stopped";
  title: string | null;          // the whole command (all its lines), an agent's task, a run's name
  output: string | null;         // a command's output: its last 48 KB, terminal codes out, a line's last \r part kept
  cut: boolean;                  // output starts later than the file does
  outputFile: string | null;     // the command's output file (the mod's "Whole output" opens it)
  steps: { kind: "tool" | "text"; text: string }[];   // an agent's last 40 steps: each tool call's title, its words (600 characters at most)
  agents: { label: string; state: string; phase?: string | null; activity?: string | null; startedAt?: number | null }[]; // a run's agents (optional phase, live tool call & start while running)
  stoppable: boolean;            // a running command: Stop sends SIGTERM to its process group (its child is a session leader)
};
```

An older host answers both with "Unknown op"; the mod then says "Restart the chat to see this".

### Items: Code Mode's REPL and Poll

- `tool_call` (the provider event) gains `label?: string`, and a new event `{ type: "tool_label", callId, label }` changes a call's title after it was made. The item's `title` is the label when there is one.
- A REPL call's title is its `description` (else its code's first line, 80 characters at most); its detail is `{ type: "script", code }`, shown as the code with the result ("(dispatched #N)") under it.
- A Poll call's title says what it waits for: "Waiting for #N <the script's description>, …" (the scripts dispatched and not yet ended when it was made), else "Waiting". Ends come as `<event kind="repl-eval" eval="N" status="settled">` in a Poll result, a `poll_events` attachment or a `queue-operation`; history matches them by time, as the "(dispatched #N)" results sit off the transcript's active branch.
- The activity line under the timeline says the running Poll's title, or "Running <description>" for a running REPL call.

Not shown yet: a script's own calls while it runs (Claude Code writes them when it ends), and stopping an agent from the strip.

## v3.10: Claude Code mods drawn in the chat (additive)

A Claude Code mod (a plugin's hooks module) draws a pane beside the chat, a band above the prompt, toasts and a status line. Claude Code hands a drawing to any client that joins its session as a *surface*, over the same stream-json control channel the chat already uses. The host joins as the `vscode` surface and passes the drawings on as plain-data trees; the mod draws them with GPUI and sends back what the person does. Nothing changes for Pi, Codex or a Claude Code from before mods (it answers `ui_attach` "Unsupported": no `modUi`, no change). `HERDR_CHAT_MOD_UI=0` in the host's environment leaves it off.

### Claude Code's side (checked on 2.1.332; marked internal there, so it may change)

Control requests the host sends (`host/providers/claude/modui.ts`), every one with `client_id: "herdr-chat"` and `surface: "vscode"`:

| request | when | answer |
| --- | --- | --- |
| `ui_attach {viewport:{columns,rows,isFullscreen}}` | after `initialize` | `{surfaces}`; an error: no mods here |
| `ui_panes` | after attaching | the roster (below) |
| `ui_render {component, instance_id, props, viewport}` | on every `ui_invalidate`, 16 ms debounced: `AbovePrompt`/`above-prompt`, and `Pane`/`<pane id>` with `props:{placement:"dock"\|"inline"}` | `{tree, hooked}`; `hooked:false`: no mod draws there |
| `ui_press {plugin, handle, key, href?}` | a Button, or a Markdown link a mod answers | `{handled}`; false: the drawing was stale |
| `ui_input {plugin, handle, kind:"change"\|"submit", value, key, component, instance_id}` | an Input's text or Enter | `{handled}` |
| `ui_select {plugin, handle, value, key}` | a Select's pick | `{handled}` |
| `ui_close {id}` / `ui_pane_show {id}` / `ui_pane_focus {id\|null}` | the pane's ×, a tab, focus | `{closed}` / `{shown_id}` / `{focused_id}` |

System records Claude Code pushes: `ui_invalidate` (redraw), `ui_panes` (the roster: `{panes:[{id,title,plugin,close_on_escape?,background_color?,rows?,columns?}], shown_id, focused_id, focus_requested_id}`), `ui_toast {plugin,text}`, `ui_notify {plugin,text}`, `ui_status {plugin,text|null}`, `ui_log {plugin,text}`. The host swallows every other `ui_*` record (`ui_placed`, `ui_scroll`, `ui_focus`, `ui_notify_cancel`). A pane asking for focus (`focus_requested_id`) is answered once with `ui_pane_focus null`: the composer keeps the keyboard.

A tree node is `{type, props?, children?, press?:{plugin,handle}}`, a string is text. Types on this surface: Box, Text, Button, Input, Select, Svg, Link, Code, Markdown, Progress (Claude Code lowers Progress to Boxes for `vscode`). Colors are Claude Code theme keys (`success`, `claude`, `userMessageBackground`…), Ink names or `#hex`. Sizes, gaps and margins are in terminal cells.

### ChatState

```ts
modUi: ModUi | null      // null: nothing drawn (no mods, an old CLI, or every site empty)

type ModUi = {
  band: ModTree | null;                     // every mod's AbovePrompt row, as Claude Code stacked them
  panes: { id: string; title: string; plugin: string; closeOnEscape?: true; rows?: number; columns?: number; background?: string }[];
  shown: string | null;                     // the pane shown (tabs when several)
  focused: string | null;
  bodies: Record<string, ModTree | null>;   // each pane's last drawing
};
type ModTree = string | { type: string; props?: object; children?: ModTree[]; press?: { plugin: string; handle: number };
  lines?: Span[][];                         // Code: its source highlighted (as items' code)
  path?: string;                            // Svg: the file its markup was written to (the markup is dropped)
  size?: { w?: number; h?: number; ratio?: number } };   // Svg: the markup's own width, height, shape
```

The host readies each tree (`host/modui.ts`): `engine` nodes (Claude Code's own drawing) dropped, Code highlighted (200-entry cache), Svg written to `<imageDir>/mod-<sha1>.svg`, a Shader replaced by its Svg child, at most 5000 nodes, depth 64 and 1 MiB of JSON (else one dim line saying so).

A mod's status line is a status with key `mod:<plugin>` (gone when the chat ends); `capabilities.extensionUi` turns true once attached, so the footer shows it. Toasts and notifies are the `toast` record; logs are notices.

### Ops

```ts
{ op: "mod_ui", action: "press",  plugin, handle, key?, href? }                         →  { handled: boolean }
{ op: "mod_ui", action: "input",  plugin, handle, key?, kind: "change"|"submit", value, component, instance }  →  { handled }
{ op: "mod_ui", action: "select", plugin, handle, key?, value }                         →  { handled }
{ op: "mod_ui", action: "close",  pane }                                                →  { closed: boolean }
{ op: "mod_ui", action: "show",   pane }                                                →  { shown: string | null }
{ op: "mod_ui", action: "focus",  pane: string | null }                                 →  { focused: string | null }
{ op: "mod_ui", action: "viewport", band: {columns, rows}, pane: {columns, rows}, docked: boolean }  →  {}
```

A pane is named `pane`, never `id` (the request's own). `handled:false` redraws. Without a surface (another provider, an old CLI, `HERDR_CHAT_MOD_UI=0`) the op fails "Claude Code's mods aren't drawn in this chat".

### The mod (`herdr-app/mods/chat/modui.js`)

- The band sits last in the column above the composer. The shown pane docks at the chat's right (width from its `columns`, 300 px to 45% of the chat) when the chat is 880 px or wider, else sits above the band (height from its `rows`, at most 360 px, scrolling).
- A cell is 7.5 × 18 px for widths and heights; gaps, margins and padding use 6 px a cell (a terminal's blank line is too much room in a window); `xs`…`xl` are 2–16 px.
- Inputs are InputStates made after a state change (`afterState`), never in render; the person's typing stands until the mod draws another value. A Select's pick shows at once.
- The room each site has, in cells, goes back with `viewport` on every resize, for the mods' `e.viewport`.

Not drawn: a Client (a desktop surface module, which needs a web runtime) and Shader programs (their Svg stands in); placed rows in the timeline (`ui_placed`) and the message, tool and spinner rewrites; a mod's theme, sounds and backdrop (Claude Code applies those to the desktop and mobile surfaces only).

## v3.11: pictures in answers (additive)

A line of an answer that holds nothing but pictures, `![words](destination)` one or more (what `agentctl show --inline` prints, one a line), is an `image` block per picture, in place, when the host finds every file the line names (`host/blocks.ts` `pictureLine`, `host/render.ts` `picture`):
- The destination: an absolute path, `~/…`, `file://…`, or a path relative to the chat's folder; `<…>` holds one with spaces; %-escapes are decoded (and the path as written is tried after). No URL of another scheme: the host fetches nothing.
- The file: PNG, JPEG, GIF or WebP (by its extension and its header, which gives `size`) or SVG (an `<svg` in it), at most 32 MiB. The host copies it to `<stateDir>/images/<chat>/picture-<sha1 of path, size, mtime>/<its name>` (the viewer's title is the name), since `image()` draws only files under the app's home and a host on another machine's are mirrored from there (as other images, at most 6 MB). The folder is emptied when the host starts, as for every image of the chat, and the copies are made again from history.
- Anything else stays prose, as the answer wrote it: a picture inside a sentence, an indented code line, one whose file is missing or isn't a picture, the last line of an answer still streaming (it can grow), lines inside fences.

The mod (`rich.js` `picture`) draws the copy at its own size, at most the column's width and 560 px tall, in a rounded border; a click opens the viewer and the words are its tooltip. Another machine's copy on its way here holds its box; one that can't be drawn shows as a link, the destination as written.

## v3.12: quick replies to messages sent while the agent works (Claude Code, additive)

A message the person steers into a Claude Code run gets a short reply within seconds, and the run goes on (`host/quick-reply.ts`). The message goes to the agent first, exactly as before: the reply only tells what is going on, or that the message will be picked up. It is asked for the composer's own messages alone: no follow-up, `/command` or `!command`, no report of another agent, no system note.

```ts
type QuickReply = { state: "asking" | "answered"; text: string; at: number };  // text grows while asking, when the way there streams
queue.steeringReplies?: (QuickReply | null)[];  // aligned with `steering`; absent when no waiting message has one
UserItem.quickReply?: QuickReply;               // once the agent has read the message
```

Who writes it:
- **A chat** whose CLI lists the capability `side_question_message_v1` in its `initialize` answer: the control request `{subtype: "side_question", question, message_uuid}`, beside the turn and from the whole conversation. The CLI drops it (an error) when the turn reads the message first. The agent sees that a reply was given.
- **The terminal view**, and a CLI without the capability: a run of its own, `claude -p` with no tools, settings, MCP servers or session, on a digest of the timeline (the request it began with, the latest steps, what runs now and for how long, the plan; at most 20,000 characters), with the chat's model at low effort. The agent doesn't see this reply, so it may answer the question again itself. It still comes when the agent has read the message.

Rules:
- At most 3 are written at once, each for at most 30 s; a message past that just waits as before.
- One that fails, comes too late or has no answer goes away without a word (the host's log has the reason, never the text).
- A message removed, edited or moved from the queue takes its reply along. The run's end stops replies still being written; those given stay.
- Claude Code keeps them nowhere, so the host does: `<stateDir>/quick-replies/<session>.json`, the latest 40 of a session, dropped 30 days after its last one, put back under their messages when history is loaded.
- `quickReplies: false` in `settings.json` turns them off (read for each message).
