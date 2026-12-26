import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

// Load the actual chat controls, with no live terminal, agent process or network.
const mocks: Record<string, string> = {
  "gpui-kit": "export const div = null",
  "gpui-base": "export const h_flex = null, v_flex = null",
  "./util.js": "export const alpha = null, frameWindow = null, icon = null, spinner = null",
  "./connection.js": "export const hostTerminal = () => null",
  "./rich.js": "export const inlineMarkdown = null",
  herdr: `
    export const popups = [];
    export const openOverlay = spec => popups.push(spec);
    export const agents = () => [{ address: "box/t2", space: "box/sp1", status: "idle" }];
    export const exec = null, hc = null, notify = null, run = null, setShared = null, shared = null;
  `,
};
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (Object.hasOwn(mocks, specifier)) return { url: "recap-test:" + specifier, shortCircuit: true };
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.startsWith("recap-test:")) return { format: "module", source: mocks[url.slice(11)]!, shortCircuit: true };
    return next(url, context);
  },
});
const { RecapReplies } = await import(new URL("../../herdr-app/mods/chat/recap-replies.js", import.meta.url).href);
const { popups } = await import(String("herdr"));
hooks.deregister();

function fixture() {
  popups.length = 0;
  const chat = {
    view: "box/t2", place: { space: "box/sp1", pane: "box/p2" },
    sharedChat: false, sub: false, hasInapseSpaces: () => true,
    store: { working: () => false }, recapFooterMode: () => "smart", recapRepliesEnabled: () => true,
    composer: { value: "draft" },
    timeline: { sticky: false, toBottom() { this.sticky = true; } },
    inflightSends: new Set<string>(),
  };
  const ui = new RecapReplies(chat);
  const recapAt = Date.now();
  ui.loaded = {
    addr: chat.view, space: chat.place.space,
    brief: { recapAt, hasModelRecap: true },
    card: { recapAt, needsYou: "Review?", replies: ["Yes"], fresh: true },
  };
  const cx = { notify() {} };
  return { ui, chat, cx, show: () => ui.control("show", cx) };
}

test("Recap returns to the last row after scrolling or dismissing, preserving the draft and density", () => {
  const { ui, chat, cx, show } = fixture();
  assert.equal(ui.composerShortcut(true, true), false);
  assert.equal(ui.composerShortcut(true, false), true);
  show();
  assert.equal(chat.timeline.sticky, true);
  ui.manualState = "compact";
  ui.dismissFooter(cx);
  assert.equal(ui.activeCard(), null);
  assert.equal(ui.composerShortcut(false, true), true);
  show();
  assert.equal(ui.isFooterDismissed(), false);
  assert.equal(ui.manualState, "compact");
  assert.equal(ui.activeCard(), ui.loaded.card);
  ui.dismiss(cx); // Esc on quick answers is independent of the card’s close button.
  ui.dismissFooter(cx);
  show();
  assert.equal(ui.activeCard(), null);
  assert.equal(chat.composer.value, "draft");
  assert.equal(popups.length, 0);
});

test("a stale or already answered recap cannot rearm digit shortcuts when restored", () => {
  const { ui, cx, show } = fixture();
  ui.loaded.brief.sessionAt = Date.now() - 86400000;
  ui.dismissFooter(cx);
  show();
  assert.equal(ui.activeCard(), null);
  ui.loaded.brief.sessionAt = Date.now();
  ui.sent = { at: ui.loaded.card.recapAt, text: "Yes" };
  ui.dismissFooter(cx);
  show();
  assert.equal(ui.activeCard(), null);
});

test("streaming, Off, a new prompt, a different pane or no brief peeks at this chat without scrolling", () => {
  for (const reason of ["working", "off", "sent", "other", "empty"]) {
    const { ui, chat, show } = fixture();
    if (reason === "working") chat.store.working = () => true;
    if (reason === "off") chat.recapFooterMode = () => "off";
    if (reason === "sent") chat.inflightSends.add("next");
    if (reason === "other") ui.loaded.addr = "box/t1";
    if (reason === "empty") ui.loaded.brief = null;
    show();
    assert.deepEqual(popups[0].props, { view: "recap-card", address: "box/t2", pane: "box/p2", space: "box/sp1" });
    assert.equal(chat.timeline.sticky, false);
  }
});

test("shared chats, subagents and installs without Inapse do not expose the shortcut", () => {
  for (const flag of [{ sharedChat: true }, { sub: true }, { hasInapseSpaces: () => false }]) {
    const { chat, ui, show } = fixture();
    Object.assign(chat, flag);
    assert.equal(ui.composerShortcut(false, true), false);
    assert.equal(show(), false);
    assert.equal(popups.length, 0);
  }
});
