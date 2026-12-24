import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Attachments } from "../../host/attachments.ts";
import { DocPrepError, DocPrepManager, resolveAgentctl, type DocPrepRunner } from "../../host/doc-prep.ts";
// @ts-expect-error: a mod's plain JavaScript, with no declarations (it loads as is in the app)
import { chipSendPath, docChipBadge, docChipTooltip, hasConvertingDocs, isConvertibleDocPath, nextToggleMode, recommendFileMode } from "../../herdr-app/mods/chat/doc-logic.js";
// @ts-expect-error: a mod's plain JavaScript, with no declarations (it loads as is in the app)
import { attachmentsPolicyOf, withAttachmentsPolicy } from "../../herdr-app/mods/new-chat/first-face.js";

function withTemp(fn: (dir: string) => void | Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "herdr-chat-doc-prep-"));
  const finish = () => rmSync(dir, { recursive: true, force: true });
  try {
    const r = fn(dir);
    if (r && typeof (r as Promise<void>).finally === "function") return (r as Promise<void>).finally(finish);
    finish();
    return r;
  } catch (e) {
    finish();
    throw e;
  }
}

describe("doc-logic & attachments policy", () => {
  it("recommends smart per-agent modes and toggles cleanly between RAW and prepared Markdown", () => {
    assert.equal(isConvertibleDocPath("/a/spec.pdf"), true);
    assert.equal(isConvertibleDocPath("/a/spec.docx"), true);
    assert.equal(isConvertibleDocPath("/a/code.ts"), false);

    assert.equal(recommendFileMode({ path: "/a/doc.docx", agent: "claude" }), "markdown");
    assert.equal(recommendFileMode({ path: "/a/short.pdf", agent: "claude", probe: { pages: 4, pdfType: "text-native" } }), "raw");
    assert.equal(recommendFileMode({ path: "/a/big.pdf", agent: "claude", probe: { pages: 24, pdfType: "text-native" } }), "markdown");
    assert.equal(recommendFileMode({ path: "/a/scan.pdf", agent: "claude", probe: { pages: 2, pdfType: "scanned" } }), "ocr");
    assert.equal(recommendFileMode({ path: "/a/short.pdf", agent: "codex", probe: { pages: 4, pdfType: "text-native" } }), "markdown");
    assert.equal(recommendFileMode({ path: "/a/short.pdf", agent: "pi", probe: { pages: 4, pdfType: "text-native" } }), "markdown");
    assert.equal(
      recommendFileMode({ path: "/a/scan.pdf", agent: "claude", probe: { pages: 2, pdfType: "scanned" }, policy: { pdf: "raw" } }),
      "raw",
    );

    const chip: any = {
      kind: "file",
      label: "scan.pdf",
      path: "/a/scan.pdf",
      rawPath: "/a/scan.pdf",
      preparedPath: "/tmp/att/1-scan.md",
      convertible: true,
      docMode: "ocr",
      probe: { pages: 3, pdfType: "scanned" },
    };
    assert.equal(chipSendPath(chip), "/tmp/att/1-scan.md");
    assert.equal(docChipBadge(chip)?.label, "OCR");
    assert.equal(nextToggleMode(chip), "raw");
    assert.match(docChipTooltip(chip), /Prepared Markdown/);

    chip.docMode = "raw";
    assert.equal(chipSendPath(chip), "/a/scan.pdf");
    assert.equal(docChipBadge(chip)?.label, "RAW");
    assert.equal(nextToggleMode(chip), "ocr");

    chip.converting = true;
    chip.docStage = "ocr";
    chip.docPage = 2;
    chip.docTotal = 5;
    assert.equal(hasConvertingDocs([chip]), true);
    assert.equal(docChipBadge(chip)?.label, "OCR 2/5");
    assert.equal(nextToggleMode(chip), "raw");
  });

  it("persists and normalizes attachments policy in first-face settings helpers", () => {
    const def = attachmentsPolicyOf(null);
    assert.deepEqual(def, { pdf: "auto", office: "markdown", images: "raw", autoOcrWhenPaused: "tesseract", pdfAutoPageThreshold: 12 });
    const next = withAttachmentsPolicy({ claude: { face: "chat" } }, { pdf: "raw", autoOcrWhenPaused: "ask" });
    assert.equal(next.claude.face, "chat");
    assert.equal(next.attachments.pdf, "raw");
    assert.equal(next.attachments.office, "markdown");
    assert.equal(next.attachments.autoOcrWhenPaused, "ask");
  });
});

describe("Attachments preview & DocPrepManager", () => {
  it("scopes readPreview strictly to this chat's attachments folder and cleans up prepared files", () =>
    withTemp((dir) => {
      const att = new Attachments(join(dir, "att-1"));
      const outside = join(dir, "secret.txt");
      writeFileSync(outside, "top-secret");
      assert.throws(() => att.readPreview(outside), /attachments folder/);

      const prepared = att.newPreparedPath("report.pdf");
      writeFileSync(prepared, "# Report\n\nHello world\n", { mode: 0o600 });
      const prev = att.readPreview(prepared, 10);
      assert.equal(prev.truncated, true);
      assert.equal(prev.text, "# Report\n\n");
      att.remove(prepared);
      assert.equal(existsSync(prepared), false);
    }));

  it("streams progress, returns prepared path, and cancels cleanly on abort", () =>
    withTemp(async (dir) => {
      const att = new Attachments(join(dir, "att-2"));
      const src = join(dir, "sample.pdf");
      writeFileSync(src, "%PDF-1.4\n");

      const events: string[] = [];
      const runner: DocPrepRunner = {
        async probe() {
          return { ok: true, available: true, pages: 2, pdfType: "scanned", recommendedMode: "ocr" };
        },
        async convert(input, outPath, signal, onProgress) {
          onProgress({ jobId: input.jobId, stage: "ocr", page: 1, total: 2, engine: "basalt:qwen4" });
          if (input.mode === "tesseract") {
            await new Promise<void>((res, rej) => {
              const t = setTimeout(res, 1500);
              signal.addEventListener("abort", () => {
                clearTimeout(t);
                rej(new DocPrepError("Document conversion cancelled.", "cancelled"));
              });
            });
          }
          writeFileSync(outPath, "# Prepared\n", { mode: 0o600 });
          return {
            ok: true,
            rawPath: input.path,
            path: outPath,
            mode: input.mode,
            effectiveMode: "ocr",
            converter: "markitdown-ocr",
            engine: "basalt:qwen4",
            pages: 2,
            ocrPages: 2,
            chars: 11,
            bytes: 11,
            cached: false,
            truncated: false,
            durationMs: 25,
            preview: "# Prepared\n",
          };
        },
      };

      const mgr = new DocPrepManager({ attachments: att, runner });
      const res = await mgr.prepare({ path: src, mode: "ocr", jobId: "j1", agent: "claude" }, (ev) => {
        events.push(`${ev.stage}:${ev.page}/${ev.total}`);
      });
      assert.equal(res.ok, true);
      assert.equal(existsSync(res.path), true);
      assert.deepEqual(events, ["ocr:1/2"]);

      // Cancellation removes partial output and rejects with cancelled code
      const slow = mgr.prepare({ path: src, mode: "tesseract", jobId: "j2", agent: "claude" }, () => {});
      setTimeout(() => mgr.cancel("j2"), 30);
      await assert.rejects(slow, (err: any) => err instanceof DocPrepError && err.code === "cancelled");
    }));
});

describe("resolveAgentctl", () => {
  it("takes the environment's agentctl, else the one Inapse Spaces was installed with, else ~/.local/bin or PATH", () => withTemp((dir) => {
    assert.equal(resolveAgentctl(dir, { HOME: dir }), "agentctl");
    mkdirSync(join(dir, ".local", "bin"), { recursive: true });
    writeFileSync(join(dir, ".local", "bin", "agentctl"), "");
    assert.equal(resolveAgentctl(null, { HOME: dir }), join(dir, ".local", "bin", "agentctl"));
    mkdirSync(join(dir, "mods", "inapse-spaces"), { recursive: true });
    writeFileSync(join(dir, "mods", "inapse-spaces", "config.json"), JSON.stringify({ agentctl: "/custom/agentctl" }));
    assert.equal(resolveAgentctl(dir, { HOME: dir }), "/custom/agentctl");
    assert.equal(resolveAgentctl(dir, { HOME: dir, HERDR_CHAT_AGENTCTL: "/env/agentctl" }), "/env/agentctl");
  }));
});
