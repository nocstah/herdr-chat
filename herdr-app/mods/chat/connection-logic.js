// Pure connection-handshake and stale-port recovery logic for Connection
// (herdr-app/mods/chat/connection.js). Kept free of GPUI/herdr imports so
// Node unit tests can exercise it directly against live WebSocket servers.

const errMessage = (e) => (e instanceof Error ? e.message : String(e));

/** Maximum wait for `welcome` after a socket opens (matches host HELLO_TIMEOUT_MS). */
export const HELLO_TIMEOUT_MS = 5000;

/**
 * Stable fingerprint of a registry entry's target host endpoint & token,
 * or null when the entry does not name a live host.
 */
export function registryEndpointKey(entry) {
  if (!entry || !(entry.port || entry.wsPort) || !entry.pid) return null;
  return `${entry.pid}:${entry.wsPort ?? ""}:${entry.port ?? ""}:${entry.token ?? ""}`;
}

/** Whether two registry snapshots refer to the exact same host endpoint & token. */
export function sameRegistryEndpoint(a, b) {
  const ka = registryEndpointKey(a);
  return ka !== null && ka === registryEndpointKey(b);
}

/** Whether a `welcome` record matches the expected chat id. */
export function isWelcomeForChat(rec, chat) {
  return Boolean(rec && rec.t === "welcome" && (!rec.chat || rec.chat === chat));
}

/**
 * Decide what to do after a connection closed or timed out before receiving a
 * valid `welcome`:
 * - `"retry"`: a newer host already wrote a different live endpoint to the
 *   registry while we were connecting, so the next loop should dial it without
 *   spawning another host.
 * - `"ensureHost"`: the registry still names the rejected/unresponsive endpoint
 *   (e.g. a dead host's ephemeral port reused by another process) or was cleared,
 *   so `ensureHost()` must decide whether to start a new host, wait, or stop.
 */
export function actionAfterUnwelcomed(triedEntry, latestEntry) {
  const latestKey = registryEndpointKey(latestEntry);
  if (latestKey && !sameRegistryEndpoint(triedEntry, latestEntry)) return "retry";
  return "ensureHost";
}

/**
 * Whether to skip dialing an endpoint we already know rejected/ignored our hello:
 * avoids repeatedly poking another process's reused port while a replacement host
 * is starting up (within the 8 s startup grace window) or while the chat stays
 * stopped/failed waiting for an explicit restart or an externally started host.
 */
export function shouldSkipStaleEntry(entry, { staleEntryKey, startedHostAt, status, startFailed, now = Date.now(), graceMs = 8000 }) {
  const key = registryEndpointKey(entry);
  if (!key || !staleEntryKey || key !== staleEntryKey) return false;
  if (startFailed || status === "stopped") return true;
  return Boolean(startedHostAt) && now - startedHostAt < graceMs;
}

/**
 * One connection attempt and, once welcomed, its entire read loop.
 * Extracted so `Connection.once()` and Node tests execute the exact same state machine.
 */
export async function connectOnce(conn, deps, cx) {
  const machine = conn.o.machine?.() ?? null;
  const side = await deps.hostSide(machine);
  const entry = await deps.readRegistry(conn.o.chat, side);
  const entryKey = registryEndpointKey(entry);
  if (!entryKey) {
    conn.staleEntryKey = null;
    await deps.ensureHost(cx, entry, side);
    return;
  }
  if (shouldSkipStaleEntry(entry, {
    staleEntryKey: conn.staleEntryKey,
    startedHostAt: conn.startedHostAt,
    status: conn.status,
    startFailed: conn.startFailed,
    now: deps.now?.() ?? Date.now(),
  })) {
    await deps.ensureHost(cx, entry, side);
    return;
  }
  let link;
  try {
    link = await deps.open(entry, machine);
  } catch (e) {
    if (machine) conn.o.log?.(`${machine}: ${errMessage(e)}`);
    await deps.ensureHost(cx, entry, side);
    return;
  }
  conn.link = link;
  let welcomed = false;
  let helloDone = false;
  let timedOut = false;
  let badSnapshot = null;
  let loopErr = null;
  const helloTimeoutMs = deps.helloTimeoutMs ?? HELLO_TIMEOUT_MS;
  const helloTimer = deps.after?.(helloTimeoutMs, () => {
    if (helloDone) return;
    timedOut = true;
    conn.o.log?.("no welcome within timeout");
    link.close();
  });
  try {
    await link.send({ t: "hello", v: 1, token: entry.token, client: "mod" });
    for (let texts; (texts = await link.next()) !== null; ) {
      const recs = [];
      badSnapshot = null;
      for (const text of texts) {
        try {
          recs.push(JSON.parse(text));
        } catch (e) {
          const err = errMessage(e);
          conn.o.log?.(`bad record (${err}): ${text.slice(0, 200)}`);
          if (/^\s*\{\s*"t"\s*:\s*"snapshot"\b/.test(text)) badSnapshot = err;
        }
      }
      let wrongChat = false;
      for (const rec of recs) {
        if (rec.t === "welcome") {
          if (!isWelcomeForChat(rec, conn.o.chat)) {
            conn.o.log?.(`welcome for wrong chat (${rec.chat ?? "unknown"})`);
            wrongChat = true;
            break;
          }
          welcomed = true;
          helloDone = true;
          try { helloTimer?.cancel?.(); } catch {}
          conn.staleEntryKey = null;
          conn.welcome = rec;
          conn.connects++;
          // The terminal view's host runs no agent (the TUI is the agent): gone, it just starts again.
          if (!conn.o.attach) conn.autoStart = false;
          conn.set("connected", null, cx);
        } else if (rec.t === "snapshot") {
          conn.attempt = 0;
        } else if (rec.t === "res") {
          const p = conn.pending.get(rec.id);
          if (p) {
            conn.pending.delete(rec.id);
            if (rec.ok) p.resolve(rec.data ?? {});
            else p.reject(new Error(rec.error ?? "failed"));
          }
        }
        if (welcomed && rec.t !== "ping") conn.o.onRecord(rec, cx); // ping: the host's keepalive
      }
      if (wrongChat) break;
      if (recs.length) conn.o.onFlush?.(cx);
      if (badSnapshot) {
        conn.set("reconnecting", `snapshot failed: ${badSnapshot}`, cx);
        break;
      }
    }
    if (!welcomed && !timedOut) {
      // A wrong token (another process reused a dead host's port, or a newer host wrote the registry) closes without a reply.
      conn.o.log?.("closed before welcome");
    }
  } catch (e) {
    loopErr = e;
  } finally {
    helloDone = true;
    try { helloTimer?.cancel?.(); } catch {}
    conn.link = null;
    link.close();
  }
  if (conn.closed) return;
  if (welcomed) {
    if (loopErr) throw loopErr;
    if (!badSnapshot) conn.set("reconnecting", null, cx);
    return;
  }
  if (loopErr) conn.o.log?.(`before welcome: ${errMessage(loopErr)}`);
  if (machine && entry.wsPort) await deps.forget(machine, entry.wsPort);
  const latest = await deps.readRegistry(conn.o.chat, side);
  if (actionAfterUnwelcomed(entry, latest) === "retry") {
    conn.staleEntryKey = null;
    conn.set(conn.connects ? "reconnecting" : "connecting", null, cx);
    return;
  }
  const prevStarted = conn.startedHostAt;
  await deps.ensureHost(cx, latest ?? entry, side);
  if (conn.startedHostAt !== prevStarted || conn.status === "stopped" || conn.startFailed) {
    conn.staleEntryKey = entryKey;
  } else {
    conn.staleEntryKey = null;
  }
}
