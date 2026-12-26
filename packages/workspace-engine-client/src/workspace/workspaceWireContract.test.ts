import { ProtocolShapeError } from "../wireSchema";
import { describe, expect, it } from "vitest";
import { validateFieldValue } from "@dohc/workspace-contracts/collection-values";
import pipelineFixture from "../../../../crates/dohc-engine-domain/tests/fixtures/collection-field-pipeline.json";
import {
  WORKSPACE_METHOD,
  decodeWorkspaceResult,
  encodeCollectionQueryParams,
} from "./workspaceWireContract";
import { encodeFixtureBigInts } from "../testing/fixtureBigInts";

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

describe("workspace wire schemas", () => {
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
    },
  );

  it("decodes collection listings, details and pending adoptions", () => {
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
            recordId: "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa",
            collectionPath: "projects",
            filePath: "projects/roadmap.md",
            objectId: "object",
          },
        ],
        nextCursor: null,
      }).adoptions,
    ).toHaveLength(1);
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
