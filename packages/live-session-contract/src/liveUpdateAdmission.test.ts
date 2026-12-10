import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import vectors from "../vectors/live-update-admission-vectors.json";
import type { LiveAuthorEntry } from "./liveAuthorship.js";
import {
  admitsLiveAuthorship,
  AGENT_DECLARATION_MAX_DEPTH,
  LIVE_UPDATE_IDENTIFIER_MAX_BYTES,
  LIVE_UPDATE_YJS_CLIENT_ID_MAX,
  LIVE_UPDATE_YJS_END_CLOCK_MAX,
  LIVE_UPDATE_YJS_START_CLOCK_MAX,
  parseAdmittedLiveUpdate,
  parseAdmittedLiveUpdateMetadata,
  parseCanonicalAdmittedLiveUpdateMetadata,
  parseAgentDeclaration,
  parseLiveDocumentKey,
  parseLiveUpdateAcceptResult,
  parseLiveUpdateDigest,
  parseLiveUpdateHostApplicationAck,
  parseLiveUpdateReceipt,
  parseLiveUpdateRefusal,
  parseLiveUpdateRetry,
  parseLiveUpdateStructRange,
  parseLiveUpdateStructRanges,
  parseLiveUpdateSubmission,
  parseLiveUpdateSubmissionMetadata,
  parseRelayAcceptedLiveUpdate,
  parseServerDerivedLiveUpdateAuthority,
} from "./liveUpdateAdmission.js";

const digestA = "a".repeat(64);

const binding = {
  workspaceId: "workspace-1",
  mainVersionId: "main-1",
  objectId: "object-1",
  lineageClaimId: "lineage-1",
  currentPath: "notes/a.md",
  selectorPaths: ["notes/a.md"],
  restoreFenceGeneration: 0,
};

const authority = {
  principalKind: "named",
  principalId: "person-1",
  grantId: "grant-1",
  grantGeneration: 1,
};

const receipt = {
  deliveryId: "delivery-1",
  updateDigest: digestA,
  journalCursor: 1,
  acceptingHostEpoch: 2,
};

const accepted = {
  receipt,
  binding,
  authority,
  receivedAtMs: 0,
};

const admittedMetadata = {
  accepted,
  firstSeen: [{ clientId: 1, startClock: 0, endClock: 1 }],
};

const vectorParsers = {
  parseAdmittedLiveUpdateMetadata,
  parseLiveDocumentKey,
  parseLiveUpdateAcceptResult,
  parseLiveUpdateHostApplicationAck,
  parseLiveUpdateReceipt,
  parseLiveUpdateStructRange,
  parseLiveUpdateSubmissionMetadata,
  parseRelayAcceptedLiveUpdate,
  parseServerDerivedLiveUpdateAuthority,
} as const;

function vectorParser(name: string): (value: unknown) => unknown {
  const parser = vectorParsers[name as keyof typeof vectorParsers];
  if (parser === undefined) throw new Error(`Unknown vector parser: ${name}`);
  return parser as (value: unknown) => unknown;
}

function withoutField(value: object, field: string): Record<string, unknown> {
  const copy = structuredClone(value) as Record<string, unknown>;
  delete copy[field];
  return copy;
}

function withUnknown(value: object): Record<string, unknown> {
  return { ...structuredClone(value), unexpected: true };
}

describe("live-update shared vectors", () => {
  for (const row of vectors.jsonNumbers) {
    it(`shares JSON numeric semantics: ${row.case}`, () => {
      expect(vectorParser(row.parser)(JSON.parse(row.json))).toEqual(row.expected);
    });
  }

  for (const row of vectors.applicationBytes) {
    it(`shares the metadata and binary boundary: ${row.case}`, () => {
      const bytes = Uint8Array.from(row.bytes);
      if (!row.parserAccepted) {
        expect(() => parseAdmittedLiveUpdate(row.metadata, bytes)).toThrow();
        return;
      }
      const parsed = parseAdmittedLiveUpdate(row.metadata, bytes);
      expect(Array.from(parsed.updateBytes)).toEqual(row.bytes);
      // These vectors distinguish parser normalization from the Rust consumer's
      // raw immutable-record check. The shared parser does not prove a commit.
      const canonical = isDeepStrictEqual(parsed.metadata, row.metadata);
      const digestMatches =
        createHash("sha256").update(bytes).digest("hex") ===
        parsed.metadata.accepted.receipt.updateDigest;
      expect(canonical && digestMatches).toBe(row.committedValid);
    });
  }

  for (const row of vectors.accepted) {
    it(`accepts and normalizes ${row.parser}: ${row.case}`, () => {
      const parsed = vectorParser(row.parser)(row.input);
      expect(parsed).toEqual(row.expected);
      expect(parsed).not.toBe(row.input);
    });
  }

  for (const row of vectors.refused) {
    it(`refuses ${row.parser}: ${row.case}`, () => {
      expect(() => vectorParser(row.parser)(row.input)).toThrow();
    });
  }
});

describe("strict JSON objects", () => {
  const cases: readonly {
    name: string;
    parser: (value: unknown) => unknown;
    canonical: Record<string, unknown>;
    requiredField: string;
    addNestedUnknown?: (value: Record<string, unknown>) => void;
  }[] = [
    {
      name: "document key",
      parser: parseLiveDocumentKey,
      canonical: {
        workspaceId: "workspace-1",
        mainVersionId: "main-1",
        objectId: "object-1",
        lineageClaimId: "lineage-1",
      },
      requiredField: "workspaceId",
    },
    {
      name: "server-derived authority",
      parser: parseServerDerivedLiveUpdateAuthority,
      canonical: authority,
      requiredField: "principalId",
    },
    {
      name: "submission metadata",
      parser: parseLiveUpdateSubmissionMetadata,
      canonical: { deliveryId: "delivery-1", updateDigest: digestA, binding },
      requiredField: "deliveryId",
      addNestedUnknown: (value) => {
        (value.binding as Record<string, unknown>).unexpected = true;
      },
    },
    {
      name: "receipt",
      parser: parseLiveUpdateReceipt,
      canonical: receipt,
      requiredField: "journalCursor",
    },
    {
      name: "accepted record",
      parser: parseRelayAcceptedLiveUpdate,
      canonical: accepted,
      requiredField: "receivedAtMs",
      addNestedUnknown: (value) => {
        (value.receipt as Record<string, unknown>).unexpected = true;
      },
    },
    {
      name: "struct range",
      parser: parseLiveUpdateStructRange,
      canonical: { clientId: 1, startClock: 0, endClock: 1 },
      requiredField: "endClock",
    },
    {
      name: "admitted metadata",
      parser: parseAdmittedLiveUpdateMetadata,
      canonical: admittedMetadata,
      requiredField: "firstSeen",
      addNestedUnknown: (value) => {
        (
          (value.accepted as Record<string, unknown>).authority as Record<string, unknown>
        ).unexpected = true;
      },
    },
    {
      name: "application acknowledgement",
      parser: parseLiveUpdateHostApplicationAck,
      canonical: {
        ...receipt,
        localYDocSequence: 1,
        applicationReplayed: false,
      },
      requiredField: "applicationReplayed",
    },
    {
      name: "accept result",
      parser: parseLiveUpdateAcceptResult,
      canonical: { kind: "accepted", receipt, replayed: false },
      requiredField: "replayed",
      addNestedUnknown: (value) => {
        (value.receipt as Record<string, unknown>).unexpected = true;
      },
    },
  ];

  for (const row of cases) {
    it(`${row.name} accepts only an exact object and returns fresh values`, () => {
      const parsed = row.parser(row.canonical);
      expect(parsed).toEqual(row.canonical);
      expect(parsed).not.toBe(row.canonical);
      expect(() => row.parser(withoutField(row.canonical, row.requiredField))).toThrow();
      expect(() => row.parser(withUnknown(row.canonical))).toThrow();
      expect(() => row.parser(null)).toThrow();
      expect(() => row.parser([])).toThrow();

      if (row.addNestedUnknown !== undefined) {
        const nested = structuredClone(row.canonical);
        row.addNestedUnknown(nested);
        expect(() => row.parser(nested)).toThrow();
      }
    });
  }
});

describe("live-update text and digest fields", () => {
  it("accepts only lowercase 64-character SHA-256 digests", () => {
    expect(parseLiveUpdateDigest(digestA)).toBe(digestA);
    for (const value of ["A".repeat(64), "a".repeat(63), "a".repeat(65), `${"a".repeat(63)}g`]) {
      expect(() => parseLiveUpdateDigest(value)).toThrow();
    }
  });
});

describe("agent declarations", () => {
  it("refuses the engine's out-of-bounds values and any other field", () => {
    for (const declaration of [
      { agentId: "", onBehalfOf: null, depth: 0 },
      { agentId: "agent\u0085", onBehalfOf: null, depth: 0 },
      { agentId: "agent", onBehalfOf: "", depth: 0 },
      { agentId: "a".repeat(LIVE_UPDATE_IDENTIFIER_MAX_BYTES + 1), onBehalfOf: null, depth: 0 },
      { agentId: "agent", onBehalfOf: null, depth: AGENT_DECLARATION_MAX_DEPTH + 1 },
      { agentId: "agent", onBehalfOf: null, depth: -1 },
      { agentId: "agent", onBehalfOf: null, depth: 1.5 },
      { agentId: "agent", depth: 0 },
      { agentId: "agent", onBehalfOf: null, depth: 0, principalId: "owner-1" },
    ]) {
      expect(() => parseAgentDeclaration(declaration)).toThrow(TypeError);
    }
  });
});

describe("server-derived authority", () => {
  it("accepts owner, named, and link shapes", () => {
    expect(
      parseServerDerivedLiveUpdateAuthority({
        principalKind: "owner",
        principalId: "owner-1",
        grantId: null,
        grantGeneration: null,
      }),
    ).toEqual({
      principalKind: "owner",
      principalId: "owner-1",
      grantId: null,
      grantGeneration: null,
    });
    for (const principalKind of ["named", "link"] as const) {
      expect(
        parseServerDerivedLiveUpdateAuthority({
          principalKind,
          principalId: "principal-1",
          grantId: "grant-1",
          grantGeneration: 1,
        }),
      ).toMatchObject({ principalKind, grantGeneration: 1 });
    }
  });

  it("accepts a personal agent without a grant and refuses one with a grant", () => {
    const personal = {
      principalKind: "personal",
      principalId: "p-agent-1",
      grantId: null,
      grantGeneration: null,
    };
    expect(parseServerDerivedLiveUpdateAuthority(personal)).toEqual(personal);
    for (const value of [
      { ...personal, grantId: "grant-1", grantGeneration: 1 },
      { ...personal, grantId: "grant-1" },
      { ...personal, grantGeneration: 1 },
      { ...personal, principalId: "agent-1" },
    ]) {
      expect(() => parseServerDerivedLiveUpdateAuthority(value)).toThrow(TypeError);
    }
  });

  it("admits a new personal update that credits only its own agent, and no personal agent under other authority", () => {
    const agent = (agentId: string, onBehalfOf?: string): LiveAuthorEntry => ({
      kind: "agent",
      agentId,
      ...(onBehalfOf === undefined ? {} : { onBehalfOf }),
    });
    const personal = parseServerDerivedLiveUpdateAuthority({
      principalKind: "personal",
      principalId: "p-agent-1",
      grantId: null,
      grantGeneration: null,
    });
    expect(admitsLiveAuthorship(personal, [agent("p-agent-1", "owner-1")])).toBe(true);
    const refused: LiveAuthorEntry[][] = [
      [],
      [agent("p-agent-2", "owner-1")],
      [agent("p-agent-1")],
      [{ kind: "human", humanId: "owner-1", humanName: "Owner" }, agent("p-agent-1", "owner-1")],
    ];
    for (const authors of refused) expect(admitsLiveAuthorship(personal, authors)).toBe(false);
    for (const authority of [
      { principalKind: "owner", principalId: "owner-1", grantId: null, grantGeneration: null },
      { principalKind: "named", principalId: "owner-1", grantId: "grant-1", grantGeneration: 1 },
      { principalKind: "link", principalId: "owner-1", grantId: "grant-1", grantGeneration: 1 },
    ].map(parseServerDerivedLiveUpdateAuthority)) {
      expect(admitsLiveAuthorship(authority, [agent("agent-1", "owner-1")])).toBe(true);
      expect(admitsLiveAuthorship(authority, [agent("p-agent-1", "owner-1")])).toBe(false);
    }
  });

  it("rejects every mixed grant nullability and invalid generation", () => {
    const invalid = [
      { principalKind: "owner", principalId: "owner-1", grantId: "grant-1", grantGeneration: 1 },
      { principalKind: "owner", principalId: "owner-1", grantId: null, grantGeneration: 1 },
      { principalKind: "owner", principalId: "owner-1", grantId: "grant-1", grantGeneration: null },
      { principalKind: "named", principalId: "person-1", grantId: null, grantGeneration: null },
      {
        principalKind: "named",
        principalId: "person-1",
        grantId: "grant-1",
        grantGeneration: null,
      },
      { principalKind: "named", principalId: "person-1", grantId: null, grantGeneration: 1 },
      { principalKind: "link", principalId: "link-1", grantId: "grant-1", grantGeneration: 0 },
    ];
    for (const value of invalid) {
      expect(() => parseServerDerivedLiveUpdateAuthority(value)).toThrow();
    }
  });
});

describe("binary composition boundaries", () => {
  it("keeps submission bytes outside strict JSON metadata", () => {
    const metadata = { deliveryId: "delivery-1", updateDigest: digestA, binding };
    const bytes = new Uint8Array([1, 2, 3]);
    const parsed = parseLiveUpdateSubmission(metadata, bytes);
    expect(parsed.metadata).toEqual(metadata);
    expect(parsed.metadata).not.toBe(metadata);
    expect(parsed.updateBytes).toBe(bytes);
    expect(Object.keys(parsed.metadata)).toEqual(["deliveryId", "updateDigest", "binding"]);

    for (const field of ["update", "updateBase64"] as const) {
      expect(() => parseLiveUpdateSubmission({ ...metadata, [field]: "AQ==" }, bytes)).toThrow();
    }
    expect(() => parseLiveUpdateSubmission(metadata, new Uint8Array())).toThrow();
    expect(() => parseLiveUpdateSubmission(metadata, [1] as never)).toThrow();
  });
});

describe("Yjs struct ranges", () => {
  it("rejects zero length, reversed, non-integer, and every one-over bound", () => {
    const invalid = [
      { clientId: 1, startClock: 1, endClock: 1 },
      { clientId: 1, startClock: 2, endClock: 1 },
      { clientId: LIVE_UPDATE_YJS_CLIENT_ID_MAX + 1, startClock: 0, endClock: 1 },
      {
        clientId: 1,
        startClock: LIVE_UPDATE_YJS_START_CLOCK_MAX + 1,
        endClock: LIVE_UPDATE_YJS_END_CLOCK_MAX,
      },
      { clientId: 1, startClock: 0, endClock: LIVE_UPDATE_YJS_END_CLOCK_MAX + 1 },
      { clientId: "1", startClock: 0, endClock: 1 },
      { clientId: 1, startClock: -1, endClock: 1 },
      { clientId: 1, startClock: 0.5, endClock: 1 },
      { clientId: 1, startClock: 0, endClock: Infinity },
      { clientId: 1, startClock: 0, endClock: NaN },
    ];
    for (const value of invalid) {
      expect(() => parseLiveUpdateStructRange(value)).toThrow();
    }
  });

  it("rejects sparse range arrays before normalization", () => {
    const sparse = new Array(1);
    expect(() => parseLiveUpdateStructRanges(sparse)).toThrow();
  });

  it("rejects a range array whose index exists only on its prototype", () => {
    const inherited = new Array(1);
    const prototype = Object.create(Array.prototype) as Record<string, unknown>;
    prototype[0] = { clientId: 1, startClock: 0, endClock: 1 };
    Object.setPrototypeOf(inherited, prototype);

    expect(() => parseLiveUpdateStructRanges(inherited)).toThrow();
  });
});

describe("canonical admitted metadata", () => {
  const human = { kind: "human" as const, humanId: "alice", humanName: "Alice" };
  const invalid = [
    [
      { clientId: 7, startClock: 0, endClock: 3 },
      { clientId: 7, startClock: 3, endClock: 10 },
    ],
    [
      { clientId: 7, startClock: 0, endClock: 6 },
      { clientId: 7, startClock: 5, endClock: 10 },
    ],
    [
      { clientId: 7, startClock: 0, endClock: 3 },
      { clientId: 6, startClock: 5, endClock: 10 },
    ],
    [{ clientId: -1, startClock: 0, endClock: 3 }],
  ];

  it.each([undefined, 2] as const)(
    "refuses non-canonical firstSeen for version %s",
    (canonicalVersion) => {
      for (const firstSeen of invalid) {
        expect(() =>
          parseCanonicalAdmittedLiveUpdateMetadata({
            accepted,
            firstSeen,
            ...(canonicalVersion === 2
              ? { canonicalVersion, authorSnapshot: [human], firstSeenDeletes: [] }
              : {}),
          }),
        ).toThrow("Invalid live application range.");
      }
    },
  );
});

describe("result literals", () => {
  it("rejects unknown result kinds, refusal values, and retry values", () => {
    expect(() => parseLiveUpdateRefusal("unknown")).toThrow();
    expect(() => parseLiveUpdateRetry("unknown")).toThrow();
    expect(() => parseLiveUpdateAcceptResult({ kind: "accepted", receipt, replayed: 1 })).toThrow();
    expect(() => parseLiveUpdateAcceptResult({ kind: "refused", reason: "unknown" })).toThrow();
    expect(() => parseLiveUpdateAcceptResult({ kind: "retry", reason: "unknown" })).toThrow();
    expect(() => parseLiveUpdateAcceptResult({ kind: "fatal", reason: "schema" })).toThrow();
  });
});
