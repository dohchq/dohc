import { readBoundedBytes, readBoundedJson } from "@dohc/service-http";
import type { WorkspaceId } from "@dohc/workspace-contracts/engine";
import {
  decodeRelayWorkspaceBootstrap,
  RelayClaimRefusedError,
  RelayConflictError,
  RelayKeyEnvelopeMissingError,
  RelayUnreachableError,
  RelayWorkspaceUnavailableError,
  type RelayWorkspaceBootstrapResult,
  type SyncRelayConnection,
} from "@dohc/workspace-contracts/relay";
import { relayRequest } from "./relayRequest";
import { RELAY_FETCH_TIMEOUT_MS } from "./sharedChannels";
import { NOT_ON_SERVER } from "./syncFailureWords";

const MAX_KEY_ENVELOPE_BYTES = 16 * 1024;

export async function probeRelayWorkspace(input: {
  workspaceId: WorkspaceId;
  relay: SyncRelayConnection;
  signal?: AbortSignal;
}): Promise<RelayWorkspaceBootstrapResult> {
  const response = await relayRequest({
    relay: input.relay,
    path: `/sync/${encodeURIComponent(input.workspaceId)}/bootstrap`,
    init: { signal: input.signal ?? null },
    errors: {
      404: () => new RelayWorkspaceUnavailableError(),
      409: () => new RelayConflictError(),
    },
    label: "Relay request",
  });
  return decodeRelayWorkspaceBootstrap((await response.json()) as unknown);
}

/**
 * Before claiming a workspace that synced before. A claim creates one the
 * server doesn't have, which would start an empty copy: this computer sends
 * only the changes made on it, and work from other devices stays missing while
 * sync looks finished. The probe must stop at the signal it gets, because
 * stopping sync waits for it.
 */
export async function assertServerKeepsWorkspace(
  probe: (signal: AbortSignal) => Promise<unknown>,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<void> {
  const deadline = AbortSignal.timeout(options.timeoutMs ?? RELAY_FETCH_TIMEOUT_MS);
  try {
    await probe(options.signal ? AbortSignal.any([options.signal, deadline]) : deadline);
  } catch (error) {
    if (options.signal?.aborted) throw error;
    if (error instanceof RelayWorkspaceUnavailableError)
      throw new RelayClaimRefusedError(
        `Sync stopped. ${NOT_ON_SERVER} Your work is still on this computer.`,
      );
    // A fetch that never reached the server rejects with a TypeError.
    if (deadline.aborted || error instanceof TypeError) throw new RelayUnreachableError();
    throw error;
  }
}

/** Reads a workspace's wrapped key envelope before join creates local files; null only on `key_envelope_not_found`. */
export async function fetchRelayKeyEnvelope(input: {
  workspaceId: WorkspaceId;
  relay: SyncRelayConnection;
  signal?: AbortSignal;
}): Promise<string | null> {
  const signal = input.signal ?? new AbortController().signal;
  try {
    const response = await relayRequest({
      relay: input.relay,
      path: `/sync/${encodeURIComponent(input.workspaceId)}/keys`,
      init: { signal: input.signal ?? null },
      errors: {
        404: async (res) => {
          const body = (await readBoundedJson(res, MAX_KEY_ENVELOPE_BYTES, signal).catch(
            () => null,
          )) as { code?: unknown } | null;
          return body?.code === "key_envelope_not_found"
            ? new RelayKeyEnvelopeMissingError()
            : new RelayWorkspaceUnavailableError();
        },
      },
      label: "Relay key envelope request",
    });
    return Buffer.from(await readBoundedBytes(response, MAX_KEY_ENVELOPE_BYTES, signal)).toString(
      "utf8",
    );
  } catch (error) {
    if (error instanceof RelayKeyEnvelopeMissingError) return null;
    throw error;
  }
}
