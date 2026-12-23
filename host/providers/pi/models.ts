// Pi's model catalog (`pi --list-models`), starting model/thinking state, and
// inline `/model` / `/thinking` reply parsing for the terminal view (terminal.ts).
//
// `pi --list-models` prints a fixed-column table:
//   provider      model          context  max-out  thinking  images
//   inapse-local  qwen4-35b-a3b  1.0M     1.0M     yes       yes
//   anthropic     claude-sonnet  200K     64K      yes       yes
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stripAnsi } from "../../ansi.ts";
import { flagValue } from "./bind.ts";

export type PiCatalogModel = {
  provider: string;
  id: string;
  name: string;
  contextWindow: number | null;
  maxTokens: number | null;
  reasoning: boolean;
  images: boolean;
};

export type PiStartingState = {
  provider: string | null;
  modelId: string | null;
  thinking: string | null;
};

/** Parses compact token counts such as `1.0M`, `200K`, `128k`, `131072` into an integer, or null. */
export function parseTokenCount(raw: string | undefined | null): number | null {
  if (!raw) return null;
  const s = raw.trim().replace(/,/g, "");
  const m = /^(\d+(?:\.\d+)?)([kKmM])?$/.exec(s);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const unit = m[2]?.toLowerCase();
  if (unit === "m") return Math.round(n * 1_000_000);
  if (unit === "k") return Math.round(n * 1_000);
  return Math.round(n);
}

/**
 * Parses `pi --list-models` output into structured model entries, preserving Pi's order.
 * Skips headers, warnings, and empty lines cleanly.
 */
export function parseListModelsOutput(stdout: string): PiCatalogModel[] {
  const out: PiCatalogModel[] = [];
  for (const chunk of stdout.split("\n")) {
    const tail = chunk.includes("\r") ? chunk.slice(chunk.lastIndexOf("\r") + 1) : chunk;
    const line = stripAnsi(tail).trim();
    if (!line) continue;
    if (/^(?:Warning:|No models available|provider\s+model\b)/i.test(line)) continue;
    const cols = line.split(/\s+/);
    if (cols.length < 6) continue;
    const [provider, id, contextStr, maxOutStr, thinkingStr, imagesStr] = cols;
    if (!provider || !id) continue;
    if (!/^(?:yes|no)$/i.test(thinkingStr!) || !/^(?:yes|no)$/i.test(imagesStr!)) continue;
    out.push({
      provider,
      id,
      name: id,
      contextWindow: parseTokenCount(contextStr),
      maxTokens: parseTokenCount(maxOutStr),
      reasoning: thinkingStr!.toLowerCase() === "yes",
      images: imagesStr!.toLowerCase() === "yes",
    });
  }
  return out;
}

const THINKING_SUFFIX_RE = /:(off|minimal|low|medium|high|xhigh|max)$/i;

/**
 * Splits Pi's `--model` spec (`provider/id:thinking`, `provider/id`, or `id:thinking`)
 * into its parts.
 */
export function parseModelSpec(raw: string, explicitProvider?: string | null): PiStartingState {
  let s = raw.trim();
  let thinking: string | null = null;
  const tm = THINKING_SUFFIX_RE.exec(s);
  if (tm) {
    thinking = tm[1]!.toLowerCase();
    s = s.slice(0, tm.index);
  }
  let provider = explicitProvider?.trim() || null;
  let modelId = s;
  const slash = s.indexOf("/");
  if (slash > 0) {
    provider = s.slice(0, slash);
    modelId = s.slice(slash + 1);
  }
  return { provider, modelId: modelId || null, thinking };
}

/**
 * Resolves Pi's initial model and thinking level before the first turn writes a JSONL
 * entry: CLI flags first (`--provider`, `--model`, `--thinking`), then project/user
 * `settings.json` (`defaultProvider`, `defaultModel`, `defaultThinkingLevel`).
 */
export function piStartingState(argv: string[], agentDir: string, cwd: string): PiStartingState {
  const flagProv = flagValue(argv, "--provider");
  const flagModel = flagValue(argv, "--model");
  const flagThinking = flagValue(argv, "--thinking")?.toLowerCase() ?? null;

  let provider: string | null = flagProv;
  let modelId: string | null = null;
  let thinking: string | null = flagThinking;

  if (flagModel) {
    const parsed = parseModelSpec(flagModel, flagProv);
    provider = parsed.provider ?? provider;
    modelId = parsed.modelId;
    if (!thinking && parsed.thinking) thinking = parsed.thinking;
  }

  let merged: Record<string, any> = {};
  for (const p of [join(agentDir, "settings.json"), join(cwd, ".pi", "settings.json")]) {
    try {
      const data = JSON.parse(readFileSync(p, "utf8"));
      if (data && typeof data === "object") merged = { ...merged, ...data };
    } catch {}
  }

  if (!modelId && typeof merged.defaultModel === "string" && merged.defaultModel.trim()) {
    const parsed = parseModelSpec(merged.defaultModel, typeof merged.defaultProvider === "string" ? merged.defaultProvider : null);
    provider = provider ?? parsed.provider;
    modelId = parsed.modelId;
    if (!thinking && parsed.thinking) thinking = parsed.thinking;
  }
  if (!provider && typeof merged.defaultProvider === "string" && merged.defaultProvider.trim()) {
    provider = merged.defaultProvider.trim();
  }
  if (!thinking && typeof merged.defaultThinkingLevel === "string" && merged.defaultThinkingLevel.trim()) {
    thinking = merged.defaultThinkingLevel.trim().toLowerCase();
  }

  return { provider, modelId, thinking };
}

/** Lines appearing more times on `after` than on `before`. */
export function newLines(before: string | null, after: string): string[] {
  const had = new Map<string, number>();
  for (const l of (before ?? "").split("\n")) had.set(l.trim(), (had.get(l.trim()) ?? 0) + 1);
  const seen = new Map<string, number>();
  return after.split("\n").map((l) => l.trim()).filter((l) => {
    const n = (seen.get(l) ?? 0) + 1;
    seen.set(l, n);
    return Boolean(l) && n > (had.get(l) ?? 0);
  });
}

const CONFIRMED_RE = /^(?:Model:\s+\S|Thinking level:\s+\S|Model set to\b|Switched to\b|Reloaded keybindings,\s*extensions\b)/i;
const REFUSED_RE = /^(?:Error:\s*(.+)|Reload failed:\s*(.+)|Wait for (?:the current response|compaction) to finish before reloading\.?|No matching models\b.*|Unknown thinking level\b.*|Model .* not found\b.*)/i;
const NOT_FOUND_RE = /^(?:No matching models\b|Model .* not found\b)/i;
const PENDING_RE = /^(?:Refreshing model catalogs|Reloading keybindings,\s*extensions)/i;
const PICKER_RE = /(?:Enter to select\s*·\s*Ctrl\+S to set as default|Only showing models from configured providers)/i;

export type PiCommandAnswer =
  | { refused: string; pickerOpened?: boolean; notFound?: boolean }
  | { changed: true }
  | { pending: true };

/** What Pi answered an inline `/model`, `/thinking`, or `/reload` command with, from new screen lines. */
export function piCommandAnswer(news: string[]): PiCommandAnswer | null {
  let pickerOpened = false;
  let pending = false;
  for (const l of news) {
    if (PICKER_RE.test(l)) pickerOpened = true;
    if (PENDING_RE.test(l)) pending = true;
  }
  for (const l of [...news].reverse()) {
    const rm = REFUSED_RE.exec(l);
    if (rm) {
      const refused = (rm[1] ?? rm[2] ?? rm[0]).trim();
      const notFound = pickerOpened || NOT_FOUND_RE.test(refused);
      return {
        refused,
        ...(pickerOpened ? { pickerOpened: true } : {}),
        ...(notFound ? { notFound: true } : {}),
      };
    }
    if (CONFIRMED_RE.test(l)) return { changed: true };
  }
  if (pickerOpened) return { refused: "Model was not found in Pi's configured providers.", pickerOpened: true, notFound: true };
  if (pending) return { pending: true };
  return null;
}

export type LocalCatalogEntry = { baseUrl?: string; name?: string };

/** True only for plain loopback HTTP URLs (127.0.0.1 / localhost / ::1) with no embedded credentials. */
export function isLoopbackBaseUrl(raw: unknown): raw is string {
  if (typeof raw !== "string" || !raw.trim()) return false;
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" || parsed.username || parsed.password || parsed.search || parsed.hash) return false;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

/** Builds the `/models` probe URL for a validated loopback OpenAI-compatible base URL. */
export function loopbackModelsUrl(baseUrl: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, "");
  if (clean.endsWith("/models")) return clean;
  try {
    const parsed = new URL(clean);
    if (!parsed.pathname || parsed.pathname === "/") return `${clean}/v1/models`;
  } catch {}
  return `${clean}/models`;
}

/** Extracts loaded model IDs from an OpenAI `/v1/models` or Ollama `/api/tags` JSON body. */
export function parseLoadedModelIds(payload: unknown): Set<string> {
  const ids = new Set<string>();
  if (!payload || typeof payload !== "object") return ids;
  const rec = payload as Record<string, unknown>;
  if (Array.isArray(rec.data)) {
    for (const item of rec.data) {
      const id = item && typeof item === "object" ? (item as Record<string, unknown>).id : null;
      if (typeof id === "string" && id.trim()) ids.add(id.trim());
    }
  }
  if (Array.isArray(rec.models)) {
    for (const item of rec.models) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      for (const field of [obj.id, obj.name, obj.model]) {
        if (typeof field === "string" && field.trim()) ids.add(field.trim());
      }
    }
  }
  return ids;
}

/** Reads `<agentDir>/inapse-local-models.json` into a `provider/id -> { baseUrl, name }` map (best-effort). */
export function readLocalModelCatalog(dir: string | null | undefined): Map<string, LocalCatalogEntry> {
  const map = new Map<string, LocalCatalogEntry>();
  if (!dir) return map;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(readFileSync(join(dir, "inapse-local-models.json"), "utf8")) as Record<string, unknown>;
  } catch {
    return map;
  }
  if (!parsed || typeof parsed !== "object") return map;
  if (parsed.providers && typeof parsed.providers === "object") {
    for (const [provider, list] of Object.entries(parsed.providers as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (!item || typeof item !== "object") continue;
        const obj = item as Record<string, unknown>;
        const id = typeof obj.id === "string" ? obj.id.trim() : "";
        if (!id) continue;
        map.set(`${provider}/${id}`, {
          ...(typeof obj.baseUrl === "string" && obj.baseUrl.trim() ? { baseUrl: obj.baseUrl.trim() } : {}),
          ...(typeof obj.name === "string" && obj.name.trim() ? { name: obj.name.trim() } : {}),
        });
      }
    }
  }
  if (Array.isArray(parsed.localModels)) {
    for (const row of parsed.localModels) {
      if (!Array.isArray(row) || row.length < 3) continue;
      const [provider, id, url] = row;
      if (typeof provider !== "string" || typeof id !== "string" || typeof url !== "string") continue;
      const key = `${provider}/${id}`;
      const prev = map.get(key) ?? {};
      map.set(key, { ...prev, baseUrl: prev.baseUrl ?? url.trim() });
    }
  }
  return map;
}

/**
 * Probes loopback model endpoints (strictly 127.0.0.1 / localhost / ::1) to determine which
 * local models are actually loaded and ready right now. Non-loopback models are omitted from
 * the returned map so callers leave their `available` field unset.
 */
export async function probeLocalModelAvailability(
  models: ReadonlyArray<{ provider: string; id: string; baseUrl?: unknown }>,
  opts: { agentDirPath?: string | null; timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<{ availability: Map<string, boolean>; catalog: Map<string, LocalCatalogEntry> }> {
  const catalog = readLocalModelCatalog(opts.agentDirPath);
  const endpointByKey = new Map<string, string>();
  const uniqueEndpoints = new Set<string>();
  for (const m of models) {
    const key = `${m.provider}/${m.id}`;
    const rawUrl = isLoopbackBaseUrl(m.baseUrl) ? m.baseUrl : catalog.get(key)?.baseUrl;
    if (!isLoopbackBaseUrl(rawUrl)) continue;
    const probeUrl = loopbackModelsUrl(rawUrl);
    endpointByKey.set(key, probeUrl);
    uniqueEndpoints.add(probeUrl);
  }
  const availability = new Map<string, boolean>();
  if (!uniqueEndpoints.size) return { availability, catalog };

  const doFetch = opts.fetchImpl ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? 500;
  const loadedByEndpoint = new Map<string, Set<string>>();
  await Promise.all([...uniqueEndpoints].map(async (url) => {
    if (typeof doFetch !== "function") {
      loadedByEndpoint.set(url, new Set());
      return;
    }
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await doFetch(url, { signal: ac.signal });
      if (!res.ok) {
        loadedByEndpoint.set(url, new Set());
        return;
      }
      const data = await res.json();
      loadedByEndpoint.set(url, parseLoadedModelIds(data));
    } catch {
      loadedByEndpoint.set(url, new Set());
    } finally {
      clearTimeout(timer);
    }
  }));

  for (const m of models) {
    const key = `${m.provider}/${m.id}`;
    const url = endpointByKey.get(key);
    if (!url) continue;
    const loaded = loadedByEndpoint.get(url);
    availability.set(key, Boolean(loaded?.has(m.id)));
  }
  return { availability, catalog };
}
