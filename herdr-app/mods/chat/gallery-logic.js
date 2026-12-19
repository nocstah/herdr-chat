// Pure logic for ChatView Image Gallery (zero GPUI imports so Node tests run directly).
// Handles settings normalization, filtering, fallback extraction for older hosts,
// width clamping, and the live auto-trigger / unseen state machine.

export const DEFAULT_IMAGE_GALLERY = "auto";
export const IMAGE_GALLERY_MODES = ["auto", "manual", "off"];
export const DEFAULT_INLINE_IMAGES = "always";
export const INLINE_IMAGES_MODES = ["always", "when-closed"];
export const IMAGE_GALLERY_SHARED = "herdr-chat.image-gallery";
export const GALLERY_JUMP_SHARED = "herdr-chat.gallery-jump";
export const GALLERY_QUOTE_SHARED = "herdr-chat.gallery-quote";
export const GALLERY_PANES_SHARED = "herdr-chat.gallery-panes";
export const GALLERY_TOGGLE_SHARED = "herdr-chat.gallery-toggle";
export const PANE_GALLERY_SWITCH_SHARED = "inapse-pane.gallery-switch";

export const GALLERY_WIDTH_DEFAULT = 340;
export const GALLERY_WIDTH_MIN = 260;
export const GALLERY_WIDTH_MAX = 520;

/** @param {unknown} raw @returns {"auto" | "manual" | "off"} */
export function normalizeImageGalleryMode(raw) {
  return raw === "auto" || raw === "manual" || raw === "off" ? raw : DEFAULT_IMAGE_GALLERY;
}

/** @param {unknown} raw @returns {"always" | "when-closed"} */
export function normalizeInlineImagesMode(raw) {
  return raw === "always" || raw === "when-closed" ? raw : DEFAULT_INLINE_IMAGES;
}

/** True for newly produced agent/command/markdown outputs (excludes user attachments & read-only references). */
export function isOutputMedia(m) {
  return Boolean(m && m.origin !== "user" && m.origin !== "read");
}

/** @param {unknown} rawW @param {number} [outerW] */
export function clampGalleryWidth(rawW, outerW = 1200) {
  const maxByOuter = Number.isFinite(outerW) && outerW > 0 ? Math.floor(outerW * 0.45) : GALLERY_WIDTH_MAX;
  const hi = Math.max(GALLERY_WIDTH_MIN, Math.min(GALLERY_WIDTH_MAX, maxByOuter));
  const n = Number(rawW);
  if (!Number.isFinite(n) || n <= 0) return Math.min(GALLERY_WIDTH_DEFAULT, hi);
  return Math.round(Math.max(GALLERY_WIDTH_MIN, Math.min(hi, n)));
}

/** Format pixel dimensions (`"1920×1080"` or `""`). */
export function formatDims(size) {
  if (!size || !(size.w > 0) || !(size.h > 0)) return "";
  return `${Math.round(size.w)}×${Math.round(size.h)}`;
}

/**
 * Turn an absolute file path inside `appHomeDir` into an app-home-relative path for GPUI `image()`.
 * Also resolves shared `data/herdr-chat/` paths across the main Herdr app home and companion
 * pop-out OS windows (`.../omarelay/popout-windows/<id>/data/herdr-chat` symlinks to
 * `<mainAppHome>/data/herdr-chat`).
 */
export function resolveHomeRel(p, appHomeDir) {
  if (typeof p !== "string" || !p || typeof appHomeDir !== "string" || !appHomeDir) return null;
  if (p.includes("\0") || p.includes("\\")) return null;
  const home = appHomeDir.replace(/\/+$/, "") + "/";
  if (p.startsWith(home)) {
    const rel = p.slice(home.length);
    if (!rel || rel.startsWith("/") || rel.split("/").includes("..")) return null;
    return rel;
  }
  const marker = "/data/herdr-chat/";
  const idx = p.indexOf(marker);
  if (idx > 0) {
    const rel = p.slice(idx + 1);
    if (rel.startsWith("data/herdr-chat/") && !rel.split("/").includes("..")) {
      const prefix = p.slice(0, idx);
      if (
        prefix.endsWith("/.config/herdr-app") ||
        prefix.endsWith("/herdr-app") ||
        prefix.endsWith("/Herdr") ||
        prefix.includes("/omarelay/popout-windows/")
      ) {
        return rel;
      }
    }
  }
  return null;
}

/** Format byte size compactly (`"840 B"`, `"14 KB"`, `"2.1 MB"`). */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Infer image MIME type from explicit hint or filename extension. */
export function inferImageMime(mimeType, filePath = "") {
  if (typeof mimeType === "string" && /^image\/[a-z0-9.+-]+$/i.test(mimeType)) return mimeType.toLowerCase();
  const p = String(filePath || "").toLowerCase();
  if (p.endsWith(".jpg") || p.endsWith(".jpeg")) return "image/jpeg";
  if (p.endsWith(".webp")) return "image/webp";
  if (p.endsWith(".gif")) return "image/gif";
  if (p.endsWith(".svg")) return "image/svg+xml";
  return "image/png";
}

/**
 * Copy a local image file's bytes to the OS clipboard using `wl-copy` / `xclip` on Linux or `osascript`/`sips` on macOS.
 * Passes all paths and MIME strings strictly as positional `argv` parameters (never interpolated into shell code).
 */
export async function copyImageFileToClipboard(execFn, absPath, mimeType, { mac = false } = {}) {
  if (typeof execFn !== "function" || typeof absPath !== "string" || !absPath || absPath.includes("\0")) return false;
  const mime = inferImageMime(mimeType, absPath);
  try {
    if (mac) {
      const script = [
        'f="$1"; m="$2"; tmp=""',
        'if [ "$m" != "image/png" ]; then tmp=$(mktemp /tmp/herdr-clip-XXXXXX.png) && sips -s format png "$f" --out "$tmp" >/dev/null 2>&1 && f="$tmp"; fi',
        'osascript -e "on run argv" -e "set the clipboard to (read (POSIX file (item 1 of argv)) as «class PNGf»)" -e "end run" "$f" >/dev/null 2>&1',
        'rc=$?; [ -n "$tmp" ] && rm -f "$tmp"; exit $rc',
      ].join("; ");
      const res = await execFn("sh", ["-c", script, "_", absPath, mime], { on: "", timeout: 5000 });
      return res?.exit === 0 || res?.code === 0 || res?.ok === true;
    }
    // Linux: prefer wl-copy on Wayland, else xclip on X11; redirect stdio so background clipboard holders never block exec.
    const script = [
      'm="$1"; f="$2"',
      'if [ -n "$WAYLAND_DISPLAY" ] && command -v wl-copy >/dev/null 2>&1; then',
      '  wl-copy --type "$m" < "$f" >/dev/null 2>&1',
      'elif [ -n "$DISPLAY" ] && command -v xclip >/dev/null 2>&1; then',
      '  xclip -selection clipboard -t "$m" -i "$f" >/dev/null 2>&1',
      'else',
      '  exit 127',
      'fi',
    ].join("\n");
    const res = await execFn("sh", ["-c", script, "_", mime, absPath], { on: "", timeout: 4000 });
    return res?.exit === 0 || res?.code === 0 || res?.ok === true;
  } catch {
    return false;
  }
}

/** Build a concise composer reference snippet for quoting an image into a reply. */
export function formatImageQuoteRef(m, cwd = "") {
  const raw = m?.sourcePath || m?.name || "image";
  let shown = String(raw);
  if (cwd && m?.sourcePath) {
    const normCwd = String(cwd).replace(/\/+$/, "") + "/";
    if (shown.startsWith(normCwd)) shown = shown.slice(normCwd.length);
  }
  const rev = m?.revision != null ? ` (v${m.revision})` : "";
  return `\`${shown}\`${rev} `;
}

/** Derive gallery items from timeline items when connected to an older host without `state.media`. */
export function collectFallbackMedia(items) {
  if (!Array.isArray(items) || !items.length) return [];
  const out = [];
  const seen = new Set();
  const push = (m) => {
    if (!m.path || seen.has(m.path)) return;
    seen.add(m.path);
    out.push(m);
  };
  for (const it of items) {
    if (!it) continue;
    if (it.kind === "tool" && Array.isArray(it.images)) {
      it.images.forEach((path, idx) => {
        push({
          id: `fb-${it.id}-${idx}`,
          itemId: it.id,
          origin: "tool_result",
          path,
          name: String(path).split("/").pop() || "image.png",
          mimeType: /\.svg$/i.test(path) ? "image/svg+xml" : "image/png",
          size: it.imageSizes?.[idx] ?? null,
          bytes: 0,
          ts: it.ts ?? 0,
          label: it.title || it.name || undefined,
          autoTrigger: true,
        });
      });
    } else if (it.kind === "assistant" && Array.isArray(it.blocks)) {
      it.blocks.forEach((b, idx) => {
        if (b?.type !== "image" || !b.path) return;
        push({
          id: `fb-${it.id}-${idx}`,
          itemId: it.id,
          origin: "markdown",
          path: b.path,
          name: String(b.path).split("/").pop() || b.alt || "image.png",
          mimeType: /\.svg$/i.test(b.path) ? "image/svg+xml" : "image/png",
          size: b.size ?? null,
          bytes: 0,
          ts: it.ts ?? 0,
          label: b.alt || undefined,
          autoTrigger: true,
        });
      });
    } else if (it.kind === "user" && Array.isArray(it.imagePaths)) {
      it.imagePaths.forEach((path, idx) => {
        push({
          id: `fb-${it.id}-${idx}`,
          itemId: it.id,
          origin: "user",
          path,
          name: String(path).split("/").pop() || "attachment.png",
          mimeType: /\.svg$/i.test(path) ? "image/svg+xml" : "image/png",
          size: it.imageSizes?.[idx] ?? null,
          bytes: 0,
          ts: it.ts ?? 0,
          label: "User attachment",
          autoTrigger: false,
        });
      });
    }
  }
  return out;
}

/** Resolve the authoritative session media list from `state.media`, falling back to `items` for older hosts. */
export function resolveSessionMedia(state, items) {
  if (Array.isArray(state?.media)) return state.media;
  return collectFallbackMedia(items);
}

/** Filter and order media newest-first (`"outputs"` excludes user attachments & read references; `"all"` keeps everything). */
export function filterGalleryMedia(media, filter = "outputs") {
  if (!Array.isArray(media) || !media.length) return [];
  const list = filter === "all" ? media.filter(Boolean) : media.filter(isOutputMedia);
  return [...list].reverse();
}

/** Group ordered gallery items into command/turn sections preserving order. */
export function groupGalleryByTurn(list) {
  if (!Array.isArray(list) || !list.length) return [];
  const groups = [];
  for (const m of list) {
    if (!m) continue;
    const itemId = m.itemId || "";
    const key = itemId || `single:${m.id}`;
    const prev = groups[groups.length - 1];
    if (prev && prev.key === key) {
      prev.items.push(m);
    } else {
      const label = m.label || (m.origin === "user" ? "User attachment" : m.origin === "read" ? "Referenced image" : m.origin === "markdown" ? "Reply image" : "Output");
      groups.push({ key, itemId, label, origin: m.origin, items: [m] });
    }
  }
  return groups;
}

/**
 * Find before/after comparison siblings for a versioned image (matching `sourceGroup`, falling back to `sourcePath`).
 * Returns `null` when fewer than 2 revisions exist in `list`.
 */
export function findComparePair(list, current) {
  if (!current || !Array.isArray(list) || list.length < 2) return null;
  const groupKey = current.sourceGroup || current.sourcePath || null;
  if (!groupKey) return null;
  const siblings = list
    .filter((m) => m && (m.sourceGroup || m.sourcePath) === groupKey)
    .sort((a, b) => (a.revision ?? 0) - (b.revision ?? 0) || (a.ts ?? 0) - (b.ts ?? 0));
  if (siblings.length < 2) return null;
  const curIdx = siblings.findIndex((m) => (m.id && current.id ? m.id === current.id : m.path === current.path));
  if (curIdx < 0) return { siblings, before: siblings[siblings.length - 2], after: siblings[siblings.length - 1] };
  if (curIdx > 0) return { siblings, before: siblings[curIdx - 1], after: siblings[curIdx] };
  return { siblings, before: siblings[0], after: siblings[1] };
}

/** Find an image's index in `list` by staged path, thumbPath, sourcePath, or dedup alias. */
export function findGalleryIndex(list, path) {
  if (!path || !Array.isArray(list)) return -1;
  return list.findIndex((m) =>
    m && (
      m.path === path ||
      m.thumbPath === path ||
      m.sourcePath === path ||
      (Array.isArray(m.aliases) && m.aliases.includes(path))
    ),
  );
}

/** Initial per-chat gallery UI state. */
export function createGalleryState() {
  return {
    open: false,
    filter: "outputs",
    layout: "grid",
    selectedId: null,
    highlightItemId: null,
    highlightOnly: false,
    limit: 40,
    seenIds: new Set(),
    knownIds: new Set(),
    newBatchIds: new Set(),
    narrowNoticeCount: 0,
    initialized: false,
  };
}

/** Count of unseen auto-triggering images (for the chrome badge dot). */
export function unseenGalleryCount(gState, media) {
  if (!gState || !Array.isArray(media) || !media.length) return 0;
  let n = 0;
  for (const m of media) {
    if (m && m.autoTrigger && !gState.seenIds.has(m.id)) n++;
  }
  return n;
}

/**
 * Apply a snapshot or live state media update to the per-chat gallery state machine.
 * Returns `{ state, autoOpened, narrowNotified }` without mutating `prev`.
 */
export function syncGalleryMedia(prev, media, { isSnapshot = false, mode = "auto", canDock = true } = {}) {
  const list = Array.isArray(media) ? media.filter(Boolean) : [];
  const allIds = list.map((m) => m.id);
  const effMode = normalizeImageGalleryMode(mode);

  if (isSnapshot || !prev.initialized) {
    const knownIds = new Set(allIds);
    const seenIds = new Set(allIds);
    const selectedId = prev.selectedId && knownIds.has(prev.selectedId)
      ? prev.selectedId
      : (filterGalleryMedia(list, prev.filter)[0]?.id ?? null);
    return {
      state: {
        ...prev,
        knownIds,
        seenIds,
        newBatchIds: new Set(),
        narrowNoticeCount: 0,
        selectedId,
        initialized: true,
      },
      autoOpened: false,
      narrowNotified: false,
    };
  }

  const knownIds = new Set(prev.knownIds);
  const seenIds = new Set(prev.seenIds);
  const added = [];
  for (const m of list) {
    if (!knownIds.has(m.id)) {
      knownIds.add(m.id);
      added.push(m);
    }
  }
  if (!added.length) {
    return { state: prev, autoOpened: false, narrowNotified: false };
  }

  const autoAdded = added.filter((m) => m.autoTrigger);
  for (const m of added) {
    if (!m.autoTrigger || effMode === "off") seenIds.add(m.id);
  }

  if (!autoAdded.length) {
    return {
      state: { ...prev, knownIds, seenIds },
      autoOpened: false,
      narrowNotified: false,
    };
  }

  const newestId = autoAdded[autoAdded.length - 1].id;
  // Accumulate new batch IDs while closed; replace with the newest batch if already open.
  const newBatchIds = prev.open
    ? new Set(autoAdded.map((m) => m.id))
    : new Set([...prev.newBatchIds, ...autoAdded.map((m) => m.id)]);

  let open = prev.open;
  let narrowNoticeCount = prev.narrowNoticeCount;
  let autoOpened = false;
  let narrowNotified = false;

  if (effMode === "auto") {
    if (canDock) {
      if (!open) autoOpened = true;
      open = true;
      for (const id of allIds) seenIds.add(id);
      narrowNoticeCount = 0;
    } else if (!open) {
      narrowNoticeCount = unseenGalleryCount({ seenIds }, list);
      narrowNotified = narrowNoticeCount > 0;
    } else {
      for (const id of allIds) seenIds.add(id);
      narrowNoticeCount = 0;
    }
  } else if (open) {
    for (const id of allIds) seenIds.add(id);
    narrowNoticeCount = 0;
  }

  return {
    state: {
      ...prev,
      open,
      selectedId: newestId,
      knownIds,
      seenIds,
      newBatchIds,
      narrowNoticeCount,
    },
    autoOpened,
    narrowNotified,
  };
}

/** User explicitly opens the gallery. */
export function openGalleryState(prev, media) {
  const list = Array.isArray(media) ? media.filter(Boolean) : [];
  const seenIds = new Set(prev.seenIds);
  for (const m of list) seenIds.add(m.id);
  const filtered = filterGalleryMedia(list, prev.filter);
  const selectedId = prev.selectedId && filtered.some((m) => m.id === prev.selectedId)
    ? prev.selectedId
    : (filtered[0]?.id ?? null);
  return { ...prev, open: true, seenIds, narrowNoticeCount: 0, selectedId };
}

/** User explicitly closes the gallery: stays closed and quiet until a later command produces new images. */
export function closeGalleryState(prev, media) {
  const list = Array.isArray(media) ? media.filter(Boolean) : [];
  const seenIds = new Set(prev.seenIds);
  for (const m of list) seenIds.add(m.id);
  return { ...prev, open: false, seenIds, newBatchIds: new Set(), narrowNoticeCount: 0 };
}

/** User dismisses the narrow-viewport "N new images" bar without opening the gallery. */
export function dismissNarrowGalleryNotice(prev, media) {
  const list = Array.isArray(media) ? media.filter(Boolean) : [];
  const seenIds = new Set(prev.seenIds);
  for (const m of list) seenIds.add(m.id);
  return { ...prev, seenIds, narrowNoticeCount: 0 };
}
