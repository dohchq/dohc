import { ProtocolShapeError } from "../wireSchema";
import { describe, expect, it } from "vitest";
import { decodeYdocResult, YDOC_METHOD } from "./ydocWireContract";

// The settle result carries two fields with safety meaning:
// `content: string | null` (null = the artifact was past the in-band cap,
// read the file instead) and `materialized: boolean` (false = the settle
// committed but the file never moved). The daemon test proves the engine
// emits them and the capture test proves the desktop handles them; this pins
// the decoder in between.

function settleResult(overrides: Record<string, unknown> = {}) {
  return {
    momentId: "moment-1",
    path: "notes/big.md",
    content: "# Body\n",
    sha256: "a".repeat(64),
    materialized: true,
    projection: {
      contentKind: "richdoc",
      sourceStateVectorSha256: "b".repeat(64),
      destructive: false,
    },
    ...overrides,
  };
}

describe("ydoc.settle result", () => {
  it("accepts content: null — the over-cap answer", () => {
    const decoded = decodeYdocResult(YDOC_METHOD.settle, settleResult({ content: null }));
    // null must survive as null: coercing it to "" here would hand the capture
    // layer an empty body to mirror onto disk, which is the data loss this
    // whole change exists to stop.
    expect(decoded.content).toBeNull();
  });

  it("Rejects an absent materialized key rather than assuming the file landed", () => {
    const { materialized: _omitted, ...withoutMaterialized } = settleResult();
    expect(() => decodeYdocResult(YDOC_METHOD.settle, withoutMaterialized)).toThrow(
      ProtocolShapeError,
    );
  });
});

// Two independent facts gate the open consumer's refusal. `head` says
// whether the entered version has a snapshot for the path; `lineage` says
// whether the daemon resumed durable CRDT state. Only both absent means the
// session is bound to an empty doc over nothing — head-absent alone is the
// crash-orphaned draft the daemon resurrects, whose rows hold the user's only
// copy. A decoder that defaulted either one to its permissive value would turn
// the refusal off, or throw those edits away, without a word. Both required.
function openResult(overrides: Record<string, unknown> = {}) {
  return {
    headSha256: "a".repeat(64),
    sessionId: "ydoc-1",
    objectId: "object-1",
    path: "notes/solo.md",
    contentKind: "richdoc",
    head: "present",
    lineage: "existing",
    unsettled: false,
    lineageClaimId: null,
    lineageOriginatedHere: false,
    ...overrides,
  };
}

describe("ydoc.open result", () => {
  it("rejects malformed artifact asset authority", () => {
    const asset = {
      id: "image-1",
      mimeType: "image/png",
      created: 12,
      ref: "drawings/board.assets/image.png",
      sha256: "a".repeat(64),
    };
    for (const invalid of [
      { ...asset, ref: "../outside.png" },
      { ...asset, ref: "drawings/bad:name.png" },
      { ...asset, ref: "drawings/bad\u0000name.png" },
      { ...asset, ref: "drawings/bad\u0085name.png" },
      { ...asset, ref: "drawings/bad\ud800name.png" },
      { ...asset, ref: "drawings/bad\udc00name.png" },
      { ...asset, sha256: "A".repeat(64) },
      { ...asset, created: -1 },
      { ...asset, created: Number.MAX_SAFE_INTEGER + 1 },
      { ...asset, lastRetrieved: Number.MAX_SAFE_INTEGER + 1 },
      { ...asset, version: Number.MAX_SAFE_INTEGER + 1 },
      { ...asset, id: "" },
      { ...asset, mimeType: "" },
    ]) {
      expect(() =>
        decodeYdocResult(YDOC_METHOD.open, openResult({ artifactAssets: [invalid] })),
      ).toThrow(ProtocolShapeError);
    }
  });

  it("rejects an absent unsettled key instead of assuming the file has every update", () => {
    const { unsettled: _omitted, ...withoutUnsettled } = openResult();
    expect(() => decodeYdocResult(YDOC_METHOD.open, withoutUnsettled)).toThrow(ProtocolShapeError);
  });

  it("Rejects an absent lineage key instead of assuming there is nothing to lose", () => {
    const { lineage: _omitted, ...withoutLineage } = openResult();
    expect(() => decodeYdocResult(YDOC_METHOD.open, withoutLineage)).toThrow(ProtocolShapeError);
  });
});
