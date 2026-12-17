import { describe, expect, it } from "vitest";
import { RelayUnauthorizedError, ShareUnavailableError } from "@dohc/workspace-contracts/relay";
import {
  listMyShareProposals,
  listShareProposals,
  readShareProposal,
  readShareProposalOp,
  settleShareProposal,
  withdrawShareProposal,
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

const SUMMARY = {
  proposalId: "proposal-1",
  shareId: "share-1",
  proposedByEmail: "recipient@dohc.test",
  createdAtMs: 10,
  ops: 1,
};

describe("listShareProposals", () => {
  // A timer polls this, so it states counts. The file rows of one proposal
  // come from readShareProposal, when a granter opens it.
  it("reads the granter's waiting changes as counts", async () => {
    const { relay, calls } = relayAnswering({
      ok: true,
      proposals: [SUMMARY, { ...SUMMARY, proposalId: "proposal-2", ops: 4 }],
    });

    const proposals = await listShareProposals({
      relay,
      workspaceId: "workspace a",
    });

    expect(calls).toEqual([
      {
        url: "https://relay.test/sync/workspace%20a/proposals",
        method: "GET",
        authorization: "Bearer granter-token",
      },
    ]);
    expect(proposals).toEqual([SUMMARY, { ...SUMMARY, proposalId: "proposal-2", ops: 4 }]);
  });

  it("reports the relay's generic lookup failure and its auth failure apart", async () => {
    const missing = relayAnswering({ error: "not_found" }, { status: 404 });
    const unauthorized = relayAnswering({ error: "auth" }, { status: 401 });

    await expect(
      listShareProposals({
        relay: missing.relay,
        workspaceId: "workspace-a",
      }),
    ).rejects.toBeInstanceOf(ShareUnavailableError);
    await expect(
      listShareProposals({
        relay: unauthorized.relay,
        workspaceId: "workspace-a",
      }),
    ).rejects.toBeInstanceOf(RelayUnauthorizedError);
  });
});

describe("readShareProposal", () => {
  const read = (relay: Parameters<typeof readShareProposal>[0]["relay"]) =>
    readShareProposal({ relay, workspaceId: "workspace a", proposalId: "proposal-1" });

  it("reads one proposal's file rows, by id", async () => {
    const { relay, calls } = relayAnswering({ ok: true, proposal: PROPOSAL });

    const proposal = await read(relay);

    expect(calls).toEqual([
      {
        url: "https://relay.test/sync/workspace%20a/proposals/proposal-1",
        method: "GET",
        authorization: "Bearer granter-token",
      },
    ]);
    expect(proposal.ops).toHaveLength(1);
    expect(proposal.ops[0]?.afterByteLength).toBe(12);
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

describe("readShareProposalOp", () => {
  const readOp = (relay: Parameters<typeof readShareProposalOp>[0]["relay"], opIndex = 3) =>
    readShareProposalOp({
      relay,
      workspaceId: "workspace a",
      proposalId: "proposal-1",
      opIndex,
    });

  it("reads the op it asked for, by index", async () => {
    const { relay, calls } = relayAnswering({
      ok: true,
      op: { ...OP, opIndex: 3 },
    });

    const op = await readOp(relay);

    expect(calls[0]?.url).toBe("https://relay.test/sync/workspace%20a/proposals/proposal-1/ops/3");
    expect(op.opIndex).toBe(3);
  });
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

  it("says which file is being edited live when the relay refuses an accept for it", async () => {
    const words =
      "dohc could not accept these changes because docs/a.md is being edited live. Stop live editing for it in Live documents, then accept them.";
    const live = relayAnswering(
      { ok: false, code: "proposal-file-live", error: words },
      { status: 409 },
    );
    const settled = relayAnswering(
      { ok: false, code: "conflict", error: "these changes were already accepted" },
      { status: 409 },
    );
    const accept = (relay: typeof live.relay) =>
      settleShareProposal({
        relay,
        workspaceId: "workspace-a",
        proposalId: "proposal-1",
        decision: "accept",
      });

    await expect(accept(live.relay)).rejects.toThrow(words);
    await expect(accept(settled.relay)).rejects.toThrow("Proposal request failed (409)");
  });

  it("posts opIndices to /accept-selected and detects an older relay on 404", async () => {
    const partial = relayAnswering({
      ok: true,
      proposalId: "proposal-1",
      state: "open",
      remainingOps: 2,
    });
    await expect(
      settleShareProposal({
        relay: partial.relay,
        workspaceId: "workspace-a",
        proposalId: "proposal-1",
        decision: "accept",
        opIndices: [0, 2],
      }),
    ).resolves.toEqual({ proposalId: "proposal-1", state: "open", remainingOps: 2 });
    expect(partial.calls[0]?.url).toBe(
      "https://relay.test/sync/workspace-a/proposals/proposal-1/accept-selected",
    );

    // Older relay returns 404 on /accept-selected while GET /proposals/:id still shows open.
    const oldRelay = {
      baseUrl: "https://relay.test",
      token: "granter-token",
      fetch: async (url: string | URL | Request) => {
        const href = String(url);
        if (href.endsWith("/accept-selected")) {
          return new Response(JSON.stringify({ ok: false, code: "not_found" }), {
            status: 404,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            ok: true,
            proposal: {
              proposalId: "proposal-1",
              shareId: "share-1",
              proposedByEmail: "sam@dohc.test",
              createdAtMs: 10,
              ops: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    };
    await expect(
      settleShareProposal({
        relay: oldRelay,
        workspaceId: "workspace-a",
        proposalId: "proposal-1",
        decision: "accept",
        opIndices: [0],
      }),
    ).rejects.toThrow("Update your server to accept individual files");
  });
});

describe("listMyShareProposals", () => {
  it("reads the sender's own sent, accepted, and declined proposals", async () => {
    const { relay, calls } = relayAnswering({
      ok: true,
      proposals: [
        {
          proposalId: "proposal-1",
          state: "open",
          createdAtMs: 10,
          settledAtMs: null,
          ops: 3,
        },
        {
          proposalId: "proposal-0",
          state: "declined",
          createdAtMs: 5,
          settledAtMs: 8,
          ops: 1,
        },
      ],
    });

    await expect(listMyShareProposals({ relay, shareId: "share/1" })).resolves.toEqual([
      {
        proposalId: "proposal-1",
        state: "open",
        createdAtMs: 10,
        settledAtMs: null,
        ops: 3,
      },
      {
        proposalId: "proposal-0",
        state: "declined",
        createdAtMs: 5,
        settledAtMs: 8,
        ops: 1,
      },
    ]);
    expect(calls[0]?.url).toBe("https://relay.test/sync/shares/share%2F1/proposals");
  });
});

describe("withdrawShareProposal", () => {
  it("takes a sent proposal back and reads the state the relay left it in", async () => {
    const { relay, calls } = relayAnswering({
      ok: true,
      proposalId: "proposal-1",
      state: "withdrawn",
    });

    await expect(
      withdrawShareProposal({
        relay,
        shareId: "share-1",
        proposalId: "proposal-1",
      }),
    ).resolves.toEqual({ proposalId: "proposal-1", state: "withdrawn" });
    expect(calls).toEqual([
      {
        url: "https://relay.test/sync/shares/share-1/proposals/proposal-1/withdraw",
        method: "POST",
        authorization: "Bearer granter-token",
      },
    ]);
  });
});
