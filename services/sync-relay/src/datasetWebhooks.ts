import { createHash } from "node:crypto";
import { isAppBackendRuntimeError, type JsonValue } from "@dohc/app-backend-runtime";
import {
  DatasetHostError,
  resolveCompatibleDatasetRevision,
  type createDatasetHost,
  type DatasetAuthority,
} from "@dohc/app-backend-runtime/dataset-host";
import { AppBackendLimitError } from "@dohc/security-contract/app-backend";
import type { DatasetDefinition } from "@dohc/security-contract/dataset";
import type { AppBackendAuth } from "./appBackendAuthority";
import { badRequest, notFound, relayError } from "./errors";
import { namedCollection } from "./storage/collectionFilePresence";
import type { StorageContext } from "./storage/context";
import {
  normalizeIncomingWebhookCollectionPath,
  settleIncomingWebhookDelivery,
  settleIncomingWebhookDeliveryInTx,
  verifyIncomingWebhookPublicationAuthority,
  type ClaimedIncomingWebhookDelivery,
  type IncomingWebhookAuthorityFailure,
  type IncomingWebhookDatasetTarget,
  type IncomingWebhookLease,
} from "./storage/incomingWebhooks";

type Host = ReturnType<typeof createDatasetHost<AppBackendAuth>>;
/** What the drain does with a delivery after it ran, or tried to run, its Dataset action. */
export type DatasetWebhookOutcome =
  | { readonly settled: true }
  | { readonly stop: IncomingWebhookAuthorityFailure }
  | { readonly paused: string }
  | { readonly failed: string };
/** A webhook that runs a Dataset action, as ingress, resume, and the drain know it. */
type DatasetWebhook = {
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly dataset: IncomingWebhookDatasetTarget;
};

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/**
 * Runs a Dataset action for an incoming webhook as a sealed caller: only an object this
 * module froze and holds is the webhook, so copying its fields never copies its authority.
 */
export function createDatasetWebhooks(input: {
  host: Host;
  storage: StorageContext;
  current(): void;
  nowMs(): number;
  fileMissing(workspaceId: string, datasetId: string): boolean;
}) {
  const { host, storage, current } = input;
  type Held = {
    delivery: ClaimedIncomingWebhookDelivery;
    lease: IncomingWebhookLease & { ownerUserId: string };
    signal: AbortSignal;
    stop?: IncomingWebhookAuthorityFailure;
  };
  const callers = new WeakMap<object, Held>();
  /** The Dataset's approved rules, or null when it's gone. */
  function approvedOf(auth: AppBackendAuth, workspaceId: string, datasetId: string) {
    current();
    try {
      return host.approvedRevision(auth, { workspaceId, datasetId });
    } catch (error) {
      if (error instanceof DatasetHostError) return null;
      throw error;
    }
  }
  const archived = (workspaceId: string, datasetId: string) =>
    storage.db
      .prepare(
        "SELECT 1 FROM dohc_dataset_lifecycle WHERE workspace_id=? AND dataset_id=? AND archived=1",
      )
      .get(workspaceId, datasetId) !== undefined;
  const webhookAction = (approved: { definition: DatasetDefinition }, name: string) =>
    approved.definition.operations.find(
      (operation) => operation.name === name && operation.access === "webhook",
    );
  /** Why the webhook can't run its action now, or null. */
  function problem({ workspaceId, ownerUserId, dataset: target }: DatasetWebhook): string | null {
    const owner = { kind: "named" as const, workspaceId, userId: ownerUserId };
    const approved = approvedOf(owner, workspaceId, target.datasetId);
    if (!approved || input.fileMissing(workspaceId, target.datasetId))
      return "Its Collection was deleted.";
    if (archived(workspaceId, target.datasetId))
      return "Its Collection is archived. Restore the Collection, then resume this webhook.";
    const operation = webhookAction(approved, target.action);
    if (!operation) return `Its Collection no longer offers "${target.action}" to webhooks.`;
    try {
      const scope = { workspaceId, datasetId: target.datasetId };
      resolveCompatibleDatasetRevision(storage.db, scope, target, approved);
      if (operation.operationId === target.operationId) return null;
    } catch (error) {
      if (!(error instanceof DatasetHostError)) throw error;
    }
    return "Its Collection's rules changed. Create the webhook again to run the action under the new rules.";
  }
  return {
    problem,
    /** The owner's Dataset in `collectionPath` and its webhook action, bound to the current rules. */
    target(
      auth: AppBackendAuth,
      workspaceId: string,
      collectionPath: string,
      action: string,
    ): IncomingWebhookDatasetTarget {
      current();
      const folder = normalizeIncomingWebhookCollectionPath(collectionPath);
      if (folder === null) throw badRequest("Choose an owned Collection folder in this workspace.");
      const datasetId = namedCollection(storage, workspaceId, `${folder}/dataset.json`);
      const approved = typeof datasetId === "string" && approvedOf(auth, workspaceId, datasetId);
      if (!approved)
        throw relayError("not_found", `"${folder}" isn't a Collection this server hosts.`);
      if (archived(workspaceId, approved.datasetId))
        throw relayError("conflict", "This Collection is archived. Restore it first.");
      const operation = webhookAction(approved, action);
      if (!operation)
        throw badRequest(
          `This Collection has no action "${action}" for webhooks. Set an action's "access" to "webhook" first.`,
        );
      return {
        datasetId: approved.datasetId,
        operationId: operation.operationId,
        action,
        revision: approved.revision,
        revisionSha256: approved.revisionSha256,
      };
    },
    /** The webhook's authority, checked at admission and again inside the commit. */
    resolve(
      auth: object,
      workspaceId: string,
      datasetId: string | undefined,
      access: string,
    ): DatasetAuthority | null {
      const held = callers.get(auth);
      if (!held) return null;
      current();
      held.signal.throwIfAborted();
      const { delivery } = held;
      const target = delivery.dataset!;
      if (
        access !== "data" ||
        delivery.workspaceId !== workspaceId ||
        datasetId !== target.datasetId
      )
        throw notFound();
      const checked = verifyIncomingWebhookPublicationAuthority(storage, held.lease);
      if (!checked.ok) {
        held.stop = checked.reason;
        throw notFound();
      }
      return {
        caller: { kind: "webhook", webhookId: delivery.webhookId },
        chainDepth: delivery.chainDepth,
        principalKey: hash(["dohc-dataset-webhook-v1", workspaceId, delivery.webhookId]),
        authorityToken: hash([delivery.webhookId, target.revisionSha256]),
        operationCeiling: { operationIds: [target.operationId] },
      };
    },
    /** For a webhook caller, settles its delivery inside the commit that runs its action. */
    settle(auth: object): (() => void) | null {
      const held = callers.get(auth);
      if (!held) return null;
      return () => {
        if (
          !settleIncomingWebhookDeliveryInTx(storage, {
            ...held.lease,
            state: "settled",
            keepLease: true,
            nowMs: input.nowMs(),
          })
        ) {
          held.stop = "delivery-changed";
          throw relayError("conflict", "This webhook delivery changed.");
        }
      };
    },
    /** Runs a claimed delivery's action with its JSON body as the input. */
    async deliver(
      delivery: ClaimedIncomingWebhookDelivery,
      lease: IncomingWebhookLease,
      signal: AbortSignal,
    ): Promise<DatasetWebhookOutcome> {
      const target = delivery.dataset!;
      const held: Held = {
        delivery,
        lease: { ...lease, ownerUserId: delivery.ownerUserId },
        signal: AbortSignal.any([storage.unavailable, signal]),
      };
      const unable = (): DatasetWebhookOutcome | null => {
        const checked = verifyIncomingWebhookPublicationAuthority(storage, held.lease);
        if (!checked.ok) return { stop: checked.reason };
        const paused = problem({ ...delivery, dataset: target });
        return paused ? { paused } : null;
      };
      const early = unable();
      if (early) return early;
      let body: JsonValue;
      try {
        body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(delivery.payloadBytes));
      } catch {
        return { failed: "The body isn't JSON." };
      }
      const caller = Object.freeze({
        kind: "named" as const,
        workspaceId: delivery.workspaceId,
        userId: `webhook:${delivery.webhookId}`,
      });
      callers.set(caller, held);
      try {
        const result = await host.invoke(caller, {
          workspaceId: delivery.workspaceId,
          datasetId: target.datasetId,
          revision: target.revision,
          revisionSha256: target.revisionSha256,
          operationId: target.operationId,
          input: body,
          idempotencyKey: `whd:${delivery.deliveryId}`,
          access: { kind: "data" },
          signal: held.signal,
        });
        // A replay commits nothing, so nothing settled the delivery.
        const nowMs = input.nowMs();
        if (
          !result.replayed ||
          settleIncomingWebhookDelivery(storage, { ...lease, state: "settled", nowMs })
        )
          return { settled: true };
        return { stop: "delivery-changed" };
      } catch (error) {
        if (held.stop) return { stop: held.stop };
        // The Collection or the webhook may have changed while the action ran.
        const late = unable();
        if (late) return late;
        // The action refused this body, or the body broke a limit: sending it again changes nothing.
        if (
          isAppBackendRuntimeError(error) ||
          error instanceof AppBackendLimitError ||
          (error instanceof DatasetHostError && error.code !== "conflict")
        )
          return { failed: error.message };
        throw error;
      } finally {
        callers.delete(caller);
      }
    },
  };
}
