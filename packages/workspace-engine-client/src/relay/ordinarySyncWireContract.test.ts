import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ProtocolShapeError } from "../wireSchema";
import {
  decodeHeldContributions,
  decodeHostedSyncResult,
  decodeOrdinaryPublicationState,
  decodeOrdinarySyncResult,
} from "./ordinarySyncWireContract";
import { canonicalJson } from "./releasedLineageBinding";
import vectors from "./releasedLineageBindingVectors.json" with { type: "json" };

const decline = {
  path: "work.md",
  objectId: "work.md",
  versionId: "main",
  lineagePruned: false,
  headBlobSha256: null,
  constraint: "MAX_YDOC_UPDATE_BYTES",
  limitBytes: 20,
  observedBytes: 21,
};
const change = { versionId: "main", path: "work.md", operation: "write", contentKind: "text" };
const refusal = {
  workspaceId: "workspace",
  originId: "peer",
  originSeq: 1,
  opKind: "text.write",
  code: "invalid-input",
  reason: "Cannot apply this operation.",
};
const pull = {
  status: "complete",
  pushed: 0,
  skipped: 0,
  conflictsOpened: 0,
  hasMore: false,
  sharingDeclined: [decline],
  holdsWork: true,
  fetched: 2,
  applied: 1,
  refused: 1,
  nextCursor: 9,
  pendingCursor: { kind: "relay", token: "opaque-issued-token" },
  ownerAdmissionPending: [],
  changedPaths: [change],
  refusals: [refusal],
};

describe("ordinary native sync contract", () => {
  it("accepts a push whose file is still on its way", () => {
    expect(decodeOrdinarySyncResult("sync.push", { fileSending: true })).toEqual({
      fileSending: true,
    });
    for (const value of [{}, { fileSending: false }])
      expect(() => decodeOrdinarySyncResult("sync.push", value)).toThrow(ProtocolShapeError);
  });

  it("accepts only a nonempty fetched page token, or large files still arriving", () => {
    expect(
      decodeOrdinarySyncResult("sync.fetchPull", { pageToken: "batch", ignored: true }),
    ).toEqual({ pageToken: "batch" });
    expect(decodeOrdinarySyncResult("sync.fetchPull", { filesArriving: true })).toEqual({
      filesArriving: true,
    });
    for (const value of [
      {},
      { filesArriving: false },
      { pageToken: "" },
      { pageToken: 1 },
      { pendingCursor: pull.pendingCursor },
    ]) {
      expect(() => decodeOrdinarySyncResult("sync.fetchPull", value)).toThrow(ProtocolShapeError);
    }
  });

  it("tells large files that were sent from a server that takes none", () => {
    const refused = [{ versionId: "main", objectId: "film", sha256: "a", code: "QUOTA_EXCEEDED" }];
    const sent = { accepted: true, hasChanges: true, hasMore: false, refused };
    for (const value of [sent, { accepted: false }, { accepted: false, refused }]) {
      expect(decodeOrdinarySyncResult("sync.sendLargeFiles", { ...value, ignored: 1 })).toEqual(
        value,
      );
    }
    for (const value of [{}, { accepted: true }, { ...sent, refused: [{ versionId: "main" }] }]) {
      expect(() => decodeOrdinarySyncResult("sync.sendLargeFiles", value)).toThrow(
        ProtocolShapeError,
      );
    }
  });

  it("preserves producing versions, full refusal evidence and the issued token", () => {
    expect(
      decodeOrdinarySyncResult("sync.applyPull", {
        ...pull,
        ignored: true,
        pendingCursor: { ...pull.pendingCursor, ignored: true },
      }),
    ).toEqual({
      status: "complete",
      fetched: 2,
      applied: 1,
      refused: 1,
      skipped: 0,
      conflictsOpened: 0,
      hasMore: false,
      holdsWork: true,
      nextCursor: 9,
      pendingCursor: pull.pendingCursor,
      changedPaths: [change],
      refusals: [refusal],
      sharingDeclined: [decline],
    });
  });

  it("rejects an unusable pull result", () => {
    for (const patch of [
      { fetched: undefined },
      { applied: "1" },
      { refused: null },
      { nextCursor: -1 },
      { skipped: Number.MAX_SAFE_INTEGER + 1 },
      { conflictsOpened: 0.5 },
      { hasMore: null },
      { holdsWork: undefined },
      { status: "crashedAfterApply" },
      { status: "crashedAfterRemoteCommit" },
      { pendingCursor: null },
      { pendingCursor: { kind: "shareView", token: "opaque-issued-token" } },
      { pendingCursor: { kind: "relay", token: "" } },
      { changedPaths: [{ ...change, versionId: undefined }] },
      { changedPaths: [{ ...change, operation: "move" }] },
      { changedPaths: [{ ...change, contentKind: "unknown" }] },
      { changedPaths: null },
      { refusals: [{ ...refusal, workspaceId: undefined }] },
      { refusals: [{ ...refusal, reason: null }] },
      { sharingDeclined: [{ ...decline, objectId: "" }] },
      { sharingDeclined: [{ ...decline, versionId: "" }] },
      { sharingDeclined: [{ ...decline, lineagePruned: "true" }] },
      { sharingDeclined: [{ ...decline, path: "" }] },
      { sharingDeclined: [{ ...decline, limitBytes: -1 }] },
      { sharingDeclined: [{ ...decline, observedBytes: Number.MAX_SAFE_INTEGER + 1 }] },
    ]) {
      expect(() => decodeOrdinarySyncResult("sync.applyPull", { ...pull, ...patch })).toThrow(
        ProtocolShapeError,
      );
      expect(() => decodeOrdinarySyncResult("sync.applyPull", { ...pull, ...patch })).toThrow(
        "sync.applyPull result",
      );
    }
  });

  it("accepts secret deletion and strips unrelated fields", () => {
    const result = decodeOrdinarySyncResult("sync.applyPull", {
      ...pull,
      changedPaths: [{ ...change, operation: "delete", contentKind: "secret", ignored: true }],
    });
    if (result.status !== "complete") throw new Error("Expected a complete page.");
    expect(result.changedPaths).toEqual([
      { ...change, operation: "delete", contentKind: "secret" },
    ]);
  });
});

const holds = [
  { objectId: "a", reason: "hosted-backfill-path-held", path: "docs/a.md", heldBy: "b" },
  { objectId: "c", reason: "hosted-conflict-parent-withheld", conflictId: "conflict" },
  { objectId: "d", reason: "hosted-backfill-work-waiting" },
  { objectId: "e", reason: "hosted-scope-path-mismatch", scopePath: "docs/e.md", headPath: null },
  { objectId: "f", reason: "hosted-live-edit-unadmitted" },
  {
    objectId: "g",
    reason: "released-lineage-unsettled",
    path: "docs/g.md",
    bindingDigest: vectors.valid[0]!.digest,
    continuation: "frozen",
    bindingStale: false,
  },
];
const hosted = {
  fetched: 2,
  applied: 1,
  refused: 1,
  skipped: 0,
  conflictsOpened: 0,
  hasMore: true,
  pendingCursor: { kind: "hosted", token: "opaque-issued-token" },
  changedPaths: [change],
  changedPathsOmitted: 0,
  refusals: [refusal],
  refusalsOmitted: 0,
  sharingDeclined: [],
  sharingDeclinedOmitted: 0,
  held: holds,
  heldThrough: null,
  newlyHeld: [],
  newlyHeldOmitted: 0,
  departed: ["gone"],
  departedThrough: null,
};

describe("hosted native sync contract", () => {
  it("keeps the issued hosted cursor, every hold with its fields, departed documents, and a pass that adopted a scope", () => {
    expect(decodeHostedSyncResult("sync.pullHosted", { ...hosted, ignored: true })).toEqual(hosted);
    expect(
      decodeHostedSyncResult("sync.pullHosted", { ...hosted, pendingCursor: null, held: [] })
        .pendingCursor,
    ).toBeNull();
  });

  it("rejects a held list that contradicts where it stops", () => {
    for (const patch of [
      { held: holds.slice(0, 2), heldThrough: "a" },
      { held: holds.slice(0, 2), heldThrough: "b" },
      { held: [], heldThrough: "a" },
      { held: [holds[1], holds[0]] },
      { held: [holds[0], holds[0]] },
      { held: holds.slice(0, 2), heldThrough: "" },
      { heldThrough: undefined },
    ]) {
      expect(() => decodeHostedSyncResult("sync.pullHosted", { ...hosted, ...patch })).toThrow(
        "hosted sync.pullHosted result",
      );
    }
  });

  it("rejects an unusable hosted pass", () => {
    for (const patch of [
      { pendingCursor: { kind: "relay", token: "opaque-issued-token" } },
      { pendingCursor: undefined },
      { held: undefined },
      { held: [{ objectId: "a", reason: "hosted-backfill-path-held" }] },
      { held: [{ objectId: "a", reason: "unknown" }] },
      { held: [{ ...holds[3], headPath: "" }] },
      { status: "complete", nextCursor: 1, held: null },
      { departed: undefined },
      { departed: null },
      { departed: [""] },
    ]) {
      expect(() => decodeHostedSyncResult("sync.pullHosted", { ...hosted, ...patch })).toThrow(
        "hosted sync.pullHosted result",
      );
    }
  });

  it("rejects an ordinary pull and an ordinary commit as hosted results", () => {
    expect(() => decodeHostedSyncResult("sync.pullHosted", pull)).toThrow(ProtocolShapeError);
    expect(() =>
      decodeHostedSyncResult("sync.commitCursor", { committed: true, sharingDeclined: [] }),
    ).toThrow(ProtocolShapeError);
    expect(() =>
      decodeHostedSyncResult("sync.commitCursor", {
        committed: true,
        hasMore: false,
        retirement: null,
        sharingDeclined: [],
      }),
    ).toThrow(ProtocolShapeError);
    expect(() => decodeHostedSyncResult("sync.createHostedReplica", { hosted: false })).toThrow(
      ProtocolShapeError,
    );
  });
});

const sha = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const [listedArtifact, emptyArtifact] = vectors.artifacts as [
  (typeof vectors.artifacts)[number],
  (typeof vectors.artifacts)[number],
];
const bound = JSON.parse(vectors.valid[0]!.canonical);
const held = {
  objectId: bound.objectId,
  path: "notes/plan.md",
  bindingDigest: vectors.valid[0]!.digest,
  continuation: "frozen",
  bindingStale: false,
};
const markdown = "# Plan\n\nRetained.\n";
const [carried, outbox] = vectors.commitments[0]!.contributions as unknown as [
  Record<string, unknown>,
  Record<string, unknown>,
];
const { authors: _carriedAuthors, ...carriedAt } = carried;
const { authors: _outboxAuthors, ...outboxAt } = outbox;
const artifactBytes = Buffer.from(listedArtifact.canonical, "utf8");
const complete = {
  status: "complete",
  reasons: [],
  mergedContributions: listedArtifact.mergedContributions,
  contributionsSha256: listedArtifact.sha256,
  contributionsByteLength: artifactBytes.length,
  contributionsTooLarge: false,
  markdown,
  markdownSha256: sha(markdown),
  markdownByteLength: Buffer.byteLength(markdown),
  inbandLimitBytes: 49152,
};
const inspected = { ...held, status: "current", preservation: complete, resolution: null };
const nothingMerged = emptyArtifact.mergedContributions;
const tooLarge = {
  ...complete,
  contributionsSha256: null,
  contributionsByteLength: null,
  contributionsTooLarge: true,
};

describe("held document inspection contract", () => {
  it("keeps complete preservation, its artifact's digest and length, its merged commitment and its exact text", () => {
    expect(decodeHostedSyncResult("sync.heldDocument", inspected)).toEqual(inspected);
    const streamed = { ...complete, markdown: null };
    expect(
      decodeHostedSyncResult("sync.heldDocument", { ...inspected, preservation: streamed })
        ?.preservation,
    ).toEqual(streamed);
    const contained = { ...complete, mergedContributions: nothingMerged };
    expect(
      decodeHostedSyncResult("sync.heldDocument", { ...inspected, preservation: contained })
        ?.preservation,
    ).toEqual(contained);
    expect(decodeHostedSyncResult("sync.heldDocument", null)).toBeNull();
  });

  const reason = (code: string, status: string, total: number, ...examples: unknown[]) => ({
    reason: code,
    status,
    total,
    omitted: total - examples.length,
    examples,
  });
  const at = (namespace: string | null, contribution: unknown = null) => ({
    namespace,
    contribution,
  });
  const incomplete = (status: string, ...reasons: unknown[]) => ({
    ...complete,
    status,
    reasons,
    mergedContributions: nothingMerged,
    markdown: null,
    markdownSha256: null,
    markdownByteLength: null,
  });
  const pending = reason("pending-contribution-dependencies", "pending-dependencies", 1, at(null));
  const missing = reason("source-missing", "missing-evidence", 1, at("relay-a", outboxAt));
  const contradictory = reason("contradictory-evidence", "invalid-evidence", 1, at("relay-b"));

  const nine = Array.from({ length: 9 }, () => at(null));
  it("rejects a held document result whose evidence contradicts itself", () => {
    for (const [_case, patch] of [
      ["another binding's digest that is no SHA-256", { bindingDigest: "0".repeat(63) }],
      ["a stale binding that preserves", { status: "stale" }],
      ["a current binding with nothing inspected", { preservation: null }],
      ["a stale-marked hold that claims to be current", { bindingStale: true }],
      [
        "text its digest does not name",
        { preservation: { ...complete, markdown: `${markdown}!` } },
      ],
      ["text its length does not name", { preservation: { ...complete, markdownByteLength: 1 } }],
      ["complete with a reason", { preservation: { ...complete, reasons: [missing] } }],
      [
        "incomplete with text",
        { preservation: { ...complete, status: "missing-evidence", reasons: [missing] } },
      ],
      [
        "an unknown reason",
        { preservation: incomplete("invalid-evidence", reason("guess", "invalid-evidence", 1)) },
      ],
      [
        "a reason under another reason's status",
        {
          preservation: incomplete(
            "invalid-evidence",
            reason("source-missing", "invalid-evidence", 1),
          ),
        },
      ],
      [
        "a pending reason claiming invalid evidence",
        {
          preservation: incomplete(
            "invalid-evidence",
            reason("pending-head-dependencies", "invalid-evidence", 1),
          ),
        },
      ],
      [
        "a status better than its worst reason",
        { preservation: incomplete("pending-dependencies", missing, pending) },
      ],
      [
        "a status better than a worst reason listed without examples",
        {
          preservation: incomplete(
            "missing-evidence",
            missing,
            reason("malformed-authorship", "invalid-evidence", 3),
          ),
        },
      ],
      [
        "a status worse than its worst reason",
        { preservation: incomplete("invalid-evidence", missing) },
      ],
      ["no reasons but an incomplete status", { preservation: incomplete("missing-evidence") }],
      [
        "examples and omitted findings past the total",
        { preservation: incomplete("missing-evidence", { ...missing, total: 1, omitted: 1 }) },
      ],
      [
        "examples and omitted findings short of the total",
        { preservation: incomplete("missing-evidence", { ...missing, total: 5, omitted: 3 }) },
      ],
      [
        "a reason no finding gave",
        {
          preservation: incomplete(
            "missing-evidence",
            reason("source-missing", "missing-evidence", 0),
          ),
        },
      ],
      [
        "more than eight examples",
        {
          preservation: incomplete(
            "missing-evidence",
            reason("source-missing", "missing-evidence", 9, ...nine),
          ),
        },
      ],
      ["a reason listed twice", { preservation: incomplete("missing-evidence", missing, missing) }],
      [
        "reasons out of order",
        { preservation: incomplete("invalid-evidence", contradictory, missing) },
      ],
      [
        "a negative omitted count",
        { preservation: incomplete("missing-evidence", { ...missing, total: 0, omitted: -1 }) },
      ],
      [
        "a fractional total",
        { preservation: incomplete("missing-evidence", { ...missing, total: 1.5, omitted: 0.5 }) },
      ],
      [
        "an example with no SHA-256",
        {
          preservation: incomplete(
            "missing-evidence",
            reason(
              "source-missing",
              "missing-evidence",
              1,
              at("relay-a", { ...outboxAt, updateDigest: "not-a-digest" }),
            ),
          ),
        },
      ],
      [
        "an example at journal cursor zero",
        {
          preservation: incomplete(
            "missing-evidence",
            reason(
              "source-missing",
              "missing-evidence",
              1,
              at("relay-a", { ...carriedAt, journalCursor: 0 }),
            ),
          ),
        },
      ],
      [
        "merged work under the empty list's digest",
        { preservation: { ...complete, mergedContributions: { ...nothingMerged, count: 1 } } },
      ],
      [
        "nothing merged under another digest",
        {
          preservation: {
            ...complete,
            mergedContributions: { ...listedArtifact.mergedContributions, count: 0 },
          },
        },
      ],
      [
        "a merged digest that is no SHA-256",
        { preservation: { ...complete, mergedContributions: { count: 1, digest: "d" } } },
      ],
      [
        "the artifact's own digest for the merged list",
        {
          preservation: {
            ...complete,
            mergedContributions: { count: 1, digest: listedArtifact.sha256 },
          },
        },
      ],
      [
        "an artifact digest that is no SHA-256",
        { preservation: { ...complete, contributionsSha256: "A".repeat(64) } },
      ],
      ["an empty artifact", { preservation: { ...complete, contributionsByteLength: 0 } }],
      [
        "no artifact",
        {
          preservation: {
            ...complete,
            contributionsSha256: undefined,
            contributionsByteLength: undefined,
          },
        },
      ],
      [
        "no artifact, not too large",
        { preservation: { ...tooLarge, contributionsTooLarge: false } },
      ],
      [
        "no merged commitment, not too large",
        { preservation: { ...complete, mergedContributions: null } },
      ],
      [
        "no artifact digest, not too large",
        { preservation: { ...complete, contributionsSha256: null } },
      ],
      [
        "no artifact length, not too large",
        { preservation: { ...complete, contributionsByteLength: null } },
      ],
      [
        "an artifact too large to name, named",
        { preservation: { ...complete, contributionsTooLarge: true } },
      ],
      [
        "a too-large artifact with no merged commitment",
        { preservation: { ...tooLarge, mergedContributions: null } },
      ],
      [
        "a too-large artifact's merged work under the empty list's digest",
        { preservation: { ...tooLarge, mergedContributions: { ...nothingMerged, count: 1 } } },
      ],
      [
        "a too-large artifact's digest",
        { preservation: { ...tooLarge, contributionsSha256: listedArtifact.sha256 } },
      ],
      [
        "a too-large artifact's length",
        { preservation: { ...tooLarge, contributionsByteLength: artifactBytes.length } },
      ],
      [
        "no word on whether the artifact is too large",
        { preservation: { ...complete, contributionsTooLarge: undefined } },
      ],
      ["a resolution this round never records", { resolution: {} }],
    ] as const) {
      expect(() => decodeHostedSyncResult("sync.heldDocument", { ...inspected, ...patch })).toThrow(
        ProtocolShapeError,
      );
    }
  });
});

describe("held document contribution artifact", () => {
  const artifact = JSON.parse(listedArtifact.canonical);
  const namedBytes = (bytes: Buffer) =>
    [
      bytes,
      {
        ...inspected,
        preservation: {
          ...complete,
          contributionsSha256: sha(bytes),
          contributionsByteLength: bytes.length,
        },
      },
    ] as const;
  const named = (value: unknown, text = canonicalJson(value)) =>
    namedBytes(Buffer.from(text, "utf8"));
  const current = (value: unknown) => decodeHostedSyncResult("sync.heldDocument", value)!;

  it("rejects held contributions whose bytes and inspection disagree", () => {
    for (const [_case, [bytes, inspection]] of [
      [
        "bytes its length does not name",
        [Buffer.concat([artifactBytes, Buffer.from(" ")]), inspected],
      ],
      [
        "bytes its digest does not name",
        [Buffer.from(listedArtifact.canonical.replace('relay-a"}]', 'relay-b"}]')), inspected],
      ],
      [
        "a stale inspection",
        [artifactBytes, { ...inspected, status: "stale", preservation: null, bindingStale: true }],
      ],
      [
        "an inspection whose artifact is too large",
        [artifactBytes, { ...inspected, preservation: tooLarge }],
      ],
      ["bytes that are no UTF-8", namedBytes(Buffer.from([0x7b, 0xff, 0x7d]))],
      ["bytes that are no JSON", named(null, "{")],
      ["whitespace", named(null, JSON.stringify(artifact, null, 1))],
      ["keys out of order", named(null, JSON.stringify({ version: 1, ...artifact }))],
      ["another format version", named({ ...artifact, version: 2 })],
      ["an unknown key", named({ ...artifact, extra: 1 })],
      ["no binding", named({ ...artifact, binding: null })],
      [
        "another binding",
        named({ ...artifact, binding: { ...bound, headDigest: "c".repeat(64) } }),
      ],
      [
        "covered work left out",
        named({
          ...artifact,
          coveredContributions: [{ namespace: "relay-a", contributions: [outbox] }],
        }),
      ],
      [
        "covered work credited to someone else",
        named({
          ...artifact,
          coveredContributions: [
            {
              namespace: "relay-a",
              contributions: [{ ...carried, authors: [{ kind: "unattributed" }] }, outbox],
            },
          ],
        }),
      ],
      [
        "covered work under another tail",
        named({
          ...artifact,
          coveredContributions: [{ ...artifact.coveredContributions[0], namespace: "relay-b" }],
        }),
      ],
      [
        "covered work for a tail that does not read",
        named({
          ...artifact,
          coveredContributions: [
            ...artifact.coveredContributions,
            { namespace: "relay-b", contributions: [carried] },
          ],
        }),
      ],
      ["no covered work", named({ ...artifact, coveredContributions: [] })],
      [
        "covered work with malformed authorship",
        named({
          ...artifact,
          coveredContributions: [
            { namespace: "relay-a", contributions: [{ ...carried, authors: [] }, outbox] },
          ],
        }),
      ],
      [
        "a covered tail with another key",
        named({
          ...artifact,
          coveredContributions: [{ ...artifact.coveredContributions[0], extra: 1 }],
        }),
      ],
      [
        "a merged contribution nothing covers",
        named({ ...artifact, mergedContributionIds: [{ ...outbox, sequence: 4 }] }),
      ],
      [
        "a merged contribution credited to someone else",
        named({
          ...artifact,
          mergedContributionIds: [{ ...outbox, authors: [{ kind: "agent", agentId: "stranger" }] }],
        }),
      ],
      [
        "a merged contribution without its authors",
        named({ ...artifact, mergedContributionIds: [outboxAt] }),
      ],
      [
        "merged contributions out of canonical order",
        named({ ...artifact, mergedContributionIds: [outbox, carried] }),
      ],
      [
        "a merged contribution listed twice",
        named({ ...artifact, mergedContributionIds: [outbox, outbox] }),
      ],
      [
        "merged work its commitment does not name",
        named({ ...artifact, mergedContributionIds: [carried] }),
      ],
      [
        "less merged work than its commitment names",
        named({ ...artifact, mergedContributionIds: [] }),
      ],
    ] as const) {
      expect(() => decodeHeldContributions(bytes, current(inspection))).toThrow(ProtocolShapeError);
    }
  });
});

describe("ordinary publication state", () => {
  const written = {
    stageKey: "reply",
    state: "present",
    outcome: "written",
    threadId: "thread",
    coordinates: [
      { originId: "origin", originSeq: 3, state: "pushed" },
      { originId: "origin", originSeq: 4, state: "pending" },
      { originId: "origin", originSeq: 5, state: "refused" },
    ],
  };
  const lost = {
    stageKey: "decision",
    state: "present",
    outcome: "lost",
    threadId: "thread",
    winnerMessageId: "other",
    coordinates: [],
  };
  const absent = { stageKey: "post", state: "absent" };
  const keys = ["reply", "decision", "post"];

  it("rejects a publication state that is not well-formed", () => {
    for (const [_case, value] of [
      ["an extra field", { stages: [{ ...written, extra: true }, lost, absent] }],
      [
        "an extra coordinate field",
        {
          stages: [
            { ...written, coordinates: [{ ...written.coordinates[0], extra: 1 }] },
            lost,
            absent,
          ],
        },
      ],
      [
        "an absent stage with a receipt",
        { stages: [written, lost, { ...absent, outcome: "written" }] },
      ],
      ["an unknown state", { stages: [written, lost, { ...absent, state: "unknown" }] }],
      ["an unknown outcome", { stages: [{ ...written, outcome: "saved" }, lost, absent] }],
      [
        "an unknown coordinate state",
        {
          stages: [
            { ...written, coordinates: [{ ...written.coordinates[0], state: "acked" }] },
            lost,
            absent,
          ],
        },
      ],
      [
        "a negative sequence",
        {
          stages: [
            { ...written, coordinates: [{ ...written.coordinates[0], originSeq: -1 }] },
            lost,
            absent,
          ],
        },
      ],
      ["an empty thread", { stages: [{ ...written, threadId: "" }, lost, absent] }],
      ["a missing stage", { stages: [written, lost] }],
      ["stages out of order", { stages: [lost, written, absent] }],
      [
        "a winner on a written stage",
        { stages: [{ ...written, winnerMessageId: "other" }, lost, absent] },
      ],
      [
        "journal rows on a lost stage",
        { stages: [written, { ...lost, coordinates: written.coordinates }, absent] },
      ],
      [
        "a written stage with no journal rows",
        { stages: [{ ...written, coordinates: [] }, lost, absent] },
      ],
    ] as const) {
      expect(() => decodeOrdinaryPublicationState(value, keys)).toThrow(ProtocolShapeError);
    }
  });
});
