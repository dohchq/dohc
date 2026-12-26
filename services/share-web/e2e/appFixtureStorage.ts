import { createHash } from "node:crypto";
import { hashLinkBearer } from "../../sync-relay/src/linkSecurity";
import type { SyncRelayStorage } from "../../sync-relay/src/storage";

/** Seed the first file from this desktop, before an app can use its Collection. */
export function seedAppFile(
  storage: SyncRelayStorage,
  {
    workspaceId,
    originId,
    momentId,
    objectId,
    path,
    content,
  }: {
    workspaceId: string;
    originId: string;
    momentId: string;
    objectId: string;
    path: string;
    content: Buffer;
  },
) {
  const sha256 = createHash("sha256").update(content).digest("hex");
  storage.putBlob({ workspaceId, sha256, content, createdAtMs: 1 });
  storage.appendLogBatch({
    workspaceId,
    originId,
    ops: [
      {
        originSeq: 0,
        opKind: "moment.append",
        recordedAtMs: 1,
        payloadJson: JSON.stringify({
          momentId,
          versionId: "main",
          objectId,
          path,
          recordedAtMs: 1,
          operation: "write",
          beforePresent: "null",
          payloadBeforeBlobSha256: null,
          payloadBeforePath: null,
          payloadAfterBlobSha256: sha256,
          payloadAfterPath: path,
          payloadAfterContentKind: "text",
          payloadAfterByteLength: content.byteLength,
          metadata: { origin: "api" },
        }),
      },
    ],
  });
}

export function seedAppLink(
  storage: SyncRelayStorage,
  {
    shareId,
    grantId,
    credentialId,
    paths,
    secret,
    linkKey,
  }: {
    shareId: string;
    grantId: string;
    credentialId: string;
    paths: string[];
    secret: string;
    linkKey: string;
  },
) {
  storage.createFileLinkShare({
    share: {
      shareId,
      workspaceId: "w",
      granterUserId: "owner",
      selectorJson: JSON.stringify({ paths, versionId: null }),
      createdAtMs: 1,
    },
    grant: {
      grantId,
      shareId,
      principalKind: "link",
      principalUserId: null,
      principalEmail: null,
      access: "view",
      generation: 1,
      status: "active",
      createdAtMs: 1,
      revokedAtMs: null,
      parentGrantId: null,
    },
    credential: {
      credentialId,
      grantId,
      secretSealed: null,
      secretHash: hashLinkBearer(secret, linkKey),
      generation: 1,
      mintedAtMs: 1,
      retiredAtMs: null,
    },
    guard() {},
  });
}
