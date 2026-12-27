import { sha256Hex } from "@dohc/workspace-core/hash";
import {
  parseAppPublicationCandidate,
  type AppDatasetCapability,
  type AppPublicationCandidate,
} from "@dohc/security-contract/app-publication";
import {
  displayAppDatasetCapability,
  verifyAppDatasetCapability,
} from "@dohc/security-contract/dataset-authorization";
import {
  parseAppBackendInvokeRequest,
  parseAppBackendUploadMeta,
} from "@dohc/security-contract/app-backend";
import type { AppDatasetBinding, DatasetRevision } from "@dohc/security-contract/dataset";
import {
  resolveCompatibleDatasetRevision,
  type DatasetAccess,
  type DatasetAuthority,
  type InvokeDatasetInput,
} from "@dohc/app-backend-runtime/dataset-host";
import type { AppOpenCollectionRequest } from "@dohc/app-browser/host-actions";
import type { JournalDb } from "@dohc/app-backend-runtime/journal";
import {
  isDatasetReopenWaitError,
  isDatasetWorkerFailure,
  type DatasetInvocationResult,
} from "@dohc/app-backend-runtime/supervisor";
import { DatasetChangedError } from "@dohc/app-backend-runtime/dataset-error";
import { LocalStateUnavailableError } from "./workspaceLocalState";
import { APP_PUBLICATION_LIMITS } from "./ownerAppPublication";
import { hasGeneratedDatasetSources } from "./datasetFieldMigration";
import type { AppApprover } from "./appApproval";
import type {
  LocalAppStore,
  LocalAppRow,
  LocalAppPrepared,
  LocalAppStorage,
} from "./localAppStore";
import {
  LocalAppUnavailableError,
  type AppPreviewVisitor,
  type LocalAppAction,
} from "./localAppLaunch";
import { PREVIEW_READ_ONLY } from "./localPreviewStore";
import type { LocalDatasetAgent, LocalDatasetUpload } from "./localDatasetHost";
import {
  parseDatasetAttemptRequest,
  type DatasetAttemptRequest,
} from "@dohc/security-contract/dataset-attempts";

/** One invocation's app authority, and the agent it writes as, read once when the invocation starts. */
export interface LocalDatasetAppContext {
  readonly publicationId: string;
  readonly authorityRevision: number;
  readonly agent: LocalDatasetAgent | null;
  /** The owner previews the app as its share link's visitor. */
  readonly visitor?: AppPreviewVisitor;
}

/** Keep the same publication ID when a Collection moves to the workspace server. */
export function localDatasetAppId(workspaceId: string, candidate: AppPublicationCandidate) {
  return sha256Hex(JSON.stringify(["dohc-local-dataset-app-v1", workspaceId, candidate]));
}

export function parseDatasetAppActivation(prepared: LocalAppPrepared) {
  const candidate = parseAppPublicationCandidate(prepared.candidate, APP_PUBLICATION_LIMITS);
  const capabilities = datasetCapabilitiesOf(candidate, "Choose an app connected to a Collection.");
  return { candidate, capabilities };
}

export function datasetCapabilitiesOf(
  candidate: AppPublicationCandidate,
  message = "Invalid app approval.",
): AppDatasetCapability[] {
  const { capabilities } = candidate;
  if (!capabilities.length || !capabilities.every((capability) => capability.kind === "dataset")) {
    throw new Error(message);
  }
  return capabilities;
}

export function parseAppAttempt(raw: unknown) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new Error("Invalid pending submission request.");
  const { authorityRevision, operation, dataset, ...request } = raw as Record<string, unknown>;
  const parsed = parseDatasetAttemptRequest(request);
  const identity = parseAppBackendInvokeRequest({
    authorityRevision,
    operation,
    input: {},
    idempotencyKey: "attempt",
    ...(Object.hasOwn(raw, "dataset") ? { dataset } : {}),
  });
  return { parsed, identity };
}

export function parseAppUpload(raw: unknown) {
  if (
    !raw ||
    typeof raw !== "object" ||
    Array.isArray(raw) ||
    !("bytes" in raw) ||
    !(raw.bytes instanceof Uint8Array)
  )
    throw new Error("Invalid app upload.");
  const { bytes, ...meta } = raw as Record<string, unknown> & { bytes: Uint8Array };
  const { authorityRevision, ...upload } = parseAppBackendUploadMeta(meta);
  if (upload.byteLength !== bytes.byteLength) throw new Error("Invalid app upload.");
  return { bytes, authorityRevision, upload };
}

export function selectDatasetCapability(
  capabilities: readonly AppDatasetCapability[],
  dataset?: string,
): AppDatasetCapability {
  if (capabilities.length === 1) {
    const only = capabilities[0]!;
    if (dataset !== undefined && only.alias !== dataset) {
      throw new Error("This Collection is not approved for the app.");
    }
    return only;
  }
  if (dataset === undefined) {
    throw new Error("Choose which Collection this app action targets.");
  }
  const matched = capabilities.find((capability) => capability.alias === dataset);
  if (!matched) throw new Error("This Collection is not approved for the app.");
  return matched;
}

/** The Collection a named operation reaches, and whether it only reads, from the app's approval. */
export function approvedOperation(
  candidate: AppPublicationCandidate,
  name: string,
  dataset: string | undefined,
): { dataset: string; readOnly: boolean } | null {
  try {
    const capability = selectDatasetCapability(datasetCapabilitiesOf(candidate), dataset);
    const found = capability.operations.find((operation) => operation.name === name);
    return found ? { dataset: capability.datasetId, readOnly: found.readOnly } : null;
  } catch {
    return null;
  }
}

/** Uses the dataset authority database. No app gets the owner data API or source artifacts. */
export function createLocalDatasetApps(options: {
  db: JournalDb;
  store: LocalAppStore;
  workspaceId: string;
  ownerId: string;
  assertCurrent(): void;
  /** The agent run active in this workspace attachment now, or null. */
  agentRun(): LocalDatasetAgent | null;
  /** The person on this computer, whom a local app's commits are made for. */
  localPersonId(): string;
  approved(datasetId: string): { revision: DatasetRevision; schemaSql: string; active: boolean };
  bind(
    operations: ReadonlyArray<{
      datasetId: string;
      appId: string;
      binding: AppDatasetBinding | null;
    }>,
    commit: () => void,
  ): void;
  invoke(
    context: LocalDatasetAppContext,
    input: InvokeDatasetInput,
  ): Promise<DatasetInvocationResult>;
  upload(context: LocalDatasetAppContext, input: LocalDatasetUpload): Promise<unknown>;
  readFile(
    context: LocalDatasetAppContext,
    input: InvokeDatasetInput,
    fileId: string,
  ): Promise<unknown>;
  attempt(
    context: LocalDatasetAppContext,
    input: Pick<
      InvokeDatasetInput,
      "workspaceId" | "datasetId" | "revision" | "revisionSha256" | "operationId" | "access"
    >,
    request: DatasetAttemptRequest,
  ): unknown;
  datasetRevision?(datasetId: string): number;
  subscribeDatasets?(datasetIds: readonly string[], onWake: () => void): () => void;
  preview?: boolean;
}) {
  const { db } = options;
  const contexts = new WeakSet<LocalDatasetAppContext>();
  const access = (appId: string): DatasetAccess =>
    options.preview ? { kind: "data" } : { kind: "app", appId };
  function verifyCapabilities(value: LocalAppRow): AppDatasetCapability[] {
    const declared = datasetCapabilitiesOf(value.candidate);
    return declared.map((requested) => {
      const approved = options.approved(requested.datasetId);
      if (!approved.active) throw new Error("This Collection is unavailable on this device.");
      return verifyAppDatasetCapability(
        requested,
        resolveCompatibleDatasetRevision(
          db,
          { workspaceId: options.workspaceId, datasetId: requested.datasetId },
          requested,
          approved.revision,
        ),
      );
    });
  }
  function current(id: string, expected?: number) {
    const value = options.store.row(id, expected);
    return { row: value, capabilities: verifyCapabilities(value) };
  }
  /** The approval as Review app shows it: what each operation does in the revision it names, when this device still has that revision. */
  function shown(declared: AppDatasetCapability): AppDatasetCapability {
    try {
      const key = { workspaceId: options.workspaceId, datasetId: declared.datasetId },
        approved = options.approved(declared.datasetId);
      const revision = resolveCompatibleDatasetRevision(db, key, declared, approved.revision);
      let schemaSql = approved.schemaSql;
      if (revision.revisionSha256 !== approved.revision.revisionSha256) {
        const saved = db
          .prepare(
            "SELECT artifacts_json FROM dohc_dataset_catalog_history WHERE workspace_id=? AND dataset_id=? AND revision=?",
          )
          .get(key.workspaceId, key.datasetId, revision.revision);
        const parsed = saved
          ? (JSON.parse(String(saved.artifacts_json)) as { schemaSql?: unknown })
          : null;
        if (typeof parsed?.schemaSql === "string") schemaSql = parsed.schemaSql;
      }
      return displayAppDatasetCapability(
        declared,
        revision,
        hasGeneratedDatasetSources(revision, schemaSql),
      );
    } catch {
      return declared;
    }
  }
  function resolveAuthority(
    context: LocalDatasetAppContext,
    request: { workspaceId: string; datasetId?: string; access: DatasetAccess },
  ): DatasetAuthority {
    if (
      !contexts.has(context) ||
      request.workspaceId !== options.workspaceId ||
      JSON.stringify(request.access) !== JSON.stringify(access(context.publicationId))
    )
      throw new Error("App access is not permitted.");
    const checked = current(context.publicationId, context.authorityRevision);
    const cap = checked.capabilities.find(
      (capability) => request.datasetId && capability.datasetId === request.datasetId,
    );
    if (!cap) throw new Error("App access is not permitted.");
    // A preview is an App too, so it never reaches the owner's files through the owner's identity.
    if (options.preview)
      return {
        caller: { kind: "owner", userId: options.ownerId },
        principalKey: `${options.ownerId}:app-preview:${context.publicationId}`,
        appId: context.publicationId,
        ...(cap.fieldNames ? { fieldNames: true } : {}),
        authorityToken: `preview:${context.publicationId}:${context.authorityRevision}`,
        operationCeiling: {
          readOnlyOnly: true,
          operationIds: cap.operations
            .filter((operation) => operation.readOnly)
            .map((operation) => operation.operationId),
        },
        person: options.localPersonId(),
      };
    // A link's visitor, with the visitor's access and none of the owner's. Each visitor has its own receipts.
    const visitor = context.visitor;
    if (visitor) {
      const appUserId = visitor.user?.appUserId;
      return {
        caller: {
          kind: "link",
          principalId: "preview",
          grantId: "preview",
          ...(appUserId ? { appUserId } : {}),
        },
        principalKey: `${options.ownerId}:preview:${context.publicationId}:${appUserId ?? ""}`,
        appId: context.publicationId,
        authorityToken: String(context.authorityRevision),
      };
    }
    return {
      caller: { kind: "owner", userId: options.ownerId },
      principalKey: `${options.ownerId}:app:${context.publicationId}`,
      appId: context.publicationId,
      authorityToken: String(context.authorityRevision),
      person: options.localPersonId(),
      ...(context.agent === null ? {} : { agent: { depth: context.agent.depth } }),
    };
  }
  async function inContext<T>(
    id: string,
    expected: number,
    signal: AbortSignal | undefined,
    activated: boolean,
    visitor: AppPreviewVisitor | undefined,
    work: (context: LocalDatasetAppContext, checked: ReturnType<typeof current>) => Promise<T>,
  ): Promise<T> {
    signal?.throwIfAborted();
    // Read once here and handed to the work, which starts in this same turn.
    const checked = current(id, expected);
    // While an agent run is active, an invocation is the run's and keeps its chain
    // depth, unless a person's click or key press in the app started it, as dohc's
    // bootstrap reports. The invocation keeps its attribution after the run ends.
    const run = options.agentRun(),
      agent = run === null || activated || visitor ? null : Object.freeze({ depth: run.depth });
    const context = Object.freeze({
      publicationId: id,
      authorityRevision: expected,
      agent,
      ...(visitor && { visitor: Object.freeze({ user: visitor.user }) }),
    });
    contexts.add(context);
    try {
      const result = await work(context, checked);
      signal?.throwIfAborted();
      current(id, expected);
      return result;
    } catch (error) {
      if (
        !signal?.aborted &&
        (isDatasetWorkerFailure(error) ||
          isDatasetReopenWaitError(error) ||
          error instanceof LocalStateUnavailableError ||
          (error instanceof DatasetChangedError &&
            /while dohc (read|reopened) it/i.test(error.message)))
      ) {
        current(id, expected);
        throw new LocalAppUnavailableError(error.message, { cause: error });
      }
      throw error;
    } finally {
      contexts.delete(context);
    }
  }
  return {
    current,
    async checkBrowserPublication(publicationId: string, authorityRevision: number) {
      current(publicationId, authorityRevision);
    },
    async collectionForTable(
      publicationId: string,
      authorityRevision: number,
      input: AppOpenCollectionRequest,
      _signal: AbortSignal,
    ): Promise<string | null> {
      if (options.preview) return null;
      const { capabilities } = current(publicationId, authorityRevision);
      const cap = selectDatasetCapability(capabilities, input.dataset);
      const approved = options.approved(cap.datasetId);
      const matches = approved.revision.definition.operations.some(
        ({ tableId, operationId }) =>
          tableId === input.table && cap.operations.some((op) => op.operationId === operationId),
      );
      return approved.active && matches ? cap.datasetId : null;
    },
    async activate(
      prepared: LocalAppPrepared,
      signal: AbortSignal,
      by: AppApprover,
      expectedAuthorityRevision?: number,
    ) {
      options.assertCurrent();
      signal.throwIfAborted();
      const { candidate, capabilities: declaredList } = parseDatasetAppActivation(prepared);
      const verified = declaredList.map((declared) => {
        let approved;
        try {
          approved = options.approved(declared.datasetId);
        } catch (error) {
          if (declaredList.length > 1) {
            throw new Error("All Collections used by this app must be active on the same host.");
          }
          throw error;
        }
        if (!approved.active) {
          throw new Error(
            declaredList.length > 1
              ? "All Collections used by this app must be active on the same host."
              : "This Collection is unavailable on this device.",
          );
        }
        return verifyAppDatasetCapability(declared, approved.revision);
      });
      const publicationId = localDatasetAppId(options.workspaceId, candidate);
      const resourceId = verified.length === 1 ? verified[0]!.datasetId : "";
      const newBindings = verified.map((cap) => {
        const { operations: _, name: _name, alias: _alias, ...binding } = cap;
        return { datasetId: cap.datasetId, appId: publicationId, binding };
      });
      return options.store.activate(
        {
          kind: "dataset",
          resourceId,
          publicationId,
          prepared,
          by,
          ...(expectedAuthorityRevision === undefined ? {} : { expectedAuthorityRevision }),
        },
        signal,
        (existing, _displaced, commit) => {
          const retireBindings =
            existing && existing.publicationId !== publicationId
              ? datasetCapabilitiesOf(existing.candidate).map((cap) => ({
                  datasetId: cap.datasetId,
                  appId: existing.publicationId,
                  binding: null,
                }))
              : [];
          options.bind([...newBindings, ...retireBindings], commit);
        },
      );
    },
    /** The store has checked the root's authority. The Dataset itself may no longer be approved. */
    withdrawBinding(value: LocalAppRow, commit: () => void) {
      options.bind(
        datasetCapabilitiesOf(value.candidate).map((cap) => ({
          datasetId: cap.datasetId,
          appId: value.publicationId,
          binding: null,
        })),
        commit,
      );
    },
    describe(value: LocalAppRow) {
      const declared = datasetCapabilitiesOf(value.candidate);
      let active = false;
      try {
        current(value.publicationId, value.authorityRevision);
        active = true;
      } catch {}
      const formatted = declared.map((capability) => shown(capability));
      return {
        publicationId: value.publicationId,
        authorityRevision: value.authorityRevision,
        appRoot: value.appRoot,
        sourceRevision: value.candidate.sourceRevision,
        ...(formatted.length === 1
          ? { datasetCapability: formatted[0]! }
          : { datasetCapabilities: formatted }),
        approved: options.store.held(value),
        active,
      };
    },
    request(
      publicationId: string,
      action: LocalAppAction,
      raw: unknown,
      signal?: AbortSignal,
      activated = false,
      visitor?: AppPreviewVisitor,
    ): Promise<unknown> {
      if (action === "list" || action === "create")
        throw new Error("This app is not approved for document Collection access.");
      if (options.preview && (action === "attempt" || action === "upload"))
        throw new Error(PREVIEW_READ_ONLY);
      if (action === "attempt") {
        const { parsed, identity } = parseAppAttempt(raw);
        return inContext(
          publicationId,
          identity.authorityRevision,
          signal,
          activated,
          visitor,
          async (context, { capabilities }) => {
            const cap = selectDatasetCapability(capabilities, identity.dataset);
            const operation = cap.operations.find(
              (operation) => operation.name === identity.operation && !operation.readOnly,
            );
            if (!operation) throw new Error("This action is not approved for the app.");
            return options.attempt(
              context,
              {
                workspaceId: options.workspaceId,
                datasetId: cap.datasetId,
                revision: cap.revision,
                revisionSha256: cap.revisionSha256,
                operationId: operation.operationId,
                access: { kind: "app", appId: publicationId },
              },
              parsed,
            );
          },
        );
      }
      if (action === "upload") {
        const { bytes, authorityRevision, upload } = parseAppUpload(raw);
        return inContext(
          publicationId,
          authorityRevision,
          signal,
          activated,
          visitor,
          async (context, { capabilities }) => {
            const cap = selectDatasetCapability(capabilities, upload.dataset);
            // A previewed visitor needs a write a link's visitor can run, as the share link does.
            if (
              !cap.operations.some(
                (operation) => !operation.readOnly && (!visitor || operation.access === "link"),
              )
            )
              throw new Error("This app cannot upload files.");
            return options.upload(context, {
              datasetId: cap.datasetId,
              revision: cap.revision,
              revisionSha256: cap.revisionSha256,
              idempotencyKey: upload.idempotencyKey,
              name: upload.name,
              contentType: upload.contentType,
              bytes,
              signal,
            });
          },
        );
      }
      const input = parseAppBackendInvokeRequest(raw, "bulk");
      return inContext(
        publicationId,
        input.authorityRevision,
        signal,
        activated,
        visitor,
        async (context, { capabilities }) => {
          const cap = selectDatasetCapability(capabilities, input.dataset);
          const operation = cap.operations.find(
            (operation) =>
              operation.name === input.operation && (action !== "query" || operation.readOnly),
          );
          if (!operation) throw new Error("This action is not approved for the app.");
          if (options.preview && !operation.readOnly) throw new Error(PREVIEW_READ_ONLY);
          return options.invoke(context, {
            workspaceId: options.workspaceId,
            datasetId: cap.datasetId,
            revision: cap.revision,
            revisionSha256: cap.revisionSha256,
            operationId: operation.operationId,
            idempotencyKey: input.idempotencyKey,
            input: input.input,
            access: access(publicationId),
            signal,
          });
        },
      );
    },
    datasetRevisions: (publicationId: string, expected: number, _visitor?: AppPreviewVisitor) =>
      Object.fromEntries(
        current(publicationId, expected).capabilities.map((cap) => [
          cap.alias ?? "",
          options.datasetRevision?.(cap.datasetId) ?? 0,
        ]),
      ),
    subscribeDatasetChanges: (
      publicationId: string,
      expected: number,
      onWake: () => void,
      _visitor?: AppPreviewVisitor,
    ) =>
      options.subscribeDatasets?.(
        current(publicationId, expected).capabilities.map((cap) => cap.datasetId),
        onWake,
      ) ?? (() => {}),
    readBrowserFile(
      publicationId: string,
      raw: {
        authorityRevision: number;
        fileId: string;
        operation: string;
        input: unknown;
        dataset?: string;
      },
      signal?: AbortSignal,
      visitor?: AppPreviewVisitor,
    ): Promise<unknown> {
      const input = parseAppBackendInvokeRequest({
        authorityRevision: raw.authorityRevision,
        operation: raw.operation,
        input: raw.input,
        idempotencyKey: "file-read",
        ...(raw.dataset === undefined ? {} : { dataset: raw.dataset }),
      });
      return inContext(
        publicationId,
        input.authorityRevision,
        signal,
        false,
        visitor,
        async (context, { capabilities }) => {
          const cap = selectDatasetCapability(capabilities, input.dataset);
          const operation = cap.operations.find(
            (operation) => operation.name === input.operation && operation.readOnly,
          );
          if (
            !operation ||
            typeof raw.fileId !== "string" ||
            !/^[A-Za-z0-9_-]{16,128}$/.test(raw.fileId)
          )
            throw new Error("Choose an approved read action for this file.");
          return options.readFile(
            context,
            {
              workspaceId: options.workspaceId,
              datasetId: cap.datasetId,
              revision: cap.revision,
              revisionSha256: cap.revisionSha256,
              operationId: operation.operationId,
              idempotencyKey: "file-read",
              input: input.input,
              access: access(publicationId),
              signal,
            },
            raw.fileId,
          );
        },
      );
    },
    resolveAuthority,
    owns: (context: object) => contexts.has(context as LocalDatasetAppContext),
  };
}

/** A Dataset app's kind, wherever its Collections are. Only the local engine resolves an app's authority itself. */
export type DatasetAppKind = Omit<
  ReturnType<typeof createLocalDatasetApps>,
  "resolveAuthority" | "owns"
>;

export function localDatasetAppStorage(db: JournalDb): LocalAppStorage {
  return {
    kind: "dataset",
    publicationTable: "local_dataset_apps",
    artifactTable: "local_dataset_app_artifacts",
    resourceColumn: "dataset_id",
    ensureSchema() {
      db.exec(`CREATE TABLE IF NOT EXISTS local_dataset_apps(
    publication_id TEXT PRIMARY KEY, app_root TEXT NOT NULL UNIQUE, dataset_id TEXT NOT NULL,
    authority_revision INTEGER NOT NULL, candidate TEXT NOT NULL, storage_bytes INTEGER NOT NULL, active INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS local_dataset_app_artifacts(
    publication_id TEXT NOT NULL REFERENCES local_dataset_apps(publication_id) ON DELETE CASCADE,
    path TEXT NOT NULL, content BLOB NOT NULL, PRIMARY KEY(publication_id,path)) STRICT;`);
    },
  };
}
