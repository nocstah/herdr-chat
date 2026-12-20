import { test } from "node:test";
import assert from "node:assert/strict";
import { piAtPrompt, piMovesTo, piPromptKey, readPiFooter, readPiPrompt } from "../../host/providers/pi/screen.ts";

const RULE = "─".repeat(80);

const IDLE_SCREEN = [
  " Pi v1.8.0",
  RULE,
  "",
  RULE,
  "/home/noc/code/inapse-spaces (main)",
  "0.0%/1.0M (auto)                                  (inapse-local) qwen4-35b-a3b • high",
].join("\n");

const SINGLE_PROVIDER_SCREEN = [
  RULE,
  "",
  RULE,
  "/tmp",
  "12.5%/128k (auto)                                                demo-1 • medium",
].join("\n");

const CONFIRM_SCREEN = [
  RULE,
  " Delete cache?",
  " This removes /tmp/cache.",
  " → Yes",
  "   No",
  " ↑↓ navigate  enter select  escape/ctrl+c cancel",
  RULE,
  "/tmp",
  "0.0%/128k (auto)                                                  demo-1 • medium",
].join("\n");

const SELECT_SCREEN = [
  RULE,
  " Pick target",
  "   staging",
  " → production",
  "   canary",
  " ↑↓ navigate  enter select  escape/ctrl+c cancel",
  RULE,
  "/tmp",
  "0.0%/128k (auto)                                                  demo-1 • medium",
].join("\n");

const INPUT_SCREEN = [
  RULE,
  " Enter tag",
  "> v1.0.0",
  " enter submit  escape/ctrl+c cancel",
  RULE,
  "/tmp",
  "0.0%/128k (auto)                                                  demo-1 • medium",
].join("\n");

const MODEL_PICKER_SCREEN = [
  RULE,
  "Only showing models from configured providers. Use /login to add providers.",
  "> ",
  "→ ✓ demo-1 [demo]",
  "  Enter to select · Ctrl+S to set as default · Escape/Ctrl+C to cancel",
  RULE,
  "/tmp",
  "0.0%/128k (auto)                                                  demo-1 • medium",
].join("\n");

test("readPiFooter parses single- and multi-provider footers", () => {
  assert.deepEqual(readPiFooter(IDLE_SCREEN), {
    provider: "inapse-local",
    modelId: "qwen4-35b-a3b",
    thinking: "high",
    percent: 0,
    contextWindow: 1_000_000,
  });
  assert.deepEqual(readPiFooter(SINGLE_PROVIDER_SCREEN), {
    provider: null,
    modelId: "demo-1",
    thinking: "medium",
    percent: 13,
    contextWindow: 128_000,
  });
});

test("readPiPrompt parses confirm, select, and input dialogs", () => {
  const c = readPiPrompt(CONFIRM_SCREEN);
  assert.equal(c?.kind, "confirm");
  if (c?.kind === "confirm") {
    assert.equal(c.title, "Delete cache?");
    assert.equal(c.message, "This removes /tmp/cache.");
    assert.deepEqual(c.rows.map((r) => [r.label, r.selected]), [["Yes", true], ["No", false]]);
    assert.deepEqual(piMovesTo(c.rows, 1), ["down"]);
  }

  const s = readPiPrompt(SELECT_SCREEN);
  assert.equal(s?.kind, "select");
  if (s?.kind === "select") {
    assert.equal(s.title, "Pick target");
    assert.deepEqual(s.rows.map((r) => [r.label, r.selected]), [["staging", false], ["production", true], ["canary", false]]);
    assert.deepEqual(piMovesTo(s.rows, 0), ["up"]);
    assert.deepEqual(piMovesTo(s.rows, 2), ["down"]);
  }

  const i = readPiPrompt(INPUT_SCREEN);
  assert.deepEqual(i, { kind: "input", title: "Enter tag", prefill: "v1.0.0" });
  assert.equal(readPiPrompt(IDLE_SCREEN), null);
  assert.equal(piPromptKey(c!), piPromptKey(readPiPrompt(CONFIRM_SCREEN.replace(" → Yes\n   No", "   Yes\n → No"))!));
});

const OMARCHY_IDLE_SCREEN = [
  "──────────────────────────────────────────────────────────────────────── ~ ─",
  "",
  "────────────────────────────────────────────────────────────────────────────",
  "85K (32.6%) • 438 tok/s                         qwen4-35b-a3b-unbound • xhigh",
].join("\n");

test("piAtPrompt is true at the idle editor and false when a dialog or picker is open", () => {
  assert.equal(piAtPrompt(IDLE_SCREEN), true);
  assert.equal(piAtPrompt(SINGLE_PROVIDER_SCREEN), true);
  assert.equal(piAtPrompt(OMARCHY_IDLE_SCREEN), true);
  assert.equal(piAtPrompt(CONFIRM_SCREEN), false);
  assert.equal(piAtPrompt(SELECT_SCREEN), false);
  assert.equal(piAtPrompt(INPUT_SCREEN), false);
  assert.equal(piAtPrompt(MODEL_PICKER_SCREEN), false);
});
