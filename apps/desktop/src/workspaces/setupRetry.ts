import { RelayUnreachableError } from "@dohc/workspace-contracts/relay";
import { DaemonRefusalError } from "@dohc/workspace-engine-client";
import { EngineRequestDeadlineError } from "@dohc/workspace-engine-client/daemon";
import { CollectionMoveUnfinishedError } from "../ipc/errorWords";
import { RelayBusyError } from "./engineRelayClient";
import { retryAfterMs } from "./retryAfter";

// Turning on sync asks the server for a few things before the home is saved as
// synced. A failure that passes by itself, such as a busy server or a dropped
// connection, sends the same request again instead of ending setup.

// Long enough for a server restart or a rate limit's short window, and short
// enough that a person still waits for the answer.
const RETRY_WINDOW_MS = 30_000;
const FIRST_WAIT_MS = 1_000;
const LONGEST_WAIT_MS = 8_000;
// A closed window or a sign-out ends a wait within this time.
const CHECK_EVERY_MS = 1_000;

type Passing = "busy" | "unreachable" | "fault";

/** What a failure that may pass by itself was, or null for one that another try can't fix. */
function passing(error: unknown): Passing | null {
  if (error instanceof CollectionMoveUnfinishedError) return passing(error.cause);
  if (error instanceof RelayBusyError) return "busy";
  if (error instanceof RelayUnreachableError || error instanceof EngineRequestDeadlineError)
    return "unreachable";
  if (error instanceof DaemonRefusalError)
    return error.message === "relay-server-internal" || error.wireCode === "RELAY_INVALID_RESPONSE"
      ? "fault"
      : null;
  if (!(error instanceof Error)) return null;
  if (
    error.name === "TimeoutError" ||
    // fetch's own words for no connection and a dropped answer, and relayPassFetch's for a slow one.
    (error instanceof TypeError &&
      /^(?:fetch failed|terminated|The server did not answer in time\.)$/u.test(error.message))
  )
    return "unreachable";
  const status = "status" in error && typeof error.status === "number" ? error.status : 0;
  if (status === 408 || status === 429 || status === 503) return "busy";
  return status >= 500 ? "fault" : null;
}

/** A failure for the log: its kind and codes, without words that can name a Collection, a file or an address. */
export function failureCode(error: unknown): string {
  if (!(error instanceof Error)) return "error=unknown";
  const status = "status" in error && typeof error.status === "number" ? error.status : null;
  return [
    `error=${error.name}`,
    ...(status === null ? [] : [`status=${status}`]),
    ...(error instanceof DaemonRefusalError ? [`code=${error.wireCode}`] : []),
    ...(error.cause instanceof Error ? [`cause(${failureCode(error.cause)})`] : []),
  ].join(" ");
}

function askedWait(error: unknown): number | undefined {
  return error instanceof CollectionMoveUnfinishedError
    ? askedWait(error.cause)
    : retryAfterMs(error);
}

export interface SetupRetry {
  /** Runs one request, and again while it fails in a way that may pass. Rejects with its last failure. */
  run<Result>(request: () => Promise<Result>): Promise<Result>;
  /** Throws when setup has to stop: the window, the home or the sign-in changed. */
  assertCurrent(): Promise<void>;
}

/**
 * The request must be safe to send twice. No try is planned for later than 30 s
 * after the first failure; a server that asks for a longer wait ends setup at once.
 */
export function createSetupRetry(input: {
  signal: AbortSignal;
  assertCurrent(): Promise<void>;
}): SetupRetry {
  async function wait(milliseconds: number): Promise<void> {
    const until = Date.now() + milliseconds;
    for (;;) {
      input.signal.throwIfAborted();
      await input.assertCurrent();
      const left = until - Date.now();
      if (left <= 0) return;
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          input.signal.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, Math.min(left, CHECK_EVERY_MS));
        input.signal.addEventListener("abort", done, { once: true });
      });
    }
  }
  return {
    assertCurrent: input.assertCurrent,
    async run(request) {
      let firstFailure: number | undefined;
      let next = FIRST_WAIT_MS;
      for (;;) {
        input.signal.throwIfAborted();
        await input.assertCurrent();
        try {
          return await request();
        } catch (error) {
          input.signal.throwIfAborted();
          if (passing(error) === null) throw error;
          firstFailure ??= Date.now();
          const pause = Math.max(askedWait(error) ?? 0, next);
          if (Date.now() + pause > firstFailure + RETRY_WINDOW_MS) throw error;
          next = Math.min(next * 2, LONGEST_WAIT_MS);
          await wait(pause);
        }
      }
    },
  };
}

/** Setup stopped before the home was saved as synced, so sync is still off. */
export class SyncSetupStoppedError extends Error {
  override name = "SyncSetupStoppedError";
}

function waitWords(milliseconds: number | undefined): string {
  const minutes = Math.ceil((milliseconds ?? 0) / 60_000);
  if (minutes <= 1) return "Wait a minute";
  if (minutes < 60) return `Wait ${minutes} minutes`;
  const hours = Math.ceil(minutes / 60);
  return hours === 1 ? "Wait an hour" : `Wait ${hours} hours`;
}

/** What the person reads when setup stops at a Collection it could not move. `readOnly`: its move has started. */
export function collectionStopped(
  error: unknown,
  input: { server: string; name: string; readOnly: boolean },
): Error {
  const { server, name } = input;
  const stopped = setupStopped(error, { server, ...(input.readOnly ? { readOnly: name } : {}) });
  if (stopped) return stopped;
  const reason = error instanceof Error ? error.message : String(error);
  const readOnly = input.readOnly ? ` “${name}” is read-only until it moves.` : "";
  return new Error(
    `dohc could not start syncing this workspace because it could not move Collection "${name}" to ${server}. ${reason}${readOnly}`,
    { cause: error },
  );
}

/**
 * What the person reads when a failure that may pass outlasted the tries, or
 * null when the failure's own words say it. `readOnly` names a Collection whose
 * move has started: this computer can't change it until the move finishes.
 * `alreadySyncs`: only the key copy for protected files was being changed.
 */
export function setupStopped(
  error: unknown,
  input: { server: string; readOnly?: string; alreadySyncs?: boolean },
): SyncSetupStoppedError | null {
  if (error instanceof SyncSetupStoppedError) return error;
  const kind = passing(error);
  if (kind === null) return null;
  const { server } = input;
  const what =
    kind === "busy"
      ? `${server} is busy`
      : kind === "unreachable"
        ? `it can't reach ${server}`
        : `${server} had a problem`;
  const next = kind === "unreachable" ? "Check your connection" : waitWords(askedWait(error));
  const readOnly =
    input.readOnly === undefined ? "" : ` “${input.readOnly}” is read-only until then.`;
  return new SyncSetupStoppedError(
    input.alreadySyncs
      ? `dohc couldn't update your protected files because ${what}. ${next}, then try again.`
      : `dohc couldn't turn on sync because ${what}. ${next}, then turn on sync again.${readOnly}`,
    { cause: error },
  );
}
