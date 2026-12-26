import { describe, expect, it } from "vitest";
import {
  readShareProposal,
  settleShareProposal,
  withdrawShareProposal,
  listMyShareProposals,
} from "./shareProposalRelay";

// These pin the granter's review surface against a relay that
// answers with something other than what the wire contract states. A review
// row built from a half-read response tells the granter it is accepting one
// change while the relay holds another, and accepting writes to the
// granter's own workspace — so every parse here refuses rather than softens.

interface Call {
  url: string;
  method: string;
  authorization: string | null;
}

function relayAnswering(
  body: unknown,
  init: { status?: number } = {},
): { relay: { baseUrl: string; token: string; fetch: typeof fetch }; calls: Call[] } {
  const calls: Call[] = [];
  const stub = (async (input: RequestInfo | URL, request?: RequestInit) => {
    const headers = new Headers(request?.headers);
    calls.push({
      url: String(input),
      method: request?.method ?? "GET",
      authorization: headers.get("authorization"),
    });
    return new Response(JSON.stringify(body), {
      status: init.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return {
    relay: { baseUrl: "https://relay.test/", token: "granter-token", fetch: stub },
    calls,
  };
}

const OP = {
  opIndex: 0,
  basedOnPath: "docs/a.md",
  operation: "write",
  afterPath: "docs/b.md",
  afterBlobSha256: "b".repeat(64),
  afterContentKind: "text",
  afterByteLength: 12,
  currentPath: "docs/a.md",
  drifted: false,
};

const PROPOSAL = {
  proposalId: "proposal-1",
  shareId: "share-1",
  proposedByEmail: "recipient@dohc.test",
  createdAtMs: 10,
  ops: [OP],
};

describe("readShareProposal", () => {
  const read = (relay: Parameters<typeof readShareProposal>[0]["relay"]) =>
    readShareProposal({ relay, workspaceId: "workspace a", proposalId: "proposal-1" });

  it.each([
    { afterPath: null },
    { currentPath: undefined },
    { drifted: null },
    { operation: "delete" },
    { opIndex: 0.5 },
  ])("refuses incomplete or inconsistent rows %o", async (fields) => {
    const { relay } = relayAnswering({ proposal: { ...PROPOSAL, ops: [{ ...OP, ...fields }] } });
    await expect(read(relay)).rejects.toThrow("in a readable way");
  });

  it("refuses a proposal answered for a different id", async () => {
    const { relay } = relayAnswering({
      proposal: { ...PROPOSAL, proposalId: "proposal-9" },
    });
    await expect(
      read(relay),
      "trusting the answered id shows one sender's changes under another's name",
    ).rejects.toThrow(/proposal answered proposal-9 for proposal-1/u);
  });
});

it("reports an answered offer when withdrawal conflicts", async () => {
  const { relay } = relayAnswering({ code: "conflict" }, { status: 409 });
  await expect(
    withdrawShareProposal({ relay, shareId: "share-1", proposalId: "proposal-1" }),
  ).rejects.toThrow("already answered");
});

it("refuses an unfamiliar proposal state", async () => {
  const { relay } = relayAnswering({
    proposals: [{ ...PROPOSAL, ops: 1, state: "unknown", settledAtMs: null }],
  });
  await expect(listMyShareProposals({ relay, shareId: "share-1" })).rejects.toThrow(
    "in a readable way",
  );
});

describe("settleShareProposal", () => {
  it("posts the granter's decision and reads back the state that won", async () => {
    const accept = relayAnswering({
      ok: true,
      proposalId: "proposal-1",
      state: "accepted",
    });
    const decline = relayAnswering({
      ok: true,
      proposalId: "proposal-1",
      state: "declined",
    });

    await expect(
      settleShareProposal({
        relay: accept.relay,
        workspaceId: "workspace-a",
        proposalId: "proposal-1",
        decision: "accept",
      }),
    ).resolves.toEqual({ proposalId: "proposal-1", state: "accepted" });
    await expect(
      settleShareProposal({
        relay: decline.relay,
        workspaceId: "workspace-a",
        proposalId: "proposal-1",
        decision: "decline",
      }),
    ).resolves.toEqual({ proposalId: "proposal-1", state: "declined" });
    expect(accept.calls).toEqual([
      {
        url: "https://relay.test/sync/workspace-a/proposals/proposal-1/accept",
        method: "POST",
        authorization: "Bearer granter-token",
      },
    ]);
    expect(decline.calls[0]?.url).toBe(
      "https://relay.test/sync/workspace-a/proposals/proposal-1/decline",
    );
  });
});
