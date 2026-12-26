// Parser & formatter for Oh My Pi's `ask` tool HTML `<form>` and `<booldeck>` cards.
//
// omp's `ask` tool passes one semantic HTML `<form>` string supporting:
// - Context blocks: `<p>`, `<h1>`-`<h6>`, `<ul>`/`<li>`, `<table>`, `<pre>`, `<pre class="mermaid">`, `<img src="…" alt="…">`
// - `<fieldset><legend>…</legend>` with `<input type="radio">` or `<input type="checkbox">` (each automatically gets "Other")
// - `<select name="…" [multiple]>` with `<option value="…" [selected]>`
// - Free inputs: `<input type="text|number|date|email|url" name="…" value="…" placeholder="…">`, `<textarea name="…">`
// - `<booldeck yes="…" no="…">` containing `<card name="…">` elements
//
// Zero external dependencies; completely static (strips scripts/styles/event handlers).
import type { BooldeckCard, Question } from "../types.ts";

export interface ParsedOmpAsk {
  title: string;
  questions: Question[];
  isBooldeck: boolean;
}

const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&apos;": "'",
  "&nbsp;": " ",
  "&mdash;": "—",
  "&ndash;": "–",
  "&hellip;": "…",
};

function decodeEntities(s: string): string {
  return s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|[a-z]+);/gi, (full, hex, dec) => {
    if (hex) {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : full;
    }
    if (dec) {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : full;
    }
    return ENTITIES[full.toLowerCase()] ?? full;
  });
}

function stripTags(html: string): string {
  return decodeEntities(
    html
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(?:p|div|li|tr|h[1-6]|pre)>/gi, "\n")
      .replace(/<li\b[^>]*>/gi, "• ")
      .replace(/<[^>]+>/g, ""),
  )
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function parseAttrs(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  // Skip tag name
  const firstSpace = tag.search(/\s/);
  if (firstSpace < 0) return attrs;
  const body = tag.slice(firstSpace);
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    const key = m[1]!.toLowerCase();
    const val = m[2] ?? m[3] ?? m[4] ?? "";
    attrs[key] = decodeEntities(val);
  }
  return attrs;
}

function stripDangerous(html: string): string {
  return html
    .replace(/<script\b[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[\s\S]*?<\/style>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "");
}

function extractBooldeck(html: string, fallbackTitle: string): ParsedOmpAsk | null {
  const deckMatch = /<booldeck\b([^>]*)>([\s\S]*?)<\/booldeck>/i.exec(html);
  if (!deckMatch) return null;
  const deckAttrs = parseAttrs(`<booldeck ${deckMatch[1] ?? ""}>`);
  const yesLabel = (deckAttrs.yes || "Yes").trim();
  const noLabel = (deckAttrs.no || "No").trim();
  const inner = deckMatch[2] ?? "";

  const beforeDeck = stripTags(html.slice(0, deckMatch.index));
  const title = beforeDeck.split("\n").find((l) => l.trim())?.trim() || fallbackTitle;

  const cards: BooldeckCard[] = [];
  const cardRe = /<card\b([^>]*)>([\s\S]*?)<\/card>/gi;
  let cm: RegExpExecArray | null;
  let idx = 0;
  while ((cm = cardRe.exec(inner)) !== null) {
    const attrs = parseAttrs(`<card ${cm[1] ?? ""}>`);
    const name = (attrs.name || `card_${++idx}`).trim();
    let body = cm[2] ?? "";

    // Extract optional mermaid block
    let mermaid: string | undefined;
    body = body.replace(/<pre\b([^>]*)class=["'][^"']*\bmermaid\b[^"']*["'][^>]*>([\s\S]*?)<\/pre>/i, (_m, _a, code) => {
      mermaid = decodeEntities(String(code ?? "")).trim();
      return "";
    });

    // Extract optional image
    let image: string | undefined;
    let imageAlt: string | undefined;
    body = body.replace(/<img\b([^>]*)>/i, (tag) => {
      const ia = parseAttrs(tag);
      if (ia.src) image = ia.src.trim();
      if (ia.alt) imageAlt = ia.alt.trim();
      return "";
    });

    const lines = stripTags(body).split("\n").map((l) => l.trim()).filter(Boolean);
    const cardTitle = lines[0] || name;
    const context = lines.slice(1).join("\n") || undefined;
    cards.push({
      name,
      title: cardTitle,
      ...(context ? { context } : {}),
      ...(mermaid ? { mermaid } : {}),
      ...(image ? { image } : {}),
      ...(imageAlt ? { imageAlt } : {}),
    });
  }

  if (!cards.length) return null;
  const question: Question = {
    id: "__booldeck__",
    header: `${yesLabel} / ${noLabel}`,
    question: title,
    inputType: "booldeck",
    booldeck: { yesLabel, noLabel, cards },
    options: [],
    multiSelect: false,
    allowOther: false,
  };
  return { title, questions: [question], isBooldeck: true };
}

/**
 * Parses an omp `ask` tool HTML `<form>` into structured `Question[]` for Chat View's
 * interactive card renderer.
 */
export function parseOmpAskHtml(rawHtml: string, fallbackTitle = "omp asks"): ParsedOmpAsk | null {
  const cleaned = stripDangerous(String(rawHtml ?? "")).trim();
  if (!cleaned) return null;

  const formMatch = /<form\b[^>]*>([\s\S]*?)<\/form>/i.exec(cleaned);
  const body = formMatch ? formMatch[1]! : cleaned;

  const deck = extractBooldeck(body, fallbackTitle);
  if (deck) return deck;

  // Collect leading context text before the first control/fieldset
  const firstControlIdx = body.search(/<(?:fieldset|select|textarea|input|label)\b/i);
  const leadingContext = firstControlIdx > 0 ? stripTags(body.slice(0, firstControlIdx)) : "";
  const titleLine = leadingContext.split("\n").find((l) => l.trim())?.trim() || fallbackTitle;

  const questions: Question[] = [];
  const seenGroupNames = new Set<string>();
  const radioCheckGroups = new Map<
    string,
    {
      name: string;
      header?: string;
      question: string;
      context?: string;
      multiSelect: boolean;
      options: { label: string; value: string; recommended?: boolean }[];
    }
  >();

  // 1. Parse `<fieldset>` groups first (captures `<legend>` cleanly)
  const usedSpans: [number, number][] = [];
  const fsRe = /<fieldset\b[^>]*>([\s\S]*?)<\/fieldset>/gi;
  let fsm: RegExpExecArray | null;
  while ((fsm = fsRe.exec(body)) !== null) {
    usedSpans.push([fsm.index, fsm.index + fsm[0].length]);
    const inner = fsm[1] ?? "";
    const legendMatch = /<legend\b[^>]*>([\s\S]*?)<\/legend>/i.exec(inner);
    const legend = legendMatch ? stripTags(legendMatch[1]!) : "";
    const innerWithoutLegend = legendMatch ? inner.slice(legendMatch.index + legendMatch[0].length) : inner;

    const labelRe = /<label\b[^>]*>([\s\S]*?)<\/label>/gi;
    let lm: RegExpExecArray | null;
    while ((lm = labelRe.exec(innerWithoutLegend)) !== null) {
      const labelHtml = lm[1] ?? "";
      const inputMatch = /<input\b([^>]*)>/i.exec(labelHtml);
      if (!inputMatch) continue;
      const attrs = parseAttrs(inputMatch[0]);
      const type = (attrs.type || "text").toLowerCase();
      const name = (attrs.name || "").trim();
      if (!name) continue;
      const labelText = stripTags(labelHtml.replace(inputMatch[0], "")).trim();
      if (type === "radio" || type === "checkbox") {
        let g = radioCheckGroups.get(name);
        if (!g) {
          g = {
            name,
            question: legend || name,
            multiSelect: type === "checkbox",
            options: [],
          };
          radioCheckGroups.set(name, g);
        }
        const value = attrs.value || labelText || `option_${g.options.length + 1}`;
        g.options.push({
          label: labelText || value,
          value,
          ...("checked" in attrs ? { recommended: true } : {}),
        });
      }
    }
  }

  for (const g of radioCheckGroups.values()) {
    seenGroupNames.add(g.name);
    questions.push({
      id: g.name,
      question: g.question,
      ...(questions.length === 0 && leadingContext && leadingContext !== g.question ? { context: leadingContext } : {}),
      inputType: g.multiSelect ? "checkbox" : "radio",
      options: g.options,
      multiSelect: g.multiSelect,
      allowOther: true,
    });
  }

  // Strip processed fieldsets to parse standalone controls cleanly in order
  let remainder = body;
  for (let i = usedSpans.length - 1; i >= 0; i--) {
    const [s, e] = usedSpans[i]!;
    remainder = remainder.slice(0, s) + "\n" + remainder.slice(e);
  }

  // 2. Parse `<label>`-wrapped standalone controls (`<select>`, `<textarea>`, `<input>`)
  const standaloneGroups = new Map<
    string,
    { name: string; question: string; multiSelect: boolean; options: { label: string; value: string; recommended?: boolean }[] }
  >();

  const labelRe = /<label\b[^>]*>([\s\S]*?)<\/label>/gi;
  let lm: RegExpExecArray | null;
  while ((lm = labelRe.exec(remainder)) !== null) {
    const labelHtml = lm[1] ?? "";

    // <select>
    const selMatch = /<select\b([^>]*)>([\s\S]*?)<\/select>/i.exec(labelHtml);
    if (selMatch) {
      const attrs = parseAttrs(`<select ${selMatch[1] ?? ""}>`);
      const name = (attrs.name || `select_${questions.length + 1}`).trim();
      if (seenGroupNames.has(name)) continue;
      seenGroupNames.add(name);
      const labelText = stripTags(labelHtml.replace(selMatch[0], "")).trim() || name;
      const options: { label: string; value: string; recommended?: boolean }[] = [];
      const optRe = /<option\b([^>]*)>([\s\S]*?)<\/option>/gi;
      let om: RegExpExecArray | null;
      while ((om = optRe.exec(selMatch[2] ?? "")) !== null) {
        const oa = parseAttrs(`<option ${om[1] ?? ""}>`);
        const text = stripTags(om[2] ?? "").trim();
        const value = oa.value || text;
        if (!text && !value) continue;
        options.push({ label: text || value, value, ...("selected" in oa ? { recommended: true } : {}) });
      }
      if (options.length) {
        questions.push({
          id: name,
          question: labelText,
          ...(questions.length === 0 && leadingContext ? { context: leadingContext } : {}),
          inputType: "select",
          options,
          multiSelect: "multiple" in attrs,
          allowOther: false,
        });
      }
      continue;
    }

    // <textarea>
    const taMatch = /<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/i.exec(labelHtml);
    if (taMatch) {
      const attrs = parseAttrs(`<textarea ${taMatch[1] ?? ""}>`);
      const name = (attrs.name || `text_${questions.length + 1}`).trim();
      if (seenGroupNames.has(name)) continue;
      seenGroupNames.add(name);
      const labelText = stripTags(labelHtml.replace(taMatch[0], "")).trim() || name;
      const defVal = decodeEntities(taMatch[2] ?? "").trim();
      questions.push({
        id: name,
        question: labelText,
        ...(questions.length === 0 && leadingContext ? { context: leadingContext } : {}),
        inputType: "textarea",
        ...(attrs.placeholder ? { placeholder: attrs.placeholder } : {}),
        ...(defVal ? { defaultValue: defVal } : {}),
        ...("required" in attrs ? { required: true } : {}),
        options: [],
        multiSelect: false,
        allowOther: false,
      });
      continue;
    }

    // <input>
    const inMatch = /<input\b([^>]*)>/i.exec(labelHtml);
    if (inMatch) {
      const attrs = parseAttrs(inMatch[0]);
      const type = (attrs.type || "text").toLowerCase();
      if (type === "submit" || type === "button" || type === "hidden" || type === "reset") continue;
      const name = (attrs.name || `field_${questions.length + 1}`).trim();
      const labelText = stripTags(labelHtml.replace(inMatch[0], "")).trim();
      if (type === "radio" || type === "checkbox") {
        if (seenGroupNames.has(name)) continue;
        let g = standaloneGroups.get(name);
        if (!g) {
          g = { name, question: titleLine !== fallbackTitle ? titleLine : name, multiSelect: type === "checkbox", options: [] };
          standaloneGroups.set(name, g);
        }
        const value = attrs.value || labelText || `option_${g.options.length + 1}`;
        g.options.push({ label: labelText || value, value, ...("checked" in attrs ? { recommended: true } : {}) });
      } else {
        if (seenGroupNames.has(name)) continue;
        seenGroupNames.add(name);
        const inputType = type === "number" ? "number" : "text";
        questions.push({
          id: name,
          question: labelText || name,
          ...(questions.length === 0 && leadingContext ? { context: leadingContext } : {}),
          inputType,
          ...(attrs.placeholder ? { placeholder: attrs.placeholder } : {}),
          ...(attrs.value ? { defaultValue: attrs.value } : {}),
          ...("required" in attrs ? { required: true } : {}),
          options: [],
          multiSelect: false,
          allowOther: false,
        });
      }
    }
  }

  for (const g of standaloneGroups.values()) {
    seenGroupNames.add(g.name);
    questions.push({
      id: g.name,
      question: g.question,
      ...(questions.length === 0 && leadingContext && leadingContext !== g.question ? { context: leadingContext } : {}),
      inputType: g.multiSelect ? "checkbox" : "radio",
      options: g.options,
      multiSelect: g.multiSelect,
      allowOther: true,
    });
  }

  // 3. Fallback: bare `<select>` / `<textarea>` / `<input>` not wrapped in `<label>`
  const bareSelRe = /<select\b([^>]*)>([\s\S]*?)<\/select>/gi;
  let bsm: RegExpExecArray | null;
  while ((bsm = bareSelRe.exec(remainder)) !== null) {
    const attrs = parseAttrs(`<select ${bsm[1] ?? ""}>`);
    const name = (attrs.name || "").trim();
    if (!name || seenGroupNames.has(name)) continue;
    seenGroupNames.add(name);
    const options: { label: string; value: string; recommended?: boolean }[] = [];
    const optRe = /<option\b([^>]*)>([\s\S]*?)<\/option>/gi;
    let om: RegExpExecArray | null;
    while ((om = optRe.exec(bsm[2] ?? "")) !== null) {
      const oa = parseAttrs(`<option ${om[1] ?? ""}>`);
      const text = stripTags(om[2] ?? "").trim();
      const value = oa.value || text;
      if (!text && !value) continue;
      options.push({ label: text || value, value, ...("selected" in oa ? { recommended: true } : {}) });
    }
    if (options.length) {
      questions.push({
        id: name,
        question: name,
        inputType: "select",
        options,
        multiSelect: "multiple" in attrs,
        allowOther: false,
      });
    }
  }

  if (!questions.length) return null;
  return { title: titleLine, questions, isBooldeck: false };
}

/** Maps submitted Chat View answers back to the exact `{ [name]: value }` JSON omp expects. */
export function resolveOmpAskPayload(
  questions: Question[],
  answers: Record<string, string | string[] | boolean | number>,
  notes?: Record<string, string>,
): { data: Record<string, unknown>; notes: Record<string, string> } {
  const data: Record<string, unknown> = {};
  const cleanNotes: Record<string, string> = {};
  if (notes) {
    for (const [k, v] of Object.entries(notes)) {
      if (v.trim()) cleanNotes[k] = v.trim();
    }
  }

  for (const q of questions) {
    if (q.inputType === "booldeck" && q.booldeck) {
      for (const card of q.booldeck.cards) {
        if (card.name in answers) {
          const val = answers[card.name];
          if (typeof val === "boolean") data[card.name] = val;
          else if (val === "true" || val === q.booldeck.yesLabel) data[card.name] = true;
          else if (val === "false" || val === q.booldeck.noLabel) data[card.name] = false;
        }
      }
      continue;
    }
    if (!(q.id in answers)) continue;
    const raw = answers[q.id];
    if (q.inputType === "number") {
      const n = Number(raw);
      data[q.id] = Number.isFinite(n) ? n : raw;
      continue;
    }
    if (q.options.length) {
      const mapLabel = (lbl: string): string => q.options.find((o) => o.label === lbl)?.value ?? lbl;
      if (Array.isArray(raw)) data[q.id] = raw.map(mapLabel);
      else if (typeof raw === "string") data[q.id] = mapLabel(raw);
      else data[q.id] = raw;
    } else {
      data[q.id] = raw;
    }
  }

  return { data, notes: cleanNotes };
}
