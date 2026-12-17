import {
  parseApprovalAgent,
  type ApprovalAgent,
} from "@dohc/security-contract/approval-provenance";
import { z } from "zod";
import type { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import {
  parseAppPublicationCandidate,
  diffAppCapabilities,
  type AppPublicationCandidate,
  parseAppCollectionCapability,
  APP_PUBLICATION_MAX_BLOB_BYTES,
  APP_PUBLICATION_MAX_REQUEST_BYTES,
} from "@dohc/security-contract/app-publication";
import { createHash, randomUUID } from "node:crypto";
import { posix } from "node:path";
import { RelaySessionError } from "../mainChatIpcHandlers";
import { AppReadiness } from "@dohc/cli/app-publication";
import { CHANNELS } from "./channels";
import { appGrantRefusal } from "@dohc/security-contract/app-grants";
import { isShareablePath } from "@dohc/security-contract/share-selector";
import { isSharedWithMePath } from "@dohc/workspace-core";
import { RelayShareLinkListResponse, type RelayShareLinkRow } from "./bridgeContract";
import {
  OwnerAppPublicationRequest,
  OwnerAppPublicationResult,
  PERSONAL_APP_ACTIONS,
} from "./ownerAppPublicationContract";
import {
  prepareOwnerAppPublication,
  APP_PUBLICATION_LIMITS,
} from "../workspaces/ownerAppPublication";
import { withinShareMove, type ShareMove } from "../workspaces/workspaceShareMoves";
import { shareViewIsPresent } from "../workspaces/shareViewMarker";
import { credentialScopedOperation } from "../workspaces/credentialScopedOperation";
import type { CloudCredentials } from "../workspaces/cloudCredentialStore";
import type { ClosedAppBuild, ClosedAppBuildRequest } from "../workspaces/closedAppCompiler";
import {
  datasetColumnFields,
  type AppDatasetRevisionLookup,
  type DatasetRevision,
} from "@dohc/security-contract/dataset";
import {
  displayAppDatasetCapability,
  resolveAppDatasetCapability,
  verifyAppDatasetCapability,
  hasGeneratedDatasetRevision,
} from "@dohc/security-contract/dataset-authorization";
import {
  createRemoteDatasetData,
  resolveRemoteDatasetArtifacts,
  resolveRemoteDatasetRevision,
} from "../workspaces/remoteDataset";
import { hasGeneratedDatasetSources } from "../workspaces/datasetFieldMigration";

/**
 * The relay's own refusal of the publication list: a 404 with its not_found body. A 403, or a 404 from something in
 * front of the relay, says nothing about whether links are live, so it stays a failure.
 */
export const publicationListUnavailable = (
  status: number,
  body: { ok?: unknown; code?: unknown } | null,
) => status === 404 && body?.ok === false && body.code === "not_found";

export function createOwnerAppPublicationHandler<
  Caller,
  Workspace extends { workspaceId: string; shareView?: unknown },
  Operation extends {
    workspace: Workspace;
    signal: AbortSignal;
    scope?: string;
    assertCurrent(): void;
  },
>(dependencies: {
  callerKey(caller: Caller): string;
  /** Set only by the window's registration: only the window approves an app that reads the work summary. */
  fromWindow?: true;
  withWorkspaceOperation<Result>(
    caller: Caller,
    workspaceId: string,
    work: (operation: Operation) => Promise<Result>,
  ): Promise<Result>;
  remoteForWorkspace(
    workspace: Workspace,
    options?: { allowPaused: boolean },
  ): Promise<{ credentials: CloudCredentials; credentialGeneration: number }>;
  currentCredentialGeneration(): number;
  sharesChanged(workspaceId: string): void;
  flushCapture(workspace: Workspace): Promise<{ deferredWrites: readonly string[] }>;
  withAdapter<Result>(
    workspace: Workspace,
    work: (adapter: VersionedLiveAdapter) => Promise<Result>,
  ): Promise<Result | null>;
  compile(request: ClosedAppBuildRequest, signal: AbortSignal): Promise<ClosedAppBuild>;
  relayJson(credentials: CloudCredentials, path: string, init?: RequestInit): Promise<unknown>;
  /** Like relayJson, but the relay's not_found 404 resolves to unavailable instead of throwing. */
  relayJsonOrUnavailable(
    credentials: CloudCredentials,
    path: string,
    init?: RequestInit,
  ): Promise<{ kind: "success"; body: unknown } | { kind: "unavailable" }>;
  upload(
    credentials: CloudCredentials,
    workspaceId: string,
    sha256: string,
    bytes: Uint8Array,
    signal: AbortSignal,
  ): Promise<void>;
  localPublication?(
    input: OwnerAppPublicationRequest,
    callerKey: string,
    operation: Operation,
    attribution: ApprovalAgent | null,
    fromWindow: boolean,
  ): Promise<OwnerAppPublicationResult | null>;
  /** A joined workspace's Personal apps, which run on this computer as the member. */
  personalPublication?(
    input: OwnerAppPublicationRequest,
    callerKey: string,
    operation: Operation,
    attribution: ApprovalAgent | null,
  ): Promise<OwnerAppPublicationResult | null>;
  /** Verifies an app in a received share, offline, from the files the share holds. */
  sharedVerifyFrontend?(
    input: Extract<OwnerAppPublicationRequest, { action: "verifyFrontend" }>,
    operation: Operation,
  ): Promise<OwnerAppPublicationResult>;
  /** Reads a Collection's approved rules from whoever answers for it, in place of the server alone. */
  resolveDatasetRevision?(
    workspace: Workspace,
    binding: AppDatasetRevisionLookup,
    signal: AbortSignal,
  ): Promise<DatasetRevision>;
  resolveDatasetArtifacts?(
    workspace: Workspace,
    binding: AppDatasetRevisionLookup,
    signal: AbortSignal,
  ): Promise<{ revision: DatasetRevision; schemaSql: string }>;
}) {
  type Prepared = Awaited<ReturnType<typeof prepareOwnerAppPublication>>;
  const pending = new Map<
    string,
    {
      prepared: Prepared;
      input: Extract<OwnerAppPublicationRequest, { action: "prepare" }>;
      callerKey: string;
      scope: string;
      signal: AbortSignal;
      generation: number;
      candidateDigest: string;
      createdAt: number;
      clear(): void;
      access: "view" | "comment" | "edit" | null;
      reactivation?: { publicationId: string; authorityRevision: number };
      /** The live version this one replaces, so another device's or agent's update is never silently replaced. */
      expectedCurrentPublicationId: string | null;
    }
  >();
  const preparing = new Map<string, symbol>();
  const MAX_PENDING_PER_CALLER = 2;
  const pruneCallerPending = (
    callerKey: string,
    workspaceId: string,
    appRoot: string,
    versionId?: string,
  ) => {
    const others: Array<{ clear(): void }> = [];
    for (const entry of pending.values()) {
      if (entry.callerKey !== callerKey) continue;
      const sameApp =
        entry.input.workspaceId === workspaceId &&
        entry.prepared.candidate.appRoot === appRoot &&
        (versionId === undefined || entry.prepared.candidate.versionId === versionId);
      if (sameApp) entry.clear();
      else others.push(entry);
    }
    while (others.length >= MAX_PENDING_PER_CALLER) others.shift()?.clear();
  };
  const bearerWarning = (access: string) =>
    `This URL is a bearer credential at ${access} access, usable by anyone who holds it.`;
  const clearExpired = () => {
    for (const entry of pending.values())
      if (entry.signal.aborted || Date.now() - entry.createdAt > 10 * 60_000) entry.clear();
  };
  const handle = async (
    caller: Caller,
    raw: unknown,
    attribution?: ApprovalAgent | null,
    inherited?: {
      publicationId: string;
      candidate: AppPublicationCandidate;
      generation: number;
      credentialGeneration: number;
      successor?: { publicationId: string; authorityRevision: number };
    },
  ): Promise<OwnerAppPublicationResult> => {
    const agent = parseApprovalAgent(attribution);
    const input = OwnerAppPublicationRequest.parse(raw);
    const callerKey = dependencies.callerKey(caller);
    return dependencies.withWorkspaceOperation(caller, input.workspaceId, async (operation) => {
      operation.assertCurrent();
      if (shareViewIsPresent(operation.workspace.shareView)) {
        const personal = PERSONAL_APP_ACTIONS.has(input.action)
          ? await dependencies.personalPublication?.(input, callerKey, operation, agent)
          : null;
        operation.assertCurrent();
        operation.signal.throwIfAborted();
        if (personal) return personal;
        if (input.action === "verifyFrontend" && dependencies.sharedVerifyFrontend)
          return await dependencies.sharedVerifyFrontend(input, operation);
        throw new Error("Only the original workspace can publish this app.");
      }
      if (input.action === "personalFolder")
        throw new Error(
          "Personal apps are for workspaces you joined. Build apps in this workspace.",
        );
      const local = await dependencies.localPublication?.(
        input,
        callerKey,
        operation,
        agent,
        dependencies.fromWindow === true,
      );
      operation.assertCurrent();
      operation.signal.throwIfAborted();
      if (local) return local;
      if (
        input.action === "prepareLocal" ||
        input.action === "listLocal" ||
        input.action === "checkLocal" ||
        input.action === "launchLocal" ||
        input.action === "verifyFrontend" ||
        input.action === "stage" ||
        input.action === "listStaged" ||
        input.action === "approveStaged" ||
        input.action === "discardStaged" ||
        input.action === "updateIsland"
      )
        throw new Error("Local apps are unavailable. Restart dohc and try again.");
      const remote = await dependencies.remoteForWorkspace(
        operation.workspace,
        input.action === "withdraw" || input.action === "revokeCollection"
          ? { allowPaused: true }
          : undefined,
      );
      if (inherited && inherited.credentialGeneration !== remote.credentialGeneration)
        throw new Error("Your server session changed. Try again.");
      const session = credentialScopedOperation({
        assertCurrent: () => operation.assertCurrent(),
        capturedGeneration: remote.credentialGeneration,
        currentGeneration: dependencies.currentCredentialGeneration,
      });
      session.assertCurrent();
      if (input.action === "users" || input.action === "removeUser") {
        const people = `/sync/${encodeURIComponent(input.workspaceId)}/app-users/${encodeURIComponent(input.shareId)}`;
        if (input.action === "removeUser") {
          const raw = await session.run(() =>
            dependencies.relayJson(remote.credentials, `${people}/${input.appUserId}`, {
              method: "DELETE",
              signal: operation.signal,
            }),
          );
          if ((raw as { removed?: unknown } | null)?.removed !== true)
            throw new Error("No one with that appUserId signed in to this link's apps.");
          return OwnerAppPublicationResult.parse({
            kind: "appUserRemoved",
            appUserId: input.appUserId,
          });
        }
        const query = new URLSearchParams({ limit: String(input.limit) });
        if (input.afterAppUserId) query.set("afterAppUserId", input.afterAppUserId);
        const raw = await session.run(() =>
          dependencies.relayJson(remote.credentials, `${people}?${query}`, {
            signal: operation.signal,
          }),
        );
        const parsed = OwnerAppPublicationResult.safeParse({
          ...(raw as object),
          kind: "appUsers",
        });
        if (!parsed.success)
          throw new Error(
            "dohc could not read who signed in to this link's apps. dohc or the server needs an update.",
          );
        return parsed.data;
      }
      const remoteData = createRemoteDatasetData({
        workspaceId: input.workspaceId,
        ...remote,
        signal: operation.signal,
        currentCredentialGeneration: dependencies.currentCredentialGeneration,
        assertCurrent: () => operation.assertCurrent(),
        relayJson: dependencies.relayJson,
      });
      const resolveDatasetArtifacts = (binding: AppDatasetRevisionLookup) =>
        session.run(async (): Promise<{ revision: DatasetRevision; schemaSql?: string }> => {
          if (dependencies.resolveDatasetArtifacts) {
            return await dependencies.resolveDatasetArtifacts(
              operation.workspace,
              binding,
              operation.signal,
            );
          }
          if (dependencies.resolveDatasetRevision) {
            return {
              revision: await dependencies.resolveDatasetRevision(
                operation.workspace,
                binding,
                operation.signal,
              ),
            };
          }
          return await resolveRemoteDatasetArtifacts(remoteData, binding);
        });
      const resolveDatasetRevision = (binding: AppDatasetRevisionLookup) =>
        session.run(() =>
          dependencies.resolveDatasetRevision
            ? dependencies.resolveDatasetRevision(operation.workspace, binding, operation.signal)
            : resolveRemoteDatasetRevision(remoteData, binding),
        );
      const currentGrant = async (shareId: string, grantId: string) => {
        let grant;
        let cursor: string | undefined;
        const seen = new Set<string>();
        do {
          const page = RelayShareLinkListResponse.parse(
            await session.run(() =>
              dependencies.relayJson(
                remote.credentials,
                `/sync/${encodeURIComponent(input.workspaceId)}/shares/links${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
                { signal: operation.signal },
              ),
            ),
          );
          grant = page.links.find((row) => row.shareId === shareId && row.grantId === grantId);
          if (grant) break;
          cursor = page.nextCursor;
          if (cursor && seen.has(cursor))
            throw new Error("The app link listing changed. Try again.");
          if (cursor) seen.add(cursor);
        } while (cursor);
        if (!grant) throw new Error("This app link is unavailable. Choose an active link.");
        return grant;
      };
      const publishBody = (
        selection: Extract<OwnerAppPublicationRequest, { action: "prepare" }>,
        generation: number | undefined,
        candidate: unknown,
        expectedCurrentPublicationId: string | null,
      ) =>
        selection.audience === "workspace"
          ? { audience: "workspace", candidate, expectedCurrentPublicationId, agent }
          : {
              shareId: selection.shareId,
              grantId: selection.grantId,
              expectedGrantGeneration: generation,
              candidate,
              expectedCurrentPublicationId,
              agent,
            };
      /** The app's live version for this audience, which a new version replaces once it is live. */
      const liveVersion = async (
        selection: Extract<OwnerAppPublicationRequest, { action: "prepare" }>,
      ) => {
        let newest: { publicationId: string; createdAtMs: number } | null = null;
        let cursor: string | undefined;
        do {
          const query = new URLSearchParams({ appRoot: selection.appRoot });
          if (cursor) query.set("cursor", cursor);
          const raw = await session.run(() =>
            dependencies.relayJson(
              remote.credentials,
              `/sync/${encodeURIComponent(selection.workspaceId)}/app-publications?${query}`,
              { signal: operation.signal },
            ),
          );
          const page = OwnerAppPublicationResult.parse({ ...(raw as object), kind: "listed" });
          if (page.kind !== "listed") throw new Error("Invalid publication list.");
          for (const row of page.publications) {
            if (
              !row.manifestUnavailable &&
              row.active &&
              row.linkCurrent &&
              row.appRoot === selection.appRoot &&
              (selection.audience === "workspace"
                ? row.audience === "workspace"
                : row.grantId === selection.grantId) &&
              (row.createdAtMs ?? 0) >= (newest?.createdAtMs ?? -1)
            )
              newest = { publicationId: row.publicationId, createdAtMs: row.createdAtMs ?? 0 };
          }
          cursor = page.nextCursor ?? undefined;
        } while (cursor);
        return newest?.publicationId ?? null;
      };
      clearExpired();
      if (input.action === "createLink") {
        if (!isShareablePath(input.appRoot) || isSharedWithMePath(input.appRoot))
          throw new Error("Choose an app in your workspace.");
        const paths = input.paths ?? [input.appRoot];
        if (paths.some((path) => !isShareablePath(path) || isSharedWithMePath(path)))
          throw new Error("Choose shareable paths in your workspace.");
        const raw = await session.run(async () => {
          const result = await dependencies.relayJson(
            remote.credentials,
            `/sync/${encodeURIComponent(input.workspaceId)}/shares/links`,
            {
              method: "POST",
              signal: operation.signal,
              body: JSON.stringify({
                paths,
                access: input.access,
                operationId: input.operationId,
                agent,
              }),
            },
          );
          dependencies.sharesChanged(input.workspaceId);
          return result;
        });
        operation.signal.throwIfAborted();
        const row = z
          .object({
            ok: z.literal(true),
            workspaceId: z.string(),
            shareId: z.string().min(1),
            grantId: z.string().min(1),
            access: z.enum(["view", "comment", "edit"]),
            selector: z.object({ paths: z.array(z.string()), versionId: z.null() }),
            url: z.string().url().max(4096).optional(),
            urlUnavailable: z.literal(true).optional(),
          })
          .parse(raw);
        if (
          row.workspaceId !== input.workspaceId ||
          row.access !== input.access ||
          JSON.stringify([...row.selector.paths].sort()) !==
            JSON.stringify([...new Set(paths)].sort())
        )
          throw new Error("The app link selection changed.");
        const facts = {
          shareId: row.shareId,
          grantId: row.grantId,
          selector: row.selector,
          access: row.access,
          bearerWarning: bearerWarning(row.access),
        };
        if (!row.url) {
          if (!row.urlUnavailable) throw new Error("The app link result is unavailable.");
          return OwnerAppPublicationResult.parse({ kind: "urlUnavailable", ...facts });
        }
        return OwnerAppPublicationResult.parse({ kind: "linkCreated", ...facts, url: row.url });
      }
      const remember = async (
        prepared: Prepared,
        selection: Extract<OwnerAppPublicationRequest, { action: "prepare" }>,
        reactivation: { publicationId: string; authorityRevision: number } | undefined,
        audience:
          | {
              access: "view" | "comment" | "edit";
              selector: { paths: string[]; versionId: string | null } | null;
            }
          | "workspace",
        expectedCurrentPublicationId: string | null = null,
      ) => {
        session.assertCurrent();
        operation.signal.throwIfAborted();
        const candidate = prepared.candidate;
        // A moved app the owner already shared republishes as the window approved it.
        const fromWindow = dependencies.fromWindow === true || inherited !== undefined;
        const refused = appGrantRefusal("share", candidate, fromWindow);
        if (refused) throw new Error(refused.reason);
        const capabilities = await Promise.all(
          candidate.capabilities.map(async (capability) => {
            if (capability.kind !== "dataset") return capability;
            const { revision, schemaSql } = await resolveDatasetArtifacts(capability);
            const generatedOperations = hasGeneratedDatasetRevision(revision);
            const generatedSources =
              schemaSql !== undefined && hasGeneratedDatasetSources(revision, schemaSql);
            const withFields = reactivation
              ? capability
              : {
                  ...capability,
                  operations: capability.operations.map((operation) => {
                    const read = revision.definition.operations.find(
                      (read) =>
                        read.operationId === operation.operationId &&
                        read.kind === "read" &&
                        read.access === "helper",
                    );
                    if (!read || !generatedOperations) return operation;
                    const table = revision.definition.tables.find(
                      (table) => table.tableId === read.tableId,
                    )!;
                    const primary = datasetColumnFields(table).find(
                      (field) => field.sqlColumn === table.primaryKey,
                    )!;
                    if (!read.fieldIds.includes(primary.fieldId)) return operation;
                    return {
                      ...operation,
                      fields: table.fields
                        .filter((field) => read.fieldIds.includes(field.fieldId))
                        .map(({ fieldId, name }) => ({ fieldId, name })),
                    };
                  }),
                };
            return displayAppDatasetCapability(withFields, revision, generatedSources);
          }),
        );
        session.assertCurrent();
        operation.signal.throwIfAborted();
        pruneCallerPending(
          callerKey,
          selection.workspaceId,
          candidate.appRoot,
          candidate.versionId,
        );
        if (pending.size >= 8)
          throw new Error(
            "Too many apps await publication. Cancel another preparation and try again.",
          );
        const approvalId = randomUUID(),
          candidateDigest = createHash("sha256").update(JSON.stringify(candidate)).digest("hex");
        const clear = () => {
          pending.delete(approvalId);
          operation.signal.removeEventListener("abort", clear);
          clearTimeout(expiry);
        };
        const expiry = setTimeout(clear, 10 * 60_000);
        expiry.unref();
        pending.set(approvalId, {
          prepared,
          input: selection,
          candidateDigest,
          callerKey,
          signal: operation.signal,
          scope: operation.scope ?? callerKey,
          generation: remote.credentialGeneration,
          createdAt: Date.now(),
          clear,
          reactivation,
          access: audience === "workspace" ? null : audience.access,
          expectedCurrentPublicationId,
        });
        operation.signal.addEventListener("abort", clear, { once: true });
        return OwnerAppPublicationResult.parse({
          kind: "prepared",
          approvalId,
          candidateDigest,
          appRoot: candidate.appRoot,
          versionId: candidate.versionId,
          sourceRevision: candidate.sourceRevision,
          sourcePaths: candidate.inputs.map((file) => file.path),
          likelySecrets: prepared.likelySecrets,
          capabilities,
          ...(candidate.external ? { external: candidate.external } : {}),
          ...(candidate.signIn && audience !== "workspace" ? { signIn: true } : {}),
          externalNetwork: true,
          ...(audience === "workspace"
            ? { audience }
            : audience.selector
              ? {
                  audience: {
                    shareId: selection.shareId,
                    grantId: selection.grantId,
                    selector: audience.selector,
                    access: audience.access,
                  },
                }
              : {}),
        });
      };
      if (input.action === "reviewReactivation") {
        if (preparing.has(callerKey))
          throw new Error("This caller is already preparing an app. Wait for it to finish.");
        const raw = await session.run(() =>
          dependencies.relayJson(
            remote.credentials,
            `/sync/${encodeURIComponent(input.workspaceId)}/app-publications/${input.publicationId}`,
            { signal: operation.signal },
          ),
        );
        const row = raw as {
          operatorTakedown?: unknown;
          publicationId?: string;
          candidate?: unknown;
          active?: boolean;
          authorityRevision?: number;
          owner?: {
            workspaceId?: string;
            ownerUserId?: string;
            shareId?: string;
            grantId?: string;
            generation?: number;
          };
        } | null;
        if (
          !row ||
          row.publicationId !== input.publicationId ||
          row.active !== false ||
          row.owner?.workspaceId !== input.workspaceId ||
          row.owner.ownerUserId !== remote.credentials.userId ||
          !Number.isSafeInteger(row.authorityRevision) ||
          row.authorityRevision! < 1 ||
          (row.owner.grantId !== undefined &&
            (!Number.isSafeInteger(row.owner.generation) || row.owner.generation! < 1))
        )
          throw new Error(
            "This app publication cannot be republished. Refresh the publication list.",
          );
        if (row.operatorTakedown)
          throw new Error(
            "The server operator disabled this publication. Contact the server operator.",
          );
        const candidate = parseAppPublicationCandidate(row.candidate, APP_PUBLICATION_LIMITS);
        for (const dataset of candidate.capabilities)
          if (dataset.kind === "dataset")
            verifyAppDatasetCapability(dataset, (await resolveDatasetArtifacts(dataset)).revision);
        const reactivation = {
          publicationId: input.publicationId,
          authorityRevision: row.authorityRevision!,
        };
        const workspace = row.owner.grantId === undefined;
        const selection = OwnerAppPublicationRequest.parse({
          action: "prepare",
          workspaceId: input.workspaceId,
          appRoot: candidate.appRoot,
          ...(workspace
            ? { audience: "workspace" }
            : { shareId: row.owner.shareId, grantId: row.owner.grantId }),
        });
        if (selection.action !== "prepare") throw new Error("Invalid publication selection.");
        if (workspace)
          return await remember(
            { candidate, files: [], likelySecrets: [] },
            selection,
            reactivation,
            "workspace",
          );
        const grant = await currentGrant(selection.shareId!, selection.grantId!);
        if (
          grant.generation !== row.owner.generation ||
          !["view", "comment", "edit"].includes(grant.access)
        )
          throw new Error("The app link changed. Prepare the app again.");
        return await remember(
          { candidate, files: [], likelySecrets: [], generation: row.owner.generation! },
          selection,
          reactivation,
          { access: grant.access as "view" | "comment" | "edit", selector: grant.selector },
        );
      }
      if (input.action === "list") {
        if (
          input.appRoot !== undefined &&
          (!isShareablePath(input.appRoot) || isSharedWithMePath(input.appRoot))
        )
          throw new Error("Choose an app in your workspace.");
        const query = new URLSearchParams();
        if (input.appRoot !== undefined) query.set("appRoot", input.appRoot);
        if (input.cursor) query.set("cursor", input.cursor);
        const search = query.toString();
        const answer = await session.run(() =>
          dependencies.relayJsonOrUnavailable(
            remote.credentials,
            `/sync/${encodeURIComponent(input.workspaceId)}/app-publications${search ? `?${search}` : ""}`,
            { signal: operation.signal },
          ),
        );
        // The server does not publish apps for this workspace and account.
        if (answer.kind === "unavailable")
          return OwnerAppPublicationResult.parse({ kind: "listUnavailable" });
        const raw = answer.body;
        const parsed =
          raw && typeof raw === "object" && !Array.isArray(raw)
            ? OwnerAppPublicationResult.safeParse({ ...raw, kind: "listed" })
            : null;
        if (!parsed?.success)
          throw new Error(
            "dohc could not read the server's app publications. dohc or the server needs an update.",
          );
        const result = parsed.data;
        if (
          result.kind !== "listed" ||
          (input.appRoot !== undefined &&
            result.publications.some(
              (row) =>
                !row.manifestUnavailable && (row.movedToRoot ?? row.appRoot) !== input.appRoot,
            ))
        )
          throw new Error("The publication list belongs to another app.");
        return result;
      }
      if (input.action === "readiness") {
        const query = input.memberId ? `?${new URLSearchParams({ memberId: input.memberId })}` : "";
        const parsed = AppReadiness.safeParse(
          await session.run(() =>
            dependencies.relayJson(
              remote.credentials,
              `/sync/${encodeURIComponent(input.workspaceId)}/app-publications/${input.publicationId}/readiness${query}`,
              { signal: operation.signal },
            ),
          ),
        );
        if (!parsed.success || parsed.data.publicationId !== input.publicationId)
          throw new Error(
            "dohc could not read this app's readiness. dohc or the server needs an update.",
          );
        return parsed.data;
      }
      if (input.action === "withdraw") {
        const raw = await session.run(() =>
          dependencies.relayJson(
            remote.credentials,
            `/sync/${encodeURIComponent(input.workspaceId)}/app-publications/${input.publicationId}/withdraw`,
            {
              method: "POST",
              signal: operation.signal,
              body: JSON.stringify({ expectedAuthorityRevision: input.expectedAuthorityRevision }),
            },
          ),
        );
        const row = raw as {
          publicationId?: string;
          active?: boolean;
          authorityRevision?: number;
          owner?: { workspaceId?: string };
        } | null;
        if (
          !row ||
          row.publicationId !== input.publicationId ||
          row.owner?.workspaceId !== input.workspaceId ||
          row.active !== false
        )
          throw new Error("dohc could not confirm that this publication ended.");
        return OwnerAppPublicationResult.parse({
          kind: "withdrawn",
          publicationId: row.publicationId,
          authorityRevision: row.authorityRevision,
        });
      }
      if (input.action === "revokeCollection") {
        const raw = await session.run(() =>
          dependencies.relayJson(
            remote.credentials,
            `/sync/${encodeURIComponent(input.workspaceId)}/app-publications/${input.publicationId}/collection-approval`,
            {
              method: "POST",
              signal: operation.signal,
              body: JSON.stringify({
                expectedAuthorityRevision: input.expectedAuthorityRevision,
                capability: null,
              }),
            },
          ),
        );
        const row = raw as {
          publicationId?: unknown;
          authorityRevision?: unknown;
          capability?: unknown;
        } | null;
        if (
          !row ||
          row.publicationId !== input.publicationId ||
          row.capability !== null ||
          row.authorityRevision !== input.expectedAuthorityRevision + 1
        )
          throw new Error("dohc could not confirm collection access was revoked.");
        operation.signal.throwIfAborted();
        return OwnerAppPublicationResult.parse({
          kind: "collectionRevoked",
          publicationId: row.publicationId,
          authorityRevision: row.authorityRevision,
        });
      }
      if (input.action !== "prepare") {
        const entry = pending.get(input.approvalId);
        if (
          !entry ||
          entry.callerKey !== callerKey ||
          entry.scope !== (operation.scope ?? callerKey) ||
          entry.signal !== operation.signal ||
          entry.input.workspaceId !== input.workspaceId ||
          entry.generation !== remote.credentialGeneration
        )
          throw new Error("This app preparation expired. Prepare the app again.");
        if (input.action === "cancel") {
          entry.clear();
          return OwnerAppPublicationResult.parse({ kind: "cancelled" });
        }
        if (input.candidateDigest !== entry.candidateDigest)
          throw new Error("The app candidate changed. Review it again.");
        // Consume before the first upload so duplicate approvals cannot race.
        entry.clear();
        const { prepared } = entry;
        const candidate = structuredClone(prepared.candidate);
        const datasets = candidate.capabilities.filter((value) => value.kind === "dataset");
        const grants = (dataset: (typeof datasets)[number], operationId: string) =>
          dataset.operations.some((operation) => operation.operationId === operationId);
        if (input.linkReads !== undefined) {
          if (entry.reactivation)
            throw new Error("Prepare the app again to change its link access.");
          if (
            !datasets.length ||
            input.linkReads.some(
              (read) => !datasets.some((dataset) => grants(dataset, read.operationId)),
            )
          )
            throw new Error("This app has no Collection access to approve.");
          if (
            input.linkReads.some(
              (read) => datasets.filter((dataset) => grants(dataset, read.operationId)).length > 1,
            )
          )
            throw new Error(
              "Two of this app's Collections share an action, so dohc can't tell which one a link read is for. Give people with the link no reads, or use one of those Collections.",
            );
        }
        for (const dataset of datasets) {
          const reads = (input.linkReads ?? []).filter((read) => grants(dataset, read.operationId));
          if (reads.length) dataset.linkReads = reads;
          const revision = await resolveRemoteDatasetRevision(remoteData, dataset);
          const { operations: _operations, name: _name, ...binding } = dataset;
          candidate.capabilities[candidate.capabilities.indexOf(dataset)] = reads.length
            ? resolveAppDatasetCapability(binding, revision)
            : verifyAppDatasetCapability(dataset, revision);
        }
        if (
          inherited &&
          (prepared.generation !== inherited.generation ||
            !sameMovedApp(inherited.candidate, candidate))
        )
          return { kind: "cancelled" };
        const finishPublication = async (publicationId: unknown, authorityRevision: unknown) => {
          const address = (authorityRevision: number) => {
            return OwnerAppPublicationResult.parse({
              ...published,
              authorityRevision,
              ...(entry.input.audience === "workspace"
                ? {}
                : { appQuery: `?app=${String(publicationId)}` }),
              ...(entry.access
                ? { access: entry.access, bearerWarning: bearerWarning(entry.access) }
                : {}),
            });
          };
          const published = OwnerAppPublicationResult.parse({
            kind: "published",
            publicationId,
            authorityRevision,
          });
          if (published.kind !== "published") throw new Error("Invalid publication result.");
          const capability = candidate.capabilities[0];
          if (!capability) return address(published.authorityRevision);
          const datasetIds = candidate.capabilities.flatMap((value) =>
            value.kind === "dataset" ? [value.datasetId] : [],
          );
          if (datasetIds.length) {
            try {
              const raw = await session.run(() =>
                dependencies.relayJson(
                  remote.credentials,
                  `/sync/${encodeURIComponent(input.workspaceId)}/app-publications/${published.publicationId}/backend/activate`,
                  {
                    method: "POST",
                    signal: operation.signal,
                    body: JSON.stringify({ authorityRevision: published.authorityRevision }),
                  },
                ),
              );
              const activated = raw as {
                publicationId?: unknown;
                authorityRevision?: unknown;
                datasetIds?: unknown;
              } | null;
              if (
                !activated ||
                activated.publicationId !== published.publicationId ||
                activated.authorityRevision !== published.authorityRevision ||
                JSON.stringify(activated.datasetIds) !== JSON.stringify(datasetIds)
              )
                throw new Error("Collection access could not be confirmed.");
              return address(published.authorityRevision);
            } catch (error) {
              operation.signal.throwIfAborted();
              session.assertCurrent();
              if (error instanceof Error && error.name === "AbortError") throw error;
              throw new Error(
                `The app is published. ${error instanceof Error ? error.message : "Collection access could not be confirmed."} Reload the publications before trying again.`,
                { cause: error },
              );
            }
          }
          try {
            const raw = await session.run(() =>
              dependencies.relayJson(
                remote.credentials,
                `/sync/${encodeURIComponent(input.workspaceId)}/app-publications/${published.publicationId}/collection-approval`,
                {
                  method: "POST",
                  signal: operation.signal,
                  body: JSON.stringify({
                    expectedAuthorityRevision: published.authorityRevision,
                    capability,
                  }),
                },
              ),
            );
            const approval = raw as {
              publicationId?: unknown;
              authorityRevision?: unknown;
              capability?: unknown;
            } | null;
            if (
              !approval ||
              approval.publicationId !== published.publicationId ||
              approval.authorityRevision !== published.authorityRevision + 1 ||
              JSON.stringify(parseAppCollectionCapability(approval.capability)) !==
                JSON.stringify(capability)
            )
              throw new Error("Collection approval changed.");
            return address(Number(approval.authorityRevision));
          } catch (error) {
            operation.signal.throwIfAborted();
            session.assertCurrent();
            if (error instanceof Error && error.name === "AbortError") throw error;
            const detail =
              error instanceof Error ? error.message : "Collection access could not be confirmed.";
            throw new Error(
              `The app is published. ${detail} Reload the publications before trying again.`,
              { cause: error },
            );
          }
        };
        const reactivate = async (target: { publicationId: string; authorityRevision: number }) => {
          const raw = await session.run(() =>
            dependencies.relayJson(
              remote.credentials,
              `/sync/${encodeURIComponent(input.workspaceId)}/app-publications/${target.publicationId}/reactivate`,
              {
                method: "POST",
                signal: operation.signal,
                body: JSON.stringify({
                  expectedAuthorityRevision: target.authorityRevision,
                  agent,
                  ...(inherited && candidate.external
                    ? { movedFromPublicationId: inherited.publicationId }
                    : {}),
                }),
              },
            ),
          );
          const row = raw as {
            publicationId?: string;
            active?: boolean;
            authorityRevision?: number;
            owner?: {
              workspaceId?: string;
              shareId?: string;
              grantId?: string;
              generation?: number;
            };
          } | null;
          if (
            !row ||
            row.publicationId !== target.publicationId ||
            row.active !== true ||
            row.owner?.workspaceId !== input.workspaceId ||
            (entry.input.audience === "workspace"
              ? row.owner.grantId !== undefined
              : row.owner.shareId !== entry.input.shareId ||
                row.owner.grantId !== entry.input.grantId ||
                row.owner.generation !== prepared.generation)
          )
            throw new Error(
              "dohc could not confirm that this app was republished. Refresh the publication list.",
            );
          return finishPublication(row.publicationId, row.authorityRevision);
        };
        if (entry.reactivation) return reactivate(entry.reactivation);
        if (inherited?.successor)
          return finishPublication(
            inherited.successor.publicationId,
            inherited.successor.authorityRevision,
          );
        const toUpload = new Set(prepared.files.map((file) => file.sha256));
        try {
          const have = (await session.run(() =>
            dependencies.relayJson(
              remote.credentials,
              `/sync/${encodeURIComponent(input.workspaceId)}/blobs/have`,
              {
                method: "POST",
                signal: operation.signal,
                body: JSON.stringify({ sha256s: [...toUpload] }),
              },
            ),
          )) as { missing?: unknown } | null;
          if (Array.isArray(have?.missing) && have.missing.every((v) => typeof v === "string"))
            for (const hash of toUpload) if (!have.missing.includes(hash)) toUpload.delete(hash);
        } catch (error) {
          operation.signal.throwIfAborted();
          session.assertCurrent();
          if (
            error instanceof RelaySessionError ||
            (error as { name?: string })?.name === "AbortError"
          )
            throw error;
        }
        for (const file of prepared.files) {
          if (!toUpload.delete(file.sha256)) continue;
          await session.run(() =>
            dependencies.upload(
              remote.credentials,
              input.workspaceId,
              file.sha256,
              file.bytes,
              operation.signal,
            ),
          );
        }
        const rawResult = await session.run(() =>
          dependencies.relayJson(
            remote.credentials,
            `/sync/${encodeURIComponent(input.workspaceId)}/app-publications`,
            {
              method: "POST",
              signal: operation.signal,
              body: JSON.stringify({
                ...publishBody(
                  entry.input,
                  prepared.generation,
                  candidate,
                  entry.expectedCurrentPublicationId,
                ),
                ...(inherited && candidate.external
                  ? { movedFromPublicationId: inherited.publicationId }
                  : {}),
              }),
            },
          ),
        );
        if (!rawResult || typeof rawResult !== "object")
          throw new Error("dohc could not read the publication result.");
        const row = rawResult as Record<string, unknown>;
        const owner = row.owner as Record<string, unknown> | undefined;
        if (
          !owner ||
          owner.workspaceId !== input.workspaceId ||
          (entry.input.audience === "workspace"
            ? owner.grantId !== undefined
            : owner.shareId !== entry.input.shareId ||
              owner.grantId !== entry.input.grantId ||
              owner.generation !== prepared.generation) ||
          JSON.stringify(row.candidate) !== JSON.stringify(candidate)
        )
          throw new Error("The app publication changed. Review it again.");
        if (row.operatorTakedown)
          throw new Error(
            "The server operator disabled this publication. Contact the server operator.",
          );
        if (row.active !== true) {
          // The same build as an earlier version, which it restores.
          if (typeof row.publicationId === "string" && typeof row.authorityRevision === "number")
            return reactivate({
              publicationId: row.publicationId,
              authorityRevision: row.authorityRevision,
            });
          throw new Error(
            "This app is already unpublished. Review it from the publication list to republish it.",
          );
        }
        return finishPublication(row.publicationId, row.authorityRevision);
      }
      if (preparing.has(callerKey))
        throw new Error("This caller is already preparing an app. Wait for it to finish.");
      pruneCallerPending(callerKey, input.workspaceId, input.appRoot);
      if (pending.size + preparing.size >= 8)
        throw new Error(
          "Too many apps await publication. Cancel another preparation and try again.",
        );
      const preparation = Symbol("app preparation");
      preparing.set(callerKey, preparation);
      const assertPreparing = () => {
        session.assertCurrent();
        if (preparing.get(callerKey) !== preparation)
          throw new Error("A newer app preparation replaced this one.");
      };
      try {
        const grant =
          input.audience === "workspace"
            ? null
            : await currentGrant(input.shareId!, input.grantId!);
        if (inherited && (grant?.generation !== inherited.generation || grant.access !== "view"))
          return { kind: "cancelled" };
        const capture = await session.run(() => dependencies.flushCapture(operation.workspace));
        const prepared = await session.run(() =>
          dependencies.withAdapter(operation.workspace, (adapter) =>
            prepareOwnerAppPublication(input, grant, {
              adapter,
              signal: operation.signal,
              assertCurrent: assertPreparing,
              compile: dependencies.compile,
              resolveDatasetRevision,
              deferredWrites: capture.deferredWrites,
            }),
          ),
        );
        if (!prepared)
          throw new Error("dohc could not capture this app. Restart dohc and try again.");
        const { candidate } = prepared;
        assertPreparing();
        const expected = await liveVersion(input);
        assertPreparing();
        const publishEnvelopeBytes = Buffer.byteLength(
          JSON.stringify(publishBody(input, prepared.generation, candidate, expected)),
          "utf8",
        );
        if (
          publishEnvelopeBytes > APP_PUBLICATION_MAX_REQUEST_BYTES ||
          prepared.files.some((file) => file.byteLength > APP_PUBLICATION_MAX_BLOB_BYTES)
        ) {
          throw new Error(
            "This app exceeds the supported publication size. Choose a smaller build.",
          );
        }
        if (!grant) return await remember(prepared, input, undefined, "workspace", expected);
        if (!["view", "comment", "edit"].includes(grant.access))
          throw new Error("This app link access is unavailable.");
        return await remember(
          prepared,
          input,
          undefined,
          { access: grant.access as "view" | "comment" | "edit", selector: grant.selector },
          expected,
        );
      } finally {
        if (preparing.get(callerKey) === preparation) preparing.delete(callerKey);
      }
    });
  };
  const follow = async (
    caller: Caller,
    workspaceId: string,
    move: ShareMove,
    options: {
      assertCurrent(): void;
      sync(): Promise<void>;
      refresh(
        links: RelayShareLinkRow[],
        credentials: CloudCredentials,
        signal: AbortSignal,
      ): Promise<void>;
    },
  ) =>
    dependencies.withWorkspaceOperation(caller, workspaceId, async (operation) => {
      options.assertCurrent();
      if (shareViewIsPresent(operation.workspace.shareView)) return;
      const { credentials, credentialGeneration } = await dependencies.remoteForWorkspace(
        operation.workspace,
      );
      const session = credentialScopedOperation({
        assertCurrent: () => {
          options.assertCurrent();
          operation.assertCurrent();
          operation.signal.throwIfAborted();
        },
        capturedGeneration: credentialGeneration,
        currentGeneration: dependencies.currentCredentialGeneration,
      });
      const request = (path: string, body?: unknown) =>
        session.run(() =>
          dependencies.relayJson(credentials, path, {
            signal: operation.signal,
            ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
          }),
        );
      const base = `/sync/${encodeURIComponent(workspaceId)}`;
      const links = async () => {
        const rows: RelayShareLinkRow[] = [];
        const named = new Set<string>();
        const seen = new Set<string>();
        let cursor: string | undefined;
        do {
          let independentGrantCursor: string | undefined;
          let next: string | undefined;
          do {
            const query = new URLSearchParams();
            if (cursor) query.set("cursor", cursor);
            if (independentGrantCursor) query.set("independentGrantCursor", independentGrantCursor);
            const page = RelayShareLinkListResponse.parse(
              await request(`${base}/shares/links?${query}`),
            );
            for (const row of page.links) {
              if (row.status !== "active" || row.revokedAtMs !== null) continue;
              if (row.access !== "view" || row.dependents.length) named.add(row.shareId);
              if (row.selector?.versionId === null) rows.push(row);
            }
            for (const grant of page.independentGrants) named.add(grant.shareId);
            next = page.nextCursor;
            independentGrantCursor = page.nextIndependentGrantCursor;
            if (seen.has(query.toString()))
              throw new Error("The app link listing changed. Try again.");
            seen.add(query.toString());
          } while (independentGrantCursor);
          cursor = next;
        } while (cursor);
        return rows.filter((row) => !named.has(row.shareId));
      };
      const publications = async () => {
        const rows = [];
        const seen = new Set<string>();
        let cursor: string | null = null;
        do {
          const body = z
            .record(z.string(), z.unknown())
            .parse(await request(`${base}/app-publications${cursor ? `?cursor=${cursor}` : ""}`));
          const page = OwnerAppPublicationResult.parse({ ...body, kind: "listed" });
          if (page.kind !== "listed") throw new Error("Invalid publication list");
          rows.push(...page.publications);
          cursor = page.nextCursor;
          if (cursor && seen.has(cursor))
            throw new Error("The publication list changed. Try again.");
          if (cursor) seen.add(cursor);
        } while (cursor);
        return rows
          .filter((row) => !row.manifestUnavailable)
          .filter((row) => row.linkCurrent && row.audience === "link");
      };
      const currentLinks = await links();
      if (!currentLinks.length) return;
      let rows = await publications();
      const sources = [move.from, ...(move.via ?? [])];
      const moving = new Map<
        string,
        { from: string; selector: NonNullable<RelayShareLinkRow["selector"]> }
      >();
      for (const { shareId, selector } of currentLinks) {
        if (!selector) continue;
        const from = sources.find(
          (source) =>
            source !== move.to &&
            selector.paths.some((path) => withinShareMove(path, source)) &&
            rows.some(
              (row) =>
                row.shareId === shareId &&
                (row.active || row.movedToRoot) &&
                withinShareMove(row.movedToRoot ?? row.appRoot, source),
            ),
        );
        if (from !== undefined) moving.set(shareId, { from, selector });
      }
      if (moving.size) await session.run(options.sync);
      for (const [shareId, { from, selector }] of moving) {
        const { to, files } = move;
        const paths = selector.paths.map((path) =>
          withinShareMove(path, from) ? to + path.slice(from.length) : path,
        );
        const expected = JSON.stringify({ paths: [...new Set(paths)].sort(), versionId: null });
        const expectedSelectorJson = JSON.stringify(selector);
        try {
          await request(`/sync/shares/${encodeURIComponent(shareId)}/move-path`, {
            from,
            to,
            files,
            expectedSelectorJson,
          });
        } catch (error) {
          if (
            !(error instanceof Error && "status" in error && error.status === 409) ||
            !(await links()).some(
              (row) => row.shareId === shareId && JSON.stringify(row.selector) === expected,
            )
          )
            throw error;
        }
      }
      if (moving.size) rows = await publications();
      const moved = new Map(move.files.map((file) => [file.path, file.sha256]));
      const available = moving.size ? await links() : currentLinks;
      await session.run(() =>
        options.refresh(
          available.filter(
            (link) =>
              moving.has(link.shareId) ||
              rows.some(
                (row) =>
                  row.shareId === link.shareId &&
                  row.movedToRoot &&
                  withinShareMove(row.movedToRoot, move.to),
              ),
          ),
          credentials,
          operation.signal,
        ),
      );
      let changed = moving.size > 0;
      for (const row of rows) {
        const appRoot = row.movedToRoot;
        if (!appRoot || !row.grantId || !withinShareMove(appRoot, move.to)) continue;
        if (!sources.some((from) => row.appRoot === from + appRoot.slice(move.to.length))) continue;
        if (
          row.operatorTakedown ||
          !available.some((link) => link.grantId === row.grantId) ||
          rows.some(
            (other) =>
              other !== row &&
              other.grantId === row.grantId &&
              other.movedToRoot === appRoot &&
              other.appRoot === row.appRoot &&
              ((other.createdAtMs ?? 0) > (row.createdAtMs ?? 0) ||
                ((other.createdAtMs ?? 0) === (row.createdAtMs ?? 0) &&
                  other.publicationId > row.publicationId)),
          )
        )
          continue;
        try {
          const old = z
            .object({
              candidate: z.unknown(),
              active: z.boolean(),
              operatorTakedown: z.unknown().optional(),
              owner: z.object({ shareId: z.string(), grantId: z.string(), generation: z.number() }),
            })
            .parse(await request(`${base}/app-publications/${row.publicationId}`));
          if (
            old.active ||
            old.operatorTakedown ||
            old.owner.shareId !== row.shareId ||
            old.owner.grantId !== row.grantId
          )
            continue;
          const candidate = parseAppPublicationCandidate(old.candidate, APP_PUBLICATION_LIMITS);
          if (
            candidate.inputs.some(
              (file) =>
                withinShareMove(file.path, candidate.appRoot) &&
                moved.get(appRoot + file.path.slice(candidate.appRoot.length)) !== file.sha256,
            )
          )
            continue;
          if (
            candidate.capabilities.some((cap) => cap.kind === "collection-create") &&
            JSON.stringify(candidate.capabilities[0]) !== JSON.stringify(row.collectionCapability)
          )
            continue;
          const successor = rows.find(
            (other) =>
              other.publicationId === row.successorPublicationId &&
              other.active &&
              !other.operatorTakedown &&
              other.authorityRevision === 1 &&
              other.grantId === row.grantId &&
              other.appRoot === appRoot,
          );
          if (row.successorPublicationId) {
            if (!successor || !candidate.capabilities.length) continue;
            const current = z
              .object({ candidate: z.unknown() })
              .parse(await request(`${base}/app-publications/${successor.publicationId}`));
            if (
              !sameMovedApp(
                candidate,
                parseAppPublicationCandidate(current.candidate, APP_PUBLICATION_LIMITS),
              )
            )
              continue;
          }
          const inherited = {
            publicationId: row.publicationId,
            candidate,
            generation: old.owner.generation,
            credentialGeneration,
            successor,
          };
          session.assertCurrent();
          const prepared = await handle(
            caller,
            { action: "prepare", workspaceId, appRoot, shareId: row.shareId, grantId: row.grantId },
            null,
            inherited,
          );
          if (prepared.kind === "cancelled") continue;
          if (prepared.kind !== "prepared") throw new Error("Invalid app preparation");
          const linkReads = candidate.capabilities.flatMap((cap) =>
            cap.kind === "dataset" ? (cap.linkReads ?? []) : [],
          );
          await handle(
            caller,
            {
              action: "approve",
              workspaceId,
              approvalId: prepared.approvalId,
              candidateDigest: prepared.candidateDigest,
              ...(linkReads.length ? { linkReads } : {}),
            },
            null,
            inherited,
          );
          changed = true;
        } catch (error) {
          session.assertCurrent();
          if (operation.signal.aborted || transientFailure(error)) throw error;
        }
      }
      return changed;
    });
  return Object.assign(handle, { follow });
}

function transientFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (
    error instanceof TypeError ||
    error instanceof RelaySessionError ||
    ["AbortError", "TimeoutError"].includes(error.name) ||
    ("status" in error &&
      typeof error.status === "number" &&
      (error.status === 401 || error.status === 429 || error.status >= 500))
  )
    return true;
  return transientFailure(error.cause);
}

function sameMovedApp(previous: AppPublicationCandidate, next: AppPublicationCandidate) {
  const inputs = new Map(
    previous.inputs.map((file) => [posix.relative(previous.appRoot, file.path), file.sha256]),
  );
  return (
    next.versionId === "main" &&
    inputs.size === next.inputs.length &&
    next.inputs.every(
      (file) => inputs.get(posix.relative(next.appRoot, file.path)) === file.sha256,
    ) &&
    diffAppCapabilities(previous, next).unchanged
  );
}

/** Electron renderer adapter. Agents call createOwnerAppPublicationHandler directly. */
export function registerOwnerAppPublicationIpc<
  Sender extends { id: number },
  Workspace extends { workspaceId: string; shareView?: unknown },
  Operation extends {
    workspace: Workspace;
    signal: AbortSignal;
    session: { generation: number };
    assertCurrent(): void;
  },
>(
  dependencies: Omit<
    Parameters<typeof createOwnerAppPublicationHandler<Sender, Workspace, Operation>>[0],
    "callerKey" | "withWorkspaceOperation" | "fromWindow"
  > & {
    registerHandler(
      channel: string,
      handler: (event: { sender: Sender }, payload: unknown) => unknown,
    ): void;
    assertTrustedSender(event: { sender: Sender }): void;
    withRendererWorkspaceOperation<Result>(
      sender: Sender,
      workspaceId: string,
      message: string,
      work: (operation: Operation) => Promise<Result>,
    ): Promise<Result>;
  },
): void {
  const handler = createOwnerAppPublicationHandler<
    Sender,
    Workspace,
    Operation & { scope: string }
  >({
    callerKey: (sender: Sender) => String(sender.id),
    fromWindow: true,
    withWorkspaceOperation: (sender, workspaceId, work) =>
      dependencies.withRendererWorkspaceOperation(
        sender,
        workspaceId,
        "Publishing stopped because this window changed workspaces.",
        async (operation) => work({ ...operation, scope: `${operation.session.generation}` }),
      ),
    ...dependencies,
  });
  dependencies.registerHandler(
    CHANNELS.publishOwnerApp,
    async (event: { sender: Sender }, raw: unknown) => {
      dependencies.assertTrustedSender(event);
      return handler(event.sender, raw);
    },
  );
}
