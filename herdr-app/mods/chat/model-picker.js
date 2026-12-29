// Model picker ordering, availability classification, and display formatting.
// Pure JS (no GPUI or Herdr imports) so Node tests import it directly.

const PROVIDER_TAB_LABELS = {
  "anthropic-api": "Anthropic · API",
  "anthropic-oauth": "Claude · Subscription",
  "openai-api": "OpenAI · API",
  "openai-oauth": "ChatGPT · Subscription",
  "google-api": "Google · API",
  "google-oauth": "Antigravity · Subscription",
  "api-anthropic": "Anthropic · API",
  "api-openai": "OpenAI · API",
  "api-gemini": "Google · API",
  "team-anthropic": "Team · Claude API",
  "team-openai": "Team · OpenAI API",
  "team-gemini": "Team · Gemini API",
  "google-ai-ultra": "Google AI Ultra",
  "openai-codex": "OpenAI Codex",
};

const ANTIGRAVITY_OAUTH_TAB_LABELS = {
  google: "Google · Antigravity",
  anthropic: "Anthropic · Antigravity",
  openai: "OpenAI · Antigravity",
};

const HARNESS_LABELS = {
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  pi: "Pi",
  omp: "Oh My Pi",
};

export function formatProviderTab(p, opts = {}) {
  const key = String(p ?? "").trim();
  if (
    opts?.agentProvider === "antigravity"
    && opts?.billing === "oauth"
    && Object.hasOwn(ANTIGRAVITY_OAUTH_TAB_LABELS, key)
  ) {
    return ANTIGRAVITY_OAUTH_TAB_LABELS[key];
  }
  if (Object.hasOwn(PROVIDER_TAB_LABELS, key)) return PROVIDER_TAB_LABELS[key];
  return key.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

const defaultModelTab = formatProviderTab;

/** True for Inapse local and trusted shared-gateway Pi providers (`inapse-local`, `inapse-local-*`). */
export function isLocalOrSharedProvider(provider) {
  return typeof provider === "string" && (provider === "inapse-local" || provider.startsWith("inapse-local-"));
}

/** True only for plain loopback HTTP URLs (`127.0.0.1`, `localhost`, `::1`) without embedded credentials. */
export function isLoopbackUrl(raw) {
  if (typeof raw !== "string" || !raw.trim()) return false;
  let parsed;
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
export function loopbackModelsUrl(baseUrl) {
  const clean = String(baseUrl).trim().replace(/\/+$/, "");
  if (clean.endsWith("/models")) return clean;
  try {
    const parsed = new URL(clean);
    if (!parsed.pathname || parsed.pathname === "/") return `${clean}/v1/models`;
  } catch {}
  return `${clean}/models`;
}

/** Parses an OpenAI `/v1/models` or Ollama `/api/tags` JSON string into a Set of loaded model IDs. */
export function parseOpenAiModelsPayload(raw) {
  const ids = new Set();
  if (typeof raw !== "string" || !raw.trim()) return ids;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return ids;
  }
  if (!parsed || typeof parsed !== "object") return ids;
  if (Array.isArray(parsed.data)) {
    for (const item of parsed.data) {
      if (item && typeof item === "object" && typeof item.id === "string" && item.id.trim()) {
        ids.add(item.id.trim());
      }
    }
  }
  if (Array.isArray(parsed.models)) {
    for (const item of parsed.models) {
      if (!item || typeof item !== "object") continue;
      for (const field of [item.id, item.name, item.model]) {
        if (typeof field === "string" && field.trim()) ids.add(field.trim());
      }
    }
  }
  return ids;
}

/**
 * Classifies one model row for sorting, status wording, and visual emphasis.
 *
 * Sort ranks (ascending):
 *   0 — Available / ready right now (loaded local model, or active shared model in Jarvis)
 *   1 — Usable enabled model (non-Jarvis), OR unloaded local model in Jarvis (kept grouped under live local)
 *   2 — Unloaded local model (non-Jarvis), OR cloud/external provider in Jarvis (not usable with F10 dictation)
 *   3 — Explicitly disabled (`enabled === false`)
 */
export function classifyModel(m, { isJarvis = false, hasUnavailable = false, agentProvider = null } = {}) {
  const enabled = m?.enabled !== false;
  const isLocal = isLocalOrSharedProvider(m?.provider);
  if (!enabled) {
    return { state: "disabled", rank: 3, tone: "muted", badge: null, statusText: "not enabled" };
  }
  if (isJarvis) {
    if (isLocal) {
      if (m.available === false) {
        return { state: "unloaded", rank: 1, tone: "muted", badge: null, statusText: "not loaded" };
      }
      return {
        state: "available",
        rank: 0,
        tone: "available",
        badge: "Available",
        statusText: null,
      };
    }
    return {
      state: "unavailable",
      rank: 2,
      tone: "muted",
      badge: null,
      statusText: "cloud · not for Jarvis",
    };
  }
  if (m.handoff) {
    const toApi = m.handoff.targetBilling === "api";
    const crossHarness = Boolean(agentProvider && m.handoff.harness && m.handoff.harness !== agentProvider);
    const targetName = crossHarness ? (HARNESS_LABELS[m.handoff.harness] || m.handoff.harness) : null;
    return {
      state: "handoff",
      rank: 1.5,
      tone: "normal",
      badge: toApi
        ? (targetName ? `$ API · ${targetName}` : "$ API · New tab")
        : (targetName ? `Subscription · ${targetName}` : "Subscription · New tab"),
      statusText: toApi
        ? (targetName ? `opens isolated ${targetName} API tab` : "opens isolated API tab")
        : (targetName ? `opens ${targetName} Subscription tab` : "opens Subscription tab"),
    };
  }
  const billingBadge = m.billing === "api" ? "$ API" : m.billing === "team" ? "Team API" : null;
  const hostedNote = agentProvider === "antigravity" && m.billing === "oauth" && m.provider !== "google"
    ? "via Antigravity OAuth"
    : null;
  if (m.available === true) {
    return { state: "available", rank: 0, tone: "available", badge: billingBadge ?? "Available", statusText: hostedNote };
  }
  if (m.available === false) {
    return { state: "unloaded", rank: 2, tone: "muted", badge: null, statusText: "not loaded" };
  }
  return {
    state: "enabled",
    rank: 1,
    tone: hasUnavailable ? "available" : "normal",
    badge: billingBadge ?? (hasUnavailable ? "Available" : null),
    statusText: hostedNote,
  };
}

const SECRET_PATTERNS = [
  /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g,
  /\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{16,}\b/g,
  /\bsk-[A-Za-z0-9]{24,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\binapse-(?:api|team)-1\.[A-Za-z0-9_-]{12,}\b/g,
  /\bomr_api_[A-Za-z0-9_-]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g,
  /(\bBearer\s+)[A-Za-z0-9._~+/=-]{20,}/gi,
];

/** Scrubs API keys, invite codes, and bearer tokens before passing a handoff brief across providers. */
export function redactHandoffSecrets(text) {
  let out = String(text ?? "");
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (match, prefix) => (typeof prefix === "string" ? `${prefix}[redacted]` : "[redacted]"));
  }
  return out;
}

/**
 * Builds a compact, bounded Markdown handoff brief from timeline items so a
 * cross-billing switch (Subscription ↔ API) can carry conversation context into
 * an isolated sibling tab without leaking secrets or oversized tool dumps.
 */
export function buildHandoffBrief(items, { providerName = "Agent", modelName = "", cwd = "", maxChars = 3200 } = {}) {
  const list = Array.isArray(items) ? items : [];
  const turns = [];
  for (const it of list) {
    if (!it || typeof it !== "object") continue;
    if (it.kind === "user" && typeof it.text === "string" && it.text.trim()) {
      turns.push({ role: "User", text: redactHandoffSecrets(it.text.trim()) });
    } else if (it.kind === "assistant" && typeof it.text === "string" && it.text.trim()) {
      turns.push({ role: "Assistant", text: redactHandoffSecrets(it.text.trim()) });
    }
  }
  const recent = turns.slice(-8);
  const lines = [
    "# Session Handoff",
    `Continued from ${providerName}${modelName ? ` (${modelName})` : ""}${cwd ? ` in \`${cwd}\`` : ""}.`,
    "",
  ];
  if (!recent.length) {
    lines.push("No prior turns recorded yet.");
    return lines.join("\n");
  }
  lines.push("## Recent Context");
  let used = lines.join("\n").length;
  const kept = [];
  for (let i = recent.length - 1; i >= 0; i--) {
    const t = recent[i];
    const body = t.text.length > 650 ? `${t.text.slice(0, 650).trimEnd()}…` : t.text;
    const block = `\n### ${t.role}\n${body}\n`;
    if (kept.length > 0 && used + block.length > maxChars) break;
    kept.unshift(block);
    used += block.length;
  }
  return lines.join("\n") + kept.join("");
}

/**
 * Sorts models with usable/available models at the top, builds provider scope tabs with
 * available providers first, and produces full-name two-line picker items.
 */
export function prepareModelPicker(models, { current = null, isJarvis = false, modelTab = defaultModelTab, agentProvider = null, billingKind = null } = {}) {
  const list = Array.isArray(models) ? models : [];
  const hasUnavailable = list.some(
    (m) => m?.enabled === false || m?.available === false || (isJarvis && !isLocalOrSharedProvider(m?.provider)),
  );
  const annotated = list.map((m, index) => {
    const info = classifyModel(m, { isJarvis, hasUnavailable, agentProvider });
    const isCurrent = Boolean(current && current.provider === m.provider && current.id === m.id);
    return { m, index, info, isCurrent };
  });

  annotated.sort((a, b) => {
    if (a.info.rank !== b.info.rank) return a.info.rank - b.info.rank;
    if (a.info.rank === 0) {
      if (a.isCurrent !== b.isCurrent) return Number(b.isCurrent) - Number(a.isCurrent);
      const aLive = a.m.available === true ? 1 : 0;
      const bLive = b.m.available === true ? 1 : 0;
      if (aLive !== bLive) return bLive - aLive;
    }
    return a.index - b.index;
  });

  const bestRankByProvider = new Map();
  const billingByProvider = new Map();
  for (const entry of annotated) {
    const prev = bestRankByProvider.get(entry.m.provider);
    if (prev === undefined || entry.info.rank < prev) bestRankByProvider.set(entry.m.provider, entry.info.rank);
    if (!billingByProvider.has(entry.m.provider) && entry.m.billing) {
      billingByProvider.set(entry.m.provider, entry.m.billing);
    }
  }
  const providers = [...bestRankByProvider.keys()].sort((a, b) => {
    const ra = bestRankByProvider.get(a) ?? 99;
    const rb = bestRankByProvider.get(b) ?? 99;
    return ra - rb || a.localeCompare(b);
  });
  const tabs = [
    { label: "All", provider: null },
    ...providers.map((p) => ({
      label: modelTab(p, { agentProvider, billing: billingByProvider.get(p) ?? billingKind ?? null }),
      provider: p,
    })),
  ];

  const rows = (provider) =>
    annotated
      .filter((entry) => !provider || entry.m.provider === provider)
      .map(({ m, info, isCurrent }) => {
        const label = m.name || m.id;
        const baseDetail = `${m.provider}/${m.id}`;
        const detail = info.statusText ? `${baseDetail} · ${info.statusText}` : baseDetail;
        const tip = `${label}\n${detail}${info.badge ? ` · ${info.badge}` : ""}`;
        return {
          value: baseDetail,
          label,
          detail,
          ...(m.persistent ? { meta: "∞ Persistent" } : {}),
          ...(info.badge ? { badge: info.badge } : {}),
          tone: info.tone,
          rank: info.rank,
          current: isCurrent,
          twoLine: true,
          tip,
          m,
        };
      });

  return { providers, tabs, rows, hasUnavailable };
}
