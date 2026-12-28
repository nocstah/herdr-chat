// Pure parser and formatter for Oh My Pi (`omp`) advisor `custom_message` entries
// (`customType: "advisor"`). Extracts structured notes from `details.notes` with
// `<advisory ...>...</advisory>` XML fallback, strips LLM-only system preambles,
// and decodes XML entities safely in a single pass.
import type { AdvisorData, AdvisorNote, AdvisorSeverity } from "../types.ts";

const ADVISORY_TAG_RE = /<advisory\b([^>]*)>([\s\S]*?)<\/advisory>/gi;
const ATTR_RE = /\b([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const XML_ENTITY_RE = /&(?:(lt|gt|quot|apos|amp)|#(\d+)|#x([0-9a-fA-F]+));/g;
const DELAYED_PREAMBLE_RE = /(?:aggregated review from other models|delayed feedback|arrive outdated)/i;
const MAX_NOTES = 64;

const VALID_SEVERITIES = new Set<AdvisorSeverity>(["blocker", "concern", "nit", "note"]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

/** Single-pass XML/HTML entity decoder (avoids double-unescaping `&amp;lt;`). */
export function decodeXmlEntities(raw: string): string {
  if (!raw || !raw.includes("&")) return raw;
  return raw.replace(XML_ENTITY_RE, (whole, named?: string, dec?: string, hex?: string) => {
    if (named) {
      switch (named) {
        case "lt": return "<";
        case "gt": return ">";
        case "quot": return '"';
        case "apos": return "'";
        case "amp": return "&";
      }
    }
    const code = dec ? Number.parseInt(dec, 10) : hex ? Number.parseInt(hex, 16) : NaN;
    if (Number.isInteger(code) && code >= 0 && code <= 0x10ffff) {
      try {
        return String.fromCodePoint(code);
      } catch {
        return whole;
      }
    }
    return whole;
  });
}

function normalizeSeverity(raw: unknown): AdvisorSeverity {
  if (typeof raw !== "string") return "note";
  const lower = raw.trim().toLowerCase() as AdvisorSeverity;
  return VALID_SEVERITIES.has(lower) ? lower : "note";
}

function normalizeAdvisorName(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === "default") return undefined;
  return trimmed;
}

function nonNegInt(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) return Math.trunc(raw);
  if (typeof raw === "string" && /^\s*\d+\s*$/.test(raw)) {
    const n = Number.parseInt(raw.trim(), 10);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return undefined;
}

function parseAttrs(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  ATTR_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ATTR_RE.exec(raw)) !== null) {
    const key = m[1]!.toLowerCase();
    const val = m[2] ?? m[3] ?? "";
    out[key] = decodeXmlEntities(val);
  }
  return out;
}

function normalizeNote(raw: Record<string, unknown>): AdvisorNote | null {
  if (typeof raw.note !== "string") return null;
  const note = raw.note.replace(/\r\n?/g, "\n").trim();
  if (!note) return null;
  const severity = normalizeSeverity(raw.severity);
  const advisor = normalizeAdvisorName(raw.advisor);
  const turn = nonNegInt(raw.turn);
  const turnsAgo = nonNegInt(raw.turnsAgo ?? raw.turns_ago);
  return {
    note,
    severity,
    ...(advisor ? { advisor } : {}),
    ...(turn !== undefined ? { turn } : {}),
    ...(turnsAgo !== undefined && turnsAgo > 0 ? { turnsAgo } : {}),
  };
}

/** Parses `<advisory ...>...</advisory>` blocks out of raw omp advisor content. */
export function parseAdvisoryXml(rawContent: string): AdvisorData | null {
  const text = String(rawContent ?? "").replace(/\r\n?/g, "\n");
  if (!text.trim()) return null;

  const notes: AdvisorNote[] = [];
  let firstTagIndex = -1;
  ADVISORY_TAG_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ADVISORY_TAG_RE.exec(text)) !== null) {
    if (firstTagIndex === -1) firstTagIndex = m.index;
    const attrs = parseAttrs(m[1] ?? "");
    const body = decodeXmlEntities(m[2] ?? "").trim();
    if (!body) continue;
    const severity = normalizeSeverity(attrs.severity);
    const advisor = normalizeAdvisorName(attrs.advisor);
    const turn = nonNegInt(attrs.turn);
    const turnsAgo = nonNegInt(attrs.turns_ago ?? attrs.turnsago);
    notes.push({
      note: body,
      severity,
      ...(advisor ? { advisor } : {}),
      ...(turn !== undefined ? { turn } : {}),
      ...(turnsAgo !== undefined && turnsAgo > 0 ? { turnsAgo } : {}),
    });
    if (notes.length >= MAX_NOTES) break;
  }

  if (!notes.length) return null;
  const preamble = firstTagIndex > 0 ? text.slice(0, firstTagIndex) : "";
  const delayed = DELAYED_PREAMBLE_RE.test(preamble) || notes.some((n) => (n.turnsAgo ?? 0) > 0);
  return delayed ? { notes, delayed: true } : { notes };
}

/**
 * Formats structured advisor notes into clean, human-readable text (free of raw XML
 * and LLM system preambles) for search indexing, CLI output, and older clients.
 */
export function formatAdvisorText(data: AdvisorData): string {
  const notes = data.notes ?? [];
  if (!notes.length) return "";
  return notes
    .map((n) => {
      const tags: string[] = [];
      if (n.severity !== "note" || notes.length > 1) tags.push(n.severity);
      if (n.advisor) tags.push(n.advisor);
      if (n.turnsAgo !== undefined && n.turnsAgo > 0) tags.push(`T-${n.turnsAgo}`);
      const prefix = tags.length ? `[${tags.join(" · ")}] ` : "";
      return `${prefix}${n.note}`;
    })
    .join("\n\n");
}

/**
 * Parses an omp `custom_message` with `customType: "advisor"` from its structured
 * `details.notes` (preferred) or raw `<advisory>` XML `content` (fallback).
 */
export function parseOmpAdvisorMessage(
  details: unknown,
  rawContent: string,
): { advisor: AdvisorData; text: string } | null {
  const raw = String(rawContent ?? "").replace(/\r\n?/g, "\n");
  let notes: AdvisorNote[] = [];

  if (isRecord(details) && Array.isArray(details.notes)) {
    for (const item of details.notes) {
      if (!isRecord(item)) continue;
      const parsed = normalizeNote(item);
      if (parsed) {
        notes.push(parsed);
        if (notes.length >= MAX_NOTES) break;
      }
    }
  }

  let delayed = DELAYED_PREAMBLE_RE.test(raw);

  if (!notes.length) {
    const fromXml = parseAdvisoryXml(raw);
    if (fromXml) {
      notes = fromXml.notes;
      delayed = delayed || Boolean(fromXml.delayed);
    }
  }

  if (!notes.length) {
    const plain = raw.trim();
    if (!plain) return null;
    notes = [{ note: plain, severity: "note" }];
  }

  if (notes.some((n) => (n.turnsAgo ?? 0) > 0)) delayed = true;
  const advisor: AdvisorData = delayed ? { notes, delayed: true } : { notes };
  return { advisor, text: formatAdvisorText(advisor) };
}
