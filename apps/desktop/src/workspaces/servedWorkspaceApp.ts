import { createHash } from "node:crypto";
import { AppReadiness } from "@dohc/cli/app-publication";
import { parseAppPublicationCandidate } from "@dohc/security-contract/app-publication";
import { parseShareLinkPublication } from "./datasetBoundApps";
import { APP_PUBLICATION_LIMITS } from "./ownerAppPublication";

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export async function loadServedWorkspaceApp(input: {
  workspaceId: string;
  ownerUserId: string;
  publicationId: string;
  memberId: string | undefined;
  relayJson(path: string): Promise<unknown>;
  relayBytes(path: string): Promise<Uint8Array>;
}) {
  const base = `/sync/${encodeURIComponent(input.workspaceId)}/app-publications/${input.publicationId}`;
  const query = input.memberId ? `?${new URLSearchParams({ memberId: input.memberId })}` : "";
  const readiness = AppReadiness.parse(await input.relayJson(`${base}/readiness${query}`));
  if (readiness.publicationId !== input.publicationId)
    throw new Error(
      "dohc could not read this app's readiness. dohc or the server needs an update.",
    );
  if (
    readiness.state !== "active" ||
    readiness.collections.some((collection) => collection.state !== "ready") ||
    (input.memberId !== undefined &&
      !readiness.members.some((member) => member.memberId === input.memberId && member.opens))
  )
    return { readiness };
  const row = parseShareLinkPublication(
    input.workspaceId,
    input.ownerUserId,
    input.publicationId,
    await input.relayJson(base),
  );
  if (!row || !row.active || row.authorityRevision !== readiness.authorityRevision)
    throw new Error("This app changed while dohc checked it. Try again.");
  const candidate = parseAppPublicationCandidate(row.candidate, APP_PUBLICATION_LIMITS);
  const files = await Promise.all(
    candidate.files.map(async (file) => {
      const bytes = await input.relayBytes(
        `${base}/backend/blobs/${file.sha256}?authorityRevision=${row.authorityRevision}`,
      );
      if (bytes.byteLength !== file.byteLength || sha256(bytes) !== file.sha256)
        throw new Error("The server's copy of this app does not match its manifest.");
      return { ...file, bytes };
    }),
  );
  return { readiness, served: { authorityRevision: row.authorityRevision, candidate, files } };
}
