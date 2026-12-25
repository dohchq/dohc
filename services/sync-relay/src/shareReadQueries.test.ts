import { describe, expect, it } from "vitest";
import { createShareReadQueries } from "./shareReadQueries";
import { type ShareSelector } from "./shareFilter";
import type { SyncRelayStorage } from "./storage";

const selector: ShareSelector = { paths: ["docs"], versionId: null, access: "view" };
const moment = (authors: unknown) => ({
  versionId: "main",
  operation: "write",
  path: "docs/plan.md",
  payloadAfterPath: "docs/plan.md",
  payloadAfterBlobSha256: "a".repeat(64),
  authors,
  metadata: { origin: "user", summary: "private summary", correlationId: "private correlation" },
});

function page(
  payload: Record<string, unknown>,
  audience: "authenticated" | "accountless" = "authenticated",
  admittedAuthorSnapshot?: import("./storage").SyncRelayLogRow["admittedAuthorSnapshot"],
  originId = "owner-origin",
  shareId = "share",
) {
  const storage: Pick<
    Parameters<typeof createShareReadQueries>[0],
    | "fetchLogPage"
    | "hasRefusedSettlement"
    | "refusedChange"
    | "isCurrentFileState"
    | "readShareTx"
    | "movedLayout"
    | "largeFiles"
  > = {
    largeFiles: {
      holds: () => false,
      asApplied: <Row>(row: Row) => row,
    } as unknown as SyncRelayStorage["largeFiles"],
    movedLayout: () => false,
    readShareTx: (read) => read(),
    hasRefusedSettlement: () => false,
    refusedChange: () => false,
    isCurrentFileState: () => true,
    fetchLogPage: () => ({
      rows: [
        {
          workspaceId: "workspace",
          originId,
          originSeq: 0,
          relaySeq: 1,
          opKind: "moment.append",
          payloadJson: JSON.stringify(payload),
          recordedAtMs: 1,
          ...(admittedAuthorSnapshot === undefined ? {} : { admittedAuthorSnapshot }),
        },
      ],
      nextCursor: 1,
      hasMore: false,
    }),
  };
  // Selected file moments use only these reads; the other query surfaces are outside this fixture.
  const queries = createShareReadQueries(
    storage as unknown as Parameters<typeof createShareReadQueries>[0],
    500,
  );
  return queries.filteredLogPage("workspace", shareId, () => selector, 0, 10, audience);
}

describe("authenticated selected moment declarations", () => {
  it("does not publish client-declared people or an agent's onBehalfOf without relay proof", () => {
    const served = page(
      moment([
        { kind: "human", humanId: "claimed-person", humanName: "Claimed person" },
        { kind: "link", publicPrincipalId: "claimed-public-id", label: "Claimed link" },
        { kind: "agent", agentId: "declared-agent", onBehalfOf: "claimed-person" },
      ]),
    );
    expect((served.ops[0]!.payload as Record<string, unknown>).authors).toEqual([
      { kind: "unattributed" },
    ]);
    const body = JSON.stringify(served);
    for (const excluded of ["claimed-person", "claimed-public-id", "onBehalfOf", "declared-agent"])
      expect(body).not.toContain(excluded);
  });

  it("serves an agent only with the relay-minted principal in the same list", () => {
    const link = {
      kind: "link" as const,
      publicPrincipalId: "public-link",
      label: "Unverified name",
    };
    const agent = {
      kind: "agent" as const,
      agentId: "assistant",
      onBehalfOf: "public-link",
      depth: 2,
    };
    expect(
      (
        page(moment(undefined), "authenticated", [link, agent]).ops[0]!.payload as Record<
          string,
          unknown
        >
      ).authors,
    ).toEqual([link, agent]);
    for (const snapshot of [[agent], [{ ...agent, onBehalfOf: undefined }]]) {
      expect(
        (
          page(moment(undefined), "authenticated", snapshot).ops[0]!.payload as Record<
            string,
            unknown
          >
        ).authors,
      ).toEqual([{ kind: "unattributed" }]);
    }
    expect(
      (
        page(moment(undefined), "authenticated", [link, { ...agent, onBehalfOf: "another-person" }])
          .ops[0]!.payload as Record<string, unknown>
      ).authors,
    ).toEqual([link, { kind: "unattributed" }]);
    expect(
      page(moment(undefined), "accountless", [link, agent]).ops[0]!.payload,
    ).not.toHaveProperty("authors");
  });
});
it("serves only relay-admitted settlement authors, keeps owner bytes, and advances past refused rows", () => {
  const acceptedPayload = {
    ...moment(undefined),
    momentId: "accepted",
    settlementReference: { record: { settlementId: "accepted" } },
  };
  delete (acceptedPayload as Record<string, unknown>).authors;
  const payloadJson = JSON.stringify(acceptedPayload);
  const authors = [
    { kind: "human" as const, humanId: "reader", humanName: "Reader" },
    { kind: "agent" as const, agentId: "trip", agentName: "Trip", onBehalfOf: "reader", depth: 2 },
  ];
  const rows: import("./storage").SyncRelayLogRow[] = [
    {
      workspaceId: "workspace",
      originId: "host",
      originSeq: 0,
      relaySeq: 1,
      opKind: "moment.append",
      payloadJson,
      recordedAtMs: 1,
      admittedAuthorSnapshot: authors,
      settlementAdmission: { status: "accepted", settlementId: "accepted" },
    },
    {
      workspaceId: "workspace",
      originId: "host",
      originSeq: 1,
      relaySeq: 2,
      opKind: "moment.append",
      payloadJson: JSON.stringify({
        ...moment([{ kind: "human", humanId: "forged" }]),
        momentId: "refused",
      }),
      recordedAtMs: 1,
      settlementAdmission: {
        status: "refused",
        settlementId: "refused",
        reason: "authorship-mismatch",
      },
    },
    {
      workspaceId: "workspace",
      originId: "host",
      originSeq: 2,
      relaySeq: 3,
      opKind: "moment.append",
      payloadJson: JSON.stringify({
        ...moment(undefined),
        momentId: "refused",
        attributionUnavailable: { settlementId: "refused", reason: "authorship-mismatch" },
      }),
      recordedAtMs: 1,
    },
  ];
  const storage = {
    largeFiles: { holds: () => false, asApplied: <Row>(row: Row) => row },
    refusedChange: () => false,
    isCurrentFileState: () => true,
    movedLayout: () => false,
    readShareTx: <T>(read: () => T) => read(),
    fetchLogPage: ({ sinceRelaySeq }: { sinceRelaySeq: number }) => ({
      rows: rows.filter((row) => row.relaySeq > sinceRelaySeq),
      nextCursor: 3,
      hasMore: false,
    }),
    hasRefusedSettlement: (
      input: Parameters<import("./storage").SyncRelayStorage["hasRefusedSettlement"]>[0],
    ) =>
      rows.some(
        (row) =>
          row.workspaceId === input.workspaceId &&
          row.originId === input.originId &&
          row.originSeq < input.originSeq &&
          row.settlementAdmission?.status === "refused" &&
          row.settlementAdmission.settlementId === input.settlementId &&
          row.settlementAdmission.reason === input.reason &&
          JSON.parse(row.payloadJson).momentId === input.momentId,
      ),
  };
  const queries = createShareReadQueries(
    storage as unknown as Parameters<typeof createShareReadQueries>[0],
    500,
  );
  const served = queries.filteredLogPage(
    "workspace",
    "share",
    () => selector,
    0,
    10,
    "authenticated",
  );
  expect(served.ops.map((op) => op.relaySeq)).toEqual([1, 3]);
  expect(served.nextCursor).toBe(3);
  expect(served.ops[0]!.payload).toMatchObject({ authors });
  expect(served.ops[0]).not.toHaveProperty("admittedAuthorSnapshot");
  expect(served.ops[0]).not.toHaveProperty("settlementAdmission");
  expect(served.ops[0]!.payload).not.toHaveProperty("settlementReference");
  expect(served.ops[1]!.payload).toMatchObject({ authors: [{ kind: "unattributed" }] });
  expect(served.ops[1]!.payload).toMatchObject({
    metadata: { origin: "sync", summary: "Attribution unavailable" },
  });
  expect(rows[0]!.payloadJson).toBe(payloadJson);
  expect(JSON.parse(payloadJson)).not.toHaveProperty("authors");
  const accountless = queries.filteredLogPage(
    "workspace",
    "share",
    () => selector,
    0,
    10,
    "accountless",
  );
  expect(accountless.ops.map((op) => op.relaySeq)).toEqual([1, 3]);
  expect(accountless.ops[0]!.payload).not.toHaveProperty("authors");
});

it("converts admitted automation to the ordinary moment format only for authenticated shares", () => {
  const payloadJson = JSON.stringify({
    ...moment(undefined),
    momentId: "automation",
    settlementReference: { record: { settlementId: "automation" } },
  });
  const authors = [
    {
      kind: "automation" as const,
      automationId: "collection:Tasks#mark",
      attribution: {
        actorKind: "automation" as const,
        onBehalfOf: "presser",
        depth: 2,
        run: { claimId: "claim", automationName: "Mark task" },
      },
    },
  ];
  const row: import("./storage").SyncRelayLogRow = {
    workspaceId: "workspace",
    originId: "host",
    originSeq: 0,
    relaySeq: 1,
    opKind: "moment.append",
    payloadJson,
    recordedAtMs: 1,
    admittedAuthorSnapshot: authors,
    settlementAdmission: { status: "accepted", settlementId: "automation" },
  };
  const storage = {
    largeFiles: { holds: () => false, asApplied: <Row>(row: Row) => row },
    movedLayout: () => false,
    readShareTx: <T>(read: () => T) => read(),
    fetchLogPage: () => ({ rows: [row], nextCursor: 1, hasMore: false }),
    refusedChange: () => false,
    isCurrentFileState: () => true,
  };
  const queries = createShareReadQueries(
    storage as unknown as Parameters<typeof createShareReadQueries>[0],
    500,
  );
  expect(
    queries.filteredLogPage("workspace", "share", () => selector, 0, 10, "authenticated").ops[0]
      ?.payload,
  ).toMatchObject({
    authors: [
      {
        kind: "automation",
        automationId: "collection:Tasks#mark",
        onBehalfOf: "presser",
        depth: 2,
      },
    ],
  });
  expect(
    queries.filteredLogPage("workspace", "share", () => selector, 0, 10, "accountless").ops[0]
      ?.payload,
  ).not.toHaveProperty("authors");
  expect(row.admittedAuthorSnapshot).toEqual(authors);
});
