// Stale registry / ephemeral port reuse recovery in herdr-app/mods/chat/connection-logic.js.
// Reproduces the post-restart bug where a dead host's saved wsPort is later assigned by the OS
// to another chat's host (or unrelated server): TCP/WS connect succeeds, hello is rejected or
// ignored, and the chat must fall through to ensureHost() instead of looping on "Reconnecting…".
import { test } from "node:test";
import assert from "node:assert/strict";
import WebSocket, { WebSocketServer } from "ws";
import { startHost, idle } from "./harness.ts";
import {
  registryEndpointKey,
  sameRegistryEndpoint,
  isWelcomeForChat,
  actionAfterUnwelcomed,
  shouldSkipStaleEntry,
  connectOnce,
  // @ts-expect-error plain JS mod helper
} from "../../herdr-app/mods/chat/connection-logic.js";

function makeConn(overrides: Record<string, any> = {}) {
  const logs: string[] = [];
  const statuses: Array<{ status: string; error: string | null }> = [];
  const records: any[] = [];
  const { o: oOverrides, ...restOverrides } = overrides;
  const conn: any = {
    o: {
      chat: "tv-stale",
      attach: "t29g",
      machine: () => null,
      onRecord: (rec: any) => records.push(rec),
      onFlush: () => {},
      log: (m: string) => logs.push(m),
      ...(oOverrides ?? {}),
    },
    status: "connecting",
    error: null,
    link: null,
    pending: new Map(),
    closed: false,
    attempt: 0,
    startedHostAt: 0,
    staleEntryKey: null,
    welcome: null,
    connects: 0,
    autoStart: true,
    startFailed: false,
    set(status: string, error: string | null) {
      this.status = status;
      this.error = error ?? null;
      statuses.push({ status, error: this.error });
    },
    ...restOverrides,
  };
  return { conn, logs, statuses, records };
}

function realWsLink(port: number) {
  return new Promise<any>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
    const queue: Array<string[] | null> = [];
    let waiter: ((v: string[] | null) => void) | null = null;
    let closed = false;
    const push = (val: string[] | null) => {
      if (waiter) {
        const fn = waiter;
        waiter = null;
        fn(val);
      } else {
        queue.push(val);
      }
    };
    ws.on("message", (data) => {
      ws.send(JSON.stringify({ t: "ack" }));
      push(String(data).split("\n"));
    });
    ws.on("close", () => {
      closed = true;
      push(null);
    });
    ws.on("error", (err) => {
      if (ws.readyState === WebSocket.CONNECTING) reject(err);
    });
    ws.once("open", () => {
      resolve({
        kind: "websocket",
        send: (rec: any) =>
          new Promise<void>((res, rej) => ws.send(JSON.stringify(rec), (e) => (e ? rej(e) : res()))),
        next: () => {
          if (queue.length) return Promise.resolve(queue.shift()!);
          if (closed) return Promise.resolve(null);
          return new Promise<string[] | null>((res) => {
            waiter = res;
          });
        },
        close: () => {
          if (closed) return;
          closed = true;
          try {
            ws.terminate();
          } catch {}
          push(null);
        },
      });
    });
  });
}

function nodeAfter(ms: number, fn: () => void) {
  const id = setTimeout(fn, ms);
  return { cancel: () => clearTimeout(id) };
}

test("pure helpers classify endpoints, welcome ownership, and stale skip windows", () => {
  const a = { pid: 100, wsPort: 37717, port: 39449, token: "old" };
  const b = { pid: 100, wsPort: 37717, port: 39449, token: "old" };
  const c = { pid: 200, wsPort: 41234, port: 41235, token: "new" };

  assert.equal(registryEndpointKey(null), null);
  assert.equal(registryEndpointKey({ pid: null, wsPort: 37717, token: "x" }), null);
  assert.equal(sameRegistryEndpoint(a, b), true);
  assert.equal(sameRegistryEndpoint(a, c), false);

  assert.equal(isWelcomeForChat({ t: "welcome", chat: "c1" }, "c1"), true);
  assert.equal(isWelcomeForChat({ t: "welcome" }, "c1"), true);
  assert.equal(isWelcomeForChat({ t: "welcome", chat: "c2" }, "c1"), false);
  assert.equal(isWelcomeForChat({ t: "snapshot", chat: "c1" }, "c1"), false);

  assert.equal(actionAfterUnwelcomed(a, b), "ensureHost");
  assert.equal(actionAfterUnwelcomed(a, null), "ensureHost");
  assert.equal(actionAfterUnwelcomed(a, { pid: null, wsPort: null, port: null, token: "old" }), "ensureHost");
  assert.equal(actionAfterUnwelcomed(a, c), "retry");

  const keyA = registryEndpointKey(a);
  assert.equal(shouldSkipStaleEntry(a, { staleEntryKey: keyA, startedHostAt: 1000, status: "starting", startFailed: false, now: 3000 }), true);
  assert.equal(shouldSkipStaleEntry(a, { staleEntryKey: keyA, startedHostAt: 1000, status: "starting", startFailed: false, now: 10_000 }), false);
  assert.equal(shouldSkipStaleEntry(a, { staleEntryKey: keyA, startedHostAt: 0, status: "stopped", startFailed: false, now: 10_000 }), true);
  assert.equal(shouldSkipStaleEntry(a, { staleEntryKey: keyA, startedHostAt: 0, status: "failed", startFailed: true, now: 10_000 }), true);
  assert.equal(shouldSkipStaleEntry(c, { staleEntryKey: keyA, startedHostAt: 1000, status: "starting", startFailed: false, now: 3000 }), false);
});

test("stale wsPort reused by another live herdr-chat-host triggers ensureHost, skips hammering during startup, then connects to new host", async () => {
  const other = await startHost({ name: "stale-port-other", chat: "tv-other", speed: 4 });
  let replacement: Awaited<ReturnType<typeof startHost>> | null = null;
  try {
    await other.client.waitFor(idle, 10_000, "other host idle");
    const collidingWsPort = other.registry!.wsPort!;
    let registry: any = {
      v: 1,
      chat: "tv-stale",
      pid: 999999,
      port: 39449,
      wsPort: collidingWsPort,
      token: "0".repeat(64),
      provider: "antigravity",
    };

    const { conn, logs, records } = makeConn({ o: { chat: "tv-stale", attach: "t29g" } });
    let openCalls = 0;
    let ensureCalls = 0;
    let nowMs = 10_000;

    const deps = {
      hostSide: async () => null,
      readRegistry: async () => registry,
      open: async (entry: any) => {
        openCalls++;
        return realWsLink(entry.wsPort);
      },
      forget: async () => {},
      ensureHost: async (_cx: any) => {
        ensureCalls++;
        if (ensureCalls === 1) {
          conn.startedHostAt = nowMs;
          conn.set("starting", null);
        }
      },
      after: nodeAfter,
      now: () => nowMs,
    };

    // Attempt 1: dials other host's wsPort, gets closed before welcome, falls through to ensureHost().
    await connectOnce(conn, deps, {});
    assert.equal(openCalls, 1);
    assert.equal(ensureCalls, 1);
    assert.equal(conn.status, "starting");
    assert.equal(conn.staleEntryKey, registryEndpointKey(registry));
    assert.ok(logs.includes("closed before welcome"), `expected closed before welcome log, got ${JSON.stringify(logs)}`);

    // Attempt 2 (200 ms later while new host is starting): skips dialing the colliding port.
    nowMs += 200;
    await connectOnce(conn, deps, {});
    assert.equal(openCalls, 1, "must not keep poking the other chat host's port while replacement starts");
    assert.equal(ensureCalls, 2);
    assert.equal(conn.status, "starting");

    // Replacement host starts and writes fresh registry for tv-stale: attempt 3 connects and welcomes.
    replacement = await startHost({ name: "stale-port-fresh", chat: "tv-stale", speed: 4 });
    await replacement.client.waitFor(idle, 10_000, "replacement host idle");
    registry = replacement.registry!;

    const connected = connectOnce(conn, deps, {});
    const deadline = Date.now() + 5000;
    while (conn.status !== "connected" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(conn.status, "connected");
    assert.equal(conn.staleEntryKey, null);
    assert.equal(conn.welcome?.chat, "tv-stale");
    assert.ok(records.some((r) => r.t === "welcome"));
    conn.closed = true;
    conn.link?.close();
    await connected;
  } finally {
    await replacement?.stop();
    await other.stop();
  }
});

test("silent non-herdr-chat WebSocket server on stale port times out hello and triggers ensureHost", async () => {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((r) => wss.once("listening", () => r()));
  const addr = wss.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  // Accepts connections and ignores all frames forever (never replies, never closes).
  wss.on("connection", () => {});

  try {
    const registry = { pid: 888888, wsPort: port, port: null, token: "stale" };
    const { conn, logs } = makeConn({ o: { chat: "tv-silent" } });
    let ensureCalls = 0;

    await connectOnce(
      conn,
      {
        hostSide: async () => null,
        readRegistry: async () => registry,
        open: (entry: any) => realWsLink(entry.wsPort),
        forget: async () => {},
        ensureHost: async () => {
          ensureCalls++;
          conn.startedHostAt = Date.now();
          conn.set("starting", null);
        },
        after: nodeAfter,
        helloTimeoutMs: 150,
      },
      {},
    );

    assert.equal(ensureCalls, 1);
    assert.equal(conn.status, "starting");
    assert.ok(logs.includes("no welcome within timeout"), `expected timeout log, got ${JSON.stringify(logs)}`);
  } finally {
    await new Promise<void>((r) => wss.close(() => r()));
  }
});

test("welcome carrying another chat id is rejected and triggers ensureHost", async () => {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((r) => wss.once("listening", () => r()));
  const addr = wss.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  wss.on("connection", (ws) => {
    ws.once("message", () => {
      ws.send(JSON.stringify({ t: "welcome", v: 1, chat: "tv-someone-else" }));
    });
  });

  try {
    const registry = { pid: 777777, wsPort: port, port: null, token: "tok" };
    const { conn, logs } = makeConn({ o: { chat: "tv-mine" } });
    let ensureCalls = 0;

    await connectOnce(
      conn,
      {
        hostSide: async () => null,
        readRegistry: async () => registry,
        open: (entry: any) => realWsLink(entry.wsPort),
        forget: async () => {},
        ensureHost: async () => {
          ensureCalls++;
          conn.startedHostAt = Date.now();
          conn.set("starting", null);
        },
        after: nodeAfter,
        helloTimeoutMs: 1000,
      },
      {},
    );

    assert.equal(ensureCalls, 1);
    assert.equal(conn.connects, 0);
    assert.equal(conn.status, "starting");
    assert.ok(logs.some((m) => m.includes("welcome for wrong chat (tv-someone-else)")));
  } finally {
    await new Promise<void>((r) => wss.close(() => r()));
  }
});

test("newer host replacing the registry mid-connect retries without spawning a duplicate host, and remote machines drop stale forwards", async () => {
  const oldEntry = { pid: 101, wsPort: 37717, port: 37718, token: "old-tok" };
  const newEntry = { pid: 202, wsPort: 41111, port: 41112, token: "new-tok" };
  let reads = 0;
  let ensureCalls = 0;
  const forgotten: Array<[string, number]> = [];
  const { conn } = makeConn({ o: { chat: "c-remote", machine: () => "box" } });

  await connectOnce(
    conn,
    {
      hostSide: async () => ({ machine: "box", home: "/home/box/.config/herdr-app" }),
      readRegistry: async () => (++reads === 1 ? oldEntry : newEntry),
      open: async () => ({
        send: async () => {},
        next: async () => null,
        close: () => {},
      }),
      forget: async (machine: string, port: number) => {
        forgotten.push([machine, port]);
      },
      ensureHost: async () => {
        ensureCalls++;
      },
      after: nodeAfter,
    },
    {},
  );

  assert.deepEqual(forgotten, [["box", 37717]]);
  assert.equal(ensureCalls, 0, "must not spawn a second host when registry already rotated to a newer host");
  assert.equal(conn.status, "connecting");
  assert.equal(conn.staleEntryKey, null);
});

test("native chat whose host stopped on a reused port stays stopped without repeatedly dialing the unrelated port", async () => {
  const staleEntry = { pid: 101, wsPort: 37717, port: 37718, token: "old-tok" };
  let openCalls = 0;
  let ensureCalls = 0;
  const { conn } = makeConn({
    o: { chat: "c-native", attach: null },
    connects: 1,
    autoStart: false,
  });

  const deps = {
    hostSide: async () => null,
    readRegistry: async () => staleEntry,
    open: async () => {
      openCalls++;
      return {
        send: async () => {},
        next: async () => null,
        close: () => {},
      };
    },
    forget: async () => {},
    ensureHost: async () => {
      ensureCalls++;
      conn.set("stopped", "The chat's host stopped");
    },
    after: nodeAfter,
  };

  await connectOnce(conn, deps, {});
  assert.equal(openCalls, 1);
  assert.equal(ensureCalls, 1);
  assert.equal(conn.status, "stopped");
  assert.equal(conn.staleEntryKey, registryEndpointKey(staleEntry));

  // Subsequent poll while stopped must not keep dialing the reused port.
  await connectOnce(conn, deps, {});
  assert.equal(openCalls, 1);
  assert.equal(ensureCalls, 2);
  assert.equal(conn.status, "stopped");
});

test("a keepalive skips the chat redraw and mixed batches flush once", async () => {
  let flushes = 0;
  const { conn, records } = makeConn({ o: { onFlush: () => flushes++ } });
  const batches = [["welcome"], ["ping"], ["ping", "ping"], ["ping", "patch", "patch"]];
  await connectOnce(conn, {
    hostSide: () => null,
    readRegistry: () => ({ pid: 1, wsPort: 1234 }),
    open: () => ({
      send() {}, close() {},
      next: () => batches.shift()?.map((t) => JSON.stringify({ t })) ?? null,
    }),
  }, {});
  assert.deepEqual(records.map(r => r.t), ["welcome", "patch", "patch"]);
  assert.equal(flushes, 2);
});
