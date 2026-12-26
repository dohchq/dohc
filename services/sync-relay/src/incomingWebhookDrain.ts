import { SHARED_COLLECTION_DEFINITION } from "@dohc/security-contract/share-selector";
import { randomUUID } from "node:crypto";
import { derivedRecordId } from "@dohc/automation-executor/record-ids";
import {
  INBOX_COLLECTION_PATH,
  INBOX_COLLECTION_YAML,
  INBOX_SCHEMA_PATH,
} from "@dohc/workspace-contracts/inbox";
import {
  formatIncomingWebhookRecord,
  parseIncomingWebhookContentType,
} from "@dohc/workspace-contracts/incoming-webhooks";
import { cutText } from "@dohc/workspace-contracts/names";
import {
  AUTOMATION_SERVER_INSTALL_ID,
  INCOMING_WEBHOOK_PAUSED_NOTICE_PREFIX,
  NOTICE_BODY_MAX_CHARS,
  NOTICE_TITLE_MAX_CHARS,
} from "@dohc/workspace-contracts/relay";
import type { DatasetWebhookOutcome } from "./datasetWebhooks";
import type { SyncRelayStorage } from "./storage";
import type {
  ClaimedIncomingWebhookDelivery,
  IncomingWebhookAuthorityFailure,
  IncomingWebhookLease,
} from "./storage/incomingWebhooks";

export interface IncomingWebhookDrainAdapter {
  getActiveVersion(input: { workspaceId: string }): Promise<{ id: string } | null>;
  readTextFile(input: {
    workspaceId: string;
    versionId: string;
    path: string;
  }): Promise<{ objectId: string; text: string | null } | null>;
  writeTextFile(input: {
    workspaceId: string;
    versionId: string;
    path: string;
    text: string;
    publish?: boolean;
    createOnly?: boolean;
    requestId?: string;
    metadata: { origin: "api"; summary: string };
    author?: {
      kind: "automation";
      automationId: string;
      onBehalfOf?: string;
      depth: number;
    };
  }): Promise<unknown>;
  listTextFilePage(input: {
    workspaceId: string;
    versionId: string;
    under: string;
    limit: number;
  }): Promise<{ files: readonly { path: string }[] }>;
  getCollectionRecord(input: {
    collectionPath: string;
    recordId: string;
    historyLimit: number;
  }): Promise<{ record: { path: string } }>;
}

export interface IncomingWebhookDrainContext {
  readonly storage: SyncRelayStorage;
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly installId?: string;
  readonly leaseId?: string;
  readonly adapter: IncomingWebhookDrainAdapter;
  readonly currentGeneration: () => number | null;
  readonly nowMs: () => number;
  readonly hold: () => (() => void) | null;
  readonly sync?: () => Promise<void>;
  readonly isRecordPublished?: (recordPath: string) => boolean;
  readonly onWritten: () => void;
  readonly onError: (context: string, error: unknown) => void;
  /** Runs a Dataset webhook's action. Without it, Dataset deliveries wait. */
  readonly deliverDataset?: (
    claimed: ClaimedIncomingWebhookDelivery,
    lease: IncomingWebhookLease,
  ) => Promise<DatasetWebhookOutcome>;
}

export interface IncomingWebhookDrainResult {
  readonly settled: number;
  readonly progressed: boolean;
}

const SHARE_PAUSE_REASON =
  "Paused because this Collection or a parent folder was shared. Incoming webhooks deliver only to private Collections.";

const OWN_INCOMING_FOLDER_NOTICE = `You already have a folder named ${INBOX_COLLECTION_PATH}, so dohc left it alone. What this webhook received was not saved. Rename the folder, resume the webhook in Settings > Automations, then send it again.`;

/** What the owner reads when a webhook's Collection is no longer the one it was made for. */
function collectionPauseNotice(collectionPath: string, cause: "gone" | "replaced"): string {
  const name = cutText(sanitizeNoticeText(collectionPath.split("/").at(-1) ?? collectionPath), 80);
  return cause === "gone"
    ? `The Collection "${name}" was deleted, renamed or moved, so this webhook stopped. What this webhook received was not saved. Move the Collection back and resume the webhook in Settings > Automations, or create a new webhook for it and give the sender its new address. Then send it again.`
    : `The Collection "${name}" was replaced by a different one, so this webhook stopped. What this webhook received was not saved. Move the original back and resume the webhook in Settings > Automations, or create a new webhook for the new one and give the sender its new address. Then send it again.`;
}

function sanitizeNoticeText(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f]+/gu, " ").trim();
}

/** Tells a workspace's owner about one of its webhooks. A Notice that fails to post never stops the work that sent it. */
export function postIncomingWebhookNotice(
  storage: SyncRelayStorage,
  input: {
    noticeId: string;
    ownerUserId: string;
    workspaceId: string;
    title: string;
    body: string;
    path: string;
    nowMs: number;
  },
): void {
  try {
    storage.postNotice({
      noticeId: input.noticeId,
      recipientUserId: input.ownerUserId,
      reach: { workspaceId: input.workspaceId },
      kind: "automation-failed",
      title: cutText(sanitizeNoticeText(input.title), NOTICE_TITLE_MAX_CHARS),
      body: cutText(input.body, NOTICE_BODY_MAX_CHARS),
      target: { path: input.path },
      originInstallId: "sync-relay",
      senderUserId: input.ownerUserId,
      senderLabel: "dohc server",
      nowMs: input.nowMs,
    });
  } catch {
    // Notice persistence errors must never disrupt the work that posts it.
  }
}

function parseStoredHeaders(headersJson: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(headersJson);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string") out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

export async function drainIncomingWebhooksForWorkspace(
  context: IncomingWebhookDrainContext,
): Promise<IncomingWebhookDrainResult> {
  const installId = context.installId ?? AUTOMATION_SERVER_INSTALL_ID;
  const leaseId = context.leaseId ?? randomUUID();
  let settledCount = 0;
  let progressed = false;

  const handleAuthorityFailure = (
    claimed: {
      readonly webhookId: string;
      readonly deliveryId: string;
      readonly acceptedGeneration: number;
      readonly acceptedLeaseId: string;
    },
    reason: IncomingWebhookAuthorityFailure,
  ): "stop" | "continue" => {
    if (reason === "fenced") return "stop";
    progressed = true;
    if (reason === "delivery-changed") return "continue";
    const pauseReason = reason === "shared" ? SHARE_PAUSE_REASON : "Webhook is paused.";
    context.storage.incomingWebhooks.settleDelivery({
      workspaceId: context.workspaceId,
      webhookId: claimed.webhookId,
      deliveryId: claimed.deliveryId,
      installId,
      generation: claimed.acceptedGeneration,
      leaseId: claimed.acceptedLeaseId,
      state: "paused",
      error: pauseReason,
      ...(reason === "shared" ? { pauseWebhookReason: pauseReason } : {}),
      nowMs: context.nowMs(),
    });
    return "continue";
  };

  const notice = (
    claimed: ClaimedIncomingWebhookDelivery,
    why: string,
    nowMs: number,
    kind: "paused" | "refused" | "failed" = "failed",
  ) =>
    postIncomingWebhookNotice(context.storage, {
      // Anyone with the address can send a body the action refuses, so refusals share one Notice a day.
      noticeId:
        kind === "refused"
          ? `incoming-webhook-refused:${claimed.webhookId}:${new Date(nowMs).toISOString().slice(0, 10)}`
          : kind === "paused"
            ? `${INCOMING_WEBHOOK_PAUSED_NOTICE_PREFIX}${claimed.deliveryId}`
            : `incoming-webhook-failed:${claimed.deliveryId}`,
      ownerUserId: context.ownerUserId,
      workspaceId: context.workspaceId,
      title: `Incoming webhook "${sanitizeNoticeText(claimed.webhookName) || "Webhook"}" ${kind === "paused" ? "paused" : "failed to deliver"}`,
      body:
        kind === "paused"
          ? why
          : `Delivery ${claimed.deliveryId} ${why} Resend from the source or inspect this webhook in Settings.`,
      path: claimed.collectionPath,
      nowMs,
    });

  for (;;) {
    const generation = context.currentGeneration();
    if (generation === null) return { settled: settledCount, progressed };

    const claimed = context.storage.incomingWebhooks.claimNextDelivery({
      workspaceId: context.workspaceId,
      ownerUserId: context.ownerUserId,
      installId,
      generation,
      leaseId,
      nowMs: context.nowMs(),
    });
    if (claimed === null) return { settled: settledCount, progressed };

    const releaseHold = context.hold();
    if (releaseHold === null) {
      context.storage.incomingWebhooks.releaseAcceptedDelivery({
        workspaceId: context.workspaceId,
        deliveryId: claimed.deliveryId,
        installId,
        generation: claimed.acceptedGeneration,
        leaseId: claimed.acceptedLeaseId,
        nowMs: context.nowMs(),
      });
      return { settled: settledCount, progressed };
    }
    try {
      if (claimed.dataset) {
        const lease = {
          workspaceId: context.workspaceId,
          webhookId: claimed.webhookId,
          deliveryId: claimed.deliveryId,
          installId,
          generation: claimed.acceptedGeneration,
          leaseId: claimed.acceptedLeaseId,
        };
        if (!context.deliverDataset) {
          context.storage.incomingWebhooks.releaseAcceptedDelivery({
            ...lease,
            nowMs: context.nowMs(),
          });
          return { settled: settledCount, progressed };
        }
        const outcome = await context.deliverDataset(claimed, lease);
        if ("stop" in outcome) {
          if (handleAuthorityFailure(claimed, outcome.stop) === "stop")
            return { settled: settledCount, progressed };
          continue;
        }
        progressed = true;
        if ("settled" in outcome) {
          settledCount += 1;
          context.onWritten();
        } else {
          const now = context.nowMs();
          const paused = "paused" in outcome;
          const error = paused ? outcome.paused : outcome.failed;
          if (
            context.storage.incomingWebhooks.settleDelivery({
              ...lease,
              state: paused ? "paused" : "failed",
              error,
              ...(paused ? { pauseWebhookReason: error } : {}),
              nowMs: now,
            })
          )
            notice(
              claimed,
              paused
                ? error
                : `was refused: ${sanitizeNoticeText(error)} Later refusals today get no Notice.`,
              now,
              paused ? "paused" : "refused",
            );
        }
        continue;
      }
      const version = await context.adapter.getActiveVersion({
        workspaceId: context.workspaceId,
      });
      if (version === null) {
        context.storage.incomingWebhooks.releaseAcceptedDelivery({
          workspaceId: context.workspaceId,
          deliveryId: claimed.deliveryId,
          installId,
          generation: claimed.acceptedGeneration,
          leaseId: claimed.acceptedLeaseId,
          nowMs: context.nowMs(),
        });
        return { settled: settledCount, progressed };
      }

      const authBeforeSchema = context.storage.incomingWebhooks.verifyPublicationAuthority({
        workspaceId: context.workspaceId,
        ownerUserId: context.ownerUserId,
        webhookId: claimed.webhookId,
        deliveryId: claimed.deliveryId,
        installId,
        generation: claimed.acceptedGeneration,
        leaseId: claimed.acceptedLeaseId,
      });
      if (!authBeforeSchema.ok) {
        if (handleAuthorityFailure(claimed, authBeforeSchema.reason) === "stop") {
          return { settled: settledCount, progressed };
        }
        continue;
      }

      const collectionPath = authBeforeSchema.collectionPath;
      const schemaPath = `${collectionPath}/${SHARED_COLLECTION_DEFINITION}`;
      const webhookAuthor = {
        kind: "automation" as const,
        automationId: `webhook:${claimed.webhookId}`,
        onBehalfOf: context.ownerUserId,
        depth: claimed.chainDepth,
      };

      let schemaFile = await context.adapter.readTextFile({
        workspaceId: context.workspaceId,
        versionId: version.id,
        path: schemaPath,
      });
      let boundCollectionId: string | null = null;

      if (schemaFile === null) {
        const createsIncoming =
          collectionPath === INBOX_COLLECTION_PATH && authBeforeSchema.collectionId === null;
        // A person's own folder that happens to share the name stays theirs.
        const ownFolder =
          createsIncoming &&
          (
            await context.adapter.listTextFilePage({
              workspaceId: context.workspaceId,
              versionId: version.id,
              under: INBOX_COLLECTION_PATH,
              limit: 1,
            })
          ).files.length > 0;
        if (createsIncoming && !ownFolder) {
          const authBeforeInbox = context.storage.incomingWebhooks.verifyPublicationAuthority({
            workspaceId: context.workspaceId,
            ownerUserId: context.ownerUserId,
            webhookId: claimed.webhookId,
            deliveryId: claimed.deliveryId,
            installId,
            generation: claimed.acceptedGeneration,
            leaseId: claimed.acceptedLeaseId,
          });
          if (!authBeforeInbox.ok) {
            if (handleAuthorityFailure(claimed, authBeforeInbox.reason) === "stop") {
              return { settled: settledCount, progressed };
            }
            continue;
          }
          try {
            await context.adapter.writeTextFile({
              workspaceId: context.workspaceId,
              versionId: version.id,
              path: INBOX_SCHEMA_PATH,
              text: INBOX_COLLECTION_YAML,
              publish: true,
              createOnly: true,
              requestId: `incoming-webhook-incoming-init:${context.workspaceId}`,
              author: webhookAuthor,
              metadata: {
                origin: "api",
                summary: "Created Incoming collection for incoming webhook",
              },
            });
          } catch {
            // Concurrent Incoming creation — re-read below to confirm.
          }
          schemaFile = await context.adapter.readTextFile({
            workspaceId: context.workspaceId,
            versionId: version.id,
            path: INBOX_SCHEMA_PATH,
          });
          if (schemaFile === null) {
            throw new Error("Could not create Incoming/collection.yaml for incoming webhook.");
          }
          boundCollectionId = schemaFile.objectId;
        } else {
          const reason = ownFolder
            ? `Paused because a folder named ${INBOX_COLLECTION_PATH} already exists and is not a Collection. Rename it, then resume this webhook.`
            : "Paused because the target Collection no longer exists.";
          progressed = true;
          const now = context.nowMs();
          const paused = context.storage.incomingWebhooks.settleDelivery({
            workspaceId: context.workspaceId,
            webhookId: claimed.webhookId,
            deliveryId: claimed.deliveryId,
            installId,
            generation: claimed.acceptedGeneration,
            leaseId: claimed.acceptedLeaseId,
            state: "paused",
            error: reason,
            pauseWebhookReason: reason,
            nowMs: now,
          });
          // The pause drops what arrived, so the person hears why and how to get it back.
          if (paused)
            notice(
              claimed,
              ownFolder
                ? OWN_INCOMING_FOLDER_NOTICE
                : collectionPauseNotice(claimed.collectionPath, "gone"),
              now,
              "paused",
            );
          continue;
        }
      } else if (
        authBeforeSchema.collectionId !== null &&
        schemaFile.objectId !== authBeforeSchema.collectionId
      ) {
        const reason = "Paused because the target Collection was replaced or moved.";
        progressed = true;
        const now = context.nowMs();
        if (
          context.storage.incomingWebhooks.settleDelivery({
            workspaceId: context.workspaceId,
            webhookId: claimed.webhookId,
            deliveryId: claimed.deliveryId,
            installId,
            generation: claimed.acceptedGeneration,
            leaseId: claimed.acceptedLeaseId,
            state: "paused",
            error: reason,
            pauseWebhookReason: reason,
            nowMs: now,
          })
        )
          notice(claimed, collectionPauseNotice(claimed.collectionPath, "replaced"), now, "paused");
        continue;
      } else if (authBeforeSchema.collectionId === null) {
        boundCollectionId = schemaFile.objectId;
      }

      const recordId = derivedRecordId(`webhook:${claimed.deliveryId}`);
      const existingRecord = await context.adapter
        .getCollectionRecord({
          collectionPath,
          recordId,
          historyLimit: 0,
        })
        .catch(() => null);

      let recordPath: string;
      if (existingRecord !== null) {
        recordPath = existingRecord.record.path;
      } else {
        const authBeforeWrite = context.storage.incomingWebhooks.verifyPublicationAuthority({
          workspaceId: context.workspaceId,
          ownerUserId: context.ownerUserId,
          webhookId: claimed.webhookId,
          deliveryId: claimed.deliveryId,
          installId,
          generation: claimed.acceptedGeneration,
          leaseId: claimed.acceptedLeaseId,
        });
        if (!authBeforeWrite.ok) {
          if (handleAuthorityFailure(claimed, authBeforeWrite.reason) === "stop") {
            return { settled: settledCount, progressed };
          }
          continue;
        }
        if (context.currentGeneration() !== claimed.acceptedGeneration) {
          return { settled: settledCount, progressed };
        }

        const contentType = parseIncomingWebhookContentType(claimed.contentType) ?? "text/plain";
        const bodyText = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(
          claimed.payloadBytes,
        );
        const formatted = formatIncomingWebhookRecord({
          recordId,
          deliveryId: claimed.deliveryId,
          webhookName: claimed.webhookName,
          contentType,
          headers: parseStoredHeaders(claimed.headersJson),
          bodyText,
          receivedAtMs: claimed.createdAtMs,
        });
        recordPath = `${collectionPath}/${formatted.filename}`;

        try {
          await context.adapter.writeTextFile({
            workspaceId: context.workspaceId,
            versionId: version.id,
            path: recordPath,
            text: formatted.markdown,
            publish: true,
            createOnly: true,
            requestId: `incoming-webhook:${claimed.deliveryId}`,
            author: webhookAuthor,
            metadata: {
              origin: "api",
              summary: `Incoming webhook: ${formatted.title}`,
            },
          });
        } catch (writeError) {
          const createdDuringRace = await context.adapter
            .getCollectionRecord({
              collectionPath,
              recordId,
              historyLimit: 0,
            })
            .catch(() => null);
          if (createdDuringRace === null) {
            throw writeError;
          }
          recordPath = createdDuringRace.record.path;
        }
      }

      // Recheck authority after the async engine write before syncing or settling.
      const authAfterWrite = context.storage.incomingWebhooks.verifyPublicationAuthority({
        workspaceId: context.workspaceId,
        ownerUserId: context.ownerUserId,
        webhookId: claimed.webhookId,
        deliveryId: claimed.deliveryId,
        installId,
        generation: claimed.acceptedGeneration,
        leaseId: claimed.acceptedLeaseId,
      });
      if (!authAfterWrite.ok) {
        if (handleAuthorityFailure(claimed, authAfterWrite.reason) === "stop") {
          return { settled: settledCount, progressed };
        }
        continue;
      }

      // Push the replica's write to the relay log BEFORE marking the delivery settled so a
      // concurrent View share refused at log admission never leaves a false 'settled' status.
      if (context.sync) {
        await context.sync();
        if (context.isRecordPublished && !context.isRecordPublished(recordPath)) {
          const authAfterSync = context.storage.incomingWebhooks.verifyPublicationAuthority({
            workspaceId: context.workspaceId,
            ownerUserId: context.ownerUserId,
            webhookId: claimed.webhookId,
            deliveryId: claimed.deliveryId,
            installId,
            generation: claimed.acceptedGeneration,
            leaseId: claimed.acceptedLeaseId,
          });
          if (!authAfterSync.ok) {
            if (handleAuthorityFailure(claimed, authAfterSync.reason) === "stop") {
              return { settled: settledCount, progressed };
            }
            continue;
          }
          throw new Error("Incoming webhook record was not published to the sync server.");
        }
      }

      if (
        context.storage.incomingWebhooks.settleDelivery({
          workspaceId: context.workspaceId,
          webhookId: claimed.webhookId,
          deliveryId: claimed.deliveryId,
          installId,
          generation: claimed.acceptedGeneration,
          leaseId: claimed.acceptedLeaseId,
          state: "settled",
          recordPath,
          boundCollectionId,
          nowMs: context.nowMs(),
        })
      ) {
        settledCount += 1;
        progressed = true;
        context.onWritten();
      } else {
        progressed = true;
      }
    } catch (error) {
      context.onError(`deliver incoming webhook in workspace "${context.workspaceId}"`, error);
      const now = context.nowMs();
      const rawMessage = error instanceof Error ? error.message : String(error);
      const errorMessage = sanitizeNoticeText(rawMessage) || "Failed to deliver incoming webhook.";
      const attempt = context.storage.incomingWebhooks.recordFailedAttempt({
        workspaceId: context.workspaceId,
        deliveryId: claimed.deliveryId,
        installId,
        generation: claimed.acceptedGeneration,
        leaseId: claimed.acceptedLeaseId,
        error: errorMessage,
        nowMs: now,
      });
      if (attempt.outcome === "failed") {
        notice(claimed, `failed after ${attempt.attemptCount} attempts: ${errorMessage}`, now);
      }
      if (attempt.outcome !== "ignored") {
        progressed = true;
      }
      continue;
    } finally {
      releaseHold();
    }
  }
}
