import { isShareAccessValue, visibleSharePath } from "@dohc/security-contract/share-selector";
import {
  parseApprovalAgent,
  type ApprovalAgent,
} from "@dohc/security-contract/approval-provenance";
import { createHash } from "node:crypto";
import {
  parseAppPublicationCandidate,
  parseAppCollectionCapability,
  type AppCollectionCapability,
  type AppPublicationCandidate,
  type AppPublicationLimits,
} from "@dohc/security-contract/app-publication";
import {
  parseAppDatasetCapability,
  type AppDatasetCapability,
} from "@dohc/security-contract/dataset";

import {
  effectiveShareSelector,
  MAIN_VERSION_ID,
  parseStoredAnyShareSelectorJson,
  type StoredAnyShareSelector,
  targetVersionId,
} from "../shareFilter";
import { getWorkspaceMembership } from "./workspaceMembers";
import { clearUnsentApp } from "./ownerAppSendFailures";
import { notFound, badRequest, relayError, RelayError } from "../errors";
import { assertContentQuota, assertPublicationRoom } from "./accountPlans";
import type { StorageContext } from "./context";
import type { PublicEditRelease } from "@dohc/security-contract";
import { authorizeLinkSession } from "../linkSecurity";
import { readLinkEnrollment } from "./linkEnrollment";
import { readCurrentShareGrant } from "./currentShareGrant";
import { readWorkspaceSecretForExecution } from "./workspaceSecrets";
import {
  secretApprovalBindingMatches,
  workspaceSecretApprovalBinding,
} from "@dohc/workspace-contracts/http-step-approvals";
import { deletePhoneAppLaunches, PHONE_APP_APPROVALS } from "./phoneApps";
import { recordPublicationEvent } from "./publicationFeed";

export interface LinkPublicationOwner {
  workspaceId: string;
  shareId: string;
  grantId: string;
  generation: number;
  ownerUserId: string;
}
/** A Workspace Publication's owner: the workspace's own share, which every member reaches through. */
export interface WorkspacePublicationOwner {
  workspaceId: string;
  shareId: string;
  ownerUserId: string;
}
/** An Owner Publication's owner, whose phones alone open it, with no share. */
export interface OwnPublicationOwner {
  workspaceId: string;
  ownerUserId: string;
}
export type PublicationOwner =
  | LinkPublicationOwner
  | WorkspacePublicationOwner
  | OwnPublicationOwner;
export const publicationAudience = (owner: PublicationOwner) =>
  "grantId" in owner
    ? ("link" as const)
    : "shareId" in owner
      ? ("workspace" as const)
      : ("owner" as const);
export const MAX_RETAINED_OWNER_ROLLBACK = 3;
const OWNER_STATES = ["pending", "current", "replaced"] as const;
export type OwnerPublicationState = (typeof OWNER_STATES)[number];
const PUBLICATION_DOMAINS = {
  link: "dohc-app-publication-v1",
  workspace: "dohc-app-workspace-publication-v1",
  owner: "dohc-app-owner-publication-v1",
};
export function publicationIdOf(owner: PublicationOwner, manifestHash: string): string {
  return sha(
    JSON.stringify([PUBLICATION_DOMAINS[publicationAudience(owner)], owner, manifestHash]),
  );
}
export type PublishAppPublicationInput = PublicationOwner & {
  expectedCurrentPublicationId?: string | null;
  /** 64-hex prior publication id; every candidate dataset must still have an active binding from it. */
  requireActiveBindingsFrom?: string;
  movedFromPublicationId?: string;
  agent?: ApprovalAgent | null;
  candidate: unknown;
  blobs: readonly { sha256: string; bytes: Uint8Array }[];
  limits: AppPublicationLimits;
  nowMs: number;
};
export interface AppPublicationApproval {
  agent: ApprovalAgent | null;
  /** The share's selector, or null for an Owner Publication. */
  selector: unknown;
  /** The link's access, or null for a Workspace or Owner Publication, which each person reaches at their own level. */
  access: "view" | "comment" | "edit" | null;
  committedCandidateDigest: string;
  sourceRevision: string;
  capabilities: AppPublicationCandidate["capabilities"];
}
export interface AppPublicationTakedown {
  actor: "operator";
  disabledAtMs: number;
  reason: string;
}
export interface DisableAppPublicationInput {
  publicationId: string;
  reason: string;
  nowMs: number;
}
export interface AppPublicationRow {
  operatorTakedown?: AppPublicationTakedown;
  approvalProvenance?: AppPublicationApproval;
  publicationId: string;
  candidate: AppPublicationCandidate;
  owner: PublicationOwner;
  active: boolean;
  /** True while a guarded shared dataset publication awaits atomic binding activation. */
  pendingActivation?: true;
  /** Pending until its Collections are bound; once replaced, kept only for the launch still running it or rollback. */
  ownerState?: OwnerPublicationState;
  lastApprovedAtMs?: number;
  authorityRevision: number;
  createdAtMs: number;
}
export type AppPublicationState = Omit<AppPublicationRow, "candidate">;
export interface ReadAppPublicationInput {
  workspaceId: string;
  publicationId: string;
  ownerUserId: string;
  limits: AppPublicationLimits;
}
export interface WithdrawAppPublicationInput extends Omit<ReadAppPublicationInput, "limits"> {
  expectedAuthorityRevision: number;
  expectedCreatedAtMs?: number;
}
export interface ReactivateAppPublicationInput extends ReadAppPublicationInput {
  expectedAuthorityRevision: number;
  /** The live link publication the caller observed; a server-side mismatch refuses atomically. */
  expectedCurrentPublicationId?: string | null;
  /** 64-hex prior publication id; every candidate dataset must still have an active binding from it. */
  requireActiveBindingsFrom?: string;
  movedFromPublicationId?: string;
  agent?: ApprovalAgent | null;
  nowMs: number;
}
export interface LinkAppPublicationInput {
  publicationId: string;
  // Derived from an authenticated link session. Never accepted from a request body.
  capabilityHash: string;
  profileTokenHash: string;
  nowMs: number;
  limits: AppPublicationLimits;
  expectedAuthorityRevision?: number;
  publicEditRelease: PublicEditRelease | undefined;
}
export interface LinkAppPublicationDescriptor {
  publicationId: string;
  authorityRevision: number;
  files: AppPublicationCandidate["files"];
  /** Present when the app lets the link's visitors sign in. */
  signIn?: true;
}
export interface LinkAppPublicationAuthority {
  descriptor: LinkAppPublicationDescriptor;
  workspaceId: string;
  /** The Collections the app's backend reads and writes. */
  datasetIds: string[];
  shareId: string;
  grantId: string;
  generation: number;
  sessionId: string;
  principalId: string | null;
  expiresAtMs: number;
}
const sha = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");
export const WHOLE_WORKSPACE = { paths: [], versionId: null, wholeWorkspace: true };
const digest = (domain: string, value: unknown) => sha(JSON.stringify([domain, value]));
export function validateBuildIdentity(candidate: AppPublicationCandidate): void {
  const sourceDigest = digest("dohc-app-source-v2", {
    entry: candidate.entryPath,
    files: candidate.inputs,
    packages: Object.entries(candidate.packageMap).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  });
  const dependencies = new Set(candidate.dependencies);
  const dependencyLockDigest = digest(
    "dohc-app-dependencies-v1",
    candidate.inputs.filter((file) => dependencies.has(file.path)),
  );
  const bundleDigest = digest("dohc-app-bundle-v1", candidate.files);
  const buildDigest = digest("dohc-app-build-v1", {
    sourceDigest,
    dependencyLockDigest,
    compiler: candidate.compilerIdentity,
    bundleDigest,
  });
  if (
    candidate.sourceDigest !== sourceDigest ||
    candidate.dependencyLockDigest !== dependencyLockDigest ||
    candidate.bundleDigest !== bundleDigest ||
    candidate.buildDigest !== buildDigest
  ) {
    throw badRequest("Publication build identity mismatch.");
  }
}
const integer = (value: number) => {
  if (!Number.isSafeInteger(value) || value < 0) throw badRequest("Invalid publication integer.");
  return value;
};
function authority(
  storage: StorageContext,
  owner: PublicationOwner,
  candidate?: AppPublicationCandidate,
): void {
  if (!("grantId" in owner)) {
    if (
      ("shareId" in owner
        ? getWorkspaceMembership(storage, owner.workspaceId)?.shareId !== owner.shareId ||
          storage.getShare(owner.shareId)?.granterUserId !== owner.ownerUserId
        : !storage.workspaces.isOwnedBy(owner.workspaceId, owner.ownerUserId)) ||
      (candidate &&
        (candidate.versionId !== MAIN_VERSION_ID ||
          [candidate.appRoot, ...candidate.inputs.map((file) => file.path)].some(
            (path) => visibleSharePath(WHOLE_WORKSPACE, path) !== path,
          )))
    )
      throw notFound();
    return;
  }
  requirePublicationGrant(storage, owner, candidate);
}
/**
 * The Share selector, as stored, that a build published to a Grant is shown through. Refuses alike a
 * Grant that is not current, one of another Share, workspace or owner, one whose Share is not a choice
 * of files, and one that does not show the build's version, App folder and every input.
 */
export function requirePublicationGrant(
  storage: StorageContext,
  owner: LinkPublicationOwner,
  candidate?: AppPublicationCandidate,
): StoredAnyShareSelector {
  const current = readCurrentShareGrant(storage, {
    grantId: owner.grantId,
    generation: owner.generation,
  });
  if (
    !current ||
    current.share.shareId !== owner.shareId ||
    current.share.workspaceId !== owner.workspaceId ||
    current.share.granterUserId !== owner.ownerUserId
  )
    throw notFound();
  const { share, grant } = current;
  const parsed = parseStoredAnyShareSelectorJson(share.selectorJson),
    selector =
      parsed &&
      effectiveShareSelector(
        // Read at most once, when this selector first judges a path in a canvas.
        () => storage.canvasListFolders(share.workspaceId),
        parsed,
        grant.access,
      );
  if (!parsed || !selector || "kind" in selector) throw notFound();
  if (
    candidate &&
    (targetVersionId(selector) !== candidate.versionId ||
      visibleSharePath(selector, candidate.appRoot) !== candidate.appRoot ||
      candidate.inputs.some((file) => visibleSharePath(selector, file.path) !== file.path))
  )
    throw notFound();
  return parsed;
}
export function putPublicationBlob(
  storage: StorageContext,
  workspace: string,
  hash: string,
  bytes: Uint8Array,
  now: number,
): void {
  if (sha(bytes) !== hash) throw badRequest("Publication blob digest mismatch.");
  const old = storage.getBlob(workspace, hash);
  if (old) {
    if (old.byteLength !== bytes.byteLength || sha(old) !== hash)
      throw badRequest("Stored publication blob is corrupt.");
    return;
  }
  assertContentQuota(storage, workspace, bytes.byteLength);
  storage.db
    .prepare(
      "INSERT INTO sync_relay_blobs(workspace_id,sha256,byte_length,content,created_at_ms) VALUES(?,?,?,?,?)",
    )
    .run(workspace, hash, bytes.byteLength, Buffer.from(bytes), now);
}
function header(
  storage: StorageContext,
  publicationId: string,
  workspaceId: string,
  ownerUserId: string,
  member = false,
) {
  const row = storage.db
    .prepare(
      "SELECT p.*,m.publication_id IS NOT NULL AS member FROM sync_relay_app_publications p LEFT JOIN sync_relay_member_apps m USING(publication_id) WHERE p.publication_id=?",
    )
    .get(publicationId);
  if (
    !row ||
    row.workspace_id !== workspaceId ||
    row.owner_user_id !== ownerUserId ||
    (row.member === 1) !== member ||
    (!member && !storage.workspaces.isOwnedBy(workspaceId, ownerUserId))
  )
    throw notFound();
  const state: AppPublicationState = {
    publicationId,
    owner:
      row.audience === "link"
        ? {
            workspaceId,
            shareId: String(row.share_id),
            grantId: String(row.grant_id),
            generation: Number(row.grant_generation),
            ownerUserId,
          }
        : row.audience === "workspace"
          ? { workspaceId, shareId: String(row.share_id), ownerUserId }
          : { workspaceId, ownerUserId },
    active: row.active === 1,
    ...(row.audience === "owner"
      ? {
          ownerState: OWNER_STATES.find((state) => state === row.owner_state)!,
          ...(typeof row.last_approved_at_ms === "number"
            ? { lastApprovedAtMs: Number(row.last_approved_at_ms) }
            : {}),
        }
      : {}),
    authorityRevision: Number(row.authority_revision),
    createdAtMs: Number(row.created_at_ms),
  };
  const approval = storage.db
    .prepare(
      "SELECT facts_json FROM sync_relay_app_publication_approvals WHERE publication_id=? ORDER BY authority_revision DESC LIMIT 1",
    )
    .get(publicationId);
  if (approval) {
    const { secretBindings: _, ...facts } = JSON.parse(String(approval.facts_json));
    state.approvalProvenance = facts;
  }
  return { row, state };
}
function withOperatorTakedown<State extends AppPublicationState>(
  storage: StorageContext,
  state: State,
): State {
  const takedown = storage.db
    .prepare(
      "SELECT disabled_at_ms,reason FROM sync_relay_app_publication_takedowns WHERE publication_id=?",
    )
    .get(state.publicationId);
  return takedown
    ? {
        ...state,
        operatorTakedown: {
          actor: "operator",
          disabledAtMs: Number(takedown.disabled_at_ms),
          reason: String(takedown.reason),
        },
      }
    : state;
}
class PublicationManifestUnavailable extends RelayError {
  constructor() {
    super("bad_request", "Publication manifest is unavailable.");
  }
}
function stored(storage: StorageContext, input: ReadAppPublicationInput): AppPublicationRow {
  const { row, state } = header(storage, input.publicationId, input.workspaceId, input.ownerUserId);
  const { limits } = input;
  const bytes = storage.getBlob(String(row.workspace_id), String(row.manifest_sha256));
  if (!bytes || bytes.byteLength > limits.maxMetadataBytes || sha(bytes) !== row.manifest_sha256)
    throw new PublicationManifestUnavailable();
  try {
    const candidate = parseAppPublicationCandidate(
      JSON.parse(Buffer.from(bytes).toString("utf8")),
      limits,
    );
    return { ...state, candidate };
  } catch {
    throw new PublicationManifestUnavailable();
  }
}
export function hasActiveDatasetBinding(
  storage: StorageContext,
  workspaceId: string,
  datasetId: string,
  appId: string,
): boolean {
  try {
    return Boolean(
      storage.db
        .prepare(
          "SELECT 1 FROM dohc_dataset_bindings WHERE workspace_id=? AND dataset_id=? AND app_id=?",
        )
        .get(workspaceId, datasetId, appId),
    );
  } catch {
    return false;
  }
}

export function assertActiveDatasetBindings(
  storage: StorageContext,
  workspaceId: string,
  datasetIds: readonly string[],
  priorPublicationId: string,
): void {
  for (const datasetId of datasetIds) {
    if (!hasActiveDatasetBinding(storage, workspaceId, datasetId, priorPublicationId))
      throw relayError(
        "conflict",
        "Collection access changed while deploying. Review and approve the app again.",
      );
  }
}

function pendingSharedState(
  storage: StorageContext,
  publicationId: string,
): "published" | "reactivated" | "cancelled" | null {
  const row = storage.db
    .prepare("SELECT event_type FROM sync_relay_pending_shared_publications WHERE publication_id=?")
    .get(publicationId);
  if (!row) return null;
  if (row.event_type === "reactivated") return "reactivated";
  if (row.event_type === "cancelled") return "cancelled";
  return "published";
}

export function pendingSharedPublication(
  storage: StorageContext,
  publicationId: string,
): { eventType: "published" | "reactivated"; requireActiveBindingsFrom: string } | null {
  const row = storage.db
    .prepare(
      "SELECT event_type, require_active_bindings_from FROM sync_relay_pending_shared_publications WHERE publication_id=? AND event_type IN ('published', 'reactivated')",
    )
    .get(publicationId);
  if (!row || typeof row.require_active_bindings_from !== "string") return null;
  return {
    eventType: row.event_type === "reactivated" ? "reactivated" : "published",
    requireActiveBindingsFrom: row.require_active_bindings_from,
  };
}

export function deletePendingSharedPublications(
  storage: StorageContext,
  publicationIds: readonly string[],
): void {
  const remove = storage.db.prepare(
    "DELETE FROM sync_relay_pending_shared_publications WHERE publication_id=?",
  );
  for (const publicationId of publicationIds) remove.run(publicationId);
}

export function publishAppPublication(
  storage: StorageContext,
  input: PublishAppPublicationInput,
): AppPublicationRow {
  const candidate = parseAppPublicationCandidate(input.candidate, input.limits);
  validateBuildIdentity(candidate);
  const owner: PublicationOwner =
    "grantId" in input
      ? {
          workspaceId: input.workspaceId,
          shareId: input.shareId,
          grantId: input.grantId,
          generation: input.generation,
          ownerUserId: input.ownerUserId,
        }
      : "shareId" in input
        ? { workspaceId: input.workspaceId, shareId: input.shareId, ownerUserId: input.ownerUserId }
        : { workspaceId: input.workspaceId, ownerUserId: input.ownerUserId };
  const own = publicationAudience(owner) === "owner";
  const now = integer(input.nowMs),
    bytes = Buffer.from(JSON.stringify(candidate)),
    manifestHash = sha(bytes);
  const publicationId = publicationIdOf(owner, manifestHash);
  if (!Array.isArray(input.blobs) || input.blobs.length > candidate.files.length)
    throw badRequest("Invalid publication blob inventory.");
  const provided = new Map<string, Uint8Array>();
  for (const blob of input.blobs) {
    const file = candidate.files.find((file) => file.sha256 === blob.sha256);
    if (
      !file ||
      !(blob.bytes instanceof Uint8Array) ||
      blob.bytes.byteLength !== file.byteLength ||
      provided.has(blob.sha256)
    )
      throw badRequest("Invalid publication blob.");
    provided.set(blob.sha256, Uint8Array.from(blob.bytes));
  }
  return storage.tx(() => {
    authority(storage, owner, candidate);
    const datasetIds = candidate.capabilities.flatMap((cap) =>
      cap.kind === "dataset" ? [cap.datasetId] : [],
    );
    if (input.requireActiveBindingsFrom)
      assertActiveDatasetBindings(
        storage,
        owner.workspaceId,
        datasetIds,
        input.requireActiveBindingsFrom,
      );
    const pendingShared =
      !own && datasetIds.length > 0 && input.requireActiveBindingsFrom !== undefined;
    if (input.movedFromPublicationId)
      assertMovedSecretBindings(storage, owner, candidate, input.movedFromPublicationId);
    for (const file of candidate.files) {
      const content = provided.get(file.sha256) ?? storage.getBlob(owner.workspaceId, file.sha256);
      if (!content || content.byteLength !== file.byteLength)
        throw badRequest("Publication bundle is incomplete.");
      putPublicationBlob(storage, owner.workspaceId, file.sha256, content, now);
    }
    const state = candidate.capabilities.length ? "pending" : "current";
    let head: string | null = null;
    let newestCreatedAtMs = -1;
    if (own) {
      reclaimOwnerPublications(storage, owner.workspaceId, now);
      const row = storage.db
        .prepare(`SELECT publication_id,MAX(created_at_ms) OVER () AS newest_created_at_ms
        FROM sync_relay_app_publications WHERE workspace_id=? AND owner_user_id=?
        AND audience='owner' AND app_root=? AND active=1 AND owner_state IN ('pending','current')
        ORDER BY owner_state='pending' DESC, created_at_ms DESC, rowid DESC LIMIT 1`)
        .get(owner.workspaceId, owner.ownerUserId, candidate.appRoot);
      head = row ? String(row.publication_id) : null;
      if (row) newestCreatedAtMs = Number(row.newest_created_at_ms);
      if (head !== publicationId && head !== input.expectedCurrentPublicationId)
        throw relayError("conflict", "Another version of this app reached your phones first.");
    } else {
      const newest = liveSharedVersions(storage, owner, candidate.appRoot)[0];
      head = newest?.publicationId ?? null;
      newestCreatedAtMs = newest?.createdAtMs ?? -1;
      if (
        input.expectedCurrentPublicationId !== undefined &&
        head !== publicationId &&
        head !== input.expectedCurrentPublicationId
      )
        throw relayError("conflict", "Someone shared another version of this app first.");
    }
    const existing = storage.db
      .prepare(
        "SELECT active,authority_revision,owner_state FROM sync_relay_app_publications WHERE publication_id=?",
      )
      .get(publicationId);
    if (existing) {
      const pendingState =
        !own && existing.active === 0 ? pendingSharedState(storage, publicationId) : null;
      const takenDown =
        pendingState !== null &&
        Boolean(
          storage.db
            .prepare("SELECT 1 FROM sync_relay_app_publication_takedowns WHERE publication_id=?")
            .get(publicationId),
        );
      if (!takenDown && (pendingState === "published" || pendingState === "cancelled")) {
        assertPublishingNotHeld(storage, owner.ownerUserId);
        assertPublicationRoom(storage, owner.ownerUserId, head === null);
        const currentRev = Number(existing.authority_revision);
        if (currentRev >= Number.MAX_SAFE_INTEGER)
          throw relayError("conflict", "Publication authority is exhausted.");
        const nextRev = currentRev + 1;
        const createdAtMs = Math.max(now, newestCreatedAtMs + 1);
        if (pendingShared) {
          storage.db
            .prepare(
              "UPDATE sync_relay_app_publications SET created_at_ms=?, authority_revision=? WHERE publication_id=?",
            )
            .run(createdAtMs, nextRev, publicationId);
          storage.db
            .prepare(
              "UPDATE sync_relay_pending_shared_publications SET event_type='published', require_active_bindings_from=? WHERE publication_id=?",
            )
            .run(input.requireActiveBindingsFrom!, publicationId);
          recordApproval(storage, publicationId, nextRev, owner, candidate, input.agent);
          return {
            ...withOperatorTakedown(
              storage,
              stored(storage, { ...owner, publicationId, limits: input.limits }),
            ),
            pendingActivation: true as const,
          };
        }
        storage.db
          .prepare("DELETE FROM sync_relay_pending_shared_publications WHERE publication_id=?")
          .run(publicationId);
        storage.db
          .prepare(
            "UPDATE sync_relay_app_publications SET active=1, created_at_ms=?, authority_revision=? WHERE publication_id=?",
          )
          .run(createdAtMs, nextRev, publicationId);
        recordApproval(storage, publicationId, nextRev, owner, candidate, input.agent);
        recordPublicationEvent(storage, publicationId, "published", now);
        linkMovedPredecessors(storage, owner, candidate.appRoot, publicationId);
        return withOperatorTakedown(
          storage,
          stored(storage, { ...owner, publicationId, limits: input.limits }),
        );
      }
      if (existing.active === 1) {
        linkMovedPredecessors(storage, owner, candidate.appRoot, publicationId);
        if (!own && !candidate.capabilities.length)
          activateSharedPublication(storage, publicationId);
      }
      if (own && existing.active === 1 && head !== publicationId) {
        assertPublishingNotHeld(storage, owner.ownerUserId);
        if (existing.owner_state === "replaced") {
          storage.db
            .prepare(`DELETE FROM ${PHONE_APP_APPROVALS} WHERE publication_id=?`)
            .run(publicationId);
          storage.db
            .prepare(
              "UPDATE sync_relay_app_publications SET created_at_ms=? WHERE publication_id=?",
            )
            .run(Math.max(now, newestCreatedAtMs + 1), publicationId);
        }
        placeOwnerPublication(
          storage,
          owner,
          candidate.appRoot,
          publicationId,
          existing.owner_state === "current" ? "current" : state,
          now,
        );
      }
      return withOperatorTakedown(
        storage,
        stored(storage, { ...owner, publicationId, limits: input.limits }),
      ); // A retry never reactivates a withdrawn publication.
    }
    assertPublishingNotHeld(storage, owner.ownerUserId);
    if (!own) assertPublicationRoom(storage, owner.ownerUserId, head === null);
    // A shared update is strictly newer, so every reader picks the same current version.
    const createdAtMs = Math.max(now, own ? newestCreatedAtMs : newestCreatedAtMs + 1);
    putPublicationBlob(storage, owner.workspaceId, manifestHash, bytes, now);
    storage.db
      .prepare(`INSERT INTO sync_relay_app_publications(publication_id,workspace_id,share_id,grant_id,grant_generation,owner_user_id,manifest_sha256,created_at_ms,active,authority_revision,audience,app_root,owner_state)
      VALUES(?,?,?,?,?,?,?,?,?,1,?,?,?)`)
      .run(
        publicationId,
        owner.workspaceId,
        "shareId" in owner ? owner.shareId : null,
        "grantId" in owner ? owner.grantId : null,
        "grantId" in owner ? owner.generation : null,
        owner.ownerUserId,
        manifestHash,
        createdAtMs,
        pendingShared ? 0 : 1,
        publicationAudience(owner),
        own ? candidate.appRoot : null,
        own ? state : null,
      );
    for (const hash of new Set([manifestHash, ...candidate.files.map((file) => file.sha256)])) {
      storage.db
        .prepare(
          "INSERT INTO sync_relay_app_publication_blobs(publication_id,workspace_id,sha256) VALUES(?,?,?)",
        )
        .run(publicationId, owner.workspaceId, hash);
    }
    const approvalProvenance = recordApproval(
      storage,
      publicationId,
      1,
      owner,
      candidate,
      input.agent,
    );
    if (own) placeOwnerPublication(storage, owner, candidate.appRoot, publicationId, state, now);
    if (pendingShared) {
      storage.db
        .prepare(
          "INSERT INTO sync_relay_pending_shared_publications(publication_id,event_type,require_active_bindings_from) VALUES(?,'published',?)",
        )
        .run(publicationId, input.requireActiveBindingsFrom!);
      return {
        publicationId,
        candidate,
        owner,
        active: false,
        pendingActivation: true,
        authorityRevision: 1,
        createdAtMs,
        approvalProvenance,
      };
    }
    // Anyone with the link opens it from now, even before its Collections are bound.
    recordPublicationEvent(storage, publicationId, "published", now);
    linkMovedPredecessors(storage, owner, candidate.appRoot, publicationId);
    // An app with Collections replaces the older versions once they are bound.
    if (!own && !candidate.capabilities.length) activateSharedPublication(storage, publicationId);
    return {
      publicationId,
      candidate,
      owner,
      active: true,
      ...(own ? { ownerState: state } : {}),
      authorityRevision: 1,
      createdAtMs,
      approvalProvenance,
    };
  });
}
function placeOwnerPublication(
  storage: StorageContext,
  owner: PublicationOwner,
  appRoot: string,
  publicationId: string,
  state: "pending" | "current",
  nowMs: number,
): void {
  storage.db
    .prepare(`UPDATE sync_relay_app_publications AS p
    SET owner_state=CASE WHEN publication_id=?1 THEN ?2 ELSE 'replaced' END
    WHERE workspace_id=?3 AND owner_user_id=?4 AND audience='owner' AND app_root=?5 AND active=1
    AND (publication_id=?1 OR owner_state='pending' OR (?2='current' AND owner_state='current'))`)
    .run(publicationId, state, owner.workspaceId, owner.ownerUserId, appRoot);
  if (state === "current") clearUnsentApp(storage, owner.workspaceId, appRoot);
  reclaimOwnerPublications(storage, owner.workspaceId, nowMs);
}

/** Makes a pending Owner Publication current, inside the transaction that binds its Collections. */
export function activateOwnerPublication(
  storage: StorageContext,
  publicationId: string,
  nowMs: number,
): void {
  const row = storage.db
    .prepare(
      "SELECT workspace_id,owner_user_id,app_root,owner_state FROM sync_relay_app_publications WHERE publication_id=? AND audience='owner'",
    )
    .get(publicationId);
  if (!row || row.owner_state === "current") return;
  if (row.owner_state === "replaced")
    throw relayError("conflict", "A newer version of this app reached your phones first.");
  const owner = { workspaceId: String(row.workspace_id), ownerUserId: String(row.owner_user_id) };
  placeOwnerPublication(storage, owner, String(row.app_root), publicationId, "current", nowMs);
}

/** An app's live versions on one link, or for workspace members, newest first. */
function liveSharedVersions(storage: StorageContext, owner: PublicationOwner, appRoot: string) {
  if (!("shareId" in owner)) return [];
  return storage.db
    .prepare(`SELECT p.publication_id,p.created_at_ms FROM sync_relay_app_publications p
      JOIN sync_relay_blobs b ON b.workspace_id=p.workspace_id AND b.sha256=p.manifest_sha256
      WHERE p.workspace_id=? AND p.owner_user_id=? AND p.share_id=? AND p.grant_id IS ? AND p.grant_generation IS ?
        AND NOT EXISTS (SELECT 1 FROM sync_relay_canvas_apps WHERE publication_id=p.publication_id)
        AND p.active=1 AND CASE WHEN json_valid(CAST(b.content AS TEXT))
          THEN json_extract(CAST(b.content AS TEXT),'$.appRoot') END=?
        AND NOT EXISTS (SELECT 1 FROM sync_relay_member_apps m WHERE m.publication_id=p.publication_id)
      ORDER BY p.created_at_ms DESC, p.rowid DESC`)
    .all(
      owner.workspaceId,
      owner.ownerUserId,
      owner.shareId,
      "grantId" in owner ? owner.grantId : null,
      "grantId" in owner ? owner.generation : null,
      appRoot,
    )
    .map((row) => ({
      publicationId: String(row.publication_id),
      createdAtMs: Number(row.created_at_ms),
    }));
}

/**
 * Makes a link or Workspace Publication its app's one live version, inside the transaction that binds its
 * Collections: the older versions end, and every earlier version's app link opens this one.
 */
export function activateSharedPublication(
  storage: StorageContext,
  publicationId: string,
  options?: { expectedCurrentPublicationId?: string; nowMs?: number },
): void {
  const row = storage.db
    .prepare(
      `SELECT p.workspace_id,p.share_id,p.grant_id,p.grant_generation,p.owner_user_id,p.manifest_sha256,p.active,ps.event_type AS pending_event_type
      FROM sync_relay_app_publications p
      LEFT JOIN sync_relay_pending_shared_publications ps ON ps.publication_id=p.publication_id AND ps.event_type IN ('published', 'reactivated')
      WHERE p.publication_id=? AND p.audience<>'owner'
        AND (p.active=1 OR ps.publication_id IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM sync_relay_member_apps m WHERE m.publication_id=p.publication_id)`,
    )
    .get(publicationId);
  if (!row) return;
  const workspaceId = String(row.workspace_id);
  const manifest = storage.getBlob(workspaceId, String(row.manifest_sha256));
  const appRoot: unknown = manifest && JSON.parse(Buffer.from(manifest).toString("utf8")).appRoot;
  if (typeof appRoot !== "string") throw new PublicationManifestUnavailable();
  const owner: PublicationOwner = {
    workspaceId,
    ownerUserId: String(row.owner_user_id),
    shareId: String(row.share_id),
    ...(row.grant_id === null
      ? {}
      : { grantId: String(row.grant_id), generation: Number(row.grant_generation) }),
  };
  const now = options?.nowMs ?? Date.now();
  const liveRows = liveSharedVersions(storage, owner, appRoot);
  const live = liveRows.map((entry) => entry.publicationId);
  if (row.pending_event_type !== null) {
    assertPublishingNotHeld(storage, owner.ownerUserId);
    if (
      storage.db
        .prepare("SELECT 1 FROM sync_relay_app_publication_takedowns WHERE publication_id=?")
        .get(publicationId)
    )
      throw relayError(
        "conflict",
        "The server operator disabled this publication. Contact the server operator.",
      );
    assertPublicationRoom(storage, owner.ownerUserId, live.length === 0);
    if (
      options?.expectedCurrentPublicationId !== undefined &&
      (live[0] ?? null) !== options.expectedCurrentPublicationId
    )
      throw relayError("conflict", "Someone shared a newer version of this app first.");
    const newestCreatedAtMs = liveRows[0]?.createdAtMs ?? -1;
    storage.db
      .prepare("DELETE FROM sync_relay_pending_shared_publications WHERE publication_id=?")
      .run(publicationId);
    storage.db
      .prepare(
        "UPDATE sync_relay_app_publications SET active=1,moved_to_root=NULL,successor_publication_id=NULL,created_at_ms=max(created_at_ms,?) WHERE publication_id=?",
      )
      .run(Math.max(now, newestCreatedAtMs + 1), publicationId);
    recordPublicationEvent(
      storage,
      publicationId,
      row.pending_event_type === "reactivated" ? "reactivated" : "published",
      now,
    );
    linkMovedPredecessors(storage, owner, appRoot, publicationId);
    const retire = storage.db.prepare(
      "UPDATE sync_relay_app_publications SET active=0,authority_revision=authority_revision+1,successor_publication_id=? WHERE publication_id=?",
    );
    for (const older of live) {
      retire.run(publicationId, older);
      recordPublicationEvent(storage, older, "withdrawn", now);
    }
    forwardPredecessors(storage, workspaceId, publicationId);
    return;
  }
  if (live[0] !== publicationId)
    throw relayError("conflict", "Someone shared a newer version of this app first.");
  const retire = storage.db.prepare(
    "UPDATE sync_relay_app_publications SET active=0,authority_revision=authority_revision+1,successor_publication_id=? WHERE publication_id=?",
  );
  for (const older of live.slice(1)) {
    retire.run(publicationId, older);
    recordPublicationEvent(storage, older, "withdrawn", now);
  }
  forwardPredecessors(storage, workspaceId, publicationId);
}

/** Points each version that forwarded to a version `publicationId` replaced at it, so an old link takes one step. */
function forwardPredecessors(storage: StorageContext, workspaceId: string, publicationId: string) {
  storage.db
    .prepare(`UPDATE sync_relay_app_publications SET successor_publication_id=?1
      WHERE workspace_id=?2 AND successor_publication_id IN (
        SELECT publication_id FROM sync_relay_app_publications WHERE workspace_id=?2 AND successor_publication_id=?1)`)
    .run(publicationId, workspaceId);
}

/** The live version a replaced link or Workspace Publication's app link opens, unless an operator took it down. */
export function sharedSuccessor(
  storage: StorageContext,
  workspaceId: string,
  publicationId: string,
): string | null {
  const row = storage.db
    .prepare(`SELECT s.publication_id FROM sync_relay_app_publications p
      JOIN sync_relay_app_publications s ON s.publication_id=p.successor_publication_id
        AND s.workspace_id=p.workspace_id AND s.owner_user_id=p.owner_user_id AND s.audience=p.audience
        AND s.share_id=p.share_id AND s.grant_id IS p.grant_id AND s.grant_generation IS p.grant_generation
      WHERE p.workspace_id=? AND p.publication_id=? AND p.active=0 AND s.active=1
        AND NOT EXISTS (SELECT 1 FROM sync_relay_app_publication_takedowns t WHERE t.publication_id=p.publication_id)`)
    .get(workspaceId, publicationId);
  return row ? String(row.publication_id) : null;
}

const RECLAIMABLE_OWNER_PUBLICATION = `audience='owner' AND (active=0 OR owner_state='replaced')
    AND (active=0 OR NOT EXISTS (SELECT 1 FROM sync_relay_phone_app_launches l
      WHERE l.publication_id=p.publication_id AND l.authority_revision=p.authority_revision
      AND l.launch_host IS NOT NULL AND l.expires_at_ms>?))
    AND NOT EXISTS (SELECT 1 FROM sync_relay_app_publication_takedowns t WHERE t.publication_id=p.publication_id)
    AND (active=0 OR owner_state<>'replaced' OR last_approved_at_ms IS NULL OR (
      SELECT COUNT(*) FROM sync_relay_app_publications newer
      WHERE newer.workspace_id=p.workspace_id AND newer.owner_user_id=p.owner_user_id
        AND newer.app_root=p.app_root AND newer.audience='owner'
        AND newer.active=1 AND newer.owner_state='replaced' AND newer.last_approved_at_ms IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM sync_relay_app_publication_takedowns nt WHERE nt.publication_id=newer.publication_id)
        AND (newer.last_approved_at_ms, newer.created_at_ms, newer.rowid) > (p.last_approved_at_ms, p.created_at_ms, p.rowid)
    ) >= ${MAX_RETAINED_OWNER_ROLLBACK})`;

/** The workspace's Owner Publications that are withdrawn, or replaced with no launch left, so their blobs can go. */
export function reclaimableOwnerPublications(
  storage: StorageContext,
  workspaceId: string,
  nowMs: number,
): string[] {
  return storage.db
    .prepare(
      `SELECT publication_id FROM sync_relay_app_publications p WHERE workspace_id=? AND ${RECLAIMABLE_OWNER_PUBLICATION}`,
    )
    .all(workspaceId, nowMs)
    .map((row) => String(row.publication_id));
}

/** Retires up to `limit` reclaimable Owner Publications across every workspace. Answers how many it retired. */
export function reclaimOwnerPublicationBatch(
  storage: StorageContext,
  nowMs: number,
  limit: number,
): number {
  return storage.tx(() => {
    const ids = storage.db
      .prepare(
        `SELECT publication_id FROM sync_relay_app_publications p WHERE ${RECLAIMABLE_OWNER_PUBLICATION} LIMIT ?`,
      )
      .all(nowMs, limit)
      .map((row) => String(row.publication_id));
    for (const id of ids) retirePublication(storage, id);
    return ids.length;
  });
}

export function reclaimOwnerPublications(
  storage: StorageContext,
  workspaceId: string,
  nowMs: number,
): void {
  for (const id of reclaimableOwnerPublications(storage, workspaceId, nowMs))
    retirePublication(storage, id);
}

/** Stops a publication and its phone approvals, then deletes it unless an operator took it down. */
export function retirePublication(storage: StorageContext, publicationId: string): void {
  storage.db
    .prepare("DELETE FROM sync_relay_phone_app_approvals WHERE publication_id=?")
    .run(publicationId);
  storage.db
    .prepare(
      "UPDATE sync_relay_app_publications SET active=0,authority_revision=authority_revision+1 WHERE publication_id=? AND active=1",
    )
    .run(publicationId);
  storage.db
    .prepare("DELETE FROM sync_relay_pending_shared_publications WHERE publication_id=?")
    .run(publicationId);
  storage.db
    .prepare(
      "DELETE FROM sync_relay_app_publications WHERE publication_id=? AND NOT EXISTS (SELECT 1 FROM sync_relay_app_publication_takedowns WHERE publication_id=?)",
    )
    .run(publicationId, publicationId);
}

export function readAppPublication(
  storage: StorageContext,
  input: ReadAppPublicationInput,
): AppPublicationRow & { linkCurrent: boolean } {
  const read = () => {
    const row = withOperatorTakedown(storage, stored(storage, input));
    return { ...row, linkCurrent: publicationLinkIsCurrent(storage, row.owner) };
  };
  return storage.db.isTransaction ? read() : storage.readTx(read);
}

export interface ListAppPublicationsInput {
  workspaceId: string;
  ownerUserId: string;
  limits: AppPublicationLimits;
  cursor?: string;
  appRoot?: string;
  /** Owner Publications are left out unless asked for, alone with their pending versions or with the rest. */
  audience?: "owner" | "all";
}
export type AppPublicationListRow = {
  operatorTakedown?: AppPublicationTakedown;
  approvalProvenance?: AppPublicationApproval;
  publicationId: string;
  authorityRevision: number;
  createdAtMs: number;
  audience: "link" | "workspace" | "owner";
  shareId: string | null;
  grantId: string | null;
  active: boolean;
  linkCurrent: boolean;
  ownerState?: OwnerPublicationState;
  collectionCapability: AppCollectionCapability | "unavailable" | null;
  datasetCapabilities: AppDatasetCapability[] | "unavailable";
  /** Effective dataset bindings, joined against dohc_dataset_bindings; unavailable when the manifest didn't parse. */
  datasetBindings?: { datasetId: string; active: boolean }[] | "unavailable";
} & (
  | {
      manifestUnavailable: false;
      appRoot: string;
      sourceRevision: string;
      movedToRoot?: string;
      successorPublicationId?: string;
    }
  | { manifestUnavailable: true }
);

const listedOwner = ({ owner, ownerState }: AppPublicationState) => ({
  audience: publicationAudience(owner),
  shareId: "shareId" in owner ? owner.shareId : null,
  grantId: "grantId" in owner ? owner.grantId : null,
  ...(ownerState ? { ownerState } : {}),
});

export function publicationLinkIsCurrent(
  storage: StorageContext,
  owner: PublicationOwner,
): boolean {
  try {
    authority(storage, owner);
    return true;
  } catch (error) {
    if (error instanceof RelayError && error.code === "not_found") return false;
    throw error;
  }
}

export function listAppPublications(storage: StorageContext, input: ListAppPublicationsInput) {
  return storage.readTx(() => {
    if (!storage.workspaces.isOwnedBy(input.workspaceId, input.ownerUserId)) throw notFound();
    const rows = storage.db
      .prepare(`SELECT p.publication_id,p.moved_to_root,p.successor_publication_id,a.capability_json FROM sync_relay_app_publications p
      LEFT JOIN sync_relay_app_collection_approvals a ON a.publication_id=p.publication_id AND a.workspace_id=p.workspace_id AND a.active=1
      WHERE p.workspace_id=?1 AND p.owner_user_id=?2 AND p.publication_id>?3
      AND NOT EXISTS (SELECT 1 FROM sync_relay_canvas_apps WHERE publication_id=p.publication_id)
      AND NOT EXISTS (
        SELECT 1 FROM sync_relay_pending_shared_publications ps
        WHERE ps.publication_id=p.publication_id AND ps.event_type IN ('published', 'cancelled')
      )
      AND (p.audience<>'owner' OR p.active=1 AND (p.owner_state='current' OR p.owner_state='pending' AND ?5=1))
      AND (?5=0 OR p.owner_state<>'current' OR NOT EXISTS (
        SELECT 1 FROM sync_relay_app_publications newer WHERE newer.workspace_id=p.workspace_id
        AND newer.owner_user_id=p.owner_user_id AND newer.app_root=p.app_root AND newer.audience='owner'
        AND newer.active=1 AND newer.owner_state='current'
        AND (newer.created_at_ms,newer.rowid)>(p.created_at_ms,p.rowid)
      ))
      AND (?4=1 OR (p.audience='owner')=?5) ORDER BY p.publication_id LIMIT 26`)
      .all(
        input.workspaceId,
        input.ownerUserId,
        input.cursor ?? "",
        input.audience === "all" ? 1 : 0,
        input.audience === "owner" ? 1 : 0,
      );
    const publications = rows.slice(0, 25).flatMap<AppPublicationListRow>((row) => {
      const publicationId = String(row.publication_id);
      let collectionCapability: AppPublicationListRow["collectionCapability"] = null;
      if (row.capability_json !== null) {
        try {
          collectionCapability = parseAppCollectionCapability(
            JSON.parse(String(row.capability_json)),
          );
        } catch {
          collectionCapability = "unavailable";
        }
      }
      try {
        const publication = withOperatorTakedown(
          storage,
          stored(storage, { ...input, publicationId }),
        );
        const movedToRoot = row.moved_to_root as string | null;
        const successorPublicationId = row.successor_publication_id as string | null;
        if (
          input.appRoot !== undefined &&
          (movedToRoot ?? publication.candidate.appRoot) !== input.appRoot
        )
          return [];
        const datasetCaps = publication.candidate.capabilities.filter(
          (capability) => capability.kind === "dataset",
        );
        const datasetBindings = datasetCaps.map((capability) => ({
          datasetId: capability.datasetId,
          active: hasActiveDatasetBinding(
            storage,
            input.workspaceId,
            capability.datasetId,
            publicationId,
          ),
        }));
        return [
          {
            publicationId,
            ...(publication.operatorTakedown
              ? { operatorTakedown: publication.operatorTakedown }
              : {}),
            approvalProvenance: publication.approvalProvenance,
            authorityRevision: publication.authorityRevision,
            createdAtMs: publication.createdAtMs,
            manifestUnavailable: false,
            ...listedOwner(publication),
            appRoot: publication.candidate.appRoot,
            ...(movedToRoot ? { movedToRoot } : {}),
            ...(successorPublicationId ? { successorPublicationId } : {}),
            sourceRevision: publication.candidate.sourceRevision,
            active: publication.active,
            linkCurrent: publicationLinkIsCurrent(storage, publication.owner),
            collectionCapability,
            datasetCapabilities: publication.candidate.capabilities.flatMap((capability) =>
              capability.kind === "dataset" ? [parseAppDatasetCapability(capability)] : [],
            ),
            datasetBindings,
          },
        ];
      } catch (error) {
        if (!(error instanceof PublicationManifestUnavailable)) throw error;
        const state = withOperatorTakedown(
          storage,
          header(storage, publicationId, input.workspaceId, input.ownerUserId).state,
        );
        return [
          {
            publicationId,
            ...(state.operatorTakedown ? { operatorTakedown: state.operatorTakedown } : {}),
            approvalProvenance: state.approvalProvenance,
            authorityRevision: state.authorityRevision,
            createdAtMs: state.createdAtMs,
            manifestUnavailable: true,
            ...listedOwner(state),
            active: state.active,
            linkCurrent: publicationLinkIsCurrent(storage, state.owner),
            collectionCapability,
            datasetCapabilities: "unavailable",
            datasetBindings: "unavailable",
          },
        ];
      }
    });
    return { publications, nextCursor: rows.length > 25 ? String(rows[24]!.publication_id) : null };
  });
}
export function withdrawMovedLinkPublications(
  storage: StorageContext,
  share: { shareId: string; workspaceId: string },
  from: string,
  to: string,
  nowMs = Date.now(),
): void {
  const activeMoved = storage.db
    .prepare(`SELECT p.publication_id
    FROM sync_relay_app_publications p JOIN sync_relay_blobs b
      ON b.workspace_id=p.workspace_id AND b.sha256=p.manifest_sha256
    WHERE p.workspace_id=? AND p.share_id=? AND p.audience='link' AND p.active=1
      AND (json_extract(CAST(b.content AS TEXT),'$.appRoot')=?3
        OR substr(json_extract(CAST(b.content AS TEXT),'$.appRoot'),1,length(?3)+1)=?3||'/')`)
    .all(share.workspaceId, share.shareId, from);
  storage.db
    .prepare(`WITH roots AS MATERIALIZED (
    SELECT p.publication_id, CASE WHEN p.active=1
      THEN json_extract(CAST(b.content AS TEXT),'$.appRoot') ELSE p.moved_to_root END AS root
    FROM sync_relay_app_publications p JOIN sync_relay_blobs b
      ON b.workspace_id=p.workspace_id AND b.sha256=p.manifest_sha256
    WHERE p.workspace_id=? AND p.share_id=? AND p.audience='link'
      AND (p.active=1 OR p.moved_to_root IS NOT NULL)
  )
  UPDATE sync_relay_app_publications AS p
  SET active=0, authority_revision=p.authority_revision+p.active,
      moved_to_root=?3||substr(roots.root,length(?4)+1), successor_publication_id=NULL
  FROM roots WHERE p.publication_id=roots.publication_id
    AND (roots.root=?4 OR substr(roots.root,1,length(?4)+1)=?4||'/')`)
    .run(share.workspaceId, share.shareId, to, from);
  for (const row of activeMoved) {
    recordPublicationEvent(storage, String(row.publication_id), "withdrawn", nowMs);
  }
}

function linkMovedPredecessors(
  storage: StorageContext,
  owner: PublicationOwner,
  root: string,
  publicationId: string,
): void {
  if (!("grantId" in owner)) return;
  storage.db
    .prepare(`UPDATE sync_relay_app_publications SET successor_publication_id=?1
    WHERE workspace_id=? AND share_id=? AND grant_id=? AND grant_generation=?
      AND audience='link' AND active=0 AND moved_to_root=? AND publication_id<>?1`)
    .run(publicationId, owner.workspaceId, owner.shareId, owner.grantId, owner.generation, root);
  forwardPredecessors(storage, owner.workspaceId, publicationId);
}

export function withdrawAppPublication(
  storage: StorageContext,
  input: WithdrawAppPublicationInput,
) {
  return storage.tx(() => {
    const { row, state } = header(
      storage,
      input.publicationId,
      input.workspaceId,
      input.ownerUserId,
    );
    const current = withOperatorTakedown(storage, state);
    const share = "shareId" in current.owner ? storage.getShare(current.owner.shareId) : null;
    if (
      "shareId" in current.owner &&
      (!share ||
        share.workspaceId !== current.owner.workspaceId ||
        share.granterUserId !== input.ownerUserId)
    )
      throw notFound();
    if (
      input.expectedCreatedAtMs !== undefined &&
      current.createdAtMs !== input.expectedCreatedAtMs
    )
      throw relayError("conflict", "Publication authority changed.");
    if (
      row.audience === "owner" &&
      !current.active &&
      current.authorityRevision === input.expectedAuthorityRevision + 1
    )
      return { publication: current, launchHashes: [] };
    if (current.active && current.ownerState === "replaced")
      throw relayError("conflict", "A newer version of this app reached your phones first.");
    if (current.authorityRevision !== input.expectedAuthorityRevision)
      throw relayError("conflict", "Publication authority changed.");
    const pending = pendingSharedPublication(storage, input.publicationId);
    if (pending) {
      if (current.authorityRevision >= Number.MAX_SAFE_INTEGER)
        throw relayError("conflict", "Publication authority is exhausted.");
      if (pending.eventType === "published") {
        // Never activated: retain a cancellation tombstone so authority_revision advances monotonically
        // on identical redeploys while keeping the build out of rollback history and feed file reads.
        storage.db
          .prepare(
            "UPDATE sync_relay_pending_shared_publications SET event_type='cancelled', require_active_bindings_from=NULL WHERE publication_id=?",
          )
          .run(input.publicationId);
      } else {
        storage.db
          .prepare("DELETE FROM sync_relay_pending_shared_publications WHERE publication_id=?")
          .run(input.publicationId);
      }
      storage.db
        .prepare(
          "UPDATE sync_relay_app_publications SET authority_revision=authority_revision+1 WHERE publication_id=?",
        )
        .run(input.publicationId);
      return {
        publication: {
          ...current,
          active: false,
          authorityRevision: current.authorityRevision + 1,
        },
        launchHashes: [],
      };
    }
    if (!current.active) return { publication: current, launchHashes: [] };
    if (current.authorityRevision >= Number.MAX_SAFE_INTEGER)
      throw relayError("conflict", "Publication authority is exhausted.");
    const withdrawn = storage.db
      .prepare(`UPDATE sync_relay_app_publications SET active=0,authority_revision=authority_revision+1
        WHERE active=1 AND workspace_id=?1 AND owner_user_id=?2 AND (publication_id=?3 OR (audience='owner' AND app_root=?4
        AND (created_at_ms,rowid)<(SELECT created_at_ms,rowid FROM sync_relay_app_publications WHERE publication_id=?3)))
        RETURNING publication_id`)
      .all(input.workspaceId, input.ownerUserId, input.publicationId, row.app_root ?? null);
    if (
      row.audience === "owner" &&
      row.app_root &&
      !storage.db
        .prepare(
          `SELECT 1 FROM sync_relay_app_publications WHERE workspace_id=? AND owner_user_id=? AND audience='owner' AND app_root=? AND active=1 AND owner_state IN ('pending','current') LIMIT 1`,
        )
        .get(input.workspaceId, input.ownerUserId, row.app_root)
    )
      withdrawn.push(
        ...storage.db
          .prepare(
            `UPDATE sync_relay_app_publications SET active=0,authority_revision=authority_revision+1 WHERE active=1 AND workspace_id=? AND owner_user_id=? AND audience='owner' AND app_root=? AND owner_state='replaced' RETURNING publication_id`,
          )
          .all(input.workspaceId, input.ownerUserId, row.app_root),
      );
    if (row.audience === "owner" && row.app_root)
      clearUnsentApp(storage, input.workspaceId, String(row.app_root));
    recordPublicationEvent(storage, input.publicationId, "withdrawn", Date.now());
    // Unpublishing ends the links copied from earlier versions, even if this version is shared again.
    if (row.audience !== "owner")
      storage.db
        .prepare(
          "UPDATE sync_relay_app_publications SET successor_publication_id=NULL WHERE workspace_id=? AND successor_publication_id=?",
        )
        .run(input.workspaceId, input.publicationId);
    const launchHashes =
      row.audience === "owner"
        ? withdrawn.flatMap(({ publication_id }) =>
            deletePhoneAppLaunches(storage, {
              userId: input.ownerUserId,
              workspaceId: input.workspaceId,
              publicationId: String(publication_id),
            }),
          )
        : [];
    return {
      publication: { ...current, active: false, authorityRevision: current.authorityRevision + 1 },
      launchHashes,
    };
  });
}

/** The takedown reply lists at most this many copies, so it fits the operator socket's reply limit. */
export const TAKEDOWN_LISTED_COPIES = 50;
export interface AppPublicationTakedownResult extends AppPublicationState {
  /** The owner's other active publications of the same bundle, such as the app on another share link. */
  otherActiveCopies: { publicationIds: string[]; total: number };
}
export function disableAppPublication(
  storage: StorageContext,
  input: DisableAppPublicationInput,
): AppPublicationTakedownResult {
  if (
    !/^[a-f0-9]{64}$/.test(input.publicationId) ||
    typeof input.reason !== "string" ||
    !input.reason.trim() ||
    input.reason.length > 1024 ||
    Buffer.byteLength(input.reason) > 4096 ||
    input.reason.includes("\0")
  )
    throw badRequest("Invalid publication takedown.");
  const now = integer(input.nowMs);
  return storage.tx(() => {
    const row = storage.db
      .prepare(
        "SELECT workspace_id,owner_user_id,manifest_sha256,EXISTS(SELECT 1 FROM sync_relay_member_apps m WHERE m.publication_id=p.publication_id) AS member FROM sync_relay_app_publications p WHERE publication_id=?",
      )
      .get(input.publicationId);
    if (!row) throw notFound();
    const current = withOperatorTakedown(
      storage,
      header(
        storage,
        input.publicationId,
        String(row.workspace_id),
        String(row.owner_user_id),
        row.member === 1,
      ).state,
    );
    // A takedown holds the owner's app publishing, and a retry after a lift holds it again.
    storage.db
      .prepare(
        "INSERT OR IGNORE INTO sync_relay_app_publishing_holds(publication_id,owner_user_id,held_at_ms) VALUES(?,?,?)",
      )
      .run(input.publicationId, String(row.owner_user_id), now);
    const copies = storage.db
      .prepare(`SELECT publication_id FROM sync_relay_app_publications
      WHERE owner_user_id=? AND manifest_sha256=? AND active=1 AND publication_id<>? ORDER BY publication_id`)
      .all(String(row.owner_user_id), String(row.manifest_sha256), input.publicationId)
      .map((copy) => String(copy.publication_id));
    const otherActiveCopies = {
      publicationIds: copies.slice(0, TAKEDOWN_LISTED_COPIES),
      total: copies.length,
    };
    if (current.operatorTakedown) return { ...current, otherActiveCopies };
    if (current.authorityRevision >= Number.MAX_SAFE_INTEGER)
      throw relayError("conflict", "Publication authority is exhausted.");
    const operatorTakedown: AppPublicationTakedown = {
      actor: "operator",
      disabledAtMs: now,
      reason: input.reason.trim(),
    };
    storage.db
      .prepare(
        "INSERT INTO sync_relay_app_publication_takedowns(publication_id,actor,disabled_at_ms,reason) VALUES(?,'operator',?,?)",
      )
      .run(input.publicationId, now, operatorTakedown.reason);
    recordPublicationEvent(storage, input.publicationId, "taken_down", now);
    const takedownPendingState = pendingSharedState(storage, input.publicationId);
    if (takedownPendingState === "published") {
      storage.db
        .prepare(
          "UPDATE sync_relay_pending_shared_publications SET event_type='cancelled', require_active_bindings_from=NULL WHERE publication_id=?",
        )
        .run(input.publicationId);
    } else if (takedownPendingState === "reactivated") {
      storage.db
        .prepare("DELETE FROM sync_relay_pending_shared_publications WHERE publication_id=?")
        .run(input.publicationId);
    }
    storage.db
      .prepare(
        "UPDATE sync_relay_app_publications SET active=0,authority_revision=authority_revision+1 WHERE publication_id=?",
      )
      .run(input.publicationId);
    return {
      ...current,
      active: false,
      authorityRevision: current.authorityRevision + 1,
      operatorTakedown,
      otherActiveCopies,
    };
  });
}

export function assertPublishingNotHeld(storage: StorageContext, ownerUserId: string): void {
  if (
    storage.db
      .prepare("SELECT 1 FROM sync_relay_app_publishing_holds WHERE owner_user_id=?")
      .get(ownerUserId)
  ) {
    throw relayError(
      "conflict",
      "The server operator stopped your account from publishing apps. Contact the server operator.",
    );
  }
}

/** Lifts the hold from the owner of any publication taken down since the last lift. False when no hold matches. */
export function liftAppPublishingHold(storage: StorageContext, publicationId: string): boolean {
  if (!/^[a-f0-9]{64}$/.test(publicationId)) throw badRequest("Invalid publication ID.");
  return storage.tx(
    () =>
      storage.db
        .prepare(`DELETE FROM sync_relay_app_publishing_holds
    WHERE owner_user_id=(SELECT owner_user_id FROM sync_relay_app_publishing_holds WHERE publication_id=?)`)
        .run(publicationId).changes > 0,
  );
}

export function recordApproval(
  storage: StorageContext,
  publicationId: string,
  authorityRevision: number,
  owner: PublicationOwner,
  candidate: AppPublicationCandidate,
  agent?: ApprovalAgent | null,
): AppPublicationApproval {
  const facts: AppPublicationApproval = {
    agent: parseApprovalAgent(agent),
    selector: "shareId" in owner ? JSON.parse(storage.getShare(owner.shareId)!.selectorJson) : null,
    access:
      "grantId" in owner
        ? (storage.getShareGrant(owner.grantId)!.access as AppPublicationApproval["access"])
        : null,
    committedCandidateDigest: sha(JSON.stringify(candidate)),
    sourceRevision: candidate.sourceRevision,
    capabilities: candidate.capabilities,
  };
  const secretBindings =
    candidate.external && appSecretBindings(storage, owner, candidate.external);
  storage.db
    .prepare(
      "INSERT INTO sync_relay_app_publication_approvals(publication_id,authority_revision,facts_json) VALUES(?,?,?)",
    )
    .run(publicationId, authorityRevision, JSON.stringify({ ...facts, secretBindings }));
  return facts;
}

function appSecretSummaries(
  storage: StorageContext,
  owner: PublicationOwner,
  external: NonNullable<AppPublicationCandidate["external"]>,
) {
  return external.map(({ host, secret: { name } }) => {
    const stored = readWorkspaceSecretForExecution(storage, owner.workspaceId, name);
    if (
      !stored ||
      stored.summary.usage !== "http-header" ||
      !stored.summary.allowedHosts.includes(host)
    )
      throw relayError(
        "conflict",
        `Add secret ${name} in Settings > Secrets as a header value allowed for ${host}, then share this app again.`,
      );
    return [name, stored.summary] as const;
  });
}

function appSecretBindings(
  storage: StorageContext,
  owner: PublicationOwner,
  external: NonNullable<AppPublicationCandidate["external"]>,
): Record<string, string> {
  return Object.fromEntries(
    appSecretSummaries(storage, owner, external).map(([name, summary]) => [
      name,
      workspaceSecretApprovalBinding(summary),
    ]),
  );
}

/** The identity of each secret an app's outside calls use, as the owner approved them at this revision. */
export function approvedSecretBindings(
  storage: StorageContext,
  publicationId: string,
  authorityRevision: number,
): Record<string, string> {
  const row = storage.db
    .prepare(
      "SELECT facts_json FROM sync_relay_app_publication_approvals WHERE publication_id=? AND authority_revision=?",
    )
    .get(publicationId, authorityRevision);
  return (row && JSON.parse(String(row.facts_json)).secretBindings) ?? {};
}

function assertMovedSecretBindings(
  storage: StorageContext,
  owner: PublicationOwner,
  candidate: AppPublicationCandidate,
  publicationId: string,
): void {
  if (!("grantId" in owner) || !candidate.external)
    throw badRequest("Invalid previous publication.");
  const previous = storage.db
    .prepare(`SELECT authority_revision FROM sync_relay_app_publications
      WHERE publication_id=? AND workspace_id=? AND owner_user_id=? AND share_id=? AND grant_id=?
        AND grant_generation=? AND active=0 AND moved_to_root=?`)
    .get(
      publicationId,
      owner.workspaceId,
      owner.ownerUserId,
      owner.shareId,
      owner.grantId,
      owner.generation,
      candidate.appRoot,
    );
  if (!previous) throw relayError("conflict", "The previous app publication changed.");
  const approved = approvedSecretBindings(
    storage,
    publicationId,
    Number(previous.authority_revision) - 1,
  );
  const currentEntries = appSecretSummaries(storage, owner, candidate.external);
  const uniqueNames = new Set(currentEntries.map(([name]) => name));
  if (
    Object.keys(approved).length !== uniqueNames.size ||
    currentEntries.some(([name, summary]) => !secretApprovalBindingMatches(approved[name], summary))
  )
    throw relayError("conflict", "The app's secrets changed. Approve it again to update its link.");
}

export function reactivateAppPublication(
  storage: StorageContext,
  input: ReactivateAppPublicationInput,
): AppPublicationState {
  return storage.tx(() => {
    const current = withOperatorTakedown(
      storage,
      header(storage, input.publicationId, input.workspaceId, input.ownerUserId).state,
    );
    if (current.operatorTakedown)
      throw relayError(
        "conflict",
        "The server operator disabled this publication. Contact the server operator.",
      );
    if (
      publicationAudience(current.owner) === "owner" ||
      storage.db
        .prepare("SELECT 1 FROM sync_relay_canvas_apps WHERE publication_id=?")
        .get(input.publicationId)
    )
      throw notFound();
    const existingPendingState = pendingSharedState(storage, input.publicationId);
    if (existingPendingState === "published" || existingPendingState === "cancelled")
      throw notFound();
    const existingPending = pendingSharedPublication(storage, input.publicationId);
    if (current.authorityRevision !== input.expectedAuthorityRevision)
      throw relayError("conflict", "Publication authority changed.");
    const candidate = stored(storage, input).candidate;
    authority(storage, current.owner, candidate);
    const datasetIds = candidate.capabilities.flatMap((cap) =>
      cap.kind === "dataset" ? [cap.datasetId] : [],
    );
    if (input.requireActiveBindingsFrom)
      assertActiveDatasetBindings(
        storage,
        current.owner.workspaceId,
        datasetIds,
        input.requireActiveBindingsFrom,
      );
    // A caller-observed live version mismatch refuses atomically: another device or agent reactivated
    // or replaced the link between the client's listing and this call.
    if (input.expectedCurrentPublicationId !== undefined) {
      const live = liveSharedVersions(storage, current.owner, candidate.appRoot)[0];
      if ((live?.publicationId ?? null) !== input.expectedCurrentPublicationId)
        throw relayError("conflict", "Another device or agent changed this app's live version.");
    }
    if (input.movedFromPublicationId)
      assertMovedSecretBindings(storage, current.owner, candidate, input.movedFromPublicationId);
    validateBuildIdentity(candidate);
    if (publicationIdOf(current.owner, sha(JSON.stringify(candidate))) !== current.publicationId)
      throw badRequest("Publication identity mismatch.");
    for (const file of candidate.files) {
      const bytes = storage.getBlob(current.owner.workspaceId, file.sha256);
      if (!bytes || bytes.byteLength !== file.byteLength || sha(bytes) !== file.sha256)
        throw badRequest("Publication bundle is unavailable.");
    }
    if (current.active) return current;
    assertPublishingNotHeld(storage, current.owner.ownerUserId);
    if (current.authorityRevision >= Number.MAX_SAFE_INTEGER)
      throw relayError("conflict", "Publication authority is exhausted.");
    // A restored version is the newest, so it replaces the live one once its Collections are bound.
    const newest = liveSharedVersions(storage, current.owner, candidate.appRoot)[0];
    assertPublicationRoom(storage, current.owner.ownerUserId, !newest);
    const createdAtMs = Math.max(integer(input.nowMs), (newest?.createdAtMs ?? -1) + 1);
    const pendingReactivation =
      datasetIds.length > 0 && input.requireActiveBindingsFrom !== undefined;
    if (pendingReactivation) {
      // Keep moved_to_root, successor_publication_id, and created_at_ms intact until atomic activation commits.
      storage.db
        .prepare(
          "UPDATE sync_relay_app_publications SET authority_revision=authority_revision+1 WHERE publication_id=?",
        )
        .run(input.publicationId);
      storage.db
        .prepare(
          `INSERT INTO sync_relay_pending_shared_publications(publication_id,event_type,require_active_bindings_from)
          VALUES(?,'reactivated',?)
          ON CONFLICT(publication_id) DO UPDATE SET event_type='reactivated', require_active_bindings_from=excluded.require_active_bindings_from`,
        )
        .run(input.publicationId, input.requireActiveBindingsFrom!);
      const approvalProvenance = recordApproval(
        storage,
        input.publicationId,
        current.authorityRevision + 1,
        current.owner,
        candidate,
        input.agent,
      );
      return {
        ...current,
        active: false,
        pendingActivation: true,
        authorityRevision: current.authorityRevision + 1,
        approvalProvenance,
      };
    }
    if (existingPending)
      storage.db
        .prepare("DELETE FROM sync_relay_pending_shared_publications WHERE publication_id=?")
        .run(input.publicationId);
    storage.db
      .prepare(
        "UPDATE sync_relay_app_publications SET active=1,authority_revision=authority_revision+1,moved_to_root=NULL,successor_publication_id=NULL,created_at_ms=? WHERE publication_id=?",
      )
      .run(createdAtMs, input.publicationId);
    recordPublicationEvent(storage, input.publicationId, "reactivated", integer(input.nowMs));
    linkMovedPredecessors(storage, current.owner, candidate.appRoot, input.publicationId);
    if (!candidate.capabilities.length) activateSharedPublication(storage, input.publicationId);
    const approvalProvenance = recordApproval(
      storage,
      input.publicationId,
      current.authorityRevision + 1,
      current.owner,
      candidate,
      input.agent,
    );
    return {
      ...current,
      active: true,
      authorityRevision: current.authorityRevision + 1,
      createdAtMs,
      approvalProvenance,
    };
  });
}

function currentLinkPublicationPrincipal(
  storage: StorageContext,
  input: Omit<LinkAppPublicationInput, "publicationId">,
) {
  const enrollment = readLinkEnrollment(storage, input, input.nowMs);
  if (!enrollment || enrollment.principal?.blockedAtMs != null) throw notFound();
  const session = storage.findLinkSessionByCapabilityHash(input.capabilityHash);
  if (
    !session ||
    session.capabilityHash !== input.capabilityHash ||
    !Number.isSafeInteger(input.nowMs) ||
    input.nowMs < 0
  )
    throw notFound();
  const authorized = authorizeLinkSession(storage, session, input.nowMs, input.publicEditRelease);
  // A Group link's grant carries chat access, and no app is published to a Group.
  if (!authorized || !isShareAccessValue(authorized.grant.access)) throw notFound();
  return { enrollment, session, authorized };
}

function currentLinkAppPublication(
  storage: StorageContext,
  input: LinkAppPublicationInput & { followMove?: boolean },
  verified?: { candidate: AppPublicationCandidate; manifestHash: string },
  principal?: ReturnType<typeof currentLinkPublicationPrincipal>,
) {
  const { enrollment, session, authorized } =
    principal ?? currentLinkPublicationPrincipal(storage, input);
  const { share, grant } = authorized;
  const moved =
    input.followMove && input.expectedAuthorityRevision === undefined
      ? storage.db
          .prepare(`SELECT successor_publication_id FROM sync_relay_app_publications p
        WHERE publication_id=? AND share_id=? AND grant_id=? AND grant_generation=? AND active=0
          AND NOT EXISTS (SELECT 1 FROM sync_relay_app_publication_takedowns t WHERE t.publication_id=p.publication_id)`)
          .get(input.publicationId, share.shareId, grant.grantId, grant.generation)
      : undefined;
  const successor = moved?.successor_publication_id;
  const lookup = {
    workspaceId: authorized.share.workspaceId,
    ownerUserId: authorized.share.granterUserId,
    publicationId: typeof successor === "string" ? successor : input.publicationId,
    limits: input.limits,
  };
  const { state: publication, row } = header(
    storage,
    lookup.publicationId,
    lookup.workspaceId,
    lookup.ownerUserId,
  );
  if (
    !publication.active ||
    !("grantId" in publication.owner) ||
    publication.owner.shareId !== authorized.share.shareId ||
    publication.owner.grantId !== authorized.grant.grantId ||
    publication.owner.generation !== authorized.grant.generation ||
    !Number.isSafeInteger(publication.authorityRevision) ||
    publication.authorityRevision < 1 ||
    (input.expectedAuthorityRevision !== undefined &&
      input.expectedAuthorityRevision !== publication.authorityRevision)
  )
    throw notFound();
  let candidate: AppPublicationCandidate;
  if (verified) {
    if (row.manifest_sha256 !== verified.manifestHash) throw notFound();
    candidate = verified.candidate;
  } else {
    try {
      candidate = stored(storage, lookup).candidate;
    } catch (error) {
      if (error instanceof PublicationManifestUnavailable) throw notFound();
      throw error;
    }
  }
  authority(storage, publication.owner, candidate);
  const manifestHash = verified?.manifestHash ?? sha(JSON.stringify(candidate));
  if (publicationIdOf(publication.owner, manifestHash) !== publication.publicationId)
    throw notFound();
  const result: LinkAppPublicationAuthority = {
    descriptor: {
      publicationId: publication.publicationId,
      authorityRevision: publication.authorityRevision,
      files: candidate.files,
      ...(candidate.signIn ? { signIn: true } : {}),
    },
    workspaceId: authorized.share.workspaceId,
    datasetIds: candidate.capabilities.flatMap((value) =>
      value.kind === "dataset" ? [value.datasetId] : [],
    ),
    shareId: authorized.share.shareId,
    grantId: session.grantId,
    generation: session.generation,
    sessionId: session.sessionId,
    principalId: enrollment.principal?.principalId ?? null,
    expiresAtMs: session.expiresAtMs,
  };
  return { result, workspaceId: authorized.share.workspaceId, candidate, manifestHash, enrollment };
}

export interface ListLinkAppPublicationsInput extends Omit<
  LinkAppPublicationInput,
  "publicationId" | "expectedAuthorityRevision"
> {
  cursor?: string;
}
export function listLinkAppPublications(
  storage: StorageContext,
  input: ListLinkAppPublicationsInput,
) {
  return storage.readTx(() => {
    const principal = currentLinkPublicationPrincipal(storage, input);
    const { session, authorized } = principal;
    const pinned: { publicationId: string; authorityRevision: number; manifestHash: string }[] = [];
    const rows = storage.db
      .prepare(`SELECT publication_id FROM sync_relay_app_publications
      WHERE workspace_id=? AND grant_id=? AND grant_generation=? AND active=1 AND publication_id>?
      ORDER BY publication_id LIMIT 26`)
      .all(authorized.share.workspaceId, session.grantId, session.generation, input.cursor ?? "");
    const publications = rows.slice(0, 25).flatMap((row) => {
      try {
        const { candidate, result, manifestHash } = currentLinkAppPublication(
          storage,
          { ...input, publicationId: String(row.publication_id) },
          undefined,
          principal,
        );
        const name =
          (candidate.appRoot.split("/").at(-1) ?? "App")
            .replace(/[\u0000-\u001f\u007f]/g, "")
            .slice(0, 128) || "App";
        pinned.push({
          publicationId: result.descriptor.publicationId,
          authorityRevision: result.descriptor.authorityRevision,
          manifestHash,
        });
        return [{ publicationId: result.descriptor.publicationId, name }];
      } catch (error) {
        if (error instanceof RelayError && error.code === "not_found") return [];
        throw error;
      }
    });
    const page = {
      publications,
      nextCursor: rows.length > 25 ? String(rows[24]!.publication_id) : null,
    };
    const capturedInput = { ...input, limits: { ...input.limits } };
    const assertCurrent = (nowMs: number) =>
      storage.readTx(() => {
        const current = currentLinkPublicationPrincipal(storage, { ...capturedInput, nowMs });
        if (
          current.authorized.share.workspaceId !== authorized.share.workspaceId ||
          current.authorized.share.granterUserId !== authorized.share.granterUserId ||
          current.authorized.share.shareId !== authorized.share.shareId ||
          current.authorized.share.selectorJson !== authorized.share.selectorJson ||
          current.authorized.grant.access !== authorized.grant.access ||
          current.session.grantId !== session.grantId ||
          current.session.generation !== session.generation
        )
          throw notFound();
        for (const publication of pinned) {
          const { state, row } = header(
            storage,
            publication.publicationId,
            authorized.share.workspaceId,
            authorized.share.granterUserId,
          );
          if (
            !state.active ||
            state.authorityRevision !== publication.authorityRevision ||
            !("grantId" in state.owner) ||
            state.owner.shareId !== authorized.share.shareId ||
            state.owner.grantId !== session.grantId ||
            state.owner.generation !== session.generation ||
            row.manifest_sha256 !== publication.manifestHash
          )
            throw notFound();
        }
      });
    return { page, assertCurrent };
  });
}

/** Call within the caller's read or write transaction. */
export function requireLinkAppPublication(
  storage: StorageContext,
  input: LinkAppPublicationInput,
  verified?: { candidate: AppPublicationCandidate; manifestHash: string },
) {
  return currentLinkAppPublication(storage, input, verified);
}

/** Retain only verified immutable content; every invocation still rechecks current authority. */
export function createLinkAppPublicationGuard(
  storage: StorageContext,
  input: LinkAppPublicationInput,
): (nowMs: number) => void {
  const capturedInput = { ...input, limits: { ...input.limits } };
  const captured = storage.readTx(() => currentLinkAppPublication(storage, capturedInput));
  const pinned = {
    ...capturedInput,
    expectedAuthorityRevision: captured.result.descriptor.authorityRevision,
  };
  return (nowMs) =>
    storage.readTx(() => {
      currentLinkAppPublication(storage, { ...pinned, nowMs }, captured);
    });
}

/** Shared by launch admission and protected reads; all standing comes from current server state. */
export function authorizeLinkAppPublication(
  storage: StorageContext,
  input: LinkAppPublicationInput,
): LinkAppPublicationAuthority {
  return storage.readTx(
    () => currentLinkAppPublication(storage, { ...input, followMove: true }).result,
  );
}

export function readLinkAppPublicationBlob(
  storage: StorageContext,
  input: LinkAppPublicationInput & {
    sha256: string;
    expectedAuthorityRevision: number;
  },
) {
  return storage.readTx(() => {
    const { result, workspaceId } = requireLinkAppPublication(storage, input);
    const file = result.descriptor.files.find((file) => file.sha256 === input.sha256);
    if (!file) throw notFound();
    const bytes = storage.getBlob(workspaceId, file.sha256);
    if (!bytes || bytes.byteLength !== file.byteLength || sha(bytes) !== file.sha256)
      throw notFound();
    return { ...result, file, bytes };
  });
}
