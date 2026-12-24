import type { RemovedSignIn } from "./cloudCredentialStore";

// Ends, on the server, the sign-in that Disconnect removed from this computer,
// so a copy of its token stops working. Disconnect never waits for this.
//
// This computer's chat runners are withdrawn with the same token, so that goes
// first. A withdrawal that hangs holds this up only for SESSION_END_WAIT_MS:
// the relay's runner lease already covers a missed one. The token is never
// kept for a later try. When the server doesn't confirm, the person is told
// that the sign-in there may still be active.

/** How long the chat runners' withdrawal may hold up ending the sign-in. */
export const SESSION_END_WAIT_MS = 15_000;
/** How long the server may take to end it. */
export const SESSION_END_REQUEST_MS = 10_000;
/** How long quitting may wait for it, well inside the shutdown budget. */
export const SESSION_END_QUIT_MS = 2_000;

/** A sign-in the server did not confirm it ended. It never carries the token. */
export interface UnendedCloudSession {
  serverUrl: string;
  email: string;
}

export interface CloudSessionEndOptions {
  /** Settles once the chat runners of the account that just left are withdrawn, or that has failed. */
  runnersWithdrawn(): Promise<void>;
  /** The server did not confirm. Null when dohc can't tell whose sign-in it was. Called at most once for each. */
  unconfirmed(session: UnendedCloudSession | null): void;
  log(error: unknown): void;
  fetch?: typeof fetch;
  timeout?(ms: number): AbortSignal;
}

export interface CloudSessionEnd {
  /** Ends exactly this sign-in, by its own token, so a newer one is never touched. Never rejects. */
  end(removed: RemovedSignIn): Promise<void>;
  /** Quit: waits for no withdrawal any more, and gives what is left SESSION_END_QUIT_MS. */
  stop(): Promise<void>;
}

export function createCloudSessionEnd(options: CloudSessionEndOptions): CloudSessionEnd {
  const fetchImpl = options.fetch ?? fetch;
  const timeout = options.timeout ?? ((ms: number) => AbortSignal.timeout(ms));
  const quitting = new AbortController();
  const running = new Set<Promise<void>>();

  async function request(removed: RemovedSignIn) {
    if (removed === "unreadable" || !removed.token)
      throw new Error("This computer could not read the sign-in it removed.");
    const { serverUrl, token } = removed;
    const response = await fetchImpl(`${serverUrl}/api/auth/sign-out`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      redirect: "error",
      credentials: "omit",
      signal: timeout(SESSION_END_REQUEST_MS),
    });
    // The server says this for a sign-in it had already ended too. Anything else, such as a page from a proxy in
    // front of it, confirms nothing.
    const answer: unknown = await response.json().catch(() => null);
    if (!response.ok || (answer as { success?: unknown } | null)?.success !== true)
      throw new Error(`The server answered ${response.status} without ending a sign-in.`);
  }

  return {
    end(removed) {
      const ending = (async () => {
        // With no token to send, there is nothing the withdrawal has to come before.
        if (removed !== "unreadable" && removed.token) {
          const limit = AbortSignal.any([quitting.signal, timeout(SESSION_END_WAIT_MS)]);
          await Promise.race([options.runnersWithdrawn().catch(options.log), aborted(limit)]);
        }
        try {
          await request(removed);
        } catch (error) {
          options.log(error);
          options.unconfirmed(
            removed === "unreadable"
              ? null
              : { serverUrl: removed.serverUrl, email: removed.email },
          );
        }
      })().finally(() => running.delete(ending));
      running.add(ending);
      return ending;
    },
    async stop() {
      quitting.abort();
      if (running.size > 0)
        await Promise.race([Promise.all(running), aborted(timeout(SESSION_END_QUIT_MS))]);
    },
  };
}

function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}
