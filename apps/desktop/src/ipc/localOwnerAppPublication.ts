import { ISLAND_APP_ROOT } from "./bridgeConstants";
import {
  parseApprovalAgent,
  type ApprovalAgent,
} from "@dohc/security-contract/approval-provenance";
import { createHash, randomUUID } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { writableLocalHome } from "../workspaces/shareWriteGate";
import { WORKSPACE_TEXT_EDITOR_MAX_BYTES } from "../workspaces/workspaceTextLimits";
import { assertRulesOpenToCommands } from "../workspaces/actionApprovals";
import type { OwnerAppPublicationRequest } from "./ownerAppPublicationContract";
import { OwnerAppPublicationResult, type StagedAppSummary } from "@dohc/cli/app-publication";
import type { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { isShareablePath } from "@dohc/security-contract/share-selector";
import { isSharedWithMePath } from "@dohc/workspace-core";
import type {
  AppDatasetCapability,
  AppDatasetReference,
  DatasetRevision,
} from "@dohc/security-contract/dataset";
import {
  displayAppDatasetCapability,
  resolveAppDatasetCapability,
} from "@dohc/security-contract/dataset-authorization";
import { parseAppPublicationCandidate } from "@dohc/security-contract/app-publication";
import { appGrantRefusal, carriesAppGrant } from "@dohc/security-contract/app-grants";
import {
  APP_PUBLICATION_LIMITS,
  prepareLocalAppPublication,
  readLocalAppSource,
  type AppPublicationPreparationDependencies,
} from "../workspaces/ownerAppPublication";
import {
  boundedListRules,
  checkKeptRules,
  compareAccess,
  readApprovedLists,
  readGrantedLists,
  APPROVED_LISTS_WAIT_MS,
  AppWaitsError,
  grantRefusal,
  unreadRules,
  type AppApprover,
  type AppWaits,
  type ListRules,
} from "../workspaces/appApproval";
import { resolveDatasetReferences } from "../workspaces/datasetAddress";
import {
  createLocalStagedApps,
  type StagedDatasetApproved,
  type StagedRules,
} from "../workspaces/localStagedApps";
import type { ClosedAppBuild, ClosedAppBuildRequest } from "../workspaces/closedAppCompiler";
import type { LocalDatasetHost } from "../workspaces/localDatasetHost";
import { hasGeneratedDatasetSources } from "../workspaces/datasetFieldMigration";
import type { MigrateDatasetInput } from "@dohc/app-backend-runtime/dataset-host";
import { JournalError } from "@dohc/app-backend-runtime/journal";
import type { DatasetMigrationCandidate } from "@dohc/cli/dataset";
import {
  AppInspectionError,
  isDatasetServerNotFound,
  readCollectionsRefusal,
  readError,
  withErrorWords,
} from "./errorWords";
import { createDiagnosticScrubber } from "../workspaces/appFrontendVerifier";
import { MAIN_ONLY_SCHEMA_CHANGES } from "../workspaces/localPreviewStore";

export function standaloneApp(
  appRoot: string,
  { candidate, likelySecrets }: Awaited<ReturnType<typeof prepareLocalAppPublication>>,
) {
  return (
    candidate.versionId === "main" &&
    candidate.appRoot === appRoot &&
    candidate.entryPath === appRoot + "/index.html" &&
    !candidate.capabilities.length &&
    !carriesAppGrant(candidate) &&
    !likelySecrets.length &&
    candidate.inputs.every(
      ({ path }) => path.startsWith(appRoot + "/") && path !== appRoot + "/app.publish.json",
    )
  );
}

export const candidateDigest = (
  candidate: Awaited<ReturnType<typeof prepareLocalAppPublication>>["candidate"],
) => createHash("sha256").update(JSON.stringify(candidate)).digest("hex");

type SourceAdapter = AppPublicationPreparationDependencies["adapter"];

/** The CLI's caller key. Agents use this door, so it never counts as the dohc window. */
export const localOwnerCliCaller = (workspaceId: string) => `local-owner-cli:${workspaceId}`;

// The compiler reports quirks mode for some malformed declarations too.
// Offer a checked edit only for a static UTF-8 entry starting with an element.
function missingDoctypeHash(
  request: ClosedAppBuildRequest | undefined,
  appRoot: string,
  error: unknown,
) {
  const entry = appRoot + "/index.html";
  if (
    request?.entryPath !== entry ||
    !(error instanceof Error) ||
    error.message !== "Add <!doctype html> at the start of " + entry + "." ||
    request.inputs.some((file) => file.path === appRoot + "/app.publish.json")
  )
    return;
  const file = request.inputs.find((file) => file.path === entry);
  if (
    !file ||
    file.bytes.length + "<!doctype html>\r\n".length > WORKSPACE_TEXT_EDITOR_MAX_BYTES ||
    !isUtf8(file.bytes) ||
    file.bytes.includes(0)
  )
    return;
  const text = new TextDecoder().decode(file.bytes);
  if (/^\s*<[a-z]/i.test(text) && !/<!\s*doctype/i.test(text)) return file.sha256;
}

const SOURCE_UNREAD = "dohc could not read this app's source.";

/** How this device's approval of an app compares with its source now. A null source was not read. */
export function localReview(
  approval: { sourceRevision: string } | null,
  source: { sourceRevision: string } | null,
): "unapproved" | "unchecked" | "approved" | "changed" {
  if (!approval) return "unapproved";
  if (!source) return "unchecked";
  return source.sourceRevision === approval.sourceRevision ? "approved" : "changed";
}

// A Collection the app binds that no one has created yet. Only a staged review creates it.
export function collectionNotSetUp(error: unknown): boolean {
  return (
    (error instanceof JournalError &&
      error.code === "conflict" &&
      error.message === "This Collection is not set up yet.") ||
    isDatasetServerNotFound(error)
  );
}

export function createLocalOwnerAppPublicationHandler<
  Workspace extends { workspaceId: string; rootPath?: string; attachmentId?: symbol },
  Operation extends {
    workspace: Workspace;
    signal: AbortSignal;
    session?: { generation: number };
    scope?: string;
    assertCurrent(): void;
  },
>(deps: {
  datasetForWorkspace(
    workspace: Workspace,
    signal: AbortSignal,
  ): Promise<
    {
      apps: Pick<
        LocalDatasetHost["apps"],
        "activate" | "approval" | "checkApproval" | "has" | "list" | "withdraw"
      > &
        Partial<Pick<LocalDatasetHost["apps"], "heldApp" | "history" | "readHistory">>;
    } & Partial<Omit<LocalDatasetHost, "apps">>
  >;
  /** The Collection's approved rules, from wherever the workspace keeps its Collections. */
  approvedArtifacts?(
    workspace: Workspace,
    datasetId: string,
    signal: AbortSignal,
  ): Promise<{ revision: DatasetRevision; schemaSql: string; active: boolean }>;
  /** The Collections' rules and their saved revisions, to tell a harmless rule change from one that adds reach. */
  listRules?(workspace: Workspace, signal: AbortSignal): Promise<ListRules>;
  /** A Personal app's Collection access, from what the member's own grant shows. */
  datasetCapability?(
    workspace: Workspace,
    reference: AppDatasetReference,
    datasetId: string,
    alias: string | undefined,
    signal: AbortSignal,
  ): Promise<AppDatasetCapability>;
  /** Keeps what an app waits for a person to allow, or null once it waits no more. It never fails. */
  waits?(workspaceId: string, appRoot: string, asks: AppWaits | null): Promise<void>;
  /** Reads the app's files from somewhere other than the workspace, as a Personal app's folder. */
  appSource?(workspace: Workspace, adapter: VersionedLiveAdapter): SourceAdapter;
  /** Optional migration authority for workspaces whose Collections live on a server or locally. */
  migrationAuthority?(
    workspace: Workspace,
    signal: AbortSignal,
  ): Promise<{
    approvedArtifacts(datasetId: string): Promise<StagedDatasetApproved>;
    prepareMigrationCandidate(input: MigrateDatasetInput): Promise<DatasetMigrationCandidate>;
    approveMigrationCandidate(input: {
      workspaceId: string;
      datasetId: string;
      candidateId: string;
      checkpointSha256: string;
      approvalAgent?: ApprovalAgent | null;
      signal?: AbortSignal;
    }): Promise<{
      revision: DatasetRevision;
      cursor: import("@dohc/app-backend-runtime/journal").DatasetCursor;
    }>;
    discardMigrationCandidate(input: {
      workspaceId: string;
      datasetId: string;
      candidateId: string;
      signal?: AbortSignal;
    }): Promise<unknown>;
  }>;
  flushCapture(workspace: Workspace): Promise<{ deferredWrites: readonly string[] }>;
  withAdapter<T>(
    workspace: Workspace,
    work: (adapter: VersionedLiveAdapter) => Promise<T>,
  ): Promise<T | null>;
  compile(request: ClosedAppBuildRequest, signal: AbortSignal): Promise<ClosedAppBuild>;
  launchLocalDataset?(
    workspace: Workspace,
    publicationId: string,
    signal: AbortSignal,
  ): Promise<string>;
  verifyFrontend?(
    workspace: Workspace,
    input: Extract<OwnerAppPublicationRequest, { action: "verifyFrontend" }> & {
      versionId: string;
    },
    operation: Operation,
  ): Promise<OwnerAppPublicationResult>;
  /** Checks for, or applies and stages, an update of the workspace's Workshop Island. */
  islandUpdate?(
    operation: Operation,
    apply: boolean,
    stage: (migrations?: Record<string, string>) => Promise<StagedAppSummary>,
  ): Promise<OwnerAppPublicationResult>;
}) {
  type Prepared = Awaited<ReturnType<typeof prepareLocalAppPublication>>;
  const pending = new Map<
    string,
    {
      prepared: Prepared;
      workspaceId: string;
      callerKey: string;
      scope: string;
      signal: AbortSignal;
      digest: string;
      expectedAuthorityRevision?: number;
      /** Main's approval its review was compared with, by revision. A person approves only against that one. */
      approvalRevision?: number;
      restoring: boolean;
      direct: boolean;
      clear(): void;
    }
  >();
  const preparing = new Set<string | symbol>();
  // All views of this first approval must launch the inspected files, even if the
  // source changed while Open was in flight. A later approval or attachment is independent.
  const direct = new WeakMap<AbortSignal, Map<string, number>>();
  const MAX_PENDING_PER_CALLER = 2;
  const pruneCallerPending = (
    callerKey: string,
    workspaceId: string,
    appRoot: string,
    versionId: string,
  ) => {
    const others: Array<{ clear(): void }> = [];
    for (const entry of pending.values()) {
      if (entry.callerKey !== callerKey) continue;
      if (
        entry.workspaceId === workspaceId &&
        entry.prepared.candidate.appRoot === appRoot &&
        entry.prepared.candidate.versionId === versionId
      ) {
        entry.clear();
      } else {
        others.push(entry);
      }
    }
    while (others.length >= MAX_PENDING_PER_CALLER) others.shift()?.clear();
  };
  const handle = async (
    input: OwnerAppPublicationRequest,
    callerKey: string,
    operation: Operation,
    attribution?: ApprovalAgent | null,
    /** True only from the window's own registration. */
    fromWindow = false,
    room?: import("../cli/canvas").RoomBuild,
    /** The rules one check of the app reads, shared by all it compares. */
    rules?: ListRules,
  ): Promise<OwnerAppPublicationResult | null> => {
    const agent = parseApprovalAgent(attribution);
    if (room) {
      room.check();
      if (!agent || !["prepareLocal", "approve", "cancel"].includes(input.action))
        throw new Error("A Room can only open its own new local apps.");
    }
    if (
      input.action !== "prepareLocal" &&
      input.action !== "listLocal" &&
      input.action !== "checkLocal" &&
      input.action !== "launchLocal" &&
      input.action !== "verifyFrontend" &&
      input.action !== "stage" &&
      input.action !== "listStaged" &&
      input.action !== "approveStaged" &&
      input.action !== "discardStaged" &&
      input.action !== "approve" &&
      input.action !== "cancel" &&
      input.action !== "withdraw" &&
      input.action !== "revokeCollection" &&
      input.action !== "reviewReactivation" &&
      input.action !== "updateIsland"
    )
      return null;
    const current = () => {
      operation.signal.throwIfAborted();
      operation.assertCurrent();
      room?.check();
    };
    const appSource = (adapter: VersionedLiveAdapter): SourceAdapter =>
      deps.appSource?.(operation.workspace, adapter) ?? adapter;
    const workspaceId = operation.workspace.workspaceId;
    const settled = (candidate: Pick<Candidate, "appRoot" | "versionId">) =>
      candidate.versionId === "main"
        ? deps.waits?.(workspaceId, candidate.appRoot, null)
        : undefined;
    type Apps = Awaited<ReturnType<typeof deps.datasetForWorkspace>>["apps"];
    type Candidate = Parameters<Apps["checkApproval"]>[0];
    const openRules = async (signal: AbortSignal) => {
      if (!deps.listRules) throw new Error("Collection rules are unavailable here.");
      return deps.listRules(operation.workspace, signal);
    };
    // Who approves, with what it takes to compare the app with Main's approval. The store decides as it commits.
    const approver = async (
      apps: Apps,
      candidate: Candidate,
      { restoring = false, staged }: { restoring?: boolean; staged?: StagedRules } = {},
    ): Promise<AppApprover> => {
      if (fromWindow) return { agent, window: true };
      if (room) return { agent, roomLists: room.created };
      const by = { agent, ...(restoring ? { restoring: true as const } : {}) };
      // Without a way to read rules, as for Personal apps, the store decides on the app alone.
      if (!deps.listRules) return by;
      const { kept, unread } = await checkKeptRules(
        apps.approval(candidate.appRoot).active,
        candidate,
        () => openRules(operation.signal),
        staged,
      );
      current();
      if (unread.length)
        throw new Error(`${unreadRules(unread)} Try again, or ask a person to approve it in dohc.`);
      return { ...by, keptRules: kept };
    };
    // What a review shows and the approval it was compared with, read at one moment. It shows no change when the
    // rules it needs couldn't be read.
    const compareApp = async (
      apps: Apps,
      candidate: Candidate,
      rules: ListRules,
      staged?: StagedRules,
    ) => {
      const { active, revision: approvalRevision } = apps.approval(candidate.appRoot);
      if (!active) return { approvalRevision };
      const { kept, unread } = await checkKeptRules(active, candidate, async () => rules, staged);
      current();
      return {
        approvalRevision,
        // Personal apps have no rules to read, now or on another try, so changed ones show as a change.
        ...(unread.length && deps.listRules
          ? {}
          : { change: compareAccess(active, candidate, kept) }),
      };
    };
    // A person approves what their review showed. The store checks the same revision again as it commits.
    const assertCompared = (apps: Apps, appRoot: string, approvalRevision: number | undefined) => {
      if (apps.approval(appRoot).revision !== approvalRevision)
        throw new Error(
          "This app's approval changed since you opened this review. Check what the app asks for now, then approve it.",
        );
    };
    const assertRulesCurrent = async (candidate: Candidate) => {
      for (const cap of candidate.capabilities) {
        if (cap.kind !== "dataset" || !deps.approvedArtifacts) continue;
        const { revision } = await deps.approvedArtifacts(
          operation.workspace,
          cap.datasetId,
          operation.signal,
        );
        current();
        if (revision.revisionSha256 !== cap.revisionSha256)
          throw new Error(
            `The rules of ${cap.name} changed since you opened this review. Check what the app asks for now, then approve it.`,
          );
      }
    };
    // Staged reviews live under the workspace's root, on Main, and never for Personal apps.
    type Listed = { stages: readonly StagedAppSummary[]; incomplete?: true | undefined };
    const stagesOf = async (appRoot: string, rules: ListRules): Promise<Listed> => {
      if (deps.appSource || !operation.workspace.rootPath) return { stages: [] };
      const list = { action: "listStaged", workspaceId, appRoot } as const;
      const listed = await handle(list, callerKey, operation, null, false, undefined, rules);
      return listed?.kind === "stagedListed" ? listed : { stages: [] };
    };
    const door = deps.appSource ? "member" : "approve";
    // Whether an agent still can't approve what an app asks for, in its source or a staged review. One that couldn't
    // be compared counts.
    type Asked = Pick<Candidate, "external" | "workSummary" | "agent" | "signIn">;
    const needsPerson = (
      app: Asked & { capabilities: readonly unknown[] },
      { change, approvalRevision }: Partial<StagedAppSummary>,
    ) =>
      !!appGrantRefusal(door, app, false) ||
      (change
        ? change.adds.length > 0
        : approvalRevision !== 0 || app.capabilities.length > 0 || !!app.signIn);
    // The source needs no one, so the notice goes unless a staged review does.
    const settleSource = async (appRoot: string, found?: Listed) => {
      const rules = boundedListRules(openRules, operation.signal);
      const listed = found ?? (await stagesOf(appRoot, rules).catch(() => null));
      if (
        listed &&
        !listed.incomplete &&
        listed.stages.every((stage) => !needsPerson(stage, stage))
      )
        await settled({ appRoot, versionId: "main" });
    };
    // Whether the app's paths lead to other lists than its approval names, as after one list replaced another.
    const usesOtherLists = async (held: Candidate, references: readonly AppDatasetReference[]) => {
      const approved = new Set(
        held.capabilities.flatMap((cap) => (cap.kind === "dataset" ? [cap.datasetId] : [])),
      );
      const found = await deps
        .withAdapter(operation.workspace, (adapter) =>
          resolveDatasetReferences(adapter, workspaceId, references, operation.signal),
        )
        // Preparing the app says what is wrong with a path that leads nowhere.
        .catch(() => null);
      return !!found?.some((datasetId) => datasetId !== undefined && !approved.has(datasetId));
    };
    // A Personal app's access to one list now. It fails when that access no longer covers the app.
    const grantedNow =
      deps.datasetCapability &&
      (({ datasetId, operationIds, alias }: AppDatasetCapability, signal: AbortSignal) =>
        deps.datasetCapability!(
          operation.workspace,
          { kind: "dataset", datasetId, operationIds },
          datasetId,
          alias,
          signal,
        ));
    const activeVersionId = async () =>
      // Personal apps open on Main only.
      deps.appSource
        ? "main"
        : ((
            await deps.withAdapter(operation.workspace, (adapter) =>
              adapter.getActiveVersion({ workspaceId }),
            )
          )?.id ?? "main");
    const resolveVersion = async (versionId: string | undefined) => {
      if (deps.appSource) {
        if (versionId !== undefined && versionId !== "main")
          throw new Error("Personal apps open on Main only.");
        return "main";
      }
      if (versionId === undefined) return activeVersionId();
      if (versionId === "main") return versionId;
      const versions = await deps.withAdapter(operation.workspace, (adapter) =>
        adapter.listVersions({ workspaceId }),
      );
      current();
      if (!versions?.some((version) => version.id === versionId))
        throw new Error(
          "dohc could not find this version. Choose one from Versions and try again.",
        );
      return versionId;
    };
    current();
    if (input.action === "updateIsland") {
      if (!deps.islandUpdate) return null;
      const result = await deps.islandUpdate(operation, !input.check, async (migrations) => {
        const staged = await handle(
          { action: "stage", workspaceId, appRoot: ISLAND_APP_ROOT, migrations },
          callerKey,
          operation,
        );
        if (staged?.kind !== "staged") throw new Error("dohc could not stage the island's update.");
        return staged.stage;
      });
      current();
      return OwnerAppPublicationResult.parse(result);
    }
    if (
      (input.action === "stage" || input.action === "approveStaged") &&
      (await activeVersionId()) !== "main"
    )
      throw new Error(MAIN_ONLY_SCHEMA_CHANGES);
    if (
      input.action === "stage" ||
      input.action === "listStaged" ||
      input.action === "approveStaged" ||
      input.action === "discardStaged"
    ) {
      const rootPath = operation.workspace.rootPath;
      if (!rootPath) throw new Error("Staged app reviews are unavailable for this workspace.");
      const reviewed = input.action === "approveStaged" ? input.approvalRevision : undefined;
      const openStaged = async (needsAuthority: boolean) => {
        const local = await deps.datasetForWorkspace(operation.workspace, operation.signal);
        current();
        const migration =
          needsAuthority && deps.migrationAuthority
            ? await deps.migrationAuthority(operation.workspace, operation.signal)
            : null;
        current();
        const useServerAuthority = local.appHostKind
          ? local.appHostKind() === "server" && !!migration
          : !!migration;
        const tryApprovedArtifacts = async (datasetId: string) => {
          try {
            if (useServerAuthority && migration) {
              if (local.keptDatasetIds?.().includes(datasetId))
                throw new Error(
                  "All Collections used by this app must be active on the same host.",
                );
              return await migration.approvedArtifacts(datasetId);
            }
            if (!local.approvedArtifacts) return null;
            return local.approvedArtifacts(datasetId);
          } catch (error) {
            if (collectionNotSetUp(error)) return null;
            throw error;
          }
        };
        return createLocalStagedApps({
          workspaceId: operation.workspace.workspaceId,
          workspaceRoot: rootPath,
          attachmentId: operation.workspace.attachmentId,
          assertCurrent: current,
          compile: deps.compile,
          preflightCreate: async (preflightInput) => {
            if (!local.preflightCreate)
              throw new Error("Collection preflight is unavailable on this device.");
            await local.preflightCreate(preflightInput);
          },
          tryApprovedArtifacts,
          prepareCreate: async (createInput) => {
            if (!local.prepare)
              throw new Error("Collection creation is unavailable on this device.");
            return local.prepare(createInput);
          },
          approveCreate: async (approveInput) => {
            if (!local.approve)
              throw new Error("Collection approval is unavailable on this device.");
            return local.approve(approveInput);
          },
          discardCreate: (preparationId) => {
            local.discard?.(preparationId);
          },
          prepareMigrationCandidate: async (migrationInput) => {
            if (useServerAuthority && migration)
              return migration.prepareMigrationCandidate(migrationInput);
            if (!local.prepareMigrationCandidate)
              throw new Error("Collection updates are unavailable on this device.");
            return local.prepareMigrationCandidate(migrationInput);
          },
          approveMigrationCandidate: async (migrationInput) => {
            if (useServerAuthority && migration)
              return migration.approveMigrationCandidate(migrationInput);
            if (!local.approveMigrationCandidate)
              throw new Error("Collection updates are unavailable on this device.");
            return local.approveMigrationCandidate(migrationInput);
          },
          discardMigrationCandidate: async (migrationInput) => {
            if (useServerAuthority && migration)
              return migration.discardMigrationCandidate(migrationInput);
            if (local.discardMigrationCandidate)
              return local.discardMigrationCandidate(migrationInput);
          },
          admitApp: async (candidate, staged) => {
            // Anyone may name the approval they reviewed. A person's window must.
            if (fromWindow || reviewed !== undefined)
              assertCompared(local.apps, candidate.appRoot, reviewed);
            // Before any Collection changes, so a refusal leaves all of them as they were.
            if (!fromWindow)
              for (const [datasetId, { revision }] of staged) {
                const approved = (await tryApprovedArtifacts(datasetId))?.revision;
                if (approved && approved.revisionSha256 !== revision.revisionSha256)
                  assertRulesOpenToCommands(approved.definition);
              }
            const by = await approver(local.apps, candidate, { staged });
            local.apps.checkApproval(candidate, by);
            return by;
          },
          compareApp: (candidate, staged) =>
            compareApp(
              local.apps,
              candidate,
              (rules ??= boundedListRules(openRules, operation.signal)),
              staged,
            ),
          activateApp: async (prepared, signal, by) => {
            const approved = await local.apps.activate(prepared, signal, by, reviewed);
            await settled(prepared.candidate);
            return approved;
          },
          withExclusiveDatasets: local.withExclusiveDatasets
            ? (datasetIds, signal, work) =>
                local.withExclusiveDatasets!(datasetIds, signal, (exclusive) =>
                  work({
                    approveCreate: (approveInput) => exclusive.approve(approveInput),
                    ...(useServerAuthority
                      ? {}
                      : {
                          approveMigrationCandidate: (migrationInput) =>
                            exclusive.approveMigrationCandidate(migrationInput),
                        }),
                  }),
                )
            : undefined,
        });
      };
      if (input.action === "listStaged") {
        if (
          input.appRoot !== undefined &&
          (!isShareablePath(input.appRoot) || isSharedWithMePath(input.appRoot))
        )
          throw new Error("Choose an app in your workspace.");
        const staged = await openStaged(false);
        let incomplete = false;
        const stages = await staged.list(input.appRoot, () => (incomplete = true));
        current();
        return OwnerAppPublicationResult.parse({
          kind: "stagedListed",
          stages,
          ...(incomplete ? { incomplete } : {}),
        });
      }
      if (input.action === "discardStaged") {
        const staged = await openStaged(false);
        await staged.discard(input.stageId);
        current();
        return OwnerAppPublicationResult.parse({
          kind: "stagedDiscarded",
          stageId: input.stageId.toLowerCase(),
        });
      }
      if (input.action === "approveStaged") {
        const staged = await openStaged(true);
        const result = await staged.approve({
          stageId: input.stageId,
          reviewDigest: input.reviewDigest,
          agent,
          signal: operation.signal,
          fromWindow,
        });
        current();
        return OwnerAppPublicationResult.parse({ kind: "stagedApproved", ...result });
      }
      if (!isShareablePath(input.appRoot) || isSharedWithMePath(input.appRoot))
        throw new Error("Choose an app in your workspace.");
      const capture = await deps.flushCapture(operation.workspace);
      current();
      const staged = await openStaged(true);
      const stage = await deps.withAdapter(operation.workspace, (adapter) =>
        staged.stage({
          appRoot: input.appRoot,
          migrations: input.migrations,
          deferredWrites: capture.deferredWrites,
          adapter,
          signal: operation.signal,
        }),
      );
      current();
      if (!stage) throw new Error("dohc could not capture this app. Restart dohc and try again.");
      return OwnerAppPublicationResult.parse({ kind: "staged", stage });
    }
    if (input.action === "verifyFrontend") {
      if (!deps.verifyFrontend)
        throw new Error("App frontend verification is unavailable. Restart dohc and try again.");
      const versionId = await resolveVersion(input.versionId);
      current();
      const result = await deps.verifyFrontend(
        operation.workspace,
        { ...input, versionId },
        operation,
      );
      current();
      return OwnerAppPublicationResult.parse(result);
    }
    if (input.action === "withdraw" || input.action === "revokeCollection") {
      const local = await deps.datasetForWorkspace(operation.workspace, operation.signal);
      current();
      // Other IDs belong to the sync service. A local app has no access to revoke apart from its approval.
      if (!local.apps.has(input.publicationId)) return null;
      const held = local.apps.heldApp?.(input.publicationId);
      const result = await local.apps.withdraw(
        input.publicationId,
        input.expectedAuthorityRevision,
      );
      if (held) await settled(held);
      current();
      return OwnerAppPublicationResult.parse(
        input.action === "revokeCollection" && result.kind === "withdrawn"
          ? { ...result, kind: "collectionRevoked" }
          : result,
      );
    }
    if (input.action === "launchLocal") {
      const dataset = await deps.datasetForWorkspace(operation.workspace, operation.signal);
      current();
      if (!dataset.apps.has(input.publicationId))
        throw new Error("This app is not approved on this device. Prepare it again.");
      const launch = deps.launchLocalDataset;
      if (!launch) throw new Error("Local app launch is unavailable. Restart dohc and try again.");
      const url = await launch(operation.workspace, input.publicationId, operation.signal);
      current();
      const parsed = new URL(url);
      if (
        parsed.protocol !== "http:" ||
        parsed.hostname !== "127.0.0.1" ||
        !parsed.port ||
        parsed.username ||
        parsed.password
      )
        throw new Error("The local app launcher returned an invalid address.");
      return OwnerAppPublicationResult.parse({
        kind: "localLaunched",
        publicationId: input.publicationId,
        url,
      });
    }
    if (input.action === "approve" || input.action === "cancel") {
      const entry = pending.get(input.approvalId);
      if (!entry) return null;
      if (
        entry.workspaceId !== input.workspaceId ||
        entry.callerKey !== callerKey ||
        entry.scope !== (operation.scope ?? callerKey) ||
        entry.signal !== operation.signal
      )
        throw new Error("This local app preparation expired. Prepare it again.");
      if (input.action === "cancel") {
        entry.clear();
        return { kind: "cancelled" };
      }
      if (entry.direct) entry.clear();
      if (input.candidateDigest !== entry.digest)
        throw new Error("The app candidate changed. Review it again.");
      if (entry.expectedAuthorityRevision !== undefined && (await activeVersionId()) !== "main")
        throw new Error(
          entry.expectedAuthorityRevision === 0
            ? "To open this app, ask your agent to switch to Main, or run dohc version switch main."
            : "To restore an earlier app version, ask your agent to switch to Main, or run dohc version switch main.",
        );
      if (!entry.direct) entry.clear();
      const local = await deps.datasetForWorkspace(operation.workspace, operation.signal);
      current();
      if (entry.direct) {
        const { appRoot } = entry.prepared.candidate;
        const reviews = await handle(
          { action: "listStaged", workspaceId, appRoot },
          callerKey,
          operation,
        );
        current();
        if (
          !fromWindow ||
          !writableLocalHome(operation.workspace) ||
          reviews?.kind !== "stagedListed" ||
          reviews.stages.length ||
          local.apps.list(appRoot, "main").length
        )
          throw new Error("Check App access before opening this app.");
      }
      const { candidate } = entry.prepared;
      const expected =
        entry.expectedAuthorityRevision ?? (fromWindow ? entry.approvalRevision : undefined);
      if (fromWindow) {
        await assertRulesCurrent(candidate);
        assertCompared(local.apps, candidate.appRoot, expected);
      }
      const by = await approver(local.apps, candidate, { restoring: entry.restoring });
      const result =
        expected === undefined
          ? await local.apps.activate(entry.prepared, operation.signal, by)
          : await local.apps.activate(entry.prepared, operation.signal, by, expected, room?.check);
      if (entry.direct) {
        const pins = direct.get(operation.signal) ?? new Map<string, number>();
        pins.set(result.publicationId, result.authorityRevision);
        direct.set(operation.signal, pins);
      }
      if (candidate.versionId === "main") await settleSource(candidate.appRoot);
      current();
      return OwnerAppPublicationResult.parse({
        kind: "published",
        publicationId: result.publicationId,
        authorityRevision: result.authorityRevision,
        local: true,
      });
    }
    let storedHistory: ReturnType<NonNullable<LocalDatasetHost["apps"]["readHistory"]>> = null;
    if (input.action === "reviewReactivation") {
      const local = await deps.datasetForWorkspace(operation.workspace, operation.signal);
      current();
      storedHistory = local.apps.readHistory?.(input.publicationId) ?? null;
      if (!storedHistory) return null;
      if ((await activeVersionId()) !== "main")
        throw new Error(
          "To restore an earlier app version, ask your agent to switch to Main, or run dohc version switch main.",
        );
    }
    const appRoot = storedHistory
      ? storedHistory.row.appRoot
      : (input as { appRoot: string }).appRoot;
    if (!storedHistory && (!isShareablePath(appRoot) || isSharedWithMePath(appRoot)))
      throw new Error("Choose an app in your workspace.");
    const versionId = storedHistory
      ? "main"
      : await resolveVersion((input as { versionId?: string }).versionId);
    current();
    if (input.action === "listLocal" || input.action === "checkLocal") {
      const local = await deps.datasetForWorkspace(operation.workspace, operation.signal);
      current();
      const publications = local.apps.list(appRoot, versionId);
      const history = local.apps.history?.(appRoot, versionId) ?? [];
      const histories = history.length ? { history } : {};
      if (input.action === "listLocal")
        return OwnerAppPublicationResult.parse({ kind: "localListed", publications, ...histories });
      const approval = publications.find((row) => row.approved) ?? null;
      const held = local.apps.approval(appRoot).active;
      // The card names what the active approval gives, and offers it again when its Collections changed under the same
      // source. A widget's own check skips this, so a synced home asks its server only while the card is open.
      const shared = boundedListRules(openRules, operation.signal);
      const wanted = approval && versionId === "main" && !input.sourceIfApproved ? held : null;
      const reading =
        wanted && deps.listRules
          ? readApprovedLists(wanted, shared, local.appHostKind?.() === "server")
          : wanted && grantedNow
            ? readGrantedLists(wanted, (cap) =>
                grantedNow(
                  cap,
                  AbortSignal.any([operation.signal, AbortSignal.timeout(APPROVED_LISTS_WAIT_MS)]),
                ),
              )
            : null;
      const listed = versionId === "main" ? await stagesOf(appRoot, shared) : { stages: [] };
      const staged = listed.stages[0];
      // A source that can't be read is part of the answer; an ended or stale operation still throws.
      let source: { sourceRevision: string; sourcePaths: string[] } | null = null;
      let sourceError: string | null = null;
      let datasets: AppDatasetReference[] = [];
      if (approval || !input.sourceIfApproved) {
        try {
          const capture = await deps.flushCapture(operation.workspace);
          current();
          const read = await deps.withAdapter(operation.workspace, (adapter) =>
            readLocalAppSource(
              { workspaceId, appRoot, versionId },
              {
                adapter: appSource(adapter),
                signal: operation.signal,
                assertCurrent: current,
                deferredWrites: capture.deferredWrites,
              },
            ),
          );
          if (read) ({ datasets, ...source } = read);
          else sourceError = `${SOURCE_UNREAD} Restart dohc and try again.`;
        } catch (error) {
          sourceError = withErrorWords(SOURCE_UNREAD, error).slice(0, 1024);
        }
        current();
      }
      let shownApproval = approval;
      let collectionsChanged = false;
      let collectionsUnchecked = false;
      if (approval && held && reading) {
        const lists = await reading;
        current();
        const shown = held.capabilities.map((cap) =>
          cap.kind === "dataset" ? (lists.shown.get(cap.datasetId) ?? null) : null,
        );
        shownApproval = {
          ...approval,
          active: approval.active && !lists.stopped,
          ...(shown.length && shown.every((cap) => cap !== null)
            ? shown.length === 1
              ? { datasetCapability: shown[0] }
              : { datasetCapabilities: shown }
            : {}),
        };
        collectionsUnchecked = lists.unchecked;
        collectionsChanged = lists.changed || (await usesOtherLists(held, datasets));
        current();
      }
      // Nothing waits once the source and its lists are as approved, or the app is gone. A widget's check can't tell.
      if (!input.sourceIfApproved && versionId === "main") {
        const files = source
          ? null
          : await deps
              .withAdapter(operation.workspace, async (adapter) =>
                appSource(adapter).listTextFileMetadata({ workspaceId, versionId, under: appRoot }),
              )
              .catch(() => null);
        const unlike = collectionsChanged || collectionsUnchecked;
        const asApproved = localReview(approval, source) === "approved";
        // The staged review was made from this source, so its comparison answers for both.
        const asStaged = !!source && staged?.sourceRevision === source.sourceRevision;
        if (files?.length === 0 || (!unlike && (asApproved || asStaged)))
          await settleSource(appRoot, listed);
      }
      return OwnerAppPublicationResult.parse({
        kind: "localChecked",
        appRoot,
        review: localReview(approval, source),
        approval: shownApproval,
        ended: publications.filter((row) => !row.approved),
        ...histories,
        ...(source ? { source } : sourceError ? { sourceError } : {}),
        ...(collectionsChanged ? { collectionsChanged } : {}),
        ...(collectionsUnchecked ? { collectionsUnchecked } : {}),
        ...(staged ? { staged } : {}),
      });
    }
    const opening =
      input.action === "prepareLocal" && "opening" in input ? input.opening : undefined;
    if (opening && (!fromWindow || versionId !== "main" || deps.appSource))
      throw new Error("Open this app on Main in the owning home.");
    // A widget may still be inspecting the same page when the person clicks Open.
    const preparingKey = opening === "inspect" ? Symbol() : callerKey;
    if (preparing.has(preparingKey))
      throw new Error("This caller is already preparing an app. Wait for it to finish.");
    if (opening !== "inspect") pruneCallerPending(callerKey, workspaceId, appRoot, versionId);
    if (pending.size + preparing.size >= 8)
      throw new Error("Too many apps await approval. Cancel another preparation and try again.");
    preparing.add(preparingKey);
    try {
      const datasets = new Map<string, { revision: DatasetRevision; schemaSql: string }>();
      let newCollection = false;
      const loadApprovedDataset = async (datasetId: string) => {
        if (!deps.approvedArtifacts)
          throw new Error(
            "This app's Collection is unavailable. Open the Collection and try again.",
          );
        const approved = await deps
          .approvedArtifacts(operation.workspace, datasetId, operation.signal)
          .catch((error: unknown) => {
            newCollection ||= collectionNotSetUp(error);
            throw error;
          });
        current();
        if (!approved.active) throw new Error("This Collection is unavailable on this device.");
        datasets.set(datasetId, approved);
        return approved.revision;
      };
      const expectedAuthorityRevision = room || opening ? 0 : storedHistory?.rootRevision;
      const rebindHistory = async (
        stored: NonNullable<typeof storedHistory>,
      ): Promise<Prepared> => {
        const capabilities: Prepared["candidate"]["capabilities"] = [];
        for (const cap of stored.prepared.candidate.capabilities) {
          if (cap.kind === "dataset") {
            const changedError =
              "Collection rules changed since this version was approved. Prepare the app from its current source instead.";
            let rebound: AppDatasetCapability;
            if (grantedNow) rebound = await grantedNow(cap, operation.signal);
            else {
              const revision = await loadApprovedDataset(cap.datasetId);
              try {
                const { operations: _, name: _name, ...binding } = cap;
                rebound = resolveAppDatasetCapability(
                  {
                    ...binding,
                    revision: revision.revision,
                    revisionSha256: revision.revisionSha256,
                  },
                  revision,
                );
              } catch {
                throw new Error(changedError);
              }
            }
            if (
              !cap.operations.every((prior) =>
                rebound.operations.some(
                  (next) =>
                    next.operationId === prior.operationId &&
                    next.name === prior.name &&
                    next.readOnly === prior.readOnly,
                ),
              )
            )
              throw new Error(changedError);
            capabilities.push(rebound);
          } else {
            const schemaPath = `${cap.collectionPath}/collection.yaml`;
            const capture = await deps.flushCapture(operation.workspace);
            current();
            const meta = capture.deferredWrites.includes(schemaPath)
              ? null
              : await deps
                  .withAdapter(operation.workspace, (adapter) =>
                    adapter.captureSourceMetadata({
                      workspaceId,
                      versionId: "main",
                      paths: [schemaPath],
                      bounds: { maxInputFiles: 1, maxInputBytes: 64 * 1024 },
                      signal: operation.signal,
                    }),
                  )
                  .catch(() => (current(), null));
            if (meta?.files[0]?.sha256 !== cap.schemaSha256)
              throw new Error("The Collection schema changed. Prepare the app again.");
            capabilities.push(cap);
          }
        }
        const candidate = parseAppPublicationCandidate(
          { ...stored.prepared.candidate, capabilities },
          APP_PUBLICATION_LIMITS,
        );
        return { candidate, files: stored.prepared.files, likelySecrets: [] };
      };
      const capture = storedHistory ? null : await deps.flushCapture(operation.workspace);
      if (capture) current();
      // An app whose Collection is new reviews and creates it as a staged review, as `stage` does. Staged reviews
      // live on Main under the workspace's root, and never for Personal apps.
      const stageable =
        !opening &&
        !room &&
        !storedHistory &&
        versionId === "main" &&
        !deps.appSource &&
        !!operation.workspace.rootPath;
      let inspected: ClosedAppBuildRequest | undefined;
      const prepared = storedHistory
        ? await rebindHistory(storedHistory)
        : await deps
            .withAdapter(operation.workspace, (adapter) =>
              prepareLocalAppPublication(
                { ...(input as Extract<typeof input, { action: "prepareLocal" }>), versionId },
                {
                  adapter: appSource(adapter),
                  datasetAdapter: adapter,
                  signal: operation.signal,
                  assertCurrent: current,
                  compile: (request, signal) => {
                    if (opening === "inspect") inspected = request;
                    return deps.compile(request, signal);
                  },
                  deferredWrites: capture!.deferredWrites,
                  ...(deps.datasetCapability
                    ? {
                        resolveDatasetCapability: (reference, datasetId, alias) =>
                          deps.datasetCapability!(
                            operation.workspace,
                            reference,
                            datasetId,
                            alias,
                            operation.signal,
                          ),
                      }
                    : {}),
                  resolveDatasetRevision: (binding) => loadApprovedDataset(binding.datasetId),
                },
              ),
            )
            .catch(async (error: unknown) => {
              current();
              if (opening === "inspect" && !newCollection && !readCollectionsRefusal(error)) {
                const hash = missingDoctypeHash(inspected, appRoot, error);
                if (
                  hash &&
                  writableLocalHome(operation.workspace) &&
                  (await activeVersionId()) === "main"
                )
                  return { kind: "missingDoctype" as const, contentHash: hash };
                const scrub = createDiagnosticScrubber(operation.workspace.rootPath ?? []);
                throw new AppInspectionError(
                  scrub(readError(error).words ?? "") || "Couldn’t check this app.",
                );
              }
              if (!newCollection || !stageable) throw error;
              return { staged: true as const };
            });
      current();
      if (prepared && "kind" in prepared && prepared.kind === "missingDoctype")
        return OwnerAppPublicationResult.parse(prepared);
      if (prepared && "staged" in prepared) {
        return await handle(
          { action: "stage", workspaceId, appRoot },
          callerKey,
          operation,
          attribution,
          fromWindow,
        );
      }
      if (!prepared)
        throw new Error("dohc could not capture this app. Restart dohc and try again.");
      const candidate = prepared.candidate;
      const refused = appGrantRefusal(door, candidate, fromWindow);
      // No one can allow an earlier version or a Room's run from the notice.
      if (refused)
        throw storedHistory || room ? new Error(refused.reason) : grantRefusal(refused, candidate);
      if (
        room &&
        (candidate.versionId !== "main" ||
          candidate.signIn ||
          prepared.likelySecrets.length ||
          candidate.capabilities.some(
            (cap) =>
              cap.kind !== "dataset" || room.created.get(cap.datasetId) !== cap.revisionSha256,
          ))
      )
        throw new Error("Place this app on the canvas. Its owner can allow access there.");
      const approvalId = randomUUID(),
        digest = candidateDigest(candidate);
      const shown = candidate.capabilities.map((capability) => {
        const dataset =
          capability.kind === "dataset" ? datasets.get(capability.datasetId) : undefined;
        return capability.kind === "dataset" && dataset
          ? displayAppDatasetCapability(
              capability,
              dataset.revision,
              hasGeneratedDatasetSources(dataset.revision, dataset.schemaSql),
            )
          : capability;
      });
      if (opening) {
        if (
          carriesAppGrant(candidate) ||
          prepared.likelySecrets.length ||
          candidate.capabilities.some((cap) => cap.kind !== "dataset")
        )
          throw new Error("Open App access to choose what this app can use.");
        if (opening === "inspect")
          return OwnerAppPublicationResult.parse({
            kind: "openingAccess",
            candidateDigest: digest,
            capabilities: shown,
          });
        if (
          typeof opening === "object" &&
          (!writableLocalHome(operation.workspace) || !standaloneApp(appRoot, prepared))
        )
          throw new Error("Check App access before opening this app.");
        if ((typeof opening === "object" ? opening.direct : opening) !== digest)
          throw new Error("The app changed. Check its access again.");
        if (typeof opening === "object" && (await activeVersionId()) !== "main")
          throw new Error(
            "To open this app, ask your agent to switch to Main, or run dohc version switch main.",
          );
        current();
      }
      // A computer that doesn't keep the approvals has none to compare with.
      const approved = opening
        ? null
        : await deps.datasetForWorkspace(operation.workspace, operation.signal).catch(() => null);
      current();
      const compared =
        approved &&
        (await compareApp(approved.apps, candidate, boundedListRules(openRules, operation.signal)));
      if (!storedHistory && versionId === "main" && !needsPerson(candidate, compared ?? {}))
        await settleSource(appRoot);
      current();
      const clear = () => {
        pending.delete(approvalId);
        operation.signal.removeEventListener("abort", clear);
        clearTimeout(expiry);
      };
      const expiry = setTimeout(clear, 10 * 60_000);
      expiry.unref();
      pending.set(approvalId, {
        prepared,
        workspaceId: input.workspaceId,
        callerKey,
        scope: operation.scope ?? callerKey,
        signal: operation.signal,
        digest,
        expectedAuthorityRevision,
        ...(compared ? { approvalRevision: compared.approvalRevision } : {}),
        restoring: !!storedHistory,
        direct: typeof opening === "object",
        clear,
      });
      operation.signal.addEventListener("abort", clear, { once: true });
      return OwnerAppPublicationResult.parse({
        kind: "prepared",
        approvalId,
        candidateDigest: digest,
        appRoot: candidate.appRoot,
        versionId: candidate.versionId,
        sourceRevision: candidate.sourceRevision,
        sourcePaths: candidate.inputs.map((file) => file.path),
        likelySecrets: prepared.likelySecrets,
        capabilities: shown,
        ...(candidate.external ? { external: candidate.external } : {}),
        ...(candidate.workSummary ? { workSummary: true } : {}),
        ...(candidate.agent ? { agent: true } : {}),
        ...(candidate.signIn ? { signIn: true } : {}),
        ...(compared?.change ? { change: compared.change } : {}),
        externalNetwork: true,
        local: true,
      });
    } finally {
      preparing.delete(preparingKey);
    }
  };
  const answer: typeof handle = (input, callerKey, operation, ...rest) =>
    handle(input, callerKey, operation, ...rest).catch(async (error: unknown) => {
      if (error instanceof AppWaitsError)
        await deps.waits?.(operation.workspace.workspaceId, error.appRoot, error.waits);
      throw error;
    });
  return Object.assign(answer, {
    hasReview(workspaceId: string) {
      return preparing.size > 0 || [...pending.values()].some((p) => p.workspaceId === workspaceId);
    },
    isDirect(signal: AbortSignal, publicationId: string, revision: number) {
      return direct.get(signal)?.get(publicationId) === revision;
    },
    /** Hands a preparation to its own caller once, for an upload in place of a local approval. */
    take(approvalId: string, callerKey: string, signal: AbortSignal): Prepared {
      const entry = pending.get(approvalId);
      if (!entry || entry.callerKey !== callerKey || entry.signal !== signal)
        throw new Error("This app preparation expired. Try again.");
      entry.clear();
      return entry.prepared;
    },
    /** The exact candidate its caller is reviewing, left pending so the caller can still approve it. */
    peek(
      approvalId: string,
      callerKey: string,
      scope: string,
      candidateDigest: string,
      signal: AbortSignal,
    ): Prepared {
      const entry = pending.get(approvalId);
      if (
        !entry ||
        entry.callerKey !== callerKey ||
        entry.scope !== scope ||
        entry.signal !== signal
      )
        throw new Error("This local app preparation expired. Prepare it again.");
      if (entry.digest !== candidateDigest)
        throw new Error("The app candidate changed. Review it again.");
      return entry.prepared;
    },
  });
}
