import { test } from "node:test";
import assert from "node:assert/strict";
import { bindPiSession, isPiTui, piAgentDirOf, piSessionDirOf, piSessionIdOf } from "../../host/providers/pi/bind.ts";
import type { PiBindIO } from "../../host/providers/pi/bind.ts";

function fakeIo(over: Partial<PiBindIO> = {}): PiBindIO {
  return {
    tree: (pid) => [pid],
    argv: () => [],
    cwd: () => "/work/app",
    env: (_pid, name) => (name === "HOME" ? "/home/me" : null),
    startTimeMs: () => 1_700_000_000_000,
    exists: () => false,
    readDir: () => [],
    mtime: () => null,
    readText: () => null,
    ...over,
  };
}

test("isPiTui: identifies interactive pi TUIs and rejects RPC, print, and subcommands", () => {
  assert.equal(isPiTui(["pi"]), true);
  assert.equal(isPiTui(["/usr/sbin/pi", "--model", "inapse-local/qwen4-35b-a3b"]), true);
  assert.equal(isPiTui(["node", "/usr/bin/pi", "--thinking", "high"]), true);
  assert.equal(isPiTui(["pi", "--session", "/tmp/a.jsonl", "--", "hello"]), true);
  assert.equal(isPiTui(["pi", "--mode", "rpc"]), false);
  assert.equal(isPiTui(["pi", "--mode=json", "hello"]), false);
  assert.equal(isPiTui(["pi", "-p", "hello"]), false);
  assert.equal(isPiTui(["pi", "--list-models"]), false);
  assert.equal(isPiTui(["pi", "auth", "status"]), false);
  assert.equal(isPiTui(["pi", "install", "pkg"]), false);
  assert.equal(isPiTui(["ping", "1.1.1.1"]), false);
  assert.equal(isPiTui(["fish"]), false);
});

test("piAgentDirOf & piSessionDirOf honor CLI flags, env, and defaults", () => {
  const io = fakeIo({
    env: (_p, k) => (k === "HOME" ? "/home/me" : k === "PI_CODING_AGENT_DIR" ? "/env/pi" : null),
  });
  assert.equal(piAgentDirOf(10, ["pi"], io), "/env/pi");
  assert.equal(piAgentDirOf(10, ["pi", "--agent-dir", "/custom/agent"], io), "/custom/agent");
  assert.equal(piSessionDirOf(10, ["pi", "--session-dir", "/custom/sessions"], "/work/app", "/env/pi", io), "/custom/sessions");
  assert.equal(piSessionDirOf(10, ["pi"], "/work/app", "/home/me/.pi/agent", fakeIo()), "/home/me/.pi/agent/sessions/--work-app--");
});

test("bindPiSession: prefers herdr-chat.session label, then --session argv, then newest session", () => {
  const s1 = "/home/me/.pi/agent/sessions/--work-app--/2026-12-08T10-00-00Z_11111111-1111-4111-8111-111111111111.jsonl";
  const s2 = "/home/me/.pi/agent/sessions/--work-app--/2026-12-08T10-05-00Z_22222222-2222-4222-8222-222222222222.jsonl";

  // 1. Authoritative terminal label
  const byLabel = bindPiSession(100, "/work/app", s1, fakeIo({
    tree: () => [100, 101],
    argv: (p) => (p === 100 ? ["fish"] : ["/usr/sbin/pi"]),
  }));
  assert.equal(byLabel.path, s1);
  assert.equal(byLabel.id, "11111111-1111-4111-8111-111111111111");
  assert.equal(byLabel.how, "label");

  // 2. --session argv fallback
  const byArgv = bindPiSession(100, "/work/app", null, fakeIo({
    argv: () => ["pi", "--session", s2],
    exists: (p) => p === s2,
  }));
  assert.equal(byArgv.path, s2);
  assert.equal(byArgv.how, "argv");

  // 3. Newest session file created since TUI started
  const byNewest = bindPiSession(100, "/work/app", null, fakeIo({
    argv: () => ["pi"],
    startTimeMs: () => 1_700_000_000_000,
    readDir: () => [
      "2026-12-08T09-00-00Z_00000000-0000-4000-8000-000000000000.jsonl",
      "2026-12-08T10-05-00Z_22222222-2222-4222-8222-222222222222.jsonl",
    ],
    mtime: (p) => (p.includes("22222222") ? 1_700_000_010_000 : 1_699_999_000_000),
  }));
  assert.equal(byNewest.path, s2);
  assert.equal(byNewest.how, "newest");

  // 4. --no-session reports no_session
  const ephemeral = bindPiSession(100, "/work/app", null, fakeIo({ argv: () => ["pi", "--no-session"] }));
  assert.equal(ephemeral.path, null);
  assert.equal(ephemeral.why, "no_session");

  // 5. Shell alone reports not_running
  const gone = bindPiSession(100, "/work/app", s1, fakeIo({ argv: () => ["fish"] }));
  assert.equal(gone.path, null);
  assert.equal(gone.why, "not_running");

  // 6. Session ID fallback from header JSON
  assert.equal(
    piSessionIdOf("/tmp/custom.jsonl", { readText: () => '{"type":"session","id":"sess-abc"}\n' }),
    "sess-abc",
  );
});
