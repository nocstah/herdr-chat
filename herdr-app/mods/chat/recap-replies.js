// Recap quick-answer bar above the herdr-chat composer: when an agent finishes a turn asking a question
// in plain prose (rather than opening a structured `DialogCard` / `QuestionsForm` modal), reads the tab's
// Recap (`agentctl recap list`) whenever `inapse-spaces.recap-heads` advances and renders 1-click predefined
// answer buttons + pencil/Shift+click edit-in-composer controls. Recap text stays strictly in module memory.

import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import * as herdr from "herdr";
import { agents, exec, notify, shared } from "herdr";
import { hostTerminal } from "./connection.js";
import { bare, machineOf } from "./machines.js";
import { alpha, icon } from "./util.js";
import {
  READ_RECAP_SCRIPT,
  RECAP_HEADS_SHARED,
  SPACE_ID_RE,
  extractRecapReplyCard,
  mergeReplyIntoDraft,
  recapShortcutHint,
  resolveRecapDigitShortcut,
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

export class RecapReplies {
  /** @param {any} chat */
  constructor(chat) {
    this.chat = chat;
    /** @type {{ addr: string, space: string, stamp: number | null, seq: number, settledTurns: number, userCount: number, card: { terminal: string, recapAt: number, fresh: boolean, needsYou: string, replies: string[] } | null } | null} */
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
    this.rightAt = 0;
    /** @type {{ key: string, addr: string } | null} */
    this._cachedHost = null;
    /** @type {{ enabled: boolean, working: boolean, tgt: any } | null} */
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
   * Runs `agentctl recap list --space <bareSpace> --json` on the space's machine and extracts `bareAddr`'s card.
   * @param {string | null} machine
   * @param {string} bareSpace
   * @param {string} bareAddr
   */
  async fetchCard(machine, bareSpace, bareAddr) {
    if (!SPACE_ID_RE.test(bareSpace)) return null;
    try {
      const opts = machine ? { on: machine, timeout: 15000 } : { timeout: 15000 };
      const res = await exec("/bin/sh", ["-c", READ_RECAP_SCRIPT, "sh", bareSpace], opts);
      if (!res || res.code !== 0 || !res.stdout?.trim()) return null;
      const parsed = JSON.parse(res.stdout);
      return extractRecapReplyCard(parsed, bareAddr);
    } catch {
      return null;
    }
  }

  /** Synchronizes with `inapse-spaces.recap-heads` and turn settlements during render (spawning async reads off-render). */
  /** @param {any} cx */
  sync(cx) {
    this._frameSync = null;
    if (isChecking()) return;
    const working = Boolean(this.chat.store?.working?.());
    const justSettled = this.wasWorking && !working;
    this.wasWorking = working;
    if (justSettled) this.settledTurns += 1;

    const enabled = Boolean(this.chat.recapRepliesEnabled?.());
    if (!enabled) {
      this._frameSync = { enabled: false, working, tgt: null };
      return;
    }
    if (working) {
      // Quick-answer bars never fetch or display mid-turn: avoid subscribing ChatView to global agents()/terminals() while streaming.
      this._frameSync = { enabled: true, working: true, tgt: null };
      return;
    }

    const rawHeads = shared(RECAP_HEADS_SHARED);
    const hasInapseHeads = Boolean(rawHeads && typeof rawHeads === "object");
    const loadedHasReplies = Boolean(this.loaded?.card?.replies?.length);
    const tgt = this.target({ needAgent: !hasInapseHeads || loadedHasReplies });
    this._frameSync = { enabled: true, working: false, tgt };
    if (!tgt) return;

    const stamp = hasInapseHeads && typeof rawHeads[tgt.addr] === "number" ? rawHeads[tgt.addr] : null;
    const seq = Number(tgt.agent?.seq) || 0;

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
        if (!this.chat.recapRepliesEnabled?.() || this.reading || this.chat.store?.working?.() || this.settledTurns !== turnSnap) return;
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
      const card = await this.fetchCard(tgt.machine, tgt.bareSpace, tgt.bareAddr);
      this.loaded = {
        addr: tgt.addr,
        space: tgt.space,
        stamp,
        seq,
        settledTurns,
        userCount,
        card,
      };
      this.reading = false;
      this.chat.debug?.mark?.();
      cx2.notify();
    });
  }

  /** Current actionable card when all UI/safety guards hold, else `null`. */
  /** @param {{ hasDialog?: boolean, hasSharedApproval?: boolean, hasQuotaCard?: boolean, hasRunAsk?: boolean }} [flags] */
  activeCard(flags = {}) {
    const frame = this._frameSync;
    this._frameSync = null;
    const enabled = frame ? frame.enabled : Boolean(this.chat.recapRepliesEnabled?.());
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

  /** Dismisses the quick-answer bar for the current `recapAt`. */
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
      const freshCard = await this.fetchCard(tgt.machine, tgt.bareSpace, tgt.bareAddr);
      this.sending = null;
      const liveAgent = (typeof agents === "function" ? agents() : []).find((/** @type {any} */ a) => a.address === tgt.addr) ?? null;
      if (!freshCard || freshCard.recapAt !== expectedAt || !freshCard.replies.includes(reply)) {
        if (this.loaded && this.loaded.addr === tgt.addr) this.loaded.card = freshCard;
        notify({ title: "Reply not sent", body: "Its recap changed since: look again.", level: "info" });
        cx2.notify();
        return;
      }
      if (!freshCard.fresh) {
        if (this.loaded && this.loaded.addr === tgt.addr) this.loaded.card = freshCard;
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

  /** Renders the compact Recap quick-answer card above the composer, or `null` when none applies. */
  /** @param {any} t @param {{ hasDialog?: boolean, hasSharedApproval?: boolean, hasQuotaCard?: boolean, hasRunAsk?: boolean }} [flags] */
  view(t, flags = {}) {
    const card = this.activeCard(flags);
    if (!card) return null;
    const sending = this.sending;

    const chips = card.replies.map((reply, idx) => {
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
