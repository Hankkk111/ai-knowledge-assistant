import { describe, expect, it } from "vitest";
import { chooseScrollBehavior } from "./motion";

describe("chooseScrollBehavior", () => {
  it("scrolls smoothly when the user has no motion preference", () => {
    expect(chooseScrollBehavior(() => ({ matches: false }))).toBe("smooth");
  });

  it("jumps without animation when the user prefers reduced motion", () => {
    expect(chooseScrollBehavior(() => ({ matches: true }))).toBe("auto");
  });

  it("asks for the prefers-reduced-motion media query", () => {
    const queries: string[] = [];
    chooseScrollBehavior((query) => {
      queries.push(query);
      return { matches: false };
    });
    expect(queries).toEqual(["(prefers-reduced-motion: reduce)"]);
  });

  it("falls back to smooth scrolling when matchMedia is unavailable", () => {
    expect(chooseScrollBehavior(undefined)).toBe("smooth");
  });
});
