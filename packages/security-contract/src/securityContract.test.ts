import { describe, expect, it } from "vitest";
import { classifyEngineFilePathForRead } from "./index";

// The sandboxed renderer has no `process`. Deleting it is what makes a
// hidden read throw the same ReferenceError the renderer throws.
function withoutProcess<T>(run: () => T): T {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "process");
  if (!descriptor) throw new Error("expected a process global to remove");
  Reflect.deleteProperty(globalThis, "process");
  try {
    return run();
  } finally {
    Object.defineProperty(globalThis, "process", descriptor);
  }
}

describe("security contract", () => {
  it("classifies a read path from the platform it is given, with no process global", () => {
    const classify = (path: string, platform: NodeJS.Platform) =>
      withoutProcess(() => classifyEngineFilePathForRead(path, platform).kind);

    expect(classify("trip/plan.md", "win32")).toBe("tracked");
    expect(classify("trip/plan.md", "darwin")).toBe("tracked");
    // A colon in a relative read path is an NTFS stream on Windows only.
    expect(classify("trip/plan.md:hidden", "win32")).toBe("ignored");
    expect(classify("trip/plan.md:hidden", "linux")).toBe("tracked");
    for (const platform of ["win32", "linux"] as const) {
      expect(classify("config/.env", platform)).toBe("secret");
      expect(classify(".env.local", platform)).toBe("secret");
      expect(classify(".env.example", platform)).toBe("tracked");
      expect(classify("shared-with-me/alex/config/.ENV.Sample", platform)).toBe("tracked");
      expect(classify("shared-with-me/alex/.env/.env.template", platform)).toBe("secret");
      expect(classify("shared-with-me/alex/.env", platform)).toBe("secret");
    }
  });
});
