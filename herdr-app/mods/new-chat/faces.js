// A Claude Code, Codex, Antigravity or Pi terminal's two faces, as in Ovis: the terminal
// itself and its chat view (the terminal view: a chat pane whose host reads the TUI's
// session and types into it, never runs it; host/providers/claude/terminal.ts,
// host/providers/codex/terminal.ts, host/providers/antigravity/terminal.ts,
// host/providers/pi/terminal.ts).
// Both are panes of the terminal's tab, in the same place: the view sits
// right after the terminal in the tree, with its size, and one of the two is
// marked `hidden: true` in the core's layout document. Herdr doesn't draw a
// hidden pane and gives it no room (as with a chat's host pane, hostpane.js),
// and the hidden terminal keeps running at its size. So a flip swaps which
// face shows, in place, through splits and restarts. No command reaches a
// pane's `hidden`: the document is read, edited and written with the version
// read; a conflict reads again. The app takes the change in at its next read
// of the document (within half a second).
//
// Another machine's terminal (the app shows that machine's spaces: "box/t7")
// flips in that machine's document, through this computer's core (doc.get and
// doc.set with `on`), where its ids are bare ("t7"): the view's props name
// the terminal so (`attach: "t7"`), as that machine's own app reads them, and
// its host runs there (connection.js). Every app showing the tab draws the
// change: the face is the tab's, not one screen's.
//
// The same file is in mods/chat and mods/new-chat (a mod can't import
// another's): keep the two equal (tests/host/terminal-view.test.ts checks).

import { exec, panes, setShared, shared, spaces } from "herdr";
import { randomBytes } from "crypto";

export const VIEW_MOD = "chat";

// Ids: another machine's carry its name in the app ("box/t7"), bare in its own document (as machines.js).
/** @param {any} id */
export const machineOf = (id) => { const s = String(id ?? ""), at = s.indexOf("/"); return at > 0 ? s.slice(0, at) : null; };
/** @param {any} id */
export const bare = (id) => { const s = String(id ?? ""), at = s.indexOf("/"); return at > 0 ? s.slice(at + 1) : s; };
/** @param {string | null} machine @param {any} id */
export const qualify = (machine, id) => (machine && id != null && !String(id).includes("/") ? `${machine}/${id}` : id);
/** @param {string | null} machine */
const on = (machine) => (machine ? { on: machine } : {});

const HELLO = '{"jsonrpc":"2.0","id":1,"method":"hello","params":{"generation":1}}';
const q = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;

// One request over `hc connect`: its result, or a thrown error (`kind` from the core's error data).
async function rpc(method, params) {
  const req = JSON.stringify({ jsonrpc: "2.0", id: 2, method, params });
  const r = await exec("/bin/sh", ["-c", `{ printf '%s\\n' ${q(HELLO)}; printf '%s\\n' ${q(req)}; } | hc connect`]);
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `hc connect: exit ${r.code}`);
  const res = r.stdout.trim().split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((x) => x?.id === 2);
  if (!res) throw new Error(`${method}: no answer`);
  if (res.error) throw Object.assign(new Error(res.error.message ?? `${method} failed`), { kind: res.error.data?.kind ?? null });
  return res.result;
}

function walk(n, f, parent = null) {
  if (!n) return;
  f(n, parent);
  for (const c of n.children ?? []) walk(c, f, n);
}

/**
 * A terminal's faces in the document: {space, tab, term, parent, view} (the
 * terminal's node, its parent, the view's node or null), or null when the
 * terminal has no pane. `terminal`: as the document names it (bare).
 */
export function facesOf(doc, terminal) {
  for (const s of doc?.spaces ?? []) for (const t of s.tabs ?? []) {
    /** @type {any} */ let term = null;
    /** @type {any} */ let parent = null;
    /** @type {any} */ let view = null;
    /** @type {any} */ let viewParent = null;
    walk(t.root, (n, p) => {
      if (!term && n.content?.terminal === terminal) { term = n; parent = p; }
      if (!view && n.content?.mod === VIEW_MOD && n.content?.props?.attach === terminal) { view = n; viewParent = p; }
    });
    if (term) return { space: s.id, tab: t.id, tabNode: t, term, parent, view, viewParent };
  }
  return null;
}

/**
 * Keeps the paired face in the same split container and size as the currently visible face before flipping:
 * splitting a Chat view (e.g. Split down) can wrap the visible pane in a new container while leaving its hidden
 * sibling in an outer container; reuniting them keeps Chat <-> Terminal flips in the exact split slot.
 */
export function syncFacePlacement(tabNode, moving, fromParent, anchor, toParent, insertAfter = false) {
  if (!moving || !anchor) return;
  if (anchor.size) moving.size = { ...anchor.size };
  else delete moving.size;
  if (!tabNode || !fromParent || !toParent || fromParent === toParent) return;
  if (!Array.isArray(fromParent.children) || !Array.isArray(toParent.children)) return;
  const oldIdx = fromParent.children.indexOf(moving);
  if (oldIdx < 0) return;
  fromParent.children.splice(oldIdx, 1);
  const anchorIdx = toParent.children.indexOf(anchor);
  if (anchorIdx < 0) {
    fromParent.children.splice(oldIdx, 0, moving);
    return;
  }
  toParent.children.splice(insertAfter ? anchorIdx + 1 : anchorIdx, 0, moving);
  if (fromParent === tabNode.root) {
    if (fromParent.children.length === 1 && Array.isArray(fromParent.children[0]?.children)) {
      const sole = fromParent.children[0];
      delete sole.size;
      tabNode.root = sole;
    }
    return;
  }
  if (fromParent.children.length > 1) return;
  /** @type {any} */ let gp = null;
  walk(tabNode.root, (n, p) => { if (!gp && n === fromParent) gp = p; });
  if (!Array.isArray(gp?.children)) return;
  const gi = gp.children.indexOf(fromParent);
  if (gi < 0) return;
  if (fromParent.children.length === 0) gp.children.splice(gi, 1);
  else {
    const sole = fromParent.children[0];
    if (fromParent.size) sole.size = { ...fromParent.size };
    else delete sole.size;
    gp.children.splice(gi, 1, sole);
  }
}

/** Which face shows now: "chat" when the view is in the document and the terminal is hidden, else "terminal". */
export function faceOf(f) {
  return f?.view && f.term.hidden && !f.view.hidden ? "chat" : "terminal";
}

// The document's edit for each face. The chat view, added beside the terminal (with its size) when it has none:
function showChat(f, id, props) {
  let view = f.view;
  if (view) syncFacePlacement(f.tabNode, view, f.viewParent, f.term, f.parent, true);
  else {
    if (!props) throw new Error("this terminal has no chat view yet");
    const sibs = f.parent?.children;
    if (!sibs) throw new Error("the terminal's pane has no place in its tab");
    view = { id: `p${randomBytes(16).toString("hex")}`, type: "block", content: { mod: VIEW_MOD, props: { ...props, attach: id } }, ...(f.term.size ? { size: f.term.size } : {}) };
    sibs.splice(sibs.indexOf(f.term) + 1, 0, view);
  }
  delete view.hidden;
  f.term.hidden = true;
  return view;
}

function showTerminal(f) {
  if (f.view) syncFacePlacement(f.tabNode, f.term, f.parent, f.view, f.viewParent, false);
  delete f.term.hidden;
  if (f.view) f.view.hidden = true;
}

// The app writes the document after its own changes; ours waits until the
// app's latest is in it, or it would undo that change (hostpane.js inStep).
// `machine`: the document's (null: this computer's).
function inStep(doc, machine) {
  const docTabs = new Set();
  const docPanes = new Set();
  for (const s of doc?.spaces ?? []) for (const t of s.tabs ?? []) {
    docTabs.add(t.id);
    walk(t.root, (n) => { if (!n.children?.length) docPanes.add(n.id); });
  }
  const mine = (id) => machineOf(id) === machine;
  const appTabs = spaces().flatMap((s) => s.tabs.map((t) => t.id)).filter(mine).map(bare);
  const appPanes = panes().map((p) => p.pane).filter(mine).map(bare);
  return appTabs.length === docTabs.size && appTabs.every((t) => docTabs.has(t))
    && appPanes.length === docPanes.size && appPanes.every((p) => docPanes.has(p));
}

/** The terminal views that hold something only they have, such as unsent text (chat id → true; mods/chat/main.js publishUnsent): setAllFaces hides them, never closes them. */
export const UNSENT = "herdr-chat.unsent";

/** The face each terminal shows as this app's last flip left it, and when (shared by the mods: a hidden view never takes the keyboard). */
export const FACES = "herdr-chat.faces";

/** {face, at} for `terminal` (the app's address), else null. Another app showing the tab may have flipped it since: the document has the last word. */
export function sharedFace(terminal) {
  const v = shared(FACES)?.[terminal] ?? null;
  return typeof v === "string" ? { face: v, at: 0 } : v?.face ? v : null;
}

/** Tells the mods which face each terminal shows now (address → face), as the document just written has it. */
function shareFaces(faces) {
  const now = Date.now();
  const liveTerms = new Set((panes?.() ?? []).map((p) => p?.terminal).filter(Boolean));
  const merged = { ...(shared(FACES) ?? {}), ...Object.fromEntries(Object.entries(faces).map(([a, face]) => [a, { face, at: now }])) };
  const kept = Object.entries(merged)
    .filter(([k, v]) => k in faces || liveTerms.has(k) || (v && typeof v === "object" && now - Number(v.at || 0) < 7 * 86400 * 1000))
    .sort((a, b) => (Number(b[1]?.at) || 0) - (Number(a[1]?.at) || 0))
    .slice(0, Math.max(60, Object.keys(faces).length));
  setShared(FACES, Object.fromEntries(kept));
}

/**
 * Shows `face` ("chat" | "terminal" | "toggle": the other one) of `terminal`.
 * `props`: the chat view's, when it has none yet (it's added beside the
 * terminal, with its size). Resolves {face, pane (the view's), term (the
 * terminal's pane), tab, created}; throws why not. `cx`: the calling view's
 * context (its sleep, between tries).
 */
/** @param {any} cx @param {string} terminal the app's address ("t5", "box/t5") @param {"chat" | "terminal" | "toggle"} face @param {object | null} [props] */
export async function flip(cx, terminal, face, props = null) {
  const machine = machineOf(terminal), id = bare(terminal);
  for (let i = 0; ; i++) {
    const { value, version } = await rpc("doc.get", { name: "herdr-app", ...on(machine) });
    if (!value?.spaces) throw new Error(machine ? `no layout document on ${machine}` : "no layout document");
    // Another machine's document reaches this app later (its core's event, then a read over its link).
    if (!inStep(value, machine) && i < (machine ? 16 : 8)) {
      await cx.sleep(150);
      continue;
    }
    const f = facesOf(value, id);
    if (!f) throw new Error(`terminal ${terminal} has no pane ${machine ? `on ${machine}` : "here"}`);
    /** @type {any} */ let view = f.view;
    let created = false;
    const want = face === "toggle" ? (faceOf(f) === "chat" ? "terminal" : "chat") : face;
    if (want === "chat") {
      created = !view;
      view = showChat(f, id, props);
    } else showTerminal(f);
    try {
      await rpc("doc.set", { name: "herdr-app", value, version, ...on(machine) });
      shareFaces({ [terminal]: want });
      return { face: want, pane: qualify(machine, view?.id ?? null), term: qualify(machine, f.term.id), tab: qualify(machine, f.tab), created };
    } catch (/** @type {any} */ e) {
      if (e?.kind !== "conflict" || i >= 10) throw e;
    }
  }
}

/**
 * One face for every terminal of a document, in place. "terminal": each chat view's pane leaves the document, since a
 * view that's only hidden keeps its host (a Node process) running; without its pane the host ends itself
 * (host/panewatch.ts). A view that `keep(chat)` says holds something unsent is hidden instead, as a flip leaves it.
 * "chat": every terminal in `views` (id → its chat view's props) shows its view, added where it has none.
 * Returns {faces: what changed (terminal id → face), closed, kept, opened: terminal ids, panes: terminal id → {term, view} (pane ids)}.
 */
export function setAllFaces(doc, face, { views = {}, keep = () => false } = {}) {
  /** @type {{ faces: Record<string, string>, closed: string[], kept: string[], opened: string[], panes: Record<string, { term: string, view: string | null }> }} */
  const out = { faces: {}, closed: [], kept: [], opened: [], panes: {} };
  const ids = new Set(face === "chat" ? Object.keys(views) : []);
  if (face !== "chat") for (const s of doc?.spaces ?? []) for (const t of s.tabs ?? []) walk(t.root, (n) => {
    if (n.content?.mod === VIEW_MOD && typeof n.content?.props?.attach === "string") ids.add(n.content.props.attach);
  });
  for (const id of ids) {
    const f = facesOf(doc, id);
    // No pane of its own, or no place to put the other face: as it is.
    if (!f?.parent?.children) continue;
    const shows = faceOf(f);
    if (face === "chat") {
      if (shows === "chat") continue;
      showChat(f, id, views[id]);
      out.opened.push(id);
    } else {
      const kept = keep(f.view.content.props.chat);
      if (kept) out.kept.push(id);
      if (kept && shows === "terminal") continue;
      showTerminal(f);
      if (!kept) {
        // Read again: showTerminal may have moved the terminal beside the view.
        const { viewParent, view } = /** @type {any} */ (facesOf(doc, id));
        viewParent.children.splice(viewParent.children.indexOf(view), 1);
        out.closed.push(id);
      }
    }
    out.faces[id] = face;
    out.panes[id] = { term: f.term.id, view: facesOf(doc, id)?.view?.id ?? null };
  }
  return out;
}

/** setAllFaces on this computer's document, in one write (another machine's faces are in its own document, by its own setting).
 *  @param {any} cx @param {"chat" | "terminal"} face @param {{ views?: Record<string, object>, keep?: (chat: string) => boolean }} o */
export async function flipAll(cx, face, o) {
  for (let i = 0; ; i++) {
    const { value, version } = await rpc("doc.get", { name: "herdr-app" });
    if (!value?.spaces) throw new Error("no layout document");
    if (!inStep(value, null) && i < 8) {
      await cx.sleep(150);
      continue;
    }
    const r = setAllFaces(value, face, o);
    if (!Object.keys(r.faces).length) return r;
    try {
      await rpc("doc.set", { name: "herdr-app", value, version });
      shareFaces(r.faces);
      return r;
    } catch (/** @type {any} */ e) {
      if (e?.kind !== "conflict" || i >= 10) throw e;
    }
  }
}

/** The terminal (the app's address) a chat view pane (the app's id) is the face of, else null. */
export async function viewTerminal(pane) {
  const machine = machineOf(pane), id = bare(pane);
  const { value } = await rpc("doc.get", { name: "herdr-app", ...on(machine) });
  /** @type {string | null} */ let out = null;
  for (const s of value?.spaces ?? []) for (const t of s.tabs ?? []) walk(t.root, (n) => {
    if (!out && n.id === id && n.content?.mod === VIEW_MOD && typeof n.content?.props?.attach === "string") out = n.content.props.attach;
  });
  return out ? qualify(machine, bare(out)) : null;
}

/** The chat view's props for a terminal: a new chat id, its agent (claude or codex), the terminal and its folder. */
export function viewProps(terminal, cwd, provider = "claude") {
  return { chat: `tv-${randomBytes(6).toString("hex")}`, provider, attach: terminal, ...(cwd ? { cwd } : {}) };
}

/** Until `pane` is in the app (it takes a document change in at its next read): true, or false after `ms`. */
export async function appHas(cx, pane, ms = 2000) {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await cx.sleep(50)) if (panes().some((p) => p.pane === pane)) return true;
  return false;
}
