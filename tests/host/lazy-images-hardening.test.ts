// Deep-hardening tests for multi-hundred-MiB JSONL transcripts, chunked streaming,
// tail cursor caching & inode replacement, oversized chain stubs, atomic Pi forks,
// persistent LRU image cache security & rehydration, legacy vs lazy negotiation,
// Timeline output budgets, MediaTracker index hygiene, and data-loss prevention.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync, crc32 } from "node:zlib";
import { createTailCursor, readJsonlFrom, readLineSlice, TailGuard } from "../../host/jsonl.ts";
import { base64DecodedBytes, imageSizeFromBase64 } from "../../host/imagesize.ts";
import { ImageCache, isLazyImageRef, makeFileLazyImage, makeJsonlLazyImage } from "../../host/image-cache.ts";
import { readClaudeTranscriptFrom, readTranscript } from "../../host/providers/claude/sessions.ts";
import { historyEvents, historyOf } from "../../host/providers/claude/history.ts";
import { clonePiSessionForFork, readPiEntriesFrom } from "../../host/providers/pi/sessions.ts";
import { activeBranchEntries } from "../../host/providers/pi/items.ts";
import { rolloutPlans } from "../../host/providers/codex/rollout.ts";
import { extractAgyMedia } from "../../host/providers/antigravity/items.ts";
import { createLazyImage, isLazyImage } from "../../host/providers/types.ts";
import { MediaTracker, MAX_MEDIA_ITEMS } from "../../host/media.ts";
import { Timeline, LIMITS, type ToolItem } from "../../host/timeline.ts";
import { Chat } from "../../host/chat.ts";
import { ChatServer } from "../../host/server.ts";
import { Attachments } from "../../host/attachments.ts";
import { NO_TOOLS } from "../../host/tools.ts";
import { createConnection } from "node:net";
import type { ProviderAdapter, NormalizedEvent, StartInfo, AdapterHost, Capabilities } from "../../host/providers/types.ts";

function makePng(w: number, h: number, seed = 1): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 0;
  const rows = Buffer.alloc((w + 1) * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) rows[y * (w + 1) + 1 + x] = (x * 13 + y * 7 + seed * 31) & 0xff;
  }
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function makeFakeAdapter(historyProvider: () => NormalizedEvent[]): ProviderAdapter {
  const caps: Capabilities = {
    steer: false, followUp: false, thinkingLevels: [], permissions: false, permissionModes: [],
    extensionUi: false, compact: false, compactInstructions: false, rename: false, fork: false,
    images: true, cost: false, tui: false,
  };
  return {
    id: "claude",
    name: "Claude Code",
    tools: NO_TOOLS,
    capabilities: caps,
    sessions: { kind: "files", files: () => [], describe: () => null },
    get alive() { return true; },
    async start(_s: string | null, _h: AdapterHost): Promise<StartInfo> { return { streaming: false, hasHistory: true }; },
    async history() { return historyProvider(); },
    async prompt() { return { disposition: "started" }; },
    async clearQueue() { return []; },
    abort() {},
    answer() {},
    async dispose() {},
    kill() {},
    async listModels() { return []; },
    async commands() { return []; },
    async usage() { return { contextTokens: null, contextWindow: null, percent: null, cost: null }; },
    tuiCommand() { return []; },
    async setModel() {},
    async setThinking() {},
    async setPermissionMode() {},
    async compact() {},
    async newSession() {},
    async switchSession() {},
    async setName() {},
  };
}

test("isLazyImage rejects primitives, null, and unbranded parsed JSON objects", () => {
  assert.equal(isLazyImage(null), false);
  assert.equal(isLazyImage(undefined), false);
  assert.equal(isLazyImage("lazy"), false);
  assert.equal(isLazyImage(42), false);
  assert.equal(isLazyImage({ lazy: true, key: "abc", mimeType: "image/png" }), false);
  assert.equal(isLazyImage(JSON.parse('{"lazy":true,"key":"abc","mimeType":"image/png"}')), false);
  const real = createLazyImage({
    key: "0123456789abcdef",
    mimeType: "image/png",
    size: { w: 1, h: 1 },
    bytes: 10,
    load: () => Buffer.alloc(0),
  });
  assert.equal(isLazyImage(real), true);
});

test("readJsonlFrom streams multi-chunk files, caches partial tails, detects inode replacement, and tracks exact byte slices", () => {
  const dir = mkdtempSync(join(tmpdir(), "herdr-jsonl-"));
  try {
    const file = join(dir, "big.jsonl");
    const sub = join(dir, "sub.jsonl");
    writeFileSync(sub, '{"sub":1}\n{"sub":2}\n');

    const pad600k = "x".repeat(600_000);
    const lines = [
      JSON.stringify({ type: "api-request-blob", payload: pad600k }),
      JSON.stringify({ type: "keep", n: 1, pad: pad600k }),
      JSON.stringify({ type: "keep", n: 2, pad: pad600k }),
      JSON.stringify({ type: "huge", blob: "z".repeat(250_000) }),
      JSON.stringify({ type: "keep", n: 3, ok: true }),
    ];
    writeFileSync(file, `${lines[0]}\n${lines[1]}\r\n${lines[2]}\n${lines[3]}\n${lines[4]}\n{"partial":`);

    const got: Array<{ n: number; start: number; end: number; line: string }> = [];
    const oversized: number[] = [];
    let subCount = 0;
    const cursor = createTailCursor();

    const res = readJsonlFrom(
      file,
      {
        from: 0,
        completeOnly: true,
        maxLineBytes: 700_000,
        cursor,
        skipHead: (h) => h.startsWith('{"type":"api-request-blob"'),
        onOversized: ({ bytes }) => oversized.push(bytes),
      },
      ({ line, start, end }) => {
        const obj = JSON.parse(line);
        if (obj.type === "keep") {
          got.push({ n: obj.n, start, end, line });
          if (obj.n === 1) {
            readJsonlFrom(sub, { from: 0, completeOnly: false }, () => { subCount++; });
          }
        }
      },
    );

    assert.equal(res.skipped, 1);
    assert.equal(res.oversized, 0);
    assert.equal(subCount, 2);
    assert.deepEqual(got.map((g) => g.n), [1, 2, 3]);
    for (const g of got) {
      assert.equal(readLineSlice(file, g.start, g.end), g.line);
    }

    // Cursor recorded the unfinished trailing partial line; re-polling unchanged file returns immediately.
    assert.equal(cursor.partialFrom, res.next);
    assert.equal(cursor.scannedTo, res.size);
    const repoll = readJsonlFrom(file, { from: res.next, completeOnly: true, cursor }, () => {
      assert.fail("should not emit incomplete partial line");
    });
    assert.equal(repoll.next, res.next);
    assert.equal(repoll.lines, 0);

    // Completing the trailing line yields it once and clears partialFrom.
    writeFileSync(file, `${readFileSync(file, "utf8")}true}\n`);
    const completed: any[] = [];
    const doneRes = readJsonlFrom(file, { from: res.next, completeOnly: true, cursor }, ({ line }) => {
      completed.push(JSON.parse(line));
    });
    assert.deepEqual(completed, [{ partial: true }]);
    assert.equal(cursor.partialFrom, -1);

    // Atomic file replacement (new inode, larger size than `doneRes.next`) is detected as truncation!
    const replacement = join(dir, "replacement.jsonl");
    writeFileSync(replacement, `${"{\"r\":1}\n".repeat(400_000)}`);
    renameSync(replacement, file);
    const swapped = readJsonlFrom(file, { from: doneRes.next, completeOnly: true, cursor }, () => {});
    assert.equal(swapped.truncated, true, "inode swap detected as truncation even when new file is larger");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TailGuard backs off on repeated errors, suppresses duplicate log spam, and recovers", () => {
  const logs: string[] = [];
  const guard = new TailGuard((m) => logs.push(m));
  let calls = 0;

  guard.run(() => {
    calls++;
    throw new Error("boom");
  });
  assert.equal(calls, 1);
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /backing off 500 ms\): boom/);

  guard.run(() => { calls++; });
  assert.equal(calls, 1);

  guard.reset();
  guard.run(() => { calls++; });
  assert.equal(calls, 2);
});

test("imageSizeFromBase64 and base64DecodedBytes handle headers and embedded whitespace accurately", () => {
  const buf = makePng(320, 180, 5);
  const b64 = buf.toString("base64");
  const wrapped = b64.replace(/(.{16})/g, "$1\r\n");
  assert.deepEqual(imageSizeFromBase64(b64, "image/png"), { w: 320, h: 180 });
  assert.deepEqual(imageSizeFromBase64(wrapped, "image/png"), { w: 320, h: 180 });
  assert.equal(base64DecodedBytes(b64), buf.length);
  assert.equal(base64DecodedBytes(wrapped), buf.length);
});

test("ImageCache rejects symlinked cache root, preserves unrelated files during prune, repairs corrupt/0-byte entries, rejects symlink targets, and enforces maxFiles=1 on write", async () => {
  const dir = mkdtempSync(join(tmpdir(), "herdr-imgcache-sec-"));
  try {
    const png1 = makePng(48, 32, 1);
    const png2 = makePng(64, 40, 2);
    const makeLazy = (label: string, bytes: Buffer) =>
      createLazyImage({
        key: createHash("sha1").update(label).digest("hex"),
        mimeType: "image/png",
        size: { w: 48, h: 32 },
        bytes: bytes.length,
        load: () => bytes,
      });

    // 1. Symlinked cache root pointing to an unrelated directory with notes.txt must be completely rejected.
    const victimDir = join(dir, "victim");
    mkdirSync(victimDir, { recursive: true });
    const notes = join(victimDir, "notes.txt");
    writeFileSync(notes, "important user notes");
    const symlinkCacheDir = join(dir, "symlink-cache");
    symlinkSync(victimDir, symlinkCacheDir);

    const symCache = new ImageCache({ dir: symlinkCacheDir, generateThumbs: false, maxFiles: 1, maxAgeMs: 1 });
    assert.equal(symCache.materializeSync(makeLazy("sym1", png1)), null, "refuses to write through symlinked cache root");
    assert.equal(symCache.prune({ force: true }), 0, "refuses to prune symlinked cache root");
    assert.equal(readFileSync(notes, "utf8"), "important user notes", "victim notes.txt untouched");
    symCache.dispose();

    // 2. Real cache directory containing unrelated notes.txt: prune must ONLY delete managed cache names.
    const realCacheDir = join(dir, "real-cache");
    mkdirSync(realCacheDir, { recursive: true });
    const keepNotes = join(realCacheDir, "notes.txt");
    writeFileSync(keepNotes, "do not delete me");
    const oldTime = new Date(Date.now() - 30 * 24 * 3600_000);
    utimesSync(keepNotes, oldTime, oldTime);

    const cache = new ImageCache({ dir: realCacheDir, generateThumbs: false, maxFiles: 1, maxBytes: 1024 * 1024 });
    // 6 consecutive writes with maxFiles=1 must never retain >1 managed file on disk!
    for (let i = 0; i < 6; i++) {
      const m = cache.materializeSync(makeLazy(`burst-${i}`, makePng(40, 30, i + 10)));
      assert.ok(m);
      assert.equal(existsSync(m.path), true);
    }
    const managedAfterBurst = readdirSync(realCacheDir).filter((n) => n !== "notes.txt");
    assert.equal(managedAfterBurst.length, 1, "maxFiles=1 enforced immediately on write");
    assert.equal(readFileSync(keepNotes, "utf8"), "do not delete me", "unrelated notes.txt never pruned");

    // 3. Corrupt regular file & zero-byte file at managed key path are rejected by peek() and repaired by materializeSync().
    const repairLazy = makeLazy("repair-me", png2);
    const repairKey = repairLazy.key.slice(0, 32);
    const repairPath = join(realCacheDir, `${repairKey}.png`);
    writeFileSync(repairPath, Buffer.alloc(0));
    assert.equal(cache.peek(repairLazy.key, "image/png"), null, "0-byte file rejected by peek()");
    const repaired = cache.materializeSync(repairLazy);
    assert.ok(repaired);
    assert.deepEqual(readFileSync(repaired.path), png2, "0-byte file atomically repaired");

    writeFileSync(repairPath, Buffer.from("NOT_A_VALID_PNG_HEADER"));
    assert.equal(cache.peek(repairLazy.key, "image/png"), null, "corrupt file rejected by peek()");
    const repaired2 = cache.materializeSync(repairLazy);
    assert.ok(repaired2);
    assert.deepEqual(readFileSync(repaired2.path), png2, "corrupt file atomically repaired");

    // 4. Static symlink planted at target cache path or thumb path is rejected and target mtime is NOT touched.
    const outsideTarget = join(dir, "outside.png");
    writeFileSync(outsideTarget, png1);
    const pastTime = new Date(Date.now() - 3_600_000);
    utimesSync(outsideTarget, pastTime, pastTime);
    const beforeMtime = lstatSync(outsideTarget).mtimeMs;

    const symEntryLazy = makeLazy("symlink-entry", png1);
    const symEntryKey = symEntryLazy.key.slice(0, 32);
    symlinkSync(outsideTarget, join(realCacheDir, `${symEntryKey}.png`));
    symlinkSync(outsideTarget, join(realCacheDir, `${symEntryKey}.thumb.png`));

    assert.equal(cache.peek(symEntryLazy.key, "image/png"), null, "symlink entry rejected");
    assert.equal(cache.materializeSync(symEntryLazy), null, "refuses to overwrite/follow symlink entry");
    assert.equal(lstatSync(outsideTarget).mtimeMs, beforeMtime, "outside symlink target never touched");
    cache.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Oversized middle record preserves Claude uuid/parentUuid chain and Pi id/parentId tree chain", () => {
  const dir = mkdtempSync(join(tmpdir(), "herdr-chain-stub-"));
  try {
    // Claude transcript with an oversized middle record (> maxLineBytes = 8192).
    const claudeFile = join(dir, "claude.jsonl");
    const cLines = [
      JSON.stringify({ uuid: "u-1", parentUuid: null, isSidechain: false, type: "user", timestamp: "2026-12-23T10:00:00Z", message: { role: "user", content: "before oversized" } }),
      JSON.stringify({ uuid: "u-mid", parentUuid: "u-1", isSidechain: false, type: "user", timestamp: "2026-12-23T10:00:01Z", message: { role: "user", content: "B".repeat(16_384) } }),
      JSON.stringify({ uuid: "a-2", parentUuid: "u-mid", isSidechain: false, type: "assistant", timestamp: "2026-12-23T10:00:02Z", message: { id: "m-2", model: "claude-opus-5-6", stop_reason: "end_turn", content: [{ type: "text", text: "after oversized" }] } }),
    ];
    writeFileSync(claudeFile, cLines.join("\n") + "\n");

    const cRes = readClaudeTranscriptFrom(claudeFile, { from: 0, completeOnly: true, maxLineBytes: 8192 });
    assert.equal(cRes.oversized, 1);
    const cEvs = historyOf(cRes.records, claudeFile);
    assert.ok(cEvs.some((e) => e.type === "user_message" && e.text.includes("before oversized")), "message before oversized stays visible");
    assert.ok(cEvs.some((e) => e.type === "assistant_end" && e.content.some((b) => b?.type === "text" && b.text.includes("after oversized"))), "message after oversized stays visible");

    // Pi transcript with an oversized middle tree entry (> maxLineBytes = 8192).
    const piFile = join(dir, "pi.jsonl");
    const pLines = [
      JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "2026-12-23T10:00:00Z", cwd: dir }),
      JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "2026-12-23T10:00:01Z", message: { role: "user", content: "pi before" } }),
      JSON.stringify({ type: "message", id: "e2", parentId: "e1", timestamp: "2026-12-23T10:00:02Z", message: { role: "assistant", content: "X".repeat(16_384) } }),
      JSON.stringify({ type: "message", id: "e3", parentId: "e2", timestamp: "2026-12-23T10:00:03Z", message: { role: "user", content: "pi after" } }),
    ];
    writeFileSync(piFile, pLines.join("\n") + "\n");

    const pRes = readPiEntriesFrom(piFile, { from: 0, completeOnly: true, maxLineBytes: 8192 });
    const { branch } = activeBranchEntries(pRes.records);
    assert.deepEqual(branch.map((e) => e.id), ["e1", "e2", "e3"], "Pi tree branch stays intact across oversized entry");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("clonePiSessionForFork atomically stream-copies huge lines verbatim, rewrites session header, and drops half-written tail", () => {
  const dir = mkdtempSync(join(tmpdir(), "herdr-pi-fork-"));
  try {
    const src = join(dir, "2026-12-23T10-00-00-000Z_11111111-1111-4111-8111-111111111111.jsonl");
    const header = JSON.stringify({ type: "session", version: 3, id: "orig-id", timestamp: "2026-12-23T10:00:00Z", cwd: dir });
    const hugeLine = JSON.stringify({ type: "message", id: "e1", parentId: null, big: "Q".repeat(2 * 1024 * 1024) });
    const afterLine = JSON.stringify({ type: "message", id: "e2", parentId: "e1", text: "still here" });
    // Include an incomplete trailing line mid-write.
    writeFileSync(src, `${header}\n${hugeLine}\n${afterLine}\n{"type":"message","partial":`);

    const dest = clonePiSessionForFork(src, dir);
    assert.ok(existsSync(dest));
    // No lingering .tmp-fork-* files.
    assert.equal(readdirSync(dir).some((n) => n.startsWith(".tmp-fork-")), false);

    const outLines = readFileSync(dest, "utf8").trimEnd().split("\n");
    assert.equal(outLines.length, 3, "header + huge line + after line preserved; half-written tail excluded");
    const parsedHeader = JSON.parse(outLines[0]!);
    assert.equal(parsedHeader.type, "session");
    assert.notEqual(parsedHeader.id, "orig-id");
    assert.equal(parsedHeader.parentSession, src);
    assert.equal(outLines[1], hugeLine, "2 MiB line copied verbatim without truncation");
    assert.equal(outLines[2], afterLine);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Timeline detaches sliced tool outputs and enforces global fullOutput byte budget", () => {
  const tl = new Timeline("/tmp");
  const chunk2m = "A".repeat(2 * 1024 * 1024);
  for (let i = 0; i < 20; i++) {
    tl.apply({ type: "tool_call", callId: `c-${i}`, name: "bash", args: { command: `cmd ${i}` }, ts: 1000 + i });
    tl.apply({ type: "tool_ended", callId: `c-${i}`, name: "bash", isError: false, output: `${i}:${chunk2m}`, ts: 1000 + i });
  }
  let totalChars = 0;
  for (const v of tl.fullOutput.values()) totalChars += v.length;
  assert.ok(totalChars <= LIMITS.totalFullOutput, `total fullOutput (${totalChars}) stays within global budget (${LIMITS.totalFullOutput})`);
  assert.ok(tl.fullOutput.size < 20, "oldest full outputs were evicted under global budget");
});

test("Chat.replaceTimeline never unlinks user's original image file even on staging failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "herdr-dataloss-"));
  const stateDir = join(dir, "state");
  const cwd = join(dir, "cwd");
  mkdirSync(cwd, { recursive: true });
  const userOriginal = join(cwd, "precious-user-photo.png");
  const png = makePng(64, 48, 9);
  writeFileSync(userOriginal, png);

  // 1. MediaTracker with an unwritable imageDir fails closed instead of falling back to userOriginal.
  const readOnlyDir = join(dir, "ro-gallery");
  mkdirSync(readOnlyDir, { recursive: true });
  chmodSync(readOnlyDir, 0o500);
  try {
    const tracker = new MediaTracker({ cwd, imageDir: readOnlyDir, generateThumbs: false });
    const tool: ToolItem = {
      id: "x-ro",
      kind: "tool",
      ts: Date.now(),
      toolCallId: "c-ro",
      name: "Read",
      title: "Read precious-user-photo.png",
      status: "done",
      args: JSON.stringify({ file_path: userOriginal }),
      output: "",
      outputTruncated: false,
      detail: { type: "read", path: userOriginal },
    };
    const added = tracker.onToolEnded(tool, "", { live: false });
    assert.equal(added.length, 0, "staging failure fails closed rather than attaching original user path");
    assert.equal(tool.imageFiles, undefined);
    tracker.dispose();
  } finally {
    chmodSync(readOnlyDir, 0o700);
  }

  // 2. Even if an external non-owned path is present on a Timeline item, replaceTimeline NEVER unlinks it.
  let round = 0;
  const chat = new Chat({
    chat: "c-dataloss",
    cwd,
    session: null,
    adapter: makeFakeAdapter(() => {
      round++;
      return round === 1
        ? [{ type: "user_message", text: "hi", images: 0, source: "composer", ts: 1000 }]
        : [{ type: "user_message", text: "new session", images: 0, source: "composer", ts: 2000 }];
    }),
    terminal: null,
    log: () => {},
    imageDir: join(stateDir, "images", "c-dataloss"),
    attachments: new Attachments(join(stateDir, "attachments", "c-dataloss")),
    stateDir,
  });
  try {
    chat.start(null);
    await chat.whenReady();
    const u = chat.timeline.items[0] as any;
    u.imageFiles = [{ path: userOriginal, size: { w: 64, h: 48 } }];
    await chat.op("new_session", {});
    assert.equal(existsSync(userOriginal), true, "user original image MUST NEVER be unlinked by replaceTimeline");
    assert.deepEqual(readFileSync(userOriginal), png);
  } finally {
    await chat.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MediaTracker handles alias-first resolution, complete byHash eviction, no dead byLazyRef, and caps aliases", () => {
  const dir = mkdtempSync(join(tmpdir(), "herdr-media-hygiene-"));
  try {
    const cwd = join(dir, "cwd");
    const imgDir = join(dir, "gallery");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(imgDir, { recursive: true });

    const tracker = new MediaTracker({ cwd, imageDir: imgDir, generateThumbs: false });
    const sharedKey = createHash("sha1").update("same-image").digest("hex");
    const makeSameLazy = () =>
      createLazyImage({
        key: sharedKey,
        mimeType: "image/png",
        size: { w: 100, h: 80 },
        bytes: 1234,
        load: () => makePng(100, 80, 3),
      });

    // Ingest same lazy image 25 times -> primary ref + capped aliases (<= 16).
    const refs: string[] = [];
    const lazyMap = new Map<string, ReturnType<typeof createLazyImage>>();
    for (let i = 0; i < 25; i++) {
      const ref = `lazy-img://u-${i}/0/dup.png`;
      refs.push(ref);
      lazyMap.set(ref, makeSameLazy());
      tracker.onUserItem(
        { id: `u-${i}`, kind: "user", ts: 1000 + i, text: "", images: 1, source: "composer", imageFiles: [{ path: ref, size: { w: 100, h: 80 } }] },
        (r) => lazyMap.get(r),
      );
    }
    const beforeSnap = tracker.snapshot();
    assert.equal(beforeSnap.length, 1);
    assert.ok((beforeSnap[0]!.aliases?.length ?? 0) <= 16, "aliases array is capped");

    // Resolve an ALIAS ref BEFORE the primary ref: m.path must become concrete path and mimeType updated!
    const concrete = join(imgDir, "concrete.jpg");
    const rawHash = createHash("sha1").update("raw-bytes").digest("hex");
    assert.equal(
      tracker.resolveLazy(refs[1]!, { path: concrete, thumbPath: null, size: { w: 100, h: 80 }, bytes: 2048, mimeType: "image/jpeg", contentHash: rawHash }),
      true,
    );
    const afterResolve = tracker.snapshot()[0]!;
    assert.equal(afterResolve.path, concrete, "alias-first resolution promoted concrete path onto m.path");
    assert.equal(isLazyImageRef(afterResolve.path), false);
    assert.equal(afterResolve.lazy, undefined);
    assert.equal(afterResolve.mimeType, "image/jpeg", "detected MIME corrected");

    // Fill gallery with 120 outputs + 200 lazy Read items -> evicted lazy items must NOT leak into byLazyRef or byHash.
    const tracker2 = new MediaTracker({ cwd, imageDir: imgDir, generateThumbs: false });
    const items: ToolItem[] = [];
    const lazyMap2 = new Map<string, ReturnType<typeof createLazyImage>>();
    for (let i = 0; i < MAX_MEDIA_ITEMS; i++) {
      const p = join(imgDir, `out-${i}.png`);
      writeFileSync(p, makePng(32, 32, i + 1));
      items.push({
        id: `xo-${i}`,
        kind: "tool",
        ts: 1000 + i,
        toolCallId: `co-${i}`,
        name: "bash",
        title: `$ render ${i}`,
        status: "done",
        args: "{}",
        output: "",
        outputTruncated: false,
        imageFiles: [{ path: p, size: { w: 32, h: 32 } }],
        detail: { type: "bash", command: `render ${i}` },
      });
    }
    for (let i = 0; i < 200; i++) {
      const ref = `lazy-img://xr-${i}/0/r-${i}.png`;
      lazyMap2.set(
        ref,
        createLazyImage({
          key: createHash("sha1").update(`evicted-${i}`).digest("hex"),
          mimeType: "image/png",
          size: { w: 80, h: 60 },
          bytes: 5000,
          load: () => makePng(80, 60, i + 1),
        }),
      );
      items.push({
        id: `xr-${i}`,
        kind: "tool",
        ts: 2000 + i,
        toolCallId: `cr-${i}`,
        name: "Read",
        title: `Read r-${i}.png`,
        status: "done",
        args: "{}",
        output: "",
        outputTruncated: false,
        imageFiles: [{ path: ref, size: { w: 80, h: 60 } }],
        detail: { type: "read", path: join(cwd, `r-${i}.png`) },
      });
    }
    tracker2.rebuildHistory(items, () => "", undefined, (r) => lazyMap2.get(r));
    assert.equal(tracker2.snapshot().length, MAX_MEDIA_ITEMS);
    assert.equal(tracker2.snapshot().every((m) => m.autoTrigger), true, "all 120 outputs preserved");
    // Attempting to resolve any of the 200 immediately evicted lazy refs must return false (no leaked byLazyRef entries!).
    assert.equal(tracker2.resolveLazy("lazy-img://xr-0/0/r-0.png", { path: "/tmp/x.png" }), false);
    assert.equal(tracker2.resolveLazy("lazy-img://xr-199/0/r-199.png", { path: "/tmp/x.png" }), false);
    tracker.dispose();
    tracker2.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Chat + ChatServer: cache eviction rehydrates transparently, legacy client caps attempts without leaking lazy tokens or mutating shared timeline", async () => {
  const dir = mkdtempSync(join(tmpdir(), "herdr-chat-rehydrate-"));
  const stateDir = join(dir, "state");
  const cwd = join(dir, "cwd");
  mkdirSync(cwd, { recursive: true });
  const shot1 = makePng(64, 48, 11);
  const shot2 = makePng(80, 60, 22);
  let loads1 = 0;
  let loads2 = 0;
  let failingLoads = 0;

  const history: NormalizedEvent[] = [
    { type: "user_message", text: "look at these", images: 0, source: "composer", ts: 1000 },
    { type: "tool_call", callId: "c1", name: "Read", args: { file_path: join(cwd, "one.png") }, ts: 1001 },
    {
      type: "tool_ended",
      callId: "c1",
      name: "Read",
      isError: false,
      output: "",
      images: [
        createLazyImage({
          key: createHash("sha1").update("shot1").digest("hex"),
          mimeType: "image/png",
          size: { w: 64, h: 48 },
          bytes: shot1.length,
          name: "one.png",
          load: () => { loads1++; return shot1; },
        }),
      ],
      ts: 1002,
    },
    { type: "tool_call", callId: "c2", name: "Read", args: { file_path: join(cwd, "two.png") }, ts: 1003 },
    {
      type: "tool_ended",
      callId: "c2",
      name: "Read",
      isError: false,
      output: "",
      images: [
        createLazyImage({
          key: createHash("sha1").update("shot2").digest("hex"),
          mimeType: "image/png",
          size: { w: 80, h: 60 },
          bytes: shot2.length,
          name: "two.png",
          load: () => { loads2++; return shot2; },
        }),
      ],
      ts: 1004,
    },
  ];
  // Append 40 newest failing lazy images (total > 32 legacy budget) to verify attempt capping & zero token leakage!
  for (let i = 0; i < 40; i++) {
    history.push(
      { type: "tool_call", callId: `cf-${i}`, name: "Read", args: { file_path: join(cwd, `bad-${i}.png`) }, ts: 1100 + i * 2 },
      {
        type: "tool_ended",
        callId: `cf-${i}`,
        name: "Read",
        isError: false,
        output: "",
        images: [
          createLazyImage({
            key: createHash("sha1").update(`fail-${i}`).digest("hex"),
            mimeType: "image/png",
            size: { w: 40, h: 40 },
            bytes: 1000,
            name: `bad-${i}.png`,
            load: () => { failingLoads++; return null; },
          }),
        ],
        ts: 1101 + i * 2,
      },
    );
  }

  const chat = new Chat({
    chat: "c-rehydrate-test",
    cwd,
    session: null,
    adapter: makeFakeAdapter(() => history),
    terminal: null,
    log: () => {},
    imageDir: join(stateDir, "images", "c-rehydrate-test"),
    attachments: new Attachments(join(stateDir, "attachments", "c-rehydrate-test")),
    stateDir,
  });
  const server = new ChatServer(chat, "tok", () => {});

  const connectRaw = async (port: number, helloExtra: Record<string, unknown>) => {
    const sock = createConnection({ host: "127.0.0.1", port });
    const records: any[] = [];
    const waiters: Array<() => void> = [];
    let buf = "";
    sock.on("data", (d) => {
      buf += d.toString("utf8");
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        records.push(JSON.parse(line));
        for (const w of waiters.splice(0)) w();
      }
    });
    await new Promise<void>((res, rej) => { sock.once("connect", res); sock.once("error", rej); });
    sock.write(JSON.stringify({ t: "hello", v: 1, token: "tok", client: "mod", ...helloExtra }) + "\n");
    const waitForRec = async (pred: (r: any) => boolean, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const hit = records.find(pred);
        if (hit) return hit;
        const left = deadline - Date.now();
        if (left <= 0) throw new Error("Timed out waiting for socket record");
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, left);
          timer.unref();
          waiters.push(() => { clearTimeout(timer); resolve(); });
        });
      }
    };
    const req = async (op: string, args: Record<string, unknown>) => {
      const id = `r-${Math.random().toString(36).slice(2)}`;
      sock.write(JSON.stringify({ t: "req", id, op, ...args }) + "\n");
      const res = await waitForRec((r) => r.t === "res" && r.id === id);
      assert.equal(res.ok, true, res.error);
      return res.data;
    };
    return { sock, waitForRec, req };
  };

  try {
    const { port } = await server.listen();
    chat.start(null);
    await chat.whenReady();

    assert.equal(loads1, 0);
    assert.equal(loads2, 0);
    assert.equal(failingLoads, 0);

    // 1. Lazy client connects: zero decodes.
    const lazyClient = await connectRaw(port, { lazyImages: true });
    const snap = await lazyClient.waitForRec((r) => r.t === "snapshot");
    const tools = snap.items.filter((i: any) => i.kind === "tool");
    const ref1 = tools[0].images[0];
    const ref2 = tools[1].images[0];
    assert.ok(isLazyImageRef(ref1));
    assert.ok(isLazyImageRef(ref2));

    // 2. Materialize image #1, then forcibly EVICT the cache file on disk, then re-request!
    const mat1 = await lazyClient.req("materialize_images", { refs: [ref1], mode: "full" });
    assert.equal(loads1, 1);
    const cachedPath1 = mat1.resolved[ref1].path;
    assert.deepEqual(readFileSync(cachedPath1), shot1);

    // Simulate cache eviction deleting cachedPath1 behind the host's back.
    rmSync(cachedPath1, { force: true });
    assert.equal(existsSync(cachedPath1), false);

    // Calling materialize_images again MUST detect the missing file and rehydrate from retained loader!
    const rehydrated = await lazyClient.req("materialize_images", { refs: [ref1], mode: "full" });
    assert.equal(loads1, 2, "evicted image transparently rehydrated from retained Timeline loader");
    assert.equal(existsSync(rehydrated.resolved[ref1].path), true);
    assert.deepEqual(readFileSync(rehydrated.resolved[ref1].path), shot1);

    // Evict again and verify a fresh lazy snapshot reconciles the evicted slot back to its lazy-img:// ref!
    rmSync(cachedPath1, { force: true });
    const reconciledSnap = chat.snapshotData({ lazyImages: true });
    const reconciledTool1 = reconciledSnap.items.find((i: any) => i.kind === "tool" && i.toolCallId === "c1") as any;
    assert.equal(reconciledTool1.images[0], ref1, "evicted slot reverted to lazy ref on snapshot");

    // 3. Legacy client connects: attempt budget caps at 32 (not all 40 failing loaders!),
    // ZERO lazy-img:// tokens leak to legacy client, and shared timeline stays lazy for lazy clients!
    const legacyClient = await connectRaw(port, {});
    const legacySnap = await legacyClient.waitForRec((r) => r.t === "snapshot");
    assert.equal(failingLoads, 32, "legacy client stopped after 32 attempts (failures consume budget)");
    for (const it of legacySnap.items) {
      const paths = [
        ...(Array.isArray(it.images) ? it.images : []),
        ...(Array.isArray(it.imagePaths) ? it.imagePaths : []),
      ];
      for (const p of paths) {
        assert.equal(isLazyImageRef(p), false, `no lazy-img:// token leaked to legacy client: ${p}`);
      }
    }
    for (const m of legacySnap.state.media ?? []) {
      assert.equal(isLazyImageRef(m.path), false, "no lazy media item leaked to legacy client");
      for (const a of m.aliases ?? []) assert.equal(isLazyImageRef(a), false);
    }
    // Shared timeline still has ref2 lazy (legacy overlay did not mutate shared timeline!).
    assert.equal(loads2, 0, "legacy budget stopped before reaching older image #2");
    const lazySnapAfter = chat.snapshotData({ lazyImages: true });
    const lazyTool2 = lazySnapAfter.items.find((i: any) => i.kind === "tool" && i.toolCallId === "c2") as any;
    assert.equal(lazyTool2.images[0], ref2, "shared timeline remained lazy for lazy clients");

    lazyClient.sock.destroy();
    legacyClient.sock.destroy();
  } finally {
    await chat.shutdown();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Codex rolloutPlans streams via readJsonlFrom and Antigravity extractAgyMedia returns LazyImage for file:// URIs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "herdr-providers-lazy-"));
  try {
    // 1. Codex rolloutPlans streaming check.
    const rollout = join(dir, "rollout.jsonl");
    const lines = [
      JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: "t1" } }),
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-12-23T10:00:00Z",
        payload: {
          type: "function_call",
          name: "update_plan",
          arguments: JSON.stringify({ explanation: "step 1", plan: [{ step: "Harden", status: "in_progress" }] }),
        },
      }),
    ];
    writeFileSync(rollout, lines.join("\n") + "\n");
    const plans = await rolloutPlans(rollout, async () => null);
    assert.equal(plans.get("t1")?.length, 1);
    assert.equal(plans.get("t1")![0]!.plan.steps[0]!.text, "Harden");

    // 2. Antigravity extractAgyMedia returns LazyImage for file:// URI without eager full-file base64 decode.
    const shot = makePng(120, 90, 4);
    const shotPath = join(dir, "screen.png");
    writeFileSync(shotPath, shot);
    const extracted = extractAgyMedia([{ mime_type: "image/png", uri: `file://${shotPath}` }]);
    assert.equal(extracted.length, 1);
    assert.equal(isLazyImage(extracted[0]), true, "file:// media is deferred as LazyImage");
    if (isLazyImage(extracted[0])) {
      assert.deepEqual(extracted[0].size, { w: 120, h: 90 });
      assert.deepEqual(extracted[0].load(), shot);
    }
    assert.ok(makeFileLazyImage(shotPath));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Claude transcript streaming reads past old 32 MiB cap, skips api-request-blob, strips duplicate toolUseResult.file.base64, and returns LazyImage", () => {
  const dir = mkdtempSync(join(tmpdir(), "herdr-claude-35m-"));
  try {
    const file = join(dir, "session.jsonl");
    const shot = makePng(96, 48, 7);
    const b64 = shot.toString("base64");
    const bigBlob = JSON.stringify({ type: "api-request-blob", sessionId: "s1", hash: "h", message: { role: "user", content: "A".repeat(1024 * 1024) } });
    const chunks: string[] = [];
    for (let i = 0; i < 35; i++) chunks.push(bigBlob);
    chunks.push(
      JSON.stringify({
        parentUuid: null,
        isSidechain: false,
        uuid: "u-1",
        type: "user",
        timestamp: "2026-12-23T10:00:00Z",
        message: { role: "user", content: "Inspect render.png" },
      }),
      JSON.stringify({
        parentUuid: "u-1",
        isSidechain: false,
        uuid: "a-1",
        type: "assistant",
        timestamp: "2026-12-23T10:00:01Z",
        message: {
          id: "msg-1",
          model: "claude-opus-5-6",
          stop_reason: "tool_use",
          content: [{ type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "/tmp/render.png" } }],
        },
      }),
      JSON.stringify({
        parentUuid: "a-1",
        isSidechain: false,
        uuid: "u-2",
        type: "user",
        timestamp: "2026-12-23T10:00:02Z",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_1",
              content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: b64 } }],
            },
          ],
        },
        toolUseResult: {
          type: "image",
          file: { base64: b64, type: "image/png", originalSize: shot.length, dimensions: { originalWidth: 96, originalHeight: 48 } },
        },
      }),
      JSON.stringify({
        parentUuid: "u-2",
        isSidechain: false,
        uuid: "a-2",
        type: "assistant",
        timestamp: "2026-12-23T10:00:03Z",
        message: { id: "msg-2", model: "claude-opus-5-6", stop_reason: "end_turn", content: [{ type: "text", text: "Looks sharp past 32 MiB." }] },
      }),
    );
    writeFileSync(file, chunks.join("\n") + "\n");

    const { records } = readClaudeTranscriptFrom(file, { from: 0, completeOnly: true });
    assert.equal(records.length, 4);
    const toolResRec = records.find((r) => r.uuid === "u-2")!;
    assert.equal(toolResRec.toolUseResult?.file?.base64, undefined);

    const evs = historyOf(records, file);
    const toolEnd = evs.find((e) => e.type === "tool_ended") as any;
    assert.ok(toolEnd);
    assert.equal(toolEnd.images.length, 1);
    assert.equal(isLazyImage(toolEnd.images[0]), true);
    assert.deepEqual(toolEnd.images[0].size, { w: 96, h: 48 });
    assert.deepEqual(toolEnd.images[0].load(), shot);

    assert.equal(readTranscript(file).length, 4);
    assert.ok(historyEvents(file).some((e) => e.type === "assistant_end" && e.content.some((b) => b?.type === "text" && b.text.includes("past 32 MiB"))));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
