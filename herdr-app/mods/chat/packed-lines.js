// A finished tool's coloured output and diff, kept as text until something draws or copies them.
//
// Each line is an array of {text, fg} spans, and in the heap all of a window's mods share (256 MB) those small
// objects take about six times their JSON: 256 KB of output, what a snapshot carries, is 1.7 MB as objects and
// 0.26 MB as text (measured in Herdr's engine 2026-12-26). Every opened chat kept its own for as long as its tab
// was open, although a card shows them only while it is expanded.
//
// `outputLines` and `detail.diffLines` read as before. While anyone still holds the lines (an expanded card's
// view does), every read gives that same array, which main.js linesIdOf and the views' caches go by.

const MIN_LINES = 4; // fewer lines are smaller than the packing
const RECENT = 8; // lines nothing holds between two draws, such as a preview's, aren't parsed for each one

/** @type {any[][]} the lines read last, newest at the end */
const recent = [];

function keepRecent(lines) {
  const at = recent.indexOf(lines);
  if (at >= 0) recent.splice(at, 1);
  recent.push(lines);
  if (recent.length > RECENT) recent.shift();
  return lines;
}

function pack(holder, key) {
  const lines = holder?.[key];
  if (!Array.isArray(lines) || lines.length < MIN_LINES) return;
  const text = JSON.stringify(lines);
  /** @type {WeakRef<any[]> | null} */
  let read = null;
  Object.defineProperty(holder, key, {
    enumerable: true, // a spread copy or JSON of the item still carries them
    configurable: true,
    get() {
      let out = read?.deref();
      if (!out) {
        out = JSON.parse(text);
        read = new WeakRef(out);
      }
      return keepRecent(out);
    },
    set(value) {
      Object.defineProperty(holder, key, { value, enumerable: true, configurable: true, writable: true });
    },
  });
}

const packed = (holder, key) => Boolean(holder && Object.getOwnPropertyDescriptor(holder, key)?.get);

/** Packs a tool item's lines in place; one still running changes with every patch and stays as it is. */
export function packToolLines(it) {
  if (it?.kind !== "tool" || it.status === "pending" || it.status === "running" || it.streaming === true) return it;
  if (!packed(it, "outputLines")) pack(it, "outputLines");
  if (!packed(it.detail, "diffLines")) pack(it.detail, "diffLines");
  return it;
}
