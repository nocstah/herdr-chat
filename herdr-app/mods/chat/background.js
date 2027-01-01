// The background strip's words (chrome.js backgroundStrip draws them): what the agent runs in the background, as
// Claude Code's agents panel shows it under its prompt (protocol.md v3.8, state.background). No GPUI here, so tests
// read it.

// As the TUI writes a time: "45s", "10m42s", "1h02m", "2d03h".
export function bgElapsed(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const pad = (n) => String(n).padStart(2, "0");
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${pad(s % 60)}s`;
  if (s < 86400) return `${Math.floor(s / 3600)}h${pad(Math.floor((s % 3600) / 60))}m`;
  return `${Math.floor(s / 86400)}d${pad(Math.floor((s % 86400) / 3600))}h`;
}

// As the TUI writes tokens: "950", "303.0k", "1.2m".
export function bgTokens(n) {
  if (n == null || !(n > 0)) return null;
  if (n < 1000) return String(Math.round(n));
  if (n < 1e6) return `${(n / 1000).toFixed(1)}k`;
  if (n < 1e9) return `${(n / 1e6).toFixed(1)}m`;
  return `${(n / 1e9).toFixed(1)}b`;
}

const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;

// The strip's heading, like the TUI's footer: "1 background agent", "3 background tasks · 1 shell".
export function bgSummary(b) {
  if (!b) return "";
  const running = b.tasks.filter((x) => x.state === "running");
  const agents = running.filter((x) => x.kind === "agent").length;
  const runs = running.filter((x) => x.kind === "workflow").length;
  const parts = [];
  if (agents && runs) parts.push(plural(agents + runs, "background task"));
  else if (agents) parts.push(plural(agents, "background agent"));
  else if (runs) parts.push(plural(runs, "workflow"));
  if (b.shells) parts.push(plural(b.shells, "shell"));
  if (b.monitors) parts.push(plural(b.monitors, "monitor"));
  if (!parts.length) {
    const ended = b.tasks.length;
    return ended ? `${plural(ended, "background task")} ended` : "";
  }
  return parts.join(" · ");
}

export const BG_NAME_MAX = 180;
export const BG_BAR_W = 48;
export const BG_ELAPSED_W = 48;
export const BG_TOKENS_W = 68;

const posInt = (v) => {
  const n = typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : 0;
  return n > 0 ? n : 0;
};

const nonNegInt = (v) => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0);

// Compact aggregate rollup shown on the strip's header only while folded.
// Sums running workflow done/total (omitted if any running workflow lacks a positive integer total, so partial runs
// never display an understated denominator), running workflow failures, and known tokens across running tasks.
export function bgFoldedRollup(b) {
  if (!b?.tasks?.length) return null;
  const running = b.tasks.filter((x) => x.state === "running");
  if (!running.length) return null;
  const runs = running.filter((x) => x.kind === "workflow");
  let ratio = null;
  let failed = 0;
  if (runs.length) {
    let doneSum = 0;
    let totalSum = 0;
    let allKnownTotal = true;
    for (const r of runs) {
      const tot = posInt(r.total);
      const d = nonNegInt(r.done);
      const f = nonNegInt(r.failed);
      failed += tot > 0 ? Math.min(Math.max(0, tot - Math.min(tot, d)), f) : f;
      if (tot > 0) {
        doneSum += Math.min(tot, d);
        totalSum += tot;
      } else {
        allKnownTotal = false;
      }
    }
    if (allKnownTotal && totalSum > 0) ratio = `${doneSum}/${totalSum}`;
  }
  let tokenSum = 0;
  let anyTokens = false;
  for (const t of running) {
    if (typeof t.tokens === "number" && Number.isFinite(t.tokens) && t.tokens > 0) {
      tokenSum += t.tokens;
      anyTokens = true;
    }
  }
  const tokens = anyTokens ? bgTokens(tokenSum) : null;
  if (!ratio && !failed && !tokens) return null;
  return { ratio, failed, tokens: tokens ? `↓ ${tokens}` : null };
}

// Each row's parts. `now` is the host's time now (state.background.at, moved on by the time since it came). A shell
// (a command Claude Code runs, v3.9) shows its command as its title and its last output line as what it does now.
export function bgRows(b, now) {
  if (!b) return [];
  return b.tasks.map((x) => {
    const end = x.endedAt ?? now;
    const time = bgElapsed(end - x.startedAt);
    const tokens = bgTokens(x.tokens);
    const totalInt = x.kind === "workflow" ? posInt(x.total) : 0;
    const total = totalInt > 0 ? totalInt : null;
    const done = total !== null ? Math.min(total, nonNegInt(x.done)) : null;
    const rawFailed = nonNegInt(x.failed);
    const failed = total !== null ? Math.min(Math.max(0, total - done), rawFailed) : rawFailed;
    const ratio = total !== null ? `${done}/${total}` : null;
    const meta = [];
    if (ratio) meta.push(ratio);
    if (failed) meta.push(`${failed} failed`);
    if (x.state !== "running") meta.push(x.state);
    meta.push(time);
    if (tokens) meta.push(`↓ ${tokens} tokens`);
    return {
      id: x.id, kind: x.kind, state: x.state,
      name: x.name,
      title: x.kind === "workflow" ? "" : x.title ?? "",
      command: x.kind === "shell" || x.kind === "monitor",
      activity: x.state === "running" ? x.activity ?? "" : "",
      worktree: x.worktree ?? null,
      done,
      failed,
      total,
      ratio,
      progress: total !== null ? Math.min(1, done / total) : null,
      elapsed: time,
      tokensLabel: tokens ? `↓ ${tokens}` : null,
      meta: meta.join(" · "),
    };
  });
}

// Pixel widths for a workflow progress bar: completed (`doneW`) then failed (`failedW`), clamped to [0, width].
// Floors total before positive check so fractional <1 totals never yield 0/0 or NaN. Never counts failures as done.
export function bgBarSegments(done, failed, total, width = BG_BAR_W) {
  const tot = posInt(Number(total));
  if (tot <= 0) return null;
  const w = Number.isFinite(width) && width > 0 ? Math.floor(width) : BG_BAR_W;
  const d = Math.min(tot, nonNegInt(Number(done)));
  const f = Math.min(Math.max(0, tot - d), nonNegInt(Number(failed)));
  const doneW = Math.round((w * d) / tot);
  const failedW = Math.max(0, Math.round((w * (d + f)) / tot) - doneW);
  return { doneW, failedW, done: d, failed: f, total: tot };
}

function outputLines(output, max) {
  const lines = (output ?? "").replace(/\n+$/, "").split("\n");
  return (lines.length === 1 && !lines[0] ? [] : lines).slice(-max).map((text) => ({ kind: "output", text }));
}

function stepLines(steps, max) {
  return (steps ?? []).slice(-max).map((s) => ({
    kind: s.kind,
    text: s.kind === "text" ? s.text.split("\n").find((l) => l.trim())?.trim() ?? "" : s.text,
  }));
}

// An opened row's lines (protocol v3.9 background_detail): a command's last `max` output lines, an agent's last steps
// (a tool call's title, or its words' first line), a run's agents with optional phase, live tool call and elapsed.
// Falls back to steps/output when a provider (e.g. OMP) sends workflow/agent details without `agents`/`steps`.
export function bgDetailLines(d, max = 14, now = null) {
  if (!d) return [];
  if (d.kind === "shell" || d.kind === "monitor") return outputLines(d.output, max);
  if (d.kind === "agent") {
    if (d.steps?.length) return stepLines(d.steps, max);
    if (typeof d.output === "string" && d.output.trim()) return outputLines(d.output, max);
    return [];
  }
  if (d.agents?.length) {
    const parentRunning = d.state == null || d.state === "running";
    const hasNow = typeof now === "number" && Number.isFinite(now);
    return d.agents.map((a) => {
      const state = !parentRunning && a.state === "running"
        ? (d.state === "failed" ? "failed" : "stopped")
        : a.state;
      const live = parentRunning && state === "running";
      const phase = typeof a.phase === "string" && a.phase.trim() ? a.phase.trim() : null;
      const activity = live && typeof a.activity === "string" && a.activity.trim() ? a.activity.trim() : null;
      const elapsed = live && hasNow && typeof a.startedAt === "number" && Number.isFinite(a.startedAt)
        ? bgElapsed(now - a.startedAt)
        : null;
      return {
        kind: state,
        text: a.label || "agent",
        ...(phase ? { phase } : {}),
        ...(activity ? { activity } : {}),
        ...(elapsed ? { elapsed } : {}),
      };
    });
  }
  if (d.steps?.length) return stepLines(d.steps, max);
  if (typeof d.output === "string" && d.output.trim()) return outputLines(d.output, max);
  return [];
}

function hasOutputText(s) {
  if (typeof s !== "string" || !s.length) return false;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) !== 10) return true;
  return false;
}

// Allocation-free check used during render so we don't scan or format large output buffers just to show/hide Copy.
export function bgDetailCanCopy(d) {
  if (!d || d.error) return false;
  if (d.kind === "shell" || d.kind === "monitor") {
    return Boolean((typeof d.title === "string" && d.title.trim()) || hasOutputText(d.output));
  }
  if (d.agents?.length || d.steps?.length) return true;
  return hasOutputText(d.output);
}

// Plain-text copy of the detail buffer (invoked on click only; never touches raw answers or debug dumps).
// Note: for shells/monitors with `cut: true`, `d.output` is the host's tail buffer (up to 48 KB), which may include
// more lines than the 12-line preview box while excluding earlier truncated output.
export function bgDetailCopyText(d, now = null) {
  if (!d || d.error) return "";
  if (d.kind === "shell" || d.kind === "monitor") {
    const out = (d.output ?? "").replace(/\n+$/, "");
    const cmd = typeof d.title === "string" && d.title.trim() ? `$ ${d.title.trim()}` : "";
    return [cmd, out].filter(Boolean).join("\n");
  }
  if (d.kind !== "agent" && d.agents?.length) {
    const lines = bgDetailLines(d, 40, now);
    return lines.map((l) => {
      const mark = l.kind === "done" ? "[done]" : l.kind === "failed" ? "[failed]" : l.kind === "stopped" ? "[stopped]" : "[running]";
      const head = l.phase ? `${mark} ${l.phase} · ${l.text}` : `${mark} ${l.text}`;
      return [head, l.activity, l.elapsed].filter(Boolean).join(" — ");
    }).join("\n");
  }
  if (d.steps?.length) {
    return stepLines(d.steps, 40).map((l) => (l.kind === "tool" ? `• ${l.text}` : l.text)).join("\n");
  }
  const out = (d.output ?? "").replace(/\n+$/, "");
  return out;
}

// What an opened row says when it has nothing to show yet.
export function bgDetailEmpty(d) {
  if (!d) return "Reading…";
  if (d.error) return d.error;
  if (d.kind === "shell" || d.kind === "monitor") return d.state === "running" ? "No output yet" : "No output";
  if (d.kind === "agent") return "No steps yet";
  return "No agents yet";
}

// The tick that moves the times on: while something runs, once a second.
export function bgTicking(b) {
  return Boolean(b?.tasks?.some((x) => x.state === "running"));
}

// Logical width of the background strip inside the chat column, matching main.js's pad() + COL_MAX math at any zoom.
export function bgStripWidth(view, zoom = 1) {
  const rawW = Number(view?.width);
  const z = Number.isFinite(Number(zoom)) && Number(zoom) > 0 ? Number(zoom) : 1;
  if (!Number.isFinite(rawW) || rawW <= 0) return 0;
  const pad = typeof view?.pad === "function" ? Number(view.pad()) : (rawW < 600 ? 12 : 24);
  const safePad = Number.isFinite(pad) && pad >= 0 ? pad : 24;
  return Math.max(0, Math.floor(Math.min(800, rawW / z) - 2 * safePad));
}

// Maximum width for a background row's name column, leaving room for the bar and stats on narrow splits.
export function bgNameMaxWidth(colW) {
  const w = Number(colW);
  return Number.isFinite(w) && w > 0 ? Math.max(24, Math.min(BG_NAME_MAX, Math.floor(w * 0.28))) : BG_NAME_MAX;
}

// Rows whose name sits right before a workflow progress bar (no command icon or separate title in between).
export function bgAlignsProgressRow(r) {
  return Boolean(r && !r.command && !r.title && (r.progress !== null || r.kind === "workflow"));
}

// Shared mono column width for workflow done/total fractions ("4/5" -> 28px, "12/20" -> 41px, capped at 56px).
export function bgRatioWidth(rows) {
  let chars = 0;
  for (const r of rows ?? []) {
    if (typeof r?.ratio === "string" && r.ratio.length > chars) chars = r.ratio.length;
  }
  return chars > 0 ? Math.max(28, Math.min(56, chars * 7 + 6)) : 0;
}

// Calibrated 12px sans-serif width estimate used on the first frame before GPUI's layout measurement arrives.
export function bgEstimateNameWidth(name) {
  let units = 0;
  for (const ch of String(name ?? "")) {
    if ("ilI1!.,:'|· ".includes(ch)) units += 0.32;
    else if ("fjrt()[]-_/".includes(ch)) units += 0.40;
    else if ("mwMW@…".includes(ch)) units += 0.80;
    else if (ch.charCodeAt(0) > 0x2ff) units += 0.96;
    else if (ch >= "A" && ch <= "Z") units += 0.66;
    else units += 0.56;
  }
  return Math.ceil(units * 12);
}

// Shared name-column width so stacked workflow rows line up their progress bars (and the activity beside them).
// Returns null when fewer than two aligned rows are shown or none carries a progress bar, so a lone workflow keeps
// its natural width. Uses exact GPUI measurements from `measured` once known and falls back to `bgEstimateNameWidth`.
export function bgProgressNameWidth(rows, measured = null, { maxW = BG_NAME_MAX } = {}) {
  if (!Array.isArray(rows) || rows.length < 2) return null;
  const cap = Number.isFinite(maxW) && maxW > 0 ? Math.floor(maxW) : BG_NAME_MAX;
  const aligned = rows.filter(bgAlignsProgressRow);
  if (aligned.length < 2 || !aligned.some((r) => r.progress !== null)) return null;
  let widest = 0;
  for (const r of aligned) {
    const name = String(r.name ?? "");
    if (!name) continue;
    const m = measured instanceof Map
      ? measured.get(name)
      : (measured && Object.hasOwn(measured, name) ? measured[name] : undefined);
    const w = Number.isFinite(m) && m > 0 ? Math.ceil(m + 0.5) : bgEstimateNameWidth(name);
    if (w > widest) widest = w;
  }
  return widest > 0 ? Math.min(cap, widest) : null;
}

// Keep all currently visible aligned workflow names in `nameWidths`, pruning departed names oldest-first past `limit`.
export function bgPruneNameWidths(nameWidths, rows, limit = 64) {
  if (!(nameWidths instanceof Map) || nameWidths.size <= limit) return;
  const active = new Set();
  for (const r of rows ?? []) {
    if (bgAlignsProgressRow(r) && r.name) active.add(r.name);
  }
  for (const key of nameWidths.keys()) {
    if (nameWidths.size <= limit) break;
    if (!active.has(key)) nameWidths.delete(key);
  }
}

// Responsive column budget for backgroundStrip rows: accounts for borders + gutter + row padding (stripW - 26),
// budgets trailing stats first, drops least-critical columns progressively on narrow panes (<460 tokens,
// <340 activity/worktree, <290 elapsed, <250 bar), drops redundant state text before failure text when tight,
// and computes a safe `maxNameW` + shared `nameColW` that never overflows even at ~200px.
export function bgRowLayout(rows, { stripW = 0, nameWidths = null, barW = BG_BAR_W } = {}) {
  const w = Number.isFinite(Number(stripW)) && Number(stripW) > 0 ? Math.floor(Number(stripW)) : 0;
  const wide = w === 0;
  const list = Array.isArray(rows) ? rows : [];
  const hasTokens = list.some((r) => Boolean(r?.tokensLabel));
  const hasFailed = list.some((r) => (r?.failed ?? 0) > 0);
  const hasEndedState = list.some((r) => r?.state && r.state !== "running");
  const showTokens = hasTokens && (wide || w >= 460);
  const showActivity = wide || w >= 340;
  const showElapsed = wide || w >= 290;
  const showBar = wide || w >= 250;
  const ratioW = bgRatioWidth(list);
  const hasRatio = ratioW > 0;
  let maxNameW = BG_NAME_MAX;
  let showFailedText = wide;
  let showStateText = wide;
  if (w > 0) {
    const innerW = Math.max(0, w - 26); // border_1 (2) + #bg-rows pr(4) + row px(10) (20)
    let baseFixed = 12 + 7; // bullet + gap
    if (hasRatio) baseFixed += 7 + (showBar ? barW + 4 : 0) + ratioW;
    if (showElapsed) baseFixed += 7 + BG_ELAPSED_W;
    if (showTokens) baseFixed += 7 + BG_TOKENS_W;
    const activityMin = showActivity ? 7 + 48 : 7; // breathing room for activity vs spacer gap
    const availForName = Math.max(24, innerW - baseFixed - activityMin);
    maxNameW = showActivity
      ? Math.max(24, Math.min(BG_NAME_MAX, Math.floor(w * 0.28), availForName))
      : Math.max(24, Math.min(BG_NAME_MAX, availForName));
    const nameBudget = Math.min(maxNameW, bgProgressNameWidth(list, nameWidths, { maxW: maxNameW }) ?? maxNameW);
    let rem = innerW - baseFixed - nameBudget - 7; // remaining width for failure/state badges + activity
    // Show failure text before state text; drop state text first (already encoded by the bullet icon).
    const failedCost = hasFailed ? 56 + 7 : 0; // "1 failed" + gap
    const stateCost = hasEndedState ? 52 + 7 : 0; // "stopped" + gap
    showFailedText = showActivity && rem >= failedCost + (showActivity ? 28 : 0);
    if (showFailedText) rem -= failedCost;
    showStateText = showActivity && rem >= stateCost + (showActivity ? 28 : 0);
  }
  const nameColW = bgProgressNameWidth(list, nameWidths, { maxW: maxNameW });
  return {
    stripW: w,
    maxNameW,
    nameColW,
    ratioW,
    showBar,
    showElapsed,
    showTokens,
    showActivity,
    showFailedText,
    showStateText,
    hasTokens,
  };
}
