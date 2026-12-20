// Timeline items → the rows the timeline draws (visual-v2.md §5, §6):
// - consecutive tool and thinking items of one response fold into a work
//   group (`g-<first id>`), with the plan's marker row ("Plan updated · 3 steps")
//   among them; a lone one stays a row of its own;
// - assistant messages that only carried tool calls (no text) are hidden,
//   and so are info notifies (the toast says it);
// - in Plain mode, play-by-play before more tool calls folds into the work group
//   too (isIntermediateAssistant), but an answer never does;
// - the last assistant row of a finished run carries the run's footer
//   (model · time · tokens · cost), or a footer row follows the run;
// - while Pi works (or waits on a dialog), an activity row comes last;
// - an extension's notify repeated word for word (after a resume) shows once.
// Pure: the view calls it on every render (O(items)).

import { isDecision } from "./plain-policy.js";

export function visible(it) {
  if (it.kind === "assistant") {
    if (it.text?.trim() || it.error) return true; // streaming with no text yet: the activity row says so
    return it.stopReason === "aborted" || it.stopReason === "length" || it.stopReason === "error";
  }
  if (it.kind === "notice" && it.source === "notify" && it.level === "info") return false;
  return true;
}

const WORK = new Set(["tool", "thinking"]);
// The turn's plan marker (host/timeline.ts): a TodoWrite's row, part of the work
// around it rather than a break that splits it into two groups.
const isWork = (/** @type {{kind: string, source?: string}} */ it) => WORK.has(it.kind) || (it.kind === "notice" && it.source === "plan");

// Items a subagent's run produced (`parent`, protocol v3), by parent id, in
// order. They're drawn inside the parent's agent card, never as rows.
export function childrenOf(items) {
  const kids = new Map();
  for (const it of items) if (it.parent) (kids.get(it.parent) ?? kids.set(it.parent, []).get(it.parent)).push(it);
  return kids;
}

// A work group's open state when the person hasn't chosen: closed. A failed or
// declined step says so in red in the group's summary ("· 1 failed"); the rows
// under it are a click away, so a long session isn't a wall of open groups.
/** @param {unknown} _r the group */
export function defaultOpen(_r) {
  return false;
}

/** One-line collapsed preview for a thinking card once manually folded. */
export function thinkingPreview(text, max = 240) {
  const clean = String(text ?? "").replace(/\*\*/g, "").replace(/\s+/g, " ").trim();
  if (!clean) return null;
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

/**
 * Whether a thinking card's body is expanded: open by default once it has text
 * (so opening a work group shows full thoughts without another click), toggled
 * closed/open via `expanded`, and forced open when matched by Find.
 */
export function thinkingOpen(it, expanded, findItem = null, findQuery = null) {
  const hasText = Boolean(it?.text && String(it.text).trim());
  if (!hasText) return false;
  if (findQuery && findItem === it.id) return true;
  return !expanded?.has(it.id);
}

const atWork = (it) => (it.kind === "thinking" ? Boolean(it.streaming) : it.kind === "tool" && (it.status === "running" || it.status === "pending"));

// The steps at work in `it`: the deepest among the steps its run produced,
// else `it` itself while it works. A closed group shows each card that has one
// and a folded agent card shows them on its live rows, so a streaming thinking
// always has its seconds on screen, however deep it nests.
export function liveSteps(it, children) {
  const below = (children.get(it.id) ?? []).flatMap((k) => liveSteps(k, children));
  return below.length ? below : atWork(it) ? [it] : [];
}

// The cards a work group shows: all of them while open; closed, the ones at work
// (or none in Plain mode, so raw tool commands never peek beneath folded groups).
export function groupCards(r, open, children, plainMode = false) {
  if (open) return r.items;
  if (plainMode) return [];
  return r.items.filter((x) => liveSteps(x, children).length);
}

// What a folded agent card shows under its head: the steps at work inside it;
// while it runs and none is, its newest tool.
export function cardLive(card, children) {
  const kids = children.get(card.id) ?? [];
  const live = kids.flatMap((k) => liveSteps(k, children));
  if (live.length || (card.status !== "running" && card.status !== "pending")) return live;
  return kids.filter((k) => k.kind === "tool").slice(-1);
}

// Stop reasons that end the agent's turn: the message is its answer (or its error), whatever
// runs after it. Claude Code, Codex, Pi and Antigravity all say "stop" only once the turn is
// over. More work can still follow with no message of the person's in between (a background
// task or another session waking the agent, a Code Mode script settling, a terminal view whose
// transcript has no prompt record for the wake-up): that is a new turn, and the answer before
// it stays an answer.
const TURN_END = new Set(["stop", "error", "aborted", "length"]);

// Tools that ask the person something (Claude Code's): the words just before one are addressed to them.
const ASKS = new Set(["AskUserQuestion", "ExitPlanMode"]);

const agentTool = (it) => it?.kind === "tool" && !String(it.toolCallId ?? "").startsWith("you-");

/**
 * Words written for the person even in the middle of a turn: a heading, a command to run
 * (`! …`), a picture, a list of three or more points, or a long text. Claude's play-by-play
 * ("Let me check the header first.") is none of these.
 */
export function substantive(text) {
  const s = String(text ?? "").trim();
  if (s.length >= 600 || isDecision(s)) return true;
  if (/^ {0,3}#{1,6}\s+\S/m.test(s)) return true;
  if (/^[ \t]*!\s*[^\s=!]/m.test(s)) return true;
  if (/!\[[^\]]*\]\([^)\s]+\)/.test(s)) return true;
  return (s.match(/^[ \t]*(?:[-*+]|\d+[.)])\s+\S/gm) ?? []).length >= 3;
}

/**
 * True when a top-level assistant item is play-by-play commentary before more tool calls in
 * the same turn, which Plain mode folds into the turn's work group. Never an answer: not a
 * message that ended its turn (see TURN_END), not one that streams with no tool after it yet,
 * not words for the person (substantive, or before a question or plan), and, once the run is
 * over (`working` false), not the run's last words when no answer came after them (an
 * interrupted run, or a final message with no text).
 * @param {any[]} items
 * @param {number} index
 * @param {{ working?: boolean }} [opts]
 */
export function isIntermediateAssistant(items, index, opts = {}) {
  const it = items[index];
  if (!it || it.kind !== "assistant" || it.parent) return false;
  if (it.error || TURN_END.has(it.stopReason)) return false;
  if (substantive(it.text)) return false;
  // The tools this message called (they follow it; the next message opens with its thinking or
  // its text), then whether an answer came after them in this turn.
  let called = false, answered = false;
  let i = index + 1;
  for (; i < items.length; i++) {
    const next = items[i];
    if (!next || next.parent) continue;
    if (next.kind === "user" || next.kind === "assistant" || next.kind === "thinking") break;
    if (agentTool(next)) {
      if (ASKS.has(next.name)) return false;
      called = true;
    }
  }
  if (!called && it.stopReason !== "toolUse") return false; // still writing, or nothing came of it: maybe the answer
  if (opts.hasAnswerAtOrAfter) {
    answered = i < items.length && opts.hasAnswerAtOrAfter[i] === 1;
  } else {
    for (; i < items.length; i++) {
      const next = items[i];
      if (!next || next.parent) continue;
      if (next.kind === "user") break;
      if (next.kind === "assistant" && next.text?.trim()) {
        answered = true;
        break;
      }
    }
  }
  return answered || Boolean(opts.working);
}

// Plain words for the kind of step at work (ToolDetail types, Code Mode's script and Poll).
const DOING = {
  read: "Reading files", edit: "Editing files", write: "Writing files", bash: "Running a command", search: "Searching the code",
  web: "Looking things up online", agent: "Working with a helper agent", script: "Running a script",
};

/** The first sentence of play-by-play, without Markdown marks, code or paths, at most `max` characters. */
export function narrationLine(text, max = 120) {
  let s = String(text ?? "").replace(/```[\s\S]*?(```|$)/g, " ").split(/\n\s*\n/)[0] ?? "";
  s = s.replace(/`[^`\n]*`/g, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[*_#>]+/g, "")
    .replace(/(?<![\w/.:~@-])(?:~\/|\.{1,2}\/|\/)?(?:[\w.@+-]+\/)+[\w.@+-]+(?![\w/])/g, "")
    .replace(/\s+/g, " ").replace(/\s+([,.;:!?])/g, "$1").trim();
  const first = /^(.+?[.!?…])(\s|$)/.exec(s)?.[1] ?? s;
  if (first.replace(/[^\p{L}\p{N}]/gu, "").length < 3) return "";
  return first.length > max ? first.slice(0, max - 1).trimEnd() + "…" : first;
}

/**
 * Plain mode's progress line while the agent works: its newest play-by-play of this turn, folded
 * into the work group ("Let me check the header styles first."); "Writing" while words it shows
 * stream; else the kind of step at work ("Running a command"); else null. Never a command, a
 * path or a tool's name.
 */
export function plainProgress(items) {
  let doing = null;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (!it || it.parent) continue;
    if (it.kind === "user") break;
    if (it.kind === "assistant" && it.text?.trim()) {
      if (isIntermediateAssistant(items, i, { working: true })) return narrationLine(it.text) || doing;
      // On screen: its words say it (the steps after it, if any, say what runs now).
      return it.streaming ? "Writing" : doing;
    }
    if (!doing && agentTool(it) && (it.status === "running" || it.status === "pending")) {
      doing = it.name === "Poll" ? "Waiting for a script" : DOING[it.detail?.type] ?? "Working";
    }
  }
  return doing;
}

// state: ChatState. Returns rows: {id, kind: "item"|"group"|"footer"|"activity", ...},
// with `rows.children` (childrenOf) for the agent cards.
export function buildRows(items, state, opts = {}) {
  const plainMode = Boolean(opts?.plainMode);
  const working = state.phase === "working" || state.phase === "compacting";
  let hasAnswerAtOrAfter = null;
  if (plainMode && items.length) {
    hasAnswerAtOrAfter = new Uint8Array(items.length);
    let seenAnswer = false;
    for (let k = items.length - 1; k >= 0; k--) {
      const item = items[k];
      if (item && !item.parent) {
        if (item.kind === "user") seenAnswer = false;
        else if (item.kind === "assistant" && item.text?.trim()) seenAnswer = true;
      }
      hasAnswerAtOrAfter[k] = seenAnswer ? 1 : 0;
    }
  }
  const intermediateOpts = hasAnswerAtOrAfter ? { working, hasAnswerAtOrAfter } : { working };
  const rows = [];
  rows.children = childrenOf(items);
  let group = null;
  const notified = new Set();
  const flush = () => {
    if (!group) return;
    if (plainMode) {
      // Omit settled thinking-only groups in Plain mode; fold single tools into a quiet group row too.
      const hasWorkOrLive = group.some((x) => x.kind !== "thinking" || x.streaming);
      if (hasWorkOrLive) rows.push({ id: `g-${group[0].id}`, kind: "group", items: group });
      group = null;
      return;
    }
    if (group.length === 1) rows.push({ id: group[0].id, kind: "item", item: group[0] });
    else rows.push({ id: `g-${group[0].id}`, kind: "group", items: group });
    group = null;
  };
  // Runs: from one user message to the next. The footer goes on the run's last row.
  let run = null;
  const endRun = (done) => {
    if (!run) return;
    const r = run;
    run = null;
    if (!done || !r.assistants.length) return;
    const foot = footerOf(r.assistants);
    if (!foot) return;
    const last = rows[rows.length - 1];
    if (last?.kind === "item" && last.item.kind === "assistant") last.footer = foot;
    else if (!plainMode) rows.push({ id: `f-${r.assistants[r.assistants.length - 1].id}`, kind: "footer", footer: foot });
  };
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it.kind === "user") {
      flush();
      endRun(true);
      run = { assistants: [] };
    }
    if (it.parent) continue; // nested under its agent card
    // An extension's notify that repeats an earlier one word for word (a startup
    // warning again after a resume): the first one says it.
    if (it.kind === "notice" && it.source === "notify") {
      const key = `${it.level}:${it.text ?? (it.spans ?? []).map((x) => x.text).join("")}`;
      if (notified.has(key)) continue;
      notified.add(key);
    }
    if (it.kind === "assistant") (run ??= { assistants: [] }).assistants.push(it);
    if (!visible(it)) continue;
    // A command the person ran (`!`: Claude Code's bash mode, Pi's): a card of its own, never in the agent's fold.
    if (it.kind === "tool" && String(it.toolCallId ?? "").startsWith("you-")) {
      flush();
      rows.push({ id: it.id, kind: "item", item: it });
      continue;
    }
    if (plainMode && it.kind === "assistant" && isIntermediateAssistant(items, i, intermediateOpts)) {
      (group ??= []).push(it);
      continue;
    }
    if (isWork(it)) {
      (group ??= []).push(it);
      continue;
    }
    flush();
    rows.push({ id: it.id, kind: "item", item: it });
  }
  flush();
  endRun(!working);
  if (working || state.dialog) rows.push({ id: "activity", kind: "activity" });
  return rows;
}

// The run's footer: its assistant messages' model, time, tokens and cost.
function footerOf(list) {
  let ms = 0, out = 0, inp = 0, cache = 0, cost = null, model = null, any = false;
  for (const a of list) {
    if (a.streaming) return null;
    if (a.model) model = a.model;
    if (a.durationMs != null) { ms += a.durationMs; any = true; }
    if (a.usage) {
      any = true;
      out += a.usage.output ?? 0;
      inp += a.usage.input ?? 0;
      cache += (a.usage.cacheRead ?? 0) + (a.usage.cacheWrite ?? 0);
      if (a.usage.cost != null) cost = (cost ?? 0) + a.usage.cost;
    }
  }
  if (!any && !model) return null;
  return { model, ms: any ? ms : null, output: out, input: inp, cache, cost };
}

const VERB = {
  bash: ["Ran", "command"], read: ["read", "file"], edit: ["edited", "file"], write: ["wrote", "file"],
  search: ["searched", "time"], web: ["made", "web lookup"], agent: ["ran", "agent"], generic: ["called", "tool"],
};

const GROUP_SUMMARY_CACHE = new WeakMap();

// A work group's summary: "Ran 3 commands · read 2 files · edited 1 file", its
// span of time, its worst status, and how many steps failed or were declined.
export function groupSummary(items) {
  if (items && typeof items === "object") {
    const hit = GROUP_SUMMARY_CACHE.get(items);
    if (hit && hit.len === items.length) {
      let same = true;
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (it !== hit.items[i] || it.status !== hit.statuses[i] || it.streaming !== hit.streamings[i] || it.durationMs !== hit.durs[i]) {
          same = false;
          break;
        }
      }
      if (same) return hit.out;
    }
  }
  const n = {};
  const paths = { edit: new Set(), write: new Set(), read: new Set() };
  let thinking = 0, failed = 0, declined = 0, running = false, start = Infinity, end = 0;
  for (const it of items) {
    start = Math.min(start, it.ts ?? Infinity);
    end = Math.max(end, (it.ts ?? 0) + (it.durationMs ?? 0));
    if (it.kind === "thinking") {
      thinking++;
      if (it.streaming) running = true;
      continue;
    }
    if (it.kind !== "tool") continue; // the plan's marker row
    const type = it.detail?.type ?? "generic";
    const k = VERB[type] ? type : "generic";
    if (paths[k] && it.detail?.path) paths[k].add(it.detail.path);
    n[k] = (n[k] ?? 0) + 1;
    if (it.status === "error") failed++;
    if (it.status === "declined") declined++;
    if (it.status === "running" || it.status === "pending") running = true;
  }
  const parts = [];
  for (const k of Object.keys(VERB)) {
    if (!n[k]) continue;
    const c = paths[k]?.size || n[k];
    const [verb, noun] = VERB[k];
    parts.push(`${verb} ${c} ${noun}${c === 1 ? "" : "s"}`);
  }
  if (!parts.length && thinking) parts.push("Thought");
  let text = parts.join(" · ");
  text = text.charAt(0).toUpperCase() + text.slice(1);
  const out = { text, failed, declined, running, ms: end > start && start !== Infinity ? end - start : null };
  if (items && typeof items === "object") {
    const snapItems = new Array(items.length);
    const statuses = new Array(items.length);
    const streamings = new Array(items.length);
    const durs = new Array(items.length);
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      snapItems[i] = it;
      statuses[i] = it.status;
      streamings[i] = it.streaming;
      durs[i] = it.durationMs;
    }
    GROUP_SUMMARY_CACHE.set(items, { len: items.length, items: snapItems, statuses, streamings, durs, out });
  }
  return out;
}
