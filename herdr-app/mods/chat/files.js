// Open a file a tool touched or an answer linked (visual-v2.md §6, "clickable file paths"):
// 0. a page of this computer (.html …) that another mod shares a click opener for (files-mod.js pageOpener: Inapse
//    Spaces opens it in the space's browser, its card turned to it); if that refuses, on as below, with why;
// 1. Herdr's files viewer mod (`my-files` or `better-files`) when active in the layout:
//    opens the file in a centre viewer tab (reusing an open tab or the preview tab, and
//    jumping to `:line` / `#L10` / `#anchor` in `my-files`), on both local and remote spaces;
// 2. else herdr-nvim installed (mods/herdr-nvim/bin/herdr-nvim, as gitview's
//    nvim.js finds it): `herdr-nvim open --tab <tab> --space <space> <file>:<line>`;
// 3. else $EDITOR (the login shell's; vi without one) in a terminal pane
//    of the chat's tab (beside it, like the TUI hand-off), in the chat's folder.
// A chat in another machine's space (machines.js): its files are there, so the
// files viewer reads them with `{on: machine}` and the editor fallback runs there
// (`hc run --on`); herdr-nvim is this computer's.

import os from "os";
import { appHome, exec, hc, layout, panes, readTextFile, run, setShared, shared, spaces } from "herdr";
import { bare } from "./machines.js";
import {
  findFilesMod,
  isDirectMedia,
  matchUniqueSuffix,
  openInFilesMod,
  pageOpener,
  pickOpenExternalFolderCommand,
  pickOpenMediaCommand,
  relativeSearchSpecs,
  revealFolderInFilesPanel,
} from "./files-mod.js";

const editorCache = new Map(); // machine ("" for this computer) → argv

async function herdrNvim() {
  const bin = `${appHome()}/mods/herdr-nvim/bin/herdr-nvim`;
  try {
    return (await readTextFile(bin)) !== null ? bin : null;
  } catch {
    return null;
  }
}

async function editorArgv(machine) {
  const key = machine ?? "";
  if (editorCache.has(key)) return editorCache.get(key);
  let ed = "";
  try {
    ed = (await exec("/bin/sh", ["-lc", 'printf %s "${VISUAL:-$EDITOR}"'], machine ? { on: machine, timeout: 20000 } : {})).stdout.trim();
  } catch {}
  const argv = (ed || "vi").split(/\s+/).filter(Boolean);
  editorCache.set(key, argv);
  return argv;
}

const herdrApi = { layout, panes, run, setShared, shared, spaces };

// Reveals a folder in Herdr's Files side panel if it lies within `cwd`; else null.
export function openFolder(o) {
  return revealFolderInFilesPanel(o, herdrApi);
}

// Opens an external local folder (outside `cwd`) in the user's file manager.
export async function openExternalFolder(o) {
  if (!o || o.machine || !o.path) return null;
  const cmd = pickOpenExternalFolderCommand(o.path, os.platform(), shared("my-files.file-manager"));
  if (!cmd) return { refused: "Refused to open a package bundle as a folder" };
  const r = await exec(cmd.program, cmd.args, { timeout: 15000 }).catch((e) => ({ code: 1, stdout: "", stderr: String(e?.message ?? e) }));
  if (r.code === 0) return { how: "file-manager" };
  const refused = String(r.stderr || r.stdout || "").trim().split("\n").pop() || "Could not open folder";
  return { refused };
}

const CHECK_SPEC_SH = 'if [ -f "$1" ]; then printf "f\\n%s" "$1"; elif [ -d "$1" ]; then printf "d\\n%s" "$1"; elif [ -d "$2" ]; then printf "r"; else exit 1; fi';
const CHECK_HIT_SH = 'if [ -f "$1" ]; then printf "f\\n%s" "$1"; elif [ -d "$1" ]; then printf "d\\n%s" "$1"; else exit 1; fi';

// Safely resolves an auto-linked relative path that missed directly under `cwd`,
// checking matching sibling spaces/checkouts and unambiguous `git ls-files` suffix matches.
export async function resolveRelativeFallback(rawPath, cwd, machine = null) {
  const specs = relativeSearchSpecs(rawPath, cwd, machine ? [] : (spaces() ?? []));
  const execOpts = machine ? { on: machine, timeout: 5000 } : { timeout: 5000 };
  for (const spec of specs) {
    const direct = `${spec.root}/${spec.subPath}`;
    let rootExists = false;
    try {
      const r = await exec("/bin/sh", ["-c", CHECK_SPEC_SH, "sh", direct, spec.root], execOpts);
      if (r.code === 0) {
        if (r.stdout === "r") {
          rootExists = true;
        } else {
          const [kind, resolved] = r.stdout.split("\n");
          if (kind && resolved && (!spec.isDir || kind === "d")) return { kind, path: resolved };
        }
      }
    } catch {}
    if (!rootExists) continue;
    try {
      const listed = await exec("git", ["-C", spec.root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { ...execOpts, timeout: 3000 });
      if (listed.code === 0 && listed.stdout) {
        const files = listed.stdout.split("\0").filter(Boolean);
        const hit = matchUniqueSuffix(files, spec.subPath, spec.isDir);
        if (hit) {
          const cand = `${spec.root}/${hit}`;
          const r = await exec("/bin/sh", ["-c", CHECK_HIT_SH, "sh", cand], execOpts);
          if (r.code === 0) {
            const [kind, resolved] = r.stdout.split("\n");
            if (kind && resolved && (!spec.isDir || kind === "d")) return { kind, path: resolved };
          }
        }
      }
    } catch {}
  }
  return null;
}

// {path (absolute), line, anchor, cwd, tab, space, machine (the space's, null for this computer)}
//   → {how: "browser" | "default-app" | "my-files" | "better-files" | "herdr-nvim" | "editor", terminal?, refused?}
// refused: why the page's opener didn't take it (its last line of complaint), when it was tried.
export async function openFile(o) {
  const page = pageOpener(o, herdrApi);
  if (page) {
    const r = await exec(page.command[0], [...page.command.slice(1), o.path], { timeout: 60000 }).catch((e) => ({ code: 1, stdout: "", stderr: String(e?.message ?? e) }));
    if (r.code === 0) return { how: "browser" };
    const refused = String(r.stderr || r.stdout || "").trim().split("\n").pop() || `${page.name} could not open it`;
    return { ...(await openInViewer(o)), refused };
  }
  if (isDirectMedia(o)) {
    const cmd = pickOpenMediaCommand(o.path, os.platform());
    const r = await exec(cmd.program, cmd.args, { timeout: 15000 }).catch((e) => ({ code: 1, stdout: "", stderr: String(e?.message ?? e) }));
    if (r.code === 0) return { how: "default-app" };
  }
  return openInViewer(o);
}

async function openInViewer(o) {
  const filesMod = findFilesMod(layout());
  if (filesMod) {
    const opened = openInFilesMod(filesMod, o, herdrApi);
    if (opened) return opened;
  }
  const machine = o.machine ?? null;
  const nvim = machine ? null : await herdrNvim();
  if (nvim && o.tab) {
    const args = ["open", "--tab", String(o.tab)];
    if (o.space) args.push("--space", String(o.space));
    args.push(`${o.path}:${o.line || 1}`);
    const r = await exec(nvim, args, { cwd: o.cwd });
    if (r.code === 0) return { how: "herdr-nvim" };
  }
  const ed = await editorArgv(machine);
  const argv = /(^|\/)(n?vim?|vi|hx|helix|kak|micro|nano|emacs)$/.test(ed[0]) ? [...ed, `+${o.line || 1}`, o.path] : [...ed, o.path];
  if (!o.space || !o.tab) throw new Error("no tab to open the editor in");
  // The labels name the tab as its own machine's document does.
  const r = await hc(["run", "--bg", "--json", "--no-parent", ...(machine ? ["--on", machine] : []), "--cwd", o.cwd ?? "/",
    "--label", `herdr.space=${bare(o.space)}`, "--label", `herdr.tab=${bare(o.tab)}`, "--label", "herdr-chat.editor=1", "--", ...argv]);
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || "hc run failed");
  return { how: "editor", terminal: JSON.parse(r.stdout).address, argv };
}
