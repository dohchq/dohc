import { describe, expect, it } from "vitest";
import { resolveDohcNodeExecutable } from "./dohcNodeExecutable";

describe("resolveDohcNodeExecutable", () => {
  it.each(["relative", "", "C:resources", "\\resources"])(
    "rejects a relative Windows resources path: %s",
    (resourcesPath) => {
      expect(() =>
        resolveDohcNodeExecutable({ resourcesPath, platform: "win32", arch: "x64" }),
      ).toThrow(/absolute/);
    },
  );
});
