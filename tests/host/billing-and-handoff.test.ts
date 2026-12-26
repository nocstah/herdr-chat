import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  hasSavedApiKey,
  parseAgySettingsProvider,
  resolveAntigravityBilling,
  resolveClaudeBilling,
  resolveCodexBilling,
  resolvePiBilling,
  savedApiVendors,
} from "../../host/providers/billing.ts";
// @ts-expect-error plain JS module of the chat mod
import { buildHandoffBrief, formatProviderTab, prepareModelPicker } from "../../herdr-app/mods/chat/model-picker.js";

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "herdr-billing-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("billing classification across harnesses", () => {
  it("classifies Claude Code API helper, env keys, cloud backends, team API, and OAuth plan", () => {
    withTempDir((dir) => {
      // apiKeyHelper in settings.json -> API credits
      const cApi = join(dir, "claude-api");
      mkdirSync(cApi, { recursive: true });
      writeFileSync(join(cApi, "settings.json"), JSON.stringify({ apiKeyHelper: "/bin/cat '/tmp/k'" }));
      assert.deepEqual(resolveClaudeBilling({ configDir: cApi, env: {}, homeDir: dir }), {
        kind: "api",
        label: "Anthropic · API credits",
        provider: "anthropic",
      });

      // Team API baseUrl + apiKeyHelper -> Team · API
      const cTeam = join(dir, "claude-team");
      mkdirSync(cTeam, { recursive: true });
      writeFileSync(join(cTeam, "settings.json"), JSON.stringify({
        apiKeyHelper: "/bin/cat '/tmp/t'",
        env: { ANTHROPIC_BASE_URL: "https://host.tailnet.ts.net:11439" },
      }));
      assert.deepEqual(resolveClaudeBilling({ configDir: cTeam, env: {}, homeDir: dir }), {
        kind: "team",
        label: "Team · API",
        provider: "team-anthropic",
      });

      // Cloud providers
      assert.equal(resolveClaudeBilling({ configDir: null, env: { CLAUDE_CODE_USE_BEDROCK: "1" }, homeDir: dir }).label, "Bedrock · API");
      assert.equal(resolveClaudeBilling({ configDir: null, env: { CLAUDE_CODE_USE_VERTEX: "1" }, homeDir: dir }).label, "Vertex AI · API");
      assert.equal(resolveClaudeBilling({ configDir: null, env: { CLAUDE_CODE_USE_FOUNDRY: "1" }, homeDir: dir }).label, "Foundry · API");

      // OAuth plan name from .claude.json
      const cOauth = join(dir, "claude-oauth");
      mkdirSync(cOauth, { recursive: true });
      writeFileSync(join(cOauth, ".claude.json"), JSON.stringify({ oauthAccount: { planDisplayName: "Claude Max" } }));
      assert.deepEqual(resolveClaudeBilling({ configDir: cOauth, env: {}, homeDir: dir }), {
        kind: "oauth",
        label: "Claude Max · OAuth",
        provider: "anthropic",
      });
    });
  });

  it("classifies Codex apikey auth_mode, chatgpt OAuth, team provider, and env fallback", () => {
    withTempDir((dir) => {
      const apiHome = join(dir, "codex-api");
      mkdirSync(apiHome, { recursive: true });
      writeFileSync(join(apiHome, "auth.json"), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "unused-in-test" }));
      assert.deepEqual(resolveCodexBilling({ codexHome: apiHome, env: {} }), {
        kind: "api",
        label: "OpenAI · API credits",
        provider: "openai",
      });

      const oauthHome = join(dir, "codex-oauth");
      mkdirSync(oauthHome, { recursive: true });
      writeFileSync(join(oauthHome, "auth.json"), JSON.stringify({ auth_mode: "chatgpt" }));
      assert.deepEqual(resolveCodexBilling({ codexHome: oauthHome, env: {} }), {
        kind: "oauth",
        label: "ChatGPT · OAuth",
        provider: "openai",
      });

      const teamHome = join(dir, "codex-team");
      mkdirSync(teamHome, { recursive: true });
      writeFileSync(join(teamHome, "config.toml"), 'model = "gpt-5.4"\nmodel_provider = "inapse_team"\n');
      assert.equal(resolveCodexBilling({ codexHome: teamHome, env: {} }).kind, "team");

      assert.equal(resolveCodexBilling({ codexHome: null, env: { OPENAI_API_KEY: "1" } }).kind, "api");
    });
  });

  it("classifies Antigravity inline --settings, settings file, banner text, and OAuth", () => {
    withTempDir((dir) => {
      const inline = parseAgySettingsProvider(["agy", "--no-server", "--settings", '{"modelProvider":"gemini"}']);
      assert.equal(inline.modelProvider, "gemini");

      const settingsFile = join(dir, "agy-settings.json");
      writeFileSync(settingsFile, JSON.stringify({ modelProvider: "gemini" }));
      assert.deepEqual(
        resolveAntigravityBilling({ argv: ["agy", "--settings", settingsFile], dataDir: dir, env: {} }),
        { kind: "api", label: "Google · API credits", provider: "google" },
      );

      assert.deepEqual(
        resolveAntigravityBilling({ argv: ["agy"], dataDir: dir, env: {}, bannerText: "Signed in with Gemini API key" }),
        { kind: "api", label: "Google · API credits", provider: "google" },
      );

      assert.deepEqual(
        resolveAntigravityBilling({ argv: ["agy"], dataDir: dir, env: {} }),
        { kind: "oauth", label: "Antigravity · OAuth", provider: "google" },
      );
    });
  });

  it("classifies Pi providers (api-*, team-*, inapse-local, oauth auth.json)", () => {
    withTempDir((dir) => {
      writeFileSync(join(dir, "auth.json"), JSON.stringify({ "google-gemini-cli": { type: "oauth" }, anthropic: { type: "api_key" } }));
      assert.equal(resolvePiBilling({ provider: "api-anthropic", agentDir: dir, env: {} })?.kind, "api");
      assert.equal(resolvePiBilling({ provider: "team-openai", agentDir: dir, env: {} })?.kind, "team");
      assert.equal(resolvePiBilling({ provider: "inapse-local", agentDir: dir, env: {} })?.kind, "local");
      assert.equal(resolvePiBilling({ provider: "google-gemini-cli", agentDir: dir, env: {} })?.kind, "oauth");
      assert.equal(resolvePiBilling({ provider: "anthropic", agentDir: dir, env: {} })?.kind, "api");
    });
  });

  it("detects saved API keys by existence without reading key bytes", () => {
    withTempDir((dir) => {
      mkdirSync(join(dir, "api-chat"), { recursive: true });
      writeFileSync(join(dir, "api-chat", "anthropic.key"), "not-read", { mode: 0o600 });
      writeFileSync(join(dir, "api-chat", "gemini.key"), "not-read", { mode: 0o600 });
      assert.equal(hasSavedApiKey("anthropic", dir), true);
      assert.equal(hasSavedApiKey("openai", dir), false);
      assert.deepEqual(savedApiVendors(dir), ["anthropic", "gemini"]);
    });
  });
});

describe("model picker billing tabs and handoff brief", () => {
  it("formats provider tabs and tags live API vs cross-billing handoff models", () => {
    assert.equal(formatProviderTab("anthropic-api"), "Anthropic · API");
    assert.equal(formatProviderTab("google-oauth"), "Antigravity · Subscription");
    assert.equal(formatProviderTab("api-gemini"), "Google · API");

    const { tabs, rows } = prepareModelPicker([
      { provider: "anthropic", id: "claude-opus-5-6", name: "Opus 5.6", reasoning: true, enabled: true, billing: "oauth" },
      {
        provider: "anthropic-api",
        id: "claude-sonnet-5-6",
        name: "Claude Sonnet 5.6",
        reasoning: true,
        enabled: true,
        billing: "api",
        handoff: { harness: "claude", targetBilling: "api", apiVendor: "anthropic", modelId: "claude-sonnet-5-6" },
      },
      { provider: "google", id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true, enabled: true, billing: "api" },
    ], { current: { provider: "anthropic", id: "claude-opus-5-6" } });

    assert.ok(tabs.some((t: { label: string }) => t.label === "Anthropic · API"));
    const allRows = rows(null);
    const handoffRow = allRows.find((r: { m: { provider: string } }) => r.m.provider === "anthropic-api");
    assert.equal(handoffRow?.badge, "$ API · New tab");
    assert.ok(handoffRow?.detail.includes("opens isolated API tab"));

    const liveApiRow = allRows.find((r: { m: { provider: string } }) => r.m.provider === "google");
    assert.equal(liveApiRow?.badge, "$ API");
  });

  it("builds a bounded handoff brief from recent user and assistant turns", () => {
    const brief = buildHandoffBrief([
      { kind: "user", text: "Fix the billing chip in chrome.js" },
      { kind: "assistant", text: "Added chip-billing and generalized billing state." },
    ], { providerName: "Claude Code", modelName: "Opus 5.6", cwd: "/tmp/proj" });
    assert.ok(brief.includes("# Session Handoff"));
    assert.ok(brief.includes("Claude Code (Opus 5.6)"));
    assert.ok(brief.includes("Fix the billing chip in chrome.js"));
    assert.ok(brief.includes("Added chip-billing"));
  });
});
