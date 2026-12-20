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
