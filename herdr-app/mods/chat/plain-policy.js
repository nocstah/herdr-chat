// Generated from inapse-spaces/packages/cli/src/plain-policy.ts with esbuild (TypeScript, ES2022).
const CHECK_HEADING = /^\s*(?:#{1,6}\s+|\*\*|__)[^\p{L}\n]*(?:verification|tests?|testing|tests? run|test results?|checks?(?: run)?)[:*_\s]*$/iu;
const FAILED = /(?:\b[1-9]\d*\s+(?:tests?\s+)?(?:fail(?:ed|ing|ures?)?|errors?)\b|\b(?:tests?|checks?|build|verification|typecheck|lint|suite|command|deployment)\s+(?:has\s+)?(?:failed|failing|errored)\b|\b(?:fail(?:ed|ures?)?|errors?)\s*:\s*[1-9]\d*\b|\bexit(?:ed with)?\s+(?:code\s+)?[1-9]\d*\b|\b(?:tests?|checks?) (?:did not|didn['’]t) pass\b|\beconnrefused\b|^\s*[-*]?\s*(?:fail|error)\b|❌|✗|✘)/;
const INCOMPLETE = /\b(?:skip(?:ped)?|blocked|could not be run|did not run|timed? out|timeout|pending|unverified|untested|not (?:yet )?(?:run|verified|tested|checked|passed|passing|complete[ds]?)|incomplete|never ran|no (?:checks?|tests?) (?:were )?(?:run|ran|executed)|(?:could not|unable to|couldn['’]t|didn['’]t|haven['’]t|wasn['’]t|did not|have not|cannot|can't) (?:run|verify|complete|check|execute|test|tested|checked))\b/i;
const PASS = /\b(?:(?:[1-9]\d*|all)\s+(?:(?:unit|automated|browser|integration)\s+)?(?:(?:tests?|checks?|specs?)\s+)?pass(?:ed|ing)?|(?:tests?|checks?|build|typecheck|lint|verification)\s+(?:all\s+)?passed|all green)\b/i;
function withoutZeroCounts(line) {
  return line.replace(/\b(?:0|zero|no)\s+(?:(?:tests?|checks?)\s+)?(?:fail(?:ed|ures?)?|errors?|skipped)\b|\b(?:fail(?:ed|ures?)?|errors?|skipped)\s*:?\s*0\b/gi, "");
}
export function checkEvidence(raw) {
  let failed = false, missing = false, passed = false, ambiguous = false;
  let checkLevel = 0;
  let fence = "";
  const warnings = [];
  const counts = [];
  for (const line of raw.split(/\r?\n/)) {
    const checks = checkLevel > 0;
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (mark && mark.startsWith(fence) && line.trim() === mark) fence = "";
      else if (checks && !/^\s*!\s/.test(line) && /(?:fail|error|skip|not run|timed out)/i.test(withoutZeroCounts(line))) missing = true;
      continue;
    }
    if (mark) {
      fence = mark;
      continue;
    }
    const heading = /^\s*(#{1,6})\s/.exec(line)?.[1]?.length ?? 0;
    if (CHECK_HEADING.test(line)) {
      checkLevel = heading || 6;
      continue;
    }
    if (heading && !/\b(?:failed|blocked|skipped)\b/i.test(line)) {
      if (heading <= checkLevel) checkLevel = 0;
      continue;
    }
    const clean = withoutZeroCounts(line.replace(/[*_`]/g, "").replace(/\s+/g, " "));
    if (isDecision(line) && !INCOMPLETE.test(clean) && !FAILED.test(clean.toLowerCase())) continue;
    const test = checks || /\b(?:tests?|checks?|typecheck|verification|build|lint|suite|e2e|verified|verify|tested|testing|browser|ran|run)\b/i.test(clean);
    const bad = FAILED.test(clean.toLowerCase()) || checks && /\b(?:failed|failing|failures?|errors?)\b/i.test(clean.replace(/\b(?:error|failure|failing)[-_.][\w.-]+/gi, ""));
    const incomplete = (test || /\b(?:unverified|untested|skipped)\b/i.test(clean)) && INCOMPLETE.test(clean);
    if (/\b(?:0|zero|no)\s+(?:tests?|checks?)\s+(?:passed|ran|executed)\b/i.test(clean)) {
      missing = true;
      warnings.push(line);
      continue;
    }
    if (!bad && !incomplete && /\b(?:pass(?:ed)?|clean)\b/i.test(clean) && /\b(?:fail|failed|pending|blocked|skip|skipped|unverified)\b/i.test(clean)) ambiguous = true;
    if (bad || incomplete) {
      if (/\b[1-9]\d*\s+(?:(?:checks?|tests?)\s+)?pass(?:ed)?\b/i.test(clean)) passed = true;
      failed ||= bad;
      missing ||= incomplete;
      warnings.push(line);
    } else if ((PASS.test(clean) || checks && /\b(?:passed|(?:typecheck|lint)\s+.{0,5}clean)\s*[.!]?$/i.test(clean)) && !/\b(?:not|never|if|unless|when|until|once|before|after|must|should|need|will|would|zero|no|except|excluding|expected|assuming|previously|yesterday)\b|\b0\s+(?:(?:checks?|tests?)\s+)?pass|[?？]/i.test(clean)) {
      passed = true;
      for (const m of clean.matchAll(/\b([1-9]\d*)\s+(?:(?:checks?|tests?)\s+)?pass(?:ed)?\b/gi)) counts.push(m[1]);
    } else if (checks && clean.trim() && !/^(?:note|info)\s*:/i.test(clean) && !/^(?:[-+*\s]*|[0-9]+)$/.test(clean)) {
      ambiguous = true;
    }
  }
  const status = failed ? "failed" : missing ? passed ? "partial" : "unverified" : passed && !ambiguous ? "passed" : "unknown";
  const passLabel = counts.length === 1 ? `${counts[0]} passed.` : "Checks passed.";
  const label = {
    failed: "Some checks failed.",
    partial: "Some checks passed, others were skipped or incomplete.",
    unverified: "Checks were incomplete or not run.",
    passed: passLabel,
    unknown: null
  }[status];
  return { status, label, warnings, hasIssues: failed || missing };
}
export function isDecision(line) {
  return /[?？؟]|\b(?:approve|confirm|choose|decide|let me know|which one|your call|pick one|please|option [a-z0-9]|do not|don't|must|only if|unless|before you|warning|caution|cannot be undone|irreversible|destructive|deletes?|overwrite|not (?:yet )?(?:live|deployed|released|published|pushed|committed|implemented)|(?:not|never|hasn['’]t|haven['’]t|isn['’]t|didn['’]t|wasn['’]t) (?:been )?(?:deployed|tested|published|merged|sent|released|committed|changed|implemented)|no changes|proposed|proposal|waiting for|requires? (?:your|approval))\b/i.test(line);
}
export function preserveLiteral(prompt) {
  return /\b(?:translat\w*|verbatim|word for word|exact (?:text|wording|code|command)|(?:draft|write|rewrite|compose|generate|return|output|give me|show me|provide)\b.{0,60}\b(?:email|letter|message|draft|copy|post|announcement|poem|story|script|code|snippet|query|sql|json|yaml|csv|command|function|regex|template|translation|instructions))\b/i.test(prompt);
}
export function technicalReply(text) {
  const s = text.trim();
  if (!s) return false;
  if (/```|~~~|file:\/\/|^#{1,6}\s+(?:what (?:has )?changed|changes?|verification|tests?|checks?|testing|test results?|files? (?:changed|modified|touched)|technical details?|implementation|commands? run)\b/im.test(s)) return true;
  if (/(?:^|[\s(`])(?:~\/|\.{1,2}\/|\/)?(?:[\w.@+-]+\/)+[\w.@+-]+\.[A-Za-z][A-Za-z0-9]{0,9}\b/.test(s)) return true;
  if (/\b(?:JWT|RPC|HTTP\s*\d{3}|OOM|CORS|ETIMEDOUT|EACCES|ECONNREFUSED|segfault|deadlock|idempotent|middleware|stack trace)\b/i.test(s)) return true;
  return (s.match(/`[^`\n]+`/g)?.length ?? 0) >= 2 || s.length > 220;
}
