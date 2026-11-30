import { describe, expect, it } from "vitest";
import { swipeAction } from "./swipe.js";

describe("swipeAction", () => {
  it("defers on a short swipe right, uses Backlog on a long one, and is Done on a swipe left", () => {
    const width = 300;
    expect(swipeAction(40, width)).toBeNull();
    expect(swipeAction(-40, width)).toBeNull();
    expect(swipeAction(70, width)).toBe("tomorrow");
    expect(swipeAction(160, width)).toBe("tomorrow");
    expect(swipeAction(170, width)).toBe("backlog");
    expect(swipeAction(-70, width)).toBe("done");
  });

  it("needs at least twice the short distance for Backlog on narrow rows", () => {
    expect(swipeAction(100, 120)).toBe("tomorrow");
    expect(swipeAction(130, 120)).toBe("backlog");
  });
});
