import { readBoundedBytes, readBoundedJson } from "@dohc/service-http";
import type { WorkspaceId } from "@dohc/workspace-contracts/engine";
import {
  decodeRelayWorkspaceBootstrap,
  RelayConflictError,
  RelayKeyEnvelopeMissingError,
  RelayUnreachableError,
  RelayWorkspaceUnavailableError,
  type RelayWorkspaceBootstrapResult,
  type SyncRelayConnection,
} from "@dohc/workspace-contracts/relay";
import { relayRequest } from "./relayRequest";
import { carryRetryAfter } from "./retryAfter";
import { RELAY_FETCH_TIMEOUT_MS } from "./sharedChannels";

const MAX_KEY_ENVELOPE_BYTES = 16 * 1024;

async function refusalCode(response: Response, signal: AbortSignal): Promise<unknown> {
  const body = (await readBoundedJson(response, MAX_KEY_ENVELOPE_BYTES, signal).catch(
    () => null,
  )) as { code?: unknown } | null;
  return body?.code;
}

/**
 * What a 502, 503 or 504 means to a request that waits for the relay. The relay names its own refusals with a code.
 * Without one, a gateway answered for a relay that is `away`.
 */
export const gatewayErrors = (label: string, signal: AbortSignal) =>
  Object.fromEntries(
    [502, 503, 504].map((status) => [
      status,
      async (response: Response) =>
        Object.assign(new Error(`${label} failed (${status})`), {
          status,
          away: typeof (await refusalCode(response, signal)) !== "string",
        }),
    ]),
  );

/** Whether nothing answered a request to the relay, or nothing in time, or a gateway answered for it. */
export const relayIsAway = (error: unknown) =>
  // A fetch that never reached the server rejects with a TypeError.
  error instanceof TypeError ||
  (error instanceof Error &&
    (error.name === "TimeoutError" || ("away" in error && error.away === true)));

export async function probeRelayWorkspace(input: {
  workspaceId: WorkspaceId;
  relay: SyncRelayConnection;
  signal?: AbortSignal;
}): Promise<RelayWorkspaceBootstrapResult> {
  const signal = input.signal ?? new AbortController().signal;
  const response = await relayRequest({
    relay: input.relay,
    path: `/sync/${encodeURIComponent(input.workspaceId)}/bootstrap`,
    init: { signal: input.signal ?? null },
    errors: {
      // A proxy in front of the server can answer 404 too, and knows nothing of the workspace.
      404: async (response) =>
        (await refusalCode(response, signal)) === "not_found"
          ? new RelayWorkspaceUnavailableError()
          : Object.assign(new Error("Relay request failed (404)"), { status: 404 }),
      409: () => new RelayConflictError(),
      ...gatewayErrors("Relay request", signal),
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
 * stopping sync waits for it. Throws RelayWorkspaceUnavailableError when the
 * server answers that it doesn't have the workspace.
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
    if (deadline.aborted || relayIsAway(error))
      throw carryRetryAfter(error, new RelayUnreachableError());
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
        404: async (response) =>
          (await refusalCode(response, signal)) === "key_envelope_not_found"
            ? new RelayKeyEnvelopeMissingError()
            : new RelayWorkspaceUnavailableError(),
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
