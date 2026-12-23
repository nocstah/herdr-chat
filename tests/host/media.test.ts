// Host media pipeline tests: Tier A (output/args + mtime gate), Tier B (silent cwd script),
// deduplication across bash/read/markdown, overwrite revisioning, user attachment non-autoTrigger,
// Antigravity GENERIC r.media[] extraction, and live host `state.media` updates.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { deflateSync } from "node:zlib";
import {
  MediaTracker,
  detectMimeType,
  extractCandidatePaths,
  isExcludedShellCommand,
  svgSize,
} from "../../host/media.ts";
import { AgyTranscriptFollower } from "../../host/providers/antigravity/items.ts";
import { isLazyImage } from "../../host/providers/types.ts";
import type { AssistantItem, ToolItem, UserItem } from "../../host/timeline.ts";
import { startHost, idle } from "./harness.ts";

function png(w: number, h: number, fillByte = 0): Buffer {
  const table = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc32 = (b: Buffer) => {
    let c = 0xffffffff;
    for (const x of b) c = table[(c ^ x) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  const raw = Buffer.alloc((w + 1) * h, fillByte);
  for (let y = 0; y < h; y++) raw[y * (w + 1)] = 0; // filter type 0 per row
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

test("isExcludedShellCommand filters read-only inspections and bulk VCS/package commands without blocking image writers", () => {
  for (const ro of ["ls -la", "cd /tmp && git status", "find . -name '*.png'", "rg hero.png", "cat README.md", "echo done"]) {
    assert.equal(isExcludedShellCommand(ro, "tierA"), true, `tierA read-only: ${ro}`);
    assert.equal(isExcludedShellCommand(ro, "tierB"), true, `tierB read-only: ${ro}`);
  }
  for (const bulk of ["npm install", "pnpm i", "git checkout main", "git pull", "tar -xzf assets.tar.gz"]) {
    assert.equal(isExcludedShellCommand(bulk, "tierB"), true, `tierB bulk: ${bulk}`);
  }
  for (const active of [
    "python3 render.py",
    "python3 render.py && ls -la out.png",
    "nanobanana 'a cat' -o hero.png",
    "echo '<svg viewBox=\"0 0 10 10\"></svg>' > icon.svg",
    "magick in.png -resize 50% out.png",
  ]) {
    assert.equal(isExcludedShellCommand(active, "tierA"), false, `tierA active: ${active}`);
    assert.equal(isExcludedShellCommand(active, "tierB"), false, `tierB active: ${active}`);
  }
});

test("extractCandidatePaths handles file://, quoted paths with spaces, relative paths, and skips web/data URLs", () => {
  const text = [
    "Saved to '/tmp/my dir/shot 1.png'",
    "Also wrote ./charts/plot.svg and file:///var/tmp/render%202.webp",
    "Ignore https://example.com/banner.png and data:image/png;base64,AAAA",
  ].join("\n");
  const paths = extractCandidatePaths(text, "/proj");
  assert.ok(paths.includes("/tmp/my dir/shot 1.png"));
  assert.ok(paths.includes("/proj/charts/plot.svg"));
  assert.ok(paths.includes("/var/tmp/render 2.webp"));
  assert.ok(!paths.some((p) => p.includes("example.com")));
});

test("detectMimeType and svgSize validate raster headers and SVG dimensions", () => {
  assert.equal(detectMimeType(png(32, 24), "a.png"), "image/png");
  assert.equal(detectMimeType(Buffer.from("not a png"), "a.png"), null);
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 180"><rect width="320" height="180"/></svg>');
  assert.equal(detectMimeType(svg, "chart.svg"), "image/svg+xml");
  assert.deepEqual(svgSize(svg), { w: 320, h: 180 });
  assert.equal(detectMimeType(Buffer.from("<!doctype html><html><svg></svg></html>"), "bad.svg"), null);
});

test("MediaTracker Tier A captures fresh command images, rejects stale files and ls, deduplicates across tools/markdown, and versions overwrites", () => {
  const root = mkdtempSync(join(tmpdir(), "herdr-media-a-"));
  const cwd = join(root, "cwd");
  const imageDir = join(root, "images");
  mkdirSync(join(cwd, "out"), { recursive: true });
  mkdirSync(imageDir, { recursive: true });

  try {
    // Pre-existing stale image (1 hour ago)
    const stalePath = join(cwd, "out", "old.png");
    writeFileSync(stalePath, png(64, 64, 1));
    const oldDate = new Date(Date.now() - 3600_000);
    utimesSync(stalePath, oldDate, oldDate);

    const tracker = new MediaTracker({ cwd, imageDir, generateThumbs: false });

    // 1. Read-only `ls` mentioning old.png must NOT trigger.
    const lsTool: ToolItem = {
      id: "x1", kind: "tool", ts: Date.now(), toolCallId: "c1", name: "bash", title: "$ ls out/",
      status: "done", args: '{"command":"ls out/"}', output: "out/old.png", outputTruncated: false,
      detail: { type: "bash", command: "ls out/" },
    };
    tracker.noteToolStarted(lsTool);
    tracker.onToolEnded(lsTool, "out/old.png", { live: true });
    assert.equal(tracker.snapshot().length, 0);

    // 2. Active command writes out/hero.png (referencing both old.png as input and hero.png as output).
    const genTool: ToolItem = {
      id: "x2", kind: "tool", ts: Date.now(), toolCallId: "c2", name: "bash", title: "$ magick out/old.png out/hero.png",
      status: "done", args: '{"command":"magick out/old.png out/hero.png"}', output: "Wrote out/hero.png", outputTruncated: false,
      detail: { type: "bash", command: "magick out/old.png out/hero.png" },
    };
    tracker.noteToolStarted(genTool);
    const heroPath = join(cwd, "out", "hero.png");
    const v1Bytes = png(120, 80, 10);
    writeFileSync(heroPath, v1Bytes);
    const added = tracker.onToolEnded(genTool, "Wrote out/hero.png", { live: true });
    assert.equal(added.length, 1);
    assert.equal(genTool.imageFiles?.length, 1);

    let items = tracker.snapshot();
    assert.equal(items.length, 1);
    assert.equal(items[0]!.name, "hero.png");
    assert.equal(items[0]!.origin, "command");
    assert.equal(items[0]!.autoTrigger, true);
    assert.deepEqual(items[0]!.size, { w: 120, h: 80 });
    assert.equal(items[0]!.sourcePath, heroPath);
    assert.ok(items[0]!.path.startsWith(imageDir));
    assert.ok(existsSync(items[0]!.path));
    const v1Staged = items[0]!.path;

    // 3. Subsequent Read tool + Assistant markdown embedding the exact same bytes collapse into the same entry.
    const readCopy = join(imageDir, "x3-1.png");
    writeFileSync(readCopy, v1Bytes);
    const readTool: ToolItem = {
      id: "x3", kind: "tool", ts: Date.now(), toolCallId: "c3", name: "read", title: "Read out/hero.png",
      status: "done", args: "", output: "", outputTruncated: false,
      imageFiles: [{ path: readCopy, size: { w: 120, h: 80 } }],
      detail: { type: "read", path: heroPath },
    };
    tracker.onToolEnded(readTool, "", { live: true });

    const mdCopy = join(imageDir, "picture-abc", "hero.png");
    mkdirSync(join(imageDir, "picture-abc"), { recursive: true });
    writeFileSync(mdCopy, v1Bytes);
    const assistant: AssistantItem = {
      id: "a1", kind: "assistant", ts: Date.now(), text: "![hero](out/hero.png)", streaming: false,
      blocks: [{ type: "image", alt: "hero", src: "out/hero.png", path: mdCopy, size: { w: 120, h: 80 } }],
    };
    tracker.onAssistantItem(assistant);

    items = tracker.snapshot();
    assert.equal(items.length, 1, "identical bytes across bash, Read, and markdown dedupe to one item");
    assert.equal(items[0]!.origin, "command");
    assert.ok(items[0]!.aliases?.includes(readCopy));
    assert.ok(items[0]!.aliases?.includes(mdCopy));

    // 4. Overwriting out/hero.png with new bytes creates revision 2 without clobbering v1's staged copy!
    const genTool2: ToolItem = {
      id: "x4", kind: "tool", ts: Date.now(), toolCallId: "c4", name: "bash", title: "$ python brighten.py out/hero.png",
      status: "done", args: '{"command":"python brighten.py out/hero.png"}', output: "Updated out/hero.png", outputTruncated: false,
      detail: { type: "bash", command: "python brighten.py out/hero.png" },
    };
    tracker.noteToolStarted(genTool2);
    const v2Bytes = png(120, 80, 99);
    writeFileSync(heroPath, v2Bytes);
    tracker.onToolEnded(genTool2, "Updated out/hero.png", { live: true });

    items = tracker.snapshot();
    assert.equal(items.length, 2);
    assert.equal(items[0]!.revision, 1);
    assert.equal(items[1]!.revision, 2);
    assert.notEqual(items[0]!.path, items[1]!.path);
    assert.deepEqual(readFileSync(v1Staged), v1Bytes, "v1 bytes preserved intact");
    assert.deepEqual(readFileSync(items[1]!.path), v2Bytes, "v2 bytes staged separately");

    // 5. User attachment is tracked with autoTrigger: false.
    const userCopy = join(imageDir, "u1-1.png");
    writeFileSync(userCopy, png(50, 50, 42));
    const user: UserItem = {
      id: "u1", kind: "user", ts: Date.now(), text: "check this", images: 1, source: "composer",
      imageFiles: [{ path: userCopy, size: { w: 50, h: 50 } }],
    };
    tracker.onUserItem(user);
    items = tracker.snapshot();
    assert.equal(items.length, 3);
    assert.equal(items[2]!.origin, "user");
    assert.equal(items[2]!.autoTrigger, false);

    tracker.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("MediaTracker Tier B detects images written silently in cwd while skipping pre-existing files and tiny icons", async () => {
  const root = mkdtempSync(join(tmpdir(), "herdr-media-b-"));
  const cwd = join(root, "cwd");
  const imageDir = join(root, "images");
  mkdirSync(join(cwd, "plots"), { recursive: true });
  mkdirSync(imageDir, { recursive: true });

  try {
    // Pre-existing file created immediately before the command starts (must be skipped via baseline).
    writeFileSync(join(cwd, "plots", "existing.png"), png(100, 100, 5));

    let resolveAsync!: () => void;
    const asyncDone = new Promise<void>((r) => { resolveAsync = r; });

    const tracker = new MediaTracker({
      cwd,
      imageDir,
      generateThumbs: false,
      onAsyncUpdate: () => resolveAsync(),
    });

    const silentTool: ToolItem = {
      id: "x10", kind: "tool", ts: Date.now(), toolCallId: "c10", name: "bash", title: "$ python plot.py",
      status: "done", args: '{"command":"python plot.py"}', output: "Done.", outputTruncated: false,
      detail: { type: "bash", command: "python plot.py" },
    };
    tracker.noteToolStarted(silentTool);
    // Silent script writes both a real plot (200x120) and a tiny 16x16 favicon (should be filtered out).
    writeFileSync(join(cwd, "plots", "chart.png"), png(200, 120, 77));
    writeFileSync(join(cwd, "plots", "tiny.png"), png(16, 16, 33));
    tracker.onToolEnded(silentTool, "Done.", { live: true });

    await Promise.race([asyncDone, new Promise((_, rej) => setTimeout(() => rej(new Error("Tier B timed out")), 3000))]);

    const items = tracker.snapshot();
    assert.equal(items.length, 1);
    assert.equal(items[0]!.name, "chart.png");
    assert.equal(items[0]!.origin, "command");
    assert.equal(items[0]!.autoTrigger, true);
    assert.equal(silentTool.imageFiles?.length, 1);

    tracker.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("AgyTranscriptFollower extracts r.media[] images on GENERIC tool results and USER_INPUT", () => {
  const root = mkdtempSync(join(tmpdir(), "herdr-agy-media-"));
  try {
    const mediaPath = join(root, "shot.png");
    const bytes = png(80, 60, 12);
    writeFileSync(mediaPath, bytes);
    const uri = pathToFileURL(mediaPath).href;

    const f = new AgyTranscriptFollower({ history: true });
    const evUser = f.feed({
      step_index: 0,
      type: "USER_INPUT",
      status: "DONE",
      content: "<USER_REQUEST>\nInspect this\n</USER_REQUEST>",
      media: [{ mime_type: "image/png", uri }],
    });
    assert.equal(evUser.length, 1);
    assert.equal((evUser[0] as any).images, 1);
    assert.equal((evUser[0] as any).imageBlocks.length, 1);
    assert.equal((evUser[0] as any).imageBlocks[0].mimeType, "image/png");

    f.feed({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [{ name: "read_file", args: { Path: JSON.stringify(mediaPath) } }],
    });
    const evTool = f.feed({
      step_index: 2,
      type: "GENERIC",
      status: "DONE",
      content: "Read image",
      media: [{ mime_type: "image/png", uri }],
    });
    assert.equal(evTool.length, 1);
    assert.equal(evTool[0]!.type, "tool_ended");
    assert.equal((evTool[0] as any).images.length, 1);
    const img = (evTool[0] as any).images[0];
    assert.equal(isLazyImage(img), true);
    assert.deepEqual(img.load(), bytes);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Chat host publishes state.media for markdown pictures and tool outputs", async () => {
  const root = mkdtempSync(join(tmpdir(), "herdr-host-media-"));
  const cwd = join(root, "cwd");
  mkdirSync(join(cwd, "shots"), { recursive: true });
  writeFileSync(join(cwd, "shots", "preview.png"), png(64, 48, 22));
  const h = await startHost({
    name: "host-media",
    cwd,
    scenario: {
      prompts: [{
        match: ".",
        steps: [{ assistant: { text: "Here is the render:\n\n![preview](shots/preview.png)", chunk: 80, every: 5 } }],
      }],
    },
  });
  try {
    const c = h.client;
    await c.waitFor(idle, 10_000);
    assert.deepEqual(c.state.media, []);
    await c.req("send", { text: "Render it" });
    await c.waitFor((x) => idle(x) && Array.isArray(x.state.media) && x.state.media.length === 1, 15_000, "state.media populated");
    const m = c.state.media[0];
    assert.equal(m.name, "preview.png");
    assert.equal(m.origin, "markdown");
    assert.equal(m.autoTrigger, true);
    assert.deepEqual(m.size, { w: 64, h: 48 });
    assert.ok(existsSync(m.path));
  } finally {
    await h.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Hardening: SVG validation blocks scripts/namespaced/XXE/external hrefs while allowing safe Mermaid SVG", () => {
  const safeSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 40"><rect width="120" height="40"/><foreignObject width="80" height="20"><div xmlns="http://www.w3.org/1999/xhtml">Node A</div></foreignObject></svg>');
  assert.equal(detectMimeType(safeSvg, "diagram.svg"), "image/svg+xml");

  const unsafePayloads = [
    '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    '<svg xmlns:x="http://www.w3.org/2000/svg"><x:script>alert(1)</x:script></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>',
    '<!DOCTYPE svg [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]><svg>&xxe;</svg>',
    '<?xml-stylesheet type="text/xsl" href="https://evil.test/x.xsl"?><svg></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.test/beacon.png"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><a href="&#x6a;avascript:alert(1)">x</a></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><animate attributeName="href" to="javascript:alert(1)"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><style>@import url("https://evil.test/s.css");</style></svg>',
  ];
  for (const raw of unsafePayloads) {
    assert.equal(detectMimeType(Buffer.from(raw), "evil.svg"), null, `should reject: ${raw}`);
  }
});

test("Hardening: staged filenames strip ImageMagick metacharacters and ANSI escapes are stripped from candidate output", () => {
  const root = mkdtempSync(join(tmpdir(), "herdr-media-harden-"));
  try {
    const cwd = join(root, "cwd");
    const imgDir = join(root, "img");
    mkdirSync(cwd, { recursive: true });
    const weirdFile = join(cwd, "chart[1]:@%.png");
    writeFileSync(weirdFile, png(64, 48, 7));

    const tracker = new MediaTracker({ cwd, imageDir: imgDir, generateThumbs: false });
    const fullOutput = `\x1b[32mSaved "${weirdFile}"\x1b[0m`;
    const tool: ToolItem = {
      id: "t-weird",
      kind: "tool",
      name: "Bash",
      title: "Generate chart",
      detail: { type: "bash", command: "python plot.py" },
      output: fullOutput,
      ts: Date.now(),
      done: true,
    } as any;
    tracker.onToolEnded(tool, fullOutput, { live: true });
    const snap = tracker.snapshot();
    assert.equal(snap.length, 1);
    assert.ok(!/[\[\]:@%]/.test(snap[0]!.path), `staged path must be metachar-free: ${snap[0]!.path}`);
    assert.ok(existsSync(snap[0]!.path));

    const extracted = extractCandidatePaths(`\x1b[32m./plot_ok.png\x1b[0m`, cwd);
    assert.deepEqual(extracted, [join(cwd, "plot_ok.png")]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("MediaTracker surfaces Read-referenced images with origin='read', autoTrigger=false, inline attachment, and matching sourceGroup on overwrite", () => {
  const root = mkdtempSync(join(tmpdir(), "herdr-media-read-"));
  try {
    const cwd = join(root, "cwd");
    const imgDir = join(root, "img");
    mkdirSync(join(cwd, "shots"), { recursive: true });
    mkdirSync(imgDir, { recursive: true });
    const shotPath = join(cwd, "shots", "screen.png");
    writeFileSync(shotPath, png(100, 80, 11));
    // Make it stale (1 hour old) to prove Read tools do NOT require freshness mtime
    const oldDate = new Date(Date.now() - 3600_000);
    utimesSync(shotPath, oldDate, oldDate);

    const tracker = new MediaTracker({ cwd, imageDir: imgDir, generateThumbs: false });
    const readTool: ToolItem = {
      id: "r1",
      kind: "tool",
      ts: Date.now(),
      toolCallId: "rc1",
      name: "read",
      title: "Read shots/screen.png",
      status: "done",
      args: '{"path":"shots/screen.png"}',
      output: "",
      outputTruncated: false,
      detail: { type: "read", path: shotPath },
    };
    const added = tracker.onToolEnded(readTool, "", { live: true });
    assert.equal(added.length, 1);
    assert.equal(readTool.imageFiles?.length, 1, "Read tool gets inline thumbnail attached");

    let snap = tracker.snapshot();
    assert.equal(snap.length, 1);
    assert.equal(snap[0]!.origin, "read");
    assert.equal(snap[0]!.autoTrigger, false);
    assert.match(snap[0]!.sourceGroup ?? "", /^sg-[0-9a-f]{12}$/);
    const sg1 = snap[0]!.sourceGroup;

    // Now overwrite shots/screen.png via a command -> revision 2 shares the exact same sourceGroup!
    const writeCmd: ToolItem = {
      id: "w1",
      kind: "tool",
      ts: Date.now(),
      toolCallId: "wc1",
      name: "bash",
      title: "$ python edit.py shots/screen.png",
      status: "done",
      args: '{"command":"python edit.py shots/screen.png"}',
      output: "Updated shots/screen.png",
      outputTruncated: false,
      detail: { type: "bash", command: "python edit.py shots/screen.png" },
    };
    tracker.noteToolStarted(writeCmd);
    writeFileSync(shotPath, png(100, 80, 88));
    tracker.onToolEnded(writeCmd, "Updated shots/screen.png", { live: true });

    snap = tracker.snapshot();
    assert.equal(snap.length, 2);
    assert.equal(snap[0]!.revision, 1);
    assert.equal(snap[1]!.revision, 2);
    assert.equal(snap[1]!.origin, "command");
    assert.equal(snap[1]!.autoTrigger, true);
    assert.equal(snap[1]!.sourceGroup, sg1, "v1 and v2 share identical opaque sourceGroup");

    tracker.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
