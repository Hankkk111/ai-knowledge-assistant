import { test } from "node:test";
import assert from "node:assert/strict";
import { isBlankText } from "../../src/text";

test("isBlankText is true for empty text and whitespace only", () => {
  for (const text of ["", " ", "\n\t ", "\u00A0", "\u3000"]) {
    assert.equal(isBlankText(text), true, JSON.stringify(text));
  }
});

test("isBlankText is true for text made only of control or format characters", () => {
  for (const text of ["\u0000", "\u0007\u0000 ", "\u200B", "\u00AD\uFEFF", " \u200B\u0000\n"]) {
    assert.equal(isBlankText(text), true, JSON.stringify(text));
  }
});

test("isBlankText is false as soon as there is one visible character", () => {
  for (const text of ["a", " ? ", "\u200Bx", "\u0000.", "😀", "中"]) {
    assert.equal(isBlankText(text), false, JSON.stringify(text));
  }
});
