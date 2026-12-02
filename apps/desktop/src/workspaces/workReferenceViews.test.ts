import { describe, expect, it } from "vitest";
import type { WorkReferenceResolution } from "@dohc/workspace-engine-client/daemon";
import { WorkReferenceView } from "../ipc/bridgeContract";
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

  it("opens a thread and a message in their chat, and a file's conversation without one", () => {
    expect(
      workReferenceView(
        REF,
        found({ kind: "thread", threadId: "t-1", channelId: "c-1" }, { title: "Flights" }),
      ),
    ).toEqual({
      reference: REF,
      kind: "thread",
      label: "Flights",
      open: { to: "chat", thread: "t-1", channel: "c-1" },
    });
    expect(
      workReferenceView(REF, found({ kind: "message", messageId: "m-1", threadId: "t-1" })),
    ).toEqual({
      reference: REF,
      kind: "message",
      label: "",
      open: { to: "chat", thread: "t-1", message: "m-1" },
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

  it("opens a data Collection and transactional record at dataset.json, and shows unplaced ones without open", () => {
    const table = found({ kind: "transactionalCollection", datasetId: "d", tableId: "t" });
    expect(workReferenceView(REF, table, "Workout log/dataset.json")).toEqual({
      reference: REF,
      kind: "data",
      label: "Workout log",
      open: { to: "data", datasetPath: "Workout log/dataset.json", tableId: "t", datasetId: "d" },
    });
    expect(workReferenceView(REF, table)).toEqual({
      reference: REF,
      kind: "data",
      label: "",
      open: null,
    });
    const record = found({
      kind: "transactionalRecord",
      datasetId: "d",
      tableId: "t",
      recordId: 42,
    });
    expect(workReferenceView(REF, record, "Expenses/dataset.json")).toEqual({
      reference: REF,
      kind: "data",
      label: "Expenses",
      open: {
        to: "data",
        datasetPath: "Expenses/dataset.json",
        tableId: "t",
        datasetId: "d",
        recordKey: "42",
      },
    });
    const strRecord = found({
      kind: "transactionalRecord",
      datasetId: "d",
      tableId: "t",
      recordId: "row-7",
    });
    expect(workReferenceView(REF, strRecord, "dataset.json")).toEqual({
      reference: REF,
      kind: "data",
      label: "",
      open: {
        to: "data",
        datasetPath: "dataset.json",
        tableId: "t",
        datasetId: "d",
        recordKey: '"row-7"',
      },
    });
    expect(workReferenceView(REF, record)).toEqual({
      reference: REF,
      kind: "data",
      label: "",
      open: null,
    });
    const longRecord = found({
      kind: "transactionalRecord",
      datasetId: "d",
      tableId: "t",
      recordId: "x".repeat(4_096),
    });
    const longView = workReferenceView(REF, longRecord, "Expenses/dataset.json");
    expect(WorkReferenceView.parse(longView)).toEqual({
      reference: REF,
      kind: "data",
      label: "Expenses",
      open: {
        to: "data",
        datasetPath: "Expenses/dataset.json",
        tableId: "t",
        datasetId: "d",
      },
    });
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
