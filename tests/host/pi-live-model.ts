import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import type { ChatClient } from "../../host/client.ts";
import { parseListModelsOutput } from "../../host/providers/pi/models.ts";

export function pickLivePiModel(catalog: string): string {
  const available = new Set(parseListModelsOutput(catalog).map(m => m.provider + "/" + m.id));
  for (const model of ["inapse-local/qwen4-35b-a3b", "anthropic/claude-haiku-4-5"]) {
    if (available.has(model)) return model;
  }
  throw new Error("Set HERDR_CHAT_TEST_PI_MODEL to a provider/model listed by pi --list-models.");
}

function discoverModel(cwd: string): string {
  // Inapse registers its local models via an extension. Use the same CLI and
  // working directory as the session, keeping that extension enabled.
  const result = spawnSync(process.env.PI_BIN ?? "pi", ["--list-models"], { cwd, encoding: "utf8", timeout: 15000 });
  if (result.status !== 0) throw new Error("Pi could not list its models. Check PI_BIN or set HERDR_CHAT_TEST_PI_MODEL.");
  return pickLivePiModel(result.stdout);
}

/** Pin every leg of a live Pi test to the same provider, including after resume or fork. */
export function livePiModel(dir: string) {
  const spec = process.env.HERDR_CHAT_TEST_PI_MODEL?.trim() || discoverModel(join(dir, "cwd"));
  const slash = spec.indexOf("/");
  assert.ok(slash > 0 && slash < spec.length - 1, "HERDR_CHAT_TEST_PI_MODEL must be provider/model-id");
  return {
    args: ["--model", spec, "--thinking", "low", "--session-dir", join(dir, "sessions")],
    check(c: ChatClient) {
      assert.equal(c.state.model?.provider, spec.slice(0, slash), "Pi selected the requested provider");
      assert.equal(c.state.model?.id, spec.slice(slash + 1), "Pi selected the requested model");
    },
  };
}
