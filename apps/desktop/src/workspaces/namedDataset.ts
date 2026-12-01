import {
  createRemoteDatasetData,
  DatasetCatalogPage,
  type OwnerDatasetData,
  type RemoteDatasetData,
} from "./remoteDataset";
import { recordedShareSelector } from "./shareViewRecords";
import { SHARE_VIEW_REOPEN_MESSAGE, shareViewIdentityIsIntact } from "./shareViewMarker";
import type { CloudCredentials } from "./cloudCredentialStore";
import { readDatasetResponse } from "../ipc/readDatasetResponse";
import { DatasetInvocationResult } from "@dohc/cli/dataset";
import { parseDatasetDescription } from "@dohc/security-contract/dataset";
import type { NamedDatasetPageCache } from "./namedDatasetCache";
import { NamedDatasetOfflineError } from "./namedDatasetTransport";
import { JOINED_BY_ANOTHER_ACCOUNT } from "../ipc/joinedAccountWords";
import { joinedByAccount } from "./shareWriteGate";
import {
  datasetOwnerOnlyError,
  isDatasetServerKeptByOwner,
  isDatasetServerNotAdmin,
  isDatasetServerNotFound,
} from "../ipc/errorWords";
import type { DatasetApproval } from "@dohc/cli/dataset";

const NOT_ADMIN =
  "You're no longer an Admin of this workspace, so you can't change its Collections' rules.";
const KEPT_BY_OWNER =
  "This Collection is kept on the Owner's computer. Ask the Owner to move it to the server, then try again.";
const NOT_FOUND =
  "The server didn't find this Collection for you. Reopen the workspace, then try again.";
const NOT_SHOWN =
  "The server didn't show you who approved this Collection's rules. You may no longer be an Admin, or the Owner keeps this Collection on their computer.";
/** Source View/Edit and Collection data permissions are separate. The relay resolves the named grant. */
/** A member's Collection data through their share. An Admin manages grants and defaults on the workspace's own routes, where the server checks their role. */
export type NamedDatasetData = Pick<
  OwnerDatasetData,
  "list" | "describe" | "inspect" | "invoke" | "upload" | "file"
> &
  Required<Pick<OwnerDatasetData, "permissions" | "setGrant" | "setDefaults">> & {
    approval(datasetId: string): Promise<DatasetApproval>;
    /** An Admin's route to the rules of the joined workspace's Collections, where the server checks their role. */
    governance(): { workspaceId: string; data: RemoteDatasetData };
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
    membersWorkspaceId?: unknown;
    role?: unknown;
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
  if (
    recordedShareSelector(marker.grantedSelector)?.wholeWorkspace === true &&
    !joinedByAccount(marker, input.credentials)
  )
    throw new Error(JOINED_BY_ANOTHER_ACCOUNT);
  const shareId = marker.shareId;
  const data = createRemoteDatasetData({ ...input, shareId });
  const membersWorkspaceId =
    recordedShareSelector(marker.grantedSelector)?.wholeWorkspace === true &&
    typeof marker.membersWorkspaceId === "string" &&
    marker.membersWorkspaceId
      ? marker.membersWorkspaceId
      : null;
  const manager = () => {
    if (!membersWorkspaceId)
      throw new Error("Only an Admin of a joined workspace manages Collection access.");
    return createRemoteDatasetData({ ...input, workspaceId: membersWorkspaceId });
  };
  const managed: Pick<
    NamedDatasetData,
    "permissions" | "setGrant" | "setDefaults" | "approval" | "governance"
  > = {
    permissions: async (value) => manager().permissions(value),
    setGrant: async (value) => manager().setGrant(value),
    setDefaults: async (value) => manager().setDefaults(value),
    approval: async (datasetId) =>
      manager()
        .approval(datasetId)
        .catch((error: unknown) => {
          throw isDatasetServerNotFound(error) ? new Error(NOT_SHOWN) : error;
        }),
    governance: () => {
      if (!membersWorkspaceId || marker.role !== "admin") throw datasetOwnerOnlyError();
      return {
        workspaceId: membersWorkspaceId,
        data: createRemoteDatasetData({
          ...input,
          workspaceId: membersWorkspaceId,
          relayJson: (credentials, path, init) =>
            input.relayJson(credentials, path, init).catch((error: unknown) => {
              if (isDatasetServerNotAdmin(error)) throw new Error(NOT_ADMIN);
              if (isDatasetServerKeptByOwner(error)) throw new Error(KEPT_BY_OWNER);
              throw isDatasetServerNotFound(error) ? new Error(NOT_FOUND) : error;
            }),
        }),
      };
    },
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
  const { cache, relayResponse } = input.offline;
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
    key: unknown,
    read: (remote: OwnerDatasetData) => Promise<T>,
    parse: (value: unknown) => T,
    save: boolean,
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
            throw Error("Collection access or rules changed. Reconnect and refresh this view.");
          }
          if (!response.ok)
            throw Error(`The sharing server returned ${response.status}. Try again.`);
          fingerprint = response.headers.get("x-dohc-dataset-access");
          if (!fingerprint || !/^[a-f0-9]{64}$/.test(fingerprint))
            throw Error(
              "The sharing server cannot save permitted pages. Update the server and try again.",
            );
          await cache.accept(fingerprint, epoch);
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
      if (save && fingerprint) void cache.put(key, value, fingerprint).catch(() => undefined);
      return { value };
    } catch (error) {
      current();
      if (!(error instanceof NamedDatasetOfflineError)) throw error;
      if (!save)
        throw Error("This Collection is offline. Connect to change records or open attachments.");
      const page = await cache.read(key);
      current();
      if (!page)
        throw Error(
          "This view is not saved on this device. Connect to the sharing server and open it first.",
        );
      return { value: parse(page.value), copy: copy(page.savedAtMs) };
    }
  }
  const inspect: NonNullable<OwnerDatasetData["inspect"]> = async (datasetId) => {
    const result = await request(
      ["describe", datasetId],
      (remote) => remote.describe(datasetId),
      parseDatasetDescription,
      true,
    );
    return { dataset: result.value, copy: result.copy };
  };
  return {
    async list(page) {
      const result = await request(
        ["list", page],
        (remote) => remote.list(page),
        (value) => {
          const result = DatasetCatalogPage.parse(value);
          return { datasets: result.datasets, nextCursor: result.nextCursor };
        },
        true,
      );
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
        : (await inspect(invocation.datasetId)).dataset;
      const eligible =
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
        key,
        async (remote) => {
          const { place: _place, ...invoked } = await remote.invoke(invocation);
          return invoked;
        },
        (value) => DatasetInvocationResult.parse(value),
        eligible,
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
      return (
        await request(
          null,
          (remote) => remote.upload(value),
          (value) => value as Awaited<ReturnType<OwnerDatasetData["upload"]>>,
          false,
        )
      ).value;
    },
    async file(value) {
      return (
        await request(
          null,
          (remote) => remote.file(value),
          (value) => value as Awaited<ReturnType<OwnerDatasetData["file"]>>,
          false,
        )
      ).value;
    },
    ...managed,
  };
}
