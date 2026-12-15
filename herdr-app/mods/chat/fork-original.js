// Pure launch-argument builder for reopening the pre-fork (original) session in a background sibling tab.

/**
 * Builds the `run("tab.new", ...)` argument object for reopening the pre-fork session
 * in an unfocused sibling tab in the same space, or null when the plan isn't usable.
 *
 * @param {any} plan - `ForkOriginalPlan` returned by the host's `fork` op
 * @param {{
 *   space?: string | null,
 *   tabName?: string | null,
 *   fallbackCwd?: string | null,
 *   fallbackProvider?: string | null,
 *   mod?: string,
 *   chatId?: string,
 *   hostEnv?: any,
 * }} o
 * @returns {{ args: Record<string, any>, wake: boolean } | null}
 */
export function buildOriginalTabCommand(plan, o = {}) {
  const sp = o.space ?? null;
  const tabName = typeof o.tabName === "string" && o.tabName.trim() ? o.tabName.trim() : null;
  if (plan?.kind === "terminal" && Array.isArray(plan.argv) && plan.argv.length) {
    const dir = plan.folder ?? o.fallbackCwd ?? null;
    const name = tabName || plan.name || o.fallbackProvider || "agent";
    return {
      wake: true,
      args: {
        name,
        ...(sp ? { space: sp } : {}),
        ...(dir ? { folder: dir } : {}),
        argv: plan.argv,
        focus: false,
      },
    };
  }
  if (plan?.kind === "chat" && typeof plan.session === "string" && plan.session.trim()) {
    const provider = plan.provider || o.fallbackProvider || "pi";
    const cwd = plan.cwd ?? o.fallbackCwd ?? null;
    const name = tabName || provider;
    return {
      wake: false,
      args: {
        name,
        ...(sp ? { space: sp } : {}),
        mod: o.mod || "chat",
        focus: false,
        props: {
          chat: o.chatId,
          provider,
          ...(cwd ? { cwd } : {}),
          session: plan.session,
          ...(o.hostEnv ? { hostEnv: o.hostEnv } : {}),
        },
      },
    };
  }
  return null;
}
