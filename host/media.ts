// Session-wide image media tracker for ChatView Image Gallery.
// Collects images from four sources:
//  1. Explicit tool_ended imageFiles (Claude, Codex, Antigravity media[], Pi, OMP)
//  2. Tier A: image paths referenced in tool output / args / write targets, gated by mtime freshness
//  3. Tier B (live only): bounded cwd scan for newly written image files after silent shell/script runs
//  4. Assistant markdown image blocks and user attachments (origin: "user", autoTrigger: false)
// Deduplicates by SHA-1 byte digest, versions overwrites of the same sourcePath (v1, v2, ...),
// stages copies under `<imageDir>/gallery-<hash16>/<basename>` for GPUI and remote mirroring,
// and optionally generates lightweight <= 480px thumbnails asynchronously via ImageMagick (`magick`).
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { promises as fsp } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { imageSize, MAX_THUMB_DIM_INPUT, MAX_THUMB_PIXELS_INPUT, type ImageFile, type ImageSize } from "./imagesize.ts";
import { isLazyImageRef } from "./image-cache.ts";
import { MAX_PICTURE, pictureFiles } from "./render.ts";
import type { AssistantItem, Item, ToolItem, UserItem } from "./timeline.ts";
import type { LazyImage } from "./providers/types.ts";

export type MediaOrigin = "command" | "tool_result" | "write" | "read" | "markdown" | "user";

export type MediaItem = {
  id: string;
  itemId: string;
  origin: MediaOrigin;
  path: string;
  thumbPath?: string;
  sourcePath?: string;
  /** Opaque revision group key derived from `sourcePath` so `v1`/`v2` pairs match cleanly without exposing paths. */
  sourceGroup?: string;
  /** Additional staged paths (e.g., inline markdown copy or tool_result copy) that share identical bytes. */
  aliases?: string[];
  name: string;
  mimeType: string;
  size: ImageSize | null;
  bytes: number;
  ts: number;
  label?: string;
  revision?: number;
  autoTrigger: boolean;
  /** True while `path` is a deferred `lazy-img://` token not yet materialized on disk. */
  lazy?: boolean;
};

export const MAX_MEDIA_ITEMS = 120;
export const MAX_IMAGES_PER_TOOL = 12;
const MAX_ALIASES_PER_ITEM = 16;
const MAX_THUMB_QUEUE = 64;
const MAX_LABEL_CHARS = 200;

function normalizeMediaMime(raw: string | undefined): string {
  const m = (raw ?? "image/png").trim().toLowerCase().slice(0, 64);
  if (m === "image/jpg") return "image/jpeg";
  if (m === "image/png" || m === "image/jpeg" || m === "image/gif" || m === "image/webp" || m === "image/svg+xml") return m;
  return "image/png";
}

function clampLabel(label: string | undefined): string | undefined {
  if (!label) return undefined;
  return label.length > MAX_LABEL_CHARS ? label.slice(0, MAX_LABEL_CHARS - 1) + "…" : label;
}

function addAlias(item: MediaItem, alias: string): boolean {
  if (!alias || alias === item.path) return false;
  item.aliases ??= [];
  if (item.aliases.includes(alias) || item.aliases.length >= MAX_ALIASES_PER_ITEM) return false;
  item.aliases.push(alias);
  return true;
}

const PICTURE_EXT = /\.(?:png|jpe?g|gif|webp|svg)$/i;
const PICTURE_EXT_ANY = /\.(?:png|jpe?g|gif|webp|svg)(?=[^A-Za-z0-9]|$)/i;
const MAX_SCAN_TEXT = 256 * 1024;
const MAX_CANDIDATES_PER_TOOL = 64;
const TIER_B_MAX_DEPTH = 3;
const TIER_B_MAX_DIRS = 300;
const TIER_B_MAX_ENTRIES = 2500;
const TIER_B_BUDGET_MS = 400;
const TIER_B_MIN_DIM = 24;
const THUMB_THRESHOLD = 640;
const THUMB_MAX_DIM = 480;
const THUMB_CONCURRENCY = 2;
const MAX_SVG_BYTES = 2 * 1024 * 1024;
const MAX_TOOL_STARTS = 16;
const TOOL_START_TTL_MS = 30 * 60 * 1000;
const MAX_PROCESSED_SET = 2048;
const ANSI_CSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "target",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".vite",
  ".cache",
  ".turbo",
  ".venv",
  "venv",
  "__pycache__",
  "coverage",
  ".ovis",
  ".tools",
  ".herdr-chat",
  ".parcel-cache",
]);

const READONLY_CMDS = new Set([
  "ls", "ll", "la", "dir", "find", "fd", "tree",
  "rg", "grep", "egrep", "fgrep", "ag", "ack",
  "cat", "head", "tail", "less", "more", "bat",
  "stat", "file", "wc", "du", "df", "pwd", "which", "type", "whereis",
  "ps", "ss", "lsof", "env", "printenv", "uname", "date", "whoami", "id",
  "echo", "printf", "true", "false", ":", "test", "[",
]);

const READONLY_GIT_SUB = new Set([
  "status", "log", "diff", "show", "branch", "tag", "rev-parse", "ls-files", "remote", "describe", "shortlog", "blame",
]);

const BULK_GIT_SUB = new Set([
  "checkout", "switch", "pull", "merge", "clone", "rebase", "reset", "stash", "submodule", "fetch", "cherry-pick", "restore",
]);

const BULK_PKG_CMDS: Record<string, Set<string>> = {
  npm: new Set(["install", "i", "ci", "update", "up", "add", "uninstall", "rm"]),
  pnpm: new Set(["install", "i", "add", "update", "up", "remove", "rm"]),
  yarn: new Set(["install", "add", "upgrade", "remove"]),
  bun: new Set(["install", "i", "add", "update", "remove"]),
  pip: new Set(["install", "uninstall"]),
  pip3: new Set(["install", "uninstall"]),
  uv: new Set(["sync", "pip", "add", "remove"]),
  cargo: new Set(["fetch", "update", "add"]),
  go: new Set(["mod", "get"]),
  apt: new Set(["install", "upgrade"]),
  "apt-get": new Set(["install", "upgrade"]),
  pacman: new Set(["-S", "-Syu", "-Su"]),
  yay: new Set(["-S", "-Syu", "-Su"]),
  brew: new Set(["install", "upgrade"]),
};

const BULK_ARCHIVE_CMDS = new Set(["tar", "unzip", "7z", "7za", "unrar", "rsync"]);

function sha1Hex(buf: Buffer): string {
  return createHash("sha1").update(buf).digest("hex");
}

function sourceGroupFor(sourcePath: string): string {
  return `sg-${createHash("sha1").update(sourcePath).digest("hex").slice(0, 12)}`;
}

function safeBasename(name: string, fallback: string): string {
  const cleaned = basename(name)
    .replace(/[\x00-\x1f\x7f/\\<>:"|?*]/g, "_")
    .replace(/[\u202a-\u202e\u2066-\u2069]/g, "")
    .trim();
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned.slice(0, 120) : fallback;
}

const MIME_TO_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/svg+xml": ".svg",
};

const MIME_TO_MAGICK_CODER: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpeg",
  "image/gif": "gif",
  "image/webp": "webp",
};

/** Sanitized on-disk staged filename free of ImageMagick metacharacters (`[]:@%` / spaces). */
function safeDiskFilename(displayName: string, mimeType: string): string {
  const ext = MIME_TO_EXT[mimeType] ?? ".png";
  const rawStem = displayName.replace(/\.[^.]+$/, "");
  const cleanStem = rawStem.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "").slice(0, 64) || "image";
  return `${cleanStem}${ext}`;
}

/**
 * Open a regular image file safely with `O_NONBLOCK` + fd-bound `fstatSync` + bounded `readSync`.
 * Prevents FIFO/device-file event-loop hangs and stat-to-read TOCTOU races.
 */
function readRegularImageFile(
  absPath: string,
  maxBytes: number,
  checkStat?: (st: { mtimeMs: number; sig: string; size: bigint }) => boolean,
): { bytes: Buffer; mtimeMs: number; sig: string } | null {
  if (!absPath || absPath.includes("\0")) return null;
  let fd: number | null = null;
  try {
    fd = openSync(absPath, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.size <= 0n || st.size > BigInt(maxBytes)) return null;
    const mtimeMs = Number(st.mtimeMs);
    const sig = fileSig(st);
    if (checkStat && !checkStat({ mtimeMs, sig, size: st.size })) return null;
    const cap = Math.min(maxBytes, Number(st.size)) + 1;
    const buf = Buffer.allocUnsafe(cap);
    let total = 0;
    while (total < cap) {
      const n = readSync(fd, buf, total, cap - total, null);
      if (n <= 0) break;
      total += n;
    }
    if (total === 0 || total > maxBytes) return null;
    return { bytes: buf.subarray(0, total), mtimeMs, sig };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch {}
    }
  }
}

const UNSAFE_SVG_TAG_RE =
  /<\s*(?:[a-z0-9_.-]+:)?(?:script|iframe|object|embed|applet|frame|frameset|meta|link|base|form|input|button|textarea|select|animate\w*|set|handler|listener|audio|video)\b/i;
const UNSAFE_SVG_ATTR_RE = /\bon[a-z]{2,32}\s*=/i;
const UNSAFE_SVG_DECL_RE = /<!\s*(?:doctype|entity)\b|<\?\s*xml-stylesheet\b/i;
const UNSAFE_SVG_URI_RE = /(?:javascript|vbscript)\s*:|data\s*:\s*(?!image\/(?:png|jpeg|jpg|gif|webp)\s*;base64,)/i;
const SVG_ATTR_HREF_RE = /\b(?:xlink:)?(?:href|src|action|formaction)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
const SVG_CSS_URL_RE = /@import\b|\burl\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^)]+))\s*\)/gi;

/** Strict safe-SVG check: preserves safe Mermaid `<foreignObject>` while rejecting active/external/XXE payloads. */
export function isSafeSvg(bytes: Buffer): boolean {
  if (bytes.length === 0 || bytes.length > MAX_SVG_BYTES) return false;
  const text = bytes.toString("utf8").replace(/^\uFEFF/, "");
  if (UNSAFE_SVG_DECL_RE.test(text)) return false;

  // Strip leading whitespace, XML declarations, and XML comments cleanly (linear scan, no ReDoS).
  let pos = 0;
  while (pos < text.length) {
    while (pos < text.length && /\s/.test(text[pos]!)) pos++;
    if (text.startsWith("<?xml", pos)) {
      const end = text.indexOf("?>", pos + 5);
      if (end < 0) return false;
      pos = end + 2;
      continue;
    }
    if (text.startsWith("<!--", pos)) {
      const end = text.indexOf("-->", pos + 4);
      if (end < 0) return false;
      pos = end + 3;
      continue;
    }
    break;
  }
  const rootSlice = text.slice(pos, pos + 64);
  if (!/^<svg(?:[\s>]|$)/i.test(rootSlice)) return false;

  if (UNSAFE_SVG_TAG_RE.test(text)) return false;
  if (UNSAFE_SVG_ATTR_RE.test(text)) return false;
  if (UNSAFE_SVG_URI_RE.test(text)) return false;

  // Reject any href/xlink:href/src pointing outside local `#fragment` or safe raster base64 data URIs,
  // and reject HTML character entities inside URI attributes (prevents `&#x6a;avascript:` bypasses).
  SVG_ATTR_HREF_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SVG_ATTR_HREF_RE.exec(text)) !== null) {
    const val = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (!val) continue;
    if (/&#/.test(val)) return false;
    if (val.startsWith("#")) continue;
    if (/^data:image\/(?:png|jpeg|jpg|gif|webp);base64,[A-Za-z0-9+/=\s]+$/i.test(val)) continue;
    return false;
  }

  // Reject `@import` or CSS `url(...)` pointing outside local `#fragment`.
  SVG_CSS_URL_RE.lastIndex = 0;
  while ((m = SVG_CSS_URL_RE.exec(text)) !== null) {
    if (m[0]!.toLowerCase().startsWith("@import")) return false;
    const val = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (!val || val.startsWith("#")) continue;
    return false;
  }

  return true;
}

/** Sniff image MIME type from file header (and strict safe-SVG check for SVG). */
export function detectMimeType(bytes: Buffer, filePath: string, mimeHint?: string): string | null {
  if (bytes.length === 0 || bytes.length > MAX_PICTURE) return null;
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.length >= 6) {
    const g = bytes.toString("latin1", 0, 6);
    if (g === "GIF87a" || g === "GIF89a") return "image/gif";
  }
  if (bytes.length >= 12 && bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") {
    return "image/webp";
  }
  const isSvgHint = /\.svg$/i.test(filePath) || mimeHint?.toLowerCase() === "image/svg+xml";
  if (isSvgHint && isSafeSvg(bytes)) {
    return "image/svg+xml";
  }
  return null;
}

/** Parse `<svg>` intrinsic dimensions from `viewBox` or numeric `width`/`height` attributes. */
export function svgSize(bytes: Buffer): ImageSize | null {
  const head = bytes.subarray(0, Math.min(bytes.length, 4096)).toString("utf8");
  const m = /<svg\b([^>]*)>/i.exec(head);
  if (!m) return null;
  const attrs = m[1] ?? "";
  const vb = /\bviewBox\s*=\s*["']\s*[-+0-9.eE]+[\s,]+[-+0-9.eE]+[\s,]+([0-9.eE]+)[\s,]+([0-9.eE]+)\s*["']/i.exec(attrs);
  if (vb) {
    const w = Number(vb[1]);
    const h = Number(vb[2]);
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
      return { w: Math.round(w), h: Math.round(h) };
    }
  }
  const wm = /\bwidth\s*=\s*["']\s*([0-9.]+)(?:px)?\s*["']/i.exec(attrs);
  const hm = /\bheight\s*=\s*["']\s*([0-9.]+)(?:px)?\s*["']/i.exec(attrs);
  if (wm && hm) {
    const w = Number(wm[1]);
    const h = Number(hm[1]);
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
      return { w: Math.round(w), h: Math.round(h) };
    }
  }
  return null;
}

/** True when `cmd` is purely read-only inspection or a bulk VCS/package/archive operation. */
export function isExcludedShellCommand(cmd: string, mode: "tierA" | "tierB"): boolean {
  const raw = cmd.trim();
  if (!raw) return true;
  // Strip benign stderr redirections before checking for file output redirects.
  const withoutStdErr = raw.replace(/\b2\s*>\s*(?:&1|\/dev\/null)\b/g, " ");
  const hasOutputRedirect = /(?:^|[^0-9])>>?\s*[^\s&]/.test(withoutStdErr) || /\|\s*tee\b/.test(withoutStdErr);

  const segments = raw.split(/\s*(?:&&|\|\||;)\s*/).map((s) => s.trim()).filter(Boolean);
  if (!segments.length) return true;

  let allReadOnly = !hasOutputRedirect;
  let hasBulk = false;

  for (const seg of segments) {
    // Pipeline segments: check the leading command of each pipe stage
    const pipes = seg.split(/\s*\|\s*/).map((p) => p.trim()).filter(Boolean);
    for (const p of pipes) {
      const tokens = p.split(/\s+/).filter(Boolean);
      let idx = 0;
      while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]!)) idx++;
      if (tokens[idx] === "env") {
        idx++;
        while (idx < tokens.length && (tokens[idx]!.startsWith("-") || tokens[idx]!.includes("="))) idx++;
      }
      if (tokens[idx] === "sudo" || tokens[idx] === "command" || tokens[idx] === "time" || tokens[idx] === "nice") {
        idx++;
        while (idx < tokens.length && tokens[idx]!.startsWith("-")) idx++;
      }
      const bin = tokens[idx] ? basename(tokens[idx]!) : "";
      if (!bin || bin === "cd") continue;

      if (bin === "git") {
        let subIdx = idx + 1;
        while (subIdx < tokens.length && tokens[subIdx]!.startsWith("-")) {
          // Skip value flags like `-C <dir>`, `-c <k=v>`
          if (tokens[subIdx] === "-C" || tokens[subIdx] === "-c" || tokens[subIdx] === "--git-dir" || tokens[subIdx] === "--work-tree") subIdx++;
          subIdx++;
        }
        const sub = tokens[subIdx] ?? "";
        if (BULK_GIT_SUB.has(sub)) hasBulk = true;
        if (!READONLY_GIT_SUB.has(sub)) allReadOnly = false;
        continue;
      }

      const pkgSubs = BULK_PKG_CMDS[bin];
      if (pkgSubs) {
        const sub = tokens[idx + 1] ?? "";
        if (pkgSubs.has(sub) || (bin === "yarn" && !sub)) hasBulk = true;
        allReadOnly = false;
        continue;
      }

      if (BULK_ARCHIVE_CMDS.has(bin)) {
        hasBulk = true;
        allReadOnly = false;
        continue;
      }

      if (!READONLY_CMDS.has(bin)) {
        allReadOnly = false;
      }
    }
  }

  if (allReadOnly) return true;
  if (hasBulk && mode === "tierB") return true;
  // For Tier A, skip bulk VCS/package commands only if they aren't chained with something else
  if (hasBulk && segments.length === 1) return true;
  return false;
}

const FILE_URI_RE = /file:\/\/[^\s"'`<>()[\],;]+?\.(?:png|jpe?g|gif|webp|svg)(?=[\s"'`<>()[\],;]|$)/gi;
const QUOTED_PATH_RE = /(["'`])([^"'`\r\n]{1,400}?\.(?:png|jpe?g|gif|webp|svg))\1/gi;
const UNQUOTED_PATH_RE = /(?:^|[\s([{:=>,])((?:~\/|\/|\.\.?\/|[A-Za-z0-9_@.-]+\/)?[A-Za-z0-9_@.%+-][A-Za-z0-9_@.%+\/-]{0,300}\.(?:png|jpe?g|gif|webp|svg))(?=[\s)\]}:,;!?]|$)/gi;
const SKIP_URL_SCHEME = /^(?:https?|data|blob|mailto|team-asset|javascript):/i;

/** Extract image file paths from free-form text (tool output, args, command line). */
export function extractCandidatePaths(text: string, cwd: string | null, limit = MAX_CANDIDATES_PER_TOOL): string[] {
  if (!text) return [];
  const rawSlice = text.length > MAX_SCAN_TEXT ? text.slice(-MAX_SCAN_TEXT) : text;
  const slice = rawSlice.includes("\x1b") ? rawSlice.replace(ANSI_CSI_RE, "") : rawSlice;
  const out: string[] = [];
  const seen = new Set<string>();

  const pushRaw = (raw: string) => {
    if (out.length >= limit) return;
    let cleaned = raw.trim().replace(/^<|>$/g, "");
    if (!cleaned || SKIP_URL_SCHEME.test(cleaned)) return;
    // Strip common trailing punctuation or escaped JSON quotes
    cleaned = cleaned.replace(/\\+$/, "");
    if (!PICTURE_EXT.test(cleaned)) return;
    for (const abs of pictureFiles(cleaned, cwd)) {
      if (out.length >= limit) break;
      if (!seen.has(abs)) {
        seen.add(abs);
        out.push(abs);
      }
    }
  };

  for (const m of slice.matchAll(FILE_URI_RE)) {
    try {
      const uri = m[0]!;
      if (new URL(uri).host !== "") continue;
      const abs = fileURLToPath(uri);
      if (!seen.has(abs) && out.length < limit) {
        seen.add(abs);
        out.push(abs);
      }
    } catch {}
  }

  for (const m of slice.matchAll(QUOTED_PATH_RE)) {
    const inner = m[2]!;
    if (inner.includes("://") && !/^file:\/\//i.test(inner)) continue;
    pushRaw(inner);
  }

  for (const m of slice.matchAll(UNQUOTED_PATH_RE)) {
    const token = m[1]!;
    if (token.startsWith("//")) continue;
    // Skip URL fragments like `example.com/a.png` preceded by `://`
    const idx = m.index ?? 0;
    const prefix = slice.slice(Math.max(0, idx - 12), idx + (m[0]!.length - token.length));
    if (/:\/\/\S*$/.test(prefix)) continue;
    pushRaw(token);
  }

  return out;
}

function compactLabel(text: string | undefined, max = 64): string | undefined {
  if (!text) return undefined;
  const one = text.replace(/\s+/g, " ").trim();
  if (!one) return undefined;
  return one.length > max ? `${one.slice(0, max - 1).trimEnd()}…` : one;
}

function toolLabel(item: ToolItem): string {
  const title = compactLabel(item.title);
  if (title) return title;
  if (item.detail.type === "bash") return compactLabel(`$ ${item.detail.command}`) ?? item.name;
  if (item.detail.type === "write") return compactLabel(`Write ${basename(item.detail.path)}`) ?? item.name;
  if (item.detail.type === "edit") return compactLabel(`Edit ${basename(item.detail.path)}`) ?? item.name;
  if (item.detail.type === "read") return compactLabel(`Read ${basename(item.detail.path)}`) ?? item.name;
  return compactLabel(item.name) ?? "Tool";
}

function isReadLikeTool(item: ToolItem): boolean {
  if (item.detail.type === "read") return true;
  return /^(?:read|read_file|view_file|view_image)$/i.test(item.name.trim());
}

function toolOrigin(item: ToolItem): MediaOrigin {
  if (item.detail.type === "write" || item.detail.type === "edit") return "write";
  if (item.detail.type === "bash" || item.detail.type === "script") return "command";
  return "tool_result";
}

function canRunTierA(item: ToolItem): boolean {
  switch (item.detail.type) {
    case "bash":
    case "script":
    case "write":
    case "edit":
    case "generic":
    case "agent":
      return true;
    default:
      return false;
  }
}

function canRunTierB(item: ToolItem): boolean {
  return item.detail.type === "bash" || item.detail.type === "script";
}

function fileSig(st: { mtimeNs: bigint; ctimeNs: bigint; size: bigint; ino: bigint }): string {
  return `${st.mtimeNs}:${st.ctimeNs}:${st.size}:${st.ino}`;
}

/** Lightweight synchronous shallow scan of existing image files in `cwd` (used for Tier B baseline). */
function scanCwdImagesSync(cwd: string, budgetMs = 80): Map<string, string> {
  const map = new Map<string, string>();
  if (!cwd) return map;
  const deadline = Date.now() + budgetMs;
  const queue: { dir: string; depth: number }[] = [{ dir: cwd, depth: 0 }];
  let dirs = 0;
  let entries = 0;

  while (queue.length > 0 && dirs < TIER_B_MAX_DIRS && entries < TIER_B_MAX_ENTRIES && Date.now() < deadline) {
    const cur = queue.shift()!;
    dirs++;
    let dirents;
    try {
      dirents = readdirSync(cur.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of dirents) {
      entries++;
      if (entries > TIER_B_MAX_ENTRIES) break;
      const name = d.name;
      if (d.isDirectory()) {
        if (cur.depth < TIER_B_MAX_DEPTH && !SKIP_DIRS.has(name)) {
          queue.push({ dir: join(cur.dir, name), depth: cur.depth + 1 });
        }
        continue;
      }
      if (!d.isFile() || !PICTURE_EXT.test(name)) continue;
      const full = join(cur.dir, name);
      try {
        const st = lstatSync(full, { bigint: true });
        if (st.isFile()) map.set(full, fileSig(st));
      } catch {}
    }
  }
  return map;
}

/** Bounded async shallow walk of `cwd` returning image paths modified inside `[minMtime, maxMtime]` and not in `baseline`. */
async function scanCwdDeltaAsync(
  cwd: string,
  minMtime: number,
  maxMtime: number,
  baseline: Map<string, string>,
): Promise<{ abs: string; mtimeMs: number; sig: string }[]> {
  if (!cwd) return [];
  const deadline = Date.now() + TIER_B_BUDGET_MS;
  const queue: { dir: string; depth: number }[] = [{ dir: cwd, depth: 0 }];
  const found: { abs: string; mtimeMs: number; sig: string }[] = [];
  let dirs = 0;
  let entries = 0;

  while (queue.length > 0 && dirs < TIER_B_MAX_DIRS && entries < TIER_B_MAX_ENTRIES && Date.now() < deadline) {
    const cur = queue.shift()!;
    dirs++;
    let dirents;
    try {
      dirents = await fsp.readdir(cur.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of dirents) {
      entries++;
      if (entries > TIER_B_MAX_ENTRIES) break;
      const name = d.name;
      if (d.isDirectory()) {
        if (cur.depth < TIER_B_MAX_DEPTH && !SKIP_DIRS.has(name)) {
          queue.push({ dir: join(cur.dir, name), depth: cur.depth + 1 });
        }
        continue;
      }
      if (!d.isFile() || !PICTURE_EXT.test(name)) continue;
      const full = join(cur.dir, name);
      try {
        const st = await fsp.lstat(full, { bigint: true });
        if (!st.isFile() || st.size <= 0n || st.size > BigInt(MAX_PICTURE)) continue;
        const sig = fileSig(st);
        if (baseline.get(full) === sig) continue;
        const mtimeMs = Number(st.mtimeMs);
        if (mtimeMs >= minMtime && mtimeMs <= maxMtime) {
          found.push({ abs: full, mtimeMs, sig });
        }
      } catch {}
    }
  }
  found.sort((a, b) => a.mtimeMs - b.mtimeMs || a.abs.localeCompare(b.abs));
  return found;
}

export type MediaTrackerOptions = {
  cwd: string;
  imageDir: string | null;
  log?: (msg: string) => void;
  /** Generate <= 480px thumbnails asynchronously via `magick` when available (default true). */
  generateThumbs?: boolean;
  /** Called when asynchronous work (Tier B scan or thumbnail generation) mutates media or attaches images to a tool. */
  onAsyncUpdate?: (info: { toolId?: string; newToolImages?: ImageFile[] }) => void;
};

type ThumbJob = { mediaId: string; srcPath: string; destPath: string; mimeType: string };

function trimSet(set: Set<string>, max = MAX_PROCESSED_SET): void {
  if (set.size <= max) return;
  const drop = Math.floor(max / 2);
  let i = 0;
  for (const key of set) {
    set.delete(key);
    if (++i >= drop) break;
  }
}

export class MediaTracker {
  private cwd: string;
  private imageDir: string | null;
  private log: (msg: string) => void;
  private generateThumbs: boolean;
  private onAsyncUpdate?: (info: { toolId?: string; newToolImages?: ImageFile[] }) => void;

  private items: MediaItem[] = [];
  /** SHA-1 hex digest (or lazy content key) -> MediaItem (for content deduplication). */
  private byHash = new Map<string, MediaItem>();
  /** Deferred `lazy-img://` token -> MediaItem (updated in place when materialized). */
  private byLazyRef = new Map<string, MediaItem>();
  /** Normalized `sourcePath` -> list of MediaItems in chronological revision order. */
  private bySource = new Map<string, MediaItem[]>();
  /** Tool item id -> host timestamp & baseline captured when tool started. */
  private toolStarts = new Map<string, { startMs: number; baseline: Map<string, string> }>();
  /** Session-level known cwd image signatures (updated across tool runs). */
  private baseline: Map<string, string> = new Map();
  private baselineReady = false;
  private processedTools = new Set<string>();
  private processedUsers = new Set<string>();
  private processedAssistantPaths = new Set<string>();
  private generation = 0;
  private disposed = false;
  private deferThumbs = false;

  private thumbQueue: ThumbJob[] = [];
  private thumbRunning = 0;
  private magickAvailable = true;

  /** True when `items` changed since the last `consumeDirty()` call. */
  dirty = false;

  constructor(opts: MediaTrackerOptions) {
    this.cwd = opts.cwd;
    this.imageDir = opts.imageDir;
    this.log = opts.log ?? (() => {});
    this.generateThumbs = opts.generateThumbs !== false;
    this.onAsyncUpdate = opts.onAsyncUpdate;
  }

  /** Clear all tracked media (called on session switch / timeline replace). */
  reset(): void {
    this.generation++;
    this.items = [];
    this.byHash.clear();
    this.byLazyRef.clear();
    this.bySource.clear();
    this.toolStarts.clear();
    this.processedTools.clear();
    this.processedUsers.clear();
    this.processedAssistantPaths.clear();
    this.thumbQueue.length = 0;
    this.baselineReady = false;
    this.baseline.clear();
    this.deferThumbs = false;
    this.dirty = true;
  }

  dispose(): void {
    this.disposed = true;
    this.generation++;
    this.thumbQueue.length = 0;
  }

  /** Current gallery items (chronological order, capped at `MAX_MEDIA_ITEMS`). */
  snapshot(opts: { lazyImages?: boolean } = {}): MediaItem[] {
    const includeLazy = opts.lazyImages !== false;
    const out: MediaItem[] = [];
    for (const m of this.items) {
      if (!includeLazy && (m.lazy || isLazyImageRef(m.path))) continue;
      const aliases = m.aliases?.length
        ? (includeLazy ? [...m.aliases] : m.aliases.filter((a) => !isLazyImageRef(a)))
        : undefined;
      out.push({
        ...m,
        ...(m.size ? { size: { ...m.size } } : { size: null }),
        ...(aliases?.length ? { aliases } : { aliases: undefined }),
      });
    }
    for (const m of out) if (m.aliases === undefined) delete m.aliases;
    return out;
  }

  consumeDirty(): boolean {
    const was = this.dirty;
    this.dirty = false;
    return was;
  }

  /** All staged on-disk paths (main + thumb) currently referenced by tracked media. */
  referencedPaths(): string[] {
    const out: string[] = [];
    for (const m of this.items) {
      if (!isLazyImageRef(m.path)) out.push(m.path);
      if (m.thumbPath && !isLazyImageRef(m.thumbPath)) out.push(m.thumbPath);
    }
    return out;
  }

  private ensureBaseline(): Map<string, string> {
    if (!this.baselineReady) {
      this.baseline = scanCwdImagesSync(this.cwd);
      this.baselineReady = true;
    }
    return this.baseline;
  }

  /** Record host start time and baseline when a tool begins running live. */
  noteToolStarted(item: ToolItem): void {
    if (this.toolStarts.has(item.id)) return;
    const startMs = Date.now();
    // Prune stale entries from aborted/lost tools so baseline Maps cannot leak indefinitely.
    for (const [id, entry] of this.toolStarts) {
      if (startMs - entry.startMs > TOOL_START_TTL_MS) this.toolStarts.delete(id);
    }
    while (this.toolStarts.size >= MAX_TOOL_STARTS) {
      const oldest = this.toolStarts.keys().next().value;
      if (oldest === undefined) break;
      this.toolStarts.delete(oldest);
    }
    let base: Map<string, string>;
    if (canRunTierB(item)) {
      base = scanCwdImagesSync(this.cwd);
      this.baseline = base;
      this.baselineReady = true;
    } else {
      base = this.baseline;
    }
    this.toolStarts.set(item.id, { startMs, baseline: new Map(base) });
  }

  /** Rebuild gallery metadata from a loaded history timeline (no Tier B live scan; deferred images stay zero-I/O). */
  rebuildHistory(
    timelineItems: Item[],
    fullOutputOf: (id: string) => string | undefined,
    prepareAssistant?: (it: AssistantItem) => void,
    lazyLookup?: (ref: string) => LazyImage | undefined,
  ): void {
    this.reset();
    this.deferThumbs = true;
    try {
      for (const it of timelineItems) {
        if (it.kind === "user") {
          this.onUserItem(it, lazyLookup);
        } else if (it.kind === "tool") {
          if (it.status === "done" || it.status === "error" || it.status === "declined") {
            this.onToolEnded(it, fullOutputOf(it.id) ?? it.output, { live: false, lazyLookup });
          }
        } else if (it.kind === "assistant" && !it.streaming) {
          if (prepareAssistant && !it.blocks && (it.text.includes("![") || PICTURE_EXT_ANY.test(it.text))) {
            prepareAssistant(it);
          }
          this.onAssistantItem(it);
        }
      }
    } finally {
      this.deferThumbs = false;
    }
    // Enqueue thumbnails only for surviving non-lazy items (never for items evicted during history scan).
    for (const [hash, m] of this.byHash) {
      if (!m.lazy && !m.thumbPath) this.maybeEnqueueThumb(m, hash);
    }
    // Capture post-history baseline so subsequent live commands don't re-discover pre-existing files.
    this.baseline = scanCwdImagesSync(this.cwd);
    this.baselineReady = true;
  }

  /** Updates a deferred gallery item in place once its `lazy-img://` ref has been materialized on disk. */
  resolveLazy(
    ref: string,
    mat: { path: string; thumbPath?: string | null; size?: ImageSize | null; bytes?: number; mimeType?: string; contentHash?: string },
  ): boolean {
    const m = this.byLazyRef.get(ref);
    if (!m) return false;
    this.byLazyRef.delete(ref);
    // If raw bytes match an already-tracked item (e.g. a bash/markdown output), merge cleanly instead of duplicating.
    const dup = mat.contentHash ? this.byHash.get(mat.contentHash) : undefined;
    if (dup && dup !== m) {
      addAlias(dup, mat.path);
      if (!dup.thumbPath && mat.thumbPath) dup.thumbPath = mat.thumbPath;
      if ((dup.origin === "user" || dup.origin === "read") && m.origin !== "user" && m.origin !== "read") {
        dup.origin = m.origin;
        dup.autoTrigger = dup.autoTrigger || m.autoTrigger;
      }
      const idx = this.items.indexOf(m);
      if (idx >= 0) this.items.splice(idx, 1);
      for (const [h, item] of this.byHash) if (item === m) this.byHash.delete(h);
      for (const [r, item] of this.byLazyRef) if (item === m) this.byLazyRef.set(r, dup);
      if (this.thumbQueue.length) this.thumbQueue = this.thumbQueue.filter((j) => j.mediaId !== m.id);
      if (m.sourcePath) {
        const list = this.bySource.get(m.sourcePath);
        if (list) {
          const next = list.filter((x) => x !== m);
          if (next.length) this.bySource.set(m.sourcePath, next);
          else this.bySource.delete(m.sourcePath);
        }
      }
      this.dirty = true;
      return true;
    }
    if (m.path === ref) {
      m.path = mat.path;
    } else if (isLazyImageRef(m.path)) {
      // Alias resolved before primary lazy ref: promote concrete path to `m.path` so `m` never stays lazy with `m.lazy` cleared.
      m.path = mat.path;
      if (m.aliases) {
        m.aliases = m.aliases.filter((a) => a !== ref && a !== mat.path);
        if (!m.aliases.length) delete m.aliases;
      }
    } else if (m.aliases) {
      const i = m.aliases.indexOf(ref);
      if (i >= 0) {
        if (mat.path === m.path || m.aliases.includes(mat.path)) m.aliases.splice(i, 1);
        else m.aliases[i] = mat.path;
        if (!m.aliases.length) delete m.aliases;
      }
    }
    if (mat.thumbPath) m.thumbPath = mat.thumbPath;
    if (mat.size) m.size = mat.size;
    if (typeof mat.bytes === "number" && mat.bytes > 0) m.bytes = mat.bytes;
    if (mat.mimeType) m.mimeType = normalizeMediaMime(mat.mimeType);
    if (mat.contentHash) this.byHash.set(mat.contentHash, m);
    if (!isLazyImageRef(m.path)) delete m.lazy;
    this.dirty = true;
    return true;
  }

  /** Track user-attached images (`origin: "user"`, `autoTrigger: false`). */
  onUserItem(item: UserItem, lazyLookup?: (ref: string) => LazyImage | undefined): void {
    if (!item.imageFiles?.length || this.processedUsers.has(item.id)) return;
    this.processedUsers.add(item.id);
    for (const f of item.imageFiles) {
      if (isLazyImageRef(f.path)) {
        const lazy = lazyLookup?.(f.path);
        if (lazy) {
          this.ingestLazyImage({
            ref: f.path,
            lazy,
            itemId: item.id,
            origin: "user",
            name: safeBasename(lazy.name ?? lazy.sourcePath ?? f.path, "attachment.png"),
            ts: item.ts,
            label: "User attachment",
            autoTrigger: false,
          });
        }
        continue;
      }
      this.ingestStagedFile({
        stagedPath: f.path,
        thumbPath: f.thumbPath ?? undefined,
        itemId: item.id,
        origin: "user",
        name: safeBasename(f.path, "attachment.png"),
        ts: item.ts,
        label: "User attachment",
        autoTrigger: false,
      });
    }
  }

  /** Track finalized assistant markdown image blocks (`origin: "markdown"`, `autoTrigger: true`). */
  onAssistantItem(item: AssistantItem): void {
    if (item.streaming || !item.blocks?.length) return;
    for (const b of item.blocks) {
      if (b.type !== "image" || !b.path) continue;
      const key = `${item.id}:${b.path}`;
      if (this.processedAssistantPaths.has(key)) continue;
      this.processedAssistantPaths.add(key);
      const sourcePath = pictureFiles(b.src, this.cwd)[0];
      const name = safeBasename(b.path, safeBasename(b.alt || "image.png", "image.png"));
      this.ingestStagedFile({
        stagedPath: b.path,
        sourcePath,
        itemId: item.id,
        origin: "markdown",
        name,
        ts: item.ts,
        label: b.alt ? compactLabel(b.alt) : undefined,
        autoTrigger: true,
      });
    }
  }

  /**
   * Process a finished tool item:
   * - Source 1: explicit `tool.imageFiles`
   * - Source 2 (Tier A): image paths in output / detail / args passing the mtime freshness gate
   * - Source 3 (Tier B, live only): async bounded cwd scan if a shell/script tool had no Tier A hits
   * Returns any newly discovered staged `ImageFile`s that were also appended onto `item.imageFiles`.
   */
  onToolEnded(item: ToolItem, fullOutput: string, opts: { live: boolean; lazyLookup?: (ref: string) => LazyImage | undefined }): ImageFile[] {
    if (this.processedTools.has(item.id)) return [];
    this.processedTools.add(item.id);

    const startInfo = this.toolStarts.get(item.id);
    this.toolStarts.delete(item.id);

    const endMs = opts.live ? Date.now() : item.ts + (item.durationMs ?? 0);
    const startMs = startInfo?.startMs ?? (item.ts - (opts.live ? 2000 : 0));
    const label = toolLabel(item);
    const addedToolFiles: ImageFile[] = [];

    // Source 1: explicit tool_result imageFiles (saved under imageDir / image-cache or deferred lazy-img:// refs).
    const readTool = isReadLikeTool(item);
    const hadEmbeddedImages = Boolean(item.imageFiles?.length);
    if (item.imageFiles?.length) {
      const sourceHint = item.detail.type === "read" || item.detail.type === "write" || item.detail.type === "edit"
        ? item.detail.path
        : undefined;
      for (const f of item.imageFiles) {
        const displayName = sourceHint && item.imageFiles.length === 1
          ? safeBasename(sourceHint, safeBasename(f.path, "image.png"))
          : safeBasename(f.path, "image.png");
        if (isLazyImageRef(f.path)) {
          const lazy = opts.lazyLookup?.(f.path);
          if (lazy) {
            this.ingestLazyImage({
              ref: f.path,
              lazy,
              sourcePath: sourceHint && item.imageFiles.length === 1 ? sourceHint : lazy.sourcePath,
              itemId: item.id,
              origin: readTool ? "read" : "tool_result",
              name: displayName,
              ts: endMs,
              label,
              autoTrigger: !readTool,
            });
          }
          continue;
        }
        this.ingestStagedFile({
          stagedPath: f.path,
          thumbPath: f.thumbPath ?? undefined,
          sourcePath: sourceHint && item.imageFiles.length === 1 ? sourceHint : undefined,
          itemId: item.id,
          origin: readTool ? "read" : "tool_result",
          name: displayName,
          ts: endMs,
          label,
          autoTrigger: !readTool,
        });
      }
    }

    // Referenced / read images: only scan disk when the Read tool did not already embed image data.
    if (item.status !== "declined" && readTool) {
      if (hadEmbeddedImages) return addedToolFiles;
      const readCands: string[] = [];
      const seenRead = new Set<string>();
      const addReadCand = (p: string) => {
        if (readCands.length >= MAX_IMAGES_PER_TOOL) return;
        const abs = p.startsWith("~/") ? join(homedir(), p.slice(2)) : isAbsolute(p) ? p : resolve(this.cwd, p);
        if (!PICTURE_EXT.test(abs) || seenRead.has(abs)) return;
        seenRead.add(abs);
        readCands.push(abs);
      };
      if (item.detail.type === "read" && item.detail.path) addReadCand(item.detail.path);
      if (item.args) {
        for (const p of extractCandidatePaths(item.args, this.cwd, MAX_IMAGES_PER_TOOL)) addReadCand(p);
      }
      for (const abs of readCands) {
        const loaded = readRegularImageFile(abs, MAX_PICTURE);
        if (!loaded) continue;
        const res = this.ingestDiskFile({
          absPath: abs,
          itemId: item.id,
          origin: "read",
          ts: endMs,
          label,
          autoTrigger: false,
          preloadedBytes: loaded.bytes,
        });
        if (res && this.attachToTool(item, res.stagedPath, res.size)) {
          addedToolFiles.push({ path: res.stagedPath, size: res.size });
        }
      }
      return addedToolFiles;
    }

    if (item.status === "declined" || !canRunTierA(item)) return addedToolFiles;

    const cmdText = item.detail.type === "bash" ? item.detail.command : "";
    if (item.detail.type === "bash" && isExcludedShellCommand(cmdText, "tierA")) {
      return addedToolFiles;
    }

    // Source 2: Tier A candidate path extraction (output first, then explicit write/edit target, then args/command).
    const candidates: string[] = [];
    const seenCand = new Set<string>();
    const addCand = (p: string) => {
      if (candidates.length >= MAX_CANDIDATES_PER_TOOL) return;
      const abs = p.startsWith("~/") ? join(homedir(), p.slice(2)) : isAbsolute(p) ? p : resolve(this.cwd, p);
      if (!PICTURE_EXT.test(abs) || seenCand.has(abs)) return;
      seenCand.add(abs);
      candidates.push(abs);
    };

    for (const p of extractCandidatePaths(fullOutput, this.cwd, MAX_CANDIDATES_PER_TOOL)) addCand(p);
    if (item.detail.type === "write" || item.detail.type === "edit") {
      addCand(item.detail.path);
    } else if (item.detail.type === "bash") {
      for (const p of extractCandidatePaths(item.detail.command, this.cwd, MAX_CANDIDATES_PER_TOOL)) addCand(p);
    } else if (item.detail.type === "script") {
      for (const p of extractCandidatePaths(item.detail.code, this.cwd, MAX_CANDIDATES_PER_TOOL)) addCand(p);
    }
    if (item.args) {
      for (const p of extractCandidatePaths(item.args, this.cwd, MAX_CANDIDATES_PER_TOOL)) addCand(p);
    }

    const explicitWriteTarget = item.detail.type === "write" || item.detail.type === "edit"
      ? resolve(this.cwd, item.detail.path)
      : null;

    const minMtime = opts.live ? startMs - 2000 : item.ts - 5000;
    const maxMtime = opts.live ? endMs + 5000 : item.ts + Math.max(item.durationMs ?? 0, 120_000);
    const origin = toolOrigin(item);

    let tierAHits = 0;
    for (const abs of candidates) {
      if (tierAHits >= MAX_IMAGES_PER_TOOL) break;
      const isWriteTarget = explicitWriteTarget !== null && abs === explicitWriteTarget;
      const loaded = readRegularImageFile(abs, MAX_PICTURE, (st) => {
        // History write/edit targets are accepted even if modified slightly later; all other paths must satisfy the freshness window.
        if (!isWriteTarget || opts.live) {
          if (st.mtimeMs < minMtime || st.mtimeMs > maxMtime) return false;
        }
        // If we have a live pre-command baseline and an untracked file did not change at all since before the tool ran, skip it.
        // Tracked files (`bySource.has(abs)`) are always re-hashed in case they were overwritten within the same filesystem tick.
        if (opts.live && startInfo && !isWriteTarget && !this.bySource.has(abs)) {
          if (startInfo.baseline.get(abs) === st.sig) return false;
        }
        return true;
      });
      if (!loaded) continue;
      const res = this.ingestDiskFile({
        absPath: abs,
        itemId: item.id,
        origin: isWriteTarget ? "write" : origin,
        ts: Math.round(loaded.mtimeMs) || endMs,
        label,
        autoTrigger: true,
        preloadedBytes: loaded.bytes,
      });
      if (res) {
        tierAHits++;
        this.baseline.set(abs, loaded.sig);
        if (this.attachToTool(item, res.stagedPath, res.size)) {
          addedToolFiles.push({ path: res.stagedPath, size: res.size });
        }
      }
    }

    // Source 3: Tier B async cwd delta scan for live silent shell/script commands.
    if (opts.live && tierAHits === 0 && canRunTierB(item)) {
      if (item.detail.type === "bash" && isExcludedShellCommand(cmdText, "tierB")) {
        return addedToolFiles;
      }
      const gen = this.generation;
      const base = startInfo?.baseline ?? this.ensureBaseline();
      // Tight lower bound when we captured host startMs, with 50ms cushion for CLOCK_REALTIME_COARSE.
      const tierBMin = startInfo ? startInfo.startMs - 50 : startMs - 2000;
      const tierBMax = endMs + 2000;
      void scanCwdDeltaAsync(this.cwd, tierBMin, tierBMax, base).then((found) => {
        if (this.disposed || gen !== this.generation || !found.length) return;
        const asyncAdded: ImageFile[] = [];
        let count = 0;
        for (const f of found) {
          if (count >= MAX_IMAGES_PER_TOOL) break;
          const res = this.ingestDiskFile({
            absPath: f.abs,
            itemId: item.id,
            origin: "command",
            ts: Math.round(f.mtimeMs) || endMs,
            label,
            autoTrigger: true,
            minDim: TIER_B_MIN_DIM,
          });
          this.baseline.set(f.abs, f.sig);
          if (res) {
            count++;
            if (this.attachToTool(item, res.stagedPath, res.size)) {
              asyncAdded.push({ path: res.stagedPath, size: res.size });
            }
          }
        }
        if (asyncAdded.length || this.dirty) {
          this.onAsyncUpdate?.({ toolId: item.id, newToolImages: asyncAdded });
        }
      }).catch((e) => {
        this.log(`media tier B scan failed: ${e instanceof Error ? e.message : String(e)}`);
      });
    }

    return addedToolFiles;
  }

  private attachToTool(item: ToolItem, stagedPath: string, size: ImageSize | null): boolean {
    const existing = item.imageFiles ?? [];
    if (existing.some((f) => f.path === stagedPath)) return false;
    if (existing.length >= MAX_IMAGES_PER_TOOL) return false;
    item.imageFiles = [...existing, { path: stagedPath, size }];
    return true;
  }

  /** Registers a deferred `LazyImage` in gallery metadata with zero disk I/O and zero thumbnailing. */
  private ingestLazyImage(p: {
    ref: string;
    lazy: LazyImage;
    sourcePath?: string;
    itemId: string;
    origin: MediaOrigin;
    name: string;
    ts: number;
    label?: string;
    autoTrigger: boolean;
  }): MediaItem {
    const hash = p.lazy.key;
    const existing = this.byHash.get(hash);
    if (existing) {
      let changed = false;
      if (addAlias(existing, p.ref)) changed = true;
      this.byLazyRef.set(p.ref, existing);
      if ((existing.origin === "user" || existing.origin === "read") && p.origin !== "user" && p.origin !== "read") {
        existing.origin = p.origin;
        existing.autoTrigger = existing.autoTrigger || p.autoTrigger;
        changed = true;
      }
      if (!existing.sourcePath && p.sourcePath) {
        existing.sourcePath = p.sourcePath;
        existing.sourceGroup = sourceGroupFor(p.sourcePath);
        changed = true;
      }
      if (changed) this.dirty = true;
      return existing;
    }

    const item = this.recordNew({
      hash,
      stagedPath: p.ref,
      sourcePath: p.sourcePath,
      itemId: p.itemId,
      origin: p.origin,
      name: p.name,
      mimeType: normalizeMediaMime(p.lazy.mimeType),
      size: p.lazy.size,
      bytes: p.lazy.bytes,
      ts: p.ts,
      label: clampLabel(p.label),
      autoTrigger: p.autoTrigger,
      lazy: true,
    });
    // Register `byLazyRef` ONLY if the new item survived `recordNew()` eviction.
    if (this.items.includes(item)) {
      this.byLazyRef.set(p.ref, item);
    }
    return item;
  }

  private ingestStagedFile(p: {
    stagedPath: string;
    thumbPath?: string;
    sourcePath?: string;
    itemId: string;
    origin: MediaOrigin;
    name: string;
    ts: number;
    label?: string;
    autoTrigger: boolean;
  }): { item: MediaItem; stagedPath: string; size: ImageSize | null } | null {
    const loaded = readRegularImageFile(p.stagedPath, MAX_PICTURE);
    if (!loaded) return null;
    const bytes = loaded.bytes;
    const mimeType = detectMimeType(bytes, p.stagedPath);
    if (!mimeType) return null;
    const size = mimeType === "image/svg+xml" ? svgSize(bytes) : imageSize(bytes);
    if (mimeType !== "image/svg+xml" && !size) return null;

    const hash = sha1Hex(bytes);
    const existing = this.byHash.get(hash);
    if (existing) {
      let changed = false;
      if (addAlias(existing, p.stagedPath)) changed = true;
      if (!existing.thumbPath && p.thumbPath) {
        existing.thumbPath = p.thumbPath;
        changed = true;
      }
      // Upgrade metadata if a richer source arrives (e.g., command/markdown with real filename vs user/read).
      if ((existing.origin === "user" || existing.origin === "read") && p.origin !== "user" && p.origin !== "read") {
        existing.origin = p.origin;
        existing.autoTrigger = existing.autoTrigger || p.autoTrigger;
        changed = true;
      }
      if (!existing.sourcePath && p.sourcePath) {
        existing.sourcePath = p.sourcePath;
        existing.sourceGroup = sourceGroupFor(p.sourcePath);
        changed = true;
      } else if (existing.sourcePath && !existing.sourceGroup) {
        existing.sourceGroup = sourceGroupFor(existing.sourcePath);
        changed = true;
      }
      if (changed) this.dirty = true;
      return { item: existing, stagedPath: existing.path, size: existing.size };
    }

    const item = this.recordNew({
      hash,
      stagedPath: p.stagedPath,
      thumbPath: p.thumbPath,
      sourcePath: p.sourcePath,
      itemId: p.itemId,
      origin: p.origin,
      name: p.name,
      mimeType,
      size,
      bytes: bytes.length,
      ts: p.ts,
      label: p.label,
      autoTrigger: p.autoTrigger,
    });
    return { item, stagedPath: item.path, size: item.size };
  }

  private ingestDiskFile(p: {
    absPath: string;
    itemId: string;
    origin: MediaOrigin;
    ts: number;
    label?: string;
    autoTrigger: boolean;
    minDim?: number;
    preloadedBytes?: Buffer;
  }): { item: MediaItem; stagedPath: string; size: ImageSize | null } | null {
    const bytes = p.preloadedBytes ?? readRegularImageFile(p.absPath, MAX_PICTURE)?.bytes ?? null;
    if (!bytes) return null;
    const mimeType = detectMimeType(bytes, p.absPath);
    if (!mimeType) return null;
    const size = mimeType === "image/svg+xml" ? svgSize(bytes) : imageSize(bytes);
    if (mimeType !== "image/svg+xml" && !size) return null;
    if (p.minDim && size && (size.w < p.minDim || size.h < p.minDim)) return null;

    const hash = sha1Hex(bytes);
    const existing = this.byHash.get(hash);
    if (existing) {
      let changed = false;
      if (!existing.sourcePath) {
        existing.sourcePath = p.absPath;
        existing.sourceGroup = sourceGroupFor(p.absPath);
        changed = true;
      } else if (!existing.sourceGroup) {
        existing.sourceGroup = sourceGroupFor(existing.sourcePath);
        changed = true;
      }
      if (
        (existing.origin === "tool_result" || existing.origin === "read" || existing.origin === "user") &&
        (p.origin === "command" || p.origin === "write")
      ) {
        existing.origin = p.origin;
        existing.autoTrigger = existing.autoTrigger || p.autoTrigger;
        existing.name = safeBasename(p.absPath, existing.name);
        if (p.label) existing.label = p.label;
        changed = true;
      }
      if (changed) this.dirty = true;
      return { item: existing, stagedPath: existing.path, size: existing.size };
    }

    const name = safeBasename(p.absPath, `image${MIME_TO_EXT[mimeType] ?? ".png"}`);
    const diskName = safeDiskFilename(name, mimeType);
    let stagedPath: string;
    if (this.imageDir) {
      const staged = this.stageBytes(hash, diskName, bytes);
      // Fail closed when gallery staging fails (e.g. ENOSPC): never attach the user's original path as a staged copy.
      if (!staged) return null;
      stagedPath = staged;
    } else {
      stagedPath = p.absPath;
    }

    const item = this.recordNew({
      hash,
      stagedPath,
      sourcePath: p.absPath,
      itemId: p.itemId,
      origin: p.origin,
      name,
      mimeType,
      size,
      bytes: bytes.length,
      ts: p.ts,
      label: clampLabel(p.label),
      autoTrigger: p.autoTrigger,
    });
    return { item, stagedPath: item.path, size: item.size };
  }

  private stageBytes(hash: string, diskName: string, bytes: Buffer): string | null {
    if (!this.imageDir) return null;
    try {
      const folder = join(this.imageDir, `gallery-${hash.slice(0, 16)}`);
      const dest = join(folder, diskName);
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      try {
        const st = lstatSync(dest);
        if (st.isSymbolicLink() || !st.isFile()) return null;
        if (st.size > 0) return dest;
      } catch {}
      const tmp = join(folder, `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`);
      writeFileSync(tmp, bytes, { mode: 0o600, flag: "wx" });
      try { chmodSync(tmp, 0o600); } catch {}
      try {
        renameSync(tmp, dest);
      } catch {
        try { rmSync(tmp, { force: true }); } catch {}
        try {
          const st = lstatSync(dest);
          if (st.isFile() && st.size > 0) return dest;
        } catch {}
        return null;
      }
      return dest;
    } catch (e) {
      this.log(`media stage failed: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }

  private recordNew(p: {
    hash: string;
    stagedPath: string;
    thumbPath?: string;
    sourcePath?: string;
    itemId: string;
    origin: MediaOrigin;
    name: string;
    mimeType: string;
    size: ImageSize | null;
    bytes: number;
    ts: number;
    label?: string;
    autoTrigger: boolean;
    lazy?: boolean;
  }): MediaItem {
    let revision: number | undefined;
    if (p.sourcePath) {
      const prev = this.bySource.get(p.sourcePath);
      if (prev && prev.length > 0) {
        if (prev.length === 1 && prev[0]!.revision === undefined) {
          prev[0]!.revision = 1;
        }
        revision = prev.length + 1;
      }
    }

    const item: MediaItem = {
      id: `m-${p.hash.slice(0, 16)}`,
      itemId: p.itemId,
      origin: p.origin,
      path: p.stagedPath,
      ...(p.thumbPath ? { thumbPath: p.thumbPath } : {}),
      ...(p.sourcePath ? { sourcePath: p.sourcePath, sourceGroup: sourceGroupFor(p.sourcePath) } : {}),
      name: safeBasename(p.name, "image.png"),
      mimeType: normalizeMediaMime(p.mimeType),
      size: p.size,
      bytes: p.bytes,
      ts: p.ts,
      ...(clampLabel(p.label) ? { label: clampLabel(p.label) } : {}),
      ...(revision !== undefined ? { revision } : {}),
      autoTrigger: p.autoTrigger,
      ...(p.lazy ? { lazy: true } : {}),
    };

    this.items.push(item);
    this.byHash.set(p.hash, item);
    if (p.sourcePath) {
      const list = this.bySource.get(p.sourcePath) ?? [];
      list.push(item);
      this.bySource.set(p.sourcePath, list);
    }

    // Cap list length to protect QuickJS heap & snapshot size.
    // Prefer evicting non-output references (read/user) before evicting produced outputs.
    while (this.items.length > MAX_MEDIA_ITEMS) {
      const nonOutIdx = this.items.findIndex((m) => !m.autoTrigger);
      const dropIdx = nonOutIdx >= 0 ? nonOutIdx : 0;
      const dropped = this.items.splice(dropIdx, 1)[0]!;
      // Remove EVERY hash key (lazy key + raw contentHash) pointing to the evicted item.
      for (const [h, m] of this.byHash) {
        if (m === dropped) this.byHash.delete(h);
      }
      for (const [ref, m] of this.byLazyRef) {
        if (m === dropped) this.byLazyRef.delete(ref);
      }
      if (this.thumbQueue.length) {
        this.thumbQueue = this.thumbQueue.filter((j) => j.mediaId !== dropped.id);
      }
      if (dropped.sourcePath) {
        const list = this.bySource.get(dropped.sourcePath);
        if (list) {
          const next = list.filter((x) => x !== dropped);
          if (next.length) this.bySource.set(dropped.sourcePath, next);
          else this.bySource.delete(dropped.sourcePath);
        }
      }
    }

    trimSet(this.processedTools);
    trimSet(this.processedUsers);
    trimSet(this.processedAssistantPaths);

    this.dirty = true;
    if (!item.lazy && !item.thumbPath && !this.deferThumbs) {
      this.maybeEnqueueThumb(item, p.hash);
    }
    return item;
  }

  private maybeEnqueueThumb(item: MediaItem, hash: string): void {
    if (!this.generateThumbs || !this.magickAvailable || !this.imageDir || item.lazy || item.thumbPath) return;
    if (item.mimeType === "image/svg+xml") return;
    if (!MIME_TO_MAGICK_CODER[item.mimeType]) return;
    if (!item.size || (item.size.w <= THUMB_THRESHOLD && item.size.h <= THUMB_THRESHOLD)) return;
    if (item.size.w > MAX_THUMB_DIM_INPUT || item.size.h > MAX_THUMB_DIM_INPUT || item.size.w * item.size.h > MAX_THUMB_PIXELS_INPUT) return;
    // Refuse to pass any path containing ImageMagick metacharacters (`[]:@%` / control chars).
    if (/[\x00-\x1f[\]:@%]/.test(item.path)) return;
    if (this.thumbQueue.length >= MAX_THUMB_QUEUE) return;

    const ext = item.mimeType === "image/jpeg" ? "jpg" : "png";
    const folder = join(this.imageDir, `gallery-${hash.slice(0, 16)}`);
    const destPath = join(folder, `thumb.${ext}`);
    try {
      const st = lstatSync(destPath);
      if (st.isSymbolicLink() || !st.isFile()) return;
      if (st.size > 0) {
        item.thumbPath = destPath;
        return;
      }
    } catch {}
    this.thumbQueue.push({ mediaId: item.id, srcPath: item.path, destPath, mimeType: item.mimeType });
    this.pumpThumbQueue();
  }

  private pumpThumbQueue(): void {
    if (this.disposed || !this.magickAvailable) return;
    while (this.thumbRunning < THUMB_CONCURRENCY && this.thumbQueue.length > 0) {
      const job = this.thumbQueue.shift()!;
      const gen = this.generation;
      const coder = MIME_TO_MAGICK_CODER[job.mimeType];
      if (!coder || /[\x00-\x1f[\]:@%]/.test(job.srcPath)) continue;
      this.thumbRunning++;
      try {
        mkdirSync(dirname(job.destPath), { recursive: true, mode: 0o700 });
      } catch {
        this.thumbRunning--;
        continue;
      }
      const tmpPath = `${job.destPath}.tmp.${process.pid}.${Date.now()}`;
      const inputSpec = job.mimeType === "image/gif" || job.mimeType === "image/webp"
        ? `${coder}:${job.srcPath}[0]`
        : `${coder}:${job.srcPath}`;
      const outCoder = job.destPath.endsWith(".jpg") ? "jpeg" : "png";
      const args = [
        "-limit", "memory", "128MiB",
        "-limit", "map", "256MiB",
        "-limit", "disk", "256MiB",
        "-limit", "area", "128MiB",
        "-limit", "width", String(MAX_THUMB_DIM_INPUT),
        "-limit", "height", String(MAX_THUMB_DIM_INPUT),
        "-limit", "time", "6",
        inputSpec,
        "-auto-orient",
        "-thumbnail",
        `${THUMB_MAX_DIM}x${THUMB_MAX_DIM}>`,
        "-strip",
        ...(job.destPath.endsWith(".jpg") ? ["-quality", "82"] : []),
        `${outCoder}:${tmpPath}`,
      ];
      execFile("magick", args, { timeout: 8000 }, (err) => {
        this.thumbRunning--;
        if (err) {
          try { rmSync(tmpPath, { force: true }); } catch {}
          if ((err as NodeJS.ErrnoException).code === "ENOENT") {
            this.magickAvailable = false;
            this.thumbQueue.length = 0;
          }
        } else if (!this.disposed && gen === this.generation) {
          try {
            try {
              const dstSt = lstatSync(job.destPath);
              if (dstSt.isSymbolicLink() || !dstSt.isFile()) {
                try { rmSync(tmpPath, { force: true }); } catch {}
                this.pumpThumbQueue();
                return;
              }
            } catch {}
            try { chmodSync(tmpPath, 0o600); } catch {}
            renameSync(tmpPath, job.destPath);
            try { chmodSync(job.destPath, 0o600); } catch {}
            const target = this.items.find((m) => m.id === job.mediaId);
            if (target && !target.thumbPath) {
              target.thumbPath = job.destPath;
              this.dirty = true;
              this.onAsyncUpdate?.({});
            }
          } catch {
            try { rmSync(tmpPath, { force: true }); } catch {}
          }
        } else {
          try { rmSync(tmpPath, { force: true }); } catch {}
        }
        this.pumpThumbQueue();
      });
    }
  }
}
