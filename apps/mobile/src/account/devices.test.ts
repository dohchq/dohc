import { accountWords } from "@dohc/interface-words/account";
import {
  deviceKind,
  deviceName,
  signInUserAgent,
  type SignedInDevice,
} from "@dohc/interface-words/devices";
import { describe, expect, it } from "vitest";

const EDGE =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0";
const SAFARI_IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1";

const named = (kind: SignedInDevice["kind"], client: string | null) => {
  const device = { kind, client };
  return [deviceName(device), deviceKind(device)];
};

describe("naming a signed-in device", () => {
  it("names a sign-in that sent nothing by the kind the server recorded", () => {
    expect(named("phone", null)).toEqual(["dohc on a phone", "phone"]);
    expect(named("desktop", null)).toEqual(["dohc on a computer", "computer"]);
    expect(named("browser", null)).toEqual(["Web browser", "unknown"]);
    expect(named(null, null)).toEqual(["Unknown device", "unknown"]);
  });

  it("names the system each dohc app signs in with", () => {
    for (const [app, kind, system, name, icon] of [
      ["dohc-phone", "phone", "iPhone", "dohc on iPhone", "phone"],
      ["dohc-phone", "phone", "iPad", "dohc on iPad", "tablet"],
      ["dohc-phone", "phone", "Android", "dohc on Android", "phone"],
      ["dohc-desktop", "desktop", "Windows", "dohc on Windows", "computer"],
      ["dohc-desktop", "desktop", "Mac", "dohc on macOS", "computer"],
      ["dohc-desktop", "desktop", "Linux", "dohc on Linux", "computer"],
    ] as const)
      expect(named(kind, signInUserAgent(app, system))).toEqual([name, icon]);
    expect(signInUserAgent("dohc-desktop", null)).toBe("dohc-desktop");
  });

  it("keeps a browser apart from the app on the same phone", () => {
    expect(named("browser", SAFARI_IPHONE)).toEqual(["Safari on iPhone", "phone"]);
    expect(named("browser", EDGE)).toEqual(["Edge on Windows", "computer"]);
    expect(named(null, EDGE), "a server that doesn't say the kind").toEqual([
      "Edge on Windows",
      "computer",
    ]);
  });

  it("never lets what a device sent contradict the recorded kind", () => {
    expect(named("phone", "dohc-desktop (Windows)")).toEqual(["dohc on a phone", "phone"]);
    expect(named("desktop", SAFARI_IPHONE)).toEqual(["dohc on a computer", "computer"]);
  });
});

describe("what removing a device says first", () => {
  const body = (kind: SignedInDevice["kind"]) =>
    accountWords.removeDeviceBody({ kind, when: "Dec 3, 2026, 9:12 AM", server: "dohc.test" });

  it("names the sign-in's time and the server for every kind", () => {
    for (const kind of ["phone", "desktop", "browser", null] as const) {
      expect(body(kind)).toContain("Dec 3, 2026, 9:12 AM");
      expect(body(kind)).toContain("dohc.test");
    }
  });

  it("warns that a phone's own browser can sign the app back in, also when it may be a phone", () => {
    const warning = /browser may still be signed in, and can sign dohc back in/;
    expect(body("phone")).toMatch(/alerts/);
    expect(body("phone")).toMatch(warning);
    expect(body(null)).toMatch(/If this is a phone/);
    expect(body(null)).toMatch(warning);
    for (const kind of ["desktop", "browser"] as const)
      expect(body(kind)).not.toMatch(/alerts|its browser/i);
  });
});
