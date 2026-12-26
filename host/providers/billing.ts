// Shared non-secret billing classification and saved Inapse API-chat model catalog
// for Herdr Chat providers (Claude Code, Codex, Antigravity, Pi, and Oh My Pi).
//
// Security invariant: NEVER reads API keys, OAuth tokens, refresh tokens, account
// emails, or credentials — only checks non-secret metadata fields (`auth_mode`,
// `planDisplayName`, `modelProvider`, `apiKeyHelper` presence, boolean env presence,
// and `existsSync` on 0600 key files).
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type BillingKind = "oauth" | "api" | "local" | "team" | "unknown";

export interface BillingInfo {
  kind: BillingKind;
  label: string;
  provider?: string;
}

export type ApiVendor = "anthropic" | "openai" | "gemini";

export interface ModelHandoffTarget {
  /** Target harness id (`claude` | `codex` | `antigravity` | `pi`). */
  harness: "claude" | "codex" | "antigravity" | "pi";
  /** Billing mode the handoff switches into (`api` or `oauth`). */
  targetBilling: "api" | "oauth";
  /** API vendor key when `targetBilling === "api"`. */
  apiVendor?: ApiVendor;
  /** Target model id to launch with (empty string = default subscription model). */
  modelId: string;
}

export interface ApiCatalogEntry {
  vendor: ApiVendor;
  id: string;
  name: string;
  reasoning: boolean;
}

export const API_CATALOG_BY_VENDOR: Record<ApiVendor, readonly ApiCatalogEntry[]> = {
  anthropic: [
    { vendor: "anthropic", id: "claude-opus-5-6", name: "Claude Opus 5.6", reasoning: true },
    { vendor: "anthropic", id: "claude-sonnet-5-6", name: "Claude Sonnet 5.6", reasoning: true },
    { vendor: "anthropic", id: "claude-haiku-5-5", name: "Claude Haiku 5.5", reasoning: true },
    { vendor: "anthropic", id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", reasoning: true },
  ],
  openai: [
    { vendor: "openai", id: "gpt-6.3-astra", name: "GPT-6.3 Astra", reasoning: true },
    { vendor: "openai", id: "gpt-5.4", name: "GPT-5.4", reasoning: true },
    { vendor: "openai", id: "gpt-5.4-mini", name: "GPT-5.4 Mini", reasoning: true },
    { vendor: "openai", id: "gpt-5-mini", name: "GPT-5 Mini", reasoning: true },
  ],
  gemini: [
    { vendor: "gemini", id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true },
    { vendor: "gemini", id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", reasoning: true },
    { vendor: "gemini", id: "gemini-4-carbon", name: "Gemini 4 Carbon", reasoning: true },
    { vendor: "gemini", id: "gemini-4-argon", name: "Gemini 4 Argon", reasoning: true },
    { vendor: "gemini", id: "gemini-3.8-flash", name: "Gemini 3.8 Flash", reasoning: true },
    { vendor: "gemini", id: "gemini-3.1-flash-lite", name: "Gemini 3.1 Flash-Lite", reasoning: false },
  ],
};

const PI_VENDOR_DISPLAY: Record<string, string> = {
  anthropic: "Anthropic",
  "api-anthropic": "Anthropic",
  openai: "OpenAI",
  "api-openai": "OpenAI",
  "openai-codex": "OpenAI Codex",
  google: "Google",
  "api-gemini": "Google",
  gemini: "Google",
  "google-ai-ultra": "Google AI Ultra",
  "google-gemini-cli": "Google",
  "github-copilot": "Copilot",
  openrouter: "OpenRouter",
  xai: "xAI",
  deepseek: "DeepSeek",
  mistral: "Mistral",
  groq: "Groq",
  cerebras: "Cerebras",
};

const API_ENV_BY_PROVIDER: Record<string, readonly string[]> = {
  anthropic: ["ANTHROPIC_API_KEY"],
  openai: ["OPENAI_API_KEY"],
  google: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  gemini: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  openrouter: ["OPENROUTER_API_KEY"],
  xai: ["XAI_API_KEY"],
  deepseek: ["DEEPSEEK_API_KEY"],
  mistral: ["MISTRAL_API_KEY"],
  groq: ["GROQ_API_KEY"],
  cerebras: ["CEREBRAS_API_KEY"],
};

function readJsonObj(path: string, maxBytes = 256 * 1024): Record<string, unknown> | null {
  try {
    const raw = readFileSync(path, "utf8");
    if (raw.length > maxBytes) return null;
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function truthyEnv(env: Record<string, string | null | undefined>, key: string): boolean {
  const v = env[key]?.trim().toLowerCase();
  return Boolean(v && v !== "0" && v !== "false" && v !== "no" && v !== "off");
}

function nonEmptyEnv(env: Record<string, string | null | undefined>, key: string): boolean {
  return Boolean(env[key]?.trim());
}

/** Resolves candidate OmaRelay state directories (`$OMARELAY_STATE_DIR`, `~/.local/state/omarelay/ovis`, `~/.local/state/omarelay`). */
export function omarelayStateDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const explicit = env.OMARELAY_STATE_DIR?.trim();
  if (explicit) return [explicit];
  const base = env.XDG_STATE_HOME?.trim()
    ? join(env.XDG_STATE_HOME.trim(), "omarelay")
    : join(env.HOME?.trim() || homedir(), ".local", "state", "omarelay");
  return [join(base, "ovis"), base];
}

/**
 * Checks whether a saved `0600` project API key exists for `vendor` in OmaRelay's
 * `api-chat` store (stat/existence check only; never reads key bytes).
 */
export function hasSavedApiKey(vendor: ApiVendor, stateDir?: string): boolean {
  const dirs = stateDir ? [stateDir] : omarelayStateDirs();
  for (const dir of dirs) {
    try {
      if (existsSync(join(dir, "api-chat", `${vendor}.key`))) return true;
    } catch {}
  }
  return false;
}

/** Lists all API vendors that currently have a saved `0600` project API key on this PC. */
export function savedApiVendors(stateDir?: string): ApiVendor[] {
  const out: ApiVendor[] = [];
  for (const v of ["anthropic", "openai", "gemini"] as const) {
    if (hasSavedApiKey(v, stateDir)) out.push(v);
  }
  return out;
}

/**
 * Parses `agy`'s `--settings <json-or-file>` flag from `argv` and returns its
 * `modelProvider` string (e.g. `"gemini"`), or null when unset.
 */
export function parseAgySettingsProvider(argv: readonly string[]): { modelProvider: string | null; rawArg: string | null } {
  let rawArg: string | null = null;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--settings" && argv[i + 1]) {
      rawArg = argv[i + 1]!;
      i++;
    } else if (a.startsWith("--settings=")) {
      rawArg = a.slice("--settings=".length);
    }
  }
  if (!rawArg) return { modelProvider: null, rawArg: null };
  const trimmed = rawArg.trim();
  let obj: Record<string, unknown> | null = null;
  if (trimmed.startsWith("{")) {
    try {
      const p: unknown = JSON.parse(trimmed);
      if (p && typeof p === "object" && !Array.isArray(p)) obj = p as Record<string, unknown>;
    } catch {}
  } else {
    obj = readJsonObj(trimmed);
  }
  const mp = typeof obj?.modelProvider === "string" && obj.modelProvider.trim()
    ? obj.modelProvider.trim().toLowerCase()
    : null;
  return { modelProvider: mp, rawArg };
}

/** Classifies billing for a Claude Code TUI session using non-secret env & settings metadata. */
export function resolveClaudeBilling(opts: {
  configDir: string | null;
  env: Record<string, string | null | undefined>;
  homeDir?: string;
}): BillingInfo {
  const { configDir, env } = opts;
  if (truthyEnv(env, "CLAUDE_CODE_USE_BEDROCK")) {
    return { kind: "api", label: "Bedrock · API", provider: "bedrock" };
  }
  if (truthyEnv(env, "CLAUDE_CODE_USE_VERTEX")) {
    return { kind: "api", label: "Vertex AI · API", provider: "vertex" };
  }
  if (truthyEnv(env, "CLAUDE_CODE_USE_FOUNDRY")) {
    return { kind: "api", label: "Foundry · API", provider: "foundry" };
  }
  const settings = configDir ? readJsonObj(join(configDir, "settings.json")) : null;
  const hasApiKeyHelper = typeof settings?.apiKeyHelper === "string" && settings.apiKeyHelper.trim().length > 0;
  const settingsEnv = settings?.env && typeof settings.env === "object" && !Array.isArray(settings.env)
    ? settings.env as Record<string, unknown>
    : null;
  const hasTeamBaseUrl = typeof settingsEnv?.ANTHROPIC_BASE_URL === "string"
    && /\.ts\.net\b/i.test(settingsEnv.ANTHROPIC_BASE_URL);
  if (hasTeamBaseUrl && hasApiKeyHelper) {
    return { kind: "team", label: "Team · API", provider: "team-anthropic" };
  }
  if (hasApiKeyHelper || nonEmptyEnv(env, "ANTHROPIC_API_KEY") || nonEmptyEnv(env, "ANTHROPIC_AUTH_TOKEN")) {
    return { kind: "api", label: "Anthropic · API credits", provider: "anthropic" };
  }

  // OAuth plan name from non-secret account record (never reads tokens).
  const home = opts.homeDir || env.HOME || homedir();
  const accountPaths = [
    ...(configDir ? [join(configDir, ".claude.json")] : []),
    join(home, ".claude.json"),
  ];
  for (const p of accountPaths) {
    const rec = readJsonObj(p);
    const acct = rec?.oauthAccount && typeof rec.oauthAccount === "object" && !Array.isArray(rec.oauthAccount)
      ? rec.oauthAccount as Record<string, unknown>
      : null;
    if (!acct) continue;
    const planRaw = typeof acct.planDisplayName === "string" ? acct.planDisplayName.trim() : "";
    if (planRaw) {
      const clean = planRaw.replace(/^claude\s+/i, "").trim();
      return { kind: "oauth", label: clean ? `Claude ${clean} · OAuth` : "Claude · OAuth", provider: "anthropic" };
    }
    const org = typeof acct.organizationType === "string" ? /^claude_([a-z]{2,20})$/i.exec(acct.organizationType)?.[1] : null;
    if (org) {
      const cap = org.charAt(0).toUpperCase() + org.slice(1).toLowerCase();
      return { kind: "oauth", label: `Claude ${cap} · OAuth`, provider: "anthropic" };
    }
  }
  return { kind: "oauth", label: "Claude · OAuth", provider: "anthropic" };
}

/** Classifies billing for a Codex TUI session using non-secret `auth_mode`, `config.toml`, and env presence. */
export function resolveCodexBilling(opts: {
  codexHome: string | null;
  env: Record<string, string | null | undefined>;
}): BillingInfo {
  const { codexHome, env } = opts;
  if (codexHome) {
    // Check config.toml top-level `model_provider` for local / team / custom endpoints.
    try {
      const toml = readFileSync(join(codexHome, "config.toml"), "utf8");
      let topProvider: string | null = null;
      for (const line of toml.split("\n")) {
        const l = line.trim();
        if (l.startsWith("[")) break;
        const m = /^model_provider\s*=\s*"([^"]*)"/.exec(l);
        if (m) {
          topProvider = m[1]!.trim();
          break;
        }
      }
      if (topProvider) {
        const low = topProvider.toLowerCase();
        if (low.includes("team")) return { kind: "team", label: "Team · API", provider: topProvider };
        if (low === "ollama" || low === "lmstudio" || low.includes("local")) {
          return { kind: "local", label: `${topProvider} · Local`, provider: topProvider };
        }
      }
    } catch {}

    // Inspect ONLY `auth_mode` in auth.json (never inspect token or key values).
    const auth = readJsonObj(join(codexHome, "auth.json"));
    const mode = typeof auth?.auth_mode === "string" ? auth.auth_mode.trim().toLowerCase() : "";
    if (mode === "apikey" || mode === "api_key" || mode === "api") {
      return { kind: "api", label: "OpenAI · API credits", provider: "openai" };
    }
    if (mode.includes("chatgpt") || mode.includes("oauth")) {
      return { kind: "oauth", label: "ChatGPT · OAuth", provider: "openai" };
    }
  }

  if (nonEmptyEnv(env, "OPENAI_API_KEY") || nonEmptyEnv(env, "CODEX_API_KEY")) {
    return { kind: "api", label: "OpenAI · API credits", provider: "openai" };
  }
  return { kind: "oauth", label: "ChatGPT · OAuth", provider: "openai" };
}

/** Classifies billing for an Antigravity (`agy`) TUI session using `--settings`, `settings.json`, banner, and env. */
export function resolveAntigravityBilling(opts: {
  argv: readonly string[];
  dataDir: string | null;
  env: Record<string, string | null | undefined>;
  bannerText?: string | null;
}): BillingInfo {
  const { argv, dataDir, env, bannerText } = opts;
  if (truthyEnv(env, "GOOGLE_GENAI_USE_VERTEXAI")) {
    return { kind: "api", label: "Vertex AI · API", provider: "google-vertex" };
  }
  if (truthyEnv(env, "AGY_ADC_AUTH")) {
    return { kind: "api", label: "Google ADC · API", provider: "google" };
  }
  const fromArgv = parseAgySettingsProvider(argv).modelProvider;
  const fromFile = (() => {
    if (!dataDir) return null;
    const s = readJsonObj(join(dataDir, "settings.json"));
    return typeof s?.modelProvider === "string" && s.modelProvider.trim()
      ? s.modelProvider.trim().toLowerCase()
      : null;
  })();
  const effective = fromArgv ?? fromFile;
  if (effective === "gemini" || (bannerText && /\bGemini API key\b/i.test(bannerText))) {
    return { kind: "api", label: "Google · API credits", provider: "google" };
  }
  return { kind: "oauth", label: "Antigravity · OAuth", provider: "google" };
}

/** Classifies billing for a Pi session (both terminal and RPC modes). */
export function resolvePiBilling(opts: {
  provider: string | null;
  agentDir: string | null;
  env: Record<string, string | null | undefined>;
}): BillingInfo | null {
  const raw = (opts.provider ?? "").trim().toLowerCase();
  if (!raw) return null;

  const display = PI_VENDOR_DISPLAY[raw]
    ?? raw.replace(/^api-/, "").replace(/^team-/, "").replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

  if (raw.startsWith("team-")) {
    return { kind: "team", label: `Team · ${display} API`, provider: raw };
  }
  if (raw === "inapse-local" || raw.startsWith("inapse-local-") || raw === "ollama" || raw === "lmstudio" || raw === "llama.cpp") {
    return { kind: "local", label: "Local", provider: raw };
  }
  if (raw.startsWith("api-")) {
    return { kind: "api", label: `${display} · API credits`, provider: raw };
  }

  // Inspect only non-secret credential `type` in Pi's auth.json (never tokens/keys).
  if (opts.agentDir) {
    const auth = readJsonObj(join(opts.agentDir, "auth.json"));
    const entry = auth?.[raw];
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      const kind = typeof (entry as Record<string, unknown>).type === "string"
        ? String((entry as Record<string, unknown>).type).toLowerCase()
        : "";
      if (kind === "oauth") return { kind: "oauth", label: `${display} · OAuth`, provider: raw };
      if (kind.includes("api")) return { kind: "api", label: `${display} · API credits`, provider: raw };
    }
    const models = readJsonObj(join(opts.agentDir, "models.json"));
    const providers = models?.providers && typeof models.providers === "object" && !Array.isArray(models.providers)
      ? models.providers as Record<string, unknown>
      : null;
    const pObj = providers?.[raw];
    if (pObj && typeof pObj === "object" && !Array.isArray(pObj)) {
      const base = typeof (pObj as Record<string, unknown>).baseUrl === "string"
        ? String((pObj as Record<string, unknown>).baseUrl)
        : "";
      if (/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\b/i.test(base)) {
        return { kind: "local", label: `${display} · Local`, provider: raw };
      }
      if (typeof (pObj as Record<string, unknown>).apiKey === "string") {
        return { kind: "api", label: `${display} · API credits`, provider: raw };
      }
    }
  }

  const envs = API_ENV_BY_PROVIDER[raw];
  if (envs?.some((k) => nonEmptyEnv(opts.env, k))) {
    return { kind: "api", label: `${display} · API credits`, provider: raw };
  }
  if (raw.includes("codex") || raw.includes("copilot") || raw.includes("ultra") || raw.includes("gemini-cli")) {
    return { kind: "oauth", label: `${display} · OAuth`, provider: raw };
  }
  return { kind: "unknown", label: display, provider: raw };
}
