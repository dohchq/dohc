import { z } from "zod";
import { ProposalFileLiveError, type ProposalLiveFile } from "../ipc/errorWords";
import { relayRequest } from "./relayRequest";
import {
  SharedFileReadOnlyError,
  ShareUnavailableError,
  type SentShareProposal,
  type ShareProposal,
  type ShareProposalSummary,
  type ShareProposalDecision,
  type ShareProposalOp,
  type ShareProposalSettlement,
  type ShareProposalState,
  type SyncRelayConnection,
} from "@dohc/workspace-contracts/relay";

// The proposal routes that do not go through the engine.
//
// Submitting is the engine's job — it reads this replica's own journal, so it
// has to be the process that holds the store. Reviewing, settling, listing and
// withdrawing read and write only relay state, so they are plain authenticated
// relay calls, in the same shape and with the same auth as `shareViewInfo.ts`.

// The relay answered with something that is not a proposal this client can
// show or settle. Refused rather than softened: a review row built from a
// half-read response tells the granter it is accepting one thing while the
// relay holds another, and accepting is what writes to the granter's own
// workspace.
function unreadable(detail: string): Error {
  return new Error(`The relay did not describe a proposal in a readable way: ${detail}`);
}

async function relayFetch(
  relay: SyncRelayConnection,
  path: string,
  init: RequestInit = {},
  errors: Record<number, (response: Response) => Promise<Error>> = {},
): Promise<unknown> {
  const response = await relayRequest({
    relay,
    path,
    init,
    // The relay answers one generic 404 for every lookup failure — a share
    // that ended, a proposal that never existed, and a workspace this account
    // does not own all read the same, so none of them can be told apart here.
    errors: { 404: () => new ShareUnavailableError(), ...errors },
    label: "Proposal request",
  });
  return (await response.json()) as unknown;
}

// The files the server names, each with a path Stop live editing can act on.
// A file the server names without a path is left to its sentence.
function liveFiles(value: unknown): ProposalLiveFile[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((file: unknown) => {
    if (file === null || typeof file !== "object") return [];
    const { objectId, path } = file as Record<string, unknown>;
    return typeof objectId === "string" &&
      objectId !== "" &&
      typeof path === "string" &&
      path !== "" &&
      !path.includes("\n")
      ? [{ objectId, path }]
      : [];
  });
}

async function proposalSettleRefusal(response: Response): Promise<Error> {
  const body = (await response.json().catch(() => null)) as {
    code?: unknown;
    error?: unknown;
    files?: unknown;
  } | null;
  if (body?.code === "proposal-file-live" && typeof body.error === "string" && body.error) {
    // The sentence is the first line the window reads, so it stays one line.
    return new ProposalFileLiveError(body.error.replace(/\s*\n\s*/g, " "), liveFiles(body.files));
  }
  if (
    typeof body?.error === "string" &&
    body.error.length > 0 &&
    (body.code === "conflict" || body.code === "bad_request" || response.status === 400)
  ) {
    return new Error(body.error);
  }
  return new Error(`Proposal request failed (${response.status})`);
}

const text = z.string().min(1);
const count = z.number().int().nonnegative();
// An unknown state cannot safely pick a review button.
const state = z.enum(["open", "accepted", "declined", "withdrawn"]);
const answer = z.object({ proposalId: text, state });
const settlement = answer.extend({ remainingOps: count.optional() });
const operation = z
  .object({
    opIndex: count,
    basedOnPath: text.nullable(),
    operation: z.enum(["write", "delete"]),
    afterPath: text.nullable(),
    afterBlobSha256: text.nullable(),
    afterContentKind: z.enum(["text", "binary"]).nullable(),
    afterByteLength: count.nullable(),
    currentPath: text.nullable(),
    drifted: z.boolean(),
  })
  .refine(
    (op) => (op.operation === "write") === (op.afterPath !== null),
    "Only a write must have an after path.",
  );
const header = z.object({
  proposalId: text,
  shareId: text,
  proposedByEmail: text.nullable(),
  createdAtMs: count,
});
// The listing sends counts. Opening a proposal sends its actual file rows.
const listing = z.object({ proposals: z.array(header.extend({ ops: count })) });
const review = z.object({ proposal: header.extend({ ops: z.array(operation) }) });
const singleOp = z.object({ op: operation });
const sent = z.object({
  proposals: z.array(
    answer.extend({
      createdAtMs: count,
      settledAtMs: count.nullable(),
      ops: count,
      openOps: count.optional(),
      acceptedOps: count.optional(),
    }),
  ),
});

function readResponse<T>(schema: z.ZodType<T>, value: unknown, at: string): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issue = result.error.issues[0]!;
  throw unreadable([at, ...issue.path].join(".") + ": " + issue.message);
}

function parseSettlement(value: unknown, at: string, proposalId: string): ShareProposalSettlement {
  const settled = readResponse(settlement, value, at);
  // An answer about another proposal would mark the wrong row settled.
  if (settled.proposalId !== proposalId)
    throw unreadable(at + ".proposalId answered " + settled.proposalId + " for " + proposalId);
  return settled;
}

/**
 * The proposals waiting on the granter, as SUMMARIES.
 *
 * A timer polls this, and what it feeds renders a sender and a count. The op
 * rows of one proposal come from `readShareProposal`, when a granter opens it.
 *
 * Workspace-scoped, so ownership is derived by the relay's own owner gate. A
 * recipient cannot reach this route: a received share never states the
 * granter's workspace id.
 */
export async function listShareProposals(input: {
  relay: SyncRelayConnection;
  workspaceId: string;
}): Promise<ShareProposalSummary[]> {
  const body = readResponse(
    listing,
    await relayFetch(input.relay, `/sync/${encodeURIComponent(input.workspaceId)}/proposals`),
    "proposals response",
  );
  return body.proposals;
}

/**
 * One proposal, with its file rows, for the review a granter opened.
 *
 * Same owner gate as the listing, and the same generic 404 for a proposal of
 * another workspace, one that never existed, and one already settled.
 */
export async function readShareProposal(input: {
  relay: SyncRelayConnection;
  workspaceId: string;
  proposalId: string;
}): Promise<ShareProposal> {
  const body = readResponse(
    review,
    await relayFetch(
      input.relay,
      `/sync/${encodeURIComponent(input.workspaceId)}/proposals/${encodeURIComponent(
        input.proposalId,
      )}`,
    ),
    "proposal response",
  );
  const { proposal } = body;
  // The relay answering about another proposal is not a review this client can
  // show — it would put one sender's changes under another's name.
  if (proposal.proposalId !== input.proposalId) {
    throw unreadable(`proposal answered ${proposal.proposalId} for ${input.proposalId}`);
  }
  return proposal;
}

/**
 * One op of one open proposal, for the review that opened one file.
 *
 * The review lists metadata and loads a file's content only when the granter
 * opens that file, so this asks for that one file rather than re-serving every
 * op of every open proposal to reach it.
 */
export async function readShareProposalOp(input: {
  relay: SyncRelayConnection;
  workspaceId: string;
  proposalId: string;
  opIndex: number;
}): Promise<ShareProposalOp> {
  const body = readResponse(
    singleOp,
    await relayFetch(
      input.relay,
      `/sync/${encodeURIComponent(input.workspaceId)}/proposals/${encodeURIComponent(
        input.proposalId,
      )}/ops/${String(input.opIndex)}`,
    ),
    "proposal op response",
  );
  const { op } = body;
  // The relay answering about another op is not a file this review can show —
  // it would put one file's content under another file's row.
  if (op.opIndex !== input.opIndex) {
    throw unreadable(`proposal op answered index ${op.opIndex} for ${input.opIndex}`);
  }
  return op;
}

/**
 * Accept or decline one proposal. Accept releases the recipient's changes
 * into the granter's own log; decline leaves them where they are. Passing
 * `opIndices` with `decision: "accept"` accepts only those open files via
 * `/accept-selected` and fails closed on older relays that lack the route.
 */
export async function settleShareProposal(input: {
  relay: SyncRelayConnection;
  workspaceId: string;
  proposalId: string;
  decision: ShareProposalDecision;
  opIndices?: readonly number[];
}): Promise<ShareProposalSettlement> {
  const selected = input.decision === "accept" && input.opIndices !== undefined;
  const routeSuffix = selected ? "accept-selected" : input.decision;
  const init: RequestInit = selected
    ? {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ opIndices: [...input.opIndices!] }),
      }
    : { method: "POST" };
  try {
    const body = await relayFetch(
      input.relay,
      `/sync/${encodeURIComponent(input.workspaceId)}/proposals/${encodeURIComponent(
        input.proposalId,
      )}/${routeSuffix}`,
      init,
      { 400: proposalSettleRefusal, 409: proposalSettleRefusal },
    );
    return parseSettlement(body, `${routeSuffix} response`, input.proposalId);
  } catch (error) {
    if (selected && error instanceof ShareUnavailableError) {
      // Distinguish an older relay without `/accept-selected` from a proposal
      // that was actually settled or removed.
      const stillOpen = await readShareProposal({
        relay: input.relay,
        workspaceId: input.workspaceId,
        proposalId: input.proposalId,
      }).then(
        () => true,
        () => false,
      );
      if (stillOpen) {
        throw new Error(
          "Update your server to accept individual files, or accept all files at once.",
        );
      }
    }
    throw error;
  }
}

// An app's file can be far larger than the requests the relay's usual limit is for.
const OFFERED_FILE_UPLOAD_MS = 120_000;

/** A new file one proposal adds to the owner's workspace. */
export interface OfferedFile {
  path: string;
  bytes: Uint8Array;
  sha256: string;
  contentKind: "text" | "binary";
}

/**
 * Send new files to the granter as one proposal. They aren't in this replica's
 * journal, so the engine's own submit can't carry them. The relay checks each
 * file's hash and this account's Edit grant again, and answers a resend of the
 * same `submitId` with the proposal it already holds.
 */
export async function sendShareProposal(input: {
  relay: SyncRelayConnection;
  shareId: string;
  submitId: string;
  files: readonly OfferedFile[];
  nowMs: number;
  assertCurrent(): void;
}): Promise<{ proposalId: string; state: ShareProposalState }> {
  const share = `/sync/shares/${encodeURIComponent(input.shareId)}`;
  const refusals = {
    400: proposalSettleRefusal,
    403: async () => new SharedFileReadOnlyError("You can't add files to this canvas now."),
    409: proposalSettleRefusal,
  };
  for (const file of new Map(input.files.map((entry) => [entry.sha256, entry])).values()) {
    input.assertCurrent();
    await relayFetch(
      input.relay,
      `${share}/blobs/${file.sha256}`,
      {
        method: "PUT",
        body: Uint8Array.from(file.bytes),
        signal: AbortSignal.timeout(OFFERED_FILE_UPLOAD_MS),
      },
      refusals,
    );
  }
  input.assertCurrent();
  const body = readResponse(
    answer,
    await relayFetch(
      input.relay,
      `${share}/proposals`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          submitId: input.submitId,
          ops: input.files.map((file) => ({
            basedOnPath: null,
            basedOnBlobSha256: null,
            operation: "write",
            afterPath: file.path,
            afterBlobSha256: file.sha256,
            afterContentKind: file.contentKind,
            afterByteLength: file.bytes.byteLength,
            recordedAtMs: input.nowMs,
          })),
        }),
      },
      refusals,
    ),
    "submit response",
  );
  return body;
}

/**
 * The proposals this replica sent through one share — the sent, accepted and
 * declined states the recipient sees. Share-scoped: the recipient states the
 * share it holds, never the granter's workspace.
 */
export async function listMyShareProposals(input: {
  relay: SyncRelayConnection;
  shareId: string;
}): Promise<SentShareProposal[]> {
  const body = readResponse(
    sent,
    await relayFetch(input.relay, `/sync/shares/${encodeURIComponent(input.shareId)}/proposals`),
    "sent proposals response",
  );
  return body.proposals;
}

/**
 * Take a sent proposal back. This is the reverse path submitting owes, so it
 * works only from `open` — the relay refuses a proposal the granter already
 * settled.
 */
export async function withdrawShareProposal(input: {
  relay: SyncRelayConnection;
  shareId: string;
  proposalId: string;
}): Promise<ShareProposalSettlement> {
  const body = await relayFetch(
    input.relay,
    `/sync/shares/${encodeURIComponent(input.shareId)}/proposals/${encodeURIComponent(
      input.proposalId,
    )}/withdraw`,
    { method: "POST" },
    {
      409: async () => new Error("Those changes were already answered. Refresh to see the result."),
    },
  );
  return parseSettlement(body, "withdraw response", input.proposalId);
}
