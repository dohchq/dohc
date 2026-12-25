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
import { CHANNELS } from "./channels";
import { appGrantRefusal, carriesAppGrant } from "@dohc/security-contract/app-grants";
import { isShareablePath } from "@dohc/security-contract/share-selector";
import { isSharedWithMePath } from "@dohc/workspace-core";
import { RelayShareLinkListResponse, type RelayShareLinkRow } from "./bridgeContract";
import { WORKSPACE_NOT_SYNCED } from "./errorWords";
import {
  OwnerAppPublicationRequest,
  OwnerAppPublicationResult,
  isPersonalAppRequest,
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
import {
  AppWaitsError,
  grantRefusal,
  sharedAccessRefusal,
  type KeptRules,
} from "../workspaces/appApproval";
import type { SettledApps } from "../notices/noticeStore";
import type { SharedAppWaits } from "../notices/sharedAppWaits";
import { chatShareSessionKey } from "../mainChatIpcHandlers";
import type { SharedAppWait } from "./bridgeContract";

/**
 * The relay's own refusal of the publication list: a 404 with its not_found body. A 403, or a 404 from something in
 * front of the relay, says nothing about whether links are live, so it stays a failure.
 */
export const publicationListUnavailable = (
  status: number,
  body: { ok?: unknown; code?: unknown } | null,
) => status === 404 && body?.ok === false && body.code === "not_found";

const PENDING_MS = 10 * 60_000;
const NOT_SYNCED =
  "This home isn't syncing. Turn on sync with dohc Drive or your own server, then deploy again.";
const NO_APP_SERVER =
  "This home's server doesn't publish apps. Turn on dohc Drive or update the server, then deploy again.";
const NIL_UUID = "00000000-0000-0000-0000-000000000000";
/** Deploy's first review, before the app's link exists. Only deploy makes one. */
type UnlinkedPrepare = {
  action: "prepare";
  workspaceId: string;
  appRoot: string;
  audience: "unlinked";
  canvas?: undefined;
  shareId?: undefined;
  grantId?: undefined;
};
const isUnlinkedPrepare = (
  input: OwnerAppPublicationRequest | UnlinkedPrepare,
): input is UnlinkedPrepare => "audience" in input && input.audience === "unlinked";
type PrepareRequest =
  | (Extract<OwnerAppPublicationRequest, { action: "prepare" }> & { audience?: undefined })
  | UnlinkedPrepare;
type LinkReads = NonNullable<
  Extract<OwnerAppPublicationRequest, { action: "approve" }>["linkReads"]
>;
type LinkVersion = Extract<
  Extract<OwnerAppPublicationResult, { kind: "listed" }>["publications"][number],
  { manifestUnavailable: false }
>;
/** What a deploy or rollback review binds, so its confirmation publishes exactly what was reviewed. */
type DeployReview = {
  action: "deploy" | "rollback";
  digest: string;
  /** The live version when reviewed, or null for a first publication. */
  current: string | null;
  /** The source revision the review was built from; a changed source refuses before createLink. */
  sourceRevision?: string;
  /** Preview-only for a first publication: no link exists yet, so confirmation creates it after rechecking. */
  firstPublish?: true;
  operationId?: string;
  linkReads?: LinkReads;
  verification?: Extract<OwnerAppPublicationResult, { kind: "deployed" }>["verification"];
};
const pick = (link: { shareId: string; grantId: string | null }) => {
  if (link.grantId === null)
    throw new Error("This app link is unavailable. Choose an active link.");
  return { shareId: link.shareId, grantId: link.grantId };
};
const changesOf = ({ unchanged: _unchanged, ...changes }: ReturnType<typeof diffAppCapabilities>) =>
  changes;

/** What a live version may still use. Its owner can narrow or end a Collection's access without changing the app. */
const heldNow = (row: LinkVersion, live: AppPublicationCandidate): AppPublicationCandidate => ({
  ...live,
  capabilities: live.capabilities.flatMap((cap): AppPublicationCandidate["capabilities"] => {
    if (cap.kind === "collection-create")
      return row.collectionCapability && row.collectionCapability !== "unavailable"
        ? [row.collectionCapability]
        : [];
    const active =
      Array.isArray(row.datasetBindings) &&
      row.datasetBindings.some((held) => held.datasetId === cap.datasetId && held.active);
    return active ? [cap] : [];
  }),
});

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
  /** A Room agent's call, which deploys only what the owner already approved. */
  inRoom?(caller: Caller): boolean;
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
    fromWindow: boolean,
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
  waits?: Pick<SharedAppWaits, "mark" | "ask" | "settle">;
  /** Which lists changed rules without giving the app more reach, as `checkKeptRules` answers. */
  keptRules?(
    workspace: Workspace,
    held: AppPublicationCandidate,
    next: AppPublicationCandidate,
    signal: AbortSignal,
  ): Promise<KeptRules>;
}) {
  type Prepared = Awaited<ReturnType<typeof prepareOwnerAppPublication>>;
  const pending = new Map<
    string,
    {
      prepared: Prepared;
      input: PrepareRequest;
      callerKey: string;
      scope: string;
      signal: AbortSignal;
      generation: number;
      candidateDigest: string;
      createdAt: number;
      clear(): void;
      access: "view" | "comment" | "edit" | null;
      reactivation?: { publicationId: string; authorityRevision: number };
      /**
       * Set on a reviewReactivation entry whose bundle was never scanned for likely secrets on this
       * computer. A rollback that would reactivate it therefore requires the owner's review.
       */
      likelySecretsUnknown?: true;
      /** The live version this one replaces, so another device's or agent's update is never silently replaced. */
      expectedCurrentPublicationId: string | null | undefined;
      /**
       * The live version an agent's approval replaces: the relay refuses atomically if Collection
       * access that version had ends during approve.
       */
      requireActiveBindingsFrom?: string;
      /** Set while deploy or rollback waits on review. Only that action confirms it. */
      deploy?: DeployReview;
    }
  >();
  type PendingEntry = typeof pending extends Map<string, infer Entry> ? Entry : never;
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
      if (entry.signal.aborted || Date.now() - entry.createdAt > PENDING_MS) entry.clear();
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
    const request = OwnerAppPublicationRequest.parse(raw);
    const callerKey = dependencies.callerKey(caller);
    const room = dependencies.inRoom?.(caller) === true;
    const since = dependencies.waits?.mark() ?? 0;
    /** Where this request shares its app, and which waiting apps its answer settles. */
    let at: (SharedAppWait & { appRoot: string }) | undefined;
    let settled: SettledApps | undefined;
    const isShared: SettledApps = (appRoot, wait) =>
      appRoot === at?.appRoot &&
      wait.reference === at.reference &&
      (wait.grantId ?? at.grantId) === at.grantId;
    // deploy and rollback run the other actions through this, in the same operation.
    const run = async (
      operation: Operation,
      input: OwnerAppPublicationRequest | UnlinkedPrepare,
    ): Promise<OwnerAppPublicationResult> => {
      operation.assertCurrent();
      if (shareViewIsPresent(operation.workspace.shareView)) {
        // Verifying names its target: a Personal app, or an app in the shared folder.
        const personal =
          !isUnlinkedPrepare(input) && isPersonalAppRequest(input)
            ? await dependencies.personalPublication?.(
                input,
                callerKey,
                operation,
                agent,
                dependencies.fromWindow === true,
              )
            : null;
        operation.assertCurrent();
        operation.signal.throwIfAborted();
        if (personal) return personal;
        if (
          input.action === "verifyFrontend" &&
          input.personal !== true &&
          dependencies.sharedVerifyFrontend
        )
          return await dependencies.sharedVerifyFrontend(input, operation);
        throw new Error("Only the original workspace can publish this app.");
      }
      if (
        input.action === "personalFolder" ||
        input.action === "offer" ||
        (input.action === "verifyFrontend" && input.personal === true)
      )
        throw new Error(
          "Personal apps are for canvases shared with you. Build apps in this workspace.",
        );
      const local = isUnlinkedPrepare(input)
        ? null
        : await dependencies.localPublication?.(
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
      const deploying = input.action === "deploy" || input.action === "rollback";
      const remote = await dependencies
        .remoteForWorkspace(
          operation.workspace,
          input.action === "withdraw" || input.action === "revokeCollection"
            ? { allowPaused: true }
            : undefined,
        )
        .catch((error: unknown) => {
          if (deploying && (error as { code?: unknown } | null)?.code === WORKSPACE_NOT_SYNCED)
            return null;
          throw error;
        });
      if (!remote) return { kind: "needsSync", reason: NOT_SYNCED };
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
      /** The candidate approve publishes: each Collection checked against its approved rules, with the link reads chosen. */
      const resolveApproval = async (
        source: AppPublicationCandidate,
        linkReads: LinkReads | undefined,
        reactivation: boolean,
      ) => {
        const candidate = structuredClone(source);
        const datasets = candidate.capabilities.filter((value) => value.kind === "dataset");
        const grants = (dataset: (typeof datasets)[number], operationId: string) =>
          dataset.operations.some((operation) => operation.operationId === operationId);
        if (linkReads !== undefined) {
          if (reactivation) throw new Error("Prepare the app again to change its link access.");
          if (
            !datasets.length ||
            linkReads.some((read) => !datasets.some((dataset) => grants(dataset, read.operationId)))
          )
            throw new Error("This app has no Collection access to approve.");
          if (
            linkReads.some(
              (read) => datasets.filter((dataset) => grants(dataset, read.operationId)).length > 1,
            )
          )
            throw new Error(
              "Two of this app's Collections share an action, so dohc can't tell which one a link read is for. Give people with the link no reads, or use one of those Collections.",
            );
        }
        for (const dataset of datasets) {
          const reads = (linkReads ?? []).filter((read) => grants(dataset, read.operationId));
          if (reads.length) dataset.linkReads = reads;
          const revision = await resolveRemoteDatasetRevision(remoteData, dataset);
          const { operations: _operations, name: _name, ...binding } = dataset;
          candidate.capabilities[candidate.capabilities.indexOf(dataset)] = reads.length
            ? resolveAppDatasetCapability(binding, revision)
            : verifyAppDatasetCapability(dataset, revision);
        }
        return candidate;
      };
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
        selection: PrepareRequest,
        generation: number | undefined,
        candidate: unknown,
        expectedCurrentPublicationId: string | null | undefined,
      ) => {
        const cas =
          expectedCurrentPublicationId === undefined ? {} : { expectedCurrentPublicationId };
        if (selection.canvas)
          return {
            audience: "canvas",
            shareId: selection.shareId,
            grantId: selection.grantId,
            expectedGrantGeneration: selection.canvas.generation,
            reference: selection.canvas.reference,
            candidate,
            ...cas,
            agent,
          };
        return {
          // The first review has no link yet. It measures the fields a new link gets, two UUIDs at
          // generation 1, so an app that passes review still fits once its link exists.
          ...(selection.audience === "unlinked"
            ? {
                shareId: NIL_UUID,
                grantId: NIL_UUID,
                expectedGrantGeneration: 1,
              }
            : {
                shareId: selection.shareId,
                grantId: selection.grantId,
                expectedGrantGeneration: generation,
              }),
          candidate,
          ...cas,
          agent,
        };
      };
      /** The app's live version for this audience, which a new version replaces once it is live. */
      const liveVersion = async (selection: PrepareRequest) =>
        (await linkVersions(selection)).live?.publicationId ?? null;
      /** The app's live version on its link, and whether the link had one before that ended. */
      const linkVersions = async (selection: PrepareRequest) => {
        let live: LinkVersion | null = null;
        let ended = false;
        // Deploy's first review has no link, so nothing is live for it yet.
        if (selection.audience === "unlinked") return { live, ended };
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
              row.manifestUnavailable ||
              !row.linkCurrent ||
              row.movedToRoot ||
              row.appRoot !== selection.appRoot ||
              row.grantId !== selection.grantId
            )
              continue;
            if (!row.active) ended = true;
            else if ((row.createdAtMs ?? 0) >= (live?.createdAtMs ?? 0)) live = row;
          }
          cursor = page.nextCursor ?? undefined;
        } while (cursor);
        return { live, ended: ended && !live };
      };
      const publishedCandidate = async (publicationId: string) =>
        parseAppPublicationCandidate(
          (
            (await session.run(() =>
              dependencies.relayJson(
                remote.credentials,
                `/sync/${encodeURIComponent(input.workspaceId)}/app-publications/${publicationId}`,
                { signal: operation.signal },
              ),
            )) as { candidate?: unknown } | null
          )?.candidate,
          APP_PUBLICATION_LIMITS,
        );
      const sharing = ({ appRoot, grantId, canvas }: PrepareRequest, live?: string | null) => {
        const place = {
          grantId: grantId ?? null,
          live: live ?? null,
          reference: canvas?.reference,
        };
        at = { appRoot, account: chatShareSessionKey(remote.credentials)!, ...place };
      };
      /** Refuses an app that gives its audience more than the live version does. Only the window may share that. */
      const assertWithinShared = async (
        audience: "link" | "canvas",
        next: AppPublicationCandidate,
        live: AppPublicationCandidate | null,
        ended: boolean,
      ) => {
        const kept =
          live &&
          (await dependencies.keptRules?.(operation.workspace, live, next, operation.signal));
        session.assertCurrent();
        operation.signal.throwIfAborted();
        const refusal = sharedAccessRefusal(audience, next, live, ended, kept ?? undefined);
        if (refusal) throw refusal;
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
        selection: PrepareRequest,
        reactivation: { publicationId: string; authorityRevision: number } | undefined,
        audience:
          | {
              access: "view" | "comment" | "edit";
              selector: { paths: string[]; versionId: string | null } | null;
            }
          | "unlinked"
          | "canvas",
        expectedCurrentPublicationId?: string | null,
      ) => {
        session.assertCurrent();
        operation.signal.throwIfAborted();
        const candidate = prepared.candidate;
        // A moved app the owner already shared republishes as the window approved it.
        const fromWindow = dependencies.fromWindow === true || inherited !== undefined;
        sharing(selection, expectedCurrentPublicationId);
        const refused = appGrantRefusal("share", candidate, fromWindow);
        if (refused) throw grantRefusal(refused, candidate);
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
        const expiry = setTimeout(clear, PENDING_MS);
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
          access: typeof audience === "string" ? null : audience.access,
          expectedCurrentPublicationId,
          // reviewReactivation produces an entry without source access, so secret state is unknown
          // on this computer. A rollback confirmation flow routes through owner review for safety.
          ...(reactivation ? { likelySecretsUnknown: true as const } : {}),
        });
        operation.signal.addEventListener("abort", clear, { once: true });
        if (audience === "canvas")
          return OwnerAppPublicationResult.parse({
            kind: "canvasPrepared",
            approvalId,
            candidateDigest,
            appRoot: candidate.appRoot,
            sourceRevision: candidate.sourceRevision,
            capabilities,
            externalNetwork: false,
            canvas: selection.canvas,
            shareId: selection.shareId,
            grantId: selection.grantId,
          });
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
          ...(candidate.signIn && audience !== "unlinked" ? { signIn: true } : {}),
          externalNetwork: true,
          ...(audience === "unlinked"
            ? {}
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
        if (row.owner.grantId === undefined)
          throw new Error("This app has no link to republish on. Publish it on a link.");
        const selection = OwnerAppPublicationRequest.parse({
          action: "prepare",
          workspaceId: input.workspaceId,
          appRoot: candidate.appRoot,
          shareId: row.owner.shareId,
          grantId: row.owner.grantId,
        });
        if (selection.action !== "prepare") throw new Error("Invalid publication selection.");
        // Capture the actual live publication now, so a deploy or rollback review that confirms
        // through approve names the right prior version to relay CAS.
        const live = await liveVersion(selection);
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
          live,
        );
      }
      if (input.action === "list") {
        if (
          input.appRoot !== undefined &&
          (!isShareablePath(input.appRoot) || isSharedWithMePath(input.appRoot))
        )
          throw new Error("Choose an app in your workspace.");
        const query = new URLSearchParams();
        if (input.canvasGrantId) query.set("canvasGrantId", input.canvasGrantId);
        if (input.appRoot !== undefined) query.set("appRoot", input.appRoot);
        if (input.cursor) query.set("cursor", input.cursor);
        const search = query.toString();
        const answer = await session.run(() =>
          dependencies
            .relayJsonOrUnavailable(
              remote.credentials,
              `/sync/${encodeURIComponent(input.workspaceId)}/app-publications${search ? `?${search}` : ""}`,
              { signal: operation.signal },
            )
            .catch((error: unknown) => {
              if (
                input.canvasGrantId &&
                error instanceof Error &&
                "status" in error &&
                error.status === 400
              )
                throw new Error("Update the sharing server to include canvas apps.");
              throw error;
            }),
        );
        // The server does not publish apps for this workspace and account.
        if (answer.kind === "unavailable")
          return OwnerAppPublicationResult.parse({ kind: "listUnavailable" });
        const raw = answer.body;
        const parsed =
          raw && typeof raw === "object" && !Array.isArray(raw)
            ? OwnerAppPublicationResult.safeParse({
                ...raw,
                kind: input.canvasGrantId ? "canvasApps" : "listed",
              })
            : null;
        if (!parsed?.success)
          throw new Error(
            "dohc could not read the server's app publications. dohc or the server needs an update.",
          );
        const result = parsed.data;
        // What people have changed since the agent asked, or the app is gone.
        const canvas = result.kind === "canvasApps" ? result.apps : null;
        const links = result.kind === "listed" ? result.publications : [];
        settled = async (under, { grantId, live, reference }) =>
          (canvas
            ? grantId === input.canvasGrantId
            : reference === undefined && (input.appRoot ?? under) === under) &&
          ((canvas
            ? live !== (canvas.find((app) => app.reference === reference)?.publicationId ?? null)
            : links.some(
                (row) =>
                  !row.manifestUnavailable &&
                  row.appRoot === under &&
                  row.grantId === (grantId ?? row.grantId) &&
                  (row.active && row.linkCurrent) === (row.publicationId !== live),
              )) ||
            (
              await dependencies
                .withAdapter(operation.workspace, (adapter) =>
                  adapter.listTextFileMetadata({
                    workspaceId: input.workspaceId,
                    versionId: "main",
                    under,
                  }),
                )
                .catch(() => null)
            )?.length === 0);
        if (result.kind === "canvasApps") return result;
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
        settled = (_appRoot, { live }) => live === input.publicationId;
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
      if (input.action === "deploy" || input.action === "rollback") {
        const { action, appRoot } = input;
        const sub = (request: object) =>
          run(
            operation,
            OwnerAppPublicationRequest.parse({ ...request, workspaceId: input.workspaceId }),
          );
        const reviewUnlinked = () =>
          run(operation, {
            action: "prepare",
            workspaceId: input.workspaceId,
            appRoot,
            audience: "unlinked",
          });
        const conflict = "Another device or agent changed this app's live version. Deploy again.";
        // This app's versions on its link, newest first, and the one live now.
        const versions = async () => {
          const rows: LinkVersion[] = [];
          const seen = new Set<string>();
          let cursor: string | null = null;
          do {
            const page = await sub({ action: "list", appRoot, ...(cursor ? { cursor } : {}) });
            if (page.kind === "listUnavailable") return null;
            if (page.kind !== "listed" || (cursor && seen.has(cursor)))
              throw new Error("The publication list changed. Try again.");
            if (cursor) seen.add(cursor);
            for (const row of page.publications)
              if (
                !row.manifestUnavailable &&
                row.audience === "link" &&
                row.appRoot === appRoot &&
                !row.movedToRoot &&
                (input.grantId === undefined ||
                  (row.shareId === input.shareId && row.grantId === input.grantId))
              )
                rows.push(row);
            cursor = page.nextCursor;
          } while (cursor);
          rows.sort((a, b) => (b.createdAtMs ?? 0) - (a.createdAtMs ?? 0));
          const live = rows.filter((row) => row.active && row.linkCurrent && !row.operatorTakedown);
          const links = [...new Set(live.map((row) => `${row.shareId}/${row.grantId}`))];
          if (links.length > 1)
            throw new Error(
              `This app is live on ${links.length} links (${links.join(", ")}). Name one with shareId and grantId.`,
            );
          return { rows, current: live[0] ?? null };
        };
        const listed = await versions();
        if (!listed) return { kind: "needsSync", reason: NO_APP_SERVER };
        const { rows, current } = listed;
        if (
          input.expectedCurrentPublicationId !== undefined &&
          input.expectedCurrentPublicationId !== current?.publicationId
        )
          throw new Error(conflict);
        if (room && (input.approvalId !== undefined || !current))
          throw new Error(
            "A Room agent can only update an app its owner already shares, with no new access. Place the app on the canvas for its owner to review.",
          );
        if (action === "rollback" && !current)
          throw new Error("This app has no live version to roll back.");
        const finish = async (entry: PendingEntry, approvalId: string, review: DeployReview) => {
          let digest = entry.candidateDigest;
          let url: string | undefined;
          if (entry.input.audience === "unlinked") {
            // First publish: verify the source still matches the reviewed candidate BEFORE createLink,
            // so a source edit or dataset revision change between review and confirmation never
            // leaves an orphaned link.
            if (review.sourceRevision) {
              const recheck = await reviewUnlinked();
              const recheckEntry =
                recheck.kind === "prepared" ? pending.get(recheck.approvalId) : null;
              if (recheckEntry) recheckEntry.clear();
              if (recheck.kind !== "prepared" || recheck.candidateDigest !== digest) {
                entry.clear();
                throw new Error("The app changed since its review. Deploy again.");
              }
            }
            // The owner confirmed the first publication, so its link is made now, once per operationId.
            entry.clear();
            const link = await sub({
              action: "createLink",
              appRoot,
              operationId: review.operationId,
            });
            if (link.kind !== "linkCreated" && link.kind !== "urlUnavailable")
              throw new Error("Invalid app link.");
            const linked = await sub({ action: "prepare", appRoot, ...pick(link) });
            if (linked.kind !== "prepared") throw new Error("Invalid app preparation.");
            if (linked.candidateDigest !== digest) {
              pending.get(linked.approvalId)?.clear();
              throw new Error("The app changed since its review. Deploy again.");
            }
            ({ approvalId, candidateDigest: digest } = linked);
            if (link.kind === "linkCreated") url = link.url;
          } else {
            // The relay enforces review.current atomically on reactivate, so no second versions() round-trip.
            if (action === "rollback") entry.expectedCurrentPublicationId = review.current;
            entry.deploy = undefined;
          }
          const published = await sub({
            action: "approve",
            approvalId,
            candidateDigest: digest,
            ...(review.linkReads ? { linkReads: review.linkReads } : {}),
          });
          if (published.kind !== "published" || !published.appQuery || !published.access)
            throw new Error("Invalid publication result.");
          const { publicationId, authorityRevision, appQuery } = published;
          if (action === "rollback")
            return OwnerAppPublicationResult.parse({
              kind: "rolledBack",
              ...{ publicationId, authorityRevision, appQuery },
              replacedPublicationId: review.current,
            });
          return OwnerAppPublicationResult.parse({
            kind: "deployed",
            first: review.current === null,
            ...{ publicationId, authorityRevision, appQuery, access: published.access },
            previousPublicationId: review.current,
            // A bearer link goes back only to the caller that created it, never to a Room.
            ...(url && !room ? { appUrl: url, bearerWarning: published.bearerWarning } : {}),
            verification: review.verification,
          });
        };
        if (input.approvalId !== undefined) {
          const entry = pending.get(input.approvalId);
          if (
            !entry?.deploy ||
            entry.deploy.action !== action ||
            entry.callerKey !== callerKey ||
            entry.scope !== (operation.scope ?? callerKey) ||
            entry.signal !== operation.signal ||
            entry.input.workspaceId !== input.workspaceId ||
            entry.prepared.candidate.appRoot !== appRoot ||
            entry.generation !== remote.credentialGeneration
          )
            throw new Error(`This review expired. Run ${action} again.`);
          if (
            input.candidateDigest !== entry.deploy.digest ||
            (input.action === "deploy" && input.operationId !== entry.deploy.operationId)
          )
            throw new Error("The app changed since its review. Review it again.");
          if (input.action === "deploy" && input.linkReads !== undefined)
            throw new Error(
              "Choose linkReads when starting deploy, not when confirming it. Review the app again.",
            );
          // A confirmation can't retarget to another link, so a shareId or grantId mismatch refuses.
          if (
            entry.input.audience === "unlinked"
              ? input.shareId !== undefined || input.grantId !== undefined
              : input.shareId !== undefined &&
                (input.shareId !== entry.input.shareId || input.grantId !== entry.input.grantId)
          )
            throw new Error("The app link changed. Review it again.");
          if ((current?.publicationId ?? null) !== entry.deploy.current) {
            entry.clear();
            throw new Error(conflict);
          }
          return await finish(entry, input.approvalId, entry.deploy);
        }
        let verification: DeployReview["verification"];
        let verifiedSourceRevision: string | undefined;
        if (input.action === "deploy") {
          const verified = await sub({ action: "verifyFrontend", appRoot });
          if (verified.kind !== "frontendVerified") throw new Error("Invalid app verification.");
          const failed = verified.diagnostics.find((value) => value.severity === "error");
          if (!verified.ok)
            throw new Error(
              `The app failed verifyFrontend at ${verified.stage}${failed ? `: ${failed.code}. ${failed.remedy}` : "."} Fix it and deploy again.`,
            );
          verification = { ok: true, diagnostics: verified.diagnostics };
          if (verified.target.kind === "candidate" && verified.target.sourceRevision)
            verifiedSourceRevision = verified.target.sourceRevision;
        }
        const link: { shareId: string; grantId: string } | null = current
          ? current.grantId
            ? { shareId: current.shareId, grantId: current.grantId }
            : null
          : input.shareId && input.grantId
            ? { shareId: input.shareId, grantId: input.grantId }
            : null;
        const firstPublishPreview = input.action === "deploy" && !current && !link;
        let reviewed: OwnerAppPublicationResult;
        if (input.action === "deploy")
          reviewed = link
            ? await sub({ action: "prepare", appRoot, ...pick(link) })
            : await reviewUnlinked();
        else {
          // The newest version this link replaced, skipping operator takedowns and stale-generation
          // rows left behind by a link reset (linkCurrent:false).
          const target = rows.find(
            (row) =>
              row.linkCurrent &&
              row.shareId === current!.shareId &&
              row.grantId === current!.grantId &&
              !row.active &&
              !row.operatorTakedown &&
              (input.publicationId === undefined
                ? (row.createdAtMs ?? 0) <= (current!.createdAtMs ?? 0)
                : row.publicationId === input.publicationId),
          );
          if (!target)
            throw new Error("This link has no earlier version of the app that can go live again.");
          reviewed = await sub({
            action: "reviewReactivation",
            publicationId: target.publicationId,
          });
        }
        if (reviewed.kind !== "prepared") throw new Error("Invalid app preparation.");
        const entry = pending.get(reviewed.approvalId)!;
        try {
          // Outside services with a workspace secret need the owner's window, whichever lane calls.
          const refused = appGrantRefusal("share", entry.prepared.candidate, false);
          if (refused) throw grantRefusal(refused, entry.prepared.candidate);
          // A first publication has no live link yet, so the workspace-audience preparation's
          // expectedCurrentPublicationId tracks a workspace publication and never a link's current.
          if (firstPublishPreview) entry.expectedCurrentPublicationId = null;
          if (
            input.action === "deploy" &&
            !firstPublishPreview &&
            entry.expectedCurrentPublicationId !== (current?.publicationId ?? null)
          )
            throw new Error(conflict);
          // Confirm the prepared source matches what verifyFrontend ran against, so a stale verification
          // can't ship the wrong bundle.
          if (
            verifiedSourceRevision !== undefined &&
            entry.prepared.candidate.sourceRevision !== verifiedSourceRevision
          )
            throw new Error("The app changed between verification and publication. Deploy again.");
          // A first-publish review becomes a link on confirm, so every captured file and every referenced
          // Collection must be inside the app root the link will cover.
          if (firstPublishPreview) {
            const outside = entry.prepared.candidate.inputs
              .map((file) => file.path)
              .filter((path) => path !== appRoot && !path.startsWith(appRoot + "/"));
            if (outside.length)
              throw new Error(
                `This app reads ${outside[0]}, outside ${appRoot}. Move it under the app folder, or share a link that covers it.`,
              );
            for (const cap of entry.prepared.candidate.capabilities) {
              if (cap.kind !== "collection-create") continue;
              const capPath = cap.collectionPath;
              if (capPath && capPath !== appRoot && !capPath.startsWith(appRoot + "/"))
                throw new Error(
                  `This app uses ${capPath}, outside ${appRoot}. Move it under the app folder, or share a link that covers it.`,
                );
            }
          }
          const live = current ? await publishedCandidate(current.publicationId) : null;
          // An update keeps the reads link holders have unless the caller chooses others. Inherited
          // reads are dropped gracefully for datasets or operations the new candidate no longer offers,
          // so the owner is prompted to re-review rather than hitting a hard refusal.
          const nextDatasetOps = new Map<string, Set<string>>();
          for (const cap of entry.prepared.candidate.capabilities)
            if (cap.kind === "dataset")
              nextDatasetOps.set(
                cap.datasetId,
                new Set(cap.operations.map((op) => op.operationId)),
              );
          const inheritedLinkReads =
            input.action === "deploy" && input.linkReads === undefined
              ? live?.capabilities.flatMap((cap) =>
                  cap.kind === "dataset"
                    ? (cap.linkReads ?? []).filter((read) =>
                        nextDatasetOps.get(cap.datasetId)?.has(read.operationId),
                      )
                    : [],
                )
              : undefined;
          const linkReads =
            input.action === "deploy" ? (input.linkReads ?? inheritedLinkReads) : undefined;
          let reads = linkReads?.length ? linkReads : undefined;
          // A dataset schema migration between live and candidate can invalidate inherited reads
          // whose fields no longer exist. Drop them so diffAppCapabilities surfaces
          // deployReview(capabilitiesChanged) instead of resolveApproval throwing.
          const inheritingOnly =
            input.action === "deploy" &&
            input.linkReads === undefined &&
            (inheritedLinkReads?.length ?? 0) > 0;
          let next;
          try {
            next = await resolveApproval(
              entry.prepared.candidate,
              reads,
              entry.reactivation !== undefined,
            );
          } catch (error) {
            if (!inheritingOnly) throw error;
            reads = undefined;
            next = await resolveApproval(
              entry.prepared.candidate,
              undefined,
              entry.reactivation !== undefined,
            );
          }
          // Checked before a review, so no one confirms what only the window may share and no link is made for it.
          await assertWithinShared(
            "link",
            next,
            live && heldNow(current!, live),
            !current &&
              rows.some((row) => row.linkCurrent && link !== null && row.grantId === link.grantId),
          );
          const changes = live && diffAppCapabilities(live, next);
          const reason = !current
            ? "firstPublish"
            : entry.prepared.likelySecrets.length ||
                (input.action === "rollback" && entry.likelySecretsUnknown)
              ? "likelySecrets"
              : !changes!.unchanged
                ? "capabilitiesChanged"
                : null;
          if (reason && room)
            throw new Error(
              `A Room agent can't publish this: ${reason}. Place the app on the canvas for its owner to review.`,
            );
          const review: DeployReview = {
            action,
            current: current?.publicationId ?? null,
            digest: createHash("sha256")
              .update(
                JSON.stringify([
                  action,
                  input.action === "deploy" ? input.operationId : null,
                  link && pick(link),
                  current?.publicationId ?? null,
                  entry.candidateDigest,
                  next,
                ]),
              )
              .digest("hex"),
            ...(input.action === "deploy" ? { operationId: input.operationId } : {}),
            ...(reads ? { linkReads: reads } : {}),
            ...(verification ? { verification } : {}),
            ...(firstPublishPreview
              ? { firstPublish: true, sourceRevision: entry.prepared.candidate.sourceRevision }
              : {}),
          };
          if (
            !reason &&
            input.action === "deploy" &&
            JSON.stringify(next) === JSON.stringify(live)
          ) {
            entry.clear();
            settled = isShared;
            return OwnerAppPublicationResult.parse({
              kind: "deployed",
              first: false,
              unchanged: true,
              publicationId: current!.publicationId,
              authorityRevision: current!.authorityRevision,
              previousPublicationId: current!.publicationId,
              appQuery: `?app=${current!.publicationId}`,
              access: entry.access,
              verification,
            });
          }
          if (!reason) return await finish(entry, reviewed.approvalId, review);
          entry.deploy = review;
          const {
            kind: _kind,
            approvalId,
            candidateDigest: _digest,
            audience,
            capabilities: reviewedCapabilities,
            ...facts
          } = reviewed;
          // The review discloses every permission confirming would grant: the resolved linkReads are
          // projected onto reviewedCapabilities so operation.display and selectable operation.fields
          // from remember() stay intact, and signIn is projected on a first-publish review whose
          // eventual audience is a link (not the workspace-shaped preparation this preview used).
          const nextLinkReadsByDatasetId = new Map<string, LinkReads>();
          for (const cap of next.capabilities)
            if (cap.kind === "dataset" && cap.linkReads?.length)
              nextLinkReadsByDatasetId.set(cap.datasetId, cap.linkReads);
          const resolvedCapabilities = reviewedCapabilities.map((cap) => {
            if (cap.kind !== "dataset") return cap;
            const linkReads = nextLinkReadsByDatasetId.get(cap.datasetId);
            return linkReads ? { ...cap, linkReads } : cap;
          });
          const previewSignIn =
            firstPublishPreview && entry.prepared.candidate.signIn ? { signIn: true as const } : {};
          return OwnerAppPublicationResult.parse({
            kind: "deployReview",
            reason,
            approvalId,
            candidateDigest: review.digest,
            review: {
              ...facts,
              capabilities: resolvedCapabilities,
              ...previewSignIn,
              ...(link ? { audience } : {}),
            },
            ...(changes && !changes.unchanged ? { changes: changesOf(changes) } : {}),
            ...(facts.likelySecrets.length ? { likelySecrets: facts.likelySecrets } : {}),
            expiresAtMs: entry.createdAt + PENDING_MS,
          });
        } catch (error) {
          entry.clear();
          throw error;
        }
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
        if (entry.deploy) throw new Error(`Confirm this review with ${entry.deploy.action}.`);
        if (entry.input.audience === "unlinked") throw new Error("Publish this app on a link.");
        if (entry.input.canvas && (room || input.linkReads !== undefined))
          throw new Error("Only the owner can include this app, without link access.");
        if (input.candidateDigest !== entry.candidateDigest)
          throw new Error("The app candidate changed. Review it again.");
        // Consume before the first upload so duplicate approvals cannot race.
        entry.clear();
        const { prepared } = entry;
        const candidate = await resolveApproval(
          prepared.candidate,
          input.linkReads,
          entry.reactivation !== undefined,
        );
        if (
          inherited &&
          (prepared.generation !== inherited.generation ||
            !sameMovedApp(inherited.candidate, candidate))
        )
          return { kind: "cancelled" };
        sharing(entry.input, entry.expectedCurrentPublicationId);
        settled = isShared;
        const address = (publicationId: unknown, authorityRevision: unknown) =>
          OwnerAppPublicationResult.parse({
            kind: "published",
            publicationId,
            authorityRevision,
            appQuery: `?app=${String(publicationId)}`,
            ...(entry.access
              ? { access: entry.access, bearerWarning: bearerWarning(entry.access) }
              : {}),
          });
        if (!dependencies.fromWindow && !inherited) {
          const shared: { live: LinkVersion | null; ended: boolean } = entry.input.canvas
            ? { live: null, ended: false }
            : await linkVersions(entry.input);
          const expected = entry.expectedCurrentPublicationId ?? null;
          if (!entry.input.canvas && (shared.live?.publicationId ?? null) !== expected)
            throw new Error("Someone shared another version of this app first. Prepare it again.");
          const live = expected && (await publishedCandidate(expected));
          await assertWithinShared(
            entry.input.canvas ? "canvas" : "link",
            candidate,
            live && shared.live ? heldNow(shared.live, live) : live || null,
            shared.ended,
          );
          if (shared.live && JSON.stringify(live) === JSON.stringify(candidate))
            return address(shared.live.publicationId, shared.live.authorityRevision);
          // The server checks again as it publishes, so access that ends meanwhile counts.
          if (shared.live && candidate.capabilities.length)
            entry.requireActiveBindingsFrom ??= shared.live.publicationId;
        }
        const finishPublication = async (publicationId: unknown, authorityRevision: unknown) => {
          const published = OwnerAppPublicationResult.parse({
            kind: "published",
            publicationId,
            authorityRevision,
          });
          if (published.kind !== "published") throw new Error("Invalid publication result.");
          const capability = candidate.capabilities[0];
          if (!capability) return address(published.publicationId, published.authorityRevision);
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
                    body: JSON.stringify({
                      authorityRevision: published.authorityRevision,
                      ...(entry.requireActiveBindingsFrom
                        ? { requireActiveBindingsFrom: entry.requireActiveBindingsFrom }
                        : {}),
                    }),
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
              return address(published.publicationId, published.authorityRevision);
            } catch (error) {
              operation.signal.throwIfAborted();
              session.assertCurrent();
              if (error instanceof Error && error.name === "AbortError") throw error;
              const detail =
                error instanceof Error
                  ? error.message
                  : "Collection access could not be confirmed.";
              throw new Error(
                entry.requireActiveBindingsFrom
                  ? detail
                  : `The app is published. ${detail} Reload the publications before trying again.`,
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
                    ...(entry.requireActiveBindingsFrom
                      ? { requireActiveBindingsFrom: entry.requireActiveBindingsFrom }
                      : {}),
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
            return address(published.publicationId, approval.authorityRevision);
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
                  ...(entry.expectedCurrentPublicationId !== undefined
                    ? { expectedCurrentPublicationId: entry.expectedCurrentPublicationId }
                    : {}),
                  ...(entry.requireActiveBindingsFrom
                    ? { requireActiveBindingsFrom: entry.requireActiveBindingsFrom }
                    : {}),
                }),
              },
            ),
          );
          const row = raw as {
            publicationId?: string;
            active?: boolean;
            pendingActivation?: boolean;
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
            (row.active !== true && row.pendingActivation !== true) ||
            row.owner?.workspaceId !== input.workspaceId ||
            row.owner.shareId !== entry.input.shareId ||
            row.owner.grantId !== entry.input.grantId ||
            row.owner.generation !== prepared.generation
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
        const rawResult = await session
          .run(() =>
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
                  ...(entry.requireActiveBindingsFrom
                    ? { requireActiveBindingsFrom: entry.requireActiveBindingsFrom }
                    : {}),
                  ...(inherited && candidate.external
                    ? { movedFromPublicationId: inherited.publicationId }
                    : {}),
                }),
              },
            ),
          )
          .catch((error: unknown) => {
            if (
              entry.input.canvas &&
              error instanceof Error &&
              "status" in error &&
              (error.status === 404 || (error.status === 409 && error.message === "conflict"))
            )
              throw new Error(
                "Check that the app has synced and this person still has access to the canvas and the app’s lists. Then review the app again.",
              );
            throw error;
          });
        if (!rawResult || typeof rawResult !== "object")
          throw new Error("dohc could not read the publication result.");
        const row = rawResult as Record<string, unknown>;
        if (entry.input.canvas)
          return OwnerAppPublicationResult.parse({
            kind: "published",
            publicationId: row.publicationId,
            authorityRevision: row.authorityRevision,
          });
        const owner = row.owner as Record<string, unknown> | undefined;
        if (
          !owner ||
          owner.workspaceId !== input.workspaceId ||
          owner.shareId !== entry.input.shareId ||
          owner.grantId !== entry.input.grantId ||
          owner.generation !== prepared.generation ||
          JSON.stringify(row.candidate) !== JSON.stringify(candidate)
        )
          throw new Error("The app publication changed. Review it again.");
        if (row.operatorTakedown)
          throw new Error(
            "The server operator disabled this publication. Contact the server operator.",
          );
        if (row.active !== true && row.pendingActivation !== true) {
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
        if (room && input.canvas) throw new Error("Only the owner can include a canvas app.");
        const grant =
          isUnlinkedPrepare(input) || input.canvas
            ? null
            : await currentGrant(input.shareId, input.grantId);
        if (inherited && (grant?.generation !== inherited.generation || grant.access !== "view"))
          return { kind: "cancelled" };
        const capture = await session.run(() => dependencies.flushCapture(operation.workspace));
        const prepared = await session.run(() =>
          dependencies.withAdapter(operation.workspace, (adapter) =>
            prepareOwnerAppPublication(input, grant, {
              adapter,
              signal: operation.signal,
              assertCurrent: assertPreparing,
              onSelected(paths, kind) {
                // A linked list's descriptor is watched for changes but isn't bundled with the app.
                if (kind === "descriptor") return;
                if (input.canvas && paths.some((path) => !path.startsWith(input.appRoot + "/")))
                  throw new Error(
                    `Keep every file of ${input.appRoot} inside its folder to share it.`,
                  );
              },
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
        if (input.canvas) {
          if (prepared.likelySecrets.length)
            throw new Error("Remove possible secrets from the app before including it.");
          if (
            carriesAppGrant(candidate) ||
            candidate.capabilities.some(
              (cap) =>
                cap.kind !== "dataset" ||
                cap.linkReads ||
                cap.createFields ||
                cap.operations.some((op) => op.access === "owner"),
            )
          )
            throw new Error(
              "Choose an app that uses only shared list actions, without sign-in, outside services or private data.",
            );
        }
        const expected = input.canvas
          ? input.canvas.expectedCurrentPublicationId
          : await liveVersion(input);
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
        if (!grant)
          return await remember(
            prepared,
            input,
            undefined,
            input.canvas ? "canvas" : "unlinked",
            expected,
          );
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
    };
    return dependencies.withWorkspaceOperation(caller, request.workspaceId, async (operation) => {
      try {
        const result = await run(operation, request);
        if (settled) await dependencies.waits?.settle(request.workspaceId, since, settled);
        return result;
      } catch (error) {
        // A Room's app waits on its canvas.
        if (at && !room && error instanceof AppWaitsError)
          await dependencies.waits?.ask(request.workspaceId, error, at);
        throw error;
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
