// Pure parsers & provenance labels for automated/system XML envelopes and
// non-composer user origins across Claude Code, Codex, Pi, and Antigravity.
// Kept free of gpui-kit / herdr imports so Node unit tests exercise it directly.

const TASK_NOTIF_RE = /^\s*<task-notification>([\s\S]*?)<\/task-notification>\s*$/;
const BARE_HC_RE = /^\s*<hc(\s[^>]*)?>([\s\S]*?)<\/hc>\s*$/;
const HERDR_NEWS_BLOCK_RE = /^\s*(?:<herdr-news\b[^>]*>[\s\S]*?<\/herdr-news>\s*)+$/;
const HERDR_NEWS_ITEM_RE = /<herdr-news\b([^>]*)>([\s\S]*?)<\/herdr-news>/g;
const HERDR_SETTING_BLOCK_RE = /^\s*(?:<herdr-setting\b[^>]*>[\s\S]*?<\/herdr-setting>\s*)+$/;
const HERDR_SETTING_ITEM_RE = /<herdr-setting\b([^>]*)>([\s\S]*?)<\/herdr-setting>/g;
const CODEX_REPLY_RE = /^\s*<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>\s*$/;

const KIND_INFO = {
  command: { label: "Background command", icon: "terminal" },
  agent: { label: "Background agent", icon: "bot" },
  monitor: { label: "Monitor", icon: "eye" },
  workflow: { label: "Workflow", icon: "git-branch" },
  orphan: { label: "Interrupted task", icon: "clock" },
  artifact: { label: "Artifact watch", icon: "sparkles" },
  task: { label: "Background task", icon: "terminal" },
};

function decodeEntities(s) {
  if (!s || !s.includes("&")) return s;
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function tagValue(body, tag) {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`).exec(body);
  const v = m?.[1]?.trim();
  return v ? v : null;
}

function allTagValues(body, tag) {
  const out = [];
  for (const m of body.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, "g"))) {
    const v = m[1]?.trim();
    if (v) out.push(v);
  }
  return out;
}

function numVal(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim()) {
    const n = Number(v.trim());
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function parseAttrs(raw) {
  const out = {};
  for (const m of String(raw ?? "").matchAll(/\b([A-Za-z_][A-Za-z0-9_-]*)="([^"]*)"/g)) {
    out[m[1]] = decodeEntities(m[2]);
  }
  return out;
}

function fmtDuration(ms) {
  if (ms == null || !(ms >= 0)) return null;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const remS = s % 60;
  if (m < 60) return remS ? `${m}m${String(remS).padStart(2, "0")}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return `${h}h${String(remM).padStart(2, "0")}m`;
}

function fmtTokens(n) {
  if (n == null || !(n > 0)) return null;
  if (n < 1000) return `${Math.round(n)} tok`;
  if (n < 1e6) return `${(n / 1000).toFixed(n < 10000 ? 1 : 0)}k tok`;
  return `${(n / 1e6).toFixed(1)}M tok`;
}

/** Strips redundant kind/status boilerplate from Claude's `<summary>` for the compact 1-line header. */
function conciseTaskTitle(summary, kind) {
  const s = String(summary ?? "").trim();
  if (!s) return "";
  // Background command "Integrate The Tiger River into master" completed (exit code 0)
  const cmd = /^Background (?:shell )?command\s+"([\s\S]+?)"\s+(?:completed|failed|stopped|killed|exited)(?:\s*\(exit code -?\d+\))?\.?$/i.exec(s);
  if (cmd) return cmd[1].trim();
  // Agent "Chat view background tasks" finished
  const agDone = /^(?:Background )?Agent\s+"([\s\S]+?)"\s+(?:finished|completed|failed|stopped|killed)\.?$/i.exec(s);
  if (agDone) return agDone[1].trim();
  // Agent "Build phone lost-agents card" is waiting on its own background work
  const agWait = /^(?:Background )?Agent\s+"([\s\S]+?)"\s+(.+)$/i.exec(s);
  if (agWait) return `${agWait[1].trim()} — ${agWait[2].trim()}`;
  // Monitor "bot comments/labels..." stream ended
  const mon = /^Monitor\s+"([\s\S]+?)"\s+(.+)$/i.exec(s);
  if (mon) return `${mon[1].trim()} — ${mon[2].trim()}`;
  // Dynamic workflow "..." finished/completed
  const wf = /^(?:Dynamic )?workflow\s+"([\s\S]+?)"(?:\s+(?:finished|completed|failed|stopped|killed)\.?)?$/i.exec(s);
  if (wf) return wf[1].trim();
  if (kind === "orphan") return s.replace(/^Background (?:shell command|agent)\s+/i, "");
  return s;
}

/**
 * Parses a Claude Code `<task-notification>` (merging host-enriched `meta` when present)
 * into a compact card descriptor, or returns `null`.
 */
export function parseTaskNotification(text, meta = null) {
  const m = TASK_NOTIF_RE.exec(String(text ?? ""));
  if (!m && !meta) return null;
  const body = m ? m[1] : "";

  const rawTaskIds = body ? allTagValues(body, "task-id") : [];
  const isOrphanSummary = rawTaskIds.some((id) => id.startsWith("__orphan_summary__"));
  const cleanTaskIds = meta?.taskIds?.length
    ? meta.taskIds
    : rawTaskIds.filter((id) => !id.startsWith("__orphan_summary__"));
  const taskId = meta?.taskId ?? cleanTaskIds[0] ?? null;
  const toolUseId = meta?.toolUseId ?? (body ? tagValue(body, "tool-use-id") : null);
  const outputFile = meta?.outputFile ?? (body ? tagValue(body, "output-file") : null);
  const status = meta?.status ?? (body ? tagValue(body, "status") : null);
  const summary = decodeEntities(meta?.summary ?? (body ? tagValue(body, "summary") : null) ?? "");
  const taskType = meta?.taskType ?? (body ? tagValue(body, "task-type") : null);
  let note = meta?.note ?? (body ? tagValue(body, "note") : null);
  const result = meta?.result ?? (body ? tagValue(body, "result") : null);
  const rawEvent = meta?.event ?? (body ? tagValue(body, "event") : null);
  const event = rawEvent ? decodeEntities(rawEvent) : null;

  if (!note && !result && !event && body) {
    const stripped = body.replace(/<([a-zA-Z0-9_-]+)>[\s\S]*?<\/\1>/g, "").trim();
    if (stripped) note = stripped;
  }

  const exitFromSummary = summary ? /\(exit code (-?\d+)\)/.exec(summary) : null;
  const exitCode = meta?.exitCode !== undefined && meta?.exitCode !== null
    ? meta.exitCode
    : exitFromSummary ? Number(exitFromSummary[1]) : null;

  const usageBody = body ? (tagValue(body, "usage") ?? body) : "";
  const durationMs = numVal(meta?.durationMs) ?? (usageBody ? numVal(tagValue(usageBody, "duration_ms")) : null);
  const tokens = numVal(meta?.tokens)
    ?? (usageBody ? (numVal(tagValue(usageBody, "subagent_tokens")) ?? numVal(tagValue(usageBody, "total_tokens"))) : null);
  const toolUses = numVal(meta?.toolUses) ?? (usageBody ? numVal(tagValue(usageBody, "tool_uses")) : null);
  const worktreeBranch = meta?.worktreeBranch ?? (body ? tagValue(body, "worktreeBranch") : null);
  const worktreePath = meta?.worktreePath ?? (body ? tagValue(body, "worktreePath") : null);
  const command = meta?.command ?? null;
  const agentType = meta?.agentType ?? null;
  const producer = meta?.producer ?? null;
  const runId = meta?.runId ?? null;

  let kind = meta?.kind ?? "task";
  if (!meta?.kind) {
    if (taskType === "artifact-auto-react" || /artifact auto-reply/i.test(summary)) kind = "artifact";
    else if (isOrphanSummary || /didn't finish before the previous session ended/i.test(summary)) kind = "orphan";
    else if (/^(?:Dynamic )?workflow\b/i.test(summary) || taskId?.startsWith("w")) kind = "workflow";
    else if (/^Monitor\b/i.test(summary) || Boolean(event)) kind = "monitor";
    else if (/^(?:Background )?Agent\b/i.test(summary) || taskId?.startsWith("a") || Boolean(agentType)) kind = "agent";
    else if (/^Background (?:shell )?command\b/i.test(summary) || taskId?.startsWith("b")) kind = "command";
  }

  const info = KIND_INFO[kind] ?? KIND_INFO.task;
  const stLower = String(status ?? "").toLowerCase();
  const isNonZeroExit = exitCode !== null && exitCode !== 0;
  let tone = "info";
  let statusLabel = status || null;
  if (stLower === "failed" || stLower === "error" || isNonZeroExit) {
    tone = "error";
    statusLabel = exitCode !== null ? `exit ${exitCode}` : (status || "failed");
  } else if (stLower === "stopped" || stLower === "killed" || stLower === "cancelled" || stLower === "timeout" || kind === "orphan") {
    tone = "warn";
    statusLabel = status || "stopped";
  } else if (stLower === "completed" || stLower === "done" || exitCode === 0) {
    tone = "ok";
    statusLabel = exitCode === 0 ? "exit 0" : (status || "completed");
  } else if (kind === "artifact") {
    tone = "warn";
    statusLabel = /paused/i.test(summary) ? "paused" : statusLabel;
  }

  const title = conciseTaskTitle(summary, kind) || (command ? command.split("\n")[0] : null) || (taskId ? `Task ${taskId}` : info.label);

  const stats = [];
  const durStr = fmtDuration(durationMs);
  if (durStr) stats.push(durStr);
  const tokStr = fmtTokens(tokens);
  if (tokStr) stats.push(tokStr);
  if (toolUses != null && toolUses > 0) stats.push(`${toolUses} ${toolUses === 1 ? "tool" : "tools"}`);

  const detailsBody = result || event || null;
  const hasDetails = Boolean(
    detailsBody || note || command || outputFile || taskId || toolUseId || worktreeBranch || agentType || producer || (summary && summary !== title),
  );

  const copyParts = [
    `${info.label}${statusLabel ? ` (${statusLabel})` : ""}: ${summary || title}`,
    command ? `Command: ${command}` : null,
    outputFile ? `Output: ${outputFile}` : null,
    detailsBody || null,
    note ? `Note: ${note}` : null,
  ].filter(Boolean);

  return {
    envelope: "task-notification",
    kind,
    kindLabel: info.label,
    icon: info.icon,
    title,
    summary: summary || title,
    status,
    exitCode,
    statusLabel,
    tone,
    stats,
    taskId,
    taskIds: cleanTaskIds.length > 1 ? cleanTaskIds : null,
    toolUseId,
    outputFile,
    command,
    agentType,
    durationMs,
    tokens,
    toolUses,
    worktreeBranch,
    worktreePath,
    producer,
    runId,
    body: detailsBody,
    note,
    hasDetails,
    copyText: copyParts.join("\n\n"),
  };
}

/** Parses a bare `<hc>…</hc>` notice (no `from="…"` attribute), e.g. `hc run --notify` / `hc wait`. */
export function parseHcNotice(text) {
  const m = BARE_HC_RE.exec(String(text ?? ""));
  if (!m) return null;
  const attrs = m[1] ?? "";
  if (/\bfrom="[^"]*"/.test(attrs)) return null;
  const inner = m[2].trim();
  if (!inner) return null;
  const lines = inner.split(/\r?\n/);
  const first = lines[0].trim();
  const rest = lines.slice(1).join("\n").trim();

  // Extract optional terminal token (e.g. `t2v9 demo exited (exit 0). Last lines:`)
  const tokMatch = /^([a-z0-9_-]+\/)?(t[a-z0-9]+)\b/i.exec(first);
  const terminalToken = tokMatch ? tokMatch[0] : null;
  const exitMatch = /\(exit\s+(-?\d+)\)/i.exec(first);
  const exitCode = exitMatch ? Number(exitMatch[1]) : null;

  let tone = "info";
  let statusLabel = null;
  if (exitCode !== null) {
    tone = exitCode === 0 ? "ok" : "error";
    statusLabel = `exit ${exitCode}`;
  } else if (/\b(?:failed|error|crashed|killed)\b/i.test(first)) {
    tone = "error";
    statusLabel = "failed";
  } else if (/\b(?:stopped|exited|ended)\b/i.test(first)) {
    tone = "info";
    statusLabel = "exited";
  }

  // Strip redundant trailing "Last lines:" and "(exit N)" from header title.
  let title = first.replace(/\.\s*Last lines:\s*$/i, "").replace(/\s*\(exit\s+-?\d+\)\.?/i, "").trim();
  if (terminalToken && title.startsWith(terminalToken)) {
    title = title.slice(terminalToken.length).replace(/^[\s:·-]+/, "").trim() || first;
  }

  return {
    envelope: "hc-notice",
    kind: "hc",
    kindLabel: "herdr-core",
    icon: "corner-up-right",
    title,
    summary: first,
    terminalToken,
    statusLabel,
    tone,
    stats: rest ? [`${rest.split("\n").length} ${rest.split("\n").length === 1 ? "line" : "lines"}`] : [],
    body: rest || null,
    note: null,
    outputFile: null,
    hasDetails: Boolean(rest),
    copyText: inner,
  };
}

/** Parses one or more `<herdr-news task="…" event="…">…</herdr-news>` notifications from Shepherdr. */
export function parseHerdrNews(text) {
  const s = String(text ?? "");
  if (!HERDR_NEWS_BLOCK_RE.test(s)) return null;
  const entries = [];
  for (const m of s.matchAll(HERDR_NEWS_ITEM_RE)) {
    const attrs = parseAttrs(m[1]);
    const body = decodeEntities(m[2].trim());
    entries.push({
      task: attrs.task || null,
      event: attrs.event || null,
      branch: attrs.branch || null,
      body,
    });
  }
  if (!entries.length) return null;
  const first = entries[0];
  const anyUrgent = entries.some((e) => e.event === "needs-you" || e.event === "failed" || e.event === "systemic");
  const tone = anyUrgent ? "warn" : "info";
  const statusLabel = first.event ? first.event.replace(/-/g, " ") : null;
  const stats = entries.length > 1 ? [`+${entries.length - 1} more`] : [];
  const copyText = entries.map((e) => [e.task ? `[${e.task}]` : null, e.event ? `(${e.event})` : null, e.body].filter(Boolean).join(" ")).join("\n");

  return {
    envelope: "herdr-news",
    kind: "news",
    kindLabel: "Shepherdr",
    icon: anyUrgent ? "alert" : "info",
    badge: first.task,
    title: first.body || first.task || "Update",
    summary: first.body,
    statusLabel,
    tone,
    stats,
    entries,
    body: entries.length > 1 ? entries.map((e) => `- ${e.task ? `**${e.task}** ` : ""}${e.event ? `(${e.event}) ` : ""}${e.body}`).join("\n") : (first.body || null),
    note: null,
    outputFile: null,
    hasDetails: entries.length > 1 || (first.body?.length ?? 0) > 72,
    copyText,
  };
}

/** Parses one or more `<herdr-setting name="…" value="…" scope="…">…</herdr-setting>` notices. */
export function parseHerdrSetting(text) {
  const s = String(text ?? "");
  if (!HERDR_SETTING_BLOCK_RE.test(s)) return null;
  const entries = [];
  for (const m of s.matchAll(HERDR_SETTING_ITEM_RE)) {
    const attrs = parseAttrs(m[1]);
    entries.push({
      name: attrs.name || "setting",
      value: attrs.value || null,
      scope: attrs.scope || null,
      body: decodeEntities(m[2].trim()),
    });
  }
  if (!entries.length) return null;
  const first = entries[0];
  const label = entries.length === 1
    ? `${first.name}${first.value ? ` → ${first.value}` : ""}`
    : `${entries.length} settings updated`;
  const stats = entries.length === 1 && first.scope ? [first.scope] : entries.length > 1 ? entries.map((e) => e.name) : [];
  const copyText = entries.map((e) => `${e.name}${e.value ? ` = ${e.value}` : ""}${e.scope ? ` (${e.scope})` : ""}: ${e.body}`).join("\n");

  return {
    envelope: "herdr-setting",
    kind: "setting",
    kindLabel: "Setting",
    icon: "sparkles",
    title: label,
    summary: first.body || label,
    statusLabel: first.value || null,
    tone: "info",
    stats,
    entries,
    body: entries.length === 1 ? (first.body || null) : entries.map((e) => `- **${e.name}**${e.value ? ` → \`${e.value}\`` : ""}${e.scope ? ` (${e.scope})` : ""}: ${e.body}`).join("\n"),
    note: null,
    outputFile: null,
    hasDetails: entries.some((e) => Boolean(e.body)),
    copyText,
  };
}

/** Parses Codex's `<send_user_message_question_reply>[…]</send_user_message_question_reply>` Q&A reply. */
export function parseCodexQuestionReply(text) {
  const m = CODEX_REPLY_RE.exec(String(text ?? ""));
  if (!m) return null;
  try {
    const rows = JSON.parse(m[1]);
    if (!Array.isArray(rows) || !rows.length) return null;
    const pairs = rows
      .filter((r) => r && typeof r.question === "string" && typeof r.answer === "string")
      .map((r) => ({ question: r.question.trim(), answer: r.answer.trim() }));
    return pairs.length ? pairs : null;
  } catch {
    return null;
  }
}

export function formatCodexRepliesText(pairs) {
  return (pairs ?? [])
    .map((p) => (pairs.length > 1 ? `Q: ${p.question}\nA: ${p.answer}` : p.answer))
    .join("\n\n");
}

/**
 * Parses a timeline user item into a compact system-event card descriptor if it is an
 * automated/system notification (`<task-notification>`, bare `<hc>`, `<herdr-news>`,
 * `<herdr-setting>`), else `null`.
 */
export function parseSystemEnvelope(it) {
  if (!it || it.kind !== "user") return null;
  if (it.from || it.source === "teammate") return null;
  const text = String(it.text ?? "");
  if (it.taskNotification || TASK_NOTIF_RE.test(text)) {
    return parseTaskNotification(text, it.taskNotification ?? null);
  }
  return parseHcNotice(text) ?? parseHerdrNews(text) ?? parseHerdrSetting(text) ?? null;
}

/** True when `it` is a system/automated envelope item rather than a human prompt. */
export function isSystemItem(it) {
  if (!it || it.kind !== "user") return false;
  return it.source === "system" || Boolean(parseSystemEnvelope(it));
}

/**
 * Human-readable provenance badge for a normal (non-teammate, non-report, non-system)
 * user bubble. Replaces generic `"from outside"` with specific caller or terminal provenance.
 */
export function provenanceLabel(it, { isTerminalView = false } = {}) {
  if (!it || it.kind !== "user") return null;
  if (it.via) {
    const via = String(it.via).trim();
    if (!via) return null;
    if (/^(?:suggestion accepted|from |via )/i.test(via)) return via;
    return `from ${via}`;
  }
  if (it.source === "external") return isTerminalView ? "from terminal" : "from outside";
  if (it.source === "extension") return "from an extension";
  if (it.source === "queued") return "queued";
  return null;
}
