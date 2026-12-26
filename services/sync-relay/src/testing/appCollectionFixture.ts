import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { onTestFinished } from "vitest";
import type { AppCollectionCapability } from "@dohc/security-contract/app-publication";
import { publicationCandidate } from "./publicationCandidate";
import { openSyncRelayStorage } from "../storage";
import type { StorageContext } from "../storage/context";
import type { AcceptAppCollectionInput } from "../storage/appCollections";

export const hash = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");
export const limits = { maxFiles: 10, maxMetadataBytes: 16_384, maxBundleBytes: 4096 };
const schemaText =
  "fields:\n  name:\n    type: text\n  destination:\n    type: select\n    options: [Tokyo, Manila]\n  secret:\n    type: text\n";
export const capability: AppCollectionCapability = {
  kind: "collection-create",
  collectionPath: "responses",
  schemaSha256: hash(schemaText),
  allowedFields: ["destination", "name"],
  requiredFields: ["destination"],
  readFields: ["destination", "name"],
};
export const script = Buffer.from("document.body.textContent='Trip poll'");
export function candidate() {
  return publicationCandidate({
    script,
    limits,
    inputs: [{ path: "app/index.ts", sha256: "7".repeat(64), byteLength: 20 }],
    capabilities: [capability],
  });
}
export function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "app-collections-")),
    path = join(directory, "relay.sqlite");
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  let storage = openSyncRelayStorage(path);
  onTestFinished(() => storage.close());
  storage.workspaces.claim({ workspaceId: "w", ownerUserId: "owner", createdAtMs: 1 });
  storage.createShare({
    share: {
      shareId: "s",
      workspaceId: "w",
      granterUserId: "owner",
      selectorJson: JSON.stringify({ paths: ["app", "responses"], versionId: null }),
      createdAtMs: 1,
    },
    grant: {
      grantId: "g",
      shareId: "s",
      principalKind: "user",
      principalUserId: "reader",
      principalEmail: null,
      access: "view",
      generation: 1,
      status: "active",
      createdAtMs: 1,
      revokedAtMs: null,
      parentGrantId: null,
    },
  });
  (storage as StorageContext).db
    .prepare(
      "UPDATE sync_relay_share_grants SET principal_kind='link',principal_user_id=NULL WHERE grant_id='g'",
    )
    .run();
  function write(path: string, text: string, objectId = path, operation = "write") {
    const before = (storage as StorageContext).db
      .prepare(
        "SELECT blob_sha256 FROM sync_relay_current_files WHERE workspace_id='w' AND version_id='main' AND path=?",
      )
      .get(path);
    const now = storage.maxOriginSeq("w", "owner") + 2;
    storage.putBlob({
      workspaceId: "w",
      sha256: hash(text),
      content: Buffer.from(text),
      createdAtMs: now,
    });
    storage.appendLogBatch({
      workspaceId: "w",
      originId: "owner",
      ops: [
        {
          originSeq: now - 1,
          opKind: "moment.append",
          recordedAtMs: now,
          payloadJson: JSON.stringify({
            momentId: `owner-${now}`,
            versionId: "main",
            objectId,
            path,
            recordedAtMs: now,
            operation,
            beforePresent: before ? "present" : "null",
            payloadBeforeBlobSha256: before?.blob_sha256 ?? null,
            payloadBeforePath: before ? path : null,
            payloadAfterBlobSha256: operation === "delete" ? null : hash(text),
            payloadAfterPath: operation === "delete" ? null : path,
            payloadAfterContentKind: "text",
            payloadAfterByteLength: Buffer.byteLength(text),
            metadata: { origin: "api" },
          }),
        },
      ],
    });
  }
  write("responses/collection.yaml", schemaText);
  const publication = storage.publishAppPublication({
    workspaceId: "w",
    shareId: "s",
    grantId: "g",
    generation: 1,
    ownerUserId: "owner",
    candidate: candidate(),
    blobs: [{ sha256: hash(script), bytes: script }],
    limits,
    nowMs: 10,
  });
  const owner = {
    workspaceId: "w",
    publicationId: publication.publicationId,
    ownerUserId: "owner",
    limits,
  };
  storage.approveAppCollection({ ...owner, expectedAuthorityRevision: 1, capability });
  storage.mintLinkSession({
    session: {
      sessionId: "session",
      capabilityHash: "session-secret-hash",
      grantId: "g",
      generation: 1,
      mintedAtMs: 2,
      expiresAtMs: 10000,
    },
  });
  const input: AcceptAppCollectionInput = {
    publicEditRelease: undefined,
    publicationId: publication.publicationId,
    capabilityHash: "session-secret-hash",
    profileTokenHash: "profile-secret-hash",
    nowMs: 20,
    limits,
    expectedAuthorityRevision: 2,
    idempotencyKey: "vote-1",
    fields: { destination: "Tokyo", name: "Sam" },
  };
  return {
    owner,
    input,
    write,
    get storage() {
      return storage;
    },
    get raw() {
      return (storage as StorageContext).db;
    },
    restart() {
      storage.close();
      storage = openSyncRelayStorage(path);
    },
    accept(patch: Partial<AcceptAppCollectionInput> = {}, maxCreatesPerGrant = 100) {
      return storage.acceptAppCollection({ ...input, ...patch }, { maxCreatesPerGrant });
    },
  };
}
