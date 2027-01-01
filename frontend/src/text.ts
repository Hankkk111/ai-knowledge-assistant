/**
 * True when `text` has nothing visible in it: it is empty or made only of
 * whitespace, control characters such as NUL, and invisible format
 * characters such as a zero-width space (U+200B), all of which trim() leaves
 * in place. Used for questions, and for answers, snippets and error text
 * from the API, so they all agree on what counts as blank.
 */
export function isBlankText(text: string): boolean {
  return /^[\s\p{Cc}\p{Cf}]*$/u.test(text);
}
