// Dual-mode document preparation logic for Chat view composer attachments
// (Microsoft MarkItDown + markitdown-ocr vs direct raw binary).
// Kept free of gpui-kit / herdr imports so Node unit tests exercise it directly.

export const PDF_EXTS = new Set([".pdf"]);
export const OFFICE_EXTS = new Set([
  ".docx", ".doc", ".pptx", ".ppt", ".xlsx", ".xls",
  ".odt", ".ods", ".odp", ".epub", ".rtf", ".msg",
]);
export const IMAGE_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tif", ".tiff", ".heic", ".heif",
]);
export const CONVERTIBLE_EXTS = new Set([...PDF_EXTS, ...OFFICE_EXTS]);

export const ATTACHMENTS_POLICY_SHARED = "herdr-chat.attachments-policy";
export const PDF_POLICY_MODES = ["auto", "raw", "markdown", "ocr"];
export const OFFICE_POLICY_MODES = ["markdown", "raw"];
export const PAUSED_OCR_MODES = ["tesseract", "ask", "off"];

export const DEFAULT_ATTACHMENTS_POLICY = {
  pdf: "auto",
  office: "markdown",
  images: "raw",
  autoOcrWhenPaused: "tesseract",
  pdfAutoPageThreshold: 12,
};

export function extOfPath(path) {
  const base = String(path ?? "").replace(/\\/g, "/").split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

export function isPdfPath(path) {
  return PDF_EXTS.has(extOfPath(path));
}

export function isOfficePath(path) {
  return OFFICE_EXTS.has(extOfPath(path));
}

export function isImagePath(path) {
  return IMAGE_EXTS.has(extOfPath(path));
}

export function isConvertibleDocPath(path) {
  return CONVERTIBLE_EXTS.has(extOfPath(path));
}

export function normalizeAttachmentsPolicy(raw) {
  const p = raw && typeof raw === "object" ? raw : {};
  const pdf = PDF_POLICY_MODES.includes(p.pdf) ? p.pdf : DEFAULT_ATTACHMENTS_POLICY.pdf;
  const office = OFFICE_POLICY_MODES.includes(p.office) ? p.office : DEFAULT_ATTACHMENTS_POLICY.office;
  const images = p.images === "ocr" ? "ocr" : "raw";
  const autoOcrWhenPaused = PAUSED_OCR_MODES.includes(p.autoOcrWhenPaused)
    ? p.autoOcrWhenPaused
    : DEFAULT_ATTACHMENTS_POLICY.autoOcrWhenPaused;
  const threshold = Number(p.pdfAutoPageThreshold);
  const pdfAutoPageThreshold = Number.isFinite(threshold) && threshold >= 1 && threshold <= 500
    ? Math.round(threshold)
    : DEFAULT_ATTACHMENTS_POLICY.pdfAutoPageThreshold;
  return { pdf, office, images, autoOcrWhenPaused, pdfAutoPageThreshold };
}

function normalizeAgent(agent) {
  const a = String(agent ?? "").trim().toLowerCase();
  if (a === "claude" || a === "claude-code") return "claude";
  if (a === "antigravity" || a === "agy") return "antigravity";
  if (a === "codex") return "codex";
  if (a === "omp" || a === "oh-my-pi") return "omp";
  if (a === "pi") return "pi";
  return "other";
}

/**
 * Recommends the initial attachment mode ("raw" | "markdown" | "ocr") for a file chip
 * based on file extension, target agent, fast probe metadata, and user policy.
 */
export function recommendFileMode({ path, agent = "claude", probe = null, policy = null }) {
  const pol = normalizeAttachmentsPolicy(policy);
  const ag = normalizeAgent(agent);

  if (isImagePath(path)) {
    return pol.images === "ocr" ? "ocr" : "raw";
  }

  if (isOfficePath(path)) {
    return pol.office === "raw" ? "raw" : "markdown";
  }

  if (isPdfPath(path)) {
    const nativePdf = ag === "claude" || ag === "antigravity";
    const pdfType = probe?.pdfType ?? null;
    const pages = typeof probe?.pages === "number" ? probe.pages : null;
    if (!nativePdf) {
      return pdfType === "scanned" || pdfType === "mixed" ? "ocr" : "markdown";
    }
    if (pol.pdf === "raw") return "raw";
    if (pol.pdf === "markdown") return "markdown";
    if (pol.pdf === "ocr") return "ocr";
    // auto:
    if (pdfType === "scanned" || pdfType === "mixed") return "ocr";
    if (pages !== null && pages > pol.pdfAutoPageThreshold) return "markdown";
    return "raw";
  }

  return "raw";
}

/**
 * Resolves the exact file path to send to the agent for a composer file chip:
 * prepared Markdown path when in prepared mode, else the original raw binary path.
 */
export function chipSendPath(chip) {
  if (!chip) return "";
  if (chip.docMode && chip.docMode !== "raw" && chip.preparedPath) {
    return chip.preparedPath;
  }
  return chip.rawPath || chip.path || "";
}

/**
 * Preferred prepared mode when toggling a chip from `raw` to prepared Markdown.
 */
export function preferredPreparedMode(chip) {
  if (isImagePath(chip?.rawPath || chip?.path)) return "ocr";
  const pdfType = chip?.probe?.pdfType ?? null;
  if (pdfType === "scanned" || pdfType === "mixed") return "ocr";
  if (chip?.lastPreparedMode && chip.lastPreparedMode !== "raw") return chip.lastPreparedMode;
  return "auto";
}

/**
 * Next mode when clicking the compact inline pill on a convertible chip (1-click RAW <-> MD/OCR).
 */
export function nextToggleMode(chip) {
  if (chip?.converting) return "raw";
  if (chip?.docMode && chip.docMode !== "raw") return "raw";
  return preferredPreparedMode(chip);
}

/**
 * Compact badge text and semantic tone ("muted" | "accent" | "warn" | "error") for a file chip.
 */
export function docChipBadge(chip) {
  if (!chip || !chip.convertible) return null;
  if (chip.probing) return { label: "…", tone: "muted", spinning: true };
  if (chip.converting) {
    if (chip.docStage === "waking") return { label: "Waking AI…", tone: "muted", spinning: true };
    if (chip.docStage === "ocr" && chip.docPage && chip.docTotal) {
      return { label: `OCR ${chip.docPage}/${chip.docTotal}`, tone: "accent", spinning: true };
    }
    if (chip.docStage === "ocr") return { label: "OCR…", tone: "accent", spinning: true };
    return { label: "MD…", tone: "muted", spinning: true };
  }
  if (chip.docError) {
    if (chip.docErrorCode === "local_ai_paused") return { label: "AI paused", tone: "warn", spinning: false };
    return { label: "Failed", tone: "error", spinning: false };
  }
  if (chip.docMode === "tesseract") return { label: "OCR · CPU", tone: "accent", spinning: false };
  if (chip.docMode === "ocr") return { label: "OCR", tone: "accent", spinning: false };
  if (chip.docMode === "markdown") return { label: "MD", tone: "accent", spinning: false };
  return { label: "RAW", tone: "muted", spinning: false };
}

/**
 * Tooltip explaining the chip's current preparation state and how to switch modes.
 */
export function docChipTooltip(chip) {
  if (!chip) return "";
  if (chip.pending) return `Uploading ${chip.label}…`;
  if (!chip.convertible) return chip.path || chip.label || "";
  if (chip.converting) {
    const step = chip.docStage === "waking"
      ? "Waking Local AI…"
      : chip.docPage && chip.docTotal
        ? `OCR page ${chip.docPage}/${chip.docTotal}…`
        : "Preparing Markdown with MarkItDown…";
    return `${chip.label} · ${step} Click badge to cancel and send RAW binary`;
  }
  if (chip.docError) {
    return `${chip.label} · ${chip.docError} · Click chip for options or RAW`;
  }
  const parts = [chip.label];
  if (typeof chip.probe?.pages === "number") {
    parts.push(`${chip.probe.pages}p${chip.probe.pdfType && chip.probe.pdfType !== "unknown" ? ` ${chip.probe.pdfType}` : ""}`);
  }
  if (chip.docMode && chip.docMode !== "raw") {
    const via = chip.docEngine ? ` via ${chip.docEngine}` : "";
    const ocrNote = chip.docOcrPages ? ` (${chip.docOcrPages} OCR)` : "";
    parts.push(`Prepared Markdown${via}${ocrNote}`);
    parts.push("Click chip to preview · Click badge to switch to RAW binary");
  } else {
    parts.push("Sending raw binary directly");
    parts.push("Click badge to prepare via MarkItDown · Click chip for options");
  }
  return parts.join(" · ");
}

/** True when any file chip is currently being prepared and should block send until done or switched to RAW. */
export function hasConvertingDocs(chips) {
  return (chips ?? []).some((ch) => ch && ch.kind === "file" && Boolean(ch.converting || ch.probing));
}
