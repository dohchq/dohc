import { describe, expect, it } from "vitest";
import type { WorkReferenceResolution } from "@dohc/workspace-engine-client/daemon";
import { workReferenceView } from "./workReferenceViews";

const REF = "A".repeat(43);
const found = (
  target: Extract<WorkReferenceResolution, { status: "found" }>["target"],
  extra: { path?: string; title?: string; state?: "live" | "deleted" } = {},
) => ({
  status: "found" as const,
  reference: REF,
  target,
  state: extra.state ?? ("live" as const),
  createdAtMs: 1,
  registration: "registered" as const,
  ...(extra.path ? { path: extra.path } : {}),
  ...(extra.title !== undefined ? { title: extra.title } : {}),
});
const versioned = { versionId: "v", objectId: "o" };

describe("what a work link shows and opens", () => {
  it("opens a chat by its channel, named by its title", () => {
    expect(
      workReferenceView(REF, found({ kind: "chat", channelId: "c-1" }, { title: "Trip" })),
    ).toEqual({
      reference: REF,
      kind: "chat",
      label: "Trip",
      open: { to: "chat-channel", channel: "c-1" },
    });
  });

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

  it.each(["7", 7, 0])("keeps the identity of a linked record after a move (%j)", (recordId) => {
    const target = found({
      kind: "transactionalRecord",
      datasetId: "ds",
      tableId: "tbl",
      recordId,
    });
    expect(workReferenceView(REF, target, "Club/Signups/dataset.json")).toMatchObject({
      kind: "data",
      label: "Club/Signups",
      open: {
        to: "data",
        datasetPath: "Club/Signups/dataset.json",
        datasetId: "ds",
        tableId: "tbl",
        recordId,
      },
    });
    expect(workReferenceView(REF, target, null).open).toBeNull();
  });

  it("reads unknown, deleted and pathless work as unavailable", () => {
    const unavailable = { reference: REF, kind: null, label: "", open: null };
    expect(workReferenceView(REF, null)).toEqual(unavailable);
    expect(workReferenceView(REF, { status: "unknown" })).toEqual(unavailable);
    expect(
      workReferenceView(REF, found({ kind: "chat", channelId: "c" }, { state: "deleted" })),
    ).toEqual(unavailable);
    expect(workReferenceView(REF, found({ kind: "file", ...versioned }))).toEqual(unavailable);
  });

  it("treats versioned links from another version as unavailable while keeping matching versions live", () => {
    const unavailable = { reference: REF, kind: null, label: "", open: null };
    const file = found({ kind: "file", versionId: "draft-1", objectId: "o" }, { path: "notes.md" });
    const record = found(
      { kind: "documentRecord", versionId: "draft-1", recordId: "r" },
      { path: "Tasks/a.md" },
    );
    const app = found(
      { kind: "app", versionId: "draft-1", objectId: "o" },
      { path: "Workouts/index.html" },
    );
    expect(workReferenceView(REF, file, null, "main")).toEqual(unavailable);
    expect(workReferenceView(REF, record, null, "main")).toEqual(unavailable);
    expect(workReferenceView(REF, app, null, "main")).toEqual(unavailable);
    expect(workReferenceView(REF, file, null, "draft-1")).toEqual({
      reference: REF,
      kind: "file",
      label: "notes.md",
      open: { to: "file", path: "notes.md" },
      versionId: "draft-1",
    });
    expect(workReferenceView(REF, app, null, "draft-1").versionId).toBe("draft-1");
  });
});
