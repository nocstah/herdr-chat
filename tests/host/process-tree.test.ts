// The process tree the terminal views look for their agent in (providers/tui.ts processTree), several times on every
// session check: read from /proc where it lists children, from pgrep elsewhere (macOS). The made-up /proc folders
// hold what a live tree can't be made to do on cue; the real processes are this test's own.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { tmpdir } from "node:os";
import { processStart, processTree } from "../../host/providers/tui.ts";

const LISTED = existsSync("/proc/thread-self/children");

function folder(t: TestContext): string {
  const d = mkdtempSync(join(tmpdir(), "herdr-chat-tree-"));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

/** A /proc with these processes: pid → thread → its children (null: the thread ended before its list was read). */
function fakeProc(t: TestContext, procs: Record<number, Record<number, number[] | null>>): string {
  const d = folder(t);
  mkdirSync(join(d, "thread-self"));
  writeFileSync(join(d, "thread-self", "children"), "");
  for (const [pid, threads] of Object.entries(procs)) {
    for (const [tid, kids] of Object.entries(threads)) {
      mkdirSync(join(d, pid, "task", tid), { recursive: true });
      if (kids) writeFileSync(join(d, pid, "task", tid, "children"), kids.map((k) => `${k} `).join(""));
    }
  }
  return d;
}

/** Puts a `pgrep` first in PATH that notes each call, then answers with `script`; returns the calls so far. */
function fakePgrep(t: TestContext, script: string): () => string[] {
  const d = folder(t);
  const log = join(d, "calls");
  writeFileSync(join(d, "pgrep"), `#!/bin/sh\necho "$*" >> '${log}'\n${script}\n`);
  chmodSync(join(d, "pgrep"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${d}${delimiter}${path}`;
  t.after(() => { process.env.PATH = path; });
  return () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
}

/** Starts a process that prints `count` pids, and resolves with them. */
async function started(t: TestContext, cmd: string, args: string[], count: number): Promise<{ child: ChildProcess; pids: number[] }> {
  const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "inherit"] });
  let pids: number[] = [];
  t.after(() => {
    for (const p of [...pids, child.pid!]) if (p > 1) try { process.kill(p, "SIGKILL"); } catch {} // 0 is this test's own group
  });
  let text = "";
  for await (const chunk of child.stdout!) {
    text += chunk;
    pids = text.split("\n").slice(0, -1).map(Number);
    if (pids.length >= count) return { child, pids };
  }
  throw new Error(`it ended after: ${text}`);
}

test("processTree: children of children, from every thread, each process's by pid; nothing started where /proc lists them", (t) => {
  const calls = fakePgrep(t, "exit 1");
  const proc = fakeProc(t, {
    100: { 100: [300], 140: [], 141: [200, 250] }, // two of them started by another thread
    200: { 200: [400] },
    250: { 250: [] },
    300: { 300: [] },
    400: { 400: [], 401: [500] },
    500: { 500: [] },
    900: { 900: [901] }, // someone else's
  });
  assert.deepEqual(processTree(100, proc), [100, 200, 250, 300, 400, 500]);
  assert.deepEqual(calls(), []);
});

test("processTree: a process or a thread that ends mid-walk leaves the rest", (t) => {
  const proc = fakeProc(t, {
    100: { 100: [200, 300], 150: null }, // thread 150 ended after the threads were listed
    300: { 300: [400] }, // 200 ended before its turn
    400: {},
  });
  assert.deepEqual(processTree(100, proc), [100, 200, 300, 400]);
  assert.deepEqual(processTree(777, proc), [777]); // ended before the walk
});

test("processTree: no further down once it has 64 processes", (t) => {
  const chain: Record<number, Record<number, number[]>> = {};
  for (let p = 1000; p < 1100; p++) chain[p] = { [p]: [p + 1] };
  assert.deepEqual(processTree(1000, fakeProc(t, chain)), Array.from({ length: 64 }, (_, i) => 1000 + i));
});

test("processTree: pgrep where /proc doesn't list children", (t) => {
  const calls = fakePgrep(t, 'case "$2" in 100) echo 200; echo 300;; 200) echo 400;; *) exit 1;; esac');
  assert.deepEqual(processTree(100, join(folder(t), "none")), [100, 200, 300, 400]);
  assert.deepEqual(calls(), ["-P 100", "-P 200", "-P 300", "-P 400"]);
});

test("processTree: a live tree, the same from /proc and from pgrep", async (t) => {
  // sh → sh → sleep; each says its pid, the sleep's by its parent.
  const { child, pids } = await started(t, "sh", ["-c", "sh -c 'echo $$; sleep 60 & echo $!; wait' & wait"], 2);
  const want = [child.pid!, ...pids];
  assert.deepEqual(processTree(child.pid!), want);
  assert.deepEqual(processTree(child.pid!, "/nonexistent"), want);
});

test("processTree: a live child started by a thread that isn't the main one", { skip: !LISTED && "no child lists in /proc here" }, async (t) => {
  const inWorker = 'const c = require("node:child_process").spawn("sleep", ["60"], { stdio: "ignore" }); require("node:worker_threads").parentPort.postMessage(c.pid)';
  const main = `new (require("node:worker_threads").Worker)(${JSON.stringify(inWorker)}, { eval: true }).on("message", (p) => console.log(p)); setInterval(() => {}, 1000)`;
  const { child, pids } = await started(t, process.execPath, ["-e", main], 1);
  assert.equal(readFileSync(`/proc/${child.pid}/task/${child.pid}/children`, "utf8").trim(), "", "the main thread has none of its own");
  assert.deepEqual(processTree(child.pid!), [child.pid!, pids[0]!]);
});

test("processStart: when a process started, to the second or two; null once it's gone", async (t) => {
  const before = Date.now();
  const { child } = await started(t, "sh", ["-c", "echo $$; exec sleep 60"], 1);
  const at = processStart(child.pid!);
  assert.ok(at !== null && Math.abs(at - before) < 2500, `${at} against ${before}`);
  const ended = new Promise((r) => child.once("exit", r));
  child.kill("SIGKILL");
  await ended;
  assert.equal(processStart(child.pid!), null);
});
