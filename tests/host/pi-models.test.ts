import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseListModelsOutput, parseModelSpec, parseTokenCount, piCommandAnswer, piStartingState } from "../../host/providers/pi/models.ts";
import { pickLivePiModel } from "./pi-live-model.ts";

test("the live Pi checks prefer Basalt regardless of catalog order and require an available model", () => {
  const haiku = "anthropic  claude-haiku-4-5  200K  64K  yes  yes";
  const qwen = "inapse-local  qwen4-35b-a3b  65.5K  32.8K  yes  yes";
  assert.equal(pickLivePiModel(haiku + "\n" + qwen), "inapse-local/qwen4-35b-a3b");
  assert.equal(pickLivePiModel(haiku), "anthropic/claude-haiku-4-5");
  assert.throws(() => pickLivePiModel("No models available"), /HERDR_CHAT_TEST_PI_MODEL/);
});

test("parseTokenCount handles K, M, and raw integer strings", () => {
  assert.equal(parseTokenCount("1.0M"), 1_000_000);
  assert.equal(parseTokenCount("200K"), 200_000);
  assert.equal(parseTokenCount("128k"), 128_000);
  assert.equal(parseTokenCount("131072"), 131_072);
  assert.equal(parseTokenCount("auto"), null);
});

test("parseListModelsOutput parses pi --list-models table and ignores headers/warnings", () => {
  const out = [
    "Warning: something harmless",
    "provider      model                  context  max-out  thinking  images",
    "inapse-local  qwen4-35b-a3b          1.0M     1.0M     yes       yes   ",
    "anthropic     claude-sonnet-4-5      200K     64K      yes       yes   ",
    "openai        gpt-4o-mini            128K     16K      no        no    ",
  ].join("\n");
  assert.deepEqual(parseListModelsOutput(out), [
    { provider: "inapse-local", id: "qwen4-35b-a3b", name: "qwen4-35b-a3b", contextWindow: 1_000_000, maxTokens: 1_000_000, reasoning: true, images: true },
    { provider: "anthropic", id: "claude-sonnet-4-5", name: "claude-sonnet-4-5", contextWindow: 200_000, maxTokens: 64_000, reasoning: true, images: true },
    { provider: "openai", id: "gpt-4o-mini", name: "gpt-4o-mini", contextWindow: 128_000, maxTokens: 16_000, reasoning: false, images: false },
  ]);
});

test("parseModelSpec & piStartingState read flags before user/project settings", () => {
  assert.deepEqual(parseModelSpec("inapse-local/qwen4-35b-a3b:high"), { provider: "inapse-local", modelId: "qwen4-35b-a3b", thinking: "high" });
  const d = mkdtempSync(join(tmpdir(), "pi-models-"));
  try {
    const agent = join(d, "agent");
    const cwd = join(d, "proj");
    mkdirSync(agent, { recursive: true });
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-sonnet-4-5", defaultThinkingLevel: "medium" }));
    writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ defaultThinkingLevel: "high" }));

    assert.deepEqual(piStartingState(["pi"], agent, cwd), { provider: "anthropic", modelId: "claude-sonnet-4-5", thinking: "high" });
    assert.deepEqual(piStartingState(["pi", "--model", "inapse-local/qwen4-35b-a3b:xhigh"], agent, cwd), { provider: "inapse-local", modelId: "qwen4-35b-a3b", thinking: "xhigh" });
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("piCommandAnswer distinguishes confirmations, errors, and unexpected model pickers", () => {
  assert.deepEqual(piCommandAnswer(["Model: qwen4-35b-a3b"]), { changed: true });
  assert.deepEqual(piCommandAnswer(["Thinking level: high"]), { changed: true });
  assert.deepEqual(
    piCommandAnswer(['Error: Unknown thinking level "bogus". Available levels: off, minimal, low, medium, high.']),
    { refused: 'Unknown thinking level "bogus". Available levels: off, minimal, low, medium, high.' },
  );
  assert.deepEqual(
    piCommandAnswer([
      "Only showing models from configured providers. Use /login to add providers.",
      "> bogus/nope",
      "No matching models",
      "Enter to select · Ctrl+S to set as default · Escape/Ctrl+C to cancel",
    ]),
    { refused: "No matching models", pickerOpened: true, notFound: true },
  );
  assert.deepEqual(piCommandAnswer(["Refreshing model catalogs…"]), { pending: true });
  assert.deepEqual(piCommandAnswer(["Reloading keybindings, extensions, skills, prompts, themes, and context files..."]), { pending: true });
  assert.deepEqual(
    piCommandAnswer(["Reloading keybindings, extensions, skills, prompts, themes, and context files...", "Reloaded keybindings, extensions, skills, prompts, themes, and context files"]),
    { changed: true },
  );
  assert.deepEqual(
    piCommandAnswer(["Reload failed: syntax error in extension"]),
    { refused: "syntax error in extension" },
  );
});
