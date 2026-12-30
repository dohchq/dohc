import {
  createRemoteDatasetData,
  DatasetCatalogPage,
  type OwnerDatasetData,
} from "./remoteDataset";
import { recordedShareSelector } from "./shareViewRecords";
import { SHARE_VIEW_REOPEN_MESSAGE, shareViewIdentityIsIntact } from "./shareViewMarker";
import type { CloudCredentials } from "./cloudCredentialStore";
import { InvalidDatasetRequestError, readDatasetResponse } from "../ipc/readDatasetResponse";
import { DatasetInvocationResult } from "@dohc/cli/dataset";
import { parseDatasetDescription } from "@dohc/security-contract/dataset";
import type { NamedDatasetPageCache } from "./namedDatasetCache";
import { NamedDatasetOfflineError } from "./namedDatasetTransport";
import { JOINED_BY_ANOTHER_ACCOUNT } from "../ipc/joinedAccountWords";
import { joinedByAccount } from "./shareWriteGate";
import { DATASET_RATE_LIMITED, datasetOwnerOnlyError } from "../ipc/errorWords";
import type { DatasetApproval } from "@dohc/cli/dataset";

/** Source View/Edit and Collection data permissions are separate. The relay resolves the named grant. */
/** A recipient's Collection data through their share. Only the owner manages grants. */
export type NamedDatasetData = Pick<
  OwnerDatasetData,
  "list" | "describe" | "inspect" | "invoke" | "upload" | "file"
> &
  Required<Pick<OwnerDatasetData, "permissions" | "setGrant">> & {
    approval(datasetId: string): Promise<DatasetApproval>;
  };
export function createNamedDatasetData(input: {
  workspaceId: string;
  shareView: unknown;
  credentials: CloudCredentials;
  credentialGeneration: number;
  signal: AbortSignal;
  currentCredentialGeneration(): number;
  assertCurrent(): void;
  relayJson(credentials: CloudCredentials, path: string, init: RequestInit): Promise<unknown>;
  offline?: {
    cache: NamedDatasetPageCache;
    /** An answer about one Collection showed that this person's access, or some Collection's rules, changed. */
    onAccessChanged?(): void;
    relayResponse(
      credentials: CloudCredentials,
      path: string,
      init: RequestInit,
    ): Promise<Response>;
  };
}): NamedDatasetData {
  const marker = input.shareView as {
    shareId?: unknown;
    recipientUserId?: unknown;
    relayUrl?: unknown;
    grantedSelector?: unknown;
    ended?: unknown;
  } | null;
  if (marker?.ended === true)
    throw new Error("Your access to this share ended. Ask the owner to share it again.");
  // Reads too: the renderer reads no Collection in a damaged view.
  if (
    !marker ||
    typeof marker !== "object" ||
    Array.isArray(marker) ||
    !shareViewIdentityIsIntact(marker)
  )
    throw new Error(SHARE_VIEW_REOPEN_MESSAGE);
  if (
    (marker.ended !== undefined && marker.ended !== false) ||
    !recordedShareSelector(marker.grantedSelector) ||
    typeof marker.relayUrl !== "string" ||
    !input.credentials.relayUrl
  ) {
    throw new Error("This shared workspace is unavailable. Open its current share again.");
  }
  const relay = new URL(marker.relayUrl),
    credentialsRelay = new URL(input.credentials.relayUrl);
  if (
    !["http:", "https:"].includes(relay.protocol) ||
    relay.username ||
    relay.password ||
    relay.search ||
    relay.hash ||
    relay.href.replace(/\/+$/, "") !== credentialsRelay.href.replace(/\/+$/, "")
  )
    throw new Error("Sign in to the server this shared workspace uses.");
  // The relay refuses another account too; this gives the words the window shows.
  if (!joinedByAccount(marker, input.credentials)) throw new Error(JOINED_BY_ANOTHER_ACCOUNT);
  const shareId = marker.shareId;
  const data = createRemoteDatasetData({ ...input, shareId });
  // Only the owner manages a Collection's access and rules.
  const ownerOnly = async (): Promise<never> => {
    throw datasetOwnerOnlyError();
  };
  const managed: Pick<NamedDatasetData, "permissions" | "setGrant" | "approval"> = {
    permissions: ownerOnly,
    setGrant: ownerOnly,
    approval: ownerOnly,
  };
  const exposed = {
    list: data.list,
    describe: data.describe,
    invoke: data.invoke,
    upload: data.upload,
    file: data.file,
    ...managed,
  };
  if (!input.offline) return exposed;
  const { cache, relayResponse, onAccessChanged } = input.offline;
  const current = () => {
    input.signal.throwIfAborted();
    input.assertCurrent();
    if (input.currentCredentialGeneration() !== input.credentialGeneration)
      throw Error("Your server session changed. Reopen this workspace.");
  };
  const copy = (savedAtMs: number) => ({
    offline: true,
    savedAtMs,
    coverage: "saved-pages" as const,
  });
  async function request<T>(
    read: (remote: OwnerDatasetData) => Promise<T>,
    savedPage?: { key: unknown; parse(value: unknown): T },
    options: {
      // Whether the caller asked for something other than what the refusal is about, so it must hear of it.
      tellsRefusal?: boolean;
      undo?: boolean;
    } = {},
  ) {
    current();
    const epoch = await cache.begin();
    let fingerprint: string | null = null;
    const remote = createRemoteDatasetData({
      ...input,
      shareId,
      relayJson: async (credentials, path, init) => {
        const response = await relayResponse(credentials, path, init);
        try {
          current();
          const action = path.includes("/invoke")
            ? "invoke"
            : path.includes("/file")
              ? "file"
              : path.includes("/upload")
                ? "upload"
                : /\/datasets(?:\?|$)/.test(path)
                  ? "list"
                  : "describe";
          if ([401, 403, 404, 409].includes(response.status)) {
            await cache.clear();
            if (response.status === 409) await readDatasetResponse(response, action, input.signal);
            if (options.tellsRefusal) onAccessChanged?.();
            throw Error("Collection access or rules changed. Reconnect and refresh this view.");
          }
          if (options.undo && response.status === 400) {
            // Preserve the old relay's strict rejection for the invoke handler. A proxy's
            // own 400 or an unreadable reply says nothing about whether Undo ran.
            const signal = init.signal ?? input.signal;
            await readDatasetResponse(response, action, signal).catch((error: unknown) => {
              signal.throwIfAborted();
              if (error instanceof InvalidDatasetRequestError) throw error;
            });
            signal.throwIfAborted();
          }
          if (!response.ok)
            throw Object.assign(
              Error(`The sharing server returned ${response.status}. Try again.`),
              response.status === 429 && { code: DATASET_RATE_LIMITED },
            );
          fingerprint = response.headers.get("x-dohc-dataset-access");
          if (!fingerprint || !/^[a-f0-9]{64}$/.test(fingerprint))
            throw Error(
              "The sharing server cannot save permitted pages. Update the server and try again.",
            );
          const accessChanged = await cache.accept(fingerprint, epoch);
          // A list of the Collections already carries what changed.
          if (accessChanged && action !== "list") onAccessChanged?.();
          const value = await readDatasetResponse(response, action, input.signal);
          current();
          return value;
        } finally {
          if (!response.body?.locked) await response.body?.cancel().catch(() => undefined);
        }
      },
    });
    try {
      const value = await read(remote);
      current();
      // Saving is optional background work. Only a durable offline read advertises saved pages.
      if (savedPage && fingerprint)
        void cache.put(savedPage.key, value, fingerprint).catch(() => undefined);
      return { value };
    } catch (error) {
      current();
      if (!(error instanceof NamedDatasetOfflineError)) throw error;
      if (!savedPage)
        throw Error("This Collection is offline. Connect to change records or open attachments.");
      const page = await cache.read(savedPage.key);
      current();
      if (!page)
        throw Error(
          "This view is not saved on this device. Connect to the sharing server and open it first.",
        );
      return { value: savedPage.parse(page.value), copy: copy(page.savedAtMs) };
    }
  }
  const inspectFor = async (datasetId: string, tellsRefusal: boolean) => {
    const result = await request(
      (remote) => remote.describe(datasetId),
      { key: ["describe", datasetId], parse: parseDatasetDescription },
      { tellsRefusal },
    );
    return { dataset: result.value, copy: result.copy };
  };
  const inspect: NonNullable<OwnerDatasetData["inspect"]> = (datasetId) =>
    inspectFor(datasetId, false);
  return {
    async list(page) {
      const result = await request((remote) => remote.list(page), {
        key: ["list", page],
        parse: (value) => DatasetCatalogPage.parse(value),
      });
      return result.value;
    },
    inspect,
    describe: async (datasetId) => (await inspect(datasetId)).dataset,
    async invoke(invocation) {
      current();
      invocation.signal?.throwIfAborted();
      const description = await cache.peek(["describe", invocation.datasetId]);
      const dataset = description
        ? parseDatasetDescription(description)
        : (await inspectFor(invocation.datasetId, true)).dataset;
      const eligible =
        invocation.undoOf === undefined &&
        dataset.revision === invocation.revision &&
        dataset.revisionSha256 === invocation.revisionSha256 &&
        dataset.operations.some(
          (operation) => operation.operationId === invocation.operationId && operation.readOnly,
        );
      const key = [
        "invoke",
        invocation.datasetId,
        invocation.revision,
        invocation.revisionSha256,
        invocation.operationId,
        invocation.input,
      ];
      const result = await request(
        async (remote) => {
          const { place: _place, ...invoked } = await remote.invoke(invocation);
          return invoked;
        },
        eligible ? { key, parse: (value) => DatasetInvocationResult.parse(value) } : undefined,
        { tellsRefusal: true, undo: invocation.undoOf !== undefined },
      );
      current();
      invocation.signal?.throwIfAborted();
      return {
        ...result.value,
        ...(result.copy ? { copy: result.copy } : {}),
        place: { kind: "server" as const, host: relay.host },
      };
    },
    async upload(value) {
      return (await request((remote) => remote.upload(value))).value;
    },
    async file(value) {
      return (await request((remote) => remote.file(value))).value;
    },
    ...managed,
  };
}
