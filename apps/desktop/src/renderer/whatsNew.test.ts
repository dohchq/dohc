import { describe, expect, it } from "vitest";
import { takeUnseenWhatsNew } from "./whatsNew";

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
}

describe("takeUnseenWhatsNew", () => {
  it("opens once after an update brings a new release", () => {
    const storage = memoryStorage({ "dohc.whatsNew.seen": "an-older-release" });
    expect(takeUnseenWhatsNew(storage)).toBe(true);
    expect(takeUnseenWhatsNew(storage)).toBe(false);
  });

  it("stays closed when storage refuses", () => {
    const refusing = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    };
    expect(takeUnseenWhatsNew(refusing)).toBe(false);
  });
});
