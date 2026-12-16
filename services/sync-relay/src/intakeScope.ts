import type { BinaryLike } from "node:crypto";
import type { AppPublicationCandidate } from "@dohc/security-contract/app-publication";
import type { DatasetRevision } from "@dohc/security-contract/dataset";
import { hasGeneratedDatasetRevision } from "@dohc/security-contract/dataset-authorization";
import { hashLinkBearer } from "./linkSecurity";
import type { SyncRelayRoute } from "./relayRoute";
import type { SyncRelayStorage } from "./storage";
import type { IntakePin } from "./storage/workspaces";

/**
 * The routes an intake workspace serves. Its owner uploads the app, makes and
 * ends its View link, publishes and activates the app, and reads or deletes
 * records. A visitor opens the link and runs the app. Each route keeps its own
 * checks. Every other route answers as if the workspace didn't exist.
 */
export function intakeAllows(route: SyncRelayRoute): boolean {
  switch (route.route) {
    case "blob":
    case "blob-have":
    case "share-link-create-atomic":
    case "share-revoke":
    case "share-grant-revoke":
    case "link-refresh":
    case "link-share":
    case "link-current":
    case "link-log":
    case "link-blob":
    case "link-discussion":
    case "link-discussion-activity":
    case "link-app-publication":
      return true;
    case "owner-app-publication":
      return route.action === "publish";
    case "dataset":
      return !route.named && (route.action === "activate" || route.action === "invoke");
    case "app-backend":
      return route.workspaceId === undefined
        ? route.action === "invoke" || route.action === "attempt"
        : route.action === "activate";
    default:
      return false;
  }
}

/** The intake workspace a request reaches by its path, share or link session, or null. */
export function intakeWorkspaceOf(
  storage: Pick<
    SyncRelayStorage,
    "workspaces" | "getShare" | "getShareGrant" | "findLinkSessionByCapabilityHash"
  >,
  linkKey: BinaryLike | undefined,
  request: Request,
  route: SyncRelayRoute,
): string | null {
  const intake = (workspaceId: string | undefined) =>
    workspaceId !== undefined && storage.workspaces.intake(workspaceId) ? workspaceId : null;
  const shareWorkspace = (shareId: string | undefined) =>
    shareId === undefined ? undefined : (storage.getShare(shareId)?.workspaceId ?? undefined);
  if ("workspaceId" in route && typeof route.workspaceId === "string")
    return intake(route.workspaceId);
  if ("shareId" in route && typeof route.shareId === "string")
    return intake(shareWorkspace(route.shareId));
  const token = /^LinkCapability ([A-Za-z0-9_-]{43})$/u.exec(
    request.headers.get("authorization") ?? "",
  )?.[1];
  if (!token || !linkKey) return null;
  const session = storage.findLinkSessionByCapabilityHash(hashLinkBearer(token, linkKey));
  return intake(
    shareWorkspace(session ? storage.getShareGrant(session.grantId)?.shareId : undefined),
  );
}

/**
 * Whether a revision is the intake's pinned one: generated operations, one
 * link create of text fields, and owner reads and deletes.
 */
export function isIntakeRevision(pin: IntakePin, revision: DatasetRevision): boolean {
  if (revision.datasetId !== pin.datasetId || revision.revisionSha256 !== pin.revisionSha256)
    return false;
  // Never the host's cached verdict: this revision isn't approved yet.
  if (!hasGeneratedDatasetRevision(revision)) return false;
  const { tables, operations } = revision.definition;
  const [table] = tables;
  if (!table || tables.length !== 1) return false;
  const text = new Set(table.fields.filter((f) => f.type === "text").map((f) => f.fieldId));
  const [create, ...others] = [...operations].sort(
    (a, b) => Number(a.access === "owner") - Number(b.access === "owner"),
  );
  return (
    create?.kind === "create" &&
    create.access === "link" &&
    create.tableId === table.tableId &&
    create.fieldIds.length > 0 &&
    create.fieldIds.every((fieldId) => text.has(fieldId)) &&
    others.every((op) => op.access === "owner" && (op.kind === "read" || op.kind === "delete"))
  );
}

/**
 * Whether a candidate is the intake's app: the main version of `app`, running
 * only the pinned revision's link create, with no other capability.
 */
export function isIntakeCandidate(pin: IntakePin, candidate: AppPublicationCandidate): boolean {
  const [dataset, ...others] = candidate.capabilities;
  return (
    others.length === 0 &&
    candidate.appRoot === "app" &&
    candidate.versionId === "main" &&
    !candidate.external?.length &&
    !candidate.signIn &&
    !candidate.agent &&
    !candidate.workSummary &&
    dataset?.kind === "dataset" &&
    dataset.datasetId === pin.datasetId &&
    dataset.revisionSha256 === pin.revisionSha256 &&
    dataset.operationIds.length === 1 &&
    dataset.operations.length === 1 &&
    dataset.operations[0]!.operationId === dataset.operationIds[0] &&
    dataset.operations[0]!.access === "link" &&
    !dataset.linkReads?.length
  );
}
