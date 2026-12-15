// In-stream End-of-Turn Recap Briefing & Quick-Answer controls for herdr-chat:
// - Reads `agentctl recap list --space <bareSpace> --json` whenever `inapse-spaces.recap-heads` advances
//   (or after turn settle), keeping all recap prose strictly in module memory.
// - When idle/settled, renders a calm End-of-Turn Recap row at the bottom of the chat timeline:
//   * Smart density (`display.recapFooter`: "smart" | "expanded" | "compact" | "off"):
//     - Returning to an idle tab (away during turn, opened idle, or `N new` progress) -> expanded Briefing Card.
//     - Watched turn finish live, Plain mode, or narrow/short split pane -> 1-line compact bar (click to expand).
//   * When the expanded card is visible at the bottom of the timeline (`sticky`), embeds the `1`–`4` NEEDS YOU
//     Quick Replies directly inside the card so there is zero duplicate bar above the composer; when scrolled up
//     or collapsed to 1-line compact, falls back to the sticky `#recap-reply-bar` above the composer.

import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import * as herdr from "herdr";
import { agents, exec, notify, run, setShared, shared } from "herdr";
import { hostTerminal } from "./connection.js";
import { bare, machineOf } from "./machines.js";
import { alpha, frameWindow, icon } from "./util.js";
import {
  DEFAULT_RECAP_FOOTER,
  READ_RECAP_SCRIPT,
  RECAP_HEADS_SHARED,
  RECAP_KINDS,
  RECAP_REFRESH_REQ_SHARED,
  SPACE_ID_RE,
  computeRecapDelta,
  extractRecapBrief,
  extractRecapReplyCard,
  formatRecapAge,
  mergeReplyIntoDraft,
  normalizeRecapFooterMode,
  recapShortcutHint,
  resolveRecapDigitShortcut,
  resolveRecapFooterState,
  seenSnapshotOf,
  shouldFetchRecapReplies,
  visibleRecapReplyCard,
} from "./recap-replies-logic.js";

function isChecking() {
  try {
    return typeof herdr.checking === "function" && herdr.checking() === true;
  } catch {
    return false;
  }
}

function kindMeta(t, kind) {
  const entry = RECAP_KINDS[kind] ?? RECAP_KINDS.build;
  const color = t?.[entry.colorKey] ?? t?.accent ?? t?.muted;
  return { word: entry.word, color };
}

function wrapBadgeMeta(t, brief) {
  if (!brief) return null;
  if (brief.wrapStatus === "ready") {
    return { label: "Ready ✓", color: t.done ?? t.ansi2 ?? t.accent, actionable: true, actionLabel: "Wrap up" };
  }
  if (brief.wrapStatus === "commit") {
    return { label: "Commit & push", color: t.working ?? t.ansi3 ?? t.accent, actionable: true, actionLabel: "Wrap up" };
  }
  if (brief.askedPending > 0) {
    return { label: `${brief.askedPending} ! cmd`, color: t.working ?? t.ansi3 ?? t.accent, actionable: true, actionLabel: "Wrap up" };
  }
  return null;
}

function similarLine(a, b) {
  if (!a || !b) return false;
  const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const na = norm(a);
  const nb = norm(b);
  return Boolean(na && nb && (na === nb || na.includes(nb) || nb.includes(na)));
}

export class RecapReplies {
  /** @param {any} chat */
  constructor(chat) {
    this.chat = chat;
    /** @type {{ addr: string, space: string, stamp: number | null, seq: number, settledTurns: number, userCount: number, card: any, brief: any } | null} */
    this.loaded = null;
    this.reading = false;
    /** @type {string | null} */
    this.triedKey = null;
    /** @type {string | null} */
    this.sending = null;
    /** @type {{ at: number, text: string } | null} */
    this.sent = null;
    /** @type {number | null} */
    this.dismissedAt = null;
    this.wasWorking = false;
    this.settledTurns = 0;
    this.settledAt = 0;
    this.awayDuringTurn = false;
    this.openedIdle = true;
    this._wasPaneFocused = null;
    /** @type {ReturnType<typeof seenSnapshotOf>} */
    this.seenBrief = null;
    /** @type {"expanded" | "compact" | null} */
    this.manualState = null;
    this._lastResolvedLayout = "compact";
    this.refreshRequestedAt = 0;
    this.rightAt = 0;
    /** @type {{ key: string, addr: string } | null} */
    this._cachedHost = null;
    /** @type {{ enabled: boolean, repliesEnabled: boolean, footerMode: string, working: boolean, tgt: any } | null} */
    this._frameSync = null;
  }

  /** Resolves this chat's terminal address without calling `terminals()` on every render. */
  resolveAddr() {
    if (this.chat.view) return this.chat.view;
    const chatId = this.chat.chat;
    if (!chatId) return null;
    const key = `${chatId}:${this.chat.conn?.connects ?? 0}`;
    if (this._cachedHost && this._cachedHost.key === key) return this._cachedHost.addr;
    const addr = hostTerminal(chatId)?.address ?? null;
    if (addr) this._cachedHost = { key, addr };
    return addr;
  }

  /** Resolves `{ addr, space, bareAddr, bareSpace, machine, agent }` for this chat view, or `null`. */
  target({ needAgent = true, allowResolvePane = true } = {}) {
    if (this.chat.sub || this.chat.sharedChat) return null;
    const addr = this.resolveAddr();
    if (!addr) return null;
    let space = this.chat.place?.space ?? null;
    let agent = null;
    if (needAgent || !space) {
      const list = typeof agents === "function" ? agents() : [];
      agent = list.find((/** @type {any} */ a) => a.address === addr) ?? null;
      space = agent?.space ?? space;
    }
    if (!space && allowResolvePane) {
      space = this.chat.resolvePane?.()?.space ?? null;
    }
    if (!space) return null;
    const bareSpace = bare(space);
    if (!SPACE_ID_RE.test(bareSpace)) return null;
    return {
      addr,
      space,
      bareAddr: bare(addr),
      bareSpace,
      machine: machineOf(space) ?? machineOf(addr),
      agent,
    };
  }

  /**
   * Runs `agentctl recap list --space <bareSpace> --json` on the space's machine and extracts both the
   * full End-of-Turn Briefing (`brief`) and quick-reply card (`card`) in one call.
   * @param {string | null} machine
   * @param {string} bareSpace
   * @param {string} bareAddr
   */
  async fetchPayload(machine, bareSpace, bareAddr) {
    if (!SPACE_ID_RE.test(bareSpace)) return { card: null, brief: null };
    try {
      const opts = machine ? { on: machine, timeout: 15000 } : { timeout: 15000 };
      const res = await exec("/bin/sh", ["-c", READ_RECAP_SCRIPT, "sh", bareSpace], opts);
      if (!res || res.code !== 0 || !res.stdout?.trim()) return { card: null, brief: null };
      const parsed = JSON.parse(res.stdout);
      return {
        card: extractRecapReplyCard(parsed, bareAddr),
        brief: extractRecapBrief(parsed, bareAddr),
      };
    } catch {
      return { card: null, brief: null };
    }
  }

  /** Backwards-compatible wrapper returning only the quick-reply card. */
  /** @param {string | null} machine @param {string} bareSpace @param {string} bareAddr */
  async fetchCard(machine, bareSpace, bareAddr) {
    const { card } = await this.fetchPayload(machine, bareSpace, bareAddr);
    return card;
  }

  /** Synchronizes with `inapse-spaces.recap-heads`, pane focus/away state, and turn settlements during render. */
  /** @param {any} cx */
  sync(cx) {
    this._frameSync = null;
    if (isChecking()) return;
    const working = Boolean(this.chat.store?.working?.());
    const justStarted = !this.wasWorking && working;
    const justSettled = this.wasWorking && !working;
    this.wasWorking = working;

    const win = frameWindow();
    const isPaneFocused = Boolean(this.chat.hadFocus) && win?.active !== false && win?.visible !== false;

    if (justStarted) {
      this.openedIdle = false;
      this.awayDuringTurn = !isPaneFocused;
      this.manualState = null;
      this.settledAt = 0;
      this.refreshRequestedAt = 0;
    } else if (working && !isPaneFocused) {
      this.awayDuringTurn = true;
    }
    if (justSettled) {
      this.settledTurns += 1;
      this.settledAt = Date.now();
      this.openedIdle = false;
      this.manualState = null;
      if (!isPaneFocused) this.awayDuringTurn = true;
    }

    // Snapshot the settled briefing when focus leaves this pane so returning later highlights `N new`.
    if (this._wasPaneFocused === true && !isPaneFocused && !working && this.loaded?.brief) {
      this.seenBrief = seenSnapshotOf(this.loaded.brief);
    }
    this._wasPaneFocused = isPaneFocused;

    const repliesEnabled = Boolean(this.chat.recapRepliesEnabled?.());
    const footerMode = normalizeRecapFooterMode(this.chat.recapFooterMode?.() ?? DEFAULT_RECAP_FOOTER);
    const enabled = repliesEnabled || footerMode !== "off";
    if (!enabled) {
      this._frameSync = { enabled: false, repliesEnabled, footerMode, working, tgt: null };
      return;
    }
    if (working) {
      // Never fetch or display mid-turn: avoid subscribing ChatView to global agents()/terminals() while streaming.
      this._frameSync = { enabled: true, repliesEnabled, footerMode, working: true, tgt: null };
      return;
    }

    const rawHeads = shared(RECAP_HEADS_SHARED);
    const hasInapseHeads = Boolean(rawHeads && typeof rawHeads === "object");
    const loadedHasReplies = Boolean(this.loaded?.card?.replies?.length);
    const tgt = this.target({ needAgent: !hasInapseHeads || loadedHasReplies });
    this._frameSync = { enabled: true, repliesEnabled, footerMode, working: false, tgt };
    if (!tgt) return;

    const stamp = hasInapseHeads && typeof rawHeads[tgt.addr] === "number" ? rawHeads[tgt.addr] : null;
    const seq = Number(tgt.agent?.seq) || 0;

    // Clear pending refresh indicator once a fresher recap timestamp arrives (or after 30s safety cap).
    if (this.refreshRequestedAt > 0) {
      const loadedAt = Number(this.loaded?.brief?.recapAt || 0);
      if (loadedAt >= this.refreshRequestedAt || Date.now() - this.refreshRequestedAt > 30_000) {
        this.refreshRequestedAt = 0;
      }
    }

    const decision = shouldFetchRecapReplies({
      enabled,
      addr: tgt.addr,
      space: tgt.space,
      bareSpace: tgt.bareSpace,
      stamp,
      seq,
      working,
      hasInapseHeads,
      settledTurns: this.settledTurns,
      loaded: this.loaded
        ? {
            addr: this.loaded.addr,
            space: this.loaded.space,
            stamp: this.loaded.stamp,
            seq: this.loaded.seq,
            settledTurns: this.loaded.settledTurns,
            hasReplies: Boolean(this.loaded.card?.replies?.length),
          }
        : null,
      reading: this.reading,
      triedKey: this.triedKey,
    });

    if (decision.fetch && decision.key) {
      this.startRead(tgt, stamp, seq, this.settledTurns, decision.key, cx);
    } else if (!hasInapseHeads && justSettled) {
      // If Inapse Spaces is not publishing `recap-heads`, re-check once shortly after turn settle.
      const turnSnap = this.settledTurns;
      cx.timer?.after?.(1800, (/** @type {any} */ cx2) => {
        const stillOn = Boolean(this.chat.recapRepliesEnabled?.()) || normalizeRecapFooterMode(this.chat.recapFooterMode?.() ?? DEFAULT_RECAP_FOOTER) !== "off";
        if (!stillOn || this.reading || this.chat.store?.working?.() || this.settledTurns !== turnSnap) return;
        const nowTgt = this.target();
        if (!nowTgt) return;
        this.startRead(nowTgt, null, Number(nowTgt.agent?.seq) || 0, turnSnap, `${nowTgt.space}|${nowTgt.addr}|late:${turnSnap}`, cx2);
      });
    }
  }

  /**
   * @param {{ addr: string, space: string, bareAddr: string, bareSpace: string, machine: string | null }} tgt
   * @param {number | null} stamp
   * @param {number} seq
   * @param {number} settledTurns
   * @param {string} key
   * @param {any} cx
   */
  startRead(tgt, stamp, seq, settledTurns, key, cx) {
    this.reading = true;
    this.triedKey = key;
    const userCount = this.chat.userItemCount();
    cx.spawn(async (/** @type {any} */ cx2) => {
      const { card, brief } = await this.fetchPayload(tgt.machine, tgt.bareSpace, tgt.bareAddr);
      this.loaded = {
        addr: tgt.addr,
        space: tgt.space,
        stamp,
        seq,
        settledTurns,
        userCount,
        card,
        brief,
      };
      if (this.refreshRequestedAt > 0 && Number(brief?.recapAt || 0) >= this.refreshRequestedAt) {
        this.refreshRequestedAt = 0;
      }
      this.reading = false;
      this.chat.debug?.mark?.();
      cx2.notify();
    });
  }

  /** Requests a forced model re-recap from Inapse Spaces (and clears local read cache so the new recap displays immediately). */
  /** @param {any} cx */
  refresh(cx) {
    const tgt = this.target({ needAgent: false });
    if (!tgt) return;
    const now = Date.now();
    this.refreshRequestedAt = now;
    this.triedKey = null;
    try {
      setShared(RECAP_REFRESH_REQ_SHARED, { address: tgt.addr, space: tgt.space, at: now });
    } catch {}
    cx?.notify?.();
    // Fallback re-read shortly after in case recap-heads was already equal or updated fast
    cx?.timer?.after?.(2500, (/** @type {any} */ cx2) => {
      if (this.reading || this.chat.store?.working?.()) return;
      const curTgt = this.target({ needAgent: false });
      if (!curTgt || curTgt.addr !== tgt.addr) return;
      this.startRead(curTgt, this.loaded?.stamp ?? null, Number(curTgt.agent?.seq) || 0, this.settledTurns, `${curTgt.space}|${curTgt.addr}|ref:${now}`, cx2);
    });
  }

  /** Toggles the in-stream End-of-Turn Recap row between expanded Briefing Card and 1-line compact bar. */
  /** @param {any} cx */
  toggleFooter(cx) {
    const cur = this.manualState ?? this._lastResolvedLayout ?? "compact";
    this.manualState = cur === "expanded" ? "compact" : "expanded";
    this.chat.debug?.mark?.();
    cx?.notify?.();
  }

  /** Current actionable quick-reply card when all UI/safety guards hold, else `null`. */
  /** @param {{ hasDialog?: boolean, hasSharedApproval?: boolean, hasQuotaCard?: boolean, hasRunAsk?: boolean }} [flags] */
  activeCard(flags = {}) {
    const frame = this._frameSync;
    const enabled = frame ? frame.repliesEnabled : Boolean(this.chat.recapRepliesEnabled?.());
    if (!enabled) return null;
    const working = frame ? frame.working : Boolean(this.chat.store?.working?.());
    if (working) return null;
    if (!this.loaded || !this.loaded.card?.replies?.length) return null;
    const tgt = frame?.tgt && frame.tgt.agent !== null ? frame.tgt : this.target({ needAgent: true });
    if (!tgt || this.loaded.addr !== tgt.addr || this.loaded.space !== tgt.space) return null;
    const userMovedOn = this.chat.userItemCount() > this.loaded.userCount;
    return visibleRecapReplyCard({
      enabled,
      card: this.loaded.card,
      working,
      hasDialog: Boolean(flags.hasDialog),
      hasSharedApproval: Boolean(flags.hasSharedApproval),
      hasQuotaCard: Boolean(flags.hasQuotaCard),
      hasRunAsk: Boolean(flags.hasRunAsk),
      readOnly: Boolean(this.chat.isSharedReadOnly?.()),
      sub: Boolean(this.chat.sub),
      agentBlocked: tgt.agent?.status === "blocked",
      dismissedAt: this.dismissedAt,
      sentAt: this.sent?.at ?? null,
      userMovedOn,
    });
  }

  /** Prefills `reply` into the composer and focuses it so the user can edit before sending. */
  /** @param {string} reply @param {any} cx */
  edit(reply, cx) {
    const merged = mergeReplyIntoDraft(this.chat.composer?.value ?? "", reply);
    this.chat.prefillQuickReply(merged, cx);
  }

  /** Dismisses the quick-answer bar / embedded quick answers for the current `recapAt`. */
  /** @param {any} cx */
  dismiss(cx) {
    const card = this.loaded?.card;
    if (!card) return;
    this.dismissedAt = card.recapAt;
    this.chat.debug?.mark?.();
    cx?.notify?.();
  }

  /** Re-verifies freshness on the target machine and sends `reply` through `herdr-chat`'s native send pipeline. */
  /** @param {string} reply @param {any} cx */
  send(reply, cx) {
    if (this.sending) return;
    const tgt = this.target();
    const card = this.loaded?.card;
    if (!tgt || !card) return;
    const expectedAt = card.recapAt;
    this.sending = reply;
    cx?.notify?.();
    cx.spawn(async (/** @type {any} */ cx2) => {
      const { card: freshCard, brief: freshBrief } = await this.fetchPayload(tgt.machine, tgt.bareSpace, tgt.bareAddr);
      this.sending = null;
      const liveAgent = (typeof agents === "function" ? agents() : []).find((/** @type {any} */ a) => a.address === tgt.addr) ?? null;
      if (!freshCard || freshCard.recapAt !== expectedAt || !freshCard.replies.includes(reply)) {
        if (this.loaded && this.loaded.addr === tgt.addr) {
          this.loaded.card = freshCard;
          if (freshBrief) this.loaded.brief = freshBrief;
        }
        notify({ title: "Reply not sent", body: "Its recap changed since: look again.", level: "info" });
        cx2.notify();
        return;
      }
      if (!freshCard.fresh) {
        if (this.loaded && this.loaded.addr === tgt.addr) {
          this.loaded.card = freshCard;
          if (freshBrief) this.loaded.brief = freshBrief;
        }
        notify({ title: "Reply not sent", body: "Something was said in it since this recap.", level: "info" });
        cx2.notify();
        return;
      }
      if (liveAgent?.status === "blocked" || this.chat.store?.state?.dialog) {
        notify({ title: "Reply not sent", body: "It waits on a prompt: answer that first.", level: "info" });
        cx2.notify();
        return;
      }
      if (this.chat.store?.working?.()) {
        notify({ title: "Reply not sent", body: "It started a turn meanwhile: not sent.", level: "info" });
        cx2.notify();
        return;
      }
      this.sent = { at: expectedAt, text: reply };
      this.chat.sendQuickReply(reply, cx2);
      cx2.notify();
    });
  }

  /** Handles a 1-based numeric keyboard shortcut (`1`–`4`): sends that quick answer and returns `"sent"`,
   *  `"busy"` when a send is already in flight, or `"miss"` when out of range / no card is active. */
  /** @param {number} n @param {{ hasDialog?: boolean, hasSharedApproval?: boolean, hasQuotaCard?: boolean, hasRunAsk?: boolean }} [flags] @param {any} [cx] */
  digit(n, flags = {}, cx = null) {
    const card = this.activeCard(flags);
    const hit = resolveRecapDigitShortcut(card, n, { busy: this.sending !== null });
    if (hit.kind === "reply") {
      this.send(hit.reply, cx);
      return "sent";
    }
    return hit.kind;
  }

  /** Programmable `chat.click:recap:...` handler for tests and keyboard/command automation. */
  /** @param {string} sub @param {any} cx */
  control(sub, cx) {
    if (sub === "toggle") {
      this.toggleFooter(cx);
      return true;
    }
    if (sub === "refresh") {
      this.refresh(cx);
      return true;
    }
    const card = this.activeCard({
      hasDialog: Boolean(this.chat.store?.state?.dialog),
      hasRunAsk: Boolean(this.chat.runAsk),
    });
    if (!card) return false;
    if (sub === "dismiss") {
      this.dismiss(cx);
      return true;
    }
    const replyMatch = /^reply:(\d+)$/.exec(sub);
    if (replyMatch) {
      const text = card.replies[Number(replyMatch[1])];
      if (!text) return false;
      this.send(text, cx);
      return true;
    }
    const editMatch = /^edit:(\d+)$/.exec(sub);
    if (editMatch) {
      const text = card.replies[Number(editMatch[1])];
      if (!text) return false;
      this.edit(text, cx);
      return true;
    }
    return false;
  }

  /** Renders the clickable 1–4 quick-reply chips (shared between sticky bar and embedded in-stream Recap card). */
  /** @param {any} t @param {{ replies: string[] }} card */
  renderReplyChips(t, card) {
    const sending = this.sending;
    return card.replies.map((reply, idx) => {
      const isSending = sending === reply;
      const busy = sending !== null;
      const keyNum = idx + 1;
      const tip = isSending
        ? `Sending: ${reply}`
        : `Press ${keyNum} or click to send “${reply}”\nShift+click or right-click: edit in composer`;
      return h_flex()
        .id(`recap-reply-chip-${idx}`)
        .min_h(26)
        .rounded(7)
        .border_1()
        .border_color(t.input)
        .bg(t.raised)
        .overflow_hidden()
        .flex_none()
        .max_w_full()
        .when(busy, (el) => el.opacity(isSending ? 0.85 : 0.5))
        .child(
          h_flex()
            .id(`recap-reply-send-${idx}`)
            .min_h(26)
            .px(10)
            .py(3)
            .gap(6)
            .items_center()
            .tooltip(tip)
            .when(!busy, (el) =>
              el
                .cursor_pointer()
                .hover((s) => s.bg(t.hover))
                .on_mouse_down("left", (/** @type {any} */ _e, /** @type {any} */ cx) => cx.stop_propagation())
                .on_mouse_down("right", (/** @type {any} */ _e, /** @type {any} */ cx) => {
                  this.rightAt = Date.now();
                  cx.stop_propagation();
                  this.edit(reply, cx);
                })
                .on_click((/** @type {any} */ e, /** @type {any} */ cx) => {
                  cx.stop_propagation();
                  if (Date.now() - this.rightAt < 600) return;
                  if (e?.modifiers?.shift) this.edit(reply, cx);
                  else this.send(reply, cx);
                }),
            )
            .when(!isSending, (el) =>
              el.child(div().id(`recap-reply-key-${idx}`).flex_none().text_size(10.5).font_semibold().text_color(t.dim).child(String(keyNum))),
            )
            .child(div().min_w(0).text_size(12).font_medium().text_color(t.foreground).whitespace_normal().child(isSending ? `… ${reply}` : reply)),
        )
        .child(
          h_flex()
            .id(`recap-reply-edit-${idx}`)
            .w(24)
            .min_h(26)
            .items_center()
            .justify_center()
            .border_l_1()
            .border_color(t.border)
            .tooltip("Edit in composer")
            .when(!busy, (el) =>
              el
                .cursor_pointer()
                .hover((s) => s.bg(t.hover))
                .on_mouse_down("left", (/** @type {any} */ _e, /** @type {any} */ cx) => cx.stop_propagation())
                .on_click((/** @type {any} */ _e, /** @type {any} */ cx) => {
                  cx.stop_propagation();
                  this.edit(reply, cx);
                }),
            )
            .child(icon("pencil", 11).text_color(t.dim)),
        );
    });
  }

  /**
   * Renders the in-stream End-of-Turn Recap Briefing row (compact 1-line bar OR full expanded card)
   * placed at the very end of the timeline when idle/settled.
   * Returns `{ el, layout, embedsReplies }` or `null`.
   * @param {any} t
   * @param {{ hasDialog?: boolean, hasSharedApproval?: boolean, hasQuotaCard?: boolean, hasRunAsk?: boolean, canEmbedReplies?: boolean }} [flags]
   */
  footerView(t, flags = {}) {
    const frame = this._frameSync;
    const mode = frame ? frame.footerMode : normalizeRecapFooterMode(this.chat.recapFooterMode?.() ?? DEFAULT_RECAP_FOOTER);
    if (mode === "off") return null;
    const working = frame ? frame.working : Boolean(this.chat.store?.working?.());
    if (working) return null;
    if (!this.loaded?.brief) return null;
    const tgt = frame?.tgt ?? this.target({ needAgent: false });
    if (!tgt || this.loaded.addr !== tgt.addr || this.loaded.space !== tgt.space) return null;

    const brief = this.loaded.brief;
    const userMovedOn = this.chat.userItemCount() > this.loaded.userCount;
    const replyCard = this.activeCard(flags);
    const delta = computeRecapDelta(brief, this.seenBrief);
    const colW = Number(this.chat.colW?.() ?? 0);
    const viewH = Number(this.chat.timeline?.viewH ?? 0);
    const plainMode = Boolean(this.chat.isPlainMode?.());
    const updating = Boolean(
      brief.busy
      || (this.refreshRequestedAt > 0 && brief.recapAt < this.refreshRequestedAt)
      || (this.settledAt > 0 && brief.recapAt > 0 && brief.recapAt < this.settledAt - 1500),
    );

    const st = resolveRecapFooterState({
      mode,
      brief,
      replyCard,
      working,
      sub: Boolean(this.chat.sub),
      readOnly: Boolean(this.chat.isSharedReadOnly?.()),
      userMovedOn,
      awayDuringTurn: this.awayDuringTurn,
      openedIdle: this.openedIdle,
      plainMode,
      colW,
      viewH,
      newCount: delta.newCount,
      manualState: this.manualState,
      updating,
    });
    if (!st.visible) return null;
    this._lastResolvedLayout = st.layout;
    const embedsReplies = Boolean(st.embedsReplies && flags.canEmbedReplies !== false);

    const km = kindMeta(t, brief.kind);
    const wrapBadge = wrapBadgeMeta(t, brief);
    const accentColor = embedsReplies || (brief.needsYou && brief.fresh && !brief.stale) ? t.blocked : km.color;
    const cardBg = alpha(t.surface ?? t.popover, 0.78);
    const borderCol = embedsReplies ? alpha(t.blocked, 0.44) : alpha(accentColor, 0.32);

    const refreshBtn = h_flex()
      .id("recap-footer-refresh")
      .size(22)
      .flex_none()
      .items_center()
      .justify_center()
      .rounded(5)
      .cursor_pointer()
      .tooltip(st.updating ? "Updating recap…" : "Recap this turn again")
      .hover((s) => s.bg(t.hover))
      .on_mouse_down("left", (/** @type {any} */ _e, /** @type {any} */ cx) => cx.stop_propagation())
      .on_click((/** @type {any} */ _e, /** @type {any} */ cx) => {
        cx.stop_propagation();
        if (!st.updating) this.refresh(cx);
      })
      .child(icon("rotate", 11.5).text_color(st.updating ? t.accent : t.dim));

    const kindPill = div()
      .id("recap-footer-kind")
      .flex_none()
      .px(6)
      .h(18)
      .flex()
      .items_center()
      .rounded(5)
      .bg(alpha(km.color, 0.16))
      .text_size(10.5)
      .font_semibold()
      .text_color(km.color)
      .child(km.word);

    const diffEl = brief.gitDiff
      ? h_flex()
          .id("recap-footer-diff")
          .flex_none()
          .gap(4)
          .items_center()
          .text_size(11)
          .font_medium()
          .when(brief.gitDiff.added > 0, (el) => el.child(div().text_color(t.done ?? t.ansi2 ?? t.foreground).child(`+${brief.gitDiff.added}`)))
          .when(brief.gitDiff.deleted > 0, (el) => el.child(div().text_color(t.blocked ?? t.ansi1 ?? t.muted).child(`−${brief.gitDiff.deleted}`)))
      : null;

    if (st.layout === "compact") {
      const hasAsk = Boolean(replyCard || (brief.needsYou && brief.fresh && !brief.stale));
      const compactRow = h_flex()
        .id("recap-footer-compact")
        .w_full()
        .min_w(0)
        .rounded(9)
        .border_1()
        .border_color(borderCol)
        .bg(cardBg)
        .overflow_hidden()
        .cursor_pointer()
        .hover((s) => s.border_color(alpha(accentColor, 0.55)))
        .tooltip("Click to expand turn recap")
        .on_mouse_down("left", (/** @type {any} */ _e, /** @type {any} */ cx) => cx.stop_propagation())
        .on_click((/** @type {any} */ _e, /** @type {any} */ cx) => {
          cx.stop_propagation();
          this.toggleFooter(cx);
        })
        .child(
          h_flex()
            .flex_1()
            .min_w(0)
            .min_h(32)
            .rounded(8)
            .border_l_3()
            .border_color(accentColor)
            .px(10)
            .py(5)
            .gap(7)
            .items_center()
            .child(kindPill)
            .child(div().id("recap-footer-title").flex_1().min_w(0).truncate().text_size(12).font_semibold().text_color(t.foreground).child(brief.title))
            .when(delta.newCount > 0, (el) =>
              el.child(div().id("recap-footer-new").flex_none().px(5).h(17).flex().items_center().rounded(5)
                .bg(alpha(t.accent, 0.18)).text_size(10).font_semibold().text_color(t.accent)
                .child(`${delta.newCount} new`)))
            .when(delta.newCount === 0 && brief.done.length > 0, (el) =>
              el.child(div().flex_none().text_size(11).text_color(t.muted).child(`✓ ${brief.done.length}`)))
            .when(Boolean(diffEl), (el) => el.child(diffEl))
            .when(Boolean(wrapBadge), (el) =>
              el.child(div().id("recap-footer-wrap-pill").flex_none().px(6).h(18).flex().items_center().rounded(5)
                .bg(alpha(wrapBadge.color, 0.16)).text_size(10.5).font_semibold().text_color(wrapBadge.color)
                .child(wrapBadge.label)))
            .when(hasAsk, (el) =>
              el.child(div().id("recap-footer-ask-dot").size(6).flex_none().rounded_full().bg(t.blocked)))
            .when(st.updating, (el) =>
              el.child(div().flex_none().text_size(10.5).text_color(t.dim).child("Updating…")))
            .child(refreshBtn)
            .child(div().id("recap-footer-expand").flex_none().size(20).flex().items_center().justify_center()
              .child(icon("chevron-down", 12).text_color(t.dim))),
        );
      return { el: compactRow, layout: "compact", embedsReplies: false };
    }

    // ---- Expanded End-of-Turn Briefing Card ----
    const labelRow = (id, label, content, { labelColor = t.dim, dotColor = null } = {}) =>
      h_flex()
        .id(id)
        .w_full()
        .min_w(0)
        .gap(8)
        .items_start()
        .child(
          h_flex()
            .w(52)
            .flex_none()
            .pt(2)
            .gap(4)
            .items_center()
            .when(Boolean(dotColor), (el) => el.child(div().size(5).flex_none().rounded_full().bg(dotColor)))
            .child(div().text_size(10).font_semibold().text_color(labelColor).child(label)),
        )
        .child(div().flex_1().min_w(0).child(content));

    const originText = brief.origin && !similarLine(brief.origin, brief.title)
      ? brief.origin
      : (brief.began && !similarLine(brief.began, brief.title) ? brief.began : null);
    const goalText = brief.goal && !similarLine(brief.goal, brief.title) && !similarLine(brief.goal, originText)
      ? brief.goal
      : null;

    const header = h_flex()
      .id("recap-footer-header")
      .w_full()
      .min_w(0)
      .gap(7)
      .items_center()
      .cursor_pointer()
      .tooltip("Click to collapse turn recap to 1 line")
      .on_mouse_down("left", (/** @type {any} */ _e, /** @type {any} */ cx) => cx.stop_propagation())
      .on_click((/** @type {any} */ _e, /** @type {any} */ cx) => {
        cx.stop_propagation();
        this.toggleFooter(cx);
      })
      .child(kindPill)
      .child(div().id("recap-footer-title").flex_1().min_w(0).truncate().text_size(13).font_semibold().text_color(t.foreground).child(brief.title))
      .when(delta.newCount > 0, (el) =>
        el.child(div().id("recap-footer-new").flex_none().px(6).h(18).flex().items_center().rounded(5)
          .bg(alpha(t.accent, 0.18)).text_size(10.5).font_semibold().text_color(t.accent)
          .child(`${delta.newCount} new`)))
      .when(brief.tasksTotal > 0, (el) =>
        el.child(div().flex_none().px(5).h(18).flex().items_center().rounded(5)
          .bg(alpha(t.muted, 0.14)).text_size(10.5).font_medium().text_color(t.muted)
          .child(`${brief.tasksDone}/${brief.tasksTotal}`)))
      .when(Boolean(wrapBadge), (el) =>
        el.child(div().id("recap-footer-wrap-pill").flex_none().px(6).h(18).flex().items_center().rounded(5)
          .bg(alpha(wrapBadge.color, 0.16)).text_size(10.5).font_semibold().text_color(wrapBadge.color)
          .child(wrapBadge.label)))
      .when(st.updating, (el) =>
        el.child(div().flex_none().text_size(10.5).text_color(t.dim).child("Updating…")))
      .child(refreshBtn)
      .child(
        h_flex()
          .id("recap-footer-collapse")
          .size(22)
          .flex_none()
          .items_center()
          .justify_center()
          .rounded(5)
          .hover((s) => s.bg(t.hover))
          .child(icon("chevron-up", 12).text_color(t.dim)),
      );

    // Embedded NEEDS YOU band (with 1-4 Quick Reply chips when active and visible at bottom, replacing the duplicate sticky bar)
    const needsBand = embedsReplies && replyCard
      ? v_flex()
          .id("recap-footer-needs")
          .w_full()
          .min_w(0)
          .px(10)
          .py(8)
          .gap(6)
          .rounded(8)
          .border_1()
          .border_color(alpha(t.blocked, 0.38))
          .bg(alpha(t.blocked, 0.08))
          .child(
            h_flex()
              .w_full()
              .min_w(0)
              .gap(6)
              .items_start()
              .child(div().flex_none().pt(2).child(icon("sparkles", 12).text_color(t.blocked)))
              .child(
                h_flex()
                  .flex_1()
                  .min_w(0)
                  .gap(6)
                  .items_baseline()
                  .flex_wrap()
                  .child(div().flex_none().text_size(10.5).font_semibold().text_color(t.blocked).child("NEEDS YOU"))
                  .child(div().flex_1().min_w(0).text_size(12.5).line_height("18px").text_color(t.foreground).whitespace_normal().child(replyCard.needsYou)),
              )
              .child(
                h_flex()
                  .id("recap-reply-dismiss")
                  .flex_none()
                  .size(20)
                  .rounded(5)
                  .items_center()
                  .justify_center()
                  .cursor_pointer()
                  .tooltip("Dismiss quick answers")
                  .hover((s) => s.bg(t.hover))
                  .on_mouse_down("left", (/** @type {any} */ _e, /** @type {any} */ cx) => cx.stop_propagation())
                  .on_click((/** @type {any} */ _e, /** @type {any} */ cx) => {
                    cx.stop_propagation();
                    this.dismiss(cx);
                  })
                  .child(icon("x", 11.5).text_color(t.dim)),
              ),
          )
          .child(h_flex().id("recap-reply-chips").w_full().gap(6).flex_wrap().items_center().children(this.renderReplyChips(t, replyCard)))
          .child(div().id("recap-reply-hint").text_size(11).text_color(t.dim).child(recapShortcutHint(replyCard.replies.length)))
      : (brief.needsYou && brief.fresh && !brief.stale
          ? labelRow(
              "recap-footer-needs-line",
              "NEEDS",
              div().text_size(12.5).line_height("18px").text_color(t.foreground).whitespace_normal().child(brief.needsYou),
              { labelColor: t.blocked, dotColor: t.blocked },
            )
          : null);

    const nowRow = st.showNow && brief.now
      ? labelRow(
          "recap-footer-now",
          "NOW",
          div().text_size(12.5).line_height("18px").text_color(t.foreground).whitespace_normal().child(brief.now),
          { dotColor: delta.nowNew ? t.accent : null },
        )
      : null;

    const nextRow = !needsBand && brief.next
      ? labelRow(
          "recap-footer-next",
          "NEXT",
          div().text_size(12).line_height("17px").text_color(t.muted).whitespace_normal().child(brief.next),
        )
      : null;

    const doneRow = brief.done.length > 0
      ? labelRow(
          "recap-footer-done",
          "DONE",
          v_flex()
            .gap(2)
            .children(
              brief.done.map((line, i) => {
                const isNew = delta.newDone.has(line);
                return h_flex()
                  .id(`recap-footer-done-${i}`)
                  .gap(6)
                  .items_start()
                  .child(
                    div()
                      .flex_none()
                      .pt(1)
                      .text_size(11)
                      .text_color(isNew ? t.accent : (t.done ?? t.ansi2 ?? t.muted))
                      .child(isNew ? "●" : "✓"),
                  )
                  .child(
                    div()
                      .flex_1()
                      .min_w(0)
                      .text_size(12)
                      .line_height("17px")
                      .text_color(isNew ? t.foreground : t.muted)
                      .whitespace_normal()
                      .child(line),
                  );
              }),
            ),
        )
      : null;

    const goalRow = goalText
      ? labelRow(
          "recap-footer-goal",
          "GOAL",
          div().text_size(11.5).line_height("16px").text_color(t.dim).whitespace_normal().child(goalText),
        )
      : null;

    const age = formatRecapAge(brief.recapAt || brief.at);
    const metaParts = [brief.gitText, brief.model ? `by ${brief.model}` : null, age].filter(Boolean);

    const footerBar = h_flex()
      .id("recap-footer-meta")
      .w_full()
      .min_w(0)
      .pt(4)
      .gap(8)
      .items_center()
      .border_t_1()
      .border_color(alpha(t.border, 0.65))
      .child(
        h_flex()
          .flex_1()
          .min_w(0)
          .gap(6)
          .items_center()
          .when(Boolean(brief.gitText), (el) => el.child(icon("git-branch", 11).text_color(t.dim)))
          .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(metaParts.join(" · ") || "Recap"))
          .when(Boolean(diffEl), (el) => el.child(diffEl)),
      )
      .when(Boolean(wrapBadge?.actionable), (el) =>
        el.child(
          h_flex()
            .id("recap-footer-wrap-btn")
            .flex_none()
            .h(20)
            .px(7)
            .gap(4)
            .items_center()
            .rounded(5)
            .border_1()
            .border_color(alpha(wrapBadge.color, 0.45))
            .bg(alpha(wrapBadge.color, 0.12))
            .text_size(11)
            .font_medium()
            .text_color(wrapBadge.color)
            .cursor_pointer()
            .hover((s) => s.bg(alpha(wrapBadge.color, 0.22)))
            .tooltip(brief.wrapUp || "Open Wrap up sessions")
            .on_mouse_down("left", (/** @type {any} */ _e, /** @type {any} */ cx) => cx.stop_propagation())
            .on_click((/** @type {any} */ _e, /** @type {any} */ cx) => {
              cx.stop_propagation();
              run("inapse-spaces.wrap-up");
            })
            .child(wrapBadge.actionLabel),
        ),
      )
      .child(
        h_flex()
          .id("recap-footer-dock-btn")
          .size(20)
          .flex_none()
          .items_center()
          .justify_center()
          .rounded(5)
          .cursor_pointer()
          .tooltip("Open docked Recap panel (Alt+Shift+R)")
          .hover((s) => s.bg(t.hover))
          .on_mouse_down("left", (/** @type {any} */ _e, /** @type {any} */ cx) => cx.stop_propagation())
          .on_click((/** @type {any} */ _e, /** @type {any} */ cx) => {
            cx.stop_propagation();
            run("inapse-spaces.recap-panel");
          })
          .child(icon("panel-right", 11.5).text_color(t.dim)),
      );

    const expandedCard = h_flex()
      .id("recap-footer-card")
      .w_full()
      .min_w(0)
      .items_stretch()
      .rounded(10)
      .border_1()
      .border_color(borderCol)
      .bg(cardBg)
      .overflow_hidden()
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .rounded(9)
          .border_l_3()
          .border_color(accentColor)
          .px(12)
          .py(9)
          .gap(6)
          .child(header)
          .when(Boolean(originText), (el) =>
            el.child(div().id("recap-footer-origin").text_size(11.5).line_height("16px").text_color(t.dim).truncate().child(`Began as: ${originText}`)))
          .when(Boolean(nowRow), (el) => el.child(nowRow))
          .when(Boolean(needsBand), (el) => el.child(needsBand))
          .when(Boolean(nextRow), (el) => el.child(nextRow))
          .when(Boolean(doneRow), (el) => el.child(doneRow))
          .when(Boolean(goalRow), (el) => el.child(goalRow))
          .when(Boolean(brief.error), (el) =>
            el.child(div().text_size(11).text_color(t.blocked).whitespace_normal().child(`No new recap: ${brief.error}`)))
          .child(footerBar),
      );

    return { el: expandedCard, layout: "expanded", embedsReplies };
  }

  /** Renders the compact sticky Recap quick-answer card above the composer, or `null` when none applies or already embedded in the visible footer. */
  /** @param {any} t @param {{ hasDialog?: boolean, hasSharedApproval?: boolean, hasQuotaCard?: boolean, hasRunAsk?: boolean, embeddedInFooter?: boolean }} [flags] */
  view(t, flags = {}) {
    if (flags.embeddedInFooter) return null;
    const card = this.activeCard(flags);
    if (!card) return null;
    const chips = this.renderReplyChips(t, card);

    // Concentric rounded(9) + border_l_3 inside the outer rounded(10).border_1() bar curves the accent bar around the
    // left corners (GPUI's overflow_hidden does not clip child divs to a parent's corner radius).
    const body = v_flex()
      .flex_1()
      .min_w(0)
      .rounded(9)
      .border_l_3()
      .border_color(t.blocked)
      .px(11)
      .py(8)
      .gap(6)
      .child(
        h_flex()
          .w_full()
          .min_w(0)
          .gap(7)
          .items_start()
          .child(div().flex_none().pt(2).child(icon("sparkles", 13).text_color(t.blocked)))
          .child(
            h_flex()
              .flex_1()
              .min_w(0)
              .gap(6)
              .items_baseline()
              .flex_wrap()
              .child(div().flex_none().text_size(10.5).font_semibold().text_color(t.blocked).child("NEEDS YOU"))
              .child(div().flex_1().min_w(0).text_size(12.5).line_height("18px").text_color(t.foreground).whitespace_normal().child(card.needsYou)),
          )
          .child(
            h_flex()
              .id("recap-reply-dismiss")
              .flex_none()
              .size(20)
              .rounded(5)
              .items_center()
              .justify_center()
              .cursor_pointer()
              .tooltip("Dismiss quick answers")
              .hover((s) => s.bg(t.hover))
              .on_mouse_down("left", (/** @type {any} */ _e, /** @type {any} */ cx) => cx.stop_propagation())
              .on_click((/** @type {any} */ _e, /** @type {any} */ cx) => {
                cx.stop_propagation();
                this.dismiss(cx);
              })
              .child(icon("x", 12).text_color(t.dim)),
          ),
      )
      .child(h_flex().id("recap-reply-chips").w_full().gap(6).flex_wrap().items_center().children(chips))
      .child(div().id("recap-reply-hint").text_size(11).text_color(t.dim).child(recapShortcutHint(card.replies.length)));

    return h_flex()
      .id("recap-reply-bar")
      .w_full()
      .min_w(0)
      .items_stretch()
      .rounded(10)
      .border_1()
      .border_color(alpha(t.blocked, 0.48))
      .bg(t.popover)
      .overflow_hidden()
      .child(body);
  }
}
