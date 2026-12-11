// Session short-code interlinks in Chat View (herdr-app/mods/chat/session-links.js):
// verified live/cached terminal short codes (`t242`, `omac/t12`) become readable clickable
// links (`herdr-session:<encoded>`) while code fences, URLs, paths, commands and English
// words stay untouched.
import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error plain JS mod file
import { buildChatSessionIndex, linkSessions, resolveSessionTarget, sessionHref, sessionLink } from "../../herdr-app/mods/chat/session-links.js";
// @ts-expect-error plain JS mod file
import { fileLink, linkPaths } from "../../herdr-app/mods/chat/paths.js";

const SPACES = [
  {
    id: "sp-hf",
    name: "hyprflip",
    active: true,
    machine: null,
    tabs: [
      { id: "tb-cur", index: 1, name: "Recap session links", named: true, active: true },
      { id: "tb-demo", index: 2, name: "Hyprland demo · +2", named: true, active: false },
    ],
  },
  {
    id: "sp-site",
    name: "inapse-site",
    active: false,
    machine: null,
    tabs: [
      { id: "tb-pages", index: 1, name: "Hyprflip [site] pages", named: true, active: true },
      { id: "tb-dev", index: 2, name: "dev server", named: true, active: false },
    ],
  },
  {
    id: "omac/sp-api",
    name: "api",
    active: false,
    machine: "omac",
    tabs: [
      { id: "omac/tb-auth", index: 1, name: "OAuth callback", named: true, active: true },
    ],
  },
];

const AGENTS = [
  { address: "t25z", space: "sp-hf", space_name: "hyprflip", tab: "tb-cur", tab_name: "Recap session links", pane: "p-cur", status: "working", program: { key: "agy", name: "Antigravity" }, title: "" },
  { address: "t25s", space: "sp-hf", space_name: "hyprflip", tab: "tb-demo", tab_name: "Hyprland demo · +2", pane: "p-demo", status: "done", program: { key: "claude", name: "Claude Code" }, title: "" },
  { address: "t242", space: "sp-site", space_name: "inapse-site", tab: "tb-pages", tab_name: "Hyprflip [site] pages", pane: "p-pages", status: "idle", program: { key: "claude", name: "Claude Code" }, title: "" },
  { address: "omac/t12", space: "omac/sp-api", space_name: "api", tab: "omac/tb-auth", tab_name: "OAuth callback", pane: "omac/p-auth", status: "idle", program: { key: "codex", name: "Codex" }, title: "" },
];

const PANES = [
  { pane: "p-cur", tab: "tb-cur", terminal: "t25z", cwd: "/code/hyprflip" },
  { pane: "p-demo", tab: "tb-demo", terminal: "t25s", cwd: "/code/hyprflip" },
  { pane: "p-pages", tab: "tb-pages", terminal: "t242", cwd: "/code/inapse-site" },
  { pane: "p-pages-chat", tab: "tb-pages", terminal: null, mod: "chat" },
  { pane: "p-dev", tab: "tb-dev", terminal: "t1n9", cwd: "/code/inapse-site" },
  { pane: "omac/p-auth", tab: "omac/tb-auth", terminal: "omac/t12", cwd: "/srv/api" },
];

const TERMINALS = [
  { address: "t260", state: "live", labels: { "herdr-chat.role": "host", "herdr-chat.chat": "tv-1" }, name: null },
  { address: "t1n9", state: "live", labels: {}, name: null, status: null },
  { address: "t21q", state: "live", parent: "t25s", labels: {}, name: "hyprflip-preview", status: null },
];

test("sessionLink parses herdr-session: and herdr://session/ URLs and stays distinct from fileLink", () => {
  assert.deepEqual(sessionLink(sessionHref("t242")), { address: "t242" });
  assert.deepEqual(sessionLink(sessionHref("omac/t12")), { address: "omac/t12" });
  assert.deepEqual(sessionLink("herdr://session/t242"), { address: "t242" });
  assert.deepEqual(sessionLink("herdr://session/omac/t12"), { address: "omac/t12" });
  assert.equal(sessionLink("herdr-session:to"), null);
  assert.equal(sessionLink("https://example.com/t242"), null);
  assert.equal(sessionLink("herdr-chat-file:src%2Ft242.ts"), null);
  assert.equal(fileLink(sessionHref("t242")), null);
});

test("linkSessions turns verified bare and backticked short codes into clickable human-readable links", () => {
  const cache = new Map();
  const idx = buildChatSessionIndex({
    agents: AGENTS, terminals: TERMINALS, spaces: SPACES, panes: PANES,
    currentSpace: "sp-hf", currentAddress: "t25z", cache,
  });

  // Cross-space (brackets in tab name sanitized), same-space, remote, and self reference
  assert.equal(
    linkSessions("Sent assets to `t242`, synced t25s and omac/t12, and returned to `t25z`.", idx.resolve),
    `Sent assets to [↗ inapse-site · Hyprflip (site) pages (t242)](${sessionHref("t242")}), synced [↗ Hyprland demo (t25s)](${sessionHref("t25s")}) and [↗ omac · api · OAuth callback (t12)](${sessionHref("omac/t12")}), and returned to \`Recap session links (this session)\`.`,
  );

  // Anti-duplication when the name was already written immediately before the code
  assert.equal(
    linkSessions("Checked Hyprland demo (`t25s`) first.", idx.resolve),
    `Checked Hyprland demo ([↗ t25s](${sessionHref("t25s")})) first.`,
  );

  // Skips hidden herdr-chat host terminals, unknown codes, code fences, commands, paths, URLs, and existing links
  const protectedMd = [
    "```sh",
    "hc send t242 'hello'",
    "```",
    "    t242 indented",
    "Run `hc send t242 \"hi\"`, skip `t260`, `t999`, src/t242.ts, t242.ts, https://x.dev/t242, and [keep](https://x.dev/t242).",
  ].join("\n");
  assert.equal(linkSessions(linkPaths(protectedMd), idx.resolve), linkPaths(protectedMd));

  // Closed session falls back to readable non-clickable label from cache
  const afterClose = buildChatSessionIndex({
    agents: AGENTS.filter((a) => a.address !== "t242"),
    terminals: TERMINALS, spaces: SPACES, panes: PANES,
    currentSpace: "sp-hf", currentAddress: "t25z", cache,
  });
  assert.equal(
    linkSessions("Earlier `t242` finished.", afterClose.resolve),
    "Earlier `inapse-site · Hyprflip (site) pages (closed)` finished.",
  );
  assert.notEqual(idx.signatureFor("See t242"), afterClose.signatureFor("See t242"));
  assert.equal(idx.signatureFor("No session references here."), "");
});

test("resolveSessionTarget handles Chat face, Terminal face, paneless sub-agents, and closed sessions", () => {
  const chatPlan = resolveSessionTarget("t242", {
    agents: AGENTS, terminals: TERMINALS, spaces: SPACES, panes: PANES,
    chatPanes: { "p-pages-chat": "t242" },
    chatFaces: { t242: { face: "chat" } },
  });
  assert.equal(chatPlan.ok, true);
  if (chatPlan.ok) {
    assert.deepEqual(chatPlan.commands, [
      ["space.select", { id: "sp-site" }],
      ["pane.focus", { pane: "p-pages-chat" }],
    ]);
  }

  const termPlan = resolveSessionTarget("t242", {
    agents: AGENTS, terminals: TERMINALS, spaces: SPACES, panes: PANES,
    chatPanes: { "p-pages-chat": "t242" },
    chatFaces: { t242: { face: "terminal" } },
  });
  assert.equal(termPlan.ok, true);
  if (termPlan.ok) {
    assert.deepEqual(termPlan.commands, [
      ["space.select", { id: "sp-site" }],
      ["pane.focus", { pane: "p-pages" }],
    ]);
  }

  const peekPlan = resolveSessionTarget("t21q", {
    agents: AGENTS, terminals: TERMINALS, spaces: SPACES, panes: PANES,
  });
  assert.equal(peekPlan.ok, true);
  if (peekPlan.ok) {
    assert.deepEqual(peekPlan.commands, [["terminal.peek", { terminal: "t21q" }]]);
  }

  const missing = resolveSessionTarget("t999", {
    agents: AGENTS, terminals: TERMINALS, spaces: SPACES, panes: PANES,
  });
  assert.equal(missing.ok, false);
});
