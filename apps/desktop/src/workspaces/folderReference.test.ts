import { describe, expect, it } from "vitest";
import { makeAfterCapture } from "./folderReference";

// A folder the engine has not captured yet, as the Library sees it right after
// the folder appears on disk: missing until capture runs, then found.
function uncaptured() {
  let captured = false;
  return {
    make: async () => (captured ? "ref" : null),
    capture: async () => {
      captured = true;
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

  it("does not wait for capture when a list is missing", async () => {
    const { make, capture } = uncaptured();
    const target = {
      kind: "data" as const,
      datasetPath: "orders",
      expectedDatasetId: "d1",
      tableId: "t1",
    };
    await expect(makeAfterCapture(target, make, capture)).resolves.toBeNull();
  });
});
