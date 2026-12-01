import { describe, expect, it } from "vitest";
import { deviceKind, deviceName } from "./deviceName";

describe("deviceName", () => {
  it.each([
    [
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36 Edg/157.0.0.0",
      "Edge on Windows",
      "computer",
    ],
    [
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36",
      "Chrome on macOS",
      "computer",
    ],
    [
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Safari/605.1.15",
      "Safari on macOS",
      "computer",
    ],
    [
      "Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Mobile/15E148 Safari/604.1",
      "Safari on iPhone",
      "phone",
    ],
    [
      "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0",
      "Firefox on Linux",
      "computer",
    ],
    [
      "Mozilla/5.0 (Linux; Android 16) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Mobile Safari/537.36",
      "Chrome on Android",
      "phone",
    ],
    ["dohc-mobile/1 (iPhone)", "iPhone", "phone"],
    ["dohc-mobile/1 (Android)", "Android", "phone"],
    ["dohc-mobile/1 (iPad)", "iPad", "tablet"],
    ["Mac", "macOS", "computer"],
  ])("names %s", (agent, name, kind) => {
    expect(deviceName(agent)).toBe(name);
    expect(deviceKind(agent)).toBe(kind);
  });

  it("names nothing it can't read", () => {
    expect(deviceName("node")).toBeNull();
    expect(deviceName("")).toBeNull();
    expect(deviceKind("node")).toBe("unknown");
    expect(deviceKind("")).toBe("unknown");
    expect(deviceKind(null)).toBe("unknown");
  });
});
