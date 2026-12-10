import { ProtocolShapeError } from "../wireSchema";
import { describe, expect, it } from "vitest";
import { validateFieldValue } from "@dohc/workspace-contracts/collection-values";
import type { JsonValue } from "../protocol";
import pipelineFixture from "../../../../crates/dohc-engine-domain/tests/fixtures/collection-field-pipeline.json";
import {
  WORKSPACE_METHOD,
  type WorkspaceMethod,
  decodeAutomationGroupHandover,
  decodeConflictRecord,
  decodeWorkspaceResult,
  encodeCollectionQueryParams,
} from "./workspaceWireContract";
import { encodeFixtureBigInts } from "../testing/fixtureBigInts";

const snapshot = {
  workspaceId: "workspace",
  versionId: "main",
  objectId: "object",
  path: "note.md",
  text: "body",
  contentKind: "text",
  sha256: "a".repeat(64),
  byteLength: 4,
  blobSha256: "a".repeat(64),
  updatedAtMs: 1,
  latestMomentId: "moment",
  metadataOrigin: "api",
  metadataSummary: null,
  metadataCorrelationId: null,
};

it("preserves the owner-only link author through the collection history wire contract", () => {
  const linkAuthor = {
    kind: "link",
    grantId: "ended-link",
    grantGeneration: 2,
    publicPrincipalId: "public-holder",
  };
  const raw = {
    collection: { path: "tasks", objectId: "schema", status: "valid", reasons: [] },
    record: {
      id: "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa",
      path: "tasks/a.md",
      conflicted: false,
      values: [],
    },
    history: [
      {
        historyId: 1,
        field: "Status",
        previous: { present: false, value: null },
        next: { present: true, value: "Done" },
        authorOriginId: null,
        actorKind: null,
        onBehalfOf: null,
        depth: null,
        recordedAtMs: 1,
        automationRun: null,
        linkAuthor,
      },
    ],
    nextBeforeHistoryId: null,
  };
  const fetched = decodeWorkspaceResult(WORKSPACE_METHOD.collectionsGetRecord, raw);
  expect(fetched.history[0]?.linkAuthor).toEqual(linkAuthor);
  expect(() =>
    decodeWorkspaceResult(WORKSPACE_METHOD.collectionsGetRecord, {
      ...raw,
      history: [
        {
          ...raw.history[0],
          linkAuthor: {
            kind: "link",
            grantId: "ended-link",
            grantGeneration: 2,
            principalId: "private-holder",
          },
        },
      ],
    }),
  ).toThrow(ProtocolShapeError);
});

const state = {
  path: "note.md",
  contentKind: "text",
  snapshot,
  binarySha256: null,
  binaryByteLength: null,
  binaryObjectId: null,
  binaryLatestMomentId: null,
  metadataSummary: null,
  metadataCorrelationId: null,
};

const conflict = {
  id: "conflict",
  workspaceId: "workspace",
  path: "note.md",
  targetVersionId: "main",
  sourceVersionId: "draft",
  createdAtMs: 1,
  updatedAtMs: 2,
  status: "open",
  chosenFrom: "current",
  resolution: null,
  metadata: { origin: "merge", summary: null, correlationId: null },
  base: state,
  current: state,
  incoming: state,
};

describe("workspace wire schemas", () => {
  it("rejects nested excess fields", () => {
    expect(() =>
      decodeConflictRecord({
        ...conflict,
        metadata: { ...conflict.metadata, unexpected: true },
      }),
    ).toThrow(ProtocolShapeError);
  });

  it("rejects unsafe integers", () => {
    expect(() =>
      decodeWorkspaceResult(WORKSPACE_METHOD.searchQueryPage, {
        results: [
          {
            surface: "file",
            path: "note.md",
            title: "Note",
            line: Number.MAX_SAFE_INTEGER + 1,
            preview: "body",
            matchStart: 0,
            matchEnd: 4,
            threadId: null,
            objectId: null,
          },
        ],
        nextCursor: null,
        versionId: "main",
        restartRequired: false,
      }),
    ).toThrow(ProtocolShapeError);
  });

  it("decodes the shared collection field pipeline wire vector", () => {
    const rawValues = pipelineFixture.vectors.map((vector) => {
      expect(JSON.stringify(vector.expectedWireValue), vector.name).toBe(vector.expectedWireJson);
      return {
        field: vector.fieldName,
        value: vector.expectedWireValue,
        validation: vector.expectedValidation,
        resolvedRelations: [],
      };
    });
    const decoded = decodeWorkspaceResult(WORKSPACE_METHOD.collectionsQuery, {
      collection: { path: "pipeline", objectId: "object-pipeline", status: "valid", reasons: [] },
      records: [
        {
          id: "rec_bbbbbbbbbbbbbbbbbbbbbbbbbb",
          path: "pipeline/imported.md",
          conflicted: false,
          values: rawValues,
        },
      ],
      groups: null,
      nextCursor: null,
    });

    expect(decoded.records[0]?.values).toHaveLength(pipelineFixture.vectors.length);
    for (const [index, vector] of pipelineFixture.vectors.entries()) {
      const value = decoded.records[0]?.values[index];
      expect(value?.field, vector.name).toBe(vector.fieldName);
      expect(encodeFixtureBigInts(value?.value), vector.name).toEqual(vector.expectedSemantic);
      expect(value?.validation, vector.name).toEqual(vector.expectedValidation);
    }
  });

  it.each([
    {
      name: "out-of-safe-range integer",
      marker: { $dohcInt64: "9007199254740993" },
      decoded: 9007199254740993n,
    },
    {
      name: "out-of-safe-range integral float",
      marker: { $dohcFloat64: "100000000000000000000" },
      decoded: 1e20,
    },
  ])(
    "round-trips $name through every collection request and response surface",
    ({ marker, decoded }) => {
      const record = {
        id: "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa",
        path: "projects/roadmap.md",
        conflicted: false,
        values: [
          {
            field: "estimate",
            value: marker,
            validation: { status: "valid" },
            resolvedRelations: [],
          },
        ],
      };

      const queried = decodeWorkspaceResult(WORKSPACE_METHOD.collectionsQuery, {
        collection: { path: "projects", objectId: "object-projects", status: "valid", reasons: [] },
        records: [record],
        groups: [{ value: marker, records: [record] }],
        nextCursor: {
          sortValues: [{ present: true, value: marker }],
          recordPath: record.path,
          recordId: record.id,
        },
      });
      expect(queried.records[0]?.values[0]?.value).toBe(decoded);
      expect(queried.groups?.[0]?.value).toBe(decoded);
      expect(queried.groups?.[0]?.records[0]?.values[0]?.value).toBe(decoded);
      expect(queried.nextCursor?.sortValues[0]?.value).toBe(decoded);

      const fetched = decodeWorkspaceResult(WORKSPACE_METHOD.collectionsGetRecord, {
        collection: { path: "projects", objectId: "object-projects", status: "valid", reasons: [] },
        record,
        history: [
          {
            historyId: 1,
            field: "estimate",
            previous: { present: true, value: marker },
            next: { present: true, value: marker },
            authorOriginId: null,
            actorKind: "agent",
            onBehalfOf: "user:ice",
            depth: 0,
            recordedAtMs: 1,
            automationRun: { claimId: "atc_1", automationName: "Stamp the finish date" },
            linkAuthor: null,
          },
        ],
        nextBeforeHistoryId: null,
      });
      expect(fetched.record.values[0]?.value).toBe(decoded);
      expect(fetched.history[0]?.previous.value).toBe(decoded);
      expect(fetched.history[0]?.next.value).toBe(decoded);

      expect(
        encodeCollectionQueryParams({
          collectionPath: "projects",
          filter: {
            field: "estimate",
            operator: "equals",
            value: decoded,
          },
          cursor: {
            sortValues: [{ present: true, value: decoded }],
            recordPath: record.path,
            recordId: record.id,
          },
        }),
      ).toMatchObject({
        filter: { value: marker },
        cursor: { sortValues: [{ value: marker }] },
      });

      expect(validateFieldValue({ name: "estimate", type: "number" }, decoded)).toEqual({
        status: "valid",
      });

      expect(
        decodeWorkspaceResult(WORKSPACE_METHOD.collectionsList, {
          collections: [
            { path: "projects", objectId: "object-projects", status: "valid", reasons: [] },
          ],
          nextCursor: null,
        }).collections,
      ).toHaveLength(1);
      expect(
        decodeWorkspaceResult(WORKSPACE_METHOD.collectionsGet, {
          path: "projects",
          objectId: "object-projects",
          status: "valid",
          reasons: [],
          schema: {
            name: null,
            description: null,
            fields: [],
            views: [],
          },
          recordCount: 1,
        }).recordCount,
      ).toBe(1);
      expect(
        decodeWorkspaceResult(WORKSPACE_METHOD.collectionsListPendingAdoptions, {
          adoptions: [
            {
              versionId: "main",
              recordId: record.id,
              collectionPath: "projects",
              filePath: record.path,
              objectId: "object",
            },
          ],
          nextCursor: null,
        }).adoptions,
      ).toHaveLength(1);
    },
  );

  it("rejects malformed collection integer markers", () => {
    expect(() =>
      decodeWorkspaceResult(WORKSPACE_METHOD.collectionsQuery, {
        collection: { path: "projects", objectId: "object-projects", status: "valid", reasons: [] },
        records: [
          {
            id: "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa",
            path: "projects/roadmap.md",
            conflicted: false,
            values: [
              {
                field: "estimate",
                value: { $dohcInt64: "01" },
                validation: { status: "valid" },
                resolvedRelations: [],
              },
            ],
          },
        ],
        groups: null,
        nextCursor: null,
      }),
    ).toThrow(ProtocolShapeError);
  });
});

describe("automations wire schemas", () => {
  const summary = {
    claimId: "claim-1",
    automationId: "collection:tasks#triage",
    trigger: { originId: "origin-a", originSeq: 7 },
    recordId: "record-1",
    collectionPath: "tasks",
    depth: 0,
    change: {
      kind: "changed",
      authorOriginId: "agent-editor",
      actorKind: "agent",
      onBehalfOf: "user:ice",
      sharedAuthor: null,
      liveCursor: null,
    },
    state: "pending",
    attempts: 1,
    run: 1,
    createdAtMs: 1_000,
    updatedAtMs: 1_000,
  };
  const claim = {
    ...summary,
    change: {
      ...summary.change,
      fields: [
        {
          field: "body",
          historyId: 11,
          previous: null,
          next: { truncated: true, bytes: 9_000 },
        },
        {
          field: "status",
          historyId: 12,
          previous: { value: "open" },
          next: { value: null },
        },
      ],
      fieldsOmitted: 0,
    },
  };

  it("decodes the subscription round trip", () => {
    expect(
      decodeWorkspaceResult(WORKSPACE_METHOD.automationsSubscribe, {
        subscribed: true,
      }),
    ).toEqual({ subscribed: true });
    expect(
      decodeWorkspaceResult(WORKSPACE_METHOD.automationsUnsubscribe, {
        unsubscribed: false,
      }),
    ).toEqual({ unsubscribed: false });
    const handover = {
      floorMs: 10,
      automations: [
        {
          automationId: "collection:Trip#task",
          sinceMs: 10,
          decided: [{ messageId: "m1", createdAtMs: 20 }],
        },
      ],
    };
    expect(
      decodeWorkspaceResult(WORKSPACE_METHOD.automationsReleaseGroups, {
        watchedGeneration: 3,
        handover,
      }),
    ).toEqual({ watchedGeneration: 3, handover });
    expect(decodeAutomationGroupHandover(handover)).toEqual(handover);
    expect(() =>
      decodeAutomationGroupHandover({
        ...handover,
        automations: [{ ...handover.automations[0], decided: [{ messageId: "" }] }],
      }),
    ).toThrow();
    expect(
      decodeWorkspaceResult(WORKSPACE_METHOD.automationsWatchGroups, {
        needsHandover: true,
      }),
    ).toEqual({ needsHandover: true });
    expect(
      decodeWorkspaceResult(WORKSPACE_METHOD.automationsGroupSkips, {
        aheadAtMs: 5,
        lateAtMs: null,
      }),
    ).toEqual({ aheadAtMs: 5, lateAtMs: null });
  });

  it("decodes keyed claims for a message, a press, and a due time", () => {
    const keyed = (key: string, kind: string, recordId: string | null) => ({
      ...claim,
      automationId: "collection:Invoices#mark-paid",
      trigger: { key },
      recordId,
      change: { ...claim.change, kind, fields: [], fieldsOmitted: 0 },
    });
    const pressed = keyed("press:press-1", "button", "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa");
    const due = keyed("schedule:1790000000000", "schedule", null);
    const facts = {
      id: "m1",
      threadId: "t1",
      groupId: "trip",
      lane: "chat",
      authorKind: "human",
      authorDisplayName: "Ada",
      createdAtMs: 20,
      body: "/task Buy tickets",
    };
    const withMessage = (fields: Record<string, unknown>) => ({
      ...keyed("message:m1", "message", null),
      change: { ...keyed("message:m1", "message", null).change, message: fields },
    });
    const message = withMessage(facts);
    const long = withMessage({
      ...facts,
      body: { truncated: true, bytes: 70_000 },
      parentMessageId: "m0",
      authorOwnerDisplayName: "Ice",
      authorUserId: "ada",
    });
    for (const served of [pressed, due, message, long]) {
      expect(decodeWorkspaceResult(WORKSPACE_METHOD.automationsClaimNext, served)).toEqual(served);
    }
    const { id: _id, ...withoutId } = facts;
    for (const malformed of [
      { ...due, trigger: { key: "" } },
      keyed("message:m1", "message", null),
      withMessage({}),
      withMessage(withoutId),
      withMessage({ ...facts, authorKind: "robot" }),
      withMessage({ ...facts, lane: "posts-and-chat" }),
      withMessage({ ...facts, body: { truncated: false, bytes: 1 } }),
      withMessage({ ...facts, createdAtMs: "20" }),
      withMessage({ ...facts, extra: true }),
      { ...pressed, change: { ...pressed.change, message: facts } },
    ]) {
      expect(() => decodeWorkspaceResult(WORKSPACE_METHOD.automationsClaimNext, malformed)).toThrow(
        ProtocolShapeError,
      );
    }
  });

  it("refuses a claim with an unknown state, trigger, change kind, or fact value", () => {
    for (const malformed of [
      { ...claim, state: "paused" },
      { ...claim, trigger: { originId: "origin-a" } },
      { ...claim, change: { ...claim.change, kind: "moved" } },
      { ...claim, change: { ...claim.change, actorKind: "robot" } },
      { ...claim, run: undefined },
      {
        ...claim,
        change: {
          ...claim.change,
          fields: [{ field: "status", historyId: 1, previous: "open", next: null }],
        },
      },
      {
        ...claim,
        change: {
          ...claim.change,
          fields: [
            {
              field: "status",
              historyId: 1,
              previous: { truncated: false, bytes: 1 },
              next: null,
            },
          ],
        },
      },
    ]) {
      expect(() => decodeWorkspaceResult(WORKSPACE_METHOD.automationsClaimNext, malformed)).toThrow(
        ProtocolShapeError,
      );
    }
  });
});

it("recovery replies only authorize retirement after a committed decision", () => {
  for (const outcome of ["replayed", "imported", "covered"] as const) {
    expect(
      decodeWorkspaceResult(WORKSPACE_METHOD.captureImportRecovery, {
        committed: true,
        outcome,
        momentId: outcome === "imported" ? "moment" : null,
      }),
    ).toMatchObject({ committed: true, outcome });
  }
  for (const reply of [
    { committed: false, outcome: "replayed", momentId: null },
    { committed: true, outcome: "unknown", momentId: null },
  ]) {
    expect(() => decodeWorkspaceResult(WORKSPACE_METHOD.captureImportRecovery, reply)).toThrow(
      ProtocolShapeError,
    );
  }
});

it("decodes why protected files wait on the secret key", () => {
  const status = {
    running: true,
    degraded: true,
    terminal: false,
    phase: "ready",
    noAtomicPlacement: false,
    recoveryUnavailable: false,
    secretKeyChecked: true,
    keptFiles: [],
    captureRecoveries: [],
    mergeRemovals: [],
    heldFiles: [],
    outsideChanges: [],
    retainedCopies: { count: 0, bytes: 0 },
    deferredWrites: [],
    secretKeyUnavailable: "volume-shares-new-files",
  };
  expect(decodeWorkspaceResult(WORKSPACE_METHOD.watcherStatus, status)).toEqual(status);
  for (const secretKeyUnavailable of [null, "", 1]) {
    expect(() =>
      decodeWorkspaceResult(WORKSPACE_METHOD.watcherStatus, { ...status, secretKeyUnavailable }),
    ).toThrow(ProtocolShapeError);
  }
  const { secretKeyChecked: _, ...unsaid } = status;
  for (const secretKeyChecked of [undefined, null, "true"]) {
    expect(() =>
      decodeWorkspaceResult(WORKSPACE_METHOD.watcherStatus, { ...unsaid, secretKeyChecked }),
    ).toThrow(ProtocolShapeError);
  }
});

const heldFile = {
  workspaceId: "workspace",
  sourceVersionId: "main",
  objectId: "object",
  path: "held.md",
  observedSha256: "a".repeat(64),
  observedSize: 244,
  reason: "ydoc-resolution-not-representable",
  observedAtMs: 10,
  attemptCount: 1,
  retryRequested: false,
};
const holdReplies: Array<[WorkspaceMethod, Record<string, JsonValue>]> = [
  [
    "capture.retryHeld" as WorkspaceMethod,
    { deferredWrites: [], settled: true, running: true, degraded: false, retried: true },
  ],
  [
    WORKSPACE_METHOD.captureFlush,
    { deferredWrites: [], settled: true, running: true, degraded: false },
  ],
  [
    WORKSPACE_METHOD.captureReconcile,
    { deferredWrites: [], settled: true, running: true, degraded: false },
  ],
  [
    WORKSPACE_METHOD.captureRetry,
    { deferredWrites: [], settled: true, running: true, degraded: false, restarted: true },
  ],
  [
    WORKSPACE_METHOD.watcherStatus,
    {
      running: true,
      degraded: false,
      terminal: false,
      phase: "ready",
      noAtomicPlacement: false,
      recoveryUnavailable: false,
      secretKeyChecked: true,
      deferredWrites: [],
      keptFiles: [],
      captureRecoveries: [],
      mergeRemovals: [],
      outsideChanges: [],
      retainedCopies: { count: 0, bytes: 0 },
    },
  ],
];

for (const [method, base] of holdReplies) {
  it(`decodes ${method} waiting paths and rejects malformed lists`, () => {
    const result = { ...base, heldFiles: [], deferredWrites: ["notes/open.md"] };
    expect(decodeWorkspaceResult(method, result)).toEqual(result);
    for (const deferredWrites of [null, [""], [1]]) {
      expect(() => decodeWorkspaceResult(method, { ...result, deferredWrites })).toThrow(
        ProtocolShapeError,
      );
    }
  });
  it.each([{ heldFiles: [] }, { heldFiles: [heldFile] }])(
    `decodes ${method} held files (%j)`,
    ({ heldFiles }) => {
      expect(decodeWorkspaceResult(method, { ...base, heldFiles })).toEqual({
        ...base,
        heldFiles,
      });
    },
  );
  it(`rejects malformed ${method} held files`, () => {
    expect(decodeWorkspaceResult(method, { ...base, heldFiles: [] })).toEqual({
      ...base,
      heldFiles: [],
    });
    for (const heldFiles of [
      null,
      [{}],
      [{ ...heldFile, observedSize: "244" }],
      [{ ...heldFile, retryRequested: 1 }],
      [{ ...heldFile, attemptCount: 1.5 }],
      [{ ...heldFile, unexpected: true }],
    ]) {
      expect(() => decodeWorkspaceResult(method, { ...base, heldFiles })).toThrow(
        ProtocolShapeError,
      );
    }
    expect(() => decodeWorkspaceResult(method, base)).toThrow(ProtocolShapeError);
  });
}
