import { describe, expect, it } from "vitest";
import type { WorkReferenceResolution } from "@dohc/workspace-engine-client/daemon";
import { workReferenceView } from "./workReferenceViews";

const REF = "A".repeat(43);
const found = (
  target: Extract<WorkReferenceResolution, { status: "found" }>["target"],
  extra: { path?: string } = {},
) => ({
  status: "found" as const,
  reference: REF,
  target,
  state: "live" as const,
  createdAtMs: 1,
  registration: "registered" as const,
  ...(extra.path ? { path: extra.path } : {}),
});
const versioned = { versionId: "v", objectId: "o" };

describe("what a work link shows and opens", () => {
  it("opens files, apps and records by path, and a Collection as a Collection", () => {
    expect(
      workReferenceView(REF, found({ kind: "file", ...versioned }, { path: "Trip/plan.md" })).open,
    ).toEqual({ to: "file", path: "Trip/plan.md" });
    // An app link names its app.publish.json, and opens the app by its folder.
    expect(
      workReferenceView(
        REF,
        found({ kind: "app", ...versioned }, { path: "apps/signup/app.publish.json" }),
      ),
    ).toEqual({
      reference: REF,
      kind: "app",
      label: "apps/signup",
      open: { to: "app", path: "apps/signup" },
    });
    expect(
      workReferenceView(
        REF,
        found({ kind: "documentRecord", versionId: "v", recordId: "r" }, { path: "Guests/sam.md" }),
      ),
    ).toEqual({
      reference: REF,
      kind: "record",
      label: "Guests/sam.md",
      open: { to: "file", path: "Guests/sam.md" },
    });
    expect(
      workReferenceView(
        REF,
        found({ kind: "documentCollection", ...versioned }, { path: "Guests" }),
      ),
    ).toEqual({
      reference: REF,
      kind: "collection",
      label: "Guests",
      open: { to: "collection", path: "Guests" },
    });
  });
});

describe("a list in a received share", () => {
  it("opens by its id, never by a path, and stays unavailable at home without a dataset.json", () => {
    const list = found({ kind: "transactionalCollection", datasetId: "stock", tableId: "items" });
    expect(workReferenceView(REF, list, "Private/stock/dataset.json", null, true)).toEqual({
      reference: REF,
      kind: "data",
      label: "",
      open: { to: "data", datasetId: "stock", tableId: "items" },
    });
    expect(workReferenceView(REF, list, null, null, false).open).toBeNull();
  });
});
