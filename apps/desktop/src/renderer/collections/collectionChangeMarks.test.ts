import { describe, expect, it, vi } from "vitest";
import type { DatasetHistoryPage } from "@dohc/cli/dataset";
import type { CollectionRecord } from "@dohc/workspace-contracts";
import type { EngineMomentRecord, RecordHistoryEntry } from "../../ipc/bridgeContract";
import type { TransactionalDatasetDescription } from "../transactionalCollectionModel";
import {
  buildDocumentCollectionChangeMarks,
  buildTransactionalChangeMarks,
} from "./collectionChangeMarks";

const SHA = "a".repeat(64);

const OPERATIONS: TransactionalDatasetDescription["operations"] = [
  {
    operationId: "edit_task",
    name: "edit_task",
    label: "Edit task",
    kind: "edit",
    access: "owner",
    tableId: "tasks",
    readOnly: false,
    reversible: true,
    fieldIds: ["title", "status"],
  },
  {
    operationId: "edit_note",
    name: "edit_note",
    label: "Edit note",
    kind: "edit",
    access: "owner",
    tableId: "notes",
    readOnly: false,
    reversible: true,
    fieldIds: ["title"],
  },
];

function dsEntry(
  overrides: Partial<DatasetHistoryPage["entries"][number]>,
): DatasetHistoryPage["entries"][number] {
  return {
    revision: 10,
    operation: "Edit task",
    callerReference: null,
    recordedAtMs: Date.now() - 120_000,
    approvedRevisionHash: SHA,
    changesetBytes: 120,
    attachmentCount: 0,
    ...overrides,
  };
}

describe("buildTransactionalChangeMarks", () => {
  it("filters by tableId, aggregates multi-step external edits, stops on owner edit, and skips undone no-ops", () => {
    const entries: DatasetHistoryPage["entries"] = [
      // Another table with the same integer id 1 -> MUST be ignored.
      dsEntry({
        revision: 15,
        by: { kind: "agent", name: "Claude" },
        undo: {
          operationId: "edit_note",
          revision: 1,
          revisionSha256: SHA,
          recordId: 1,
          expectedVersion: 2,
          fields: [{ fieldId: "title", name: "Title", value: "Other table" }],
        },
      }),
      // Owner edited title on record 1 -> stops older external edits on title.
      dsEntry({
        revision: 14,
        by: { kind: "person", name: "You" },
        undo: {
          operationId: "edit_task",
          revision: 1,
          revisionSha256: SHA,
          recordId: 1,
          expectedVersion: 4,
          fields: [{ fieldId: "title", name: "Title", value: "Before owner" }],
        },
      }),
      // Automation ran on behalf of You -> MUST still count as automation!
      dsEntry({
        revision: 13,
        by: { kind: "person", name: "You" },
        automation: { automationId: "col#auto-1", depth: 1, name: "Auto-close" },
        undo: {
          operationId: "edit_task",
          revision: 1,
          revisionSha256: SHA,
          recordId: 1,
          expectedVersion: 3,
          fields: [{ fieldId: "status", name: "Status", value: "Review" }],
        },
      }),
      // Earlier agent edit on same status cell -> oldest preimage ("Open") is preserved!
      dsEntry({
        revision: 12,
        by: { kind: "agent", name: "Claude" },
        undo: {
          operationId: "edit_task",
          revision: 1,
          revisionSha256: SHA,
          recordId: 1,
          expectedVersion: 2,
          fields: [
            { fieldId: "status", name: "Status", value: "Open" },
            { fieldId: "title", name: "Title", value: "Old title" },
          ],
        },
      }),
      // Record 2 edited by agent and reverted back to "Draft" -> no-op, suppressed!
      dsEntry({
        revision: 11,
        by: { kind: "agent", name: "Claude" },
        undo: {
          operationId: "edit_task",
          revision: 1,
          revisionSha256: SHA,
          recordId: 2,
          expectedVersion: 2,
          fields: [{ fieldId: "status", name: "Status", value: "Draft" }],
        },
      }),
    ];

    const currentValues = new Map<string, Readonly<Record<string, unknown>>>([
      ["1", { title: "Owner title", status: "Done" }],
      ["2", { title: "Second", status: "Draft" }],
    ]);

    const result = buildTransactionalChangeMarks({
      entries,
      tableId: "tasks",
      operations: OPERATIONS,
      currentValuesByRecord: currentValues as never,
    });

    // Record 1 title settled by owner -> not marked.
    expect(result.cells.get("1\0title")).toBeUndefined();
    // Record 1 status shows newest actor ("Auto-close") with earliest preimage ("Open") -> "Done".
    expect(result.cells.get("1\0status")).toMatchObject({
      author: "Auto-close",
      actorKind: "automation",
      beforeText: "Open",
      afterText: "Done",
    });
    expect(result.rows.get("1")?.actorKind).toBe("automation");
    // Record 2 no-op -> suppressed.
    expect(result.cells.get("2\0status")).toBeUndefined();
    expect(result.rows.get("2")).toBeUndefined();
  });

  it("respects dismissedRevision", () => {
    const entries: DatasetHistoryPage["entries"] = [
      dsEntry({
        revision: 10,
        by: { kind: "agent", name: "Claude" },
        undo: {
          operationId: "edit_task",
          revision: 1,
          revisionSha256: SHA,
          recordId: 1,
          expectedVersion: 2,
          fields: [{ fieldId: "status", name: "Status", value: "Open" }],
        },
      }),
    ];
    const result = buildTransactionalChangeMarks({
      entries,
      tableId: "tasks",
      operations: OPERATIONS,
      currentValuesByRecord: new Map([["1", { status: "Done" }]]),
      dismissedRevision: 10,
    });
    expect(result.cells.size).toBe(0);
    expect(result.rows.size).toBe(0);
  });
});

describe("buildDocumentCollectionChangeMarks", () => {
  it("marks changed fields from record history and falls back to row mark for body-only edits", () => {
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
      {
        id: "rec-b",
        path: "Tasks/b.md",
        conflicted: false,
        values: [
          { field: "title", value: "Beta", validation: { status: "valid" }, resolvedRelations: [] },
        ],
      },
    ];
    const moments: EngineMomentRecord[] = [
      {
        id: "m-a",
        versionId: "main",
        path: "Tasks/a.md",
        recordedAtMs: now - 30_000,
        operation: "write",
        origin: "api",
        momentOrder: 20,
        authors: [{ kind: "agent", agentId: "a1", agentName: "Claude" }],
        authorPresentations: [{ group: "a1", hue: null, self: true }],
        agentAuthorName: "Claude",
      },
      {
        id: "m-b",
        versionId: "main",
        path: "Tasks/b.md",
        recordedAtMs: now - 60_000,
        operation: "write",
        origin: "api",
        momentOrder: 19,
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
            historyId: 5,
            field: "status",
            previous: { present: true, value: "Open" },
            next: { present: true, value: "Done" },
            recordedAtMs: now - 30_000,
            author: { kind: "agent", name: "Claude" },
          },
          // Owner edited priority more recently -> should not mark priority.
          {
            historyId: 6,
            field: "priority",
            previous: { present: true, value: "Low" },
            next: { present: true, value: "High" },
            recordedAtMs: now - 10_000,
            author: null,
          },
          {
            historyId: 4,
            field: "priority",
            previous: { present: true, value: "Medium" },
            next: { present: true, value: "Low" },
            recordedAtMs: now - 40_000,
            author: { kind: "agent", name: "Claude" },
          },
        ],
      ],
    ]);

    const onOpenRecordHistory = vi.fn();
    const onOpenMomentDiff = vi.fn();

    const result = buildDocumentCollectionChangeMarks({
      collectionPath: "Tasks",
      records,
      moments,
      recordHistories: histories,
      onOpenRecordHistory,
      onOpenMomentDiff,
    });

    expect(result.cells.get("rec-a\0status")).toMatchObject({
      author: "Claude",
      actorKind: "agent",
      beforeText: "Open",
      afterText: "Done",
    });
    expect(result.cells.get("rec-a\0priority")).toBeUndefined();
    expect(result.rows.get("rec-b")).toMatchObject({
      author: "Alex",
      actorKind: "collaborator",
      summary: "Updated page",
      actionLabel: "View diff",
    });

    result.cells.get("rec-a\0status")?.onInspect?.();
    expect(onOpenRecordHistory).toHaveBeenCalledWith({
      collectionPath: "Tasks",
      recordId: "rec-a",
      recordName: "Alpha",
    });

    result.rows.get("rec-b")?.onInspect?.();
    expect(onOpenMomentDiff).toHaveBeenCalledWith("m-b", "Tasks/b.md");
  });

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
