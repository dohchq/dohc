import { RelaySessionError } from "../mainChatIpcHandlers";

// The words for a session the server ended, as every relay-share caller says it.
export const SERVER_SESSION_ENDED = "Your server session expired. Sign in again, then try again.";

export interface RelayShareCredentials {
  serverUrl: string;
  relayUrl?: string;
  userId: string;
  token: string;
}

// The signed-in session's raw relay-share answers. A 401 for the session
// still current when it came ends that session at once, which changes the
// session generation before the caller reads the answer. `endedSession` tells
// that answer apart from one that came while the account changed, so the
// caller can say to sign in instead of that the account changed. A 401 that
// comes after another request ended the session counts too.
export function createRelayShareResponses(dependencies: {
  fetch: typeof fetch;
  // Ends the session when it is still the one that asked; true when it did.
  unauthorized(credentials: RelayShareCredentials): Promise<boolean>;
  // The server ended the last session and nobody has signed in since.
  sessionEnded(): boolean;
  // How a Collection page read classifies being offline.
  namedOffline?(
    send: (signal?: AbortSignal | null) => Promise<Response>,
    signal: AbortSignal | null | undefined,
    path: string,
  ): Promise<Response>;
}) {
  const ended = new WeakSet<Response>();
  return {
    async response(
      credentials: RelayShareCredentials,
      path: string,
      init: RequestInit,
      classifyNamedOffline = false,
    ): Promise<Response> {
      if (!credentials.relayUrl) throw new Error("Reconnect your sharing server, then try again.");
      const headers = new Headers(init.headers);
      headers.set("authorization", `Bearer ${credentials.token}`);
      const send = (signal = init.signal) =>
        dependencies.fetch(`${credentials.relayUrl!.replace(/\/+$/, "")}${path}`, {
          ...init,
          signal,
          headers,
          redirect: "error",
          cache: "no-store",
          credentials: "omit",
        });
      const response = await (classifyNamedOffline && dependencies.namedOffline
        ? dependencies.namedOffline(send, init.signal, path)
        : send());
      if (
        response.status === 401 &&
        ((await dependencies.unauthorized(credentials)) || dependencies.sessionEnded())
      )
        ended.add(response);
      return response;
    },
    /** Whether this answer ended the session that asked for it. */
    endedSession(response: Response): boolean {
      return ended.has(response);
    },
    /** Says to sign in again when this answer ended the session that asked for it. */
    throwIfEnded(response: Response): void {
      if (ended.has(response)) throw new RelaySessionError(SERVER_SESSION_ENDED);
    },
  };
}

export type RelayShareResponses = ReturnType<typeof createRelayShareResponses>;
