import { describe, expect, it, vi } from "vitest";
import type { CollectionRecord } from "@dohc/workspace-contracts";
import type { EngineMomentRecord, RecordHistoryEntry } from "../../ipc/bridgeContract";
import { buildDocumentCollectionChangeMarks } from "./collectionChangeMarks";

describe("buildDocumentCollectionChangeMarks", () => {
  it("does not resurrect dismissed field history when a newer body-only edit arrives", () => {
    const now = Date.now();
    const records: CollectionRecord[] = [
      {
        id: "rec-a",
        path: "Tasks/a.md",
        conflicted: false,
        values: [
          {
            field: "title",
            value: "Alpha",
            validation: { status: "valid" },
            resolvedRelations: [],
          },
        ],
      },
    ];
    const moments: EngineMomentRecord[] = [
      {
        id: "m-body",
        versionId: "main",
        path: "Tasks/a.md",
        recordedAtMs: now - 10_000,
        operation: "write",
        origin: "api",
        momentOrder: 25,
        authors: [{ kind: "named", userId: "u2", grantId: "g1", grantGeneration: 1 }],
        authorPresentations: [{ group: "u2", hue: "teal", self: false }],
        namedAuthor: { userId: "u2", label: "Alex" },
      },
    ];
    const histories = new Map<string, readonly RecordHistoryEntry[]>([
      [
        "rec-a",
        [
          {
            historyId: 3,
            field: "status",
            previous: { present: true, value: "Open" },
            next: { present: true, value: "Done" },
            recordedAtMs: now - 60_000,
            author: { kind: "agent", name: "Claude" },
          },
        ],
      ],
    ]);

    const result = buildDocumentCollectionChangeMarks({
      collectionPath: "Tasks",
      records,
      moments,
      recordHistories: histories,
      dismissedMomentId: "m-old",
      dismissedAtMs: now - 50_000,
      onOpenRecordHistory: vi.fn(),
      onOpenMomentDiff: vi.fn(),
    });

    // Old dismissed field edit must NOT resurface; row keeps body-only diff action.
    expect(result.cells.size).toBe(0);
    expect(result.rows.get("rec-a")).toMatchObject({
      author: "Alex",
      summary: "Updated page",
      actionLabel: "View diff",
    });
  });
});
