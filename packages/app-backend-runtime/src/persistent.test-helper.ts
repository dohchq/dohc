import { createHash } from "node:crypto";
import type { PreparedOperation } from "./persistent.ts";
export const hash = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");
export const initial = { revision: 0, digest: hash("initial") };
export const scope = {
  workspaceId: "workspace",
  datasetId: "dataset",
  hostEpoch: "epoch-1",
  approvedRevisionHash: hash("approved"),
};
export function event(
  prepared: Pick<PreparedOperation, "proposalId" | "changeset" | "changesetSha256">,
  previous = initial,
) {
  return {
    proposalId: prepared.proposalId,
    previousDigest: previous.digest,
    revision: previous.revision + 1,
    digest: hash(previous.digest + prepared.changesetSha256),
    changesetSha256: prepared.changesetSha256,
    changeset: prepared.changeset,
  };
}
