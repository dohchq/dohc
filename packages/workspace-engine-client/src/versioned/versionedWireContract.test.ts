import { ProtocolShapeError } from "../wireSchema";
import { describe, expect, it } from "vitest";
import { decodeVersionedResult, VERSIONED_METHOD } from "./versionedWireContract";

const validMoment = {
  momentOrder: 1,
  momentId: "m1",
  versionId: "main",
  objectId: "o",
  path: "a.md",
  recordedAtMs: 1,
  operation: "write",
  afterContentKind: "text",
  afterBlobSha256: "b",
  afterBinarySha256: null,
  beforePresent: false,
  beforeContentKind: "text",
  beforeBlobSha256: null,
  beforeBinarySha256: null,
  beforeLatestMomentId: null,
  metadataOrigin: "api",
  authors: null,
  syncRecordOnly: false,
  afterText: "a",
  afterByteLength: 1,
  afterInbandLimitBytes: null,
  beforeText: null,
  beforeByteLength: null,
  beforeInbandLimitBytes: null,
};

describe("versioned result decoder rejection", () => {
  it("keeps every author of a moment and each corrupt entry", () => {
    const authors = [
      { kind: "human", humanId: "ada", onBehalfOf: "ada" },
      { kind: "agent", agentId: "agent" },
      { corrupt: true },
      { kind: "unattributed" },
    ];
    expect(
      decodeVersionedResult(VERSIONED_METHOD.momentsGet, { ...validMoment, authors })?.authors,
    ).toEqual(authors);
    expect(() =>
      decodeVersionedResult(VERSIONED_METHOD.momentsGet, {
        ...validMoment,
        authors: { kind: "agent", agentId: "agent" },
      }),
    ).toThrow(ProtocolShapeError);
  });

  it("keeps a live author snapshot's account holder, declared agent, and link holder", () => {
    const authors = [
      { kind: "human", humanId: "owner", humanName: "Owner" },
      { kind: "agent", agentId: "writer", agentName: "Writer", onBehalfOf: "owner", depth: 1 },
      { kind: "link", publicPrincipalId: "public_1", label: "Anonymous" },
      { kind: "link", grantId: "grant", grantGeneration: 2, principalId: "holder" },
    ];
    expect(
      decodeVersionedResult(VERSIONED_METHOD.momentsGet, { ...validMoment, authors })?.authors,
    ).toEqual(authors);
    for (const author of [
      { kind: "human", humanId: "owner", humanName: "Owner", onBehalfOf: "owner" },
      { kind: "human", humanId: "owner", humanName: 1 },
      { kind: "link", publicPrincipalId: "public_1" },
      { kind: "link", publicPrincipalId: "public_1", label: "Anonymous", grantId: "grant" },
      { kind: "link", grantId: "grant", grantGeneration: 2, principalId: "holder", label: "Ana" },
      { kind: "agent", agentId: "writer", agentName: null },
    ]) {
      expect(
        () =>
          decodeVersionedResult(VERSIONED_METHOD.momentsGet, { ...validMoment, authors: [author] }),
        JSON.stringify(author),
      ).toThrow(ProtocolShapeError);
    }
  });
});

describe("versionedText.list hasYdocMarker", () => {
  // hasYdocMarker is what stops the desktop capture layer from retiring a
  // settled Y.Doc for exceeding a cap a Y.Doc is not bound by. A row that
  // silently defaulted to false would re-open exactly that data-loss path, so
  // an absent key must be a protocol violation, the same rule already applied
  // to `materialized`.
  const row = (overrides: Record<string, unknown> = {}) => ({
    path: "notes/settled.md",
    objectId: "object-1",
    contentKind: "text",
    sha256: "a".repeat(64),
    byteLength: 12,
    binarySha256: null,
    updatedAtMs: 1,
    latestMomentId: "moment-1",
    metadataOrigin: "ydoc",
    hasYdocMarker: true,
    ...overrides,
  });

  it("Rejects a row with no hasYdocMarker instead of assuming unowned", () => {
    const { hasYdocMarker: _omitted, ...withoutFlag } = row();
    expect(() =>
      decodeVersionedResult(VERSIONED_METHOD.textList, {
        files: [withoutFlag],
        nextAfterPath: null,
      }),
    ).toThrow(ProtocolShapeError);
  });
});

const operationResult = {
  operationId: "dohc-operation:minted",
  versionId: "main",
  momentCount: 15000,
};
it("requires and preserves Undo members that were not restored", () => {
  const reply = {
    ...operationResult,
    compensationOperationId: "dohc-operation:undo:committed",
    deduped: true,
    materialized: true,
    notRestored: ["moved/source.md"],
  };
  expect(decodeVersionedResult(VERSIONED_METHOD.historyUndo, reply)).toEqual(reply);
  const { notRestored: _omitted, ...missing } = reply;
  expect(() => decodeVersionedResult(VERSIONED_METHOD.historyUndo, missing)).toThrow(
    ProtocolShapeError,
  );
});
