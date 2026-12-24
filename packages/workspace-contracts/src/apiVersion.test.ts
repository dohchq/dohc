import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkApiVersion, RELAY_API_VERSION } from "./relayValues";

describe("API wire version parsing", () => {
  it("names relay version 5, the same in the Rust relay client", () => {
    const rust = readFileSync(
      new URL("../../../crates/dohc-engine-sync-http/src/lib.rs", import.meta.url),
      "utf8",
    );
    const named = /^const RELAY_API_VERSION: &str = "(\d+)";\r?$/m.exec(rust)?.[1];
    expect([RELAY_API_VERSION, named]).toEqual([5, "5"]);
  });
  it("compares inclusive bounds and never negotiates up for a missing header", () => {
    const range = { min: 2, max: 3 };
    expect(checkApiVersion(null, range)).toBe("too_old");
    expect(checkApiVersion("1", range)).toBe("too_old");
    expect(checkApiVersion("2", range)).toBe("accepted");
    expect(checkApiVersion("3", range)).toBe("accepted");
    expect(checkApiVersion("4", range)).toBe("too_new");
  });
});
