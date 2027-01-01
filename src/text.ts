/**
 * Matches text with no visible content: only whitespace, control characters
 * (category Cc, e.g. NUL or BEL, which JSON clients can send as \u0000
 * escapes and which render as nothing or as a replacement box) and Unicode
 * format characters (category Cf, e.g. U+200B ZERO WIDTH SPACE), all of
 * which trim() leaves in place.
 */
const BLANK_TEXT = /^[\s\p{Cc}\p{Cf}]*$/u;

/**
 * True when `text` would look empty to a reader (see BLANK_TEXT). Shared by
 * the /chat handler (blank queries and chunks) and the Bedrock answer parser
 * (blank answers), so all of them agree on what counts as blank.
 */
export function isBlankText(text: string): boolean {
  return BLANK_TEXT.test(text);
}
