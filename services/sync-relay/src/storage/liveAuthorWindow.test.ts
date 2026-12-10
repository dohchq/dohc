import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
  parseLiveAuthorSnapshot,
  type AdmittedLiveUpdateMetadata,
  type LiveAuthorEntry,
  type LiveAuthorSnapshot,
  type LiveUpdateStructRange,
} from "@dohc/live-session-contract";
import {
  assessLiveAuthorWindow,
  liveAuthorCoverageCheckpointDue,
  liveAuthorCheckpointAnticipated,
  limitLiveDeclaredAgents,
} from "./liveAuthorWindow";

const range = (clientId: number, startClock = 0, endClock = 1): LiveUpdateStructRange => ({
  clientId,
  startClock,
  endClock,
});
const human = (id: string, name = id): LiveAuthorEntry => ({
  kind: "human",
  humanId: id,
  humanName: name,
});
const candidate = (
  authorSnapshot: LiveAuthorSnapshot,
  firstSeen = [range(1)],
  firstSeenDeletes: LiveUpdateStructRange[] = [],
) => ({ authorSnapshot, firstSeen, firstSeenDeletes });
const admitted = (
  authorSnapshot: LiveAuthorSnapshot,
  firstSeen = [range(1)],
  firstSeenDeletes: LiveUpdateStructRange[] = [],
): AdmittedLiveUpdateMetadata => ({
  accepted: {} as AdmittedLiveUpdateMetadata["accepted"],
  canonicalVersion: 2,
  authorSnapshot,
  firstSeen,
  firstSeenDeletes,
});
const authors = (count: number) =>
  Array.from({ length: count }, (_, index) => admitted([human(String(index))], [range(index)]));

it("credits new structs and deletion-only edits, including unnamed content, but not no-ops", () => {
  const result = assessLiveAuthorWindow(
    [
      admitted([human("alice")], [range(3)]),
      admitted([human("bob")], [], [range(3, 1, 2)]),
      admitted([human("forwarder")], [], []),
      { accepted: {} as AdmittedLiveUpdateMetadata["accepted"], firstSeen: [range(4)] },
    ],
    candidate([human("opener")], [], []),
  );
  expect(result.identityCount).toBe(3);
  expect(result.coverage).toEqual([
    { author: human("alice"), structRanges: [range(3)], deletionRanges: [] },
    { author: human("bob"), structRanges: [], deletionRanges: [range(3, 1, 2)] },
    { author: { kind: "unattributed" }, structRanges: [range(4)], deletionRanges: [] },
  ]);
  expect(assessLiveAuthorWindow([], candidate([], [range(4)])).identityCount).toBe(1);
});

it("credits a delivery's authors on the engine's rule", () => {
  // The engine's History reads the same vectors.
  const vectors = JSON.parse(
    readFileSync(
      new URL(
        "../../../../packages/live-session-contract/vectors/live-author-credit-vectors.json",
        import.meta.url,
      ),
      "utf8",
    ),
  ) as {
    deliveries: {
      case: string;
      canonicalVersion?: 1;
      authorSnapshot: LiveAuthorSnapshot;
      firstSeen: LiveUpdateStructRange[];
      firstSeenDeletes: LiveUpdateStructRange[];
      credits: LiveAuthorEntry[];
    }[];
  };
  expect(vectors.deliveries.length).toBeGreaterThan(0);
  for (const row of vectors.deliveries) {
    const prior: AdmittedLiveUpdateMetadata =
      row.canonicalVersion === 1
        ? { accepted: {} as AdmittedLiveUpdateMetadata["accepted"], firstSeen: row.firstSeen }
        : admitted(row.authorSnapshot, row.firstSeen, row.firstSeenDeletes);
    if (row.canonicalVersion !== 1) {
      const window = assessLiveAuthorWindow(
        [],
        candidate(row.authorSnapshot, row.firstSeen, row.firstSeenDeletes),
      );
      expect(
        window.coverage.map((entry) => entry.author),
        row.case,
      ).toEqual(row.credits);
    }
    const admittedWindow = assessLiveAuthorWindow([prior], candidate([], [], []));
    expect(
      admittedWindow.coverage.map((entry) => entry.author),
      row.case,
    ).toEqual(row.credits);
  }
});

it("checkpoints at 960 identities and refuses only a new identity beyond 1024", () => {
  expect(liveAuthorCheckpointAnticipated(authors(957), [human("new")])).toBe(false);
  expect(liveAuthorCheckpointAnticipated(authors(958), [human("new")])).toBe(true);
  expect(assessLiveAuthorWindow(authors(958), candidate([human("new")])).checkpointDue).toBe(false);
  const due = assessLiveAuthorWindow(authors(959), candidate([human("new")]));
  expect(due.identityCount).toBe(960);
  expect(due.checkpointDue).toBe(true);
  expect(liveAuthorCoverageCheckpointDue(due.coverage)).toBe(true);
  expect(due.refused).toBe(false);
  expect(assessLiveAuthorWindow(authors(1023), candidate([human("new")])).refused).toBe(false);
  const full = authors(1024);
  expect(assessLiveAuthorWindow(full, candidate([human("new")])).refused).toBe(true);
  expect(assessLiveAuthorWindow(full, candidate([human("0", "A different name")])).refused).toBe(
    false,
  );
  expect(assessLiveAuthorWindow(full, candidate([human("new")], [], [])).refused).toBe(false);
  expect(
    assessLiveAuthorWindow(full, candidate([human("0"), { kind: "agent", agentId: "new" }]))
      .refused,
  ).toBe(true);
});

function byteBoundaryWindow(target: number, agent?: LiveAuthorEntry) {
  const prefix = Array.from({ length: Math.floor(target / 1048) }, (_, index) =>
    human(String(index), '"'.repeat(500)),
  );
  const final = human("last", "");
  const missing =
    target -
    Buffer.byteLength(JSON.stringify([...prefix, final, ...(agent ? [agent] : [])])) -
    (agent ? 1 : 0);
  if (missing < 0 || missing > 1024) throw new Error("Invalid byte-boundary fixture.");
  const author = human("last", '"'.repeat(Math.floor(missing / 2)) + "x".repeat(missing % 2));
  parseLiveAuthorSnapshot([author]);
  for (const entry of prefix) parseLiveAuthorSnapshot([entry]);
  return {
    suffix: [...prefix.map((entry) => admitted([entry])), ...(agent ? [admitted([agent])] : [])],
    author,
  };
}

it("counts agent identities per authenticated principal and resets the cap with the consumed window", () => {
  const authority = {
    principalKind: "owner" as const,
    principalId: "alice",
    grantId: null,
    grantGeneration: null,
  };
  const agent: LiveAuthorEntry = { kind: "agent", agentId: "writer", onBehalfOf: "alice" };
  const snapshot: LiveAuthorSnapshot = [human("alice"), agent];
  const suffix = Array.from({ length: 16 }, (_, index) => ({
    ...admitted([human("alice"), { ...agent, agentId: `writer-${index}` }]),
    accepted: { ...admitted([]).accepted, authority },
  }));
  expect(limitLiveDeclaredAgents(suffix, authority, snapshot)).toEqual([human("alice")]);
  expect(
    limitLiveDeclaredAgents(
      suffix,
      { ...authority, principalKind: "named", grantId: "grant", grantGeneration: 1 },
      snapshot,
    ),
  ).toEqual([human("alice")]);
  expect(limitLiveDeclaredAgents(suffix, { ...authority, principalId: "bob" }, snapshot)).toEqual(
    snapshot,
  );
  expect(
    limitLiveDeclaredAgents(suffix, authority, [
      human("alice"),
      { ...agent, agentId: "writer-0", agentName: "Renamed", depth: 64 },
    ]),
  ).toHaveLength(2);
  expect(limitLiveDeclaredAgents([], authority, snapshot)).toEqual(snapshot);
  const changedScope = [human("alice"), { ...agent, agentId: "writer-0", onBehalfOf: "bob" }];
  expect(limitLiveDeclaredAgents(suffix, authority, changedScope)).toEqual([human("alice")]);
});

it("shares a link grant's cap across all its principals, but not across grants", () => {
  const authority = {
    principalKind: "link" as const,
    principalId: "principal-new",
    grantId: "grant",
    grantGeneration: 1,
  };
  const link: LiveAuthorEntry = { kind: "link", publicPrincipalId: "public_new", label: "Sam" };
  const agent: LiveAuthorEntry = { kind: "agent", agentId: "new" };
  const suffix = Array.from({ length: 16 }, (_, index) => ({
    ...admitted([{ kind: "agent" as const, agentId: `writer-${index}` }]),
    accepted: {
      ...admitted([]).accepted,
      authority: { ...authority, principalId: `principal-${index}` },
    },
  }));
  expect(limitLiveDeclaredAgents(suffix.slice(0, 15), authority, [link, agent])).toEqual([
    link,
    agent,
  ]);
  expect(limitLiveDeclaredAgents(suffix, authority, [link, agent])).toEqual([link]);
  expect(
    limitLiveDeclaredAgents(suffix, { ...authority, grantId: "another-grant" }, [link, agent]),
  ).toEqual([link, agent]);
  expect(
    limitLiveDeclaredAgents(suffix, authority, [link, { ...agent, agentId: "writer-0" }]),
  ).toHaveLength(2);
  expect(limitLiveDeclaredAgents([], authority, [link, agent])).toHaveLength(2);
});

it("keeps a personal agent as its update's only author after 32 agents were declared in the document", () => {
  const owner = {
    principalKind: "owner" as const,
    principalId: "owner",
    grantId: null,
    grantGeneration: null,
  };
  const personal = {
    principalKind: "personal" as const,
    principalId: `p-${"a".repeat(26)}`,
    grantId: null,
    grantGeneration: null,
  };
  const declared: LiveAuthorEntry = { kind: "agent", agentId: "writer", onBehalfOf: "owner" };
  // Other accounts declared them, so the owner stays under its own 16 and meets only the document's 32.
  const suffix = Array.from({ length: 32 }, (_, index) => ({
    ...admitted(
      [
        human(`account-${index}`),
        { ...declared, agentId: `writer-${index}`, onBehalfOf: `account-${index}` },
      ],
      [range(index)],
    ),
    accepted: {
      ...admitted([]).accepted,
      authority: { ...owner, principalId: `account-${index}` },
    },
  }));
  const helper: LiveAuthorSnapshot = [
    { kind: "agent", agentId: personal.principalId, agentName: "Helper", onBehalfOf: "owner" },
  ];
  expect(limitLiveDeclaredAgents(suffix, personal, helper)).toEqual(helper);
  expect(limitLiveDeclaredAgents(suffix, owner, [human("owner"), declared])).toEqual([
    human("owner"),
  ]);
});

it("admits exactly 128 KiB, refuses a new identity above it, and permits known depth growth", () => {
  const { suffix, author } = byteBoundaryWindow(128 * 1024);
  const at = assessLiveAuthorWindow(suffix, candidate([author]));
  expect(at.authorBytes).toBe(128 * 1024);
  expect(at.refused).toBe(false);
  const bigger =
    author.kind === "human" ? { ...author, humanName: author.humanName + "x" } : author;
  expect(assessLiveAuthorWindow(suffix, candidate([bigger])).refused).toBe(true);
  const agent: LiveAuthorEntry = { kind: "agent", agentId: "worker", depth: 1 };
  const withAgent = byteBoundaryWindow(128 * 1024, agent);
  const full = [...withAgent.suffix, admitted([withAgent.author])];
  const grown = assessLiveAuthorWindow(full, candidate([{ ...agent, depth: 64 }]));
  expect(grown.authorBytes).toBe(128 * 1024);
  expect(grown.refused).toBe(false);
});
