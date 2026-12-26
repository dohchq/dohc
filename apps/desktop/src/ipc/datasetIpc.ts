import { randomUUID } from "node:crypto";
import { sameCursor } from "../datasetCursor";
import { datasetBaseFolder, datasetRevisionsPreserveAccess } from "@dohc/security-contract/dataset";
import type { CreationStage, CreationPartial } from "@dohc/cli/creation";
import { CreatedFileWriteError } from "../workspaces/workspaceFiles";
import { CollectionsRefusalError } from "../workspaces/collectionsHolder";
import {
  SourceCreationConflict,
  type SourceCreationProgress,
} from "../workspaces/datasetSourceCreation";
import {
  isReceivedListRequest,
  type ReceivedListRequest,
  DesktopDatasetRequest,
  DatasetHistoryRevision,
  DatasetInvocationResult,
  DatasetPreparation,
  DatasetMigrationPreparation,
  DatasetMigrationPreviewPage,
  DatasetDeletePreview,
  DatasetDeleted,
  type DatasetListRefusal,
  type DatasetPermissionsPage,
  type DatasetPlace,
} from "@dohc/cli/dataset";
import type { DatasetDefinition, DatasetRevision } from "@dohc/security-contract/dataset";
import type { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import {
  localDatasetStoreExists,
  type LocalDatasetAgent,
  type LocalDatasetHost,
} from "../workspaces/localDatasetHost";
import {
  assertRulesOpenToCommands,
  type AskedAction,
  needsPerson,
  type SentAction,
} from "../workspaces/actionApprovals";
import {
  discoverDatasetBoundApps,
  type LocalFormJudgement,
  type ShareLinkPublication,
} from "../workspaces/datasetBoundApps";
import { generateDatasetSources } from "../workspaces/datasetGenerator";
import { writeDatasetTypes } from "../workspaces/datasetTypes";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import { resolveNamedDatasetCall } from "@dohc/security-contract/dataset-call";
import { dohcDatasetOperations } from "@dohc/security-contract/dataset-operations";
import { generateDatasetFormSources } from "../workspaces/datasetFormGenerator";
import { shareViewIsPresent } from "../workspaces/shareViewMarker";
import {
  CollectionServerUnreachableError,
  datasetOwnerOnlyError,
  FieldReviewRequiredError,
} from "./errorWords";
import {
  AppBackendRuntimeError,
  isAppBackendRuntimeError,
  type AppOperationRefusal,
} from "@dohc/app-backend-runtime";
import { datasetRevisionsCompatibleWithSources } from "@dohc/app-backend-runtime/dataset-host";
import {
  failedBeforeServer,
  type OwnerDatasetData,
  type RemoteDatasetData,
} from "../workspaces/remoteDataset";
import type { NamedDatasetData } from "../workspaces/namedDataset";
import {
  approveLocalDatasetMigration,
  prepareLocalDatasetMigration,
  prepareLocalDatasetRestore,
  type LocalDatasetMigrationPreparation,
} from "../workspaces/localDatasetMigration";
import { generateDatasetHistoryRestore } from "../workspaces/datasetHistoryRestore";
import {
  fieldChangeRefusal,
  FieldChangeRefusalError,
  hasGeneratedDatasetSources,
} from "../workspaces/datasetFieldMigration";
import { generateDatasetSchemaChange } from "../workspaces/datasetSchemaChanges";
import {
  onlyNullColumnChange,
  noSavedFieldUses,
  type GuardedField,
} from "../workspaces/unusedField";
import { generateDatasetRelationChoices } from "../workspaces/datasetRelationChoices";
import { collectionChangeProposal } from "../workspaces/collectionChange";
import {
  DatasetAddressUnavailableError,
  addressDatasets,
  resolveDatasetAddress,
  invalidateDatasetAddresses,
  type ResolvedDatasetRequest,
} from "../workspaces/datasetAddress";
import { parseAppPublicationCandidate } from "@dohc/security-contract/app-publication";
import type { LocalAppRow } from "../workspaces/localAppStore";
import { intakeAppId, intakeLocalCompatibilityRefusal } from "../workspaces/localIntakes";
import { APP_PUBLICATION_LIMITS } from "../workspaces/ownerAppPublication";
import { MAIN_ONLY_SCHEMA_CHANGES } from "../workspaces/localPreviewStore";
import { MOVED, NothingSent, notTheirs, OTHER_ACCOUNT } from "./changeAccount";
import { collectionHistoryAuthors, type CollectionHistoryNames } from "./collectionHistoryAuthors";
import {
  assertSourcePathsNotHeld,
  assertSourcePathsNotDeferred,
  type SourceCaptureStatus,
} from "../workspaces/datasetSourceCapture";

type Workspace = { workspaceId: string; rootPath?: string; shareView?: unknown };
type SourceAdapter = Pick<
  VersionedLiveAdapter,
  | "captureSourceMetadata"
  | "getActiveVersion"
  | "listVersions"
  | "hydrateCapturedSources"
  | "listTextFileMetadata"
  | "resolveFiles"
  | "workspace"
>;
type Operation<W extends Workspace> = {
  workspace: W;
  signal: AbortSignal;
  scope?: string;
  assertCurrent(): void;
};

/** What a review of these rules should point out. `previous` holds the rules they replace. */
function reviewWarnings(
  definition: DatasetDefinition,
  previous?: DatasetDefinition,
): { warnings?: string[] } {
  const unread = definition.tables
    .filter(
      (table) =>
        !definition.operations.some(
          (operation) => operation.tableId === table.tableId && operation.kind === "read",
        ),
    )
    .map(
      (table) =>
        `The table "${table.name}" has no read operation, so dohc can't open it as a table. Add a "read" operation for it that takes and returns the generated read shape.`,
    );
  const stopsAsking = (previous?.operations ?? [])
    .filter(
      ({ operationId, needsApproval }) =>
        needsApproval &&
        definition.operations.some((now) => now.operationId === operationId && !now.needsApproval),
    )
    .map(({ label }) => `"${label}"`);
  const more = stopsAsking.length > 3 ? ` and ${stopsAsking.length - 3} more` : "";
  const warnings = [
    ...(stopsAsking.length > 0
      ? [
          `An agent can run these without asking a person first from now on: ${stopsAsking.slice(0, 3).join(", ")}${more}.`,
        ]
      : []),
    ...unread,
  ];
  return warnings.length > 0 ? { warnings } : {};
}
// Why this computer can't list the Collections, or null for any other error.
function listRefusalOf(error: unknown): DatasetListRefusal | null {
  if (!(error instanceof CollectionsRefusalError)) return null;
  const { refusal, message: words } = error;
  return refusal.kind === "elsewhere"
    ? { kind: "elsewhere", words, computer: refusal.computer.label }
    : { kind: refusal.kind, words };
}

const NAMED_ACTIONS: readonly string[] = [
  "list",
  "describe",
  "types",
  "invoke",
  "upload",
  "file",
  "permissions",
  "setGrant",
  "removeGrant",
  "approval",
];

/** A window's request, and apart from it the account whose change it is, which nothing below may take for authority. */
function parseRequest(raw: unknown): DesktopDatasetRequest & { account?: string | null } {
  return DesktopDatasetRequest.parse(raw);
}

/** A call that waits for a person's yes, as `cliDataset` takes it again once they said it. */
export interface HeldDatasetCall extends Omit<AskedAction, "askedBy" | "run"> {
  request: Extract<DesktopDatasetRequest, { action: "invoke"; datasetPath: string }>;
  agent: LocalDatasetAgent | null;
}

class DatasetScopeError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

/** The desktop and owner CLI enter the same workspace authority before using data. */
export function createDatasetHandler<
  Caller,
  W extends Workspace,
  O extends Operation<W>,
>(dependencies: {
  withWorkspaceOperation<T>(
    caller: Caller,
    workspaceId: string,
    work: (operation: O) => Promise<T>,
  ): Promise<T>;
  hostForWorkspace(workspace: W, signal: AbortSignal): Promise<LocalDatasetHost>;
  /** Resolves the dataset's current authority. Remote failures must never fall back to local writes. */
  dataForWorkspace?(workspace: W, signal: AbortSignal): Promise<OwnerDatasetData>;
  currentCredentialGeneration?(): number;
  /** The account whose session main would send a change with, or null. */
  signedInAccount?(): string | null;
  receivedListData?(operation: O, request: ReceivedListRequest): Promise<NamedDatasetData>;
  namedDataForWorkspace?(workspace: W, signal: AbortSignal): Promise<NamedDatasetData>;
  /** Where the Owner approves a Collection's rules on its server, or null where this computer keeps them. */
  governanceForWorkspace?(
    workspace: W,
    datasetId: string,
    signal: AbortSignal,
  ): Promise<Pick<RemoteDatasetData, "approval" | "confirmApproval"> | null>;
  /** Writes a joined workspace's Collection types into the member's Personal app folder. */
  writePersonalTypes?(
    workspace: W,
    description: import("@dohc/security-contract/dataset").DatasetDescription,
  ): Promise<string>;
  chooseRecoveryFile?(workspace: W, signal: AbortSignal): Promise<string | null>;
  /** How the app's locale writes numbers, so a field change reads text as its Number cells do. */
  numberMarks?(): { group: string; decimal: string };
  exportArchive?(
    workspace: W,
    request: Extract<ResolvedDatasetRequest, { action: "export" }>,
    signal: AbortSignal,
    authorize: () => void,
  ): Promise<string | null>;
  /** Reconciles disk edits before capturing immutable source for review. */
  flushSourceCapture(workspace: W, signal: AbortSignal): Promise<SourceCaptureStatus>;
  /** Rejects when the workspace engine is unavailable, so work returns a value, never null. */
  withAdapter<T extends {}>(workspace: W, work: (adapter: SourceAdapter) => Promise<T>): Promise<T>;
  withMainVersionLock?<T>(workspace: W, work: () => Promise<T>): Promise<T>;
  /** Settles once a new home's files are recorded, or rejects while they aren't. */
  recorded?(operation: O): Promise<unknown>;
  /** Creates absent files through the workspace engine and settles their source capture. */
  createSources(
    workspace: W,
    files: Record<string, string>,
    signal: AbortSignal,
    progress?: SourceCreationProgress,
  ): Promise<void>;
  /** An automation's name in its Collection's automations.yaml now, or null. */
  automationName?(workspace: W, automationId: string): Promise<string | null>;
  /** Where a Collection is: only on this computer, or on the workspace's server. */
  collectionPlace?(workspace: W, datasetId: string, signal: AbortSignal): Promise<DatasetPlace>;
  privateHome?(workspace: W): boolean;
  hasDrafts?(workspaceId: string): Promise<boolean>;
  readShareLinkPublication?(
    workspace: W,
    publicationId: string,
    signal: AbortSignal,
  ): Promise<ShareLinkPublication | null>;
  collectionRulesChanged?(workspaceId: string, datasetId: string): void;
  /** Names Collection History's people and agents for the desktop. The owner CLI keeps raw actors. */
  historyPeople?(caller: Caller, workspace: W): Omit<CollectionHistoryNames, "app">;
  /**
   * Where a command's or an agent's call waits for a person, when its action needs their yes.
   * Absent for dohc's window, where the person who pressed Run is the caller.
   */
  approvals?: {
    declined(call: SentAction): AppOperationRefusal | null;
    saved(call: SentAction): void;
    ask(call: HeldDatasetCall): Promise<AppOperationRefusal>;
  };
  /** What a later request's caller must match, for Cancel and a prepared change: the caller itself by default. */
  callerKey?(caller: Caller): unknown;
}) {
  type PrivateField = GuardedField & { datasetPath: string; host: LocalDatasetHost };
  // One confirmed field change per list for the life of its attachment. Keep
  // the cursor and field identity, never the preview, records or sources.
  type FieldReceipt = {
    id: string;
    field: PrivateField;
    caller: unknown;
    scope?: string;
    credentialGeneration?: number;
    cursor: LocalDatasetMigrationPreparation["expected"];
    previousHash: string;
  };
  const fieldReceipts = new WeakMap<AbortSignal, Map<string, FieldReceipt>>();
  const migrations = new Map<
    string,
    {
      caller: unknown;
      workspaceId: string;
      signal: AbortSignal;
      scope?: string;
      credentialGeneration?: number;
      review: LocalDatasetMigrationPreparation;
      unused?: PrivateField;
      recovery?: PrivateField;
      restore?: Record<string, string>;
      clear(): void;
    }
  >();
  const invocations = new Map<
    string,
    { caller: unknown; workspaceId: string; controller: AbortController }
  >();
  let preparingMigrations = 0;
  /**
   * `agent` is set only by the owner CLI, from the actor main derived for the
   * call, never from the request, so the agent's local invocation names it
   * and carries its run's chain on. `approvedUnder` is set only by main, for a
   * call a person said yes to: the rules they were asked under.
   */
  return async (
    caller: Caller,
    raw: unknown,
    agent: LocalDatasetAgent | null = null,
    approvedUnder: string | null = null,
  ) => {
    const { account, ...request } = parseRequest(raw);
    const key = dependencies.callerKey ? dependencies.callerKey(caller) : caller;
    if (request.action === "cancelInvoke") {
      // A dialog can unmount after its window switches workspaces. Only signal a request this sender registered.
      const running = invocations.get(request.invocationId);
      if (running && running.caller === key && running.workspaceId === request.workspaceId) {
        running.controller.abort(
          new Error(
            "dohc could not confirm whether this action finished. Try again with the same idempotencyKey.",
          ),
        );
      }
      return { kind: "invoke-cancel-requested" as const, outcome: "unknown" as const };
    }
    const invocationId = request.action === "invoke" ? request.invocationId : undefined;
    const invocation = invocationId
      ? { caller: key, workspaceId: request.workspaceId, controller: new AbortController() }
      : undefined;
    if (invocationId && invocation) {
      if (invocations.has(invocationId))
        throw new Error("This Collection request is already running.");
      if (invocations.size >= 256)
        throw new Error("Too many Collection requests are running. Wait for one to finish.");
      invocations.set(invocationId, invocation);
    }
    const onlyHere = "onlyHere" in request && request.onlyHere;
    // The data a change goes through holds one sign-in and refuses once that changes, so asking on arrival and
    // right before it sends is enough. A list on this computer takes its change whoever is signed in.
    const isNotTheirs = () =>
      notTheirs({ account, onlyHere }, dependencies.signedInAccount?.() ?? null);
    const assertTheirs = () => {
      if (isNotTheirs()) throw new NothingSent(OTHER_ACCOUNT);
    };
    const refusalOf = (error: unknown): (AppOperationRefusal & { nothingSent?: true }) | null => {
      if (isAppBackendRuntimeError(error)) {
        const { code, message } = error.refusal;
        return { code, message, ...(error instanceof NothingSent && { nothingSent: true }) };
      }
      if (!failedBeforeServer(error)) return null;
      if (onlyHere) return { ...MOVED, nothingSent: true };
      return isNotTheirs() ? { ...OTHER_ACCOUNT, nothingSent: true } : null;
    };
    let formFailure: ((error: unknown) => CreationPartial) | undefined;
    let formPartial: CreationPartial | undefined;
    // Preparing a change reads the files as they are now, so it settles disk edits first.
    const capturesFirst = request.action === "prepareMigration" || request.action === "askToApply";
    try {
      assertTheirs();
      return await dependencies.withWorkspaceOperation(
        caller,
        request.workspaceId,
        async (operation) => {
          const current = () => {
            try {
              operation.signal.throwIfAborted();
              operation.assertCurrent();
            } catch (error) {
              throw new DatasetScopeError(error);
            }
          };
          current();
          const invokeSignal = invocation
            ? AbortSignal.any([operation.signal, invocation.controller.signal])
            : operation.signal;
          let sourceCapture: SourceCaptureStatus = { heldFiles: [], deferredWrites: [] };
          const flushSourceCapture = async () => {
            if (shareViewIsPresent(operation.workspace.shareView)) return;
            sourceCapture = await dependencies.flushSourceCapture(
              operation.workspace,
              operation.signal,
            );
            current();
          };
          const withSourceAdapter = <T extends {}>(work: (adapter: SourceAdapter) => Promise<T>) =>
            dependencies.withAdapter(operation.workspace, (adapter) =>
              work({
                workspace: adapter.workspace,
                getActiveVersion: adapter.getActiveVersion.bind(adapter),
                listVersions: (input) => adapter.listVersions(input),
                listTextFileMetadata: adapter.listTextFileMetadata.bind(adapter),
                resolveFiles: adapter.resolveFiles.bind(adapter),
                hydrateCapturedSources: adapter.hydrateCapturedSources.bind(adapter),
                captureSourceMetadata: (input) => {
                  current();
                  assertSourcePathsNotHeld(sourceCapture.heldFiles, input.paths);
                  assertSourcePathsNotDeferred(sourceCapture.deferredWrites, input.paths);
                  return adapter.captureSourceMetadata(input);
                },
              }),
            );
          const onMain = async (adapter: Pick<SourceAdapter, "getActiveVersion">) => {
            const active = await adapter.getActiveVersion({
              workspaceId: operation.workspace.workspaceId,
            });
            if ((active?.id ?? "main") !== "main") throw new Error(MAIN_ONLY_SCHEMA_CHANGES);
          };
          const requireMain = async () => {
            await dependencies.withAdapter(operation.workspace, async (adapter) => {
              await onMain(adapter);
              return {};
            });
            current();
          };
          const onMainLocked = <T>(work: () => Promise<T>) => {
            const guarded = async () => {
              await requireMain();
              return work();
            };
            return dependencies.withMainVersionLock &&
              !shareViewIsPresent(operation.workspace.shareView)
              ? dependencies.withMainVersionLock(operation.workspace, guarded)
              : guarded();
          };
          let input: ResolvedDatasetRequest;
          if ("datasetPath" in request) {
            if (capturesFirst) {
              await flushSourceCapture();
              current();
              invalidateDatasetAddresses({ workspaceId: request.workspaceId });
            }
            const resolve = () =>
              withSourceAdapter((adapter) =>
                resolveDatasetAddress(
                  adapter,
                  request.workspaceId,
                  request.datasetPath,
                  operation.signal,
                ),
              );
            const datasetId = await resolve()
              .catch(async (error) => {
                current();
                if (
                  !(error instanceof DatasetAddressUnavailableError) ||
                  capturesFirst ||
                  shareViewIsPresent(operation.workspace.shareView)
                )
                  throw error;
                await flushSourceCapture();
                current();
                invalidateDatasetAddresses({ workspaceId: request.workspaceId });
                return resolve();
              })
              .catch((error) => {
                current();
                if (
                  shareViewIsPresent(operation.workspace.shareView) &&
                  error instanceof DatasetAddressUnavailableError
                ) {
                  throw new Error(
                    `Collection source unavailable: ${request.datasetPath}. Ask the owner to include its dataset.json file in this share.`,
                  );
                }
                throw error;
              });
            current();
            if (request.expectedDatasetId && request.expectedDatasetId !== datasetId)
              throw new Error("This Collection moved. Reopen it.");
            const { datasetPath: _, expectedDatasetId: _expected, ...fields } = request;
            input = { ...fields, datasetId };
          } else if (
            (request.action === "describe" || request.action === "invoke") &&
            !shareViewIsPresent(operation.workspace.shareView)
          )
            // Only a received share names a list by id. A home has its dataset.json.
            throw new Error("Open this Collection by its dataset.json path.");
          else input = request;
          const addressPage = async <
            T extends import("@dohc/security-contract/dataset").DatasetDescription,
          >(
            page: { datasets: T[]; nextCursor: string | null },
            approvedFolder?: (datasetId: string) => Promise<string>,
          ) => {
            const datasets = await withSourceAdapter((adapter) =>
              addressDatasets(
                adapter,
                request.workspaceId,
                page.datasets,
                operation.signal,
                approvedFolder,
              ),
            );
            current();
            return { ...page, datasets };
          };
          const addressed = <
            T extends { dataset: import("@dohc/security-contract/dataset").DatasetDescription },
          >(
            result: T,
          ) => ({
            ...result,
            dataset: {
              ...result.dataset,
              datasetPath: "datasetPath" in request ? request.datasetPath : null,
            },
          });
          if (input.action === "export") {
            if (shareViewIsPresent(operation.workspace.shareView)) throw datasetOwnerOnlyError();
            if (!dependencies.exportArchive)
              throw new Error(
                "Collection recovery export is unavailable. Restart dohc and try again.",
              );
            const savedPath = await dependencies.exportArchive(
              operation.workspace,
              input,
              operation.signal,
              current,
            );
            current();
            return { kind: "exported" as const, savedPath };
          }
          if (shareViewIsPresent(operation.workspace.shareView)) {
            if (!dependencies.namedDataForWorkspace || !NAMED_ACTIONS.includes(input.action))
              throw datasetOwnerOnlyError();
            const data =
              dependencies.receivedListData && isReceivedListRequest(request)
                ? await dependencies.receivedListData(operation, request)
                : await dependencies.namedDataForWorkspace(operation.workspace, operation.signal);
            current();
            if (input.action === "permissions") {
              const result = await data.permissions(input);
              current();
              return { kind: "permissions" as const, ...result };
            }
            if (input.action === "approval") {
              const result = await data.approval(input.datasetId);
              current();
              return { kind: "approval" as const, ...result };
            }
            if (input.action === "setGrant" || input.action === "removeGrant") {
              await data.setGrant(input);
              current();
              return { kind: "grant-updated" as const };
            }
            if (input.action === "list") {
              if (input.includeArchived)
                throw new Error("Open the original workspace to restore Collections.");
              const page = await data.list({ after: input.after, limit: input.limit });
              current();
              return { kind: "list" as const, ...(await addressPage(page)) };
            }
            if (input.action === "describe") {
              if (input.includeArchived)
                throw new Error("Open the original workspace to restore Collections.");
              const result = data.inspect
                ? await data.inspect(input.datasetId)
                : { dataset: await data.describe(input.datasetId) };
              current();
              return { kind: "description" as const, ...addressed(result) };
            }
            if (input.action === "types") {
              if (!dependencies.writePersonalTypes) throw datasetOwnerOnlyError();
              const description = await data.describe(input.datasetId);
              current();
              const path = await dependencies.writePersonalTypes(operation.workspace, description);
              current();
              return { kind: "types-written" as const, path, revision: description.revision };
            }
            if (input.action === "upload") {
              assertTheirs();
              const result = await data.upload(input);
              current();
              return { kind: "uploaded" as const, ...result };
            }
            if (input.action === "file") {
              const result = await data.file(input);
              current();
              return { kind: "file" as const, ...result };
            }
            if (input.action === "invoke") {
              try {
                invokeSignal.throwIfAborted();
                assertTheirs();
                const { place, ...invoked } = await data.invoke({ ...input, signal: invokeSignal });
                current();
                return {
                  kind: "invoked" as const,
                  ...DatasetInvocationResult.parse(invoked),
                  ...(place ? { place } : {}),
                };
              } catch (error) {
                current();
                const refusal = refusalOf(error);
                if (refusal) return { kind: "refused" as const, ...refusal };
                throw error;
              }
            }
            throw new Error("This Collection action is unavailable.");
          }
          const writeSources = (files: Record<string, string>) =>
            dependencies.createSources(operation.workspace, files, operation.signal);
          if (
            agent &&
            agent.depth > 0 &&
            ["approve", "approveMigration", "confirmApproval"].includes(input.action)
          )
            throw new Error("Automations cannot approve Collection rules.");
          const approvalAgent = agent
            ? (agent.approvalAgent ?? {
                kind: "agent" as const,
                label: null,
                labelSource: "agent-declared" as const,
              })
            : undefined;
          // The local store opens only for work that uses it. It refuses on a computer that doesn't keep it.
          let opened: Promise<LocalDatasetHost> | undefined;
          const localHost = async () => {
            const host = await (opened ??= dependencies.hostForWorkspace(
              operation.workspace,
              operation.signal,
            ));
            current();
            return host;
          };
          if (input.action === "prepareRecovery") {
            const host = await localHost();
            const sourcePath =
              input.sourcePath ??
              (await dependencies.chooseRecoveryFile?.(operation.workspace, operation.signal));
            current();
            if (!sourcePath) return { kind: "recovery-prepared" as const, recovery: null };
            const recovery = await host.prepareRecovery({ sourcePath, signal: operation.signal });
            current();
            return { kind: "recovery-prepared" as const, recovery };
          }
          if (input.action === "claimRecovery") {
            const host = await localHost();
            if (input.sourceCursor.workspaceId !== input.workspaceId)
              throw new Error("This recovery belongs to another Collection.");
            const receipt = await host.claimRecovery(input);
            // It can bring a Collection back as it was at an earlier revision, under the same id.
            if (receipt.targetCursor)
              dependencies.collectionRulesChanged?.(
                input.workspaceId,
                receipt.targetCursor.datasetId,
              );
            current();
            if (!receipt.targetCursor)
              throw new Error("Recovery has not activated this Collection. Retry recovery.");
            let datasetPath: string | null = null;
            let sourceError: string | undefined;
            try {
              await flushSourceCapture();
              current();
              invalidateDatasetAddresses({ workspaceId: input.workspaceId });
              // oxlint-disable-next-line typescript/await-thenable -- await kept: removing it changes scheduling
              const approved = await host.approvedArtifacts(receipt.targetCursor.datasetId);
              current();
              const description = {
                datasetId: approved.revision.datasetId,
                name: approved.revision.definition.name,
                revision: approved.revision.revision,
                revisionSha256: approved.revision.revisionSha256,
                tables: [],
                operations: [],
              };
              const [address] = await withSourceAdapter((adapter) =>
                addressDatasets(adapter, input.workspaceId, [description], operation.signal),
              );
              current();
              datasetPath = address?.datasetPath ?? null;
              if (!datasetPath) {
                const definition = approved.revision.definition;
                const folder = datasetBaseFolder(definition);
                datasetPath = folder === "." ? "dataset.json" : `${folder}/dataset.json`;
                const files = {
                  [definition.schemaPath]: approved.schemaSql,
                  [definition.operationsPath]: approved.operationSource,
                  [datasetPath]: JSON.stringify(definition, null, 2) + "\n",
                };
                const paths = Object.keys(files);
                const existing = await withSourceAdapter((adapter) =>
                  adapter.resolveFiles({
                    workspaceId: input.workspaceId,
                    versionId: "main",
                    targets: paths.map((path) => ({ path })),
                    signal: operation.signal,
                  }),
                );
                current();
                if (existing.results.some((file) => file.status === "invalid"))
                  throw new Error("Collection recovery has an invalid source path.");
                const present = new Set(
                  paths.filter((_path, index) => existing.results[index]?.status === "found"),
                );
                if (present.has(datasetPath))
                  throw new Error(
                    `Collection restored, but ${datasetPath} conflicts with its source. Move that file, then retry recovery.`,
                  );
                const missing = Object.fromEntries(
                  Object.entries(files).filter(([path]) => !present.has(path)),
                );
                await dependencies.createSources(operation.workspace, missing, operation.signal);
                current();
              }
            } catch (error) {
              current();
              datasetPath = null;
              sourceError =
                error instanceof Error
                  ? error.message.slice(0, 1024)
                  : "Restore its dataset.json source file to open the Collection.";
            }
            return {
              kind: "recovery-claimed" as const,
              ...receipt,
              targetCursor: receipt.targetCursor,
              datasetPath,
              ...(sourceError ? { sourceError } : {}),
            };
          }
          if (input.action === "discardRecovery") {
            await (await localHost()).discardRecovery(input.transferId);
            current();
            return { kind: "recovery-discarded" as const };
          }
          const readsData = [
            "list",
            "describe",
            "types",
            "sql",
            "trace",
            "createForm",
            "invoke",
            "call",
            "invokeMany",
            "upload",
            "file",
            "history",
            "historyRevision",
            "prepareHistoryRestore",
            "permissions",
            "setGrant",
            "removeGrant",
            "lifecycle",
            "archive",
            "restore",
            "deletePreview",
            "delete",
            "pendingAttempts",
            "reconcileAttempt",
            "cancelAttempt",
            "prepareSchemaChange",
            "prepareRelationChoices",
            "prepareMigration",
            "askToApply",
            "approveMigration",
            "discardMigration",
            "migrationPreviewPage",
            "approval",
          ].includes(input.action);
          const openData = async () =>
            readsData && dependencies.dataForWorkspace
              ? await dependencies.dataForWorkspace(operation.workspace, operation.signal)
              : await localHost();
          if (input.action === "list") {
            try {
              const data = await openData();
              current();
              const result = await data.list({
                after: input.after,
                limit: input.limit,
                includeArchived: input.includeArchived,
              });
              current();
              const approvedFolder = async (datasetId: string) =>
                datasetBaseFolder((await data.approvedArtifacts(datasetId)).revision.definition);
              return {
                kind: "list" as const,
                ...(await addressPage(result, approvedFolder)),
              };
            } catch (error) {
              current();
              const refusal = listRefusalOf(error);
              if (refusal === null) throw error;
              // The Explorer lists after every change. A refusal thrown here would reach Electron's log each time.
              return { kind: "collections-refused" as const, refusal };
            }
          }
          if (input.action === "approval" || input.action === "confirmApproval") {
            const governing = await dependencies.governanceForWorkspace?.(
              operation.workspace,
              input.datasetId,
              operation.signal,
            );
            current();
            if (!governing) {
              if (input.action === "confirmApproval")
                throw new Error(
                  "This Collection is kept on this computer. Its rules need no confirmation.",
                );
              const { revision } = await (await openData()).approvedArtifacts(input.datasetId);
              current();
              return {
                kind: "approval" as const,
                revisionSha256: revision.revisionSha256,
                approvedBy: null,
                needsOwnerConfirmation: false,
              };
            }
            const result =
              input.action === "approval"
                ? await governing.approval(input.datasetId)
                : await governing.confirmApproval(input.datasetId, input.revisionSha256);
            current();
            return { kind: "approval" as const, ...result };
          }
          const data = await openData();
          current();
          const lookupLocalApps = async (
            ids: readonly string[],
          ): Promise<Map<string, LocalAppRow> | null> => {
            if (
              operation.workspace.rootPath &&
              !(await localDatasetStoreExists(operation.workspace.rootPath))
            )
              return new Map();
            try {
              const apps = (await localHost()).apps;
              const map = new Map<string, LocalAppRow>();
              for (const id of ids) {
                const row = apps?.heldDatasetApp?.(id);
                if (row) map.set(id, row);
              }
              return map;
            } catch (error) {
              if (operation.signal.aborted) throw error;
              return null;
            }
          };
          // A form published from a List kept here follows the List's changes by itself. Its own
          // rule says whether a change would stop it; the List's migration applies the same rule as it commits.
          const judgeLocalForms = async (
            datasetId: string,
            ids: readonly string[],
            target: DatasetRevision,
            sources: { schemaSql: string; operationSource: string } | undefined,
          ): Promise<Map<string, LocalFormJudgement> | null> => {
            const judged = new Map<string, LocalFormJudgement>();
            if (!ids.some((id) => id.startsWith(intakeAppId("")))) return judged;
            try {
              const place = await dependencies.collectionPlace?.(
                operation.workspace,
                datasetId,
                operation.signal,
              );
              current();
              if (place?.kind !== "here") return judged;
              const forms = (await localHost()).intakes
                .list()
                .filter(
                  (record) =>
                    record.local.datasetId === datasetId &&
                    ids.includes(intakeAppId(record.deploymentId)),
                );
              if (forms.length === 0) return judged;
              let next = sources;
              if (!next) {
                const approved = await data.approvedArtifacts(datasetId);
                current();
                if (approved.revision.revisionSha256 !== target.revisionSha256) return null;
                next = { schemaSql: approved.schemaSql, operationSource: approved.operationSource };
              }
              for (const record of forms)
                judged.set(intakeAppId(record.deploymentId), {
                  appRoot: record.appRoot,
                  binding: record.local,
                  refusal: intakeLocalCompatibilityRefusal(
                    record,
                    target,
                    next.schemaSql,
                    next.operationSource,
                  ),
                });
              return judged;
            } catch (error) {
              if (operation.signal.aborted) throw error;
              return null;
            }
          };
          const discoverBoundApps = async (
            datasetId: string,
            targetRevision: DatasetRevision | (() => Promise<DatasetRevision>),
            extra: {
              targetSources?: { schemaSql: string; operationSource: string };
              previousRevision?: DatasetRevision;
              previousSources?: { schemaSql: string; operationSource: string };
              initialPermissionsPage?: DatasetPermissionsPage;
            } = {},
          ) => {
            const found = await discoverDatasetBoundApps({
              datasetId,
              targetRevision,
              ...extra,
              permissionsPage:
                "permissions" in data && data.permissions
                  ? async () =>
                      data.permissions!({
                        action: "permissions",
                        workspaceId: input.workspaceId,
                        datasetId,
                        limit: 100,
                      })
                  : undefined,
              historyRevision:
                "historyRevision" in data && data.historyRevision
                  ? async (revisionSha256) => data.historyRevision!({ datasetId, revisionSha256 })
                  : undefined,
              lookupLocalApps,
              judgeLocalForms: (ids, target, sources) =>
                judgeLocalForms(datasetId, ids, target, sources),
              readShareLinkPublication: dependencies.readShareLinkPublication
                ? (pubId, sig) =>
                    dependencies.readShareLinkPublication!(operation.workspace, pubId, sig)
                : undefined,
              signal: operation.signal,
            });
            current();
            return {
              ...(found.boundApps.length > 0 ? { boundApps: found.boundApps } : {}),
              ...(found.boundAppsIncomplete ? { boundAppsIncomplete: true as const } : {}),
            };
          };
          const preparedWithBoundApps = async (prepared: LocalDatasetMigrationPreparation) => {
            const approved = await Promise.resolve()
              .then(() => data.approvedArtifacts(prepared.revision.datasetId))
              .catch(() => null);
            current();
            const previousSources =
              approved &&
              approved.revision.revisionSha256 === prepared.previousRevision.revisionSha256
                ? { schemaSql: approved.schemaSql, operationSource: approved.operationSource }
                : undefined;
            const targetSources = {
              schemaSql: prepared.schemaSql,
              operationSource: prepared.operationSource,
            };
            const preservesAccess = datasetRevisionsCompatibleWithSources(
              { revision: prepared.previousRevision, ...previousSources },
              { revision: prepared.revision, ...targetSources },
            );
            return {
              kind: "migration-prepared" as const,
              ...DatasetMigrationPreparation.parse({
                ...prepared,
                preservesAccess,
                expected: { ...prepared.expected, workspaceId: input.workspaceId },
                candidate: {
                  ...prepared.candidate,
                  expected: { ...prepared.candidate.expected, workspaceId: input.workspaceId },
                },
                ...(await discoverBoundApps(prepared.revision.datasetId, prepared.revision, {
                  targetSources,
                  previousRevision: prepared.previousRevision,
                  previousSources,
                })),
                ...reviewWarnings(
                  prepared.revision.definition,
                  prepared.previousRevision.definition,
                ),
              }),
            };
          };
          const credentialGeneration = dependencies.currentCredentialGeneration?.();
          const privateHome = () =>
            !agent &&
            !!dependencies.withMainVersionLock &&
            dependencies.privateHome?.(operation.workspace) === true;
          const privateHost = async (datasetId: string, signal: AbortSignal) => {
            if (
              !privateHome() ||
              (await dependencies.collectionPlace?.(operation.workspace, datasetId, signal))
                ?.kind !== "here"
            )
              return null;
            current();
            const host = await localHost();
            return privateHome() && host.privateList(datasetId) ? host : null;
          };
          const privateFieldHere = async (
            field: GuardedField & { datasetPath: string },
            host: LocalDatasetHost,
            signal: AbortSignal,
            restoring = false,
          ) => {
            const { workspaceId, rootPath } = operation.workspace;
            if (!rootPath || !dependencies.hasDrafts) return false;
            await flushSourceCapture();
            if (sourceCapture.heldFiles.length || sourceCapture.deferredWrites.length) return false;
            invalidateDatasetAddresses({ workspaceId });
            const same = await withSourceAdapter(async (adapter) => {
              // Only Main's files are on disk. Other versions can still refer to
              // this list, including archived versions and their preview apps.
              const versions = await adapter.listVersions({ workspaceId, includeArchived: true });
              return (
                versions.length === 1 &&
                versions[0]?.id === "main" &&
                (await adapter.getActiveVersion({ workspaceId }))?.id === "main" &&
                (await resolveDatasetAddress(adapter, workspaceId, field.datasetPath, signal)) ===
                  field.datasetId
              );
            });
            if (
              !same ||
              (!restoring && !(await noSavedFieldUses(rootPath, field, signal))) ||
              (await dependencies.hasDrafts(workspaceId))
            )
              return false;
            current();
            return !signal.aborted && privateHome() && host.privateList(field.datasetId);
          };
          const migrationAuthority = {
            workspaceId: input.workspaceId,
            sourceWorkspaceId: input.workspaceId,
            assertCurrent() {
              current();
              if (dependencies.currentCredentialGeneration?.() !== credentialGeneration)
                throw new Error("Your server session changed. Try again.");
            },
            approvedArtifacts: (datasetId: string) => data.approvedArtifacts(datasetId),
            prepareMigrationCandidate: async (
              value: Parameters<NonNullable<OwnerDatasetData["prepareMigrationCandidate"]>>[0],
            ) => {
              migrationAuthority.assertCurrent();
              if (!data.prepareMigrationCandidate)
                throw new Error("Collection rule changes are unavailable on this host.");
              const candidate = await data.prepareMigrationCandidate(value);
              // The host keeps one review per Collection, so this one replaced any
              // earlier one. A refusal above can leave the earlier review alive. Only
              // the entry ends here: undoing its source files would overwrite the ones
              // just captured.
              for (const pending of [...migrations.values()])
                if (
                  pending.workspaceId === input.workspaceId &&
                  pending.review.revision.datasetId === value.revision.datasetId
                )
                  pending.clear();
              return candidate;
            },
            approveMigrationCandidate: (
              value: Parameters<NonNullable<OwnerDatasetData["approveMigrationCandidate"]>>[0],
            ) => {
              migrationAuthority.assertCurrent();
              if (!data.approveMigrationCandidate)
                throw new Error("Collection rule changes are unavailable on this host.");
              return data.approveMigrationCandidate({ ...value, approvalAgent });
            },
            discardMigrationCandidate: (
              value: Parameters<NonNullable<OwnerDatasetData["discardMigrationCandidate"]>>[0],
            ) => {
              migrationAuthority.assertCurrent();
              if (!data.discardMigrationCandidate)
                throw new Error("Collection rule changes are unavailable on this host.");
              return data.discardMigrationCandidate(value);
            },
          };
          if (
            input.action === "approveMigration" ||
            input.action === "discardMigration" ||
            input.action === "migrationPreviewPage"
          ) {
            const pending = migrations.get(input.preparationId);
            if (
              !pending ||
              pending.caller !== key ||
              pending.workspaceId !== input.workspaceId ||
              pending.signal !== operation.signal ||
              pending.scope !== operation.scope ||
              pending.credentialGeneration !== credentialGeneration
            ) {
              throw new Error("This Collection review expired. Prepare the change again.");
            }
            const candidate = {
              workspaceId: input.workspaceId,
              datasetId: pending.review.revision.datasetId,
              candidateId: pending.review.candidate.candidateId,
              signal: operation.signal,
            };
            if (input.action === "migrationPreviewPage") {
              if (pending.review.expiresAtMs <= Date.now() || !data.migrationPreviewPage)
                throw new Error("This Collection review expired. Prepare the change again.");
              const page = await data.migrationPreviewPage({
                ...candidate,
                after: input.after,
                limit: input.limit,
              });
              migrationAuthority.assertCurrent();
              return {
                kind: "migration-preview-page" as const,
                ...DatasetMigrationPreviewPage.parse(page),
              };
            }
            if (input.action === "discardMigration") {
              // Consume before any authority read or SQL, including an uncertain remote reply.
              pending.clear();
              await migrationAuthority.discardMigrationCandidate(candidate);
              migrationAuthority.assertCurrent();
              if (pending.restore) await writeSources(pending.restore);
              return { kind: "migration-discarded" as const };
            }
            // The CLI shares one review list between the Owner and agents.
            if (agent && (pending.review.candidate.restore || pending.recovery))
              throw new Error("Only the Owner can undo a Collection change.");
            if (dependencies.approvals)
              assertRulesOpenToCommands(pending.review.previousRevision.definition);
            const result = await onMainLocked(async () => {
              if (migrations.get(input.preparationId) !== pending)
                throw new Error("This Collection review expired. Prepare the change again.");
              const reviewRequired = () =>
                new FieldReviewRequiredError(
                  pending.recovery
                    ? "The list or its access changed. Review the field in History again."
                    : pending.unused?.addedDate
                      ? "The list or its uses changed. Review the date field again."
                      : "The list or its uses changed. Review this field removal again.",
                );
              // The host binds a recovery to its private approval path at preparation.
              // An ordinary approval cannot opt out or turn it into a removal receipt.
              if (pending.recovery && input.onlyIfUnused) throw reviewRequired();
              const field = pending.recovery ?? (input.onlyIfUnused ? pending.unused : undefined);
              if (
                (input.onlyIfUnused || (pending.unused && pending.review.candidate.restore)) &&
                !field
              )
                throw reviewRequired();
              // Consume before any authority read or SQL, including an uncertain remote reply.
              pending.clear();
              const approval = { ...input, signal: operation.signal };
              if (!field)
                return approveLocalDatasetMigration(migrationAuthority, pending.review, approval);
              try {
                const host = await privateHost(field.datasetId, operation.signal);
                if (host !== field.host) throw reviewRequired();
                return await host.withExclusiveDatasets(
                  [field.datasetId],
                  operation.signal,
                  async (exclusive) => {
                    const beforeCommit = () => {
                      migrationAuthority.assertCurrent();
                      if (!privateHome() || !host.privateList(field.datasetId))
                        throw reviewRequired();
                    };
                    const eligible = await privateFieldHere(
                      field,
                      host,
                      AbortSignal.any([operation.signal, AbortSignal.timeout(5000)]),
                      !!pending.recovery,
                    ).catch(() => {
                      migrationAuthority.assertCurrent();
                      return false;
                    });
                    if (
                      !eligible ||
                      !sameCursor(
                        pending.review.expected,
                        host.approvedArtifacts(field.datasetId).cursor,
                      )
                    )
                      throw reviewRequired();
                    return approveLocalDatasetMigration(
                      {
                        ...migrationAuthority,
                        approvedArtifacts: host.approvedArtifacts,
                        approveMigrationCandidate: (value) =>
                          exclusive.approveMigrationCandidate(value, beforeCommit),
                      },
                      pending.review,
                      approval,
                    );
                  },
                );
              } catch (error) {
                // This preparation is consumed. Release only its local preview, never retry a commit.
                try {
                  await field.host.discardMigrationCandidate(candidate);
                } catch {
                  // A retired host or expired preview cannot replace the approval failure.
                }
                throw error;
              }
            });
            migrationAuthority.assertCurrent();
            const receipts = fieldReceipts.get(operation.signal);
            receipts?.delete(candidate.datasetId);
            if (input.onlyIfUnused && pending.unused && !pending.review.candidate.restore) {
              const held = receipts ?? new Map<string, FieldReceipt>();
              held.set(candidate.datasetId, {
                id: input.preparationId,
                field: pending.unused,
                caller: key,
                scope: operation.scope,
                credentialGeneration,
                cursor: result.cursor,
                previousHash: pending.review.previousRevision.revisionSha256,
              });
              fieldReceipts.set(operation.signal, held);
            }
            dependencies.collectionRulesChanged?.(input.workspaceId, candidate.datasetId);
            return { kind: "migrated" as const, ...result };
          }
          const prepareMigration = async (
            selection:
              | {
                  datasetId: string;
                  descriptorPath: string;
                  migrationPath: string | null;
                  restore?: Record<string, string>;
                }
              | { undo: DatasetHistoryRevision; restore?: undefined; recovery?: PrivateField },
          ) => {
            if (migrations.size + preparingMigrations >= 8)
              throw new Error(
                "Too many Collection changes await approval. Finish or discard a review.",
              );
            preparingMigrations++;
            try {
              if (!capturesFirst) {
                await flushSourceCapture();
                current();
              }
              const prepared =
                "undo" in selection
                  ? await prepareLocalDatasetRestore(migrationAuthority, {
                      saved: selection.undo,
                      restoreRemovedField: !!selection.recovery,
                      signal: operation.signal,
                    })
                  : await withSourceAdapter(async (adapter) => {
                      await onMain(adapter);
                      return prepareLocalDatasetMigration(migrationAuthority, {
                        ...selection,
                        adapter,
                        signal: operation.signal,
                      });
                    });
              migrationAuthority.assertCurrent();
              const { signal } = operation;
              const preparationId = prepared.preparationId;
              const clear = () => {
                migrations.delete(preparationId);
                signal.removeEventListener("abort", expire);
                clearTimeout(timer);
              };
              const expire = () => {
                clear();
              };
              const timer = setTimeout(expire, Math.max(0, prepared.expiresAtMs - Date.now()));
              timer.unref();
              migrations.set(prepared.preparationId, {
                caller: key,
                workspaceId: input.workspaceId,
                signal: operation.signal,
                scope: operation.scope,
                credentialGeneration,
                review: structuredClone(prepared),
                restore: selection.restore,
                recovery: "undo" in selection ? selection.recovery : undefined,
                clear,
              });
              operation.signal.addEventListener("abort", expire, { once: true });
              return prepared;
            } finally {
              preparingMigrations--;
            }
          };
          /** Ends a review this request prepared but does not hand back, here and on the host. */
          const releaseReview = async (prepared: LocalDatasetMigrationPreparation) => {
            migrations.get(prepared.preparationId)?.clear();
            await migrationAuthority.discardMigrationCandidate({
              workspaceId: input.workspaceId,
              datasetId: prepared.revision.datasetId,
              candidateId: prepared.candidate.candidateId,
              signal: operation.signal,
            });
          };
          if (input.action === "deletePreview") {
            if (!data.deletePreview)
              throw new Error("Collection deletion is unavailable. Update dohc and try again.");
            const result = DatasetDeletePreview.parse(await data.deletePreview(input));
            current();
            if (
              result.cursor.workspaceId !== input.workspaceId ||
              result.cursor.datasetId !== input.datasetId
            )
              throw new Error("This deletion review belongs to another Collection.");
            return { kind: "delete-preview" as const, ...result };
          }
          if (input.action === "delete") {
            if (
              input.expected.workspaceId !== input.workspaceId ||
              input.expected.datasetId !== input.datasetId
            )
              throw new Error("This deletion belongs to another Collection.");
            if (!data.deleteDataset)
              throw new Error("Collection deletion is unavailable. Update dohc and try again.");
            // Its records go with it, and so does the wait for a person.
            if (dependencies.approvals)
              assertRulesOpenToCommands(
                (await data.approvedArtifacts(input.datasetId)).revision.definition,
              );
            const result = DatasetDeleted.parse(await data.deleteDataset(input));
            current();
            if (result.datasetId !== input.datasetId)
              throw new Error(
                "dohc did not confirm this Collection deletion. Refresh the Collection.",
              );
            return { kind: "deleted" as const, ...result };
          }
          if (input.action === "lifecycle") {
            if (!data.lifecycle) throw new Error("Collection archive controls are unavailable.");
            const result = await data.lifecycle(input);
            current();
            return { kind: "lifecycle" as const, ...result };
          }
          if (input.action === "archive" || input.action === "restore") {
            const action = data[input.action];
            if (!action) throw new Error("Collection archive controls are unavailable.");
            const result = await action(input);
            current();
            if (input.action === "restore")
              dependencies.collectionRulesChanged?.(input.workspaceId, input.datasetId);
            return { kind: "lifecycle-updated" as const, ...result };
          }
          if (input.action === "pendingAttempts") {
            if (!data.pendingAttempts) throw new Error("Pending submission review is unavailable.");
            const result = await data.pendingAttempts(input);
            current();
            return { kind: "pending-attempts" as const, ...result };
          }
          if (input.action === "reconcileAttempt") {
            if (!data.reconcileAttempt)
              throw new Error("Pending submission review is unavailable.");
            const result = await data.reconcileAttempt(input);
            current();
            return { kind: "attempt-reconciled" as const, ...result };
          }
          if (input.action === "cancelAttempt") {
            if (!data.cancelAttempt)
              throw new Error("Pending submission cancellation is unavailable.");
            const result = await data.cancelAttempt(input);
            current();
            return { kind: "attempt-cancelled" as const, ...result };
          }
          if (input.action === "historyRevision") {
            if (!data.historyRevision)
              throw new Error(
                "Saved Collection rules are unavailable. Update the host and try again.",
              );
            const result = DatasetHistoryRevision.parse(await data.historyRevision(input));
            current();
            if (
              result.revision.datasetId !== input.datasetId ||
              result.revision.revisionSha256 !== input.revisionSha256
            )
              throw new Error("This revision belongs to another Collection change.");
            return {
              kind: "history-revision" as const,
              ...result,
              generatedSources: hasGeneratedDatasetSources(result.revision, result.schemaSql),
            };
          }
          if (input.action === "prepareHistoryRestore") {
            const unavailable = () =>
              new FieldReviewRequiredError(
                "The list changed or Undo expired. Check History before changing the field.",
              );
            const receipts = fieldReceipts.get(operation.signal);
            const receipt = input.undoRemoval && receipts?.get(input.datasetId);
            if (input.undoRemoval) {
              if (
                !receipt ||
                receipt.caller !== key ||
                receipt.id !== input.undoRemoval ||
                receipt.scope !== operation.scope ||
                receipt.credentialGeneration !== credentialGeneration ||
                receipt.cursor.workspaceId !== input.workspaceId ||
                receipt.field.datasetId !== input.datasetId ||
                request.action !== "prepareHistoryRestore" ||
                request.datasetPath !== receipt.field.datasetPath ||
                receipt.previousHash !== input.targetRevisionSha256 ||
                receipt.cursor.approvedRevisionHash !== input.changedRevisionSha256 ||
                !privateHome()
              )
                throw unavailable();
              receipts?.delete(input.datasetId);
              if ((await privateHost(input.datasetId, operation.signal)) !== receipt.field.host)
                throw unavailable();
            }
            if (!data.historyRevision)
              throw new Error(
                "Saved Collection rules are unavailable. Update the host and try again.",
              );
            await requireMain();
            const approved = await data.approvedArtifacts(input.datasetId);
            current();
            if (receipt && !sameCursor(receipt.cursor, approved.cursor)) throw unavailable();
            if (
              !approved.active ||
              approved.revision.revision !== input.revision ||
              approved.revision.revisionSha256 !== input.revisionSha256
            )
              throw new Error("The Collection changed. Refresh History before restoring rules.");
            const saved = await data.historyRevision({
              datasetId: input.datasetId,
              revisionSha256: input.targetRevisionSha256,
            });
            current();
            if (saved.revision.revisionSha256 !== input.targetRevisionSha256)
              throw new Error("The saved rules differ from this selection. Refresh History.");
            const changed = await data.historyRevision({
              datasetId: input.datasetId,
              revisionSha256: input.changedRevisionSha256,
            });
            current();
            if (changed.revision.revisionSha256 !== input.changedRevisionSha256)
              throw new Error("The selected change differs from History. Refresh History.");
            // The latest change, with nothing saved since, comes undone with its
            // records: rules and records return to the moment before it. Only
            // the Owner undoes; agents get the reversing change below.
            if (
              !agent &&
              changed.revision.revisionSha256 === approved.revision.revisionSha256 &&
              data.history
            ) {
              const latest = await data.history({ datasetId: input.datasetId, limit: 1 });
              current();
              const entry = latest.entries[0];
              if (
                entry?.revision === latest.headRevision &&
                entry.schema?.previousRevisionHash === saved.revision.revisionSha256 &&
                entry.schema.revisionHash === changed.revision.revisionSha256
              ) {
                const prepared = await prepareMigration({ undo: saved });
                if (receipt) {
                  const pending = migrations.get(prepared.preparationId);
                  if (
                    !pending ||
                    !sameCursor(receipt.cursor, prepared.expected) ||
                    prepared.candidate.restore?.revision !== receipt.cursor.revision - 1
                  ) {
                    await releaseReview(prepared);
                    throw unavailable();
                  }
                  pending.unused = receipt.field;
                }
                return await preparedWithBoundApps(prepared);
              }
            }
            // A notice must never generate or apply a compensating change.
            if (receipt) throw unavailable();
            // Only the explicit History review presents restored values. Chat and
            // notice Undo can approve immediately and must never enter this path.
            if (
              request.action === "prepareHistoryRestore" &&
              request.reviewRemovedField &&
              privateHome()
            ) {
              const table = saved.revision.definition.tables[0];
              const smaller = changed.revision.definition.tables[0];
              const removed = table?.fields.find(
                (f) =>
                  f.type !== "button" &&
                  smaller &&
                  !smaller.fields.some((other) => other.fieldId === f.fieldId),
              );
              if (table && removed) {
                if (changed.revision.revisionSha256 !== approved.revision.revisionSha256)
                  throw new Error(
                    "This list’s rules changed again. You can add a blank field in Fields and names.",
                  );
                const host = await privateHost(input.datasetId, operation.signal);
                const field = {
                  datasetId: input.datasetId,
                  datasetPath: request.datasetPath,
                  tableId: table.tableId,
                  fieldId: removed.fieldId,
                };
                if (!host || !(await privateFieldHere(field, host, operation.signal, true)))
                  throw new Error(
                    "Restoring saved field values requires a private list on Main with no drafts.",
                  );
                const prepared = await prepareMigration({
                  undo: saved,
                  recovery: { ...field, host },
                });
                return await preparedWithBoundApps(prepared);
              }
            }
            const generated = generateDatasetHistoryRestore(approved, saved, changed);
            const expected = describeDatasetRevision({
              definition: generated.definition,
              revision: approved.revision.revision + 1,
              schemaSql: generated.schemaSql,
              operationSource: generated.operationSource,
            });
            await onMainLocked(() =>
              dependencies.createSources(operation.workspace, generated.files, operation.signal),
            );
            current();
            const prepared = await prepareMigration({
              datasetId: input.datasetId,
              descriptorPath: generated.descriptorPath,
              migrationPath: generated.migrationPath,
            });
            current();
            if (
              prepared.previousRevision.revisionSha256 !== approved.revision.revisionSha256 ||
              prepared.revision.revisionSha256 !== expected.revisionSha256 ||
              prepared.migrationSql !== generated.migrationSql
            ) {
              await releaseReview(prepared);
              throw new Error(
                "The Collection changed while preparing this restore. Refresh History and review it again.",
              );
            }
            return await preparedWithBoundApps(prepared);
          }
          if (input.action === "history") {
            if (!("history" in data) || !data.history)
              throw new Error("Collection history is unavailable. Restart dohc and try again.");
            const result = await data.history(input);
            current();
            // History names each automation as its Collection names it now.
            const names = new Map<string, string | null>();
            for (const entry of result.entries) {
              const automationId = entry.automation?.automationId;
              if (
                automationId !== undefined &&
                entry.automation?.name === undefined &&
                !names.has(automationId)
              )
                names.set(
                  automationId,
                  (await dependencies.automationName?.(operation.workspace, automationId)) ?? null,
                );
            }
            current();
            const entries = result.entries.map((entry) => {
              const name = entry.automation && names.get(entry.automation.automationId);
              return name && entry.automation && entry.automation.name === undefined
                ? { ...entry, automation: { ...entry.automation, name } }
                : entry;
            });
            const people = dependencies.historyPeople?.(caller, operation.workspace);
            if (!people) return { kind: "history" as const, ...result, entries };
            const appRoot = async (publicationId: string) => {
              const held = (await lookupLocalApps([publicationId]))?.get(publicationId);
              if (held) return held.appRoot;
              const shared = await dependencies.readShareLinkPublication?.(
                operation.workspace,
                publicationId,
                AbortSignal.any([operation.signal, AbortSignal.timeout(5_000)]),
              );
              return shared?.active && !shared.operatorTakedown && shared.linkCurrent !== false
                ? parseAppPublicationCandidate(shared.candidate, APP_PUBLICATION_LIMITS).appRoot
                : null;
            };
            const named = await collectionHistoryAuthors(entries, {
              ...people,
              app: async (publicationId) => {
                const root = await appRoot(publicationId);
                return root === null ? null : root.slice(root.lastIndexOf("/") + 1);
              },
            });
            current();
            return { kind: "history" as const, ...result, entries: named };
          }
          if (input.action === "permissions") {
            if (!("permissions" in data) || !data.permissions)
              throw new Error("Collection access is unavailable on this computer.");
            const result = await data.permissions(input);
            current();
            const place = await dependencies.collectionPlace?.(
              operation.workspace,
              input.datasetId,
              operation.signal,
            );
            current();
            // Each page names the apps on it.
            const bound = await discoverBoundApps(
              input.datasetId,
              async () => (await data.approvedArtifacts(input.datasetId)).revision,
              { initialPermissionsPage: result },
            );
            return {
              kind: "permissions" as const,
              ...result,
              ...(place ? { place } : {}),
              ...bound,
            };
          }
          if (input.action === "setGrant" || input.action === "removeGrant") {
            // A person reaches a Collection through the workspace's server.
            if (input.action !== "removeGrant") {
              const place = await dependencies.collectionPlace?.(
                operation.workspace,
                input.datasetId,
                operation.signal,
              );
              current();
              if (place?.kind === "here")
                throw new Error("Sync this workspace with a server before giving a person access.");
            }
            if (!("setGrant" in data) || !data.setGrant)
              throw new Error("Collection access is unavailable on this computer.");
            await data.setGrant(input);
            current();
            return { kind: "grant-updated" as const };
          }
          if (input.action === "describe") {
            const result =
              "inspect" in data && data.inspect
                ? await data.inspect(input.datasetId, { includeArchived: input.includeArchived })
                : {
                    dataset: await data.describe(input.datasetId, {
                      includeArchived: input.includeArchived,
                    }),
                  };
            current();
            return { kind: "description" as const, ...addressed(result) };
          }
          if (input.action === "types") {
            const { revision } = await data.approvedArtifacts(input.datasetId);
            current();
            if (!operation.workspace.rootPath)
              throw new Error(
                "Open this workspace's folder on this computer to write Collection types.",
              );
            const path = await writeDatasetTypes(operation.workspace.rootPath, revision);
            current();
            return { kind: "types-written" as const, path, revision: revision.revision };
          }
          if (input.action === "sql") {
            if (!("querySql" in data) || !data.querySql)
              throw new Error(
                "Read-only SQL inspection needs a local Collection or a synced Collection copy on this computer.",
              );
            const result = await data
              .querySql({
                datasetId: input.datasetId,
                sql: input.sql,
                params: input.params,
                explain: input.explain,
                limit: input.limit,
                signal: operation.signal,
              })
              .catch((error: unknown) => {
                const code = (error as { code?: unknown } | undefined)?.code;
                if (
                  error instanceof Error &&
                  error.name === "PersistentRuntimeError" &&
                  (code === "invalid_input" || code === "not_authorized")
                )
                  throw new Error(error.message);
                throw error;
              });
            current();
            return { kind: "sql" as const, ...result };
          }
          if (input.action === "trace") {
            if (!("trace" in data) || !data.trace)
              throw new Error("Operation traces are unavailable for this Collection.");
            const result = await data.trace({
              datasetId: input.datasetId,
              limit: input.limit,
            });
            current();
            return { kind: "trace" as const, ...result };
          }
          if (input.action === "upload") {
            const description = await data.describe(input.datasetId);
            current();
            if (
              !description.tables.some((table) =>
                table.fields.some(
                  (field) => field.fieldId === input.fieldId && field.type === "attachment",
                ),
              ) ||
              !description.operations.some(
                (action) => !action.readOnly && action.fieldIds.includes(input.fieldId),
              )
            )
              throw new Error("Choose an editable Collection file field.");
            assertTheirs();
            const result = await data.upload({ ...input, signal: operation.signal });
            current();
            return { kind: "uploaded" as const, ...result };
          }
          if (input.action === "file") {
            const result = await data.file({ ...input, signal: operation.signal });
            current();
            return { kind: "file" as const, ...result };
          }
          if (input.action === "createForm") {
            const approved = await data.approvedArtifacts(input.datasetId);
            current();
            if (
              !approved.active ||
              approved.revision.revision !== input.revision ||
              approved.revision.revisionSha256 !== input.revisionSha256
            ) {
              throw new Error(
                "Collection rules changed. Reload the Collection before creating a form.",
              );
            }
            const generated = generateDatasetFormSources({
              ...input,
              datasetPath: "datasetPath" in request ? request.datasetPath : "",
              approvedRevision: approved.revision,
            });
            const files = Object.fromEntries(
              Object.entries(generated.files).map(([path, source]) => [
                `${input.appRoot}/${path}`,
                source,
              ]),
            );
            let created: string[] = [];
            let failedStage: CreationStage = "write";
            let rulesChanged = false;
            formFailure = (error) => {
              if (created.length === 0) throw error;
              const remove =
                rulesChanged ||
                error instanceof SourceCreationConflict ||
                error instanceof CreatedFileWriteError;
              return (formPartial = {
                kind: "partial",
                created,
                failedStage: error instanceof DatasetScopeError ? "scope" : failedStage,
                reason: error instanceof Error ? error.message : String(error),
                retry: {
                  mode: remove ? "remove-and-retry" : "resume",
                  instruction: remove
                    ? "Review the listed files in Files, then remove them. Reload the Collection and create the form in an empty folder."
                    : "Try again with the same form settings and folder. dohc keeps matching files and creates only missing files.",
                },
              });
            };
            try {
              await dependencies.createSources(
                operation.workspace,
                files,
                operation.signal,
                (stage, paths) => {
                  failedStage = stage;
                  created = [...paths];
                },
              );
              created = Object.keys(files);
              current();
              failedStage = "revision";
              const latest = await data.approvedArtifacts(input.datasetId);
              current();
              if (!latest.active || latest.revision.revisionSha256 !== input.revisionSha256) {
                rulesChanged = true;
                throw new Error("Collection rules changed.");
              }
              return { kind: "form-created" as const, appRoot: input.appRoot, paths: created };
            } catch (error) {
              return formFailure(error);
            }
          }
          if (input.action === "discard") {
            (await localHost()).discard(input.preparationId);
            return { kind: "discarded" as const };
          }
          if (input.action === "prepareSchemaChange" || input.action === "prepareRelationChoices") {
            await requireMain();
            const approved = await data.approvedArtifacts(input.datasetId);
            current();
            if (!approved.active)
              throw new Error(
                "This Collection is unavailable. Reconnect to its host and try again.",
              );
            if (
              approved.revision.revision !== input.revision ||
              approved.revision.revisionSha256 !== input.revisionSha256
            )
              throw new Error(
                "Collection rules changed. Refresh the Collection before changing fields.",
              );
            const changed =
              input.action === "prepareSchemaChange"
                ? generateDatasetSchemaChange({
                    ...approved,
                    change: input.change,
                    numberMarks: dependencies.numberMarks?.(),
                  })
                : generateDatasetRelationChoices({
                    ...approved,
                    tableId: input.tableId,
                    fieldId: input.fieldId,
                    labelFieldId: input.labelFieldId,
                  });
            const generated = changed;
            const expected = describeDatasetRevision({
              definition: generated.definition,
              revision: input.revision + 1,
              schemaSql: generated.schemaSql,
              operationSource: generated.operationSource,
            });
            // Avoid writing draft revision files for a change that would stop pending deliveries.
            // Local forms allow non-breaking generated edits and refuse only breaking changes.
            // The local host checks again at approval in case a link opens during review.
            if (!datasetRevisionsPreserveAccess(approved.revision, expected)) {
              const place = await dependencies.collectionPlace?.(
                operation.workspace,
                input.datasetId,
                operation.signal,
              );
              current();
              if (place?.kind === "here") {
                const refusal = (await localHost()).intakes.changeRefusal(
                  input.datasetId,
                  expected,
                  generated.schemaSql,
                  generated.operationSource,
                );
                if (refusal) throw new FieldChangeRefusalError(refusal);
              }
            }
            const prepared = await (async () => {
              await onMainLocked(() => writeSources(generated.files));
              current();
              return prepareMigration({
                datasetId: input.datasetId,
                descriptorPath: generated.descriptorPath,
                migrationPath: generated.migrationPath,
              });
            })().catch(async (error: unknown) => {
              throw fieldChangeRefusal(error) ?? error;
            });
            current();
            if (
              prepared.previousRevision.revisionSha256 !== input.revisionSha256 ||
              prepared.revision.revisionSha256 !== expected.revisionSha256 ||
              prepared.migrationSql !== generated.migrationSql
            ) {
              await releaseReview(prepared);
              throw new Error(
                "The Collection change differs from this review. Refresh the Collection and prepare it again.",
              );
            }
            const result = await preparedWithBoundApps(prepared);
            if (
              input.action === "prepareSchemaChange" &&
              (input.change.kind === "removeField" ||
                (input.change.kind === "addField" && input.change.field.type === "date")) &&
              request.action === "prepareSchemaChange" &&
              request.checkUnused &&
              privateHome() &&
              hasGeneratedDatasetSources(
                approved.revision,
                approved.schemaSql,
                approved.operationSource,
              )
            ) {
              const { datasetId, change } = input;
              const { tableId } = change;
              const fieldId =
                change.kind === "removeField"
                  ? change.fieldId
                  : generated.definition.tables
                      .find((table) => table.tableId === tableId)
                      ?.fields.at(-1)?.fieldId;
              if (!fieldId) return result;
              const field: GuardedField & { datasetPath: string } = {
                datasetId,
                tableId,
                fieldId,
                datasetPath: request.datasetPath,
                ...(change.kind === "addField" && { addedDate: true }),
              };
              try {
                const signal = AbortSignal.any([operation.signal, AbortSignal.timeout(5000)]);
                const host = await privateHost(datasetId, signal);
                if (!host) return result;
                const next = (after: string) =>
                  host.migrationPreviewPage({
                    workspaceId: input.workspaceId,
                    datasetId,
                    candidateId: prepared.candidate.candidateId,
                    after,
                    signal,
                  });
                if (
                  (await onlyNullColumnChange(result, field, next, signal)) &&
                  (await privateFieldHere(field, host, signal))
                ) {
                  const pending = migrations.get(prepared.preparationId);
                  if (pending && pending.review.expiresAtMs > Date.now()) {
                    pending.unused = { ...field, host };
                    result.unusedField = fieldId;
                  }
                }
              } catch {
                // Missing evidence keeps the normal review. Never drop a retired workspace error.
                current();
              }
            }
            return result;
          }
          if (input.action === "prepareMigration") {
            if (request.action !== "prepareMigration")
              throw new Error("This Collection review changed. Prepare it again.");
            const prepared = await prepareMigration({
              ...input,
              descriptorPath: request.datasetPath,
              migrationPath: input.migrationPath ?? null,
            });
            current();
            return await preparedWithBoundApps(prepared);
          }
          if (input.action === "askToApply") {
            if (request.action !== "askToApply")
              throw new Error("This Collection request changed. Ask again.");
            const migrationPath = input.migrationPath ?? null;
            const prepared = await prepareMigration({
              datasetId: input.datasetId,
              descriptorPath: request.datasetPath,
              migrationPath,
            });
            let proposal: ReturnType<typeof collectionChangeProposal>;
            // The file records the change; the person who applies it prepares it again.
            try {
              proposal = collectionChangeProposal(prepared, {
                datasetPath: request.datasetPath,
                migrationPath,
                note: input.note ?? null,
              });
            } finally {
              await releaseReview(prepared);
            }
            current();
            const folder = request.datasetPath.includes("/")
              ? request.datasetPath.slice(0, request.datasetPath.lastIndexOf("/") + 1)
              : "";
            const path = `${folder}changes/${randomUUID()}.json`;
            await dependencies.createSources(
              operation.workspace,
              {
                [path]: `${JSON.stringify(proposal, null, 2)}
`,
              },
              operation.signal,
            );
            current();
            return { kind: "change-asked" as const, path, changeSha256: proposal.changeSha256 };
          }
          // A call always goes without a yes first. The action refuses one that would not save, so a
          // person only answers for one that would, and a saved result needs no answer.
          const invoke = async (call: Parameters<typeof data.invoke>[0]) => {
            const { datasetId, revision, revisionSha256, operationId, idempotencyKey } = call;
            const { workspaceId } = request;
            const { approvals } = dependencies;
            const sent: SentAction = {
              ...{ workspaceId, datasetId, operationId, input: call.input, idempotencyKey },
              agentId: agent && (agent.agentId ?? "unnamed"),
            };
            const invocation = { ...call, ...(agent === null ? {} : { agent }) };
            const rulesNow = async () => {
              const rules = await data.approvedRules(datasetId, { current: true });
              current();
              return rules.revision;
            };
            if (approvedUnder !== null) {
              // Nothing is sent until the rules are still those, so a refusal here is certain.
              const problem = await rulesNow().then(
                ({ revisionSha256, definition }) =>
                  revisionSha256 === approvedUnder
                    ? null
                    : `The rules of ${definition.name} changed after dohc asked.`,
                (error: unknown) =>
                  error instanceof Error ? error.message : "dohc could not read its rules.",
              );
              if (problem)
                throw new AppBackendRuntimeError({
                  code: "rules_changed",
                  message: `${problem.replace(/\.?$/, ".")} dohc asks again when the same call is sent again.`,
                });
              return data.invoke({ ...invocation, approved: true });
            }
            const declined = approvals?.declined(sent);
            if (declined) throw new AppBackendRuntimeError(declined);
            try {
              const saved = await data.invoke(invocation);
              approvals?.saved(sent);
              return saved;
            } catch (error) {
              if (!needsPerson(error)) throw error;
              const rules = await rulesNow();
              const action = rules.definition.operations.find(
                (operation) => operation.operationId === operationId,
              );
              // An action's own refusal can use the same code.
              if (!action?.needsApproval) throw error;
              if (!approvals) return data.invoke({ ...invocation, approved: true });
              if (!("datasetPath" in request)) throw error;
              const { datasetPath } = request;
              throw new AppBackendRuntimeError(
                await approvals.ask({
                  ...sent,
                  collection: rules.definition.name,
                  action: action.label,
                  operation: action.name,
                  datasetPath,
                  rulesSha256: rules.revisionSha256,
                  agent,
                  request: {
                    ...{ action: "invoke", workspaceId, datasetPath, expectedDatasetId: datasetId },
                    ...{ revision, revisionSha256, operationId, input: call.input, idempotencyKey },
                  },
                }),
              );
            }
          };
          if (input.action === "invoke") {
            try {
              invokeSignal.throwIfAborted();
              assertTheirs();
              const { place, ...invoked } = await invoke({ ...input, signal: invokeSignal });
              current();
              return {
                kind: "invoked" as const,
                ...DatasetInvocationResult.parse(invoked),
                ...(place ? { place } : {}),
              };
            } catch (error) {
              current();
              const refusal = refusalOf(error);
              if (refusal) return { kind: "refused" as const, ...refusal };
              throw error;
            }
          }
          if (input.action === "call") {
            const byName = async (fromServer: boolean) => {
              const { revision, ...files } = await data.approvedRules(input.datasetId, {
                current: fromServer,
                operation: input.operation,
              });
              current();
              const { definition } = revision;
              const call = resolveNamedDatasetCall(definition, input, {
                generated: dohcDatasetOperations({ definition, ...files }).has(input.operation),
              });
              return { revision, call };
            };
            const idempotencyKey = input.idempotencyKey ?? randomUUID();
            // A lost answer, a busy Collection and a used key can't be told apart here, so this holds for each.
            const unfinished = (error: unknown) => {
              const problem = error instanceof Error ? error.message : "This change did not finish";
              return new Error(
                `${problem.replace(/\.?$/, ".")} To try again, send the same call with idempotencyKey "${idempotencyKey}" and expectedDatasetId "${input.datasetId}", which never saves twice. Before you use a new key, read the records, because an earlier try may be saved.`,
                { cause: error },
              );
            };
            let named = await byName(false);
            // This computer's copy can be behind a rename, and its server takes a change made under
            // the old rules. So a change goes by the server's names, as does a name the copy lacks.
            if (
              "refused" in named.call ||
              (!named.call.readOnly && input.idempotencyKey !== undefined)
            )
              try {
                named = await byName(true);
              } catch (error) {
                current();
                if (!("refused" in named.call)) throw unfinished(error);
                if (!(error instanceof CollectionServerUnreachableError)) throw error;
              }
            const { revision, call } = named;
            if ("refused" in call) return { kind: "refused" as const, ...call.refused };
            // Only the caller can hold on to a key when an answer is lost, so a change brings its own.
            if (!call.readOnly && input.idempotencyKey === undefined)
              return {
                kind: "refused" as const,
                code: "idempotency_key_required",
                message: `${input.operation} changes records, so send expectedDatasetId "${input.datasetId}" and an idempotencyKey you have never used, such as a short name and random characters. If no answer comes, send the same call with both again and it saves once.`,
              };
            try {
              const { place, ...answer } = await invoke({
                datasetId: input.datasetId,
                operationId: call.operationId,
                revision: revision.revision,
                revisionSha256: revision.revisionSha256,
                input: call.input,
                idempotencyKey,
                signal: operation.signal,
              });
              current();
              const invoked = DatasetInvocationResult.parse(answer);
              // The change is saved by now, so an answer that can't carry the names keeps the ids.
              const translated = DatasetInvocationResult.safeParse({
                ...invoked,
                result: call.result(invoked.result),
              });
              return {
                kind: "invoked" as const,
                ...(translated.success ? translated.data : invoked),
                ...(place ? { place } : {}),
              };
            } catch (error) {
              current();
              if (isAppBackendRuntimeError(error))
                return { kind: "refused" as const, ...call.refusal(error.refusal) };
              throw call.readOnly ? error : unfinished(error);
            }
          }
          if (input.action === "invokeMany") {
            if (!data.invokeMany)
              throw new Error("Changing many records at once is unavailable for this Collection.");
            assertTheirs();
            const batch = await data.invokeMany({
              ...input,
              signal: operation.signal,
              ...(agent === null ? {} : { agent }),
            });
            current();
            return { kind: "invoked-many" as const, ...batch };
          }
          const host = await localHost();
          if (input.action === "approve") {
            const revision = await onMainLocked(() =>
              host.approve({
                ...input,
                approvalAgent,
                signal: operation.signal,
              }),
            );
            current();
            return {
              kind: "approved" as const,
              revision,
              ...reviewWarnings(revision.definition),
            };
          }
          let descriptorPath: string;
          let expectedRevision: string | undefined;
          if (input.action === "create") {
            const generated = generateDatasetSources(input.definition);
            expectedRevision = describeDatasetRevision({
              definition: generated.definition,
              revision: 1,
              schemaSql: generated.files[generated.definition.schemaPath]!,
              operationSource: generated.files[generated.definition.operationsPath]!,
            }).revisionSha256;
            descriptorPath = Object.keys(generated.files).find(
              (path) => path === "dataset.json" || path.endsWith("/dataset.json"),
            )!;
            // The files can't be captured before then, and would stay behind without a Collection.
            await dependencies.recorded?.(operation);
            current();
            await onMainLocked(() =>
              dependencies.createSources(operation.workspace, generated.files, operation.signal),
            ).catch((error: unknown) => {
              if (!(error instanceof SourceCreationConflict)) throw error;
              throw new Error(
                `A Collection or folder named ${datasetBaseFolder(generated.definition)} already exists. Choose another name.`,
                { cause: error },
              );
            });
            current();
          } else {
            descriptorPath = input.descriptorPath;
            await flushSourceCapture();
            current();
          }
          const prepared = await withSourceAdapter(async (adapter) => {
            await onMain(adapter);
            return host.prepare({ descriptorPath, adapter, signal: operation.signal });
          });
          current();
          if (input.action === "prepare")
            return {
              kind: "prepared" as const,
              ...DatasetPreparation.parse({
                ...prepared,
                ...reviewWarnings(prepared.revision.definition),
              }),
            };
          if (prepared.revision.revisionSha256 !== expectedRevision) {
            host.discard(prepared.preparationId);
            throw new Error(
              "Collection source differs from these fields. Choose another folder or review the saved source.",
            );
          }
          // The creation control approves the generated fields and actions it just displayed.
          const revision = await onMainLocked(() =>
            host.approve({
              preparationId: prepared.preparationId,
              revisionSha256: prepared.revision.revisionSha256,
              approvalAgent,
              signal: operation.signal,
            }),
          );
          current();
          return {
            kind: "approved" as const,
            revision,
            ...reviewWarnings(revision.definition),
          };
        },
      );
    } catch (error) {
      if (formPartial) return formPartial;
      if (formFailure) return formFailure(new DatasetScopeError(error));
      const refusal = request.action === "invoke" ? refusalOf(error) : null;
      if (refusal) return { kind: "refused" as const, ...refusal };
      throw error;
    } finally {
      if (invocationId) invocations.delete(invocationId);
    }
  };
}
