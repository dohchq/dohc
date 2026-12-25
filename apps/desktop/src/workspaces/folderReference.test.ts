import { DaemonRefusalError } from "@dohc/workspace-engine-client";
import { describe, expect, it, vi } from "vitest";
import { readError } from "../ipc/errorWords";
import { makeAfterCapture } from "./folderReference";

// A folder the engine has not captured yet, as the Library sees it right after
// the folder appears on disk: missing until capture runs, then found.
function uncaptured() {
  let captured = false;
  return {
    make: async () => (captured ? "ref" : null),
    capture: async () => {
      captured = true;
      return { settled: true };
    },
  };
}

describe("making a reference to a folder that just appeared", () => {
  it("waits for capture to find a new app", async () => {
    const { make, capture } = uncaptured();
    await expect(
      makeAfterCapture({ kind: "app", path: "stock-orders" }, make, capture),
    ).resolves.toBe("ref");
  });

  const file = { kind: "file", path: "Plan.md" } as const;

  it("finds nothing where the first recording won't take the item in", async () => {
    const make = vi.fn(async () => null);
    const capture = async () => {
      throw new DaemonRefusalError(
        {
          code: "OVERLOADED",
          message: "Workspace is still updating. Try again.",
          retry: "afterBackoff",
        },
        null,
      );
    };
    await expect(makeAfterCapture(file, make, capture)).resolves.toBeNull();
    expect(make).toHaveBeenCalledOnce();
  });

  it("says dohc is still reading files when it can't read them all in time", async () => {
    const made = makeAfterCapture(
      file,
      async () => null,
      async () => ({ settled: false }),
    );
    const words = await made.then(String, (error: unknown) => readError(error).words);
    expect(words).toBe("dohc is still reading this workspace's files. Try again when it finishes.");
  });
});
