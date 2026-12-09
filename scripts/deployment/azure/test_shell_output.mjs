import assert from "node:assert/strict";
import test from "node:test";
import { shellOutputText } from "./rakazo/packages/adapters/src/shell-output-text.mjs";

const prefix = "[Non-text shell output; JSON-escaped UTF-16 preview follows]\n";

test("ordinary text, literal escapes and valid Unicode remain unchanged", () => {
  for (const text of ["", "normal\n\toutput", "literal \\u0000 or \\0", "醫生", "\u{1F600}", "a\r\nb"])
    assert.equal(shellOutputText(text), text);
});

test("binary and invalid Unicode previews are labelled and reversible after JSON storage", () => {
  for (const text of ["ELF\0bytes", "\0", "\uD800", "\uDFFF", "x\uD800y\uDC00", "\\u0000\0\n\"\\"] ) {
    const encoded = shellOutputText(text);
    assert.ok(encoded.startsWith(prefix));
    assert.equal(JSON.parse(encoded.slice(prefix.length)), text);
    assert.doesNotMatch(encoded, /[\u0000\uD800-\uDFFF]/u);
    assert.equal(JSON.parse(JSON.stringify({ stdout: encoded })).stdout, encoded);
    assert.equal(shellOutputText(encoded), encoded);
  }
});

test("all single UTF-16 units retain their meaning or an explicit reversible preview", () => {
  for (let unit = 0; unit <= 0xFFFF; unit++) {
    const text = String.fromCharCode(unit);
    const encoded = shellOutputText(text);
    assert.doesNotMatch(encoded, /[\u0000\uD800-\uDFFF]/u);
    assert.equal(encoded.startsWith(prefix) ? JSON.parse(encoded.slice(prefix.length)) : encoded, text);
  }
});
