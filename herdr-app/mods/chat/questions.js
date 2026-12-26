// A questions card's answers and keys (Claude AskUserQuestion, Codex
// requestUserInput, an MCP form, and omp HTML `<form>` / `<booldeck>` cards),
// made by DialogCard.sync for one dialog.
//
// The cursor `cur = {q, i}` is question q, row i: its options, then its Other
// field. It is only a highlight: `picked` and the Other/input fields hold the answers.
// On a single-select question a pick and Other text exclude each other, so the
// card always shows what it will send.

import { div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea } from "gpui-base";
import { alpha, icon, monoFont } from "./util.js";
import { SPACE } from "./space.js";
import { copyField, pasteField } from "./composer.js";
import { shieldTyping } from "./claim.js";
import { dialogMarkdown, inlineMarkdown } from "./rich.js";

const FREE_INPUT_TYPES = new Set(["text", "number", "textarea"]);
const safeKey = (s) => String(s ?? "q").replace(/[^a-zA-Z0-9_-]/g, "-");
const isLongText = (s) => {
  const raw = String(s ?? "");
  return raw.length > 600 || raw.split("\n").length > 10;
};

export class QuestionsForm {
  constructor(questions, { onChange, focusComposer }) {
    this.questions = questions;
    this.onChange = onChange;
    this.focusComposer = focusComposer;
    this.picked = new Map(); // question id → Set of option labels
    this.others = new Map(); // question id → InputState ("Other")
    this.inputs = new Map(); // question id → InputState | TextareaState (free text/number/textarea)
    this.deckVerdicts = new Map(); // card name → true | false (skipped omitted)
    this.deckNotes = new Map(); // card name → InputState (optional note per booldeck card)
    this.deckIndex = 0;
    this.otherFocus = null; // question id or `deck:<cardName>` whose field has keyboard

    questions.forEach((q, qi) => {
      this.picked.set(q.id, new Set());
      if (q.inputType === "booldeck" && q.booldeck?.cards?.length) {
        for (const card of q.booldeck.cards) {
          const nf = InputState.new({ placeholder: "Optional note…" });
          nf.on("change", (_e, cx) => this.onChange?.(cx));
          nf.on("focus", (_e, cx) => {
            this.otherFocus = `deck:${card.name}`;
            this.onChange?.(cx);
          });
          nf.on("blur", (_e, cx) => {
            if (this.otherFocus === `deck:${card.name}`) this.otherFocus = null;
            this.onChange?.(cx);
          });
          this.deckNotes.set(card.name, nf);
        }
        return;
      }

      if (FREE_INPUT_TYPES.has(q.inputType)) {
        let f;
        if (q.inputType === "textarea") {
          const ta = TextareaState.new({ placeholder: q.placeholder ?? "", value: q.defaultValue ?? "" });
          ta.set_auto_grow(2, 6);
          f = ta;
        } else {
          f = InputState.new({ placeholder: q.placeholder ?? "", value: q.defaultValue ?? "" });
        }
        f.on("change", (_e, cx) => this.onChange?.(cx));
        f.on("focus", (_e, cx) => {
          this.otherFocus = q.id;
          this.cur = { q: qi, i: 0 };
          this.onChange?.(cx);
        });
        f.on("blur", (_e, cx) => {
          if (this.otherFocus === q.id) this.otherFocus = null;
          this.onChange?.(cx);
        });
        this.inputs.set(q.id, f);
        return;
      }

      // Pre-check recommended options for omp HTML forms (`checked` / `selected`)
      if (q.inputType === "radio" || q.inputType === "checkbox" || q.inputType === "select") {
        const recs = (q.options ?? []).filter((o) => o.recommended);
        if (q.multiSelect) {
          for (const r of recs) this.picked.get(q.id).add(r.label);
        } else if (recs[0]) {
          this.picked.get(q.id).add(recs[0].label);
        }
      }

      if (!q.allowOther) return;
      const f = InputState.new({ placeholder: "Other…" });
      f.on("change", (_e, cx) => this.otherChanged(q, cx));
      f.on("focus", (_e, cx) => {
        this.otherFocus = q.id;
        this.cur = { q: qi, i: this.optionCount(q) };
        this.onChange?.(cx);
      });
      f.on("blur", (_e, cx) => {
        if (this.otherFocus === q.id) this.otherFocus = null;
        this.onChange?.(cx);
      });
      this.others.set(q.id, f);
    });
    this.cur = { q: 0, i: questions.length ? this.startRow(questions[0]) : 0 };
  }

  release() {
    for (const f of this.others.values()) f.release();
    for (const f of this.inputs.values()) f.release();
    for (const f of this.deckNotes.values()) f.release();
  }

  booldeckQuestion() {
    return this.questions.length === 1 && this.questions[0]?.inputType === "booldeck" ? this.questions[0] : null;
  }

  // A key on the card: "up", "down", "space", "enter" or "escape", from the
  // composer or (`inOther`: its question's index) from an Other/input field.
  // Returns the answers when the card is done.
  key(action, { inOther = null } = {}) {
    const deckQ = this.booldeckQuestion();
    if (deckQ && inOther == null) {
      const cards = deckQ.booldeck?.cards ?? [];
      if (action === "up") { this.deckIndex = (this.deckIndex - 1 + cards.length) % Math.max(1, cards.length); this.onChange?.(); return null; }
      if (action === "down") { this.deckIndex = (this.deckIndex + 1) % Math.max(1, cards.length); this.onChange?.(); return null; }
      if (action === "escape") { this.toComposer(); return null; }
      if (action === "enter") return this.answers();
      return null;
    }

    if (inOther != null) {
      const q = this.questions[inOther];
      this.cur = { q: inOther, i: this.inputs.has(q?.id) ? 0 : this.optionCount(q) };
    }
    if (action === "up" || action === "down") this.move(action === "up" ? -1 : 1);
    else if (action === "space") this.space();
    else if (action === "escape") this.toComposer();
    else if (action === "enter") return this.enter(inOther != null);
    return null;
  }

  digit(n) {
    const deckQ = this.booldeckQuestion();
    if (deckQ) {
      const card = deckQ.booldeck?.cards?.[this.deckIndex];
      if (!card) return;
      if (n === 1) this.decideDeck(card.name, true, deckQ.booldeck.cards.length);
      else if (n === 2) this.decideDeck(card.name, false, deckQ.booldeck.cards.length);
      else if (n === 3) this.decideDeck(card.name, null, deckQ.booldeck.cards.length);
      return;
    }
    this.pick(this.cur.q, n - 1);
  }

  decideDeck(cardName, verdict, total) {
    if (verdict === null) this.deckVerdicts.delete(cardName);
    else this.deckVerdicts.set(cardName, verdict);
    if (this.deckIndex + 1 < total) this.deckIndex++;
    this.onChange?.();
  }

  setOther(qi, text) {
    const q = this.questions[qi];
    if (!q || !this.others.has(q.id)) return;
    this.others.get(q.id).set_value(text);
    this.otherChanged(q);
  }

  otherChanged(q, cx) {
    if (!q.multiSelect && this.otherText(q)) this.picked.get(q.id).clear();
    this.onChange?.(cx);
  }

  debugState() {
    return {
      picked: Object.fromEntries([...this.picked].map(([k, v]) => [k, [...v]])),
      others: Object.fromEntries([...this.others].map(([k, f]) => [k, f.value()])),
      inputs: Object.fromEntries([...this.inputs].map(([k, f]) => [k, f.value()])),
      deckVerdicts: Object.fromEntries([...this.deckVerdicts]),
      cursor: this.cur,
      otherFocus: this.otherFocus,
    };
  }

  // What Enter does now: on an empty Other/free-input field, "type" (the field takes the
  // keyboard) or, from inside it, "back" (to the composer). Else it answers
  // the question, with option `choose` when there is one, then goes to the
  // "next" unanswered question or "submit"s the card.
  enterPlan(inField) {
    const q = this.questions[this.cur.q];
    if (!q) return { then: "submit", choose: null };
    if (this.inputs.has(q.id)) {
      const val = this.inputText(q);
      if (!val && !inField) return { then: "type", choose: null };
      if (!val && inField) return { then: "back", choose: null };
      const done = this.questions.every((x, j) => j === this.cur.q || this.answered(x));
      return { then: done ? "submit" : "next", choose: null };
    }
    const other = this.isOther(q, this.cur.i);
    if (other && !this.otherText(q)) return { then: inField ? "back" : "type", choose: null };
    const choose = other || (q.multiSelect && this.answered(q)) ? null : this.cur.i;
    const done = this.questions.every((x, j) => j === this.cur.q || this.answered(x));
    return { then: done ? "submit" : "next", choose };
  }

  enter(inField) {
    const plan = this.enterPlan(inField);
    const q = this.questions[this.cur.q];
    if (plan.then === "type") return this.focusField(q), null;
    if (plan.then === "back") return this.toComposer(), null;
    if (plan.choose != null) this.setOrToggle(q, plan.choose);
    if (inField) this.toComposer();
    this.onChange?.();
    if (plan.then === "submit") return this.answers();
    this.advance();
    return null;
  }

  space() {
    const q = this.questions[this.cur.q];
    if (!q?.multiSelect) return;
    if (this.isOther(q, this.cur.i)) this.focusField(q);
    else this.pick(this.cur.q, this.cur.i);
  }

  focusField(q) {
    this.otherFocus = q.id;
    (this.inputs.get(q.id) ?? this.others.get(q.id))?.focus();
  }

  focusOther(q) {
    this.focusField(q);
  }

  toComposer() {
    this.otherFocus = null;
    this.focusComposer();
  }

  pick(qi, n) {
    const q = this.questions[qi];
    if (!q?.options?.[n]) return;
    this.setOrToggle(q, n);
    this.cur = { q: qi, i: n };
    if (!q.multiSelect) this.advance();
    this.onChange?.();
  }

  setOrToggle(q, n) {
    const label = q.options[n].label;
    const set = this.picked.get(q.id);
    if (!q.multiSelect) {
      set.clear();
      if (this.otherText(q)) this.others.get(q.id).set_value("");
    }
    if (set.has(label)) set.delete(label); else set.add(label);
  }

  move(step) {
    const rows = this.questions.flatMap((q, qi) => Array.from({ length: this.rowCount(q) }, (_, i) => ({ q: qi, i })));
    if (!rows.length) return;
    const at = rows.findIndex((r) => r.q === this.cur.q && r.i === this.cur.i);
    this.cur = rows[(at + step + rows.length) % rows.length];
  }

  advance() {
    const qs = this.questions;
    for (let k = 1; k < qs.length; k++) {
      const qi = (this.cur.q + k) % qs.length;
      if (!this.answered(qs[qi])) {
        this.cur = { q: qi, i: this.startRow(qs[qi]) };
        return;
      }
    }
  }

  startRow(q) {
    if (this.inputs.has(q.id)) return 0;
    const opts = q.options ?? [];
    const picked = opts.findIndex((o) => this.picked.get(q.id).has(o.label));
    return picked >= 0 ? picked : Math.max(0, opts.findIndex((o) => o.recommended));
  }

  optionCount(q) {
    return q?.options?.length ?? 0;
  }

  rowCount(q) {
    if (this.inputs.has(q.id)) return 1;
    return this.optionCount(q) + (this.others.has(q.id) ? 1 : 0);
  }

  isOther(q, i) {
    return this.others.has(q.id) && i === this.optionCount(q);
  }

  otherText(q) {
    return this.others.get(q.id)?.value().trim() ?? "";
  }

  inputText(q) {
    return this.inputs.get(q.id)?.value().trim() ?? "";
  }

  answered(q) {
    if (q.inputType === "booldeck") return true;
    if (this.inputs.has(q.id)) return q.required ? Boolean(this.inputText(q)) : true;
    return this.picked.get(q.id).size > 0 || Boolean(this.otherText(q));
  }

  // {questionId: label | [labels] | number | boolean}, or null while a required question is unanswered.
  answers() {
    const deckQ = this.booldeckQuestion();
    if (deckQ) {
      const verdicts = {};
      const notes = {};
      for (const card of deckQ.booldeck?.cards ?? []) {
        if (this.deckVerdicts.has(card.name)) verdicts[card.name] = String(this.deckVerdicts.get(card.name));
        const note = this.deckNotes.get(card.name)?.value().trim();
        if (note) notes[card.name] = note;
      }
      return Object.keys(notes).length ? { __answers: verdicts, __notes: notes } : verdicts;
    }

    const out = {};
    for (const q of this.questions) {
      if (this.inputs.has(q.id)) {
        const val = this.inputText(q);
        if (q.required && !val) return null;
        out[q.id] = val;
        continue;
      }
      if (!this.answered(q)) return null;
      const other = this.otherText(q);
      const set = [...this.picked.get(q.id), ...(other ? [other] : [])];
      out[q.id] = q.multiSelect ? set : set[0];
    }
    return out;
  }

  hint() {
    const deckQ = this.booldeckQuestion();
    if (deckQ) {
      const yes = deckQ.booldeck?.yesLabel ?? "Yes";
      const no = deckQ.booldeck?.noLabel ?? "No";
      return `1 ${yes} · 2 ${no} · 3 Skip · ↑↓ cards · Enter submits · Esc cancels`;
    }
    const q = this.questions[this.cur.q];
    if (!q) return "Enter submits · Esc cancels";
    const typing = this.otherFocus != null;
    const plan = this.enterPlan(typing);
    const enter = { type: "Enter types an answer", back: "Enter goes back", submit: "Enter submits" }[plan.then] ?? (plan.choose == null ? "Enter next" : "Enter picks");
    if (typing) return `${enter} · Esc goes back`;
    if (this.inputs.has(q.id)) return `↑↓ move · ${enter} · Esc cancels`;
    const n = Math.min(this.optionCount(q), 9);
    return ["↑↓ move", q.multiSelect && "Space ticks", enter, n > 1 ? `1–${n} choose` : n === 1 && "1 chooses", "Esc cancels"].filter(Boolean).join(" · ");
  }

  viewBooldeck(q, t, answer, c = null, dlgKey = "q") {
    const cards = q.booldeck?.cards ?? [];
    const yesLabel = q.booldeck?.yesLabel ?? "Yes";
    const noLabel = q.booldeck?.noLabel ?? "No";
    const decided = this.deckVerdicts.size;

    const cardViews = cards.map((card, ci) => {
      const verdict = this.deckVerdicts.get(card.name);
      const focused = ci === this.deckIndex;
      const border = verdict === true ? alpha(t.ansi2, 0.7)
        : verdict === false ? alpha(t.ansi1, 0.7)
          : focused ? t.accent : t.border;
      const noteState = this.deckNotes.get(card.name);
      const pillBtn = (id, label, active, activeBg, activeFg, onClick) =>
        h_flex().id(id).h(26).px(10).items_center().rounded(7).cursor_pointer()
          .border_1().border_color(active ? activeBg : t.input)
          .bg(active ? activeBg : t.raised)
          .text_size(12).font_medium().text_color(active ? activeFg : t.foreground)
          .hover((s) => s.opacity(0.88))
          .on_click(onClick)
          .child(label);

      return v_flex().id(`dlg-deck-${card.name}`).gap(6).p(10).rounded(10)
        .border_1().border_color(border).bg(focused ? alpha(t.accent, 0.05) : t.background)
        .child(h_flex().gap(8).items_start()
          .child(div().flex_none().mt(2).text_size(11).text_color(t.dim).child(`${ci + 1}/${cards.length}`))
          .child(div().flex_1().min_w(0).child(inlineMarkdown(`dlg-deck-t-${dlgKey}-${ci}`, card.title, t.foreground, c?.onLink, t, {
            size: 13, lh: "18px", weight: "medium", linkSession: c?.linkSession ?? null,
          })))
          .when(verdict !== undefined, (e) => e.child(div().flex_none().px(6).py(1).rounded(6).text_size(11).font_medium()
            .bg(alpha(verdict ? t.ansi2 : t.ansi1, 0.16)).text_color(verdict ? t.ansi2 : t.ansi1)
            .child(verdict ? yesLabel : noLabel))))
        .when(Boolean(card.context), (e) => e.child(dialogMarkdown(`dlg-deck-c-${dlgKey}-${ci}`, card.context, t, c, {
          size: 12, lh: "17px", muted: true, maxH: isLongText(card.context) ? 180 : null,
        })))
        .when(Boolean(card.mermaid), (e) => e.child(div().px(8).py(6).rounded(7).bg(t.surface).border_1().border_color(t.border)
          .font_family(monoFont()).text_size(11.5).text_color(t.muted).child(card.mermaid)))
        .child(h_flex().gap(6).items_center()
          .child(pillBtn(`dlg-deck-yes-${card.name}`, `1 · ${yesLabel}`, verdict === true, t.ansi2, t.solid_foreground ?? t.background, (_e, cx) => {
            this.deckIndex = ci;
            this.decideDeck(card.name, true, cards.length);
            cx.notify();
          }))
          .child(pillBtn(`dlg-deck-no-${card.name}`, `2 · ${noLabel}`, verdict === false, t.ansi1, t.solid_foreground ?? t.background, (_e, cx) => {
            this.deckIndex = ci;
            this.decideDeck(card.name, false, cards.length);
            cx.notify();
          }))
          .child(pillBtn(`dlg-deck-skip-${card.name}`, "3 · Skip", verdict === undefined && focused, t.surface, t.muted, (_e, cx) => {
            this.deckIndex = ci;
            this.decideDeck(card.name, null, cards.length);
            cx.notify();
          })))
        .when(Boolean(noteState), (e) => e.child(shieldTyping(div().id(`dlg-deck-note-${card.name}`).key_context("HerdrChatDialog")
          .on_action("herdrchat_dialog_enter", (_e, cx) => { this.toComposer(); cx.notify(); })
          .on_action("herdrchat_dialog_escape", (_e, cx) => { this.toComposer(); cx.notify(); })
          .on_action("herdrchat_copy", (_e, cx) => copyField(noteState, cx))
          .on_action("herdrchat_paste", (_e, cx) => pasteField(noteState, cx))
          .child(Input.new(noteState).h(26).px(8).rounded(7).border_1().border_color(t.input).bg(t.surface).text_size(12)))));
    });

    return [
      v_flex().gap(8).max_h(340).overflow_y_scroll().children(cardViews),
      h_flex().gap(10).items_center()
        .child(h_flex().id("dlg-submit").h(30).px(14).items_center().rounded(10).cursor_pointer()
          .bg(t.solid).text_color(t.solid_foreground).text_size(12.5).font_medium()
          .hover((s) => s.opacity(0.88)).on_click((_e, cx) => answer("answers", this.answers(), cx))
          .child(`Submit (${decided}/${cards.length})`))
        .child(div().text_size(11).text_color(t.dim).child(this.hint())),
    ];
  }

  view(t, answer, c = null, dialogId = "q") {
    const dlgKey = safeKey(dialogId);
    const deckQ = this.booldeckQuestion();
    if (deckQ) return this.viewBooldeck(deckQ, t, answer, c, dlgKey);

    const qs = this.questions;
    const ready = this.answers() != null;
    const questionHead = (q, qi, current, tagText) => {
      const text = String(q.question ?? "");
      const body = dialogMarkdown(`dlg-q-${dlgKey}-${qi}`, text, t, c, {
        size: 13, lh: "19px", maxH: isLongText(text) ? 260 : null,
      });
      const chip = q.header
        ? div().flex_none().h(18).px(6).rounded(6).flex().items_center().text_size(10.5)
            .text_color(current ? t.accent : t.dim).bg(alpha(current ? t.accent : t.muted, 0.14)).child(q.header)
        : null;
      const tag = tagText ? div().flex_none().text_size(11).text_color(t.dim).child(tagText) : null;
      if (text.includes("\n")) {
        if (!chip && !tag) return body;
        return v_flex().w_full().min_w(0).gap(4)
          .child(h_flex().gap(8).items_center()
            .when(Boolean(chip), (e) => e.child(chip))
            .when(Boolean(tag), (e) => e.child(tag)))
          .child(body);
      }
      return h_flex().gap(8).items_start()
        .when(Boolean(chip), (e) => e.child(chip.mt(1)))
        .child(div().flex_1().min_w(0).child(body))
        .when(Boolean(tag), (e) => e.child(tag.mt(2)));
    };
    const blocks = qs.map((q, qi) => {
      const current = qi === this.cur.q && qs.length > 1;
      const lit = (i) => qi === this.cur.q && i === this.cur.i;
      const ctxEl = q.context
        ? dialogMarkdown(`dlg-ctx-${dlgKey}-${qi}`, q.context, t, c, {
            size: 12, lh: "17px", muted: true, maxH: isLongText(q.context) ? 200 : null,
          })
        : null;

      // Free text / number / textarea field (omp HTML <form>)
      if (this.inputs.has(q.id)) {
        const fieldState = this.inputs.get(q.id);
        const isArea = q.inputType === "textarea";
        const fieldEl = isArea
          ? Textarea.new(fieldState).w_full().px(10).py(6).rounded(8).border_1().border_color(lit(0) ? t.accent : t.input).bg(t.background).text_size(12.5)
          : Input.new(fieldState).h(30).px(10).rounded(8).border_1().border_color(lit(0) ? t.accent : t.input).bg(t.background).text_size(12.5);
        return v_flex().gap(6)
          .when(Boolean(ctxEl), (e) => e.child(ctxEl))
          .child(questionHead(q, qi, current, q.inputType === "number" ? "number" : null))
          .child(shieldTyping(div().id(`dlg-in-${q.id}`).key_context(isArea ? "HerdrChatEditor" : "HerdrChatDialog")
            .on_action("herdrchat_dialog_enter", (_e, cx) => {
              const out = this.key("enter", { inOther: qi });
              if (out) answer("answers", out, cx);
              cx.notify();
            })
            .on_action("herdrchat_dialog_escape", (_e, cx) => { this.key("escape", { inOther: qi }); cx.notify(); })
            .on_action("herdrchat_copy", (_e, cx) => copyField(fieldState, cx))
            .on_action("herdrchat_paste", (_e, cx) => pasteField(fieldState, cx))
            .child(fieldEl)));
      }

      const set = this.picked.get(q.id);
      const previews = (q.options ?? []).filter((o) => o.preview).length;
      const partial = previews > 0 && previews < (q.options ?? []).length;
      return v_flex().gap(6)
        .when(Boolean(ctxEl), (e) => e.child(ctxEl))
        .child(questionHead(q, qi, current, q.multiSelect ? "choose any" : null))
        .child(v_flex().gap(4).children((q.options ?? []).map((o, i) => {
          const on = set.has(o.label);
          const mark = q.multiSelect
            ? div().flex_none().w(14).h(14).rounded(4).border_1().border_color(on ? t.accent : t.input).bg(on ? t.accent : alpha(t.background, 0))
              .flex().items_center().justify_center().child(on ? icon("check", 10).text_color(t.accent_foreground ?? t.background) : div())
            : div().flex_none().w(14).h(14).rounded_full().border_1().border_color(on ? t.accent : t.input)
              .flex().items_center().justify_center().child(on ? div().w(6).h(6).rounded_full().bg(t.accent) : div());
          return h_flex().id(`dlg-q-${q.id}-${i}`).min_h(32).px(10).py(5).gap(10).items_center().rounded(10)
            .border_1().border_color(lit(i) ? t.accent : on ? alpha(t.accent, 0.4) : t.border).bg(on ? alpha(t.accent, 0.08) : lit(i) ? t.hover : t.background).cursor_pointer()
            .hover((s) => s.bg(t.hover)).on_click((_e, cx) => { this.pick(qi, i); cx.notify(); })
            .when(Boolean(o.preview), (e) => e.items_start())
            .child(o.preview ? mark.mt(2) : mark)
            .child(v_flex().flex_1().min_w(0)
              .child(inlineMarkdown(`dlg-opt-${dlgKey}-${qi}-${i}`, o.label, t.foreground, c?.onLink, t, {
                size: 12.5, lh: "18px", weight: "normal", linkSession: c?.linkSession ?? null, stopLinkPropagation: true,
              }))
              .when(Boolean(o.description), (e) => e.child(inlineMarkdown(`dlg-desc-${dlgKey}-${qi}-${i}`, o.description, t.dim, c?.onLink, t, {
                size: 11.5, lh: "16px", weight: "normal", linkSession: c?.linkSession ?? null, stopLinkPropagation: true,
              })))
              .when(Boolean(o.preview), (e) => e.child(v_flex().mt(6).mb(2).px(10).py(7).rounded(8).border_1().border_color(t.border).bg(t.surface)
                .font_family(monoFont()).text_size(11.5).line_height("17px").text_color(t.muted)
                .children(o.preview.split("\n").map((l) => div().min_w(0).child(l || " "))))))
            .when(qi === this.cur.q, (e) => e.child(div().flex_none().text_size(10.5).text_color(t.dim).child(i < 9 ? String(i + 1) : "")));
        })))
        .when(partial, (e) => e.child(h_flex().gap(10).items_center().px(2)
          .child(div().flex_1().min_w(0).text_size(11.5).text_color(t.dim).child("The other options' previews show in the terminal, as you move to each one."))
          .when(Boolean(c?.terminalView), (e) => e.child(h_flex().id(`dlg-q-${q.id}-terminal`).flex_none().h(24).px(10).items_center().rounded(7)
            .cursor_pointer().border_1().border_color(t.input).bg(t.raised).text_size(11.5).text_color(t.foreground)
            .hover((s) => s.bg(t.hover)).on_click((_e, cx) => c.terminalView(cx)).child("Terminal view")))))
        .when(this.others.has(q.id), (e) => e.child(shieldTyping(div().id(`dlg-other-${q.id}`).key_context("HerdrChatDialog")
          .on_action("herdrchat_dialog_enter", (_e, cx) => {
            const out = this.key("enter", { inOther: qi });
            if (out) answer("answers", out, cx);
            cx.notify();
          })
          .on_action("herdrchat_dialog_escape", (_e, cx) => { this.key("escape", { inOther: qi }); cx.notify(); })
          .on_action("herdrchat_copy", (_e, cx) => copyField(this.others.get(q.id), cx))
          .on_action("herdrchat_paste", (_e, cx) => pasteField(this.others.get(q.id), cx))
          .child(Input.new(this.others.get(q.id)).h(30).px(10).rounded(8).border_1().border_color(lit(this.optionCount(q)) ? t.accent : t.input)
            .bg(t.background).text_size(12.5)))));
    });
    return [
      v_flex().gap(SPACE.block).children(blocks),
      h_flex().gap(10).items_center()
        .child(h_flex().id("dlg-submit").h(30).px(14).items_center().rounded(10).cursor_pointer()
          .bg(ready ? t.solid : t.raised).text_color(ready ? t.solid_foreground : t.dim).text_size(12.5).font_medium()
          .hover((s) => s.opacity(0.88)).on_click((_e, cx) => { const a = this.answers(); if (a) answer("answers", a, cx); })
          .child("Submit"))
        .child(div().text_size(11).text_color(t.dim).child(this.hint())),
    ];
  }
}
