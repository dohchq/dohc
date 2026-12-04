import { describe, expect, it, vi } from "vitest";

vi.mock("react-native-reanimated", () => ({}));
vi.mock("react-native-worklets", () => ({}));
vi.mock("../haptics", () => ({ haptics: {} }));

const { swipeArmed } = await import("./swipeBeat");

function beats(path: number[]) {
  let armed: -1 | 0 | 1 = 0;
  let count = 0;
  for (const x of path) {
    const next = swipeArmed(armed, x);
    if (next !== 0 && next !== armed) count += 1;
    armed = next;
  }
  return count;
}

describe("swipeArmed", () => {
  it("beats once as a drag reaches the threshold, either way", () => {
    expect(beats([0, -20, -63, -64, -80, -88])).toBe(1);
    expect(beats([0, 30, 70])).toBe(1);
  });

  it("stays quiet for a drag that never reaches it", () => {
    expect(beats([0, -30, -63.9, -10, 0])).toBe(0);
  });

  it("beats once through a wobble at the threshold and the spring back", () => {
    expect(beats([0, -66, -62, -65, -60, -70, -30, -0.5, 0])).toBe(1);
  });

  it("beats again only after the row is back at rest", () => {
    expect(beats([0, -70, -0.5, -70])).toBe(2);
    expect(beats([0, -70, -2, -70])).toBe(1);
  });

  it("beats again when a sweep arms the other side without stopping at rest", () => {
    expect(beats([0, 70, 30, -5, -70])).toBe(2);
    expect(beats([0, 70, 30, -5, -30, 0])).toBe(1);
  });

  it("beats once for a flick whose opening spring crosses the threshold", () => {
    expect(beats([0, -40, -55, -71, -84, -88, -88])).toBe(1);
  });
});
