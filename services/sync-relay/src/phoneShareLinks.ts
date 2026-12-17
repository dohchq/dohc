import { randomUUID } from "node:crypto";
import { isFolderMarkerPath } from "@dohc/security-contract/access-rules";
import { normalizeShareLabel } from "@dohc/security-contract/share-labels";
import type { AccountSession } from "@dohc/workspace-auth/session";
import { validateUserWritePath } from "@dohc/workspace-core";
import { hiddenFile } from "./accountFeed";
import { badRequest, notFound, relayError } from "./errors";
import {
  composePublicLinkUrl,
  hashLinkBearer,
  mintLinkBearer,
  recoverPublicLinkUrl,
  sealLinkBearer,
} from "./linkSecurity";
import { validateShareSelector } from "./shareFilter";
import type { SyncRelayStorage } from "./storage";
import { accountIsFenced } from "./storage/accountDeletion";
import type { StorageContext } from "./storage/context";

export const PHONE_SHARE_FILE_LINK = "shareFileLink";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const MAX_REUSE_SCAN_PAGES = 20;

export interface PhoneShareLinksConfig {
  readonly linkKey: string | Uint8Array;
  readonly shareWebOrigin: string;
  readonly newId?: () => string;
  readonly newShareId?: () => string;
  readonly newGrantId?: () => string;
  readonly newLinkBearer?: () => string;
}

export interface PhoneShareFileLinkResult {
  readonly shareId: string;
  readonly grantId: string;
  readonly access: "view" | "comment";
  readonly path: string;
  readonly reused: boolean;
  readonly url?: string;
  readonly urlUnavailable?: true;
}

function parseShareFileLinkArgs(raw: unknown): {
  path: string;
  access: "view" | "comment";
  subjectName: string | null;
  expectedObjectId?: string;
  operationId?: string;
} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw badRequest("Invalid shareFileLink arguments.");
  const input = raw as Record<string, unknown>;
  const allowed = new Set(["path", "access", "subjectName", "expectedObjectId", "operationId"]);
  if (Object.keys(input).some((key) => !allowed.has(key)))
    throw badRequest("Invalid shareFileLink arguments.");
  if (typeof input.path !== "string" || !input.path.length) throw badRequest("Invalid file path.");
  const checked = validateUserWritePath(input.path);
  if (!checked.ok || hiddenFile(checked.normalized) || isFolderMarkerPath(checked.normalized))
    throw badRequest("Invalid file path.");
  if (input.access !== "view" && input.access !== "comment")
    throw badRequest("Phone share links support only view or comment access.");
  let expectedObjectId: string | undefined;
  if (input.expectedObjectId !== undefined) {
    if (
      typeof input.expectedObjectId !== "string" ||
      !input.expectedObjectId.length ||
      input.expectedObjectId.length > 256
    )
      throw badRequest("Invalid expectedObjectId.");
    expectedObjectId = input.expectedObjectId;
  }
  let operationId: string | undefined;
  if (input.operationId !== undefined) {
    if (typeof input.operationId !== "string" || !UUID.test(input.operationId))
      throw badRequest("Invalid link operation id.");
    operationId = input.operationId;
  }
  const subjectName = normalizeShareLabel(input.subjectName);
  return {
    path: checked.normalized,
    access: input.access,
    subjectName,
    ...(expectedObjectId ? { expectedObjectId } : {}),
    ...(operationId ? { operationId } : {}),
  };
}

/**
 * Owner-only single-file link sharing from a phone session.
 * Narrower than `POST /sync/:workspaceId/shares/links`: strictly one visible current file on `main`,
 * View or Comment access only, no folders, no version-wide selectors, no agent provenance.
 * Reuses an existing active single-file link for the same file and access level when recoverable.
 */
export function runPhoneShareFileLink(
  storage: SyncRelayStorage,
  config: PhoneShareLinksConfig,
  input: {
    caller: AccountSession;
    workspaceId: string;
    args: unknown;
    nowMs: number;
  },
): PhoneShareFileLinkResult {
  const { caller, workspaceId, nowMs } = input;
  if (caller.clientKind !== "phone" || storage.phoneRole(caller.userId, workspaceId) !== "owner")
    throw notFound();
  if (accountIsFenced(storage, caller.userId)) throw notFound();
  const parsed = parseShareFileLinkArgs(input.args);
  if (storage.workspaces.intake(workspaceId) !== null)
    throw relayError("conflict", "An intake has one View link to its app folder.");
  const validation = validateShareSelector({ paths: [parsed.path], versionId: null });
  if (!validation.ok) throw relayError(validation.code, validation.message);
  const selector = validation.selector;
  const selectorJson = JSON.stringify(selector);
  const requestJson = JSON.stringify({
    selector,
    access: parsed.access,
    subjectName: parsed.subjectName,
    agent: null,
  });

  if (parsed.operationId) {
    const receipt = storage.readLinkCreation(workspaceId, parsed.operationId, caller.userId);
    if (receipt) {
      if (receipt.requestJson !== requestJson)
        throw relayError("conflict", "Link operation changed.");
      const grant = storage.getShareGrant(receipt.grantId);
      const url =
        grant?.access === parsed.access
          ? recoverPublicLinkUrl(
              grant,
              storage.getCurrentLinkCredential(receipt.grantId),
              config.linkKey,
              config.shareWebOrigin,
            )
          : null;
      return {
        shareId: receipt.shareId,
        grantId: receipt.grantId,
        access: parsed.access,
        path: parsed.path,
        reused: true,
        ...(url === null ? { urlUnavailable: true as const } : { url }),
      };
    }
  }

  const currentObjectId = storage.objectIdAtPathInVersion({
    workspaceId,
    versionId: "main",
    path: parsed.path,
  });
  if (!currentObjectId) throw notFound();
  if (parsed.expectedObjectId !== undefined && currentObjectId !== parsed.expectedObjectId)
    throw relayError("conflict", "This file changed before it could be shared. Try again.");

  let cursor = undefined;
  for (let pageIndex = 0; pageIndex < MAX_REUSE_SCAN_PAGES; pageIndex++) {
    const page = storage.listLinkGrantsByWorkspace(workspaceId, cursor);
    for (const row of page.links) {
      if (
        row.share.granterUserId === caller.userId &&
        row.share.selectorJson === selectorJson &&
        row.grant.status === "active" &&
        row.grant.access === parsed.access
      ) {
        const url = recoverPublicLinkUrl(
          row.grant,
          storage.getCurrentLinkCredential(row.grant.grantId),
          config.linkKey,
          config.shareWebOrigin,
        );
        if (url !== null) {
          if (parsed.operationId) {
            const ctx = storage as StorageContext;
            ctx.tx(() => {
              ctx.db
                .prepare(
                  "INSERT OR IGNORE INTO sync_relay_link_creations(workspace_id,operation_id,owner_user_id,share_id,grant_id,request_json) VALUES(?,?,?,?,?,?)",
                )
                .run(
                  workspaceId,
                  parsed.operationId!,
                  caller.userId,
                  row.share.shareId,
                  row.grant.grantId,
                  requestJson,
                );
            });
          }
          return {
            shareId: row.share.shareId,
            grantId: row.grant.grantId,
            access: parsed.access,
            path: parsed.path,
            reused: true,
            url,
          };
        }
      }
    }
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }

  const shareId = (config.newShareId ?? randomUUID)();
  const grantId = (config.newGrantId ?? randomUUID)();
  const credentialId = (config.newId ?? randomUUID)();
  const secret = (config.newLinkBearer ?? mintLinkBearer)();
  const created = storage.createFileLinkShare({
    ...(parsed.operationId ? { operation: { operationId: parsed.operationId, requestJson } } : {}),
    share: {
      shareId,
      workspaceId,
      granterUserId: caller.userId,
      selectorJson,
      labels: { subjectName: parsed.subjectName },
      createdAtMs: nowMs,
    },
    grant: {
      grantId,
      shareId,
      principalKind: "link",
      principalUserId: null,
      principalEmail: null,
      access: parsed.access,
      generation: 1,
      status: "active",
      createdAtMs: nowMs,
      revokedAtMs: null,
      parentGrantId: null,
    },
    credential: {
      credentialId,
      secretSealed: sealLinkBearer(secret, config.linkKey, credentialId, grantId),
      grantId,
      secretHash: hashLinkBearer(secret, config.linkKey),
      generation: 1,
      mintedAtMs: nowMs,
      retiredAtMs: null,
    },
    guard: () => {
      if (
        storage.phoneRole(caller.userId, workspaceId) !== "owner" ||
        accountIsFenced(storage, caller.userId)
      )
        throw notFound();
      if (storage.workspaces.intake(workspaceId) !== null)
        throw relayError("conflict", "An intake has one View link to its app folder.");
      if (
        storage.objectIdAtPathInVersion({
          workspaceId,
          versionId: "main",
          path: parsed.path,
        }) !== currentObjectId
      )
        throw relayError("conflict", "This file changed before it could be shared. Try again.");
    },
  });
  if (!created) throw notFound();
  return {
    shareId,
    grantId,
    access: parsed.access,
    path: parsed.path,
    reused: false,
    url: composePublicLinkUrl(config.shareWebOrigin, secret),
  };
}
