// Oh My Pi (`omp`) model catalog, thinking levels, billing/auth classification, and slash commands.
//
// Primary catalog source: one-shot `omp --mode rpc --no-session --no-extensions --no-skills --no-rules`
// (`get_available_models` + `available_commands_update`), which returns the exact
// live model list (with per-model `thinking.efforts`, `contextWindow`, `input`, `cost`)
// and all 58 built-in slash commands.
//
// Billing/auth classification reads ONLY non-secret metadata (`provider`, `credential_type`,
// `disabled_cause`) from `~/.omp/agent/agent.db` (read-only) plus boolean presence of
// provider API-key env vars — never reading or logging tokens or credentials.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AgentCommand, AgentModel, ModelInfo } from "../types.ts";
import { isPlainObject } from "./bind.ts";

export const OMP_THINKING_LEVELS = ["auto", "off", "minimal", "low", "medium", "high", "xhigh", "max", "persistent"];

export interface OmpCatalogModel {
  provider: string;
  id: string;
  name: string;
  reasoning: boolean;
  contextWindow: number | null;
  input: string[];
  thinkingLevels: string[];
  persistent: boolean;
}

export interface OmpCatalog {
  models: OmpCatalogModel[];
  commands: AgentCommand[];
}

export interface OmpBillingInfo {
  kind: "oauth" | "api" | "local" | "unknown";
  label: string;
}

export interface OmpAuthRow {
  provider: string;
  credentialType: string;
  disabledCause: string | null;
}

export interface OmpUsageAllowance {
  provider: string;
  label: string;
  windowLabel: string;
  usedFraction: number;
  status: string;
  resetsAt: number | null;
}

const PROVIDER_DISPLAY: Record<string, string> = {
  google: "Google",
  "google-ai-ultra": "Google AI Ultra",
  "google-vertex": "Vertex AI",
  anthropic: "Anthropic",
  openai: "OpenAI",
  "openai-codex": "OpenAI Codex",
  "github-copilot": "Copilot",
  openrouter: "OpenRouter",
  xai: "xAI",
  deepseek: "DeepSeek",
  mistral: "Mistral",
  groq: "Groq",
  cerebras: "Cerebras",
  zai: "z.ai",
  bedrock: "Bedrock",
  azure: "Azure",
  ollama: "Ollama",
};

const API_KEY_ENVS: Record<string, readonly string[]> = {
  google: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  anthropic: ["ANTHROPIC_API_KEY", "ANTHROPIC_FOUNDRY_API_KEY"],
  openai: ["OPENAI_API_KEY"],
  openrouter: ["OPENROUTER_API_KEY"],
  xai: ["XAI_API_KEY"],
  deepseek: ["DEEPSEEK_API_KEY"],
  mistral: ["MISTRAL_API_KEY"],
  groq: ["GROQ_API_KEY"],
  cerebras: ["CEREBRAS_API_KEY"],
  zai: ["ZAI_API_KEY"],
  "azure-openai": ["AZURE_OPENAI_API_KEY"],
  azure: ["AZURE_OPENAI_API_KEY"],
  kilo: ["KILO_API_KEY"],
  minimax: ["MINIMAX_API_KEY"],
};

const OAUTH_ENVS: Record<string, readonly string[]> = {
  anthropic: ["ANTHROPIC_OAUTH_TOKEN"],
  "github-copilot": ["COPILOT_GITHUB_TOKEN"],
  cursor: ["CURSOR_ACCESS_TOKEN"],
};

const LOCAL_PROVIDERS: Record<string, true> = {
  ollama: true,
  lmstudio: true,
  "llama.cpp": true,
  llamacpp: true,
  "inapse-local": true,
  local: true,
};

/** Splits `"provider/id"` (as omp writes `model_change.model`) into `{ provider, id }`. */
export function parseOmpModelRef(raw: unknown, fallbackProvider = ""): { provider: string; id: string } | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const slash = trimmed.indexOf("/");
  if (slash > 0 && slash < trimmed.length - 1) {
    return { provider: trimmed.slice(0, slash), id: trimmed.slice(slash + 1) };
  }
  return { provider: fallbackProvider, id: trimmed };
}

/** Humanizes a raw model slug (e.g. `"gemini-4-neon"` -> `"Gemini 4 Neon"`) when catalog metadata isn't loaded yet. */
export function formatOmpModelName(id: string): string {
  if (!id || /\s/.test(id)) return id;
  return id
    .split("-")
    .map((part) => {
      if (!part) return part;
      const low = part.toLowerCase();
      if (low === "gpt") return "GPT";
      if (low === "o1" || low === "o3" || low === "o4") return low;
      if (/^\d/.test(part)) return part;
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(" ");
}

/** Looks up a model in the catalog by `(provider, id)`, then by `id`, then by display name (case-insensitive). */
export function findCatalogModel(
  catalog: readonly OmpCatalogModel[],
  provider: string | null,
  idOrName: string | null,
): OmpCatalogModel | null {
  if (!idOrName || !catalog.length) return null;
  const needle = idOrName.trim();
  const low = needle.toLowerCase();
  if (provider) {
    const exact = catalog.find((m) => m.provider === provider && (m.id === needle || m.id.toLowerCase() === low));
    if (exact) return exact;
    const byNameProv = catalog.find((m) => m.provider === provider && m.name.toLowerCase() === low);
    if (byNameProv) return byNameProv;
  }
  return catalog.find((m) => m.id === needle || m.id.toLowerCase() === low)
    ?? catalog.find((m) => m.name.toLowerCase() === low)
    ?? catalog.find((m) => m.name.toLowerCase().startsWith(low))
    ?? null;
}

/**
 * Reads non-secret credential metadata (`provider`, `credential_type`, `disabled_cause`)
 * from `~/.omp/agent/agent.db` (read-only). Never queries or returns token/secret columns.
 */
export function readOmpAuthMetadata(agentDir: string | null): OmpAuthRow[] {
  if (!agentDir) return [];
  const dbPath = join(agentDir, "agent.db");
  if (!existsSync(dbPath)) return [];
  try {
    // Use sqlite3 CLI in read-only URI mode so both Node 20 (built release) and Node 24 work without native bindings
    const out = execFileSync(
      "sqlite3",
      ["-readonly", "-json", dbPath, "SELECT provider, credential_type, disabled_cause FROM auth_credentials;"],
      { encoding: "utf8", timeout: 1500, stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    if (!out) return [];
    const parsed: unknown = JSON.parse(out);
    if (!Array.isArray(parsed)) return [];
    const rows: OmpAuthRow[] = [];
    for (const r of parsed) {
      if (!isPlainObject(r) || typeof r.provider !== "string") continue;
      rows.push({
        provider: r.provider,
        credentialType: String(r.credential_type ?? ""),
        disabledCause: typeof r.disabled_cause === "string" ? r.disabled_cause : null,
      });
    }
    return rows;
  } catch {
    return [];
  }
}

/**
 * Reads the latest non-secret quota/allowance entry for `provider` from `~/.omp/agent/agent.db`
 * (`usage_history`). Never queries email, account_key, or credential columns.
 */
export function readOmpUsageAllowance(agentDir: string | null, provider: string | null): OmpUsageAllowance | null {
  if (!agentDir || !provider) return null;
  const dbPath = join(agentDir, "agent.db");
  if (!existsSync(dbPath)) return null;
  const safeProvider = provider.trim();
  if (!/^[a-z0-9._-]+$/i.test(safeProvider)) return null;
  try {
    const out = execFileSync(
      "sqlite3",
      [
        "-readonly",
        "-json",
        dbPath,
        `SELECT provider, label, window_label, used_fraction, status, resets_at FROM usage_history WHERE provider = '${safeProvider}' ORDER BY recorded_at DESC LIMIT 1;`,
      ],
      { encoding: "utf8", timeout: 1500, stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    if (!out) return null;
    const parsed: unknown = JSON.parse(out);
    if (!Array.isArray(parsed) || !parsed.length || !isPlainObject(parsed[0])) return null;
    const row = parsed[0];
    const usedFraction = typeof row.used_fraction === "number" && Number.isFinite(row.used_fraction)
      ? Math.max(0, Math.min(1, row.used_fraction))
      : null;
    if (usedFraction === null) return null;
    return {
      provider: String(row.provider ?? safeProvider),
      label: String(row.label ?? "Allowance"),
      windowLabel: String(row.window_label ?? "").toLowerCase(),
      usedFraction,
      status: String(row.status ?? "ok"),
      resetsAt: typeof row.resets_at === "number" ? row.resets_at : null,
    };
  } catch {
    return null;
  }
}

/**
 * Classifies how the active `omp` provider is billed/authenticated (OAuth subscription vs
 * API credits vs Local) so Chat View can display it right in the footer.
 */
export function resolveOmpBilling(
  provider: string | null,
  authRows: readonly OmpAuthRow[],
  env: NodeJS.ProcessEnv = process.env,
): OmpBillingInfo | null {
  const raw = (provider ?? "").trim().toLowerCase();
  if (!raw) return null;

  const display = PROVIDER_DISPLAY[raw]
    ?? raw.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

  if (Object.hasOwn(LOCAL_PROVIDERS, raw) || raw.startsWith("inapse-local") || raw.startsWith("ollama")) {
    return { kind: "local", label: `${display} · Local` };
  }

  // Active OAuth row in agent.db
  const activeRows = authRows.filter((r) => r.provider.toLowerCase() === raw && !r.disabledCause);
  if (activeRows.some((r) => r.credentialType.toLowerCase() === "oauth")) {
    return { kind: "oauth", label: `${display} · OAuth` };
  }
  const oauthEnvs = OAUTH_ENVS[raw];
  if (oauthEnvs?.some((k) => Boolean(env[k]?.trim()))) {
    return { kind: "oauth", label: `${display} · OAuth` };
  }

  // Explicit API key row in agent.db or API key env var
  if (activeRows.some((r) => r.credentialType.toLowerCase().includes("api"))) {
    return { kind: "api", label: `${display} · API credits` };
  }
  const apiEnvs = API_KEY_ENVS[raw];
  if (apiEnvs?.some((k) => Boolean(env[k]?.trim()))) {
    return { kind: "api", label: `${display} · API credits` };
  }

  // Known subscription-style provider names vs API providers
  if (raw.includes("ultra") || raw.includes("copilot") || raw.includes("codex") || raw.includes("subscription")) {
    return { kind: "oauth", label: `${display} · OAuth` };
  }
  if (Object.hasOwn(PROVIDER_DISPLAY, raw)) {
    return { kind: "api", label: `${display} · API credits` };
  }
  return { kind: "unknown", label: display };
}

/** Fallback list of omp's core built-in slash commands until RPC catalog loads. */
export const OMP_DEFAULT_COMMANDS: AgentCommand[] = [
  { name: "model", description: "Switch model", source: "extension" },
  { name: "effort", description: "Set thinking effort level", source: "extension" },
  { name: "modelpreset", description: "Switch or manage model presets", source: "extension" },
  { name: "plan", description: "Toggle read-only plan mode", source: "extension" },
  { name: "goal", description: "Start or inspect goal mode", source: "extension" },
  { name: "guided-goal", description: "Start guided goal mode", source: "extension" },
  { name: "loop", description: "Configure autonomous loop mode", source: "extension" },
  { name: "fast", description: "Toggle fast mode", source: "extension" },
  { name: "slow", description: "Toggle slow/reasoning mode", source: "extension" },
  { name: "prewalk", description: "Toggle prewalk model downshift", source: "extension" },
  { name: "advisor", description: "Toggle passive turn advisor", source: "extension" },
  { name: "extended-context", description: "Toggle extended context window", source: "extension" },
  { name: "todo", description: "Inspect or edit phased todo list", source: "extension" },
  { name: "jobs", description: "Inspect running background jobs and services", source: "extension" },
  { name: "session", description: "Show session info and stats", source: "extension" },
  { name: "compact", description: "Compact the conversation", source: "extension" },
  { name: "fresh", description: "Start a fresh context window", source: "extension" },
  { name: "commit", description: "Commit only your changes cleanly", source: "extension" },
  { name: "context", description: "Show context breakdown", source: "extension" },
  { name: "usage", description: "Show provider usage and limits", source: "extension" },
  { name: "stats", description: "Show session token and cost stats", source: "extension" },
  { name: "perf", description: "Show model latency and tokens/sec stats", source: "extension" },
  { name: "tools", description: "Inspect enabled tools", source: "extension" },
  { name: "mcp", description: "Manage MCP servers", source: "extension" },
  { name: "browser", description: "Inspect or control eval browser", source: "extension" },
  { name: "computer", description: "Toggle computer use", source: "extension" },
  { name: "memory", description: "Inspect long-term memory", source: "extension" },
  { name: "security", description: "Run or inspect OMP-native security scans", source: "extension" },
  { name: "autoresearch", description: "Run automated research workflow", source: "extension" },
  { name: "wt", description: "Manage git worktrees", source: "extension" },
  { name: "add-dir", description: "Add an extra workspace directory", source: "extension" },
  { name: "dirs", description: "List workspace directories", source: "extension" },
  { name: "rename", description: "Rename the current session", source: "extension" },
  { name: "export", description: "Export the session to HTML", source: "extension" },
  { name: "share", description: "Share the session", source: "extension" },
  { name: "handoff", description: "Hand off session context", source: "extension" },
  { name: "reload", description: "Reload extensions, skills, and rules", source: "extension" },
  { name: "retry", description: "Retry the last turn", source: "extension" },
  { name: "resume", description: "Resume another session (in the terminal)", source: "extension" },
  { name: "tree", description: "Navigate the session tree (in the terminal)", source: "extension" },
  { name: "new", description: "Start a new session", source: "extension" },
];

/** Commands that open an interactive TUI overlay in omp and return to prompt on close. */
export const OMP_OVERLAY_COMMANDS: Record<string, true> = {
  resume: true, tree: true, model: true, modelpreset: true, mcp: true,
  plugins: true, marketplace: true, login: true, logout: true, settings: true, changelog: true,
};

export function toModelInfo(m: OmpCatalogModel): ModelInfo {
  return {
    provider: m.provider,
    id: m.id,
    name: m.name,
    reasoning: m.reasoning,
    contextWindow: m.contextWindow,
    input: m.input,
  };
}

export function toAgentModel(m: OmpCatalogModel): AgentModel {
  return {
    provider: m.provider,
    id: m.id,
    name: m.name,
    reasoning: m.reasoning,
    enabled: true,
    available: true,
    ...(m.persistent ? { persistent: true } : {}),
  };
}

/**
 * Queries `omp --mode rpc --no-session --no-extensions --no-skills --no-rules` once
 * to fetch the live model catalog and full slash command list.
 */
export function probeOmpCatalog(command: string, cwd: string, timeoutMs = 8000): Promise<OmpCatalog> {
  let resolve!: (value: OmpCatalog) => void;
  const promise = new Promise<OmpCatalog>((r) => { resolve = r; });
  const models: OmpCatalogModel[] = [];
  const commands: AgentCommand[] = [];
  let done = false;

  const finish = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    try { child.kill("SIGTERM"); } catch {}
    resolve({ models, commands: commands.length ? commands : [...OMP_DEFAULT_COMMANDS] });
  };

  let child: ChildProcess;
  try {
    child = spawn(command, ["--mode", "rpc", "--no-session", "--no-extensions", "--no-skills", "--no-rules"], {
      cwd,
      env: { ...process.env, HERDR_CHAT_HOST: "1" },
      stdio: ["pipe", "pipe", "ignore"],
    });
  } catch {
    resolve({ models: [], commands: [...OMP_DEFAULT_COMMANDS] });
    return promise;
  }

  const timer = setTimeout(finish, timeoutMs);
  timer.unref?.();

  let buf = "";
  let gotModels = false;

  child.stdout?.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let rec: unknown;
      try { rec = JSON.parse(line); } catch { continue; }
      if (!isPlainObject(rec)) continue;

      if (rec.type === "available_commands_update" && Array.isArray(rec.commands)) {
        commands.length = 0;
        for (const c of rec.commands) {
          if (!isPlainObject(c) || typeof c.name !== "string") continue;
          commands.push({
            name: c.name,
            description: typeof c.description === "string" ? c.description : "",
            source: "extension",
          });
        }
      } else if (rec.type === "response" && rec.id === "herdr_models" && rec.success === true && isPlainObject(rec.data)) {
        const list = Array.isArray(rec.data.models) ? rec.data.models : [];
        for (const raw of list) {
          if (!isPlainObject(raw) || typeof raw.id !== "string") continue;
          const thinking = isPlainObject(raw.thinking) ? raw.thinking : null;
          const efforts = Array.isArray(thinking?.efforts) ? thinking.efforts.map(String) : [];
          const levels = efforts.length ? (efforts.includes("auto") ? efforts : ["auto", ...efforts]) : [];
          models.push({
            provider: String(raw.provider ?? ""),
            id: raw.id,
            name: String(raw.name ?? formatOmpModelName(raw.id)),
            reasoning: raw.reasoning === true || efforts.length > 0,
            contextWindow: typeof raw.contextWindow === "number" ? raw.contextWindow : null,
            input: Array.isArray(raw.input) ? raw.input.map(String) : ["text"],
            thinkingLevels: levels,
            persistent: efforts.includes("persistent"),
          });
        }
        gotModels = true;
        finish();
      }
    }
  });

  child.on("error", finish);
  child.on("exit", () => { if (!gotModels) finish(); });

  try {
    child.stdin?.write(`${JSON.stringify({ id: "herdr_models", type: "get_available_models" })}\n`);
  } catch {
    finish();
  }

  return promise;
}
