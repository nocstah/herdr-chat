// Pure parser & presentation helpers for Oh My Pi (`omp`) advisor outputs
// (`kind: "custom"`, `customType: "advisor"` or raw `<advisory ...>` XML from older hosts).
// Kept free of gpui-kit / herdr imports so Node unit tests exercise it directly.

export const ADVISOR_FOLD_LIMIT = 3;
export const SEVERITY_RANK = ["blocker", "concern", "nit", "note"];

const ADVISORY_TAG_RE = /<advisory\b([^>]*)>([\s\S]*?)<\/advisory>/gi;
const ATTR_RE = /\b([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const XML_ENTITY_RE = /&(?:(lt|gt|quot|apos|amp)|#(\d+)|#x([0-9a-fA-F]+));/g;
const DELAYED_PREAMBLE_RE = /(?:aggregated review from other models|delayed feedback|arrive outdated)/i;
const VALID_SEVERITIES = new Set(SEVERITY_RANK);
const MAX_NOTES = 64;

/** Single-pass XML/HTML entity decoder (avoids double-unescaping `&amp;lt;`). */
export function decodeXmlEntities(raw) {
  const s = String(raw ?? "");
  if (!s || !s.includes("&")) return s;
  return s.replace(XML_ENTITY_RE, (whole, named, dec, hex) => {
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

function normalizeSeverity(raw) {
  if (typeof raw !== "string") return "note";
  const lower = raw.trim().toLowerCase();
  return VALID_SEVERITIES.has(lower) ? lower : "note";
}

function normalizeAdvisorName(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === "default") return null;
  return trimmed;
}

function nonNegInt(raw) {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) return Math.trunc(raw);
  if (typeof raw === "string" && /^\s*\d+\s*$/.test(raw)) {
    const n = Number.parseInt(raw.trim(), 10);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return null;
}

function parseAttrs(raw) {
  const out = {};
  ATTR_RE.lastIndex = 0;
  let m;
  while ((m = ATTR_RE.exec(String(raw ?? ""))) !== null) {
    out[m[1].toLowerCase()] = decodeXmlEntities(m[2] ?? m[3] ?? "");
  }
  return out;
}

function normalizeNote(raw) {
  if (!raw || typeof raw !== "object" || typeof raw.note !== "string") return null;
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
    ...(turn !== null ? { turn } : {}),
    ...(turnsAgo !== null && turnsAgo > 0 ? { turnsAgo } : {}),
  };
}

/** Parses `<advisory ...>...</advisory>` blocks out of raw omp advisor text. */
export function parseAdvisoryXml(rawText) {
  const text = String(rawText ?? "").replace(/\r\n?/g, "\n");
  if (!text.trim()) return null;

  const notes = [];
  let firstTagIndex = -1;
  ADVISORY_TAG_RE.lastIndex = 0;
  let m;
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
      ...(turn !== null ? { turn } : {}),
      ...(turnsAgo !== null && turnsAgo > 0 ? { turnsAgo } : {}),
    });
    if (notes.length >= MAX_NOTES) break;
  }

  if (!notes.length) return null;
  const preamble = firstTagIndex > 0 ? text.slice(0, firstTagIndex) : "";
  const delayed = DELAYED_PREAMBLE_RE.test(preamble) || notes.some((n) => (n.turnsAgo ?? 0) > 0);
  return { notes, delayed };
}

/** Formats parsed advisor notes into clean, copy-ready Markdown text (no raw XML or preamble). */
export function formatAdvisorCopyText(notes) {
  if (!Array.isArray(notes) || !notes.length) return "";
  return notes
    .map((n) => {
      const tags = [];
      if (n.severity && (n.severity !== "note" || notes.length > 1)) tags.push(n.severity);
      if (n.advisor) tags.push(n.advisor);
      if (n.turnsAgo != null && n.turnsAgo > 0) tags.push(`T-${n.turnsAgo}`);
      const prefix = tags.length ? `[${tags.join(" · ")}] ` : "";
      return `${prefix}${n.note}`;
    })
    .join("\n\n");
}

/** Human-readable tooltip explaining a delayed advisor note's age (`turnsAgo` / `turn`). */
export function advisorAgeTooltip(note) {
  if (!note || note.turnsAgo == null || !(note.turnsAgo > 0)) return null;
  const ago = `${note.turnsAgo} ${note.turnsAgo === 1 ? "turn" : "turns"} ago`;
  const atTurn = note.turn != null ? ` (turn ${note.turn})` : "";
  return `Delayed advisor note — issued ${ago}${atTurn}`;
}

/** True when `customType` is an omp advisor report panel (e.g. `Advisor Status` from `/advisor status`). */
export function isAdvisorReportType(customType) {
  if (typeof customType !== "string") return false;
  const s = customType.trim();
  return /^advisor\b/i.test(s) && s.toLowerCase() !== "advisor";
}

/**
 * Parses a timeline `custom` item into a structured advisor descriptor, or returns `null`
 * for non-advisor custom items. Supports both host-parsed `it.advisor` payloads and legacy
 * raw `<advisory ...>` XML strings from already-running hosts.
 *
 * @param {any} it
 */
export function parseAdvisorItem(it) {
  if (!it || it.kind !== "custom") return null;
  const customType = String(it.customType ?? "").trim().toLowerCase();
  const rawText = String(it.text ?? "").replace(/\r\n?/g, "\n");

  let notes = [];
  let delayed = false;

  if (it.advisor && typeof it.advisor === "object" && Array.isArray(it.advisor.notes)) {
    for (const raw of it.advisor.notes) {
      const n = normalizeNote(raw);
      if (n) {
        notes.push(n);
        if (notes.length >= MAX_NOTES) break;
      }
    }
    delayed = Boolean(it.advisor.delayed);
  }

  if (!notes.length) {
    const xmlParsed = parseAdvisoryXml(rawText);
    if (xmlParsed) {
      notes = xmlParsed.notes;
      delayed = xmlParsed.delayed;
    } else if (customType === "advisor") {
      const plain = rawText.trim();
      if (!plain) return null;
      notes = [{ note: plain, severity: "note" }];
      delayed = DELAYED_PREAMBLE_RE.test(plain);
    } else {
      return null;
    }
  }

  if (!notes.length) return null;
  if (notes.some((n) => (n.turnsAgo ?? 0) > 0)) delayed = true;

  const counts = [];
  for (const sev of SEVERITY_RANK) {
    const count = notes.filter((n) => n.severity === sev).length;
    if (count > 0) counts.push({ severity: sev, count });
  }
  const topSeverity = counts[0]?.severity ?? "note";

  const advisorNames = new Set(notes.map((n) => n.advisor).filter(Boolean));
  const sharedAdvisor = advisorNames.size === 1 && notes.every((n) => n.advisor)
    ? [...advisorNames][0]
    : null;
  const multiAdvisor = advisorNames.size > 1 || (advisorNames.size === 1 && !sharedAdvisor);
  const copyText = formatAdvisorCopyText(notes);
  const hasRawOriginal = Boolean(rawText.trim() && rawText.trim() !== copyText.trim());

  return {
    notes,
    delayed,
    topSeverity,
    counts,
    sharedAdvisor,
    multiAdvisor,
    copyText,
    hasRawOriginal,
  };
}
