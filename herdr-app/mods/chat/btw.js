// Split-right `/btw` side-chat pane (`props.btw`) and parent-chat compact strip.
//
// Attaches directly to the parent chat's running `herdr-chat-host` over its existing
// WebSocket (`Connection` with `attachOnly: true`), so opening a side question requires
// no extra hidden terminal, adds no sidebar agent row, stays read-only & ephemeral by
// default, streams live thinking/tools/answers, and supports:
//   - Multi-turn follow-ups inside the right pane
//   - Thread switcher tabs when multiple side questions are open
//   - Quote into main chat (drops formatted Q&A into the left composer & focuses it)
//   - Promote to full chat (preserves the forked session and opens a full sibling tab)
//   - Automatic cleanup of non-promoted ephemeral copies when the pane closes

import { randomBytes } from "crypto";
import { div } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle, Scrollbar, Textarea, TextareaState } from "gpui-base";
import { exec, focused, home, panes, run, setShared, shared, spaces, theme } from "herdr";
import { Connection } from "./connection.js";
import { keepKeys } from "./keymap.js";
import { allModPanes } from "./place.js";
import { markdown } from "./rich.js";
import { fileLink, resolveFilePath } from "./paths.js";
import { openFile } from "./files.js";
import { copyField, pasteField } from "./composer.js";
import { shieldTyping } from "./claim.js";
import { resolveChatGlass, GLASS_SHARED } from "./glass.js";
import { MOD, PROVIDER_NAMES, alpha, icon, message, monoFont, plural, providerIcon, spinner } from "./util.js";
import {
  BTW_PANES_SHARED,
  BTW_QUOTE_SHARED,
  btwEngineLabel,
  btwStatusSummary,
  btwThreadLabel,
  canPromoteBtwThread,
  findLiveBtwPane,
  formatBtwQuote,
  formatBtwThreadQuote,
  pickActiveBtwThread,
  registerBtwPane,
  unregisterBtwPane,
} from "./btw-logic.js";

const SCROLL_ID = "herdr-btw-scroll";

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
  return clean.replace(/-\d{8}$/, "");
}

export class BtwPane {
  /** @param {any} p @param {any} cx */
  constructor(p, cx) {
    this.p = p ?? {};
    this.btwId = String(this.p.id || `btw-${randomBytes(4).toString("hex")}`);
    this.parentChat = String(this.p.parentChat || "");
    this.parentPane = this.p.parentPane ?? null;
    this.provider = this.p.provider ?? null;
    this.providerName = this.p.providerName ?? (this.provider ? PROVIDER_NAMES[this.provider] ?? this.provider : "Agent");
    this.cwd = this.p.cwd ?? null;
    this.machine = this.p.machine ?? null;

    this.place = null; // { pane, tab, space }
    this.renamedPane = false;
    this.placeLooking = false;
    this.placeTried = 0;

    /** @type {{ threads: any[], activeId: string | null } | null} */
    this.btw = null;
    this.selectedId = this.p.threadId ?? null;
    this.composingNew = Boolean(this.p.composeNew);
    this.expandedThinking = new Set();
    this.copiedAt = new Map();
    this.flashText = null;
    this.submitting = false;
    this.promoting = false;
    this.closingExplicit = false;
    this.closed = false;
    this.followBottom = true;
    this.lastScrollSig = "";

    this.rootFocus = cx.focus_handle();
    this.scroll = ScrollHandle.new();
    this.input = TextareaState.new({ placeholder: "Ask a side question… (Enter to send)" });
    this.input.set_auto_grow(1, 6);
    this.inputFocused = false;
    this.input.on("change", (_e, cx) => cx.notify());
    this.input.on("focus", (_e, cx) => { this.inputFocused = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.inputFocused = false; cx.notify(); });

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
    keepKeys(cx);

    this.lookupPlace(cx);
    cx.timer.every(500, (cx) => this.tick(cx));
    cx.timer.after(80, () => {
      if (!this.closed) this.input?.focus?.();
    });
  }

  onRecord(rec, cx) {
    if (rec.t === "snapshot") {
      const st = rec.state ?? {};
      if (st.provider) this.provider = st.provider;
      if (st.providerName) this.providerName = st.providerName;
      if (st.cwd) this.cwd = st.cwd;
      this.applyBtw(st.btw ?? null);
      return;
    }
    if (rec.t === "patch" && rec.state) {
      if (rec.state.provider) this.provider = rec.state.provider;
      if (rec.state.providerName) this.providerName = rec.state.providerName;
      if (rec.state.cwd) this.cwd = rec.state.cwd;
      if ("btw" in rec.state) this.applyBtw(rec.state.btw ?? null);
    }
  }

  applyBtw(next) {
    const prevIds = new Set((this.btw?.threads ?? []).map((t) => t.id));
    this.btw = next && Array.isArray(next.threads) && next.threads.length ? next : null;
    if (this.btw) {
      // If a brand-new thread appeared (e.g. parent chat ran `/btw <question>`), jump right to it!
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
    this.req("btw_select", { thread: id }).catch(() => {});
    this.input?.focus?.();
    cx.notify();
  }

  startNew(cx) {
    this.composingNew = true;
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

  quoteToMain(text, cx) {
    if (!text?.trim()) return;
    setShared(BTW_QUOTE_SHARED, {
      id: `q-${Date.now()}-${randomBytes(3).toString("hex")}`,
      chat: this.parentChat,
      text,
      at: Date.now(),
    });
    if (this.parentPane && panes().some((p) => p.pane === this.parentPane)) {
      run("pane.focus", { pane: this.parentPane });
    }
    this.flash("Quoted into main chat composer", cx);
  }

  copyText(key, text, cx) {
    if (!text) return;
    cx.write_to_clipboard(text);
    this.copiedAt.set(key, Date.now());
    cx.notify();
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

  // ---------------------------------------------------------------- render

  render(cx) {
    const t = theme();
    const gPlan = resolveChatGlass(t.background, shared(GLASS_SHARED));
    const threads = this.btw?.threads ?? [];
    const active = this.activeThread();
    const activeAsking = Boolean(active?.exchanges?.some((e) => e.state === "asking"));
    const canPromote = canPromoteBtwThread(active);
    const hasAnswered = Boolean(active?.exchanges?.some((e) => e.state === "answered" && e.answer?.trim()));
    const textNow = String(this.input?.value?.() ?? "");
    const canSend = Boolean(textNow.trim()) && !this.submitting && !activeAsking;

    // Auto-scroll smoothly when new content arrives and the reader is at the bottom.
    const scrollSig = active
      ? `${active.id}:${active.exchanges.length}:${active.exchanges.map((e) => `${e.state}:${e.answer.length}:${e.tools.length}`).join(",")}`
      : "empty";
    if (scrollSig !== this.lastScrollSig) {
      this.lastScrollSig = scrollSig;
      if (this.followBottom && active?.exchanges?.length) {
        try { this.scroll.scroll_to_item(active.exchanges.length - 1); } catch {}
      }
    }

    const headerBtn = (id, label, { ic = null, tip = null, disabled = false, accent = false, onClick } = {}) =>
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
        .when(accent && !disabled, (e) => e.bg(alpha(t.accent, 0.14)).text_color(t.accent))
        .when(!accent || disabled, (e) => e.text_color(t.muted))
        .when(Boolean(tip), (e) => e.tooltip(tip))
        .when(!disabled && Boolean(onClick), (e) => e.on_click(onClick))
        .when(Boolean(ic), (e) => e.child(icon(ic, 12)))
        .when(Boolean(label), (e) => e.child(label));

    const header = h_flex()
      .id("btw-header")
      .flex_none()
      .h(38)
      .w_full()
      .px(10)
      .gap(6)
      .items_center()
      .bg(t.surface)
      .border_b_1()
      .border_color(t.border)
      .child(providerIcon(this.provider, 14))
      .child(div().flex_none().font_semibold().text_size(13).text_color(t.foreground).child("/btw"))
      .child(
        div()
          .flex_none()
          .px(5)
          .py(1)
          .rounded(4)
          .bg(alpha(active?.promoted ? t.ansi2 : t.accent, 0.14))
          .text_size(10.5)
          .font_medium()
          .text_color(active?.promoted ? t.ansi2 : t.accent)
          .child(active?.promoted ? "Promoted" : "Read-only"),
      )
      .child(div().flex_1())
      .child(
        headerBtn("btw-new-btn", "New", {
          ic: "plus",
          tip: "Start a new side question",
          accent: this.composingNew,
          onClick: (_e, cx) => this.startNew(cx),
        }),
      )
      .when(Boolean(active && hasAnswered), (e) =>
        e.child(
          headerBtn("btw-quote-all-btn", "Quote", {
            ic: "quote",
            tip: "Quote this side conversation into the main chat composer",
            onClick: (_e, cx) => this.quoteToMain(formatBtwThreadQuote(active), cx),
          }),
        ),
      )
      .when(Boolean(active), (e) =>
        e.child(
          headerBtn("btw-promote-btn", this.promoting ? "Opening…" : "↗ Full chat", {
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
        headerBtn("btw-close-pane", "", {
          ic: "x",
          tip: "Close pane and discard unpromoted ephemeral side sessions",
          onClick: (_e, cx) => this.closePane(cx),
        }),
      );

    const threadTabs =
      threads.length > 1 || (threads.length > 0 && this.composingNew)
        ? h_flex()
            .id("btw-thread-tabs")
            .flex_none()
            .w_full()
            .px(8)
            .py(5)
            .gap(4)
            .items_center()
            .overflow_x_scroll()
            .bg(alpha(t.surface, 0.7))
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
                  .h(24)
                  .pl(8)
                  .pr(4)
                  .gap(5)
                  .items_center()
                  .rounded(6)
                  .border_1()
                  .border_color(isActive ? alpha(t.accent, 0.45) : t.border)
                  .bg(isActive ? alpha(t.accent, 0.12) : t.background)
                  .text_size(11.5)
                  .text_color(isActive ? t.foreground : t.muted)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_click((_e, cx) => this.selectThread(th.id, cx))
                  .when(asking, (e) => e.child(spinner(10, t.accent)))
                  .when(!asking && err, (e) => e.child(div().w(6).h(6).rounded(3).bg(t.ansi1)))
                  .child(div().max_w(160).truncate().child(btwThreadLabel(th)))
                  .child(
                    h_flex()
                      .id(`btw-tab-x-${th.id}`)
                      .w(16)
                      .h(16)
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
        ? h_flex()
            .px(12)
            .py(8)
            .gap(8)
            .items_center()
            .bg(alpha(t.blocked, 0.1))
            .border_b_1()
            .border_color(alpha(t.blocked, 0.35))
            .text_size(12)
            .text_color(t.foreground)
            .child(icon("alert", 13).text_color(t.blocked))
            .child(div().flex_1().min_w(0).child("The parent chat host disconnected."))
        : null;

    let body;
    if (!active) {
      body = v_flex()
        .flex_1()
        .min_h(0)
        .px(18)
        .py(24)
        .items_center()
        .justify_center()
        .gap(10)
        .child(
          h_flex()
            .w(36)
            .h(36)
            .rounded(10)
            .items_center()
            .justify_center()
            .bg(alpha(t.accent, 0.12))
            .border_1()
            .border_color(alpha(t.accent, 0.25))
            .child(providerIcon(this.provider, 18)),
        )
        .child(div().font_semibold().text_size(14).text_color(t.foreground).child("Side question (/btw)"))
        .child(
          div()
            .max_w(320)
            .text_center()
            .text_size(12.5)
            .line_height("18px")
            .text_color(t.muted)
            .child(
              "Ask anything about the main conversation or codebase without interrupting the left chat. Read-only and ephemeral — closing this pane discards temporary forks unless promoted.",
            ),
        )
        .child(
          div()
            .px(8)
            .py(3)
            .rounded(6)
            .bg(t.surface)
            .border_1()
            .border_color(t.border)
            .text_size(11)
            .text_color(t.dim)
            .child(btwEngineLabel(this.provider)),
        );
    } else {
      const exList = Array.isArray(active.exchanges) ? active.exchanges : [];
      const scrollList = v_flex()
        .id(SCROLL_ID)
        .flex_1()
        .min_h(0)
        .w_full()
        .overflow_y_scroll()
        .track_scroll(this.scroll)
        .on_scroll_wheel(() => {
          try {
            const off = this.scroll.offset();
            const vp = this.scroll.viewport_size();
            const ct = this.scroll.content_size();
            this.followBottom = ct.height <= 0 || off.y + vp.height >= ct.height - 24;
          } catch {}
        })
        .px(14)
        .py(12)
        .gap(16)
        .children(exList.map((ex, idx) => this.renderExchange(ex, idx, active, t)));
      body = div()
        .relative()
        .flex_1()
        .min_h(0)
        .w_full()
        .flex()
        .flex_col()
        .child(scrollList)
        .child(Scrollbar.vertical(SCROLL_ID).absolute().inset_0());
    }

    // Bottom composer
    const placeholder = active && !this.composingNew ? "Ask a follow-up…" : "Ask a side question…";
    if (this.input?.set_placeholder) {
      try { this.input.set_placeholder(placeholder); } catch {}
    }
    const taWrap = shieldTyping(
      div()
        .id("btw-input-wrap")
        .flex_1()
        .min_w(0)
        .key_context("HerdrChatEditor")
        .on_action("herdrchat_dialog_enter", (_e, cx) => this.submit(cx))
        .on_action("herdrchat_dialog_escape", (_e, cx) => {
          if (activeAsking) this.cancelActive(cx);
          else if (this.composingNew && threads.length) { this.composingNew = false; cx.notify(); }
        })
        .on_action("herdrchat_copy", (_e, cx) => copyField(this.input, cx))
        .on_action("herdrchat_paste", (_e, cx) => pasteField(this.input, cx))
        .child(
          Textarea.new(this.input)
            .w_full()
            .pl(12)
            .pr(4)
            .py(8)
            .text_size(13)
            .line_height("19px")
            .text_color(t.foreground)
            .bg(alpha(t.background, 0)),
        ),
    );

    const stopBtn = activeAsking && !textNow.trim();
    const sendBtn = h_flex()
      .id(stopBtn ? "btw-stop-btn" : "btw-send-btn")
      .flex_none()
      .w(28)
      .h(28)
      .rounded(8)
      .items_center()
      .justify_center()
      .when(stopBtn || canSend, (e) => e.cursor_pointer().hover((s) => s.opacity(0.85)))
      .bg(stopBtn ? t.foreground : canSend ? t.solid : t.raised)
      .text_color(stopBtn ? t.background : canSend ? t.solid_foreground : t.dim)
      .tooltip(stopBtn ? "Stop (Esc)" : "Send (Enter)")
      .on_click((_e, cx) => (stopBtn ? this.cancelActive(cx) : this.submit(cx)))
      .child(icon(stopBtn ? "square" : "arrow-up", stopBtn ? 10 : 14));

    const footerHint = this.flashText?.text
      ?? (activeAsking
        ? "Answering read-only… Esc cancels"
        : active?.promoted
          ? "Promoted · session kept on disk"
          : `${btwEngineLabel(this.provider, active?.via)} · closing pane discards`);

    const composer = v_flex()
      .flex_none()
      .w_full()
      .px(12)
      .pt(6)
      .pb(8)
      .gap(5)
      .border_t_1()
      .border_color(t.border)
      .bg(alpha(t.surface, 0.55))
      .child(
        h_flex()
          .w_full()
          .min_w(0)
          .items_end()
          .rounded(12)
          .border_1()
          .border_color(this.inputFocused ? alpha(t.accent, 0.55) : t.input)
          .bg(t.surface)
          .on_mouse_down("left", () => this.input?.focus?.())
          .child(taWrap)
          .child(div().flex_none().pr(6).pb(6).child(sendBtn)),
      )
      .child(
        h_flex()
          .w_full()
          .px(4)
          .items_center()
          .gap(6)
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_size(11)
              .text_color(this.flashText ? t.blocked : t.dim)
              .child(footerHint),
          ),
      );

    return v_flex()
      .id("herdr-btw-pane")
      .size_full()
      .min_h(0)
      .bg(gPlan.chatBg)
      .text_color(t.foreground)
      .text_size(13)
      .track_focus(this.rootFocus)
      .child(header)
      .when(Boolean(threadTabs), (e) => e.child(threadTabs))
      .when(Boolean(connBanner), (e) => e.child(connBanner))
      .child(body)
      .child(composer);
  }

  renderExchange(ex, idx, thread, t) {
    const asking = ex.state === "asking";
    const isErr = ex.state === "error";
    const hasAnswer = Boolean(ex.answer && ex.answer.trim());
    const hasThinking = Boolean(ex.thinking && ex.thinking.trim());
    const thinkKey = `${thread.id}:${ex.id}`;
    const thinkOpen = this.expandedThinking.has(thinkKey);
    const copyKey = `btw-copy:${thread.id}:${ex.id}`;
    const copied = this.copiedAt.has(copyKey);
    const dur = formatDuration(ex.startedAt, ex.endedAt);
    const model = shortModelName(ex.model);
    const tools = Array.isArray(ex.tools) ? ex.tools : [];

    const questionBubble = h_flex()
      .w_full()
      .justify_end()
      .child(
        div()
          .max_w("92%")
          .px(11)
          .py(7)
          .rounded(10)
          .bg(alpha(t.accent, 0.13))
          .border_1()
          .border_color(alpha(t.accent, 0.25))
          .text_size(13)
          .line_height("19px")
          .text_color(t.foreground)
          .whitespace_normal()
          .child(ex.question),
      );

    const toolList =
      tools.length > 0
        ? v_flex()
            .w_full()
            .gap(3)
            .px(8)
            .py(6)
            .rounded(8)
            .bg(alpha(t.surface, 0.7))
            .border_1()
            .border_color(t.border)
            .children(
              tools.map((step, sIdx) =>
                h_flex()
                  .id(`btw-tool-${idx}-${sIdx}`)
                  .w_full()
                  .min_w(0)
                  .gap(6)
                  .items_center()
                  .text_size(11.5)
                  .child(
                    step.status === "running"
                      ? spinner(10, t.accent)
                      : icon(step.status === "error" ? "alert" : "check", 11).text_color(
                          step.status === "error" ? t.ansi1 : t.ansi2,
                        ),
                  )
                  .child(
                    div()
                      .flex_1()
                      .min_w(0)
                      .truncate()
                      .font_family(monoFont())
                      .text_color(step.status === "error" ? t.ansi1 : t.muted)
                      .child(step.title || step.name),
                  ),
              ),
            )
        : null;

    const thinkingBlock = hasThinking
      ? v_flex()
          .w_full()
          .gap(4)
          .child(
            h_flex()
              .id(`btw-think-${idx}`)
              .gap(5)
              .items_center()
              .cursor_pointer()
              .text_size(11.5)
              .text_color(t.dim)
              .hover((s) => s.text_color(t.muted))
              .on_click((_e, cx) => {
                if (this.expandedThinking.has(thinkKey)) this.expandedThinking.delete(thinkKey);
                else this.expandedThinking.add(thinkKey);
                cx.notify();
              })
              .child(icon(thinkOpen ? "chevron-down" : "chevron-right", 11))
              .child(asking ? "Thinking…" : "Thought"),
          )
          .when(thinkOpen, (e) =>
            e.child(
              div()
                .w_full()
                .pl(10)
                .py(4)
                .border_l_2()
                .border_color(t.border)
                .text_size(12)
                .line_height("18px")
                .text_color(t.muted)
                .whitespace_normal()
                .child(ex.thinking),
            ),
          )
      : null;

    let answerBody = null;
    if (hasAnswer) {
      answerBody = div()
        .w_full()
        .min_w(0)
        .text_size(13)
        .line_height("20px")
        .child(
          markdown(`btw-md-${thread.id}-${idx}`, ex.answer, (url, cx) => this.onLink(url, cx), t),
        );
    } else if (asking) {
      answerBody = h_flex()
        .gap(8)
        .py(4)
        .items_center()
        .text_size(12.5)
        .text_color(t.muted)
        .child(spinner(12, t.accent))
        .child(tools.length ? "Checking files…" : `Asking ${this.providerName}…`);
    }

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
          .text_size(12)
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

    const actionBtn = (id, ic, label, onClick, tip) =>
      h_flex()
        .id(id)
        .h(22)
        .px(6)
        .gap(4)
        .items_center()
        .rounded(5)
        .text_size(11)
        .text_color(t.muted)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .when(Boolean(tip), (e) => e.tooltip(tip))
        .on_click(onClick)
        .child(icon(ic, 11))
        .child(label);

    const metaParts = [
      ex.via === "summary" ? "summary" : null,
      model,
      dur,
    ].filter(Boolean);

    const actionsRow =
      ex.state === "answered" && hasAnswer
        ? h_flex()
            .w_full()
            .pt(2)
            .gap(4)
            .items_center()
            .child(
              actionBtn(
                `btw-quote-${idx}`,
                "quote",
                "Quote to main",
                (_e, cx) => this.quoteToMain(formatBtwQuote(ex), cx),
                "Insert this Q&A into the main chat composer",
              ),
            )
            .child(
              actionBtn(
                `btw-copy-${idx}`,
                copied ? "check" : "copy",
                copied ? "Copied" : "Copy",
                (_e, cx) => this.copyText(copyKey, ex.answer, cx),
                "Copy answer markdown",
              ),
            )
            .child(div().flex_1())
            .when(metaParts.length > 0, (e) =>
              e.child(div().text_size(10.5).text_color(t.dim).child(metaParts.join(" · "))),
            )
        : null;

    return v_flex()
      .id(`btw-ex-${idx}`)
      .w_full()
      .min_w(0)
      .gap(6)
      .child(questionBubble)
      .when(Boolean(toolList), (e) => e.child(toolList))
      .when(Boolean(thinkingBlock), (e) => e.child(thinkingBlock))
      .when(Boolean(answerBody), (e) => e.child(answerBody))
      .when(Boolean(errorBox), (e) => e.child(errorBox))
      .when(Boolean(actionsRow), (e) => e.child(actionsRow));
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
