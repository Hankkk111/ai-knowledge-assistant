import { describe, expect, it } from "vitest";
import { isBlankText } from "./text";

describe("isBlankText", () => {
  it.each(["", " ", "\n\t", "\u00A0", "\u0000", "\u200B", "\u00AD\uFEFF", " \u200B\u0007 "])(
    "treats %j as blank",
    (text) => {
      expect(isBlankText(text)).toBe(true);
    }
  );

  it.each(["a", " ? ", "\u200Bx", "\u0000.", "😀"])("treats %j as visible text", (text) => {
    expect(isBlankText(text)).toBe(false);
  });
});
