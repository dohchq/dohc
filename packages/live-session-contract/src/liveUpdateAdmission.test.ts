import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import vectors from "../vectors/live-update-admission-vectors.json";
import type { LiveAuthorEntry } from "./liveAuthorship.js";
import {
  admitsLiveAuthorship,
  AGENT_DECLARATION_MAX_DEPTH,
  LIVE_UPDATE_IDENTIFIER_MAX_BYTES,
  parseAdmittedLiveUpdate,
  parseAdmittedLiveUpdateMetadata,
  parseAgentDeclaration,
  parseLiveDocumentKey,
  parseLiveUpdateAcceptResult,
  parseLiveUpdateHostApplicationAck,
  parseLiveUpdateReceipt,
  parseLiveUpdateStructRange,
  parseLiveUpdateSubmissionMetadata,
  parseRelayAcceptedLiveUpdate,
  parseServerDerivedLiveUpdateAuthority,
} from "./liveUpdateAdmission.js";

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
});
