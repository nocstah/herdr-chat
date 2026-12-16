// The composer claims the keyboard, as in Claude's app: a character typed or a paste anywhere in the chat goes into
// the composer (main.js typeAnywhere, pasteAnywhere), and the pointer coming back to rest over the chat after a click on
// the sidebar or a panel gives the chat the keyboard (hoverClaim), so typing goes there.

/** How long the pointer rests over the chat before the composer takes the keyboard: a pass over it takes nothing. */
export const HOVER_CLAIM_MS = 250;

/** The text a keystroke types into the composer from elsewhere in the chat, else null: a printable character, with
 *  Shift at most (a Ctrl, Alt, Super or Fn chord stays a shortcut; Enter, Tab, Esc and Backspace type nothing here).
 *  @param {{ key_char?: string, modifiers?: { control?: boolean, alt?: boolean, platform?: boolean, function?: boolean } } | null | undefined} e */
export function typedChar(e) {
  const m = e?.modifiers ?? {};
  if (m.control || m.alt || m.platform || m.function) return null;
  const ch = e?.key_char;
  if (typeof ch !== "string" || ch === "") return null;
  for (const c of ch) {
    const n = c.codePointAt(0) ?? 0;
    if (n < 32 || n === 127) return null;
  }
  return ch;
}

/** Whether the pointer over the chat may give its composer the keyboard: only after a press outside the chat (one
 *  inside keeps the keys where it put them, as a text view a selection was made in), not while the composer has them
 *  or something else in the chat has them (a question card, a picker, a dialog, find, swarm, or another input), and
 *  only while Herdr's focus is on this chat's pane in its tab, so a terminal clicked in a split keeps its keys.
 *  @param {{ composerFocused: boolean, busy: boolean, keysElsewhere: boolean, focused: { pane: string | null, tab: string } | null, pane: string | null, tab: string | null }} s */
export function mayClaim(s) {
  if (!s.keysElsewhere || s.composerFocused || s.busy || !s.focused || !s.pane) return false;
  return s.focused.pane === s.pane && (!s.tab || s.focused.tab === s.tab);
}

/** Whether something in the chat other than the composer owns the keyboard, so typing, pasting, or hover-claim
 *  must not move focus to the composer: a picker, a dialog or ask card, find, a modal (paste preview, artifacts,
 *  swarm), the swarm panel or launch card, or any focused secondary text input (swarm, artifacts, mod UI, etc.).
 *  @param {{
 *    picker?: boolean,
 *    dialog?: boolean,
 *    find?: boolean,
 *    askCard?: boolean,
 *    artifactModal?: boolean,
 *    pastePreview?: boolean,
 *    docPreview?: boolean,
 *    swarmOpen?: boolean,
 *    swarmModal?: boolean,
 *    swarmStart?: boolean,
 *    otherInputFocused?: boolean,
 *  } | null | undefined} s */
export function isKeysBusy(s) {
  if (!s) return false;
  return Boolean(
    s.picker
    || s.dialog
    || s.find
    || s.askCard
    || s.artifactModal
    || s.pastePreview
    || s.docPreview
    || s.swarmOpen
    || s.swarmModal
    || s.swarmStart
    || s.otherInputFocused,
  );
}

/** Millisecond window for correlating a child `on_key_down` shield mark with `#herdr-chat`'s `typeAnywhere`
 *  within the same GPUI key dispatch (both run synchronously; the window only discards stale marks from
 *  elements rendered outside `#herdr-chat`, such as a docked mod pane). */
const SHIELD_TTL_MS = 16;

/** @type {{ event: any, sig: string, at: number } | null} */
let shieldedKey = null;

function keySig(e) {
  const ch = typedChar(e);
  if (ch == null) return null;
  const m = e?.modifiers ?? {};
  return `${m.shift ? "S:" : ""}${e?.key ?? ""}:${ch}`;
}

/** Records that a printable keystroke originated inside a secondary input or modal, WITHOUT calling
 *  `cx.stop_propagation()`. GPUI `Input` / `Textarea` elements only run `EntityInputHandler` text insertion
 *  when `KeyDownEvent` finishes with propagation intact; stopping propagation on printable keys silently
 *  drops every typed letter. `#herdr-chat`'s `typeAnywhere` checks `consumeShieldedTyping(e)` and stands down.
 *  @param {any} e */
export function markTypingShielded(e) {
  const sig = keySig(e);
  if (sig == null) return false;
  shieldedKey = { event: e, sig, at: Date.now() };
  return true;
}

/** Checks (and consumes) whether `e` was marked by a descendant `shieldTyping` / `markTypingShielded` handler
 *  during the current key dispatch.
 *  @param {any} e */
export function consumeShieldedTyping(e) {
  const cur = shieldedKey;
  if (!cur) return false;
  shieldedKey = null;
  if (cur.event === e) return true;
  const sig = keySig(e);
  return sig != null && cur.sig === sig && Date.now() - cur.at <= SHIELD_TTL_MS;
}

/** Marks printable keystrokes inside a secondary input or modal as shielded from `#herdr-chat`'s `typeAnywhere`
 *  without calling `cx.stop_propagation()`, so GPUI's text input handler still inserts the character.
 *  @param {any} el */
export function shieldTyping(el) {
  return el.on_key_down((e) => {
    markTypingShielded(e);
  });
}
