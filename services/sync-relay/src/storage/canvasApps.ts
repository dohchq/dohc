import { createHash, randomUUID } from "node:crypto";
import type {
  AppPublicationCandidate,
  AppPublicationLimits,
} from "@dohc/security-contract/app-publication";
import type { ApprovalAgent } from "@dohc/security-contract/approval-provenance";
import { datasetPrincipalKey } from "@dohc/security-contract/dataset-artifacts";
import { badRequest, notFound, relayError } from "../errors";
import { assertPublicationRoom } from "./accountPlans";
import { canvasShareOf, pendingCanvasDataKey } from "./canvasShares";
import type { StorageContext } from "./context";
import { readCurrentShareGrant } from "./currentShareGrant";
import {
  assertPublishingNotHeld,
  hasActiveDatasetBinding,
  putPublicationBlob,
  recordApproval,
  retirePublication,
  validateBuildIdentity,
  type LinkPublicationOwner,
} from "./publications";
import { canvasAppSource } from "./workReferences";

export type CanvasApproval = LinkPublicationOwner & {
  reference: string;
  candidate: AppPublicationCandidate;
  expectedCurrentPublicationId: string | null;
  agent: ApprovalAgent | null;
};

const hash = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

// Approving A again after B is a new publication. Level changes keep the
// immutable build and advance the grant generation separately.
export function canvasPublicationId(
  owner: Omit<LinkPublicationOwner, "generation">,
  reference: string,
  approvalId: string,
  manifestHash: string,
) {
  return hash(
    JSON.stringify([
      "dohc-canvas-app-v1",
      owner.workspaceId,
      owner.ownerUserId,
      owner.shareId,
      owner.grantId,
      reference,
      approvalId,
      manifestHash,
    ]),
  );
}

export function includedCanvasApps(storage: StorageContext, workspaceId: string, grantId: string) {
  return storage.db
    .prepare(`SELECT a.reference,p.publication_id AS publicationId,p.authority_revision AS authorityRevision
    FROM sync_relay_app_publications p JOIN sync_relay_canvas_apps a USING(publication_id)
    WHERE p.workspace_id=? AND p.grant_id=? AND p.active=1`)
    .all(workspaceId, grantId);
}

export function canvasAppFor(storage: StorageContext, grantId: string, reference: string) {
  const row = storage.db
    .prepare(`SELECT p.publication_id FROM sync_relay_canvas_apps a
    JOIN sync_relay_app_publications p USING(publication_id)
    WHERE p.grant_id=? AND a.reference=? AND p.active=1`)
    .get(grantId, reference);
  return row ? String(row.publication_id) : null;
}

/** Every data source must still be included for this one person. The runtime
 * intersects individual operations with the current grant again at commit. */
export function canvasAppGrants(
  storage: StorageContext,
  workspaceId: string,
  grantId: string,
  userId: string | null,
  candidate: AppPublicationCandidate,
) {
  const principal = userId
    ? datasetPrincipalKey(workspaceId, grantId, userId)
    : pendingCanvasDataKey(workspaceId, grantId);
  return candidate.capabilities.map((cap) => {
    if (cap.kind !== "dataset") throw notFound();
    const row = storage.db
      .prepare(
        "SELECT token,grant_json FROM dohc_dataset_data_grants WHERE workspace_id=? AND dataset_id=? AND principal_key=?",
      )
      .get(workspaceId, cap.datasetId, principal);
    if (!row) throw notFound();
    const grant = JSON.parse(String(row.grant_json)) as {
      operationIds: string[];
      revisionSha256: string;
    };
    if (
      grant.revisionSha256 !== cap.revisionSha256 ||
      !cap.operationIds.some((id) => grant.operationIds.includes(id))
    )
      throw notFound();
    return row.token;
  });
}

/** Allocate an identity for the bindings, then record the approval inside their transaction. */
export function prepareCanvasApproval(input: CanvasApproval) {
  const manifest = Buffer.from(JSON.stringify(input.candidate));
  const manifestHash = hash(manifest);
  const approvalId = randomUUID();
  const publicationId = canvasPublicationId(input, input.reference, approvalId, manifestHash);
  return {
    publicationId,
    write(storage: StorageContext, limits: AppPublicationLimits, nowMs: number) {
      const { workspaceId, shareId, grantId, generation, ownerUserId, reference, candidate } =
        input;
      const current = readCurrentShareGrant(storage, { grantId, generation });
      if (
        !current ||
        current.share.shareId !== shareId ||
        current.share.workspaceId !== workspaceId ||
        current.share.granterUserId !== ownerUserId ||
        current.grant.principalKind === "link" ||
        current.grant.parentGrantId !== null ||
        canvasShareOf(storage, shareId)?.part !== "canvas" ||
        canvasAppSource(storage, workspaceId, reference).root !== candidate.appRoot
      )
        throw notFound();
      validateBuildIdentity(candidate);
      assertPublishingNotHeld(storage, ownerUserId);
      const previous = canvasAppFor(storage, grantId, reference);
      if (previous !== input.expectedCurrentPublicationId)
        throw relayError("conflict", "This app changed. Open the canvas share again.");
      assertPublicationRoom(storage, ownerUserId, !previous);
      if (previous) {
        const before = storage.readAppPublication({
          workspaceId,
          ownerUserId,
          publicationId: previous,
          limits,
        }).candidate;
        if (
          before.appRoot !== candidate.appRoot ||
          candidate.capabilities.some(
            (cap) =>
              cap.kind !== "dataset" ||
              // The manifest keeps a list whose access the owner ended.
              !hasActiveDatasetBinding(storage, workspaceId, cap.datasetId, previous) ||
              !before.capabilities.some(
                (old) =>
                  old.kind === "dataset" &&
                  old.datasetId === cap.datasetId &&
                  old.revisionSha256 === cap.revisionSha256 &&
                  cap.operationIds.every((id) => old.operationIds.includes(id)),
              ),
          )
        )
          throw relayError(
            "conflict",
            "This update needs different access. Remove the app from this share before including it again.",
          );
      }
      canvasAppGrants(storage, workspaceId, grantId, current.grant.principalUserId, candidate);
      for (const file of candidate.files) {
        const bytes = storage.getBlob(workspaceId, file.sha256);
        if (!bytes || bytes.byteLength !== file.byteLength || hash(bytes) !== file.sha256)
          throw badRequest("Publication bundle is incomplete.");
      }
      putPublicationBlob(storage, workspaceId, manifestHash, manifest, nowMs);
      // The grant columns are shared with ordinary grant-bound publications.
      // The separate identity and reference restrict this one to canvas routes.
      storage.db
        .prepare(`INSERT INTO sync_relay_app_publications(publication_id,workspace_id,share_id,grant_id,grant_generation,owner_user_id,manifest_sha256,created_at_ms,active,authority_revision,audience)
      VALUES(?,?,?,?,?,?,?,?,1,1,'link')`)
        .run(
          publicationId,
          workspaceId,
          shareId,
          grantId,
          generation,
          ownerUserId,
          manifestHash,
          nowMs,
        );
      storage.db
        .prepare("INSERT INTO sync_relay_canvas_apps VALUES(?,?,?)")
        .run(publicationId, reference, approvalId);
      for (const digest of new Set([manifestHash, ...candidate.files.map((file) => file.sha256)]))
        storage.db
          .prepare(
            "INSERT INTO sync_relay_app_publication_blobs(publication_id,workspace_id,sha256) VALUES(?,?,?)",
          )
          .run(publicationId, workspaceId, digest);
      recordApproval(storage, publicationId, 1, input, candidate, input.agent);
      if (previous) retirePublication(storage, previous);
    },
  };
}
