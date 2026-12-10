// Pure helpers for opening a file or folder in Herdr's files viewer mod (`my-files`
// or `better-files`) when one is active in the layout (no toolkit imports:
// tests/host/files-open.test.ts runs it in Node).

const FILES_MODS = ["my-files", "better-files"];
const OPENING_MS = 1500;

/** Finds the active files viewer mod in Herdr's layout tree, preferring `my-files` over `better-files`. */
export function findFilesMod(root) {
  const found = new Set();
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    const mod = node.content?.mod;
    if (typeof mod === "string" && FILES_MODS.includes(mod)) found.add(mod);
    if (Array.isArray(node.children)) for (const c of node.children) walk(c);
    if (Array.isArray(node.floating)) for (const f of node.floating) walk(f);
  };
  walk(root);
  for (const name of FILES_MODS) if (found.has(name)) return name;
  return null;
}

/** Finds whether the active layout has a `files` side-panel block (any files mod). */
export function hasFilesPanel(root) {
  let has = false;
  const walk = (node) => {
    if (has || !node || typeof node !== "object") return;
    if (node.id === "files" && node.content?.mod) { has = true; return; }
    if (Array.isArray(node.children)) for (const c of node.children) walk(c);
  };
  walk(root);
  return has;
}

export const baseName = (path) => String(path ?? "").split("/").pop() || String(path ?? "");

export const parentOf = (path) => {
  const s = String(path ?? "").replace(/\/+$/, "");
  const i = s.lastIndexOf("/");
  return i > 0 ? s.slice(0, i) : "/";
};

/** Computes the viewer's `root`: `cwd` when `path` is inside it, else `path`'s parent directory. */
export function rootFor(path, cwd) {
  const clean = String(path ?? "").replace(/\/+$/, "") || "/";
  const normCwd = cwd ? (String(cwd).replace(/\/+$/, "") || "/") : null;
  if (normCwd && (clean === normCwd || clean.startsWith(normCwd === "/" ? "/" : `${normCwd}/`))) {
    return normCwd;
  }
  return parentOf(clean);
}

/**
 * Opens `path` in `modName` (`my-files` or `better-files`) using Herdr's shared
 * viewer registry and tab commands — works even while the Files sidebar is hidden.
 * Returns `{ how: modName, action, ... }` on success, or `null` if no target space exists.
 */
export function openInFilesMod(modName, o, api) {
  const spaceList = api.spaces() ?? [];
  const targetSpace = o.space || spaceList.find((s) => s.active)?.id || null;
  if (!targetSpace) return null;

  const machine = o.machine ?? null;
  const file = { path: o.path, root: rootFor(o.path, o.cwd), on: machine };
  const name = baseName(o.path);
  const viewersKey = `${modName}.viewers`;
  const rawEntries = api.shared(viewersKey);
  const entries = rawEntries && typeof rawEntries === "object" && !Array.isArray(rawEntries) ? rawEntries : {};
  const allPanes = api.panes() ?? [];
  const tabSpaces = new Map(spaceList.flatMap((s) => (s.tabs ?? []).map((t) => [t.id, s.id])));
  const now = api.now ? api.now() : Date.now();
  const nonce = api.nonce ? api.nonce() : Math.random().toString(36).slice(2, 8);

  const liveViewers = Object.entries(entries).filter(([, entry]) => {
    if (!entry || entry.space !== targetSpace) return false;
    const live = entry.tab
      ? allPanes.some((p) => p.tab === entry.tab && p.mod === modName)
      : now - (entry.at ?? 0) < OPENING_MS;
    if (!live) return false;
    return !entry.tab || (tabSpaces.get(entry.tab) ?? entry.space) === entry.space;
  });

  const jumpLine = typeof o.line === "number" && Number.isFinite(o.line) && o.line > 0 ? Math.floor(o.line) : 0;
  const jumpAnchor = !jumpLine && o.anchor ? String(o.anchor) : null;
  if (modName === "my-files" && (jumpLine > 0 || jumpAnchor)) {
    api.setShared("my-files.jump", {
      id: `j${now.toString(36)}${nonce.slice(0, 4)}`,
      at: now,
      path: o.path,
      on: machine,
      line: jumpLine,
      ...(jumpAnchor ? { anchor: jumpAnchor } : {}),
      whole: false,
    });
  }

  const existing = liveViewers.find(
    ([, entry]) => entry.file?.path === o.path && (entry.file?.on ?? null) === machine,
  );
  if (existing) {
    const [id, entry] = existing;
    if (jumpAnchor && entry.markdown === "code") {
      api.setShared(viewersKey, { ...entries, [id]: { ...entry, markdown: "preview" } });
    }
    if (entry.tab) api.run("tab.select", { id: entry.tab });
    return { how: modName, action: "select", tab: entry.tab ?? null };
  }

  const preview = liveViewers.find(([, entry]) => entry.preview);
  if (preview) {
    const [id, entry] = preview;
    const updated = { ...entry, file };
    delete updated.markdown;
    delete updated.svg;
    api.setShared(viewersKey, { ...entries, [id]: updated });
    if (entry.tab) {
      api.run("tab.rename", { id: entry.tab, name });
      api.run("tab.select", { id: entry.tab });
    }
    return { how: modName, action: "reuse", tab: entry.tab ?? null };
  }

  const id = `v${now.toString(36)}${nonce}`;
  const others = allPanes.filter((p) => p.mod === modName).map((p) => p.tab);
  api.setShared(viewersKey, {
    ...entries,
    [id]: { space: targetSpace, file, preview: true, tab: null, others, at: now },
  });
  api.run("tab.new", {
    space: targetSpace,
    name,
    mod: modName,
    props: { mode: "viewer", viewer: id, space: targetSpace, file },
  });
  return { how: modName, action: "new", viewer: id };
}

/**
 * Reveals a folder inside Herdr's Files side panel when it lies within `cwd`.
 * Returns `{ how: modName | "files" }` if shown, or `null` if outside `cwd` or no panel exists.
 */
export function revealFolderInFilesPanel(o, api) {
  const root = api.layout();
  if (!hasFilesPanel(root)) return null;
  const clean = String(o.path ?? "").replace(/\/+$/, "") || "/";
  const normCwd = o.cwd ? (String(o.cwd).replace(/\/+$/, "") || "/") : null;
  const inCwd = normCwd && (clean === normCwd || clean.startsWith(normCwd === "/" ? "/" : `${normCwd}/`));
  if (!inCwd) return null;
  const modName = findFilesMod(root);
  if (modName === "my-files") {
    const now = api.now ? api.now() : Date.now();
    api.setShared("my-files.reveal", { at: now, path: clean, on: o.machine ?? null });
  }
  api.run("layout.select", { stack: "panel-body", child: "files" });
  api.run("layout.show", { id: "panel" });
  return { how: modName ?? "files" };
}

/**
 * A page a click opens in a browser rather than a viewer: what another mod shares for it in `my-files.open-with`
 * ({ <mod>: { name, command, types, clicks } }, Inapse Spaces' "this space's browser"), for a file of this computer
 * whose extension is in that entry's `clicks`. A link to a line (`page.html:42`) is about its source: none. The
 * command gets the file's path last. `{path, line, machine}` → {name, command} or null.
 */
export function pageOpener(o, api) {
  if (!o || o.machine || (o.line ?? 0) > 0) return null;
  const base = String(o.path ?? "").split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
  if (!ext) return null;
  const all = api.shared("my-files.open-with");
  if (!all || typeof all !== "object" || Array.isArray(all)) return null;
  for (const entry of Object.values(all)) {
    const command = Array.isArray(entry?.command) ? entry.command : [];
    const clicks = Array.isArray(entry?.clicks) ? entry.clicks.map((c) => String(c).toLowerCase()) : [];
    if (command.length && command.every((p) => typeof p === "string" && p) && clicks.includes(ext))
      return { name: typeof entry.name === "string" && entry.name ? entry.name : "the browser", command };
  }
  return null;
}

/** Video/audio extensions GPUI cannot render inline — opened directly in the desktop's default media app. */
export const DIRECT_MEDIA_EXTS = new Set([
  "mp4", "webm", "mov", "mkv", "avi", "m4v", "ogv",
  "mp3", "wav", "ogg", "flac", "m4a", "opus", "aac",
]);

const MAC_PACKAGE_EXTS = [
  ".app", ".pkg", ".mpkg", ".workflow", ".action", ".prefpane", ".saver", ".bundle",
  ".plugin", ".framework", ".kext", ".appex", ".xpc", ".qlgenerator", ".mdimporter",
  ".component", ".service", ".wdgt", ".scptd", ".osax",
];

/** Whether `o` is a local video/audio file clicked without a line number. */
export function isDirectMedia(o) {
  if (!o || o.machine || (o.line ?? 0) > 0) return false;
  const base = String(o.path ?? "").split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
  return Boolean(ext && DIRECT_MEDIA_EXTS.has(ext));
}

/** Whether a folder path looks like a macOS executable package bundle (`open` would run it). */
export function isMacPackage(path) {
  const lower = String(path ?? "").replace(/\/+$/, "").toLowerCase();
  return MAC_PACKAGE_EXTS.some((ext) => lower.endsWith(ext));
}

const psQuote = (s) => "'" + String(s).replace(/'/g, "''") + "'";
const OPEN_LINUX_SH = `[ -e "$1" ] || { echo 'It is no longer there.' >&2; exit 1; }
if command -v gio >/dev/null 2>&1; then exec gio open "$1"; fi
command -v xdg-open >/dev/null 2>&1 || { echo 'Neither gio nor xdg-open is installed.' >&2; exit 1; }
setsid -f xdg-open "$1" >/dev/null 2>&1`;

const OPEN_FOLDER_LINUX_SH = `[ -d "$1" ] || { echo 'That folder is no longer there.' >&2; exit 1; }
if command -v strata >/dev/null 2>&1; then setsid -f strata "$1" >/dev/null 2>&1; exit 0; fi
if command -v gio >/dev/null 2>&1; then exec gio open "$1"; fi
command -v xdg-open >/dev/null 2>&1 || { echo 'No file manager opener is installed.' >&2; exit 1; }
setsid -f xdg-open "$1" >/dev/null 2>&1`;

/** Builds the platform command to open a safe media file in its default desktop app. */
export function pickOpenMediaCommand(path, platform) {
  if (platform === "windows" || platform === "win32") {
    return { program: "powershell.exe", args: ["-NoProfile", "-NoLogo", "-Command", `& { Invoke-Item -LiteralPath $args[0] } ${psQuote(path)}`] };
  }
  if (platform === "macos" || platform === "darwin") {
    return { program: "open", args: [path] };
  }
  return { program: "/bin/sh", args: ["-c", OPEN_LINUX_SH, "open-media", path] };
}

/** Builds the platform command to open an external local folder in the user's file manager. */
export function pickOpenExternalFolderCommand(path, platform, fileManager = null) {
  const ownCmd = Array.isArray(fileManager?.command) ? fileManager.command : [];
  if (ownCmd.length && ownCmd.every((p) => typeof p === "string" && p)) {
    return { program: ownCmd[0], args: [...ownCmd.slice(1), path] };
  }
  if (platform === "windows" || platform === "win32") {
    return { program: "explorer.exe", args: [String(path).replace(/\//g, "\\")] };
  }
  if (platform === "macos" || platform === "darwin") {
    if (isMacPackage(path)) return null;
    return { program: "open", args: [path] };
  }
  return { program: "/bin/sh", args: ["-c", OPEN_FOLDER_LINUX_SH, "open-folder", path] };
}

/**
 * Given a relative path that missed directly under `cwd` (e.g. `herdr-chat/pet.js` or `scripts/pet_craft.py`),
 * returns ordered `{ root, subPath, isDir }` search specs across matching sibling spaces/checkouts and `cwd`.
 */
export function relativeSearchSpecs(rawPath, cwd, spaceList = []) {
  const s = String(rawPath ?? "").trim();
  if (!s || s.startsWith("/") || s.startsWith("~") || /(^|\/)\.\.(\/|$)/.test(s)) return [];
  const isDir = s.endsWith("/");
  const clean = s.replace(/^\.\//, "").replace(/\/+$/, "");
  if (!clean) return [];
  const specs = [];
  const seen = new Set();
  const push = (root, subPath) => {
    const normRoot = String(root ?? "").replace(/\/+$/, "");
    if (!normRoot || !normRoot.startsWith("/") || !subPath) return;
    const key = `${normRoot}\0${subPath}`;
    if (seen.has(key)) return;
    seen.add(key);
    specs.push({ root: normRoot, subPath, isDir });
  };
  const slash = clean.indexOf("/");
  if (slash > 0) {
    const head = clean.slice(0, slash);
    const rest = clean.slice(slash + 1);
    if (rest) {
      for (const sp of spaceList ?? []) {
        if (!sp || sp.machine || typeof sp.folder !== "string") continue;
        const folder = sp.folder.replace(/\/+$/, "");
        if (baseName(folder) === head) push(folder, rest);
      }
      if (cwd && cwd.startsWith("/")) {
        const parent = parentOf(cwd);
        if (parent && parent !== "/") push(`${parent}/${head}`, rest);
      }
    }
  }
  if (cwd && cwd.startsWith("/")) push(cwd, clean);
  return specs;
}

/** Returns the single unambiguous suffix match in `files` for `suffix`, or null if 0 or >1 match. */
export function matchUniqueSuffix(files, suffix, isDir = false) {
  const tail = String(suffix ?? "").replace(/^\/+|\/+$/g, "");
  if (!tail || !Array.isArray(files)) return null;
  if (isDir) {
    const dirs = new Set();
    const prefix = `${tail}/`;
    const mid = `/${tail}/`;
    for (const f of files) {
      const p = String(f ?? "");
      if (p.startsWith(prefix)) dirs.add(tail);
      else {
        const idx = p.indexOf(mid);
        if (idx >= 0) dirs.add(p.slice(0, idx + tail.length + 1));
      }
      if (dirs.size > 1) return null;
    }
    return dirs.size === 1 ? [...dirs][0] : null;
  }
  let found = null;
  const end = `/${tail}`;
  for (const f of files) {
    const p = String(f ?? "");
    if (p === tail || p.endsWith(end)) {
      if (found && found !== p) return null;
      found = p;
    }
  }
  return found;
}
