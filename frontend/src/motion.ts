/**
 * Scroll behaviour for following the conversation as it grows. Smooth
 * scrolling is animated motion, which users who set "reduce motion" in their
 * OS (prefers-reduced-motion: reduce) have asked not to see, and
 * scrollIntoView doesn't honour that setting on its own, so jump instead.
 * `matchMedia` is passed in so this can be tested; when it isn't available
 * (e.g. in a non-browser environment) smooth scrolling is kept.
 */
export function chooseScrollBehavior(
  matchMedia: ((query: string) => { matches: boolean }) | undefined
): ScrollBehavior {
  return matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
}
