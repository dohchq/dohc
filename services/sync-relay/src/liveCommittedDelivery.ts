import type { EngineClient } from "@dohc/workspace-engine-client/daemon";
import {
  parseLiveDocumentKey,
  type LiveDocumentKey,
  type LiveUpdateReceipt,
} from "@dohc/live-session-contract/live-update-admission";
import type { LiveObjectBinding } from "@dohc/live-session-contract/live-object-binding";
import type { SyncRelayStorage, LiveHostConnectionCoordinate } from "./storage";
import {
  createLiveJournalHistoryAuthority,
  type LiveJournalHistoryAuthority,
} from "./storage/liveJournalHistory";
import { LiveCommittedDeliveryStore } from "./storage/liveCommittedDelivery";
import { snapshotHostCoordinate } from "./liveTicketInputs";
import { LiveHostRegistrations, sameLiveHostDocument } from "./liveHostRegistration";
import { settleRegistration, settlementPending, type SettlementOutcome } from "./liveSettlement";
import { asRelayWrite } from "./relayMainThreadTiming";
export { createLiveJournalHistoryAuthority, type LiveJournalHistoryAuthority };

export type CommittedDeliveryOutcome =
  | { kind: "done"; terminalReceipt: LiveUpdateReceipt | null }
  | { kind: "pending"; reason: string };

/** Private configured-host consumer; the caller supplies an authenticated, provisioned connection. */
export class LiveCommittedDelivery {
  readonly #store: LiveCommittedDeliveryStore;
  readonly #active = new Set<string>();
  readonly #registrations: LiveHostRegistrations;
  readonly #connection: {
    readonly client: EngineClient;
    readonly workspace: string;
    readonly host: LiveHostConnectionCoordinate;
    readonly deadlineMs: number;
    readonly nextRequestId: () => number;
  };
  constructor(
    storage: SyncRelayStorage,
    history: LiveJournalHistoryAuthority,
    connection: {
      client: EngineClient;
      workspace: string;
      host: LiveHostConnectionCoordinate;
      deadlineMs: number;
      nextRequestId(): number;
    },
  ) {
    if (
      !Number.isSafeInteger(connection.deadlineMs) ||
      connection.deadlineMs < 1 ||
      connection.deadlineMs > 0xffff_ffff
    ) {
      throw new TypeError("Committed delivery requires an explicit positive request deadline.");
    }
    this.#connection = Object.freeze({
      client: connection.client,
      workspace: connection.workspace,
      host: Object.freeze(snapshotHostCoordinate(connection.host)),
      deadlineMs: connection.deadlineMs,
      nextRequestId: connection.nextRequestId.bind(connection),
    });
    this.#store = storage.createLiveCommittedDeliveryStore(history);
    this.#registrations = new LiveHostRegistrations(this.#connection);
  }
  captureRegistration(binding: LiveObjectBinding) {
    return this.#registrations.capture(binding);
  }
  /** Whether the host acknowledged the document's first state, as the delivery recorded it. It opens no drain. */
  bootstrapApplied(document: LiveDocumentKey): boolean {
    return this.#store.bootstrapApplied({ host: this.#connection.host, document });
  }
  get workspace() {
    return this.#connection.workspace;
  }
  #request() {
    return {
      id: this.#connection.nextRequestId(),
      workspace: this.#connection.workspace,
      deadlineMs: this.#connection.deadlineMs,
    };
  }
  async drain(document: LiveDocumentKey, signal?: AbortSignal): Promise<CommittedDeliveryOutcome> {
    document = parseLiveDocumentKey(document);
    const key = JSON.stringify([
      document.workspaceId,
      document.mainVersionId,
      document.objectId,
      document.lineageClaimId,
    ]);
    if (this.#active.has(key))
      throw new Error("A committed delivery drain already owns this document.");
    this.#active.add(key);
    let drain: ReturnType<LiveCommittedDeliveryStore["open"]> | undefined;
    try {
      signal?.throwIfAborted();
      drain = this.#store.open({ host: this.#connection.host, document });
      let registration = await this.#registrations.ensure(drain.baseline.binding, signal);
      // A materialized settlement released the host's author coverage, and nothing applied since.
      let settledSinceApply = false;
      for (;;) {
        signal?.throwIfAborted();
        const next = this.#store.next(drain);
        if (next.kind === "done") return next;
        const binding =
          next.kind === "bootstrap"
            ? next.baseline.binding
            : next.admitted.metadata.accepted.binding;
        if (!sameLiveHostDocument(registration.binding, binding)) {
          registration = await this.#registrations.ensure(binding, signal);
          signal?.throwIfAborted();
          // Re-read current authority and progress after the registration await.
          continue;
        }
        const request = {
          ...this.#request(),
          registrationId: registration.id,
        };
        const response =
          next.kind === "bootstrap"
            ? await this.#connection.client.sendLiveBootstrap(request, next.baseline, signal)
            : await this.#connection.client.sendLiveApplication(request, next.admitted, signal);
        signal?.throwIfAborted();
        const result = response.result as {
          status?: unknown;
          ack?: unknown;
          reason?: unknown;
        };
        if (result?.status === "pending") {
          if (typeof result.reason !== "string")
            throw new Error("Invalid committed delivery pending result.");
          if (result.reason === "settlement-required" && next.kind !== "bootstrap") {
            // The host's author coverage is full. Settle once through what it
            // applied, then offer the identical event again.
            if (settledSinceApply)
              throw new Error(
                "The host still requires settlement after settling everything it applied.",
              );
            const settled = await settleRegistration(
              this.#connection.client,
              this.#request(),
              registration.id,
              next.predecessor,
              signal,
            );
            signal?.throwIfAborted();
            if (settlementPending(settled)) return settled;
            // Its file write has not landed; the next pass retries after it does.
            if (!settled.materialized)
              return { kind: "pending", reason: "settlement-materialization-pending" };
            settledSinceApply = true;
            continue;
          }
          return { kind: "pending", reason: result.reason };
        }
        if (next.kind === "bootstrap") {
          if (result?.status !== "bootstrapped")
            throw new Error("Invalid durable bootstrap acknowledgement.");
          asRelayWrite("drain-acknowledge", () =>
            this.#store.acknowledgeBootstrap(drain!, result.ack),
          );
        } else {
          if (result?.status !== "applied")
            throw new Error("Invalid durable application acknowledgement.");
          asRelayWrite("drain-acknowledge", () =>
            this.#store.acknowledge(drain!, next.predecessor, result.ack),
          );
        }
        settledSinceApply = false;
      }
    } finally {
      if (drain) this.#store.close(drain);
      this.#active.delete(key);
    }
  }

  async settle(document: LiveDocumentKey, signal?: AbortSignal): Promise<SettlementOutcome> {
    document = parseLiveDocumentKey(document);
    const key = JSON.stringify([
      document.workspaceId,
      document.mainVersionId,
      document.objectId,
      document.lineageClaimId,
    ]);
    if (this.#active.has(key))
      throw new Error("A committed delivery operation already owns this document.");
    this.#active.add(key);
    let drain;
    try {
      signal?.throwIfAborted();
      drain = this.#store.openSettlement({ host: this.#connection.host, document });
      const captured = this.#store.settlement(drain);
      const registration = await this.#registrations.ensure(captured.binding, signal);
      signal?.throwIfAborted();
      this.#store.settlement(drain);
      const response = await settleRegistration(
        this.#connection.client,
        this.#request(),
        registration.id,
        captured.terminalReceipt,
        signal,
      );
      signal?.throwIfAborted();
      this.#store.settlement(drain);
      return response;
    } finally {
      if (drain) this.#store.close(drain);
      this.#active.delete(key);
    }
  }
}
