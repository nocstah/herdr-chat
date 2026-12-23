// Persistent, content-addressed, LRU-bounded disk cache for deferred transcript
// images and their lightweight <= 480px thumbnails.
//
// Lives under `<stateDir>/image-cache/` (shared across restarts and chats, never
// wiped on host boot like `<stateDir>/images/<chatId>/`). Each entry is keyed by
// a sanitized hex digest (`<key32>.<ext>` and optional `<key32>.thumb.<ext>`),
// written atomically with 0o600 permissions, validated with O_NOFOLLOW + raster
// header sniffing, and pruned strictly within an explicit managed-name allowlist.
import { execFile } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  futimesSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import {
  base64DecodedBytes,
  imageSize,
  imageSizeFromBase64,
  MAX_IMAGE_DIM,
  MAX_IMAGE_PIXELS,
  MAX_THUMB_DIM_INPUT,
  MAX_THUMB_PIXELS_INPUT,
  type ImageSize,
} from "./imagesize.ts";
import { readLineSlice } from "./jsonl.ts";
import { detectMimeType } from "./media.ts";
import { MAX_PICTURE } from "./render.ts";
import { createLazyImage, type LazyImage } from "./providers/types.ts";

export const LAZY_IMAGE_PREFIX = "lazy-img://";

export const DEFAULT_CACHE_MAX_BYTES = 256 * 1024 * 1024; // 256 MiB
export const DEFAULT_CACHE_MAX_FILES = 600;
export const DEFAULT_CACHE_MAX_AGE_MS = 14 * 24 * 3600_000; // 14 days
const THUMB_THRESHOLD = 640;
const THUMB_MAX_DIM = 480;
const THUMB_CONCURRENCY = 2;
const MAX_THUMB_QUEUE = 64;
const PRUNE_INTERVAL_MS = 30_000;
const TOUCH_INTERVAL_MS = 60_000;
const STALE_TMP_MS = 60_000;
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;

/** Strict allowlist of cache filenames owned by ImageCache — unrelated files in `dir` are never touched. */
const MANAGED_CACHE_FILE_RE = /^[0-9a-f]{16,32}(?:\.thumb)?\.(?:png|jpg|gif|webp)$/;
const MANAGED_TMP_FILE_RE = /^\.tmp-(?:thumb-)?\d+-[0-9a-f]{8}$/;

const MIME_TO_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

const EXT_TO_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

const MIME_TO_MAGICK_CODER: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpeg",
  "image/gif": "gif",
  "image/webp": "webp",
};

function normalizeRasterMime(raw: string | undefined): string {
  const m = (raw ?? "image/png").trim().toLowerCase();
  if (m === "image/jpg") return "image/jpeg";
  return MIME_TO_EXT[m] ? m : "image/png";
}

/** Sniffs raster magic bytes from a small leading buffer (<= 64 bytes). */
function sniffRasterMagic(head: Buffer): string | null {
  if (head.length >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47 && head[4] === 0x0d && head[5] === 0x0a && head[6] === 0x1a && head[7] === 0x0a) {
    return "image/png";
  }
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
    return "image/jpeg";
  }
  if (head.length >= 6) {
    const g = head.toString("latin1", 0, 6);
    if (g === "GIF87a" || g === "GIF89a") return "image/gif";
  }
  if (head.length >= 12 && head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8, 12) === "WEBP") {
    return "image/webp";
  }
  return null;
}

function dimensionsAllowed(size: ImageSize | null, maxDim: number, maxPixels: number): boolean {
  if (!size) return true;
  return size.w > 0 && size.h > 0 && size.w <= maxDim && size.h <= maxDim && size.w * size.h <= maxPixels;
}

/** Builds a safe opaque lazy image token carried on WireItem / MediaItem until materialized. */
export function lazyImageRef(itemId: string, index: number, name?: string): string {
  const raw = (name ?? "image.png").replace(/^.*[/\\]/, "");
  const clean = raw.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "").slice(0, 80) || "image.png";
  return `${LAZY_IMAGE_PREFIX}${itemId}/${index}/${clean}`;
}

export function isLazyImageRef(p: unknown): boolean {
  return typeof p === "string" && p.startsWith(LAZY_IMAGE_PREFIX);
}

/** Deterministic content key for a base64 image block (computed without full base64 decode). */
export function lazyKeyForBase64(mimeType: string, b64: string): string {
  return createHash("sha1").update("lazy:").update(normalizeRasterMime(mimeType)).update(":").update(b64).digest("hex");
}

/**
 * Wraps an embedded base64 image from a JSONL transcript line `[start, end)` as
 * a lightweight `LazyImage`. Does NOT retain the base64 string in memory; on
 * demand it seeks `[start, end)`, verifies the content hash, and decodes only
 * that single image.
 */
export function makeJsonlLazyImage(opts: {
  file: string;
  start: number;
  end: number;
  mimeType: string;
  base64: string;
  sizeHint?: ImageSize | null;
  sourcePath?: string;
  name?: string;
  extractBase64: (parsedLine: Record<string, any>) => string | null;
}): LazyImage {
  const mimeType = normalizeRasterMime(opts.mimeType);
  const key = lazyKeyForBase64(mimeType, opts.base64);
  const size = imageSizeFromBase64(opts.base64, mimeType) ?? opts.sizeHint ?? null;
  const bytes = base64DecodedBytes(opts.base64);
  const { file, start, end, sourcePath, name, extractBase64 } = opts;
  return createLazyImage({
    key,
    mimeType,
    size,
    bytes,
    ...(sourcePath ? { sourcePath } : {}),
    ...(name ? { name } : {}),
    load: () => {
      const slice = readLineSlice(file, start, end);
      if (slice === null) return null;
      try {
        const parsed = JSON.parse(slice);
        if (!parsed || typeof parsed !== "object") return null;
        const rawB64 = extractBase64(parsed);
        if (typeof rawB64 !== "string" || !rawB64.length) return null;
        if (lazyKeyForBase64(mimeType, rawB64) !== key) return null;
        const clean = /\s/.test(rawB64) ? rawB64.replace(/\s+/g, "") : rawB64;
        return Buffer.from(clean, "base64");
      } catch {
        return null;
      }
    },
  });
}

/**
 * Wraps an existing local raster image file as a deferred `LazyImage` by reading
 * ONLY its header (<= 64 KiB for JPEG, <= 64 B for PNG/GIF/WebP) during scan.
 * Full bytes are read boundedly with `O_NONBLOCK` only when materialized.
 */
export function makeFileLazyImage(filePath: string, opts: { maxBytes?: number; name?: string } = {}): LazyImage | null {
  if (!filePath || filePath.includes("\0")) return null;
  const maxBytes = opts.maxBytes ?? MAX_PICTURE;
  let fd: number | null = null;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return null;
    const headLen = Math.min(st.size, 64);
    const head = Buffer.allocUnsafe(headLen);
    let got = 0;
    while (got < headLen) {
      const n = readSync(fd, head, got, headLen - got, got);
      if (n <= 0) break;
      got += n;
    }
    const lead = head.subarray(0, got);
    const mimeType = sniffRasterMagic(lead);
    if (!mimeType) return null;
    let size: ImageSize | null = null;
    if (mimeType === "image/jpeg") {
      const jpegLen = Math.min(st.size, 65_536);
      const jbuf = Buffer.allocUnsafe(jpegLen);
      lead.copy(jbuf, 0, 0, got);
      let jgot = got;
      while (jgot < jpegLen) {
        const n = readSync(fd, jbuf, jgot, jpegLen - jgot, jgot);
        if (n <= 0) break;
        jgot += n;
      }
      size = imageSize(jbuf.subarray(0, jgot));
    } else {
      size = imageSize(lead);
    }
    if (!size || !dimensionsAllowed(size, MAX_IMAGE_DIM, MAX_IMAGE_PIXELS)) return null;
    const headHash = createHash("sha1").update(lead).digest("hex").slice(0, 16);
    const key = createHash("sha1")
      .update(`file:${filePath}:${st.size}:${Math.trunc(st.mtimeMs)}:${headHash}`)
      .digest("hex");
    return createLazyImage({
      key,
      mimeType,
      size,
      bytes: st.size,
      sourcePath: filePath,
      name: opts.name ?? basename(filePath),
      load: () => {
        let rfd: number | null = null;
        try {
          rfd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
          const rst = fstatSync(rfd);
          if (!rst.isFile() || rst.size <= 0 || rst.size > maxBytes) return null;
          const cap = Math.min(maxBytes, rst.size) + 1;
          const buf = Buffer.allocUnsafe(cap);
          let total = 0;
          while (total < cap) {
            const n = readSync(rfd, buf, total, cap - total, total);
            if (n <= 0) break;
            total += n;
          }
          if (total <= 0 || total > maxBytes) return null;
          const data = buf.subarray(0, total);
          return sniffRasterMagic(data) ? data : null;
        } catch {
          return null;
        } finally {
          if (rfd !== null) {
            try { closeSync(rfd); } catch {}
          }
        }
      },
    });
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch {}
    }
  }
}

function safeKey(key: string): string | null {
  const clean = key.toLowerCase().replace(/[^0-9a-f]/g, "");
  return clean.length >= 16 ? clean.slice(0, 32) : null;
}

function extForMime(mimeType: string): string | null {
  return MIME_TO_EXT[mimeType.toLowerCase()] ?? null;
}

function thumbExtForMime(mimeType: string): string {
  const m = mimeType.toLowerCase();
  return m === "image/jpeg" || m === "image/jpg" ? "jpg" : "png";
}

export type MaterializedImage = {
  path: string;
  thumbPath: string | null;
  size: ImageSize | null;
  bytes: number;
  mimeType: string;
  /** Optional SHA-1 hex digest of raw decoded bytes (used for MediaTracker dedup). */
  contentHash?: string;
};

export type ImageCacheOptions = {
  dir: string;
  log?: (msg: string) => void;
  generateThumbs?: boolean;
  maxBytes?: number;
  maxFiles?: number;
  maxAgeMs?: number;
};

type ThumbQueueJob = {
  key: string;
  srcPath: string;
  destPath: string;
  mimeType: string;
  resolve: (path: string | null) => void;
};

export class ImageCache {
  readonly dir: string;
  private readonly log: (msg: string) => void;
  private readonly generateThumbs: boolean;
  private readonly maxBytes: number;
  private readonly maxFiles: number;
  private readonly maxAgeMs: number;
  private lastPrunedAt = 0;
  private writesSincePrune = 0;
  private trailingPruneTimer: NodeJS.Timeout | null = null;
  private touchedAt = new Map<string, number>();
  private magickAvailable = true;
  private thumbRunning = 0;
  private thumbQueue: ThumbQueueJob[] = [];
  private thumbInFlight = new Map<string, Promise<string | null>>();
  private materializeInFlight = new Map<string, Promise<MaterializedImage | null>>();
  private disposed = false;

  constructor(opts: ImageCacheOptions) {
    this.dir = resolve(opts.dir);
    this.log = opts.log ?? (() => {});
    this.generateThumbs = opts.generateThumbs !== false;
    this.maxBytes = opts.maxBytes ?? DEFAULT_CACHE_MAX_BYTES;
    this.maxFiles = opts.maxFiles ?? DEFAULT_CACHE_MAX_FILES;
    this.maxAgeMs = opts.maxAgeMs ?? DEFAULT_CACHE_MAX_AGE_MS;
  }

  dispose(): void {
    this.disposed = true;
    if (this.trailingPruneTimer) {
      clearTimeout(this.trailingPruneTimer);
      this.trailingPruneTimer = null;
    }
    for (const j of this.thumbQueue.splice(0)) j.resolve(null);
    this.thumbInFlight.clear();
    this.materializeInFlight.clear();
  }

  /**
   * Verifies `this.dir` is a real (non-symlink) directory. When `create` is true,
   * creates missing directories only after checking no symlink sits at `this.dir`.
   */
  private ensureSafeDir(create: boolean): boolean {
    try {
      const st = lstatSync(this.dir);
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
      // Confirm canonical realpath matches `<realpath(parent)>/<basename>` (catches dir symlink replacement).
      const parentReal = realpathSync(dirname(this.dir));
      const selfReal = realpathSync(this.dir);
      if (selfReal !== join(parentReal, basename(this.dir))) return false;
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== "ENOENT" || !create) return false;
    }
    try {
      // Reject if immediate parent is itself a symlinked directory placed under our state root.
      const parent = dirname(this.dir);
      try {
        const pst = lstatSync(parent);
        if (pst.isSymbolicLink()) return false;
      } catch {}
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const st = lstatSync(this.dir);
      return !st.isSymbolicLink() && st.isDirectory();
    } catch {
      return false;
    }
  }

  /**
   * Strict no-follow check that `filePath` is a managed regular non-empty raster
   * image file inside `this.dir` with valid magic bytes. Never follows symlinks.
   */
  hasValidFile(filePath: string, expectedMime?: string): { bytes: number; mimeType: string } | null {
    if (!filePath || dirname(filePath) !== this.dir) return null;
    const name = basename(filePath);
    if (!MANAGED_CACHE_FILE_RE.test(name)) return null;
    if (!this.ensureSafeDir(false)) return null;
    let fd: number | null = null;
    try {
      const stLink = lstatSync(filePath);
      if (stLink.isSymbolicLink() || !stLink.isFile() || stLink.size <= 0 || stLink.size > MAX_PICTURE) return null;
      fd = openSync(filePath, fsConstants.O_RDONLY | O_NOFOLLOW | fsConstants.O_NONBLOCK);
      const st = fstatSync(fd);
      if (!st.isFile() || st.size <= 0 || st.size > MAX_PICTURE) return null;
      const head = Buffer.allocUnsafe(Math.min(16, st.size));
      let got = 0;
      while (got < head.length) {
        const n = readSync(fd, head, got, head.length - got, got);
        if (n <= 0) break;
        got += n;
      }
      const mimeType = sniffRasterMagic(head.subarray(0, got));
      if (!mimeType) return null;
      if (expectedMime && normalizeRasterMime(expectedMime) !== mimeType) return null;
      const extMime = EXT_TO_MIME[name.slice(name.lastIndexOf(".") + 1).toLowerCase()];
      if (extMime && extMime !== mimeType) return null;
      return { bytes: st.size, mimeType };
    } catch {
      return null;
    } finally {
      if (fd !== null) {
        try { closeSync(fd); } catch {}
      }
    }
  }

  /** Updates mtime/atime on an owned regular cache file without ever following symlinks. */
  private touch(path: string): void {
    if (dirname(path) !== this.dir || !MANAGED_CACHE_FILE_RE.test(basename(path))) return;
    const now = Date.now();
    const prev = this.touchedAt.get(path) ?? 0;
    if (now - prev < TOUCH_INTERVAL_MS) return;
    this.touchedAt.set(path, now);
    if (this.touchedAt.size > 1024) {
      const first = this.touchedAt.keys().next().value;
      if (first !== undefined) this.touchedAt.delete(first);
    }
    let fd: number | null = null;
    try {
      const stLink = lstatSync(path);
      if (stLink.isSymbolicLink() || !stLink.isFile()) return;
      fd = openSync(path, fsConstants.O_RDONLY | O_NOFOLLOW | fsConstants.O_NONBLOCK);
      const st = fstatSync(fd);
      if (!st.isFile()) return;
      const t = new Date(now);
      futimesSync(fd, t, t);
    } catch {} finally {
      if (fd !== null) {
        try { closeSync(fd); } catch {}
      }
    }
  }

  private pathsFor(key: string, mimeType: string): { path: string; thumbPath: string } | null {
    const k = safeKey(key);
    const ext = extForMime(mimeType);
    if (!k || !ext) return null;
    const tExt = thumbExtForMime(mimeType);
    return {
      path: join(this.dir, `${k}.${ext}`),
      thumbPath: join(this.dir, `${k}.thumb.${tExt}`),
    };
  }

  /**
   * Non-blocking cache lookup: returns the cached full path (and thumb path if
   * present) without invoking `lazy.load()` or touching the JSONL transcript.
   * Rejects symlinks, zero-byte, and corrupt files.
   */
  peek(key: string, mimeType: string): { path: string; thumbPath: string | null; bytes: number } | null {
    const p = this.pathsFor(key, mimeType);
    if (!p) return null;
    const valid = this.hasValidFile(p.path, mimeType);
    if (!valid) return null;
    this.touch(p.path);
    const validThumb = this.hasValidFile(p.thumbPath);
    let thumbPath: string | null = null;
    if (validThumb) {
      thumbPath = p.thumbPath;
      this.touch(p.thumbPath);
    }
    return { path: p.path, thumbPath, bytes: valid.bytes };
  }

  /**
   * Synchronously materializes a `LazyImage` into the persistent cache (or hits
   * an existing validated cached file). Atomically repairs zero-byte or corrupt
   * regular files, refuses symlinks, and enforces cache quotas.
   */
  materializeSync(lazy: LazyImage): MaterializedImage | null {
    if (!this.ensureSafeDir(true)) {
      this.log(`image-cache refused untrusted directory: ${this.dir}`);
      return null;
    }
    const hit = this.peek(lazy.key, lazy.mimeType);
    if (hit) {
      return {
        path: hit.path,
        thumbPath: hit.thumbPath,
        size: lazy.size,
        bytes: hit.bytes,
        mimeType: normalizeRasterMime(lazy.mimeType),
      };
    }

    let bytes: Buffer | null = null;
    try {
      bytes = lazy.load();
    } catch (e) {
      this.log(`image-cache load failed (${lazy.key.slice(0, 12)}): ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
    if (!bytes || bytes.length === 0 || bytes.length > MAX_PICTURE) return null;

    const detected = detectMimeType(bytes, lazy.name ?? "image.png", lazy.mimeType);
    const mimeType = detected && MIME_TO_EXT[detected] ? detected : null;
    if (!mimeType) return null;
    const size = imageSize(bytes) ?? lazy.size;
    if (!dimensionsAllowed(size, MAX_IMAGE_DIM, MAX_IMAGE_PIXELS)) {
      this.log(`image-cache rejected oversized dimensions (${size?.w}x${size?.h})`);
      return null;
    }
    const contentHash = createHash("sha1").update(bytes).digest("hex");
    const p = this.pathsFor(lazy.key, mimeType);
    if (!p) return null;

    try {
      if (!this.ensureSafeDir(true)) return null;
      // Refuse to overwrite/follow a symlink planted at the destination path.
      try {
        const existingSt = lstatSync(p.path);
        if (existingSt.isSymbolicLink() || !existingSt.isFile()) return null;
      } catch {}

      if (!this.hasValidFile(p.path, mimeType)) {
        const tmp = join(this.dir, `.tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
        writeFileSync(tmp, bytes, { mode: 0o600, flag: "wx" });
        try { chmodSync(tmp, 0o600); } catch {}
        try {
          // Re-verify target is still not a symlink before atomic rename.
          try {
            const targetSt = lstatSync(p.path);
            if (targetSt.isSymbolicLink()) {
              try { unlinkSync(tmp); } catch {}
              return null;
            }
          } catch {}
          renameSync(tmp, p.path);
        } catch {
          try { unlinkSync(tmp); } catch {}
          if (!this.hasValidFile(p.path, mimeType)) return null;
        }
      }
      this.touch(p.path);
    } catch (e) {
      this.log(`image-cache write failed (${lazy.key.slice(0, 12)}): ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }

    const protect = new Set<string>([p.path]);
    const validThumb = this.hasValidFile(p.thumbPath);
    if (validThumb && this.maxFiles > 1) protect.add(p.thumbPath);
    this.afterWrite(protect);

    // Re-check after prune in case concurrent hosts or strict byte cap evicted it.
    if (!this.hasValidFile(p.path, mimeType)) return null;
    const thumbPath = this.hasValidFile(p.thumbPath) ? p.thumbPath : null;
    return { path: p.path, thumbPath, size, bytes: bytes.length, mimeType, contentHash };
  }

  /**
   * Async materialization with optional on-demand thumbnail generation (<= 480 px)
   * so inline/gallery previews avoid decoding 4K textures in GPUI. Deduplicates
   * concurrent requests for the same key.
   */
  materialize(lazy: LazyImage, opts: { thumb?: boolean } = {}): Promise<MaterializedImage | null> {
    const wantThumb = opts.thumb !== false;
    const flightKey = `${lazy.key}:${wantThumb ? "t" : "f"}`;
    const existing = this.materializeInFlight.get(flightKey);
    if (existing) return existing;

    const work = (async (): Promise<MaterializedImage | null> => {
      const mat = this.materializeSync(lazy);
      if (!mat) return null;
      if (wantThumb && !mat.thumbPath) {
        const thumb = await this.ensureThumb(lazy.key, mat.path, mat.mimeType, mat.size);
        if (thumb) mat.thumbPath = thumb;
      }
      return mat;
    })().finally(() => {
      this.materializeInFlight.delete(flightKey);
    });

    this.materializeInFlight.set(flightKey, work);
    return work;
  }

  /** Ensures a <= 480 px thumbnail exists for large raster images (> 640 px on either side). */
  ensureThumb(key: string, srcPath: string, mimeType: string, size: ImageSize | null): Promise<string | null> {
    if (this.disposed || !this.generateThumbs || !this.magickAvailable) return Promise.resolve(null);
    const normMime = normalizeRasterMime(mimeType);
    if (!MIME_TO_MAGICK_CODER[normMime]) return Promise.resolve(null);
    if (size && size.w <= THUMB_THRESHOLD && size.h <= THUMB_THRESHOLD) return Promise.resolve(null);
    if (!dimensionsAllowed(size, MAX_THUMB_DIM_INPUT, MAX_THUMB_PIXELS_INPUT)) return Promise.resolve(null);
    if (/[\x00-\x1f[\]:@%]/.test(srcPath)) return Promise.resolve(null);
    if (!this.hasValidFile(srcPath, normMime)) return Promise.resolve(null);

    const p = this.pathsFor(key, normMime);
    if (!p) return Promise.resolve(null);
    if (this.hasValidFile(p.thumbPath)) {
      this.touch(p.thumbPath);
      return Promise.resolve(p.thumbPath);
    }

    const inFlight = this.thumbInFlight.get(p.thumbPath);
    if (inFlight) return inFlight;
    if (this.thumbQueue.length >= MAX_THUMB_QUEUE) return Promise.resolve(null);

    const promise = new Promise<string | null>((resolve) => {
      this.thumbQueue.push({ key, srcPath, destPath: p.thumbPath, mimeType: normMime, resolve });
      this.pumpThumbs();
    }).finally(() => {
      this.thumbInFlight.delete(p.thumbPath);
    });
    this.thumbInFlight.set(p.thumbPath, promise);
    return promise;
  }

  private pumpThumbs(): void {
    if (this.disposed || !this.magickAvailable) {
      for (const j of this.thumbQueue.splice(0)) j.resolve(null);
      return;
    }
    while (this.thumbRunning < THUMB_CONCURRENCY && this.thumbQueue.length > 0) {
      const job = this.thumbQueue.shift()!;
      if (this.hasValidFile(job.destPath)) {
        this.touch(job.destPath);
        job.resolve(job.destPath);
        continue;
      }
      // Refuse if a symlink sits at the thumbnail destination.
      try {
        const dstSt = lstatSync(job.destPath);
        if (dstSt.isSymbolicLink() || !dstSt.isFile()) {
          job.resolve(null);
          continue;
        }
      } catch {}
      const coder = MIME_TO_MAGICK_CODER[job.mimeType];
      if (!coder || !this.ensureSafeDir(true) || !this.hasValidFile(job.srcPath, job.mimeType)) {
        job.resolve(null);
        continue;
      }
      this.thumbRunning++;
      const tmpPath = join(this.dir, `.tmp-thumb-${process.pid}-${randomBytes(4).toString("hex")}`);
      // Frame [0] prevents animated GIF/WebP frame explosions.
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
        ...(outCoder === "jpeg" ? ["-quality", "82"] : []),
        `${outCoder}:${tmpPath}`,
      ];
      execFile("magick", args, { timeout: 8000 }, (err) => {
        this.thumbRunning--;
        if (err) {
          try { rmSync(tmpPath, { force: true }); } catch {}
          if ((err as NodeJS.ErrnoException).code === "ENOENT") {
            this.magickAvailable = false;
            for (const q of this.thumbQueue.splice(0)) q.resolve(null);
          }
          job.resolve(null);
        } else if (this.disposed || !this.ensureSafeDir(false)) {
          try { rmSync(tmpPath, { force: true }); } catch {}
          job.resolve(null);
        } else {
          try {
            // Confirm destination wasn't turned into a symlink while magick ran.
            try {
              const dstSt = lstatSync(job.destPath);
              if (dstSt.isSymbolicLink() || !dstSt.isFile()) {
                try { rmSync(tmpPath, { force: true }); } catch {}
                job.resolve(null);
                this.pumpThumbs();
                return;
              }
            } catch {}
            try { chmodSync(tmpPath, 0o600); } catch {}
            renameSync(tmpPath, job.destPath);
            try { chmodSync(job.destPath, 0o600); } catch {}
            if (!this.hasValidFile(job.destPath)) {
              try { unlinkSync(job.destPath); } catch {}
              job.resolve(null);
            } else {
              this.touch(job.destPath);
              const protect = new Set<string>([job.destPath]);
              if (this.maxFiles > 1) protect.add(job.srcPath);
              this.afterWrite(protect);
              job.resolve(this.hasValidFile(job.destPath) ? job.destPath : null);
            }
          } catch {
            try { rmSync(tmpPath, { force: true }); } catch {}
            job.resolve(this.hasValidFile(job.destPath) ? job.destPath : null);
          }
        }
        this.pumpThumbs();
      });
    }
  }

  /**
   * Enforces cache quotas reliably across bursts and concurrent hosts: prunes
   * immediately once writes reach a small threshold (always on tiny budgets)
   * and schedules a trailing prune timer so bursts never linger over quota.
   */
  private afterWrite(protect?: ReadonlySet<string>): void {
    this.writesSincePrune++;
    const now = Date.now();
    const immediateEvery = Math.max(1, Math.min(8, Math.floor(this.maxFiles / 2) || 1));
    if (
      this.maxFiles <= 16 ||
      this.writesSincePrune >= immediateEvery ||
      now - this.lastPrunedAt >= PRUNE_INTERVAL_MS
    ) {
      this.writesSincePrune = 0;
      this.prune({ force: true, protect });
      return;
    }
    if (!this.trailingPruneTimer && !this.disposed) {
      this.trailingPruneTimer = setTimeout(() => {
        this.trailingPruneTimer = null;
        if (!this.disposed && this.writesSincePrune > 0) {
          this.writesSincePrune = 0;
          this.prune({ force: true });
        }
      }, PRUNE_INTERVAL_MS);
      this.trailingPruneTimer.unref();
    }
  }

  /**
   * LRU eviction by `mtimeMs`: drops expired managed entries, stale managed temp
   * files, and oldest managed files whenever total bytes or file count exceeds
   * the budget. Strictly ignores symlinks and any filename outside the allowlist.
   */
  prune(opts: { force?: boolean; protect?: ReadonlySet<string> } = {}): number {
    const now = Date.now();
    if (!opts.force && now - this.lastPrunedAt < PRUNE_INTERVAL_MS) return 0;
    this.lastPrunedAt = now;
    if (!this.ensureSafeDir(false)) return 0;

    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return 0;
    }

    type Entry = { path: string; size: number; mtimeMs: number; protected: boolean };
    const entries: Entry[] = [];
    let removed = 0;

    for (const name of names) {
      const isManagedTmp = MANAGED_TMP_FILE_RE.test(name);
      const isManagedCache = !isManagedTmp && MANAGED_CACHE_FILE_RE.test(name);
      if (!isManagedTmp && !isManagedCache) continue;

      const full = join(this.dir, name);
      let st;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink() || !st.isFile()) continue;

      if (isManagedTmp) {
        if (now - st.mtimeMs > STALE_TMP_MS) {
          try { unlinkSync(full); removed++; } catch {}
        }
        continue;
      }

      const isProtected = Boolean(opts.protect?.has(full));
      if (!isProtected && this.maxAgeMs > 0 && now - st.mtimeMs > this.maxAgeMs) {
        try { unlinkSync(full); removed++; } catch {}
        continue;
      }
      entries.push({ path: full, size: st.size, mtimeMs: st.mtimeMs, protected: isProtected });
    }

    let totalBytes = entries.reduce((sum, e) => sum + e.size, 0);
    let totalFiles = entries.length;
    if (totalBytes <= this.maxBytes && totalFiles <= this.maxFiles) return removed;

    // Sort unprotected entries oldest-first; protected entries come last.
    entries.sort((a, b) => {
      if (a.protected !== b.protected) return a.protected ? 1 : -1;
      return a.mtimeMs - b.mtimeMs;
    });
    for (const e of entries) {
      if (totalBytes <= this.maxBytes && totalFiles <= this.maxFiles) break;
      if (e.protected) break;
      try {
        const st = lstatSync(e.path);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        unlinkSync(e.path);
        removed++;
        totalBytes -= e.size;
        totalFiles--;
      } catch {}
    }
    return removed;
  }
}
