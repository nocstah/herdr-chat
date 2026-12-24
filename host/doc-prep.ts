// Host-side document probe & MarkItDown OCR preparation: delegates to OmaRelay's
// `agentctl doc probe` and `agentctl doc convert` on the host machine, keeping prepared
// Markdown files inside the chat's own Attachments folder (0600, auto-cleaned on detach/sweep)
// and streaming per-page progress to connected clients.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { Attachments } from "./attachments.ts";

export type DocMode = "auto" | "markitdown" | "ocr" | "tesseract";
export type DocPausedPolicy = "tesseract" | "ask" | "off";

export type DocProbeInfo = {
  ok: boolean;
  available: boolean;
  path?: string;
  name?: string;
  ext?: string;
  kind?: string;
  convertible?: boolean;
  sizeBytes?: number;
  pages?: number | null;
  pdfType?: string | null;
  recommendedMode?: "raw" | "markdown" | "ocr" | "tesseract";
  reason?: string;
  error?: string;
};

export type DocProgress = {
  jobId: string;
  stage: string;
  page?: number;
  total?: number;
  engine?: string;
};

export type DocPrepareResult = {
  ok: true;
  rawPath: string;
  path: string;
  mode: DocMode;
  effectiveMode: "markdown" | "ocr" | "tesseract";
  converter: string;
  engine: string;
  pages: number | null;
  ocrPages: number;
  chars: number;
  bytes: number;
  cached: boolean;
  truncated: boolean;
  durationMs: number;
  fallbackReason?: string;
  preview: string;
};

export type DocPrepareInput = {
  path: string;
  mode: DocMode;
  jobId: string;
  agent?: string | null;
  pausedPolicy?: DocPausedPolicy;
  allowWake?: boolean;
  maxPages?: number;
  dpi?: number;
};

export type DocPrepRunner = {
  probe(path: string, agent: string | null, signal: AbortSignal): Promise<DocProbeInfo>;
  convert(
    input: DocPrepareInput,
    outPath: string,
    signal: AbortSignal,
    onProgress: (ev: DocProgress) => void,
  ): Promise<DocPrepareResult>;
};

export class DocPrepError extends Error {
  readonly code: string;
  constructor(message: string, code = "convert_failed") {
    super(message);
    this.name = "DocPrepError";
    this.code = code;
  }
}

function parseLastJson(text: string): Record<string, unknown> | null {
  const lines = text.trim().split("\n").filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(lines[i]!);
      if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
    } catch {}
  }
  return null;
}

function defaultRunner(agentctl: string): DocPrepRunner {
  return {
    probe(path: string, agent: string | null, signal: AbortSignal): Promise<DocProbeInfo> {
      return new Promise((resolve) => {
        const args = ["doc", "probe", path, "--json"];
        if (agent) args.push("--agent", agent);
        const child = spawn(agentctl, args, { stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "";
        let settled = false;
        const done = (info: DocProbeInfo) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          resolve(info);
        };
        const kill = () => {
          try {
            child.kill("SIGTERM");
          } catch {}
        };
        const onAbort = () => {
          kill();
          done({ ok: false, available: false, error: "cancelled" });
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
        const timer = setTimeout(() => {
          kill();
          done({ ok: false, available: false, error: "probe timed out" });
        }, 10_000);
        timer.unref();
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (c: string) => {
          stdout += c;
        });
        child.on("error", () => done({ ok: false, available: false }));
        child.on("close", (code) => {
          const parsed = parseLastJson(stdout);
          if (code === 0 && parsed?.ok === true) {
            done({ ...(parsed as unknown as DocProbeInfo), ok: true, available: true });
          } else {
            done({ ok: false, available: false, error: typeof parsed?.error === "string" ? parsed.error : undefined });
          }
        });
      });
    },

    convert(
      input: DocPrepareInput,
      outPath: string,
      signal: AbortSignal,
      onProgress: (ev: DocProgress) => void,
    ): Promise<DocPrepareResult> {
      return new Promise((resolve, reject) => {
        const args = [
          "doc",
          "convert",
          input.path,
          "--mode",
          input.mode,
          "--out",
          outPath,
          "--progress",
          "--json",
        ];
        if (input.agent) args.push("--agent", input.agent);
        if (input.pausedPolicy) args.push("--paused-policy", input.pausedPolicy);
        if (input.allowWake) args.push("--allow-wake");
        if (typeof input.maxPages === "number" && input.maxPages > 0) args.push("--max-pages", String(Math.round(input.maxPages)));
        if (typeof input.dpi === "number" && input.dpi > 0) args.push("--dpi", String(Math.round(input.dpi)));

        const child = spawn(agentctl, args, { stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "";
        let stderrBuf = "";
        let stderrTail = "";
        let settled = false;

        const kill = () => {
          try {
            child.kill("SIGTERM");
          } catch {}
          setTimeout(() => {
            try {
              if (!child.killed) child.kill("SIGKILL");
            } catch {}
          }, 1500).unref();
        };

        const cleanup = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
        };

        const onAbort = () => {
          kill();
          if (!settled) {
            settled = true;
            cleanup();
            reject(new DocPrepError("Document conversion cancelled.", "cancelled"));
          }
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });

        const timer = setTimeout(() => {
          kill();
          if (!settled) {
            settled = true;
            cleanup();
            reject(new DocPrepError("Document conversion timed out.", "convert_failed"));
          }
        }, 300_000);
        timer.unref();

        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (c: string) => {
          stdout += c;
        });

        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (c: string) => {
          stderrBuf += c;
          let idx = stderrBuf.indexOf("\n");
          while (idx >= 0) {
            const line = stderrBuf.slice(0, idx).trim();
            stderrBuf = stderrBuf.slice(idx + 1);
            if (line.startsWith("{") && line.endsWith("}")) {
              try {
                const ev = JSON.parse(line) as { stage?: unknown; page?: unknown; total?: unknown; engine?: unknown };
                if (typeof ev.stage === "string") {
                  onProgress({
                    jobId: input.jobId,
                    stage: ev.stage,
                    ...(typeof ev.page === "number" ? { page: ev.page } : {}),
                    ...(typeof ev.total === "number" ? { total: ev.total } : {}),
                    ...(typeof ev.engine === "string" ? { engine: ev.engine } : {}),
                  });
                }
              } catch {
                stderrTail = `${stderrTail}\n${line}`.slice(-500);
              }
            } else if (line) {
              stderrTail = `${stderrTail}\n${line}`.slice(-500);
            }
            idx = stderrBuf.indexOf("\n");
          }
        });

        child.on("error", (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new DocPrepError(`Could not run agentctl doc: ${err.message}`, "not_installed"));
        });

        child.on("close", (code) => {
          if (settled) return;
          settled = true;
          cleanup();
          const parsed = parseLastJson(stdout);
          if (code === 0 && parsed?.ok === true) {
            resolve(parsed as unknown as DocPrepareResult);
            return;
          }
          const msg =
            (typeof parsed?.error === "string" && parsed.error) ||
            stderrTail.trim() ||
            `Document preparation failed (exit ${code ?? 1})`;
          const inferredCode =
            typeof parsed?.code === "string"
              ? parsed.code
              : /Local AI is paused/i.test(msg)
                ? "local_ai_paused"
                : /not installed/i.test(msg)
                  ? "not_installed"
                  : /vision/i.test(msg)
                    ? "no_vision_backend"
                    : "convert_failed";
          reject(new DocPrepError(msg, inferredCode));
        });
      });
    },
  };
}

/** Resolves OmaRelay's `agentctl` binary from env override, inapse-spaces config.json, ~/.local/bin, or PATH. */
export function resolveAgentctl(appHome: string | null, env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.HERDR_CHAT_AGENTCTL?.trim();
  if (fromEnv) return fromEnv;
  if (appHome) {
    try {
      const raw = readFileSync(join(appHome, "mods", "inapse-spaces", "config.json"), "utf8");
      const parsed = JSON.parse(raw) as { agentctl?: unknown };
      if (typeof parsed?.agentctl === "string" && parsed.agentctl.trim()) return parsed.agentctl.trim();
    } catch {}
  }
  const localBin = join(env.HOME || homedir(), ".local", "bin", "agentctl");
  if (existsSync(localBin)) return localBin;
  return "agentctl";
}

export class DocPrepManager {
  private readonly attachments: Attachments;
  private readonly runner: DocPrepRunner;
  private readonly jobs = new Map<string, AbortController>();

  constructor(opts: { attachments: Attachments; appHome?: string | null; runner?: DocPrepRunner }) {
    this.attachments = opts.attachments;
    this.runner = opts.runner ?? defaultRunner(resolveAgentctl(opts.appHome ?? null));
  }

  async probe(path: string, agent: string | null): Promise<DocProbeInfo> {
    if (!path) return { ok: false, available: false, error: "No file path given" };
    const ac = new AbortController();
    return this.runner.probe(path, agent, ac.signal);
  }

  async prepare(
    input: DocPrepareInput,
    onProgress: (ev: DocProgress) => void,
  ): Promise<DocPrepareResult> {
    if (!input.path) throw new DocPrepError("No file path given", "invalid_input");
    const jobId = input.jobId || `doc-${Date.now()}`;
    // Cancel any previous job with the same id
    this.cancel(jobId);
    const ac = new AbortController();
    this.jobs.set(jobId, ac);
    const outPath = this.attachments.newPreparedPath(basename(input.path) || "document");
    try {
      return await this.runner.convert({ ...input, jobId }, outPath, ac.signal, onProgress);
    } catch (err) {
      try {
        rmSync(outPath, { force: true });
      } catch {}
      throw err;
    } finally {
      if (this.jobs.get(jobId) === ac) this.jobs.delete(jobId);
    }
  }

  cancel(jobId: string): { cancelled: boolean } {
    const ac = this.jobs.get(jobId);
    if (!ac) return { cancelled: false };
    this.jobs.delete(jobId);
    ac.abort();
    return { cancelled: true };
  }

  cancelAll(): void {
    for (const ac of this.jobs.values()) ac.abort();
    this.jobs.clear();
  }
}
