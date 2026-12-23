import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import {
  isLoopbackBaseUrl,
  loopbackModelsUrl,
  parseLoadedModelIds,
  probeLocalModelAvailability,
  readLocalModelCatalog,
} from "../../host/providers/pi/models.ts";
// @ts-expect-error plain JS module of the chat mod
import { classifyModel, isLocalOrSharedProvider, isLoopbackUrl, parseOpenAiModelsPayload, prepareModelPicker } from "../../herdr-app/mods/chat/model-picker.js";
import { startHost, idle } from "./harness.ts";

async function startFakeLocalServer(modelIds: string[]) {
  const srv = createServer((req, res) => {
    if (req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: modelIds.map((id) => ({ id, object: "model" })) }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const port = (srv.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}

test("loopback URL validation rejects remote hosts, HTTPS, and credentials", () => {
  assert.equal(isLoopbackBaseUrl("http://127.0.0.1:11438/v1"), true);
  assert.equal(isLoopbackBaseUrl("http://localhost:11434/v1"), true);
  assert.equal(isLoopbackBaseUrl("http://[::1]:11438/v1"), true);
  assert.equal(isLoopbackBaseUrl("https://127.0.0.1:11438/v1"), false);
  assert.equal(isLoopbackBaseUrl("https://api.openai.com/v1"), false);
  assert.equal(isLoopbackBaseUrl("http://user:pass@127.0.0.1:11438/v1"), false);
  assert.equal(isLoopbackUrl("http://127.0.0.1:11438/v1"), true);
  assert.equal(isLoopbackUrl("https://example.ts.net/ai/v1"), false);
  assert.equal(loopbackModelsUrl("http://127.0.0.1:11438/v1/"), "http://127.0.0.1:11438/v1/models");
  assert.equal(loopbackModelsUrl("http://127.0.0.1:11434"), "http://127.0.0.1:11434/v1/models");
});

test("probeLocalModelAvailability detects live loaded vs unloaded loopback models and skips remote URLs", async () => {
  const srv = await startFakeLocalServer(["glimmer_1_5"]);
  const d = mkdtempSync(join(tmpdir(), "pi-avail-"));
  try {
    writeFileSync(join(d, "inapse-local-models.json"), JSON.stringify({
      version: 1,
      providers: {
        "inapse-local": [
          { id: "glimmer_1_5", name: "Muse Glimmer 1.5 (Normal · Muse Inference)", baseUrl: srv.baseUrl },
          { id: "muse-glimmer-1.5-30b", name: "Muse Glimmer 1.5 (Normal · vLLM)", baseUrl: srv.baseUrl },
        ],
      },
      localModels: [
        ["inapse-local", "glimmer_1_5", srv.baseUrl],
        ["inapse-local", "muse-glimmer-1.5-30b", srv.baseUrl],
      ],
    }));

    const cat = readLocalModelCatalog(d);
    assert.equal(cat.get("inapse-local/glimmer_1_5")?.name, "Muse Glimmer 1.5 (Normal · Muse Inference)");

    const { availability } = await probeLocalModelAvailability([
      { provider: "google", id: "gemini-2.5-flash", baseUrl: "https://generativelanguage.googleapis.com/v1beta" },
      { provider: "inapse-local", id: "glimmer_1_5" },
      { provider: "inapse-local", id: "muse-glimmer-1.5-30b" },
      { provider: "inapse-local", id: "offline-model", baseUrl: "http://127.0.0.1:1/v1" },
    ], { agentDirPath: d, timeoutMs: 300 });

    assert.equal(availability.has("google/gemini-2.5-flash"), false, "remote providers are never probed");
    assert.equal(availability.get("inapse-local/glimmer_1_5"), true, "loaded model is available");
    assert.equal(availability.get("inapse-local/muse-glimmer-1.5-30b"), false, "unloaded sibling is unavailable");
    assert.equal(availability.get("inapse-local/offline-model"), false, "unreachable loopback is unavailable");
    assert.deepEqual([...parseLoadedModelIds({ data: [{ id: "a" }] })], ["a"]);
    assert.deepEqual([...parseOpenAiModelsPayload('{"data":[{"id":"glimmer_1_5"}]}')], ["glimmer_1_5"]);
  } finally {
    await srv.close();
    rmSync(d, { recursive: true, force: true });
  }
});

test("PiAdapter.listModels marks models enabled when enabledModels is unset and reports live loopback availability", async () => {
  const srv = await startFakeLocalServer(["glimmer_1_5"]);
  const agentDir = mkdtempSync(join(tmpdir(), "pich-models-unset-"));
  mkdirSync(agentDir, { recursive: true });
  // No `enabledModels` key in settings.json — the default Pi setup.
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "inapse-local", defaultModel: "glimmer_1_5" }));
  const scenario = {
    models: [
      { provider: "google", id: "gemini-2.5-flash", name: "Gemini 2.5 Flash", reasoning: true, contextWindow: 1000000, baseUrl: "https://generativelanguage.googleapis.com/v1beta" },
      { provider: "inapse-local", id: "muse-glimmer-1.5-30b", name: "Muse Glimmer 1.5 (Normal · vLLM)", reasoning: true, contextWindow: 1048576, baseUrl: srv.baseUrl },
      { provider: "inapse-local", id: "glimmer_1_5", name: "Muse Glimmer 1.5 (Normal · Muse Inference)", reasoning: true, contextWindow: 65536, baseUrl: srv.baseUrl },
    ],
  };
  const h = await startHost({ name: "pi-models-unset", speed: 4, scenario, env: { PI_CODING_AGENT_DIR: agentDir } });
  try {
    await h.client.waitFor(idle, 10_000);
    const { models } = await h.client.req("models");
    const byKey = new Map<string, any>(models.map((m: any) => [`${m.provider}/${m.id}`, m]));
    assert.equal(byKey.get("google/gemini-2.5-flash")?.enabled, true, "unset enabledModels must not mark every model disabled");
    assert.equal(byKey.get("google/gemini-2.5-flash")?.available, undefined);
    assert.equal(byKey.get("inapse-local/glimmer_1_5")?.enabled, true);
    assert.equal(byKey.get("inapse-local/glimmer_1_5")?.available, true, "live loaded loopback model is available");
    assert.equal(byKey.get("inapse-local/muse-glimmer-1.5-30b")?.enabled, true);
    assert.equal(byKey.get("inapse-local/muse-glimmer-1.5-30b")?.available, false, "unloaded loopback model is marked unavailable");
  } finally {
    await h.stop();
    await srv.close();
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("prepareModelPicker sorts available Jarvis models to the top, highlights them, orders tabs, and preserves full names", () => {
  const models = [
    { provider: "google", id: "deep-research-max", name: "Deep Research Max Preview", reasoning: true, enabled: true },
    { provider: "google", id: "gemini-2.5-flash", name: "Gemini 2.5 Flash", reasoning: true, enabled: true },
    { provider: "inapse-local", id: "muse-glimmer-1.5-30b", name: "Muse Glimmer 1.5 (Normal · vLLM)", reasoning: true, enabled: true, available: false },
    { provider: "inapse-local", id: "muse-glimmer-1.5-30b-uncensored", name: "Muse Glimmer 1.5 (Abliterated · vLLM)", reasoning: true, enabled: true, available: false },
    { provider: "inapse-local", id: "glimmer_1_5", name: "Muse Glimmer 1.5 (Normal · Muse Inference) (Active)", reasoning: true, enabled: true, available: true },
    { provider: "anthropic", id: "claude-sonnet-5", name: "Claude Sonnet 5", reasoning: true, enabled: false },
  ];

  assert.equal(isLocalOrSharedProvider("inapse-local"), true);
  assert.equal(isLocalOrSharedProvider("inapse-local-friend"), true);
  assert.equal(isLocalOrSharedProvider("google"), false);

  const jarvis = prepareModelPicker(models, {
    current: { provider: "inapse-local", id: "glimmer_1_5" },
    isJarvis: true,
  });

  // Tabs put Inapse Local before Google (after All) because Inapse Local has the available model.
  assert.deepEqual(jarvis.tabs.map((t: any) => t.label), ["All", "Inapse Local", "Google", "Anthropic"]);

  const all = jarvis.rows(null);
  assert.equal(all[0]!.value, "inapse-local/glimmer_1_5", "live available model is sorted to the very top");
  assert.equal(all[0]!.label, "Muse Glimmer 1.5 (Normal · Muse Inference) (Active)", "full model description preserved");
  assert.equal(all[0]!.tone, "available", "available model is highlighted");
  assert.equal(all[0]!.badge, "Available");
  assert.equal(all[0]!.twoLine, true);
  assert.equal(all[0]!.current, true);
  assert.equal(all[0]!.detail, "inapse-local/glimmer_1_5");

  // Unloaded local models come next (dimmed, clearly marked not loaded), preserving full suffixes.
  assert.equal(all[1]!.value, "inapse-local/muse-glimmer-1.5-30b");
  assert.equal(all[1]!.label, "Muse Glimmer 1.5 (Normal · vLLM)");
  assert.equal(all[1]!.tone, "muted");
  assert.match(all[1]!.detail, /not loaded/);
  assert.equal(all[2]!.value, "inapse-local/muse-glimmer-1.5-30b-uncensored");
  assert.equal(all[2]!.label, "Muse Glimmer 1.5 (Abliterated · vLLM)");
  assert.equal(all[2]!.tone, "muted");

  // Cloud models sort below local models in Jarvis, and disabled models sit at the bottom.
  assert.equal(all[3]!.value, "google/deep-research-max");
  assert.equal(all[3]!.tone, "muted");
  assert.match(all[3]!.detail, /not for Jarvis/);
  assert.equal(all.at(-1)!.value, "anthropic/claude-sonnet-5");
  assert.equal(all.at(-1)!.tone, "muted");
  assert.match(all.at(-1)!.detail, /not enabled/);
});

test("prepareModelPicker handles non-Jarvis chats cleanly (highlights live local + avoids noise when all models are enabled)", () => {
  const uniform = [
    { provider: "openai", id: "gpt-6", name: "GPT-6", reasoning: true, enabled: true },
    { provider: "openai", id: "gpt-5.6-luna", name: "GPT-5.6 Luna", reasoning: true, enabled: true },
  ];
  const uniformPicker = prepareModelPicker(uniform, { isJarvis: false });
  assert.equal(uniformPicker.hasUnavailable, false);
  assert.equal(uniformPicker.rows(null).every((r: any) => r.tone === "normal" && !r.badge), true);

  const mixed = [
    { provider: "google", id: "gemini-2.5-flash", name: "Gemini 2.5 Flash", reasoning: true, enabled: true },
    { provider: "inapse-local", id: "qwen4", name: "Qwen4 Unloaded", reasoning: true, enabled: true, available: false },
    { provider: "inapse-local", id: "glimmer_1_5", name: "Muse Glimmer 1.5 (Normal · Muse Inference)", reasoning: true, enabled: true, available: true },
    { provider: "anthropic", id: "disabled", name: "Disabled", reasoning: false, enabled: false },
  ];
  const mixedPicker = prepareModelPicker(mixed, { isJarvis: false });
  const rows = mixedPicker.rows(null);
  assert.equal(rows[0]!.value, "inapse-local/glimmer_1_5", "loaded local model sorts first");
  assert.equal(rows[0]!.tone, "available");
  assert.equal(rows[1]!.value, "google/gemini-2.5-flash", "enabled cloud model sorts before unloaded/disabled");
  assert.equal(rows[1]!.tone, "available");
  assert.equal(rows[2]!.value, "inapse-local/qwen4");
  assert.equal(rows[2]!.tone, "muted");
  assert.equal(rows[3]!.value, "anthropic/disabled");
  assert.equal(rows[3]!.tone, "muted");
  assert.equal(classifyModel({ provider: "inapse-local-friend", id: "x", enabled: true }, { isJarvis: true }).tone, "available");
});
