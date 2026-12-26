// Oh My Pi (`omp`) tool classifier (host/tools.ts ToolMap).
//
// Highlights:
// - `edit`: parses omp's `@@:open path` / `@@:find` / `@@:rep` / `@@:repn` / `@@:before` / `@@:after`
//   patch DSL into a real unified diff (`---`/`+++`/`@@`/`-`/`+`) so edit cards render
//   syntax-highlighted diffs with +N/-M counts.
// - `eval`: presents Python/JS cells as `script` detail with language badge (`py`/`js`) and title.
// - `task`: presents subagent waves as `agent` detail showing subagent names & count.
// - `read`: parses inline `:50-200`, `:-60`, `:raw` selectors cleanly.
// - `bash`: surfaces supervised `name` service launches cleanly.
// - `todo`, `ask`, `wait`, `lsp`, `ast_edit`, `debug`, `github`, `gitlab`, `checkpoint`, `rewind`,
//   `security_scan`, memory tools: crisp structured titles.
import type { Rel, ToolMap, Presented } from "../../tools.ts";
import { firstLine, str } from "../../tools.ts";

/**
 * Parses omp's `edit` input DSL (`@@:open path` + `@@:find` + `@@:rep`|`@@:repn`|`@@:before`|`@@:after`)
 * into `{ files, diff }` (a unified diff compatible with `render.ts` `diffLines`).
 */
export function parseOmpEditInput(input: string, rel: Rel = (p) => p): { files: string[]; diff: string | null } {
  const lines = input.replace(/\r\n?/g, "\n").split("\n");
  const files: string[] = [];
  const diffOut: string[] = [];

  type Op = "rep" | "repn" | "before" | "after";
  let curFile: string | null = null;
  let state: "idle" | "find" | "body" = "idle";
  let op: Op = "rep";
  let findLines: string[] = [];
  let bodyLines: string[] = [];
  let fileHeaderEmitted = false;

  const unescapeHeader = (line: string): string => (/^\\+@@:(?:open\s|find$|rep$|repn$|before$|after$)/.test(line) ? line.slice(1) : line);

  const flushHunk = () => {
    if (!curFile || state !== "body") return;
    const shown = rel(curFile);
    if (!fileHeaderEmitted) {
      diffOut.push(`--- ${shown}`, `+++ ${shown}`);
      fileHeaderEmitted = true;
    }
    diffOut.push("@@ -? +? @@");
    if (op === "before") {
      for (const l of bodyLines) diffOut.push(`+${l}`);
      for (const l of findLines) diffOut.push(` ${l}`);
    } else if (op === "after") {
      for (const l of findLines) diffOut.push(` ${l}`);
      for (const l of bodyLines) diffOut.push(`+${l}`);
    } else {
      for (const l of findLines) diffOut.push(`-${l}`);
      for (const l of bodyLines) diffOut.push(`+${l}`);
    }
    findLines = [];
    bodyLines = [];
    state = "idle";
  };

  const AT = "\x40\x40:";
  const OPEN_HDR = `${AT}open `;
  const FIND_HDR = `${AT}find`;
  const REP_OPS: Record<string, Op> = {
    [`${AT}rep`]: "rep",
    [`${AT}repn`]: "repn",
    [`${AT}before`]: "before",
    [`${AT}after`]: "after",
  };

  for (const raw of lines) {
    if (raw.startsWith(OPEN_HDR)) {
      flushHunk();
      curFile = raw.slice(OPEN_HDR.length).trim();
      if (curFile && !files.includes(curFile)) files.push(curFile);
      fileHeaderEmitted = false;
      state = "idle";
      continue;
    }
    if (raw === FIND_HDR) {
      flushHunk();
      state = "find";
      findLines = [];
      bodyLines = [];
      continue;
    }
    if (Object.hasOwn(REP_OPS, raw)) {
      if (state === "find") {
        op = REP_OPS[raw]!;
        state = "body";
        bodyLines = [];
      }
      continue;
    }
    if (state === "find") findLines.push(unescapeHeader(raw));
    else if (state === "body") bodyLines.push(unescapeHeader(raw));
  }
  flushHunk();

  return {
    files,
    diff: diffOut.length ? `${diffOut.join("\n")}\n` : null,
  };
}

/** Splits omp's inline `read` path selector (`src/foo.ts:50-120:raw`) into `{ path, range }`. */
export function parseOmpReadPath(raw: string): { path: string; range: string } {
  // Don't split URI schemes like https:// or local:// or skill://
  const schemeEnd = /^[a-z][a-z0-9+.-]*:\/\//i.exec(raw)?.[0].length ?? 0;
  const tail = raw.slice(schemeEnd);
  const m = /^(.+?)(:(?:raw:)?(?:\d+(?:[-+]\d+)?|-\d+|raw)(?:,(?:\d+(?:[-+]\d+)?))*?(?::raw)?)$/.exec(tail);
  if (!m) return { path: raw, range: "" };
  return { path: raw.slice(0, schemeEnd) + m[1]!, range: m[2]! };
}

function presentOmpTool(name: string, a: Record<string, unknown>, rel: Rel): Presented | null {
  const lower = name.toLowerCase();
  const intent = str(a.i)?.trim();

  if (lower === "edit") {
    const input = str(a.input);
    if (input) {
      const parsed = parseOmpEditInput(input, rel);
      const first = parsed.files[0] ?? "";
      const more = parsed.files.length > 1 ? ` (+${parsed.files.length - 1})` : "";
      const title = first ? `Edit ${rel(first)}${more}` : intent ? `Edit · ${intent}` : "Edit";
      return { title, detail: { type: "edit", path: first, diff: parsed.diff } };
    }
    return null;
  }

  if (lower === "read") {
    const rawPath = str(a.path) ?? "";
    const { path, range } = parseOmpReadPath(rawPath);
    return {
      title: `Read ${rel(path)}${range}`,
      detail: { type: "read", path },
    };
  }

  if (lower === "bash") {
    const cmd = str(a.command) ?? "";
    const svcName = str(a.name)?.trim();
    const title = svcName ? `$ [${svcName}] ${firstLine(cmd)}` : `$ ${firstLine(cmd)}`;
    return { title, detail: { type: "bash", command: cmd } };
  }

  if (lower === "eval") {
    const lang = str(a.language) === "js" ? "js" : "py";
    const code = str(a.code) ?? "";
    const label = str(a.title)?.trim() || intent || firstLine(code, 80) || "cell";
    return {
      title: `Eval [${lang}] ${label}`,
      detail: { type: "script", code, lang },
    };
  }

  if (lower === "task") {
    const tasks = Array.isArray(a.tasks)
      ? a.tasks.filter((t): t is Record<string, unknown> => Boolean(t) && typeof t === "object" && !Array.isArray(t))
      : [];
    const names = tasks.map((t) => str(t.name) || str(t.agent) || "task").slice(0, 4);
    const agentTypes = [...new Set(tasks.map((t) => str(t.agent) || "task"))];
    const summary = tasks.length === 1
      ? (str(tasks[0]?.name) || str(tasks[0]?.solutionSpace) || intent || "subagent")
      : tasks.length > 1
        ? `${tasks.length} subagents (${names.join(", ")}${tasks.length > 4 ? ", …" : ""})`
        : (intent || "subagent");
    return {
      title: `Task ${summary}`,
      detail: {
        type: "agent",
        description: intent || summary,
        ...(agentTypes.length === 1 ? { agentType: agentTypes[0] } : {}),
      },
    };
  }

  if (lower === "todo") {
    const op = str(a.op) ?? "update";
    const taskLabel = typeof a.task === "string"
      ? a.task
      : Array.isArray(a.task)
        ? `${a.task.length} tasks`
        : Array.isArray(a.list)
          ? `${a.list.length} phases`
          : "";
    const suffix = taskLabel ? ` · ${firstLine(taskLabel, 70)}` : intent ? ` · ${intent}` : "";
    return { title: `Todo ${op}${suffix}`, detail: { type: "generic", tool: "todo" } };
  }

  if (lower === "ask") {
    return { title: intent ? `Ask · ${intent}` : "Ask user", detail: { type: "generic", tool: "ask" } };
  }

  if (lower === "wait") {
    return { title: intent || "Wait for background jobs", detail: { type: "generic", tool: "wait" } };
  }

  if (lower === "glob") {
    const p = str(a.path) ?? ".";
    return { title: `Glob ${rel(p)}`, detail: { type: "search", tool: "glob", path: p } };
  }

  if (lower === "find") {
    const q = str(a.query) ?? str(a.pattern) ?? intent ?? "";
    return { title: `Find ${q}`.trim(), detail: { type: "search", tool: "find", ...(q ? { query: q } : {}) } };
  }

  if (lower === "ast_edit" || lower === "ast_grep" || lower === "lsp" || lower === "debug" || lower === "security_scan") {
    const label = intent || str(a.pattern) || str(a.path) || "";
    return {
      title: label ? `${name} · ${firstLine(label, 90)}` : name,
      detail: { type: "generic", tool: name },
    };
  }

  if (intent && !(lower in OMP_TOOL_NAMES)) {
    return { title: `${name} · ${firstLine(intent, 90)}`, detail: { type: "generic", tool: name } };
  }
  return null;
}

const OMP_TOOL_NAMES: ToolMap["names"] = {
  bash: "bash",
  read: "read",
  edit: "edit",
  write: "write",
  grep: "search",
  glob: "search",
  find: "search",
  ls: "search",
  web_search: "web_search",
  web_fetch: "web_fetch",
  task: "agent",
};

export const OMP_TOOLS: ToolMap = {
  names: OMP_TOOL_NAMES,
  present: presentOmpTool,
  exitCode(result, isError, output) {
    if (result && typeof result === "object" && "exitCode" in result && typeof result.exitCode === "number") {
      return result.exitCode;
    }
    const m = /\[exit code (\d+)\]/i.exec(output);
    if (m) return Number(m[1]);
    return isError ? 1 : undefined;
  },
};
