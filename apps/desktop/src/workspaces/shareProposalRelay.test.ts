import { describe, expect, it } from "vitest";
import {
  ProposalFileLiveError,
  ipcWireError,
  proposalLiveFiles,
  readError,
} from "../ipc/errorWords";
import { listShareProposals, readShareProposal, settleShareProposal } from "./shareProposalRelay";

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
});

describe("readShareProposal", () => {
  const read = (relay: Parameters<typeof readShareProposal>[0]["relay"]) =>
    readShareProposal({ relay, workspaceId: "workspace a", proposalId: "proposal-1" });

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

  it("keeps the server's sentence for an Accept refused for files edited live, and names them for the window", async () => {
    const words =
      "dohc could not accept these changes because docs/a.md and 1 more file are being edited live. Stop live editing for them with dohc document stop, or ask your agent to, then accept them.";
    const refused = relayAnswering(
      {
        ok: false,
        code: "proposal-file-live",
        error: words,
        files: [
          { objectId: "object-a", path: "docs/a.md" },
          { objectId: "object-b", path: "docs/b.md" },
          // Stop live editing needs a path, so a file without one stays in the sentence only.
          { objectId: "object-c", path: null },
        ],
      },
      { status: 409 },
    );
    const error = await settleShareProposal({
      relay: refused.relay,
      workspaceId: "workspace-a",
      proposalId: "proposal-1",
      decision: "accept",
    }).catch((caught: unknown) => caught);

    // The CLI and MCP show this message as it is.
    expect(error).toBeInstanceOf(ProposalFileLiveError);
    expect((error as Error).message).toBe(words);
    const files = [
      { objectId: "object-a", path: "docs/a.md" },
      { objectId: "object-b", path: "docs/b.md" },
    ];
    expect((error as ProposalFileLiveError).files).toEqual(files);
    // The window gets them through Electron's one string, and reads the sentence alone.
    const arrived = new Error(
      `Error invoking remote method 'desktop:settle-share-proposal': ${String(ipcWireError(error))}`,
    );
    expect(proposalLiveFiles(arrived)).toEqual(files);
    expect(readError(arrived).words).toBe(words);
    expect(proposalLiveFiles(new Error(words))).toEqual([]);
  });
});
