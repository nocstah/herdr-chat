// host/ansi.ts: a tool's output with its escapes → styled spans.
import { test } from "node:test";
import assert from "node:assert/strict";
import { stripAnsi, toSpans } from "../../host/ansi.ts";

test("text without escapes is one span, whatever its length; none is no span", () => {
  assert.deepEqual(toSpans(""), []);
  const long = "a line\twith a tab, é, 漢字 and 😀\n".repeat(20_000);
  assert.deepEqual(toSpans(long), [{ text: long }]);
});

test("every control character but the newline and the tab is dropped, alone or among text", () => {
  for (let c = 0; c < 0xa0; c++) {
    const ch = String.fromCharCode(c);
    const kept = ch === "\n" || ch === "\t" || (c >= 0x20 && c !== 0x7f && c !== 0x9b);
    if (c === 0x1b || c === 0x9b) continue; // the escapes' own: below
    assert.equal(stripAnsi(`ab${ch}cd`), kept ? `ab${ch}cd` : "abcd", `U+${c.toString(16)}`);
    assert.deepEqual(toSpans(ch), kept ? [{ text: ch }] : [], `U+${c.toString(16)} alone`);
  }
});

test("colors, styles and the escapes that draw nothing", () => {
  assert.deepEqual(toSpans("plain \x1b[1;31mred\x1b[0m plain"), [{ text: "plain " }, { text: "red", fg: "ansi1", bold: true }, { text: " plain" }]);
  assert.deepEqual(toSpans("\x9b32mgreen\x9bm."), [{ text: "green", fg: "ansi2" }, { text: "." }], "the one-character CSI");
  assert.deepEqual(toSpans("a\x1b[2Kb\x1b]0;title\x07c\x1b]8;;u\x1b\\d\x1b(Be\x1b7f\r\n"), [{ text: "abcdef\n" }], "runs in one style join");
  assert.deepEqual(toSpans("\x1b[31ma\x1b[31mb"), [{ text: "ab", fg: "ansi1" }]);
  assert.deepEqual(toSpans("cut \x1b[3"), [{ text: "cut " }], "an escape cut off");
  assert.deepEqual(toSpans("end\x1b"), [{ text: "end" }]);
});
