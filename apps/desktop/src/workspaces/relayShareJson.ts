import { DATASET_STORAGE_FULL } from "@dohc/security-contract/dataset";
import { collectionStorageFullError, markDatasetServerNotFound } from "../ipc/errorWords";
import { liveStopHostCopy, liveStopRelayError } from "../ipc/liveEditingStop";
import { publicationListUnavailable } from "../ipc/ownerAppPublicationIpc";
import { datasetResponseAction, readDatasetResponse } from "../ipc/readDatasetResponse";
import { RelaySessionError } from "../mainChatIpcHandlers";
import { abortable } from "../window/browserSessionControl";
import {
  createRelayShareResponses,
  SERVER_SESSION_ENDED,
  type RelayShareCredentials,
} from "./relayShareResponses";
import { keepRetryAfter } from "./retryAfter";
import { createBoundedTaskQueue } from "./workspaceFiles";

export function relayShareErrorCopy(
  _status: number,
  data: {
    error?: string;
    code?: string;
    sessionHost?: unknown;
    path?: unknown;
    movedTo?: unknown;
  } | null,
): string {
  switch (data?.code) {
    case "host-paused":
    case "host-diverged":
    case "host-no-edit-grant":
    case "host-moved":
    case "host-start-failed":
    case "host-not-loaded":
      return liveStopHostCopy(data.code, data.sessionHost, data.path);
    case "secret_path":
      return "dohc cannot share secret files.";
    case "recipient_not_found":
      return "No account on this server matches that email. Ask them to create an account here, then share again.";
    case "empty_selector":
      return "Pick a file, folder, or version to share.";
    case "invalid_path":
      return "dohc cannot share that path.";
    case "not_found":
      return "That share is no longer available.";
    // One relay code for every chat refusal, and the desktop refuses the
    // general group, the agent lane, and direct-message-as-group before it
    // asks the relay. What remains is a group the relay has not synced yet.
    case "invalid_chat":
      return "dohc cannot share this Group yet. Wait for it to sync, then try again.";
    case "ambiguous_selector":
      return "A Group is shared as it is now, not at a version. Share it without choosing a version.";
    default:
      return typeof data?.movedTo === "string"
        ? data.error ===
          "Live editing is still finishing Stop for this document. Wait a moment, then try again."
          ? data.error
          : `Live editing could not resume for ${data.movedTo}. Check where it stands now, then try again.`
        : (data?.error ?? "dohc could not update this share. Try again.");
  }
}

// The relay's words for a code when it has nothing more to say
// (RELAY_ERROR_MESSAGES in services/sync-relay/src/errors.ts).
const RELAY_DEFAULT_WORDS: Readonly<Record<string, string>> = {
  bad_request: "bad request",
  conflict: "conflict",
  invalid_chat: "chat is not shareable",
  invalid_path: "path is invalid",
  not_found: "not found",
};

// A canvas share's own refusals say what happened, such as a list whose rules
// changed. The relay's bare defaults get canvas words, and its Group is a Room here.
export function canvasShareErrorCopy(
  status: number,
  data: Parameters<typeof relayShareErrorCopy>[1],
): string {
  const said = data?.error?.trim() ?? "";
  const bare = said === "" || said === RELAY_DEFAULT_WORDS[data?.code ?? ""];
  if (bare && data?.code === "invalid_chat") return "This canvas's Room can't be shared.";
  // A server from before canvas shares answers the same as one still waiting for this canvas.
  if (bare && data?.code === "not_found")
    return "Your server couldn't share this canvas. It may still be syncing, or the server may need an update.";
  if (status >= 500) return relayShareErrorCopy(status, data);
  if (bare) return "dohc could not share this canvas. Try again.";
  return said.replace(/\bgroup\b/gu, "Room").replace(/\bGroup\b/gu, "Room");
}

export type RelayShareRetainedDependentSetResult<T> =
  | { kind: "success"; body: T }
  | { kind: "dependents-changed"; body: unknown; status: number };

export type RelayShareRetainedNotFoundResult<T> =
  | { kind: "success"; body: T }
  // `removed`: the relay said the owner removed this account's access, as
  // opposed to a share it does not know.
  | { kind: "missing"; removed: boolean };

// `unavailable`: the relay itself answered not found, so it does not publish apps for this workspace and account.
export type RelayShareRetainedUnavailableResult<T> =
  | { kind: "success"; body: T }
  | { kind: "unavailable" };

export type RelayShareJsonOptions =
  | { retainDependentSetConflict: true }
  | { retainNotFound: true }
  | { retainUnavailable: true };

// The server works on 8 of an owner's Collection requests at once and refuses
// the rest (maxOrganizerPending in services/sync-relay/src/appBackendAdmission.ts).
// Every open Collection reads again when a workspace starts to sync, so those
// reads take turns here. What a person does is never held back: it is sent at once.
const COLLECTION_READS_AT_ONCE = 4;
// A read the server hasn't answered by then goes on, but lets the next one start. A server that
// slow can hold more than 4 at once: better than one stalled read keeping every Collection waiting.
const COLLECTION_READ_TURN_MS = 5_000;

/** A short read of the owner's Collections, not an export, a move or a saved copy's download. */
function takesTurns(path: string, method = "GET"): boolean {
  if (method !== "GET" || !/^\/sync\/[^/]+\/datasets/.test(path)) return false;
  const action = datasetResponseAction(path);
  return action !== null && action !== "export" && action !== "import";
}

// A relay-share call that answers JSON: the signed-in session's bearer goes
// only to the relay it signed in with, and a refusal becomes the error words
// the person reads, unless `options` asks to keep that refusal as a result.
// It sends through the relay-share responses, so a refused session follows
// their one rule for whether the server ended it.
export function createRelayShareJson(dependencies: {
  fetch: typeof fetch;
  // Ends the session when it is still the one that asked; true when it did.
  unauthorized(credentials: RelayShareCredentials): Promise<boolean>;
  // The server ended the last session and nobody has signed in since.
  sessionEnded(): boolean;
}) {
  const responses = createRelayShareResponses(dependencies);
  const inTurn = createBoundedTaskQueue(COLLECTION_READS_AT_ONCE);
  return async function relayShareJson(
    credentials: RelayShareCredentials,
    path: string,
    init?: RequestInit,
    options?: RelayShareJsonOptions,
  ): Promise<unknown> {
    if (!takesTurns(path, init?.method)) return request(credentials, path, init, options);
    const signal = init?.signal;
    signal?.throwIfAborted();
    const turn = inTurn(async () => {
      signal?.throwIfAborted();
      const answer = request(credentials, path, init, options);
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        answer.catch(() => undefined),
        new Promise((resolve) => {
          timer = setTimeout(resolve, COLLECTION_READ_TURN_MS);
        }),
      ]);
      clearTimeout(timer);
      return { answer };
    });
    const { answer } = await (signal ? abortable(turn, signal) : turn);
    return answer;
  };
  async function request(
    credentials: RelayShareCredentials,
    path: string,
    init?: RequestInit,
    options?: RelayShareJsonOptions,
  ): Promise<unknown> {
    if (!credentials.relayUrl) {
      throw new Error("Reconnect your server to refresh its connection settings, then try again.");
    }
    const headers = new Headers(init?.headers);
    if (init?.body && !headers.has("content-type")) headers.set("content-type", "application/json");
    const response = await responses.response(credentials, path, { ...init, headers });
    if (response.status === 401) {
      // A refusal of a session that is no longer the current one, as after an
      // account switch, says nothing about the session signed in now.
      const ended = responses.endedSession(response);
      throw new RelaySessionError(
        ended ? SERVER_SESSION_ENDED : "Your server session changed. Try again.",
        { sessionWasCurrent: ended },
      );
    }
    const datasetRoute = datasetResponseAction(path);
    const data = (
      datasetRoute
        ? await readDatasetResponse(
            response,
            datasetRoute,
            init?.signal ?? new AbortController().signal,
          ).catch((error: unknown) => {
            init?.signal?.throwIfAborted();
            // A proxy's own page isn't the server's answer, so only its status counts.
            if (
              !response.ok &&
              (datasetRoute === "import" ||
                response.status === 408 ||
                response.status === 429 ||
                response.status >= 500)
            )
              return null;
            throw error;
          })
        : await response.json().catch(() => null)
    ) as {
      ok?: boolean;
      error?: string;
      code?: string;
      [key: string]: unknown;
    } | null;
    if (!response.ok || data?.ok === false) {
      if (
        options &&
        "retainDependentSetConflict" in options &&
        response.status === 409 &&
        data?.ok === false &&
        data.code === "dependents_changed"
      ) {
        return { kind: "dependents-changed", body: data, status: response.status };
      }
      if (
        options &&
        "retainNotFound" in options &&
        response.status === 404 &&
        data?.ok === false &&
        (data.code === "not_found" || data.code === "share_access_removed")
      ) {
        return { kind: "missing", removed: data.code === "share_access_removed" };
      }
      if (
        options &&
        "retainUnavailable" in options &&
        publicationListUnavailable(response.status, data)
      ) {
        return { kind: "unavailable" };
      }
      const words = path.endsWith("/canvas-shares")
        ? canvasShareErrorCopy(response.status, data)
        : relayShareErrorCopy(response.status, data);
      const failure =
        liveStopRelayError(data) ??
        (datasetRoute && data?.code === DATASET_STORAGE_FULL && typeof data.message === "string"
          ? collectionStorageFullError(data.message)
          : null) ??
        Object.assign(new Error(words), {
          status: response.status,
        });
      keepRetryAfter(failure, response);
      // A move's 404 is about the move, not a Collection the server lost.
      throw datasetRoute && datasetRoute !== "import"
        ? markDatasetServerNotFound(
            failure,
            response.status,
            data,
            response.headers.get("retry-after"),
          )
        : failure;
    }
    if (options) return { kind: "success", body: data };
    return data;
  }
}
