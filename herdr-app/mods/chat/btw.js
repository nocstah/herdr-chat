// Split-right `/btw` side-chat pane (`props.btw`) and parent-chat compact strip.
//
// Styled and wired to behave like a native `HerdrChat` pane:
//   - Matching glass background + smoothstep text-column scrim (`COL_MAX = 800`, `glass.json` fallback)
//   - Native empty state (centered icon, title, floating composer) and bottom floating `composer-card` + `underRow`
//   - Native `cards.js` / `rich.js` conversation visuals: right-aligned user bubbles (`verbatimUserMarkdown`),
//     collapsible thinking rails, collapsible work-group tool rows, host-highlighted code cards + mermaid + tables
//   - Native keyboard & selection ergonomics: `Enter` sends (`HerdrChatComposer`), `Shift+Enter` newline,
//     `Esc` stops, `typeAnywhere` / `pasteAnywhere` / `hoverClaim`, `Super+C` copies active selection,
//     `Ctrl+L` (and floating pill) quotes selected text directly into the main chat composer,
//     right-click context menu (Copy selection / Copy message / Copy for chat / Pane actions), and `↓ Latest` pill.

import { randomBytes } from "crypto";
import * as fs from "fs/promises";
import { div } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle, Scrollbar, Textarea, TextareaState, TextView } from "gpui-base";
import { appHome, exec, focused, home, keys, openOverlay, panes, run, setShared, shared, spaces, theme } from "herdr";
import { Connection } from "./connection.js";
import { keepKeys } from "./keymap.js";
import { actionName, bindShortcuts, keyHint, loadShortcuts } from "./shortcuts.js";
import { allModPanes } from "./place.js";
import { blocks, copyButton, prose } from "./rich.js";
import { statusIcon } from "./cards.js";
import { SPACE } from "./space.js";
import { flavorPalette, toolVerb } from "./flavor.js";
import { verbatimUserMarkdown } from "./paste.js";
import { formatForChat } from "./chat-copy.js";
import { messageMenuItems, updateSelection } from "./selcopy.js";
import { buildChatMenu, paneMenuItems } from "./panemenu.js";
import { HOVER_CLAIM_MS, consumeShieldedTyping, mayClaim, shieldTyping, typedChar } from "./claim.js";
import { LINUX, MAC } from "./platform.js";
import { fileLink, resolveFilePath } from "./paths.js";
import { openFile } from "./files.js";
import { copyField } from "./composer.js";
import { resolveChatGlass, GLASS_SHARED, glassColumnPalette } from "./glass.js";
import { MOD, PROVIDER_NAMES, absTime, alpha, beginChatFrame, endChatFrame, homeRel, icon, message, monoFont, plural, providerIcon, relTime, spinner } from "./util.js";
import {
  BTW_PANES_SHARED,
  BTW_QUOTE_SHARED,
  btwEngineLabel,
  btwStatusSummary,
  btwThreadLabel,
  canPromoteBtwThread,
  findLiveBtwPane,
  formatBtwQuote,
  formatBtwSelectionQuote,
  formatBtwThreadQuote,
  pickActiveBtwThread,
  registerBtwPane,
  summarizeBtwTools,
  unregisterBtwPane,
} from "./btw-logic.js";

const SCROLL_ID = "herdr-btw-scroll";
const COL_MAX = 800;
const LINE_H = "24px";

function formatDuration(startedAt, endedAt) {
  if (!startedAt || !endedAt || endedAt < startedAt) return null;
  const sec = (endedAt - startedAt) / 1000;
  if (sec < 1) return "<1s";
  if (sec < 60) return `${sec.toFixed(sec < 10 ? 1 : 0)}s`;
  const m = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return rem ? `${m}m ${rem}s` : `${m}m`;
}

function shortModelName(m) {
  if (!m) return null;
  const clean = String(m).split("/").pop() || String(m);
  return clean.replace(/-\d{8}$/, "").replace(/^(Claude|Anthropic|OpenAI|Google)\s+/i, "");
}

function thinkingPreview(text) {
  const one = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!one) return null;
  return one.length > 96 ? `${one.slice(0, 95).trimEnd()}…` : one;
}

export class BtwPane {
  /** @param {any} p @param {any} cx */
  constructor(p, cx) {
    this.p = p ?? {};
    this.btwId = String(this.p.id || `btw-${randomBytes(4).toString("hex")}`);
    this.parentChat = String(this.p.parentChat || "");
    this.parentPane = this.p.parentPane ?? null;
    this.parentName = typeof this.p.parentName === "string" && this.p.parentName.trim() ? this.p.parentName.trim() : null;
    this.provider = this.p.provider ?? null;
    this.providerName = this.p.providerName ?? (this.provider ? PROVIDER_NAMES[this.provider] ?? this.provider : "Agent");
    this.cwd = this.p.cwd ?? null;
    this.machine = this.p.machine ?? null;
    this.homeDir = home();
    this.parentModel = null;

    this.place = null; // { pane, tab, space }
    this.renamedPane = false;
    this.placeLooking = false;
    this.placeTried = 0;

    this.width = 0;
    this.height = 0;
    this.glassFile = null;
    if (shared(GLASS_SHARED) === undefined) {
      cx.spawn(async (cx) => {
        try {
          const text = await fs.readFile(`${appHome()}/glass.json`, "utf8");
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed === "object") {
            this.glassFile = parsed;
            cx.notify();
          }
        } catch {}
      });
    }

    /** @type {{ threads: any[], activeId: string | null } | null} */
    this.btw = null;
    this.selectedId = this.p.threadId ?? null;
    this.composingNew = Boolean(this.p.composeNew);
    /** @type {Set<string>} */
    this.expanded = new Set();
    /** @type {Map<string, boolean>} Explicit user open/close choices for thinking & tool groups */
    this.toggled = new Map();
    /** @type {Map<string, number>} */
    this.copiedAt = new Map();
    this.hoverKey = null;
    this.svgHover = null;
    this.textSelection = null;
    this.flashText = null;
    this.submitting = false;
    this.promoting = false;
    this.closingExplicit = false;
    this.closed = false;
    this.followBottom = true;
    this.lastScrollSig = "";

    this.keysElsewhere = false;
    this.pointerIn = false;
    this.pointerInAt = 0;

    this.rootFocus = cx.focus_handle();
    this.scroll = ScrollHandle.new();
    this.inputFocused = false;
    this.inputPlaceholder = "Ask a side question…";
    this.input = null;
    this.createInput(this.inputPlaceholder);

    this.conn = new Connection({
      chat: this.parentChat,
      cwd: this.cwd ?? home(),
      attachOnly: true,
      machine: () => this.machine,
      onRecord: (rec, cx) => this.onRecord(rec, cx),
      onFlush: (cx) => cx.notify(),
      onChange: (cx) => cx.notify(),
      log: () => {},
    });
    this.conn.start(cx);

    cx.spawn(async (cx) => {
      await loadShortcuts();
      bindShortcuts(cx);
      keepKeys(cx);
      cx.notify();
    });

    this.lookupPlace(cx);
    cx.timer.every(500, (cx) => this.tick(cx));
    cx.timer.after(80, () => {
      if (!this.closed) this.input?.focus?.();
    });
  }

  createInput(placeholder) {
    const old = this.input;
    this.inputPlaceholder = placeholder;
    const ta = TextareaState.new({ placeholder });
    ta.set_auto_grow(1, 8);
    ta.on("change", (_e, cx) => cx.notify());
    ta.on("focus", (_e, cx) => {
      this.inputFocused = true;
      this.keysElsewhere = false;
      cx.notify();
    });
    ta.on("blur", (_e, cx) => {
      this.inputFocused = false;
      cx.notify();
    });
    this.input = ta;
    if (old) {
      try { old.release?.(); } catch {}
    }
  }

  syncPlaceholder(want, cx) {
    if (this.closed || !this.input || this.inputPlaceholder === want) return;
    if (String(this.input.value?.() ?? "") !== "") return;
    const wasFocused = this.inputFocused;
    this.createInput(want);
    if (wasFocused) {
      cx.timer.after(0, () => {
        if (!this.closed) this.input?.focus?.();
      });
    }
  }

  focusInput() {
    this.keysElsewhere = false;
    this.pointerInAt = 0;
    this.input?.focus?.();
  }

  // ---- layout & glass -----------------------------------------------------------

  glassCfg() {
    const live = shared(GLASS_SHARED);
    return live && typeof live === "object" ? live : this.glassFile;
  }

  glassPlan(t) {
    return resolveChatGlass(t.background, this.glassCfg());
  }

  glassColumn(t, plan = this.glassPlan(t)) {
    if (!plan.active || plan.columnAdd <= 0) return null;
    const { rgb, columnAdd: add, fadePx } = plan;
    const STRIP_PX = 4;
    const pal = glassColumnPalette(rgb, add, fadePx, STRIP_PX);
    const left = pal.left.map((bg) => div().flex_none().w(STRIP_PX).h_full().bg(bg));
    const right = pal.right.map((bg) => div().flex_none().w(STRIP_PX).h_full().bg(bg));
    return div().absolute().top(0).bottom(0).left(0).right(0).overflow_hidden().flex().justify_center()
      .child(h_flex().flex_none().h_full()
        .children(left)
        .child(div().flex_none().h_full().w(Math.min(COL_MAX, this.width || COL_MAX)).bg(pal.center))
        .children(right));
  }

  pad() {
    return this.width && this.width < 600 ? 12 : 24;
  }

  colW() {
    return Math.min(COL_MAX, this.width || COL_MAX) - 2 * this.pad();
  }

  column(el) {
    return div().w_full().flex().justify_center().child(el.w_full().min_w(0).max_w(COL_MAX).px(this.pad()));
  }

  // ---- host records -------------------------------------------------------------

  onRecord(rec, cx) {
    if (rec.t === "snapshot") {
      const st = rec.state ?? {};
      if (st.provider) this.provider = st.provider;
      if (st.providerName) this.providerName = st.providerName;
      if (st.cwd) this.cwd = st.cwd;
      if (st.model?.name || st.model?.id) this.parentModel = st.model.name ?? st.model.id;
      if (!this.parentName && st.sessionName) this.parentName = st.sessionName;
      this.applyBtw(st.btw ?? null);
      return;
    }
    if (rec.t === "patch" && rec.state) {
      if (rec.state.provider) this.provider = rec.state.provider;
      if (rec.state.providerName) this.providerName = rec.state.providerName;
      if (rec.state.cwd) this.cwd = rec.state.cwd;
      if (rec.state.model?.name || rec.state.model?.id) this.parentModel = rec.state.model.name ?? rec.state.model.id;
      if (!this.parentName && rec.state.sessionName) this.parentName = rec.state.sessionName;
      if ("btw" in rec.state) this.applyBtw(rec.state.btw ?? null);
    }
  }

  applyBtw(next) {
    const prevIds = new Set((this.btw?.threads ?? []).map((t) => t.id));
    this.btw = next && Array.isArray(next.threads) && next.threads.length ? next : null;
    if (this.btw) {
      const added = this.btw.threads.find((t) => !prevIds.has(t.id));
      if (added) {
        this.selectedId = added.id;
        this.composingNew = false;
        this.followBottom = true;
      } else if (this.selectedId && !this.btw.threads.some((t) => t.id === this.selectedId)) {
        this.selectedId = this.btw.activeId ?? this.btw.threads[this.btw.threads.length - 1]?.id ?? null;
      } else if (!this.selectedId && !this.composingNew) {
        this.selectedId = this.btw.activeId ?? this.btw.threads[this.btw.threads.length - 1]?.id ?? null;
      }
    } else {
      this.selectedId = null;
    }
  }

  activeThread() {
    if (this.composingNew) return null;
    return pickActiveBtwThread(this.btw, this.selectedId);
  }

  lookupPlace(cx) {
    if (this.placeLooking || this.closed || Date.now() - this.placeTried < 600) return;
    if (this.place && panes().some((p) => p.pane === this.place.pane)) {
      this.publishPane();
      return;
    }
    this.placeLooking = true;
    this.placeTried = Date.now();
    cx.spawn(async (cx) => {
      try {
        const all = await allModPanes(MOD);
        const live = panes();
        const hit = all.find((x) => x.props?.btw?.id === this.btwId && live.some((p) => p.pane === x.pane));
        if (hit && !this.closed) {
          this.place = { pane: hit.pane, tab: hit.tab, space: hit.space };
          this.publishPane();
          if (!this.renamedPane) {
            this.renamedPane = true;
            run("pane.rename", { pane: hit.pane, name: "/btw" });
          }
          cx.notify();
        }
      } catch {} finally {
        this.placeLooking = false;
      }
    });
  }

  myPane() {
    if (this.place?.pane) {
      const found = panes().find((p) => p.pane === this.place.pane);
      if (found) return found;
    }
    return null;
  }

  publishPane() {
    if (!this.place?.pane || !this.parentChat || this.closed) return;
    const cur = shared(BTW_PANES_SHARED);
    const prev = cur && typeof cur === "object" ? cur[this.parentChat] : null;
    if (prev?.pane === this.place.pane && prev?.btwId === this.btwId) return;
    setShared(BTW_PANES_SHARED, registerBtwPane(cur, this.parentChat, { pane: this.place.pane, tab: this.place.tab, btwId: this.btwId }, panes()));
  }

  tick(cx) {
    if (this.closed) return;
    let changed = false;
    if (!this.place || !panes().some((p) => p.pane === this.place.pane)) {
      this.lookupPlace(cx);
    } else {
      this.publishPane();
    }
    if (this.flashText && Date.now() - this.flashText.at > 4500) {
      this.flashText = null;
      changed = true;
    }
    if (this.copiedAt.size) {
      const now = Date.now();
      for (const [k, at] of this.copiedAt) {
        if (now - at > 1500) {
          this.copiedAt.delete(k);
          changed = true;
        }
      }
    }
    if (this.btw?.threads?.some((t) => t.exchanges?.some((e) => e.state === "asking"))) {
      changed = true;
    }
    if (changed) cx.notify();
  }

  flash(text, cx) {
    this.flashText = text ? { text, at: Date.now() } : null;
    cx?.notify?.();
  }

  req(op, args = {}, opts) {
    return this.conn.req(op, args, opts);
  }

  // ---- keyboard, selection & pointer ergonomics ---------------------------------

  pressIn() {
    this.keysElsewhere = false;
    this.pointerInAt = 0;
  }

  hoverClaim(hovered, cx) {
    this.pointerIn = hovered;
    if (!hovered || !this.keysElsewhere) return;
    const at = (this.pointerInAt = Date.now());
    cx.timer.after(HOVER_CLAIM_MS, () => {
      if (this.closed || !this.pointerIn || this.pointerInAt !== at) return;
      const me = this.myPane();
      if (!mayClaim({
        composerFocused: this.inputFocused,
        busy: false,
        keysElsewhere: Boolean(this.keysElsewhere),
        focused: focused(),
        pane: me?.pane ?? null,
        tab: me?.tab ?? null,
      })) return;
      this.keysElsewhere = false;
      this.rootFocus?.focus?.();
      cx.notify();
    });
  }

  typeAnywhere(e, cx) {
    const shielded = consumeShieldedTyping(e);
    if (shielded || this.inputFocused || this.closed) return;
    const ch = typedChar(e);
    if (ch == null) return;
    this.textSelection = null;
    this.focusInput();
    this.input?.replace?.(ch);
    cx.stop_propagation();
    cx.notify();
  }

  pasteIntoInput(cx) {
    if (!this.input) return;
    let text = "";
    try { text = cx.read_from_clipboard() ?? ""; } catch {}
    if (text) {
      this.input.replace?.(text);
      cx.notify();
      return;
    }
    if (!LINUX) return;
    cx.spawn(async (cx) => {
      const r = await exec("wl-paste", ["--no-newline", "--type", "text"], { on: "", timeout: 800 }).catch(() => null);
      if (!this.closed && this.inputFocused && r?.code === 0 && r.stdout) {
        this.input?.replace?.(r.stdout);
        cx.notify();
      }
    });
  }

  pasteAnywhere(cx) {
    if (this.closed) return;
    this.textSelection = null;
    this.focusInput();
    this.pasteIntoInput(cx);
  }

  onTextSelection(viewId, sel, meta, cx) {
    const prev = this.textSelection;
    const next = updateSelection(prev, viewId, sel, meta);
    if (prev === next || (prev && next && prev.viewId === next.viewId && prev.text === next.text && prev.range?.start === next.range?.start && prev.range?.end === next.range?.end)) return;
    this.textSelection = next;
    cx?.notify?.();
  }

  activeSelectionText() {
    return this.textSelection?.text?.trim() ? this.textSelection.text : null;
  }

  copySelectedText(cx) {
    const text = this.activeSelectionText();
    if (text) {
      cx.write_to_clipboard(text);
      this.flash(`Copied ${plural(text.length, "character")}`, cx);
    } else {
      this.flash("Nothing selected to copy", cx);
    }
  }

  quoteSelectionToMain(cx) {
    const sel = this.textSelection;
    const raw = (sel?.markdown ?? sel?.text ?? "").trim();
    if (!raw) return false;
    const active = this.activeThread();
    const ex = active?.exchanges?.find((e) => {
      const k = `${active.id}:${e.id}`;
      return k === sel.itemId || k.replace(/[^a-z0-9_-]/gi, "-") === sel.itemId;
    }) ?? null;
    const formatted = formatBtwSelectionQuote(raw, ex?.question ?? "");
    if (!formatted) return false;
    this.textSelection = null;
    this.quoteToMain(formatted, cx, "Quoted selection into main chat");
    return true;
  }

  focusOrQuoteSelection(cx) {
    if (this.quoteSelectionToMain(cx)) return;
    this.focusInput();
    cx.notify();
  }

  handleEscape(cx) {
    const active = this.activeThread();
    const activeAsking = Boolean(active?.exchanges?.some((e) => e.state === "asking"));
    if (activeAsking) {
      this.cancelActive(cx);
      return;
    }
    if (this.textSelection) {
      this.textSelection = null;
      cx.notify();
      return;
    }
    if (this.composingNew && (this.btw?.threads?.length ?? 0) > 0) {
      this.composingNew = false;
      cx.notify();
    }
  }

  openContextMenu(copyItems = []) {
    this.pressIn();
    const me = this.myPane();
    let keyBindings = [];
    try { keyBindings = keys() ?? []; } catch {}
    const paneItems = me
      ? paneMenuItems({ pane: me.pane, tab: me.tab ?? null, zoomed: Boolean(me.zoomed) }, { keyBindings, mac: MAC })
      : [];
    const menu = buildChatMenu(copyItems, paneItems);
    if (!menu.items.length) return;
    openOverlay({
      mod: MOD,
      kind: "popup",
      props: { messageMenu: { items: menu.items, modName: MOD } },
      width: menu.width,
      height: menu.height,
    });
  }

  openPaneMenu() {
    const sel = this.activeSelectionText();
    this.openContextMenu(sel ? messageMenuItems(sel, null) : []);
  }

  openMessageMenu(text) {
    const sel = this.activeSelectionText();
    this.openContextMenu(messageMenuItems(sel, text));
  }

  // ---- actions ------------------------------------------------------------------

  submit(cx) {
    if (this.submitting || this.closed) return;
    const text = String(this.input?.value?.() ?? "").trim();
    if (!text) return;
    const active = this.activeThread();
    const activeAsking = Boolean(active?.exchanges?.some((e) => e.state === "asking"));
    if (active && activeAsking) {
      return this.flash("Wait for this answer to finish, or click + New for another question", cx);
    }
    this.input.set_value("");
    this.submitting = true;
    this.followBottom = true;
    this.textSelection = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        if (active && !this.composingNew) {
          const d = await this.req("btw_follow", { thread: active.id, question: text });
          if (d?.btw) this.applyBtw(d.btw);
        } else {
          this.composingNew = false;
          const d = await this.req("btw_ask", { question: text });
          if (d?.btw) this.applyBtw(d.btw);
          if (d?.thread?.id) this.selectedId = d.thread.id;
        }
      } catch (e) {
        this.input?.set_value?.(text);
        this.flash(message(e), cx);
      } finally {
        this.submitting = false;
        this.input?.focus?.();
        cx.notify();
      }
    });
  }

  retryExchange(ex, thread, cx) {
    const q = String(ex?.question ?? "").trim();
    if (!q || this.submitting) return;
    this.submitting = true;
    this.followBottom = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const d = thread && thread.exchanges.length > 1
          ? await this.req("btw_follow", { thread: thread.id, question: q })
          : await this.req("btw_ask", { question: q });
        if (d?.btw) this.applyBtw(d.btw);
        if (d?.thread?.id) this.selectedId = d.thread.id;
      } catch (e) {
        this.flash(message(e), cx);
      } finally {
        this.submitting = false;
        cx.notify();
      }
    });
  }

  cancelActive(cx) {
    const active = this.activeThread();
    if (!active) return;
    cx.spawn(async (cx) => {
      try {
        const d = await this.req("btw_cancel", { thread: active.id });
        if (d?.btw !== undefined) this.applyBtw(d.btw);
      } catch (e) {
        this.flash(message(e), cx);
      }
      cx.notify();
    });
  }

  selectThread(id, cx) {
    this.composingNew = false;
    this.selectedId = id;
    this.followBottom = true;
    this.textSelection = null;
    this.req("btw_select", { thread: id }).catch(() => {});
    this.input?.focus?.();
    cx.notify();
  }

  startNew(cx) {
    this.composingNew = true;
    this.textSelection = null;
    this.input?.focus?.();
    cx.notify();
  }

  closeThread(id, cx) {
    cx.spawn(async (cx) => {
      try {
        const d = await this.req("btw_close", { thread: id });
        if (d?.btw !== undefined) this.applyBtw(d.btw);
      } catch (e) {
        this.flash(message(e), cx);
      }
      cx.notify();
    });
  }

  focusParent() {
    if (this.parentPane && panes().some((p) => p.pane === this.parentPane)) {
      run("pane.focus", { pane: this.parentPane });
    }
  }

  quoteToMain(text, cx, toast = "Quoted into main chat composer") {
    if (!text?.trim()) return;
    setShared(BTW_QUOTE_SHARED, {
      id: `q-${Date.now()}-${randomBytes(3).toString("hex")}`,
      chat: this.parentChat,
      text,
      at: Date.now(),
    });
    this.focusParent();
    this.flash(toast, cx);
  }

  copyText(key, text, cx) {
    if (!text) return;
    cx.write_to_clipboard(text);
    this.copiedAt.set(key, Date.now());
    cx.notify();
  }

  toggleExpanded(key, cx) {
    if (this.expanded.has(key)) this.expanded.delete(key);
    else this.expanded.add(key);
    cx.notify();
  }

  toggleChoice(key, currentlyOpen, cx) {
    this.toggled.set(key, !currentlyOpen);
    cx.notify();
  }

  scrollToBottom(cx) {
    this.followBottom = true;
    const active = this.activeThread();
    const count = active?.exchanges?.length ?? 0;
    if (count > 0) {
      try { this.scroll.scroll_to_item(count); } catch {}
    }
    cx?.notify?.();
  }

  promoteActive(cx) {
    const active = this.activeThread();
    if (!active || !canPromoteBtwThread(active) || this.promoting) return;
    this.promoting = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const plan = await this.req("btw_promote", { thread: active.id });
        const spaceId = this.place?.space
          ?? (this.place?.tab ? spaces().find((sp) => sp.tabs.some((tb) => tb.id === this.place.tab))?.id ?? null : null)
          ?? focused()?.space
          ?? null;
        if (plan?.kind === "terminal" && Array.isArray(plan.argv) && plan.argv.length) {
          run("tab.new", {
            name: plan.name || this.provider || "chat",
            ...(spaceId ? { space: spaceId } : {}),
            ...(plan.folder || this.cwd ? { folder: plan.folder || this.cwd } : {}),
            argv: plan.argv,
          });
          this.flash("Promoted to a full chat tab", cx);
        } else if (plan?.kind === "chat") {
          const chat = `c-${randomBytes(4).toString("hex")}`;
          run("tab.new", {
            name: plan.provider || this.provider || "chat",
            ...(spaceId ? { space: spaceId } : {}),
            mod: MOD,
            props: {
              chat,
              provider: plan.provider || this.provider,
              ...(plan.cwd || this.cwd ? { cwd: plan.cwd || this.cwd } : {}),
              ...(plan.session ? { session: plan.session } : {}),
              ...(plan.forkFrom ? { forkFrom: plan.forkFrom } : {}),
            },
          });
          this.flash("Promoted to a full chat tab", cx);
        } else {
          this.flash("Couldn't open promoted chat tab", cx);
        }
      } catch (e) {
        this.flash(`Promote failed: ${message(e)}`, cx);
      } finally {
        this.promoting = false;
        cx.notify();
      }
    });
  }

  closePane(cx) {
    if (this.closingExplicit) return;
    this.closingExplicit = true;
    const myPane = this.place?.pane ?? null;
    const parentPane = this.parentPane;
    cx.spawn(async () => {
      try {
        if (this.conn?.status === "connected") {
          await this.req("btw_pane_closed", {}, { timeout: 2500 });
        }
      } catch {}
      if (myPane) run("pane.close", { pane: myPane });
      if (parentPane && panes().some((p) => p.pane === parentPane)) {
        run("pane.focus", { pane: parentPane });
      }
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      setShared(BTW_PANES_SHARED, unregisterBtwPane(shared(BTW_PANES_SHARED), this.parentChat, this.btwId, panes()));
    } catch {}
    if (!this.closingExplicit && this.conn?.status === "connected") {
      try {
        this.conn.link?.send({ t: "req", id: 999999, op: "btw_pane_closed" });
      } catch {}
    }
    this.input?.release?.();
    this.input = null;
    this.rootFocus?.release?.();
    this.rootFocus = null;
    this.scroll?.release?.();
    this.scroll = null;
    this.conn?.close?.();
  }

  enlarge(path, size, cx) {
    const rel = homeRel(path, appHome());
    if (!rel) return this.flash("Can't show a file outside the app's folder", cx);
    const w = Math.min(1400, Math.max(320, (size?.w ?? 900) + 48));
    const h = Math.min(1000, Math.max(240, (size?.h ?? 600) + 80));
    openOverlay({ mod: MOD, kind: "dialog", width: 0.85, height: 0.85, props: { viewer: { path: rel, w: size?.w ?? null, h: size?.h ?? null, want: [w, h] } } });
  }

  onLink(url, cx) {
    if (!url) return;
    const fl = fileLink(url);
    if (fl) {
      const resolved = resolveFilePath(fl.path, this.cwd ?? home());
      if (resolved) {
        cx.spawn(async () => {
          try {
            await openFile({
              path: resolved,
              line: fl.line ?? 1,
              anchor: fl.anchor ?? null,
              cwd: this.cwd ?? home(),
              tab: this.place?.tab ?? null,
              space: this.place?.space ?? null,
              machine: this.machine,
            });
          } catch {}
        });
        return;
      }
    }
    if (/^https?:\/\//i.test(url)) {
      const opener = /** @type {{ command?: string[] } | null} */ (shared("inapse-spaces.open-url"));
      if (Array.isArray(opener?.command) && opener.command.length > 0) {
        const sp = this.place?.space ?? null;
        const cmd = opener.command;
        const args = [...cmd.slice(1), url, ...(sp ? ["--space", sp] : [])];
        cx.spawn(async (cx) => {
          try {
            const r = await exec(cmd[0], args, { timeout: 25000 });
            if (r?.code === 0 || r?.code === 4) return;
          } catch {}
          cx.open_url(url);
        });
        return;
      }
      cx.open_url(url);
    }
  }

  renderCtx(t) {
    return {
      t,
      mono: monoFont(),
      expanded: this.expanded,
      cwd: this.cwd,
      colW: this.colW(),
      codeBg: t.background,
      line: alpha(t.border, 0.7),
      mountView: null,
      runBang: null,
      findQuery: null,
      findColor: null,
      linkSession: null,
      toggle: (key, cx) => this.toggleExpanded(key, cx),
      copy: (id, text, cx) => this.copyText(id, text, cx),
      copied: (id) => this.copiedAt.has(id),
      enlarge: (p, size, cx) => this.enlarge(p, size, cx),
      svgSize: () => null,
      traceThumb: () => {},
      imageRel: (p) => homeRel(p, appHome()),
      imagePending: () => false,
      svgHover: this.svgHover,
      setSvgHover: (key, on, cx) => {
        const next = on ? key : this.svgHover === key ? null : this.svgHover;
        if (next !== this.svgHover) {
          this.svgHover = next;
          cx.notify();
        }
      },
      onLink: (url, cx) => this.onLink(url, cx),
      onSelect: (vid, sel, meta, cx) => this.onTextSelection(vid, sel, meta, cx),
      color: (fg) => (fg?.startsWith("#") ? fg : t[fg] ?? null),
    };
  }

  // ---------------------------------------------------------------- render

  render(cx) {
    const prevFrame = beginChatFrame();
    try {
      return this.renderPane(cx);
    } finally {
      endChatFrame(prevFrame);
    }
  }

  renderPane(cx) {
    const t = theme();
    const gPlan = this.glassPlan(t);
    const glass = this.glassColumn(t, gPlan);
    const threads = this.btw?.threads ?? [];
    const active = this.activeThread();
    const activeAsking = Boolean(active?.exchanges?.some((e) => e.state === "asking"));
    const canPromote = canPromoteBtwThread(active);
    const answeredCount = (active?.exchanges ?? []).filter((e) => e.state === "answered" && e.answer?.trim()).length;
    const wantPlaceholder = active && !this.composingNew ? "Ask a follow-up…" : "Ask a side question…";
    this.syncPlaceholder(wantPlaceholder, cx);
    const textNow = String(this.input?.value?.() ?? "");
    const typed = Boolean(textNow.trim());
    const canSend = typed && !this.submitting && !activeAsking;
    const compact = Boolean(active);
    const now = Date.now();
    const c = this.renderCtx(t);

    // Smooth auto-scroll to the bottom sentinel when new output streams in.
    const scrollSig = active
      ? `${active.id}:${active.exchanges.length}:${active.exchanges.map((e) => `${e.state}:${e.answer.length}:${e.thinking?.length ?? 0}:${e.tools.length}`).join(",")}`
      : "empty";
    if (scrollSig !== this.lastScrollSig) {
      this.lastScrollSig = scrollSig;
      if (this.followBottom && active?.exchanges?.length) {
        try { this.scroll.scroll_to_item(active.exchanges.length); } catch {}
      }
    }

    // ---- top header (matches subBar / sharedBar: 34px, calm, clean) ----
    const barBtn = (id, label, { ic = null, tip = null, disabled = false, activeStyle = false, onClick } = {}) =>
      h_flex()
        .id(id)
        .flex_none()
        .h(24)
        .px(7)
        .gap(4)
        .items_center()
        .rounded(6)
        .text_size(11.5)
        .font_medium()
        .when(!disabled, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .when(disabled, (e) => e.opacity(0.42))
        .when(activeStyle && !disabled, (e) => e.bg(alpha(t.accent, 0.14)).text_color(t.accent))
        .when(!activeStyle || disabled, (e) => e.text_color(t.muted))
        .when(Boolean(tip), (e) => e.tooltip(tip))
        .when(!disabled && Boolean(onClick), (e) => e.on_click(onClick))
        .when(Boolean(ic), (e) => e.child(icon(ic, 12)))
        .when(Boolean(label), (e) => e.child(label));

    // Avoid subscribing BtwPane.render to global panes(); focusParent() verifies live existence on click.
    const parentClickable = Boolean(this.parentName && this.parentPane && this.conn.status !== "stopped" && this.conn.status !== "failed");
    const header = h_flex()
      .id("btw-header")
      .flex_none()
      .h(34)
      .w_full()
      .px(12)
      .gap(8)
      .items_center()
      .bg(t.surface)
      .border_b_1()
      .border_color(t.border)
      .text_size(12)
      .child(activeAsking ? spinner(12, t.working ?? t.accent) : providerIcon(this.provider, 14))
      .child(div().flex_none().font_semibold().text_color(t.foreground).child("/btw"))
      .when(Boolean(this.parentName), (e) =>
        e.child(
          h_flex()
            .id("btw-parent-link")
            .min_w(0)
            .max_w(220)
            .h(22)
            .px(5)
            .rounded(5)
            .items_center()
            .text_size(11.5)
            .text_color(t.dim)
            .when(parentClickable, (el) =>
              el.cursor_pointer()
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .tooltip(`Focus ${this.parentName}`)
                .on_click(() => this.focusParent()),
            )
            .child(div().min_w(0).truncate().child(`from ${this.parentName}`)),
        ),
      )
      .child(
        div()
          .flex_none()
          .px(6)
          .py(1)
          .rounded(5)
          .bg(alpha(active?.promoted ? t.ansi2 : t.accent, 0.13))
          .text_size(10.5)
          .font_medium()
          .text_color(active?.promoted ? t.ansi2 : t.accent)
          .child(active?.promoted ? "Promoted" : "Read-only"),
      )
      .child(div().flex_1())
      .when(threads.length > 0, (e) =>
        e.child(
          barBtn("btw-new-btn", "New", {
            ic: "plus",
            tip: "Start a new side question",
            activeStyle: this.composingNew,
            onClick: (_e, cx) => this.startNew(cx),
          }),
        ),
      )
      .when(Boolean(active && answeredCount > 1), (e) =>
        e.child(
          barBtn("btw-quote-all-btn", "Quote all", {
            ic: "quote",
            tip: "Quote this entire side thread into the main chat composer",
            onClick: (_e, cx) => this.quoteToMain(formatBtwThreadQuote(active), cx),
          }),
        ),
      )
      .when(Boolean(active), (e) =>
        e.child(
          barBtn("btw-promote-btn", this.promoting ? "Opening…" : "↗ Full chat", {
            tip: active.promoted
              ? "Already promoted to a full chat"
              : canPromote
                ? "Promote this read-only side thread into a full-tool chat tab"
                : "Available once the side answer finishes",
            disabled: !canPromote || this.promoting,
            onClick: (_e, cx) => this.promoteActive(cx),
          }),
        ),
      )
      .child(
        barBtn("btw-close-pane", "", {
          ic: "x",
          tip: "Close pane and discard unpromoted ephemeral side sessions",
          onClick: (_e, cx) => this.closePane(cx),
        }),
      );

    // ---- slim thread switcher (only when >1 thread or composing new alongside existing) ----
    const threadTabs =
      threads.length > 1 || (threads.length > 0 && this.composingNew)
        ? h_flex()
            .id("btw-thread-tabs")
            .flex_none()
            .w_full()
            .h(32)
            .px(10)
            .gap(5)
            .items_center()
            .overflow_x_scroll()
            .bg(alpha(t.surface, 0.82))
            .border_b_1()
            .border_color(t.border)
            .children(
              threads.map((th) => {
                const isActive = !this.composingNew && active?.id === th.id;
                const last = th.exchanges?.[th.exchanges.length - 1];
                const asking = last?.state === "asking";
                const err = last?.state === "error";
                return h_flex()
                  .id(`btw-tab-${th.id}`)
                  .flex_none()
                  .h(22)
                  .pl(8)
                  .pr(4)
                  .gap(5)
                  .items_center()
                  .rounded(6)
                  .border_1()
                  .border_color(isActive ? alpha(t.accent, 0.45) : alpha(t.border, 0.7))
                  .bg(isActive ? alpha(t.accent, 0.14) : alpha(t.background, 0.65))
                  .text_size(11.5)
                  .text_color(isActive ? t.foreground : t.muted)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_click((_e, cx) => this.selectThread(th.id, cx))
                  .when(asking, (e) => e.child(spinner(10, t.working ?? t.accent)))
                  .when(!asking && err, (e) => e.child(div().w(6).h(6).rounded(3).bg(t.ansi1)))
                  .child(div().max_w(160).truncate().child(btwThreadLabel(th)))
                  .child(
                    h_flex()
                      .id(`btw-tab-x-${th.id}`)
                      .w(15)
                      .h(15)
                      .items_center()
                      .justify_center()
                      .rounded(4)
                      .text_color(t.dim)
                      .hover((s) => s.bg(alpha(t.ansi1, 0.16)).text_color(t.ansi1))
                      .tooltip("Discard this side thread")
                      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                      .on_click((_e, cx) => {
                        cx.stop_propagation();
                        this.closeThread(th.id, cx);
                      })
                      .child(icon("x", 10)),
                  );
              }),
            )
        : null;

    const connBanner =
      this.conn.status === "stopped" || this.conn.status === "failed"
        ? div().flex_none().pt(8).child(
            this.column(
              h_flex()
                .px(12)
                .py(8)
                .gap(8)
                .items_center()
                .rounded(10)
                .bg(alpha(t.blocked, 0.1))
                .border_1()
                .border_color(alpha(t.blocked, 0.35))
                .text_size(12.5)
                .text_color(t.foreground)
                .child(icon("alert", 13).text_color(t.blocked))
                .child(div().flex_1().min_w(0).child("The parent chat host disconnected.")),
            ),
          )
        : null;

    // ---- floating composer-card + underRow (matches composer.js & chrome.js) ----
    const stopDown = (_e, cx) => cx.stop_propagation();
    const taWrap = shieldTyping(
      div()
        .id("btw-composer-box")
        .w_full()
        .min_w(0)
        .when(compact, (e) => e.flex_1())
        .cursor_text()
        .key_context("HerdrChatComposer")
        .on_action(actionName("steer"), (_e, cx) => this.submit(cx))
        .on_action(actionName("followUp"), (_e, cx) => this.submit(cx))
        .on_action("herdrchat_escape", (_e, cx) => this.handleEscape(cx))
        .on_action(actionName("stop"), (_e, cx) => this.handleEscape(cx))
        .on_action("herdrchat_copy", (_e, cx) => {
          if (!copyField(this.input, cx)) this.copySelectedText(cx);
        })
        .on_action("herdrchat_paste", (_e, cx) => this.pasteIntoInput(cx))
        .child(
          Textarea.new(this.input)
            .w_full()
            .text_size(14)
            .line_height(LINE_H)
            .text_color(t.foreground)
            .bg(alpha(t.background, 0))
            .when(compact, (e) => e.pl(16).pr(4).py(10))
            .when(!compact, (e) => e.px(16).pt(13).pb(8)),
        ),
    );

    const stopBtn = activeAsking && !typed;
    const btnSide = compact ? 30 : 32;
    const sendBtn = h_flex()
      .id(stopBtn ? "btw-stop-btn" : "btw-send-btn")
      .flex_none()
      .w(btnSide)
      .h(btnSide)
      .rounded(compact ? 9 : 10)
      .items_center()
      .justify_center()
      .when(stopBtn || canSend, (e) => e.cursor_pointer().hover((s) => s.opacity(0.85)))
      .bg(stopBtn ? t.foreground : canSend ? t.solid : t.raised)
      .text_color(stopBtn ? t.background : canSend ? t.solid_foreground : t.dim)
      .tooltip(stopBtn ? "Stop (Esc)" : "Send (Enter)")
      .on_mouse_down("left", stopDown)
      .on_click((_e, cx) => (stopBtn ? this.cancelActive(cx) : this.submit(cx)))
      .child(icon(stopBtn ? "square" : "arrow-up", stopBtn ? 11 : 15));

    const hintText = this.flashText?.text
      ?? (activeAsking
        ? "Answering read-only… · Esc stops"
        : active?.promoted
          ? "Promoted · session kept on disk"
          : `${btwEngineLabel(this.provider, active?.via)} · closing discards`);
    const hintColor = this.flashText ? t.blocked : t.dim;

    const composerCard = v_flex()
      .id("btw-composer-card")
      .w_full()
      .rounded(compact ? 14 : 18)
      .border_1()
      .border_color(this.inputFocused ? alpha(t.foreground, 0.2) : t.input)
      .bg(t.surface)
      .shadow_sm()
      .cursor_text()
      .on_mouse_down("left", () => this.focusInput())
      .when(compact, (e) =>
        e.child(
          h_flex()
            .id("btw-composer-row")
            .w_full()
            .min_w(0)
            .items_end()
            .cursor_text()
            .child(taWrap)
            .child(div().id("btw-send-wrap").flex_none().pr(6).pb(6).on_mouse_down("left", stopDown).child(sendBtn)),
        ),
      )
      .when(!compact, (e) =>
        e.child(taWrap).child(
          h_flex()
            .id("btw-composer-bar")
            .h(42)
            .pl(14)
            .pr(8)
            .gap(8)
            .items_center()
            .cursor_text()
            .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(hintColor).child(hintText))
            .child(sendBtn),
        ),
      );

    // underRow matching HerdrChat: folder on left, hint in middle (when compact), model on right.
    const cwdDisplay = (this.cwd || "").replace(this.homeDir, "~");
    const folderName = cwdDisplay === "~" || cwdDisplay === "/" ? cwdDisplay : cwdDisplay.split("/").filter(Boolean).at(-1) ?? cwdDisplay;
    const latestModel = active?.exchanges?.slice().reverse().find((e) => e.model)?.model ?? this.parentModel;
    const modelText = shortModelName(latestModel);
    const narrow = this.colW() < 340;
    const underRow = h_flex()
      .id("btw-under-row")
      .w_full()
      .h(26)
      .px(4)
      .gap(8)
      .items_center()
      .overflow_hidden()
      .child(
        h_flex()
          .flex_1()
          .min_w(0)
          .gap(4)
          .items_center()
          .overflow_hidden()
          .when(Boolean(cwdDisplay), (e) =>
            e.child(
              h_flex()
                .id("btw-folder")
                .flex_none()
                .h(24)
                .px(6)
                .gap(5)
                .items_center()
                .rounded(6)
                .text_size(12)
                .text_color(t.muted)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .tooltip(`${cwdDisplay} · click to copy`)
                .on_click((_e, cx) => {
                  cx.write_to_clipboard(this.cwd || cwdDisplay);
                  this.flash("Copied folder path", cx);
                })
                .child(icon("folder", 12.5))
                .when(!narrow, (el) => el.child(div().max_w(140).truncate().child(folderName))),
            ),
          )
          .when(compact, (e) =>
            e.child(div().flex_1().min_w(0).px(4).truncate().text_size(11.5).text_color(hintColor).child(hintText)),
          ),
      )
      .when(Boolean(modelText), (e) =>
        e.child(
          div()
            .flex_none()
            .h(24)
            .px(6)
            .flex()
            .items_center()
            .text_size(12)
            .text_color(t.muted)
            .child(div().max_w(150).truncate().child(modelText)),
        ),
      );

    const composerBlock = v_flex().w_full().gap(6).child(composerCard).child(underRow);

    // ---- root element (matching HerdrChat root) ----
    let root = v_flex()
      .id("herdr-btw-pane")
      .key_context("HerdrChat")
      .size_full()
      .min_h(0)
      .relative()
      .bg(gPlan.chatBg)
      .text_color(t.foreground)
      .text_size(13)
      .track_focus(this.rootFocus)
      .children(glass ? [glass] : [])
      .on_size_change((sz, cx) => {
        this.height = sz.height;
        if (Math.abs(sz.width - this.width) > 0.5) {
          this.width = sz.width;
          cx.notify();
        }
      })
      .on_action("herdrchat_copy", (_e, cx) => this.copySelectedText(cx))
      .on_action("herdrchat_paste_anywhere", (_e, cx) => this.pasteAnywhere(cx))
      .on_action(actionName("focusComposer"), (_e, cx) => this.focusOrQuoteSelection(cx))
      .on_action(actionName("stop"), (_e, cx) => this.handleEscape(cx))
      .on_action(actionName("latest"), (_e, cx) => this.scrollToBottom(cx))
      .on_key_down((e, cx) => this.typeAnywhere(e, cx))
      .on_hover((h, cx) => this.hoverClaim(h, cx))
      .on_mouse_down("left", () => this.pressIn())
      .on_mouse_down("right", () => this.openPaneMenu())
      .on_mouse_down_out(() => { this.keysElsewhere = true; })
      .child(header)
      .when(Boolean(threadTabs), (e) => e.child(threadTabs))
      .when(Boolean(connBanner), (e) => e.child(connBanner));

    // ---- empty state (matches HerdrChat emptyState + centered composer) ----
    if (!active) {
      const subtitle = this.parentName
        ? `Read-only side chat for ${this.parentName} · ask without interrupting the main chat`
        : "Read-only side chat · ask without interrupting the main chat";
      return root.child(
        v_flex()
          .flex_1()
          .min_h(0)
          .justify_center()
          .pb(36)
          .child(
            this.column(
              v_flex()
                .gap(18)
                .child(
                  v_flex()
                    .items_center()
                    .gap(6)
                    .pb(12)
                    .child(
                      h_flex()
                        .gap(10)
                        .items_center()
                        .text_color(t.foreground)
                        .child(providerIcon(this.provider, 26))
                        .child(div().text_size(26).font_semibold().child("Side question")),
                    )
                    .child(
                      div()
                        .max_w(440)
                        .text_center()
                        .text_size(12.5)
                        .line_height("18px")
                        .text_color(t.dim)
                        .child(subtitle),
                    ),
                )
                .child(composerBlock),
            ),
          ),
      );
    }

    // ---- conversation timeline + floating pills + bottom composer ----
    const exList = Array.isArray(active.exchanges) ? active.exchanges : [];
    const scrollList = v_flex()
      .id(SCROLL_ID)
      .flex_1()
      .min_h(0)
      .w_full()
      .overflow_y_scroll()
      .track_scroll(this.scroll)
      .py(12)
      .on_scroll_wheel((e, cx) => {
        try {
          const off = this.scroll.offset();
          const vp = this.scroll.viewport_size();
          const ct = this.scroll.content_size();
          const overflows = ct.height > vp.height + 8;
          if (e.delta.y > 0 && overflows && this.followBottom) {
            this.followBottom = false;
            cx.notify();
          } else if (e.delta.y < 0 && !this.followBottom) {
            if (!overflows || off.y + vp.height - e.delta.y >= ct.height - 20) {
              this.followBottom = true;
              cx.notify();
            }
          }
        } catch {}
      })
      .children(exList.map((ex, idx) => this.column(this.renderExchange(ex, idx, active, c, now))))
      .child(div().id("btw-bottom-sentinel").h(1).flex_none());

    const selText = this.activeSelectionText();
    const quoteKey = keyHint("focusComposer");
    const selPill = selText
      ? h_flex()
          .id("btw-sel-quote")
          .h(26)
          .px(10)
          .gap(6)
          .items_center()
          .rounded(13)
          .bg(t.popover)
          .border_1()
          .border_color(alpha(t.accent, 0.45))
          .text_size(12)
          .text_color(t.foreground)
          .cursor_pointer()
          .shadow_md()
          .hover((x) => x.bg(t.hover).border_color(alpha(t.accent, 0.7)))
          .tooltip(quoteKey ? `Quote selected text into main chat (${quoteKey})` : "Quote selected text into main chat")
          .on_mouse_down("left", (_e, cx) => {
            this.pressIn();
            cx.stop_propagation();
            this.quoteSelectionToMain(cx);
          })
          .child(icon("quote", 12).text_color(t.accent))
          .when(Boolean(quoteKey), (e) => e
            .child(div().px(5).py(1).rounded(5).bg(alpha(t.accent, 0.14)).border_1().border_color(alpha(t.accent, 0.3))
              .text_size(11).font_medium().text_color(t.accent).child(quoteKey))
            .child(div().text_color(t.muted).child("to quote to main")))
          .when(!quoteKey, (e) => e.child("Quote to main"))
      : null;

    const latestPill = !this.followBottom
      ? h_flex()
          .id("btw-latest")
          .h(26)
          .px(11)
          .gap(6)
          .items_center()
          .rounded(13)
          .bg(t.popover)
          .border_1()
          .border_color(t.input)
          .text_size(12)
          .text_color(t.foreground)
          .cursor_pointer()
          .shadow_md()
          .hover((x) => x.bg(t.hover))
          .on_click((_e, cx) => this.scrollToBottom(cx))
          .child(icon("arrow-down", 12))
          .child("Latest")
      : null;

    return root
      .child(
        div()
          .relative()
          .flex_1()
          .min_h(0)
          .w_full()
          .flex()
          .flex_col()
          .child(scrollList)
          .child(Scrollbar.vertical(SCROLL_ID).absolute().inset_0())
          .when(!this.followBottom, (e) =>
            e.child(
              div().absolute().bottom(0).left(0).right(0).flex().justify_center()
                .child(div().h(16).w_full().when(gPlan.active, (b) => b.max_w(COL_MAX)).bg(alpha(t.background, 0.92))),
            ),
          ),
      )
      .child(
        div()
          .relative()
          .flex_none()
          .pt(14)
          .pb(6)
          .child(this.column(composerBlock))
          .when(Boolean(selPill || latestPill), (e) =>
            e.child(
              div()
                .absolute()
                .top(-14)
                .left(0)
                .right(0)
                .flex()
                .justify_center()
                .child(h_flex().gap(8).items_center().children([selPill, latestPill].filter(Boolean))),
            ),
          ),
      );
  }

  renderExchange(ex, idx, thread, c, now) {
    const t = c.t;
    const f = flavorPalette(t);
    const asking = ex.state === "asking";
    const isErr = ex.state === "error";
    const hasAnswer = Boolean(ex.answer && ex.answer.trim());
    const hasThinking = Boolean(ex.thinking && ex.thinking.trim());
    const tools = Array.isArray(ex.tools) ? ex.tools : [];
    const exKey = `${thread.id}:${ex.id}`;
    const userHoverKey = `u:${exKey}`;
    const userHovered = this.hoverKey === userHoverKey;
    const dur = formatDuration(ex.startedAt, ex.endedAt);
    const model = shortModelName(ex.model);
    const elapsedSecs = asking && ex.startedAt ? Math.max(0, Math.floor((now - ex.startedAt) / 1000)) : null;

    // 1. User bubble (matches cards.js user())
    const userVid = `btw-u-${exKey.replace(/[^a-z0-9_-]/gi, "-")}`;
    const userMd = verbatimUserMarkdown(ex.question) || " ";
    let userView = TextView.markdown(userVid, userMd).selectable(true);
    if (typeof userView.raw_html === "function") userView = userView.raw_html(false);
    if (typeof userView.on_selection_change === "function") {
      userView = userView.on_selection_change((sel, cx) => this.onTextSelection(userVid, sel, { itemId: exKey, source: userMd }, cx));
    }
    userView = userView.on_link_click((url, cx) => this.onLink(url, cx));

    const b = SPACE.bubble;
    const userBubble = v_flex()
      .id(`btw-uwrap-${idx}`)
      .w_full()
      .items_end()
      .on_hover((on, cx) => {
        const next = on ? userHoverKey : this.hoverKey === userHoverKey ? null : this.hoverKey;
        if (next !== this.hoverKey) { this.hoverKey = next; cx.notify(); }
      })
      .on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        this.openMessageMenu(ex.question);
      })
      .child(
        v_flex()
          .relative()
          .max_w(Math.round(c.colW * 0.85))
          .px(b.x)
          .py(b.y)
          .rounded(b.r)
          .bg(t.raised)
          .border_1()
          .border_color(f.userBorder)
          .child(
            div()
              .absolute()
              .right_full()
              .bottom(2)
              .pr(6)
              .child(
                h_flex()
                  .gap(2)
                  .items_center()
                  .opacity(userHovered ? 1 : 0)
                  .when(Boolean(ex.startedAt), (e) =>
                    e.child(div().px(4).text_size(11).text_color(t.dim).tooltip(absTime(ex.startedAt)).child(relTime(ex.startedAt, now))),
                  )
                  .when(userHovered, (e) => e.child(copyButton(`u:${exKey}`, ex.question, c, { size: 12.5, tip: "Copy" }))),
              ),
          )
          .child(div().text_size(14).line_height(`${SPACE.lineH}px`).child(userView)),
      );

    // 2. Thinking rail (matches cards.js thinking())
    let thinkingEl = null;
    if (hasThinking) {
      const thinkKey = `think:${exKey}`;
      const defaultThinkOpen = asking && !hasAnswer;
      const open = this.toggled.has(thinkKey) ? Boolean(this.toggled.get(thinkKey)) : defaultThinkOpen;
      const preview = !open && !asking ? thinkingPreview(ex.thinking) : null;
      const thinkLabel = asking ? "Thinking…" : "Thought";
      thinkingEl = v_flex()
        .w_full()
        .min_w(0)
        .child(
          h_flex()
            .id(`btw-think-${idx}`)
            .w_full()
            .min_w(0)
            .h(28)
            .gap(6)
            .items_center()
            .rounded(6)
            .px(4)
            .cursor_pointer()
            .text_size(12.5)
            .text_color(f.thinkingDone)
            .hover((s) => s.bg(t.hover).text_color(f.thinking))
            .on_click((_e, cx) => this.toggleChoice(thinkKey, open, cx))
            .child(icon(open ? "chevron-down" : "chevron-right", 12).text_color(f.thinkingDone))
            .child(asking ? div().flex_none().text_color(f.thinking).child(thinkLabel) : div().flex_none().child(thinkLabel))
            .when(asking && elapsedSecs != null, (e) => e.child(div().flex_none().text_color(t.dim).child(`${elapsedSecs}s`)))
            .when(Boolean(preview), (e) => e.child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim).child(preview))),
        )
        .when(open, (e) =>
          e.child(
            div()
              .ml(9)
              .mt(2)
              .mb(4)
              .pl(14)
              .border_l_2()
              .border_color(f.thinkingRail)
              .text_size(13)
              .line_height("20px")
              .text_color(t.dim)
              .italic()
              .child(
                prose(`btw-th-${exKey.replace(/[^a-z0-9_-]/gi, "-")}`, ex.thinking || " ", undefined, {
                  onSelect: (vid, sel, src, cx) => this.onTextSelection(vid, sel, { itemId: exKey, source: src }, cx),
                }),
              ),
          ),
        );
    }

    // 3. Collapsible tool work group (matches cards.js group() + flat tool rows)
    let toolGroupEl = null;
    const toolSum = summarizeBtwTools(tools);
    if (toolSum) {
      const grpKey = `tools:${exKey}`;
      const defaultGrpOpen = asking && !hasAnswer;
      const open = this.toggled.has(grpKey) ? Boolean(this.toggled.get(grpKey)) : defaultGrpOpen;
      const grpStatus = toolSum.errors > 0 ? "error" : toolSum.running > 0 ? "running" : "done";
      toolGroupEl = v_flex()
        .w_full()
        .min_w(0)
        .child(
          h_flex()
            .id(`btw-grp-${idx}`)
            .h(28)
            .px(6)
            .gap(7)
            .items_center()
            .rounded(8)
            .cursor_pointer()
            .text_size(12.5)
            .text_color(toolSum.running > 0 ? t.foreground : t.muted)
            .hover((x) => x.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => this.toggleChoice(grpKey, open, cx))
            .child(icon(open ? "chevron-down" : "chevron-right", 12).text_color(toolSum.running > 0 ? f.bullet : t.dim))
            .child(div().flex_1().min_w(0).truncate().child(toolSum.label))
            .when(toolSum.errors > 0, (e) => e.child(div().flex_none().text_color(t.ansi1).child(`· ${toolSum.errors} failed`)))
            .child(statusIcon(grpStatus, t, 12)),
        )
        .when(open, (e) =>
          e.child(
            v_flex()
              .pl(14)
              .pt(2)
              .gap(2)
              .children(
                tools.map((step, sIdx) => {
                  const raw = step.title || step.name || "";
                  const sp = toolVerb(raw, null);
                  const titleEl = sp
                    ? h_flex()
                        .flex_1()
                        .min_w(0)
                        .gap(6)
                        .items_center()
                        .font_family(c.mono)
                        .text_size(12)
                        .child(div().flex_none().font_medium().text_color(f.tool(sp.kind)).child(sp.verb))
                        .when(Boolean(sp.rest), (el) => el.child(div().min_w(0).truncate().text_color(t.muted).child(sp.rest)))
                    : div().flex_1().min_w(0).truncate().font_family(c.mono).text_size(12).text_color(t.muted).child(raw);
                  return h_flex()
                    .id(`btw-tool-${idx}-${sIdx}`)
                    .w_full()
                    .min_w(0)
                    .h(24)
                    .px(6)
                    .gap(7)
                    .items_center()
                    .rounded(6)
                    .child(statusIcon(step.status, t, 11.5))
                    .child(titleEl);
                }),
              ),
          ),
        );
    }

    // 4. Assistant answer body (host-highlighted rich blocks + live activity row)
    let answerBody = null;
    if (hasAnswer) {
      const fakeItem = {
        id: exKey.replace(/[^a-z0-9_-]/gi, "-"),
        text: ex.answer,
        blocks: Array.isArray(ex.blocks) && ex.blocks.length ? ex.blocks : undefined,
      };
      answerBody = div()
        .id(`btw-ans-${idx}`)
        .w_full()
        .min_w(0)
        .text_size(14)
        .line_height(`${SPACE.lineH}px`)
        .on_mouse_down("right", (_e, cx) => {
          cx.stop_propagation();
          this.openMessageMenu(ex.answer);
        })
        .child(blocks(fakeItem, c));
    } else if (asking) {
      const activeTool = toolSum?.activeTitle;
      const statusLabel = activeTool
        ? activeTool
        : tools.length
          ? "Working…"
          : `Asking ${this.providerName}…`;
      answerBody = h_flex()
        .gap(8)
        .py(4)
        .items_center()
        .text_size(13)
        .text_color(t.muted)
        .child(spinner(13, t.working ?? t.accent))
        .child(div().min_w(0).truncate().child(statusLabel))
        .when(elapsedSecs != null && elapsedSecs > 0, (e) =>
          e.child(div().flex_none().text_size(12).text_color(t.dim).child(`${elapsedSecs}s`)),
        );
    }

    // 5. Error banner (with Retry)
    const errorBox = isErr
      ? h_flex()
          .w_full()
          .px(10)
          .py(8)
          .gap(8)
          .items_center()
          .rounded(8)
          .bg(alpha(t.ansi1, 0.1))
          .border_1()
          .border_color(alpha(t.ansi1, 0.35))
          .text_size(12.5)
          .line_height("18px")
          .text_color(t.ansi1)
          .child(icon("alert", 13))
          .child(div().flex_1().min_w(0).whitespace_normal().child(ex.error || "Side question failed."))
          .child(
            h_flex()
              .id(`btw-retry-${idx}`)
              .flex_none()
              .h(24)
              .px(8)
              .gap(4)
              .items_center()
              .rounded(6)
              .border_1()
              .border_color(alpha(t.ansi1, 0.4))
              .cursor_pointer()
              .hover((s) => s.bg(alpha(t.ansi1, 0.16)))
              .on_click((_e, cx) => this.retryExchange(ex, thread, cx))
              .child(icon("rotate", 11))
              .child("Retry"),
          )
      : null;

    // 6. Footer & action row (matches cards.js actions(): Quote to main, Copy Markdown, Copy for chat + metadata)
    const metaParts = [
      ex.via === "summary" ? "summary" : null,
      model,
      dur,
    ].filter(Boolean);

    const actionsRow =
      ex.state === "answered" && hasAnswer
        ? h_flex()
            .w_full()
            .pt(SPACE.slotGap)
            .gap(2)
            .items_center()
            .child(
              h_flex()
                .id(`btw-quote-${idx}`)
                .h(22)
                .px(6)
                .gap(5)
                .items_center()
                .rounded(6)
                .text_size(11.5)
                .text_color(t.dim)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .tooltip("Quote this Q&A into the main chat composer")
                .on_click((_e, cx) => this.quoteToMain(formatBtwQuote(ex), cx))
                .child(icon("quote", 12))
                .child("Quote to main"),
            )
            .child(copyButton(`msg:${exKey}`, ex.answer, c, { size: 12, label: "Copy", tip: "Copy Markdown" }))
            .child(copyButton(`chat:${exKey}`, () => formatForChat(ex.answer), c, {
              size: 12,
              ic: "message-circle",
              label: "Chat",
              tip: "Copy clean plain text for chat apps (Telegram, WhatsApp, Slack)",
              doneTip: "Copied for chat",
            }))
            .child(div().flex_1())
            .when(metaParts.length > 0, (e) =>
              e.child(div().text_size(11.5).text_color(t.dim).child(metaParts.join(" · "))),
            )
        : null;

    const assistantParts = [thinkingEl, toolGroupEl, answerBody, errorBox, actionsRow].filter(Boolean);

    return v_flex()
      .id(`btw-ex-${idx}`)
      .w_full()
      .min_w(0)
      .pt(idx === 0 ? SPACE.first : SPACE.turn)
      .child(userBubble)
      .when(assistantParts.length > 0, (e) =>
        e.child(v_flex().w_full().min_w(0).pt(SPACE.reply).gap(SPACE.work).children(assistantParts)),
      );
  }
}

/**
 * Compact strip rendered above the parent chat composer ONLY when `state.btw` has active/open
 * threads AND no split-right `/btw` pane is currently open (e.g. a native `/btw` typed directly
 * inside Antigravity's TUI). Clicking it opens the split-right `/btw` pane immediately.
 */
export function btwStrip(v, s, t) {
  const btw = s?.btw;
  if (!btw || !Array.isArray(btw.threads) || !btw.threads.length) return null;
  if (findLiveBtwPane(shared(BTW_PANES_SHARED), v.chat, panes())) return null;
  const sum = btwStatusSummary(btw);
  const latest = pickActiveBtwThread(btw);
  const label = sum.asking > 0
    ? `Side question running · ${btwThreadLabel(latest, 38)}`
    : sum.total === 1
      ? `Side question · ${btwThreadLabel(latest, 44)}`
      : `${plural(sum.total, "side question")} · ${btwThreadLabel(latest, 34)}`;
  return h_flex()
    .id("btw-strip")
    .w_full()
    .min_w(0)
    .h(32)
    .px(10)
    .gap(8)
    .items_center()
    .rounded(9)
    .border_1()
    .border_color(alpha(t.accent, 0.35))
    .bg(alpha(t.accent, 0.08))
    .text_size(12)
    .text_color(t.foreground)
    .cursor_pointer()
    .hover((x) => x.bg(alpha(t.accent, 0.14)))
    .tooltip("Open /btw side chat in a split pane on the right")
    .on_click((_e, cx) => v.openBtw("", cx))
    .child(sum.asking > 0 ? spinner(12, t.accent) : icon("info", 12.5).text_color(t.accent))
    .child(div().flex_1().min_w(0).truncate().child(label))
    .child(div().flex_none().text_size(11.5).font_medium().text_color(t.accent).child("Open right →"))
    .child(
      h_flex()
        .id("btw-strip-close")
        .w(20)
        .h(20)
        .items_center()
        .justify_center()
        .rounded(5)
        .text_color(t.dim)
        .hover((x) => x.bg(t.hover).text_color(t.foreground))
        .tooltip("Discard side questions")
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => {
          cx.stop_propagation();
          v.fire("btw_pane_closed", {}, cx);
        })
        .child(icon("x", 11)),
    );
}
