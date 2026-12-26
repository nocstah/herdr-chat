// Pure helpers for the plan strip's open/collapsed state above the composer.
// Kept free of gpui-kit / herdr imports so Node unit tests exercise it directly.

/**
 * Whether a newly appearing plan's steps area starts expanded for `provider`.
 *
 * @param {string | null | undefined} provider
 * @returns {boolean}
 */
export function defaultPlanOpen(provider) {
  return provider === "antigravity" || provider === "codex" || provider === "omp";
}

/**
 * Whether `next` carries on `prev` (at least one step text kept), as the host's markers count it.
 *
 * @param {any} prev
 * @param {any} next
 * @returns {boolean}
 */
export function samePlan(prev, next) {
  const prevSteps = prev?.steps;
  const nextSteps = next?.steps;
  return Boolean(prevSteps?.length && nextSteps?.length) && nextSteps.some((x) => prevSteps.some((y) => y.text === x.text));
}

/**
 * Next open state for the plan strip after a state snapshot/patch.
 * Preserves the user's open/collapsed choice while the same plan stays active,
 * resets to `defaultPlanOpen(provider)` when a new plan appears, and returns
 * `false` when no plan steps are present.
 *
 * @param {any} prevPlan
 * @param {any} nextPlan
 * @param {boolean} currentOpen
 * @param {string | null | undefined} provider
 * @returns {boolean}
 */
export function nextPlanOpen(prevPlan, nextPlan, currentOpen, provider) {
  if (!nextPlan?.steps?.length) return false;
  if (samePlan(prevPlan, nextPlan)) return Boolean(currentOpen);
  return defaultPlanOpen(provider);
}

/**
 * Presentation state for the plan strip above the composer.
 * Distinguishes live execution from waiting-for-input and stopped/idle runs when steps remain unfinished,
 * so a stale `in_progress` checklist never looks like work is still running.
 *
 * @param {{ done: number, total: number, completed: number, skipped: number, failed: number, finished: boolean }} progress
 * @param {{ working?: boolean, blocked?: boolean }} [run]
 * @returns {{ idle: boolean, waiting: boolean, countLabel: string, barTone: "done" | "failed" | "waiting" | "idle" | "active" }}
 */
export function planStripState(progress, { working = true, blocked = false } = {}) {
  const { done, total, completed, skipped, failed, finished } = progress;
  const waiting = !finished && !working && Boolean(blocked);
  const idle = !finished && !working && !waiting;
  const countLabel = finished
    ? (skipped > 0 ? `${completed}/${total} done` : `${total}/${total} done`)
    : waiting
      ? `${done}/${total} · waiting`
      : idle
        ? `${done}/${total} · idle`
        : `${done}/${total}`;
  const barTone = finished ? "done" : failed > 0 ? "failed" : waiting ? "waiting" : idle ? "idle" : "active";
  return { idle, waiting, countLabel, barTone };
}
