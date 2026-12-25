import { createHash, randomUUID } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { createReadStream } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, relative, sep } from "node:path";
import {
  parseAppDatasetCapability,
  parseDatasetDefinition,
  type AppDatasetCapability,
  type AppDatasetReference,
  type DatasetDescription,
} from "@dohc/security-contract/dataset";
import { describeDatasetFiles } from "@dohc/security-contract/dataset-artifacts";
import { isShareablePath } from "@dohc/security-contract/share-selector";
import { pathCollisionKey } from "@dohc/workspace-contracts/path-floor";
import { isSharedWithMePath } from "@dohc/workspace-core";
import type { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import type { ApprovalAgent } from "@dohc/security-contract/approval-provenance";
import type { OwnerAppPublicationRequest } from "@dohc/cli/app-publication";
import { atomicWriteFile } from "../atomicReplaceFile";
import { createLocalOwnerAppPublicationHandler } from "../ipc/localOwnerAppPublication";
import { promotedAppFiles } from "../ipc/appSourceFiles";
import {
  CollectionRulesUnavailableError,
  verifyLocalAppFrontend,
  type VerifyLocalAppFrontendDeps,
} from "./appFrontendVerifier";
import type { ClosedAppBuild, ClosedAppBuildRequest } from "./closedAppCompiler";
import type { LocalAppLaunchBackend, LocalAppLaunchHost } from "./localAppLaunch";
import { datasetTypes, DATASET_TYPES_FOLDER } from "./datasetTypes";
import type { AppApprover, AppWaits } from "./appApproval";
import {
  createLocalAppStore,
  type LocalAppKind,
  type LocalAppPrepared,
  type LocalAppRow,
} from "./localAppStore";
import type { LocalAppKindAdapter } from "./localApps";
import { createLocalUnconnectedApps, localUnconnectedAppStorage } from "./localUnconnectedApps";
import {
  approvedOperation,
  datasetCapabilitiesOf,
  localDatasetAppStorage,
  selectDatasetCapability,
} from "./localDatasetApps";
import type { OwnerDatasetData } from "./remoteDataset";
import { createServerDatasetApps, localDatasetAppId } from "./serverDatasetApps";
import { JOINED_BY_ANOTHER_ACCOUNT } from "../ipc/joinedAccountWords";
import { personalAppsAllowed } from "./shareViewMarker";
import { recordedShareSelector } from "./shareViewRecords";
import type { OfferedFile, sendShareProposal } from "./shareProposalRelay";
import { offerCanvas } from "./shareProposals";
import { shareViewWriteLevel, shareViewWriteScopeOf } from "./shareWriteGate";

type MemberData = Pick<OwnerDatasetData, "describe" | "invoke" | "upload" | "file">;
type SourceAdapter = Pick<
  VersionedLiveAdapter,
  "captureSourceMetadata" | "hydrateCapturedSources" | "listTextFileMetadata" | "workspace"
>;

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const MAX_FILES = 512,
  MAX_BYTES = 128 * 1024 * 1024;

/** Each joined workspace's Personal apps live here, outside its synced folder, so they never sync. */
export function personalAppFolder(stateDir: string, workspaceId: string) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(workspaceId)) throw new Error("Choose a joined workspace.");
  return join(stateDir, "personal-apps", workspaceId);
}

async function openPersonalAppFolder(folder: string, approved: readonly string[]) {
  await mkdir(folder, { recursive: true });
  if (!(await lstat(folder)).isDirectory())
    throw new Error(`${folder} is not a folder. Move it away and try again.`);
  const names = (await readdir(folder, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && isShareablePath(entry.name))
    .map((entry) => entry.name);
  const gone = approved.filter((appRoot) => !names.includes(appRoot));
  const apps = [
    ...names.map((appRoot) => ({ appRoot })),
    ...gone.map((appRoot) => ({ appRoot, missing: true as const })),
  ].sort((a, b) => (a.appRoot < b.appRoot ? -1 : a.appRoot > b.appRoot ? 1 : 0));
  return { kind: "personalFolder" as const, path: folder, apps };
}

async function resolveInside(folder: string, path: string) {
  if (!isShareablePath(path)) throw new Error(`${path} is not a file in your Personal app folder.`);
  const real = await realpath(join(folder, ...path.split("/"))).catch(() => null);
  const stats = real === null ? null : await lstat(real);
  if (!real || !stats?.isFile())
    throw new Error(`${path} does not exist in your Personal app folder.`);
  if (!real.startsWith((await realpath(folder)) + sep))
    throw new Error(`${path} is outside your Personal app folder.`);
  if (stats.size > MAX_BYTES) throw new Error(`${path} is larger than 128 MB.`);
  return { real, size: stats.size };
}

async function walk(folder: string, under: string | undefined) {
  const found: string[] = [];
  const visit = async (relative: string) => {
    const entries = await readdir(join(folder, ...relative.split("/").filter(Boolean)), {
      withFileTypes: true,
    }).catch((error: NodeJS.ErrnoException) => {
      // An app's folder that can't be read is not an app without files.
      if (relative === under && error.code !== "ENOENT") throw error;
      return [];
    });
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await visit(path);
      else if (!entry.isFile() || (await lstat(join(folder, ...path.split("/")))).size > MAX_BYTES)
        continue;
      else if ((found.push(path), found.length > MAX_FILES))
        throw new Error(
          `${under ?? "Your Personal app folder"} has more than ${MAX_FILES} files. Remove files you don't need.`,
        );
    }
  };
  await visit(under ?? "");
  return found.sort();
}

/** Reads a Personal app from its folder on this computer, in the shape the app compiler reads a workspace. */
export function personalAppSource(
  folder: string,
  workspaceId: string,
  workspace: VersionedLiveAdapter["workspace"],
): SourceAdapter {
  const read = new Map<string, Promise<Uint8Array>>();
  const bytesOf = (path: string) => {
    const bytes = read.get(path) ?? resolveInside(folder, path).then(({ real }) => readFile(real));
    read.set(path, bytes);
    return bytes;
  };
  const metadata = (path: string, sha256: string, byteLength: number) =>
    ({
      path,
      objectId: path,
      contentKind: "text",
      sha256,
      byteLength,
      latestMomentId: "personal",
    }) as const;
  const entry = async (path: string) => {
    const bytes = await bytesOf(path);
    return metadata(path, sha256(bytes), bytes.byteLength);
  };
  return {
    workspace,
    async listTextFileMetadata({ under }) {
      return Promise.all(
        (await walk(folder, under)).map(async (path) => {
          const { real, size } = await resolveInside(folder, path);
          const hash = createHash("sha256");
          for await (const chunk of createReadStream(real)) hash.update(chunk as Buffer);
          return {
            ...metadata(path, hash.digest("hex"), size),
            binarySha256: null,
            updatedAtMs: 0,
            metadataOrigin: "personal",
            hasYdocMarker: false,
          };
        }),
      );
    },
    async captureSourceMetadata({ paths, bounds }) {
      const files = await Promise.all(paths.map(entry));
      const totalBytes = files.reduce((total, file) => total + file.byteLength, 0);
      if (files.length > bounds.maxInputFiles || totalBytes > bounds.maxInputBytes)
        throw new Error(
          `This app's files are over the limit of ${bounds.maxInputFiles} files and ${bounds.maxInputBytes} bytes. It has ${files.length} files and ${totalBytes} bytes.`,
        );
      return {
        workspaceId,
        versionId: "main",
        sourceDigest: sha256(JSON.stringify(files.map((f) => [f.path, f.sha256, f.byteLength]))),
        totalBytes,
        files,
      };
    },
    async hydrateCapturedSources(capture) {
      return Promise.all(
        capture.files.map(async (file) => ({
          ...file,
          bytes: Uint8Array.from(await bytesOf(file.path)),
        })),
      );
    },
  };
}

const joinedWorkspace = (shareView: unknown) =>
  recordedShareSelector((shareView as { grantedSelector?: unknown } | null)?.grantedSelector)
    ?.wholeWorkspace === true;

/**
 * The level that caps what a Personal app does with a Collection's records: in a joined workspace,
 * the member's level on its folder; in a share, the grant's one level, which every list it
 * includes takes.
 */
function personalAppAccess(shareView: unknown, datasetPath: string | undefined) {
  const scope = shareViewWriteScopeOf(shareView, null);
  if (scope === null || !personalAppsAllowed(shareView)) return null;
  if (!scope.membership) return shareViewWriteLevel(scope, "somewhere");
  if (datasetPath === undefined) return null;
  const folder = datasetPath.slice(0, Math.max(0, datasetPath.lastIndexOf("/")));
  return shareViewWriteLevel(scope, { folder });
}

/** Reads one of an app's files again from inside that app's own folder, as the bytes its preparation read. */
async function readOwnAppFile(folder: string, appRoot: string, path: string, sha: string) {
  const own = join(folder, appRoot);
  if (!path.startsWith(`${appRoot}/`) || (await lstat(own)).isSymbolicLink())
    throw new Error(`${path} is outside ${appRoot}. Move it into the app's folder first.`);
  const { real } = await resolveInside(own, path.slice(appRoot.length + 1)).catch(() => {
    throw new Error(`${path} is outside ${appRoot}. Move it into the app's folder first.`);
  });
  // A link inside the folder can name a file the app may not send, such as .env.
  const target = relative(await realpath(own), real)
    .split(sep)
    .join("/");
  if (pathCollisionKey(target) !== pathCollisionKey(path.slice(appRoot.length + 1)))
    throw new Error(`${path} is a link to another file. Put the file itself in the app's folder.`);
  const bytes = Uint8Array.from(await readFile(real));
  if (sha256(bytes) !== sha)
    throw new Error(`${path} changed while dohc was reading it. Try again.`);
  return { path, bytes, sha256: sha };
}

/**
 * Reads a Collection's rule files from this workspace and describes their revision.
 * A file that isn't readable here, or can't be read, fails with `missing`.
 */
export async function readCollectionRules(
  adapter: Pick<VersionedLiveAdapter, "captureSourceMetadata" | "hydrateCapturedSources">,
  options: {
    workspaceId: string;
    versionId: string;
    datasetPath: string;
    revision: number;
    /** The rules the files are expected to hold. */
    revisionSha256: string | undefined;
    signal: AbortSignal;
    readable(path: string): boolean;
    missing(): Error;
  },
) {
  const { signal, missing } = options;
  const read = async (paths: string[]) => {
    if (!paths.every(options.readable)) throw missing();
    const files = await adapter
      .captureSourceMetadata({
        workspaceId: options.workspaceId,
        versionId: options.versionId,
        paths,
        bounds: { maxInputFiles: paths.length, maxInputBytes: paths.length * 256 * 1024 },
        signal,
      })
      .then((metadata) => adapter.hydrateCapturedSources(metadata, signal))
      .catch(() => {
        signal.throwIfAborted();
        throw missing();
      });
    return paths.map((path) => {
      const file = files.find((found) => found.path === path);
      if (!file) throw missing();
      return new TextDecoder("utf-8", { fatal: true }).decode(file.bytes);
    });
  };
  const [descriptor] = await read([options.datasetPath]);
  const definition = parseDatasetDefinition(JSON.parse(descriptor!), {
    descriptorPath: options.datasetPath,
  });
  const [source, operations] = await read([definition.schemaPath, definition.operationsPath]);
  const schemaSql = source!;
  return {
    ...describeDatasetFiles(
      { definition, revision: options.revision, schemaSql, operationSource: operations! },
      options.revisionSha256,
    ),
    schemaSql,
  };
}

/**
 * Whether a Personal app may change a Collection's records. A member's level is on its folder, so
 * only a joined workspace looks up the Collection's path.
 */
export async function personalAppEdits(
  shareView: unknown,
  datasetPath: () => Promise<string | undefined>,
) {
  const membership = shareViewWriteScopeOf(shareView, null)?.membership === true;
  return personalAppAccess(shareView, membership ? await datasetPath() : undefined) === "edit";
}

/** What a Personal app may do with a Collection: what it declares, within what the member's own grant shows them. */
export function memberDatasetCapability(
  reference: AppDatasetReference,
  datasetId: string,
  description: DatasetDescription,
  // Whether the app may change records, or what to do so it can.
  edits: boolean | string,
  alias?: string,
): AppDatasetCapability {
  if (description.datasetId !== datasetId)
    throw new Error("The Collection changed. Prepare the app again.");
  if (("linkReads" in reference && reference.linkReads?.length) || reference.createFields?.length)
    throw new Error(
      `Personal apps cannot use linkReads or createFields. Remove them from ${description.name}'s entry in app.publish.json.`,
    );
  // What a member sees of a Collection doesn't say whose code an action runs.
  if (reference.fieldNames)
    throw new Error(
      `Personal apps cannot use fieldNames. Remove it from ${description.name}'s entry in app.publish.json, and use field IDs.`,
    );
  if (
    reference.revision !== undefined &&
    (reference.revision !== description.revision ||
      reference.revisionSha256 !== description.revisionSha256)
  )
    throw new Error(
      `${description.name} is at revision ${description.revision}. Update or remove the revision in app.publish.json.`,
    );
  const byId = "operationIds" in reference;
  const operations = (byId ? reference.operationIds : reference.operations).map((key) => {
    const found = description.operations.find(
      (operation) => (byId ? operation.operationId : operation.name) === key,
    );
    if (!found || found.access === "owner" || found.access === "webhook")
      throw new Error(`${key} is not an action you can use in ${description.name}.`);
    if (!found.readOnly && edits !== true)
      throw new Error(
        typeof edits === "string"
          ? `${key} changes records. ${edits}`
          : `${key} changes records, and you can only view ${description.name}. Remove it from app.publish.json.`,
      );
    const { operationId, name, access, readOnly } = found;
    return { operationId, name, access, readOnly };
  });
  return parseAppDatasetCapability({
    kind: "dataset",
    datasetId,
    revision: description.revision,
    revisionSha256: description.revisionSha256,
    operationIds: operations.map((operation) => operation.operationId),
    operations,
    name: description.name,
    ...(alias === undefined ? {} : { alias }),
  });
}

/** Writes a Collection's TypeScript types, as the member sees it, into the Personal app folder. */
export async function writePersonalTypes(folder: string, description: DatasetDescription) {
  const slug =
    description.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "collection";
  const types = join(folder, ...DATASET_TYPES_FOLDER.split("/"));
  await mkdir(types, { recursive: true });
  const path = join(types, `${slug}-${description.datasetId.toLowerCase()}.d.ts`);
  await atomicWriteFile(
    path,
    datasetTypes({
      revision: description.revision,
      definition: {
        name: description.name,
        operations: description.operations,
        tables: description.tables.map((table) => ({
          ...table,
          sqlName: table.name,
          fields: table.fields.map((field) =>
            field.type === "button" ? field : { ...field, sqlColumn: field.name },
          ),
        })),
      },
    }),
  );
  return path;
}

const attachmentFields = (description: DatasetDescription, operationIds: readonly string[]) =>
  description.operations
    .filter((operation) => operationIds.includes(operation.operationId))
    .flatMap((operation) =>
      (description.tables.find((table) => table.tableId === operation.tableId)?.fields ?? [])
        .filter(
          (field) => field.type === "attachment" && operation.fieldIds.includes(field.fieldId),
        )
        .map((field) => field.fieldId),
    );

/**
 * A member's approved Personal apps for one joined workspace. Each app's requests go to the
 * member's own Collection routes with the member's sign-in, so the server's grant check decides.
 */
export function createPersonalApps(options: {
  workspaceId: string;
  databasePath: string;
  lifetime: AbortSignal;
  data(signal: AbortSignal): Promise<MemberData>;
  edits(datasetId: string, signal?: AbortSignal): Promise<boolean>;
  /** An approval changed, so what the window shows of these apps may be out of date. */
  onChanged?(): void;
}) {
  const { DatabaseSync } = createRequire(import.meta.url)(
    "node:sqlite",
  ) as typeof import("node:sqlite");
  const db = new DatabaseSync(options.databasePath, { allowExtension: false });
  const assertCurrent = () => options.lifetime.throwIfAborted();
  const store = createLocalAppStore({
    db,
    sources: [localDatasetAppStorage(db), localUnconnectedAppStorage(db)],
    assertCurrent,
    transaction: (work) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = work();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    charge: () => {},
    reach: "open Your apps on that canvas",
  });
  const data = (signal?: AbortSignal) =>
    options.data(signal ? AbortSignal.any([signal, options.lifetime]) : options.lifetime);
  const apps = createServerDatasetApps({
    store,
    workspaceId: options.workspaceId,
    assertCurrent,
    agentRun: () => null,
    lifetime: options.lifetime,
    server: {
      approve: async (candidate) => ({
        publicationId: localDatasetAppId(options.workspaceId, candidate),
        authorityRevision: 1,
      }),
      withdraw: async () => {},
      owner: async () => {
        throw new Error("Personal apps open on Main only.");
      },
      describe: async () => {
        throw new Error("Personal apps open on Main only.");
      },
      async request(publicationId, action, body, signal) {
        const capability = selectDatasetCapability(
          datasetCapabilitiesOf(store.row(publicationId).candidate),
          body.dataset as string | undefined,
        );
        const pinned = {
          workspaceId: options.workspaceId,
          datasetId: capability.datasetId,
          revision: capability.revision,
          revisionSha256: capability.revisionSha256,
          signal,
        };
        const operation = capability.operations.find((found) => found.name === body.operation);
        const member = await data(signal);
        if (
          (action === "upload" || (action === "invoke" && !operation!.readOnly)) &&
          !(await options.edits(capability.datasetId, signal))
        )
          throw new Error(
            `You can only view ${capability.name} now, so this app cannot change it.`,
          );
        if (action === "invoke") {
          const { catchUp: _, ...result } = await member.invoke({
            ...pinned,
            operationId: operation!.operationId,
            input: body.input as never,
            idempotencyKey: body.idempotencyKey as string,
          });
          return result;
        }
        if (action === "attempt") throw new Error("Personal apps cannot keep pending submissions.");
        const description = await member.describe(capability.datasetId);
        if (action === "upload") {
          const [fieldId] = attachmentFields(
            description,
            capability.operations
              .filter((found) => !found.readOnly)
              .map((found) => found.operationId),
          );
          if (!fieldId) throw new Error("This app cannot upload files.");
          return member.upload({
            ...pinned,
            action: "upload",
            fieldId,
            idempotencyKey: body.idempotencyKey as string,
            name: body.name as string,
            contentType: body.contentType as string,
            bytes: body.bytes as Uint8Array,
          });
        }
        let failure: unknown = new Error("Choose an approved read action for this file.");
        for (const fieldId of attachmentFields(description, [operation!.operationId])) {
          try {
            return await member.file({
              ...pinned,
              action: "file",
              fileId: body.fileId as string,
              read: { operationId: operation!.operationId, fieldId, input: body.input as never },
            });
          } catch (error) {
            failure = error;
          }
        }
        throw failure;
      },
    },
  });
  const unconnected = createLocalUnconnectedApps({
    store,
    workspaceId: options.workspaceId,
    assertCurrent,
  });
  const ofKind = (kind: LocalAppKind): LocalAppKindAdapter =>
    kind === "unconnected" ? unconnected : apps;
  const of = (publicationId: string) => ofKind(store.row(publicationId).kind);
  // Only an app that uses a list has a binding that ends with its approval.
  const end = (row: LocalAppRow | undefined, commit: () => void) =>
    row?.kind === "dataset" ? apps.withdrawBinding(row, commit) : commit();
  const backend: LocalAppLaunchBackend = {
    browserPublication(publicationId) {
      of(publicationId).current(publicationId);
      return store.browserPublication(publicationId);
    },
    assertBrowserPublication: (publicationId, authorityRevision) =>
      void of(publicationId).current(publicationId, authorityRevision),
    request: async (publicationId, ...rest) => of(publicationId).request(publicationId, ...rest),
    operation: (publicationId, authorityRevision, name, alias) =>
      approvedOperation(store.row(publicationId, authorityRevision).candidate, name, alias),
    readBrowserFile: async (publicationId, ...rest) =>
      of(publicationId).readBrowserFile(publicationId, ...rest),
  };
  return {
    backend,
    approval: store.approval,
    checkApproval: store.checkApproval,
    has: (publicationId: string) => store.has(publicationId),
    heldApp: (publicationId: string) => store.heldRow(publicationId)?.candidate,
    list: (appRoot: string) =>
      store.list(appRoot).map((row) => ({
        ...ofKind(row.kind).describe(row),
        accessApproval: store.accessApproval(row.publicationId),
        versionId: "main",
      })),
    activeRoots: () =>
      db
        .prepare("SELECT app_root FROM local_app_roots WHERE active_publication_id IS NOT NULL")
        .all()
        .map((value) => String(value.app_root)),
    history: store.history,
    readHistory: store.readHistory,
    async activate(
      prepared: LocalAppPrepared,
      signal: AbortSignal,
      by: AppApprover,
      expected?: number,
    ) {
      const kind = prepared.candidate.capabilities.length ? "dataset" : "unconnected";
      const approved = await ofKind(kind).activate(prepared, signal, by, expected, end);
      options.onChanged?.();
      return approved;
    },
    async withdraw(publicationId: string, expected: number) {
      const ended = store.withdraw(publicationId, expected, end);
      options.onChanged?.();
      return {
        kind: "withdrawn" as const,
        publicationId,
        authorityRevision: ended.authorityRevision,
      };
    },
    async close() {
      await apps.close();
      db.close();
    },
  };
}

/** A joined workspace member's Personal app actions. Answers null for anyone else, so the caller refuses. */
export function createPersonalAppPublication<
  Workspace extends { workspaceId: string; shareView?: unknown; rootPath?: string },
  Operation extends {
    workspace: Workspace;
    signal: AbortSignal;
    scope?: string;
    assertCurrent(): void;
  },
>(deps: {
  stateDir(): string;
  /** Whether another account than the one that received this share is signed in. */
  receivedByAnotherAccount(workspace: Workspace): Promise<boolean>;
  hostFor(
    workspace: Workspace,
    signal: AbortSignal,
  ): Promise<{
    apps: ReturnType<typeof createPersonalApps>;
    launcher: Pick<LocalAppLaunchHost, "launch">;
  }>;
  data(workspace: Workspace, signal: AbortSignal): Promise<MemberData>;
  withAdapter<T>(
    workspace: Workspace,
    work: (adapter: VersionedLiveAdapter) => Promise<T>,
  ): Promise<T | null>;
  compile(request: ClosedAppBuildRequest, signal: AbortSignal): Promise<ClosedAppBuild>;
  openFolder(path: string): Promise<void>;
  /** Sends new files to the canvas's owner as one change proposal, through this share's own grant. */
  propose(
    operation: Operation,
    input: { submitId: string; files: OfferedFile[] },
  ): ReturnType<typeof sendShareProposal>;
  waits?(workspaceId: string, appRoot: string, asks: AppWaits | null): Promise<void>;
  verify?(): Pick<VerifyLocalAppFrontendDeps, "compileDataset" | "datasetRuntime" | "runBrowser">;
}) {
  const folderOf = (workspace: Workspace) =>
    personalAppFolder(deps.stateDir(), workspace.workspaceId);
  const describe = async (
    workspace: Workspace,
    reference: AppDatasetReference,
    datasetId: string,
    signal: AbortSignal,
  ) => {
    const access = personalAppAccess(workspace.shareView, reference.datasetPath);
    const description = await (await deps.data(workspace, signal)).describe(datasetId);
    return {
      datasetPath: reference.datasetPath,
      description,
      access,
      // A member's level is on a Collection's folder, which only its path names.
      edits:
        reference.datasetPath === undefined && joinedWorkspace(workspace.shareView)
          ? `Name ${description.name} by its dataset.json path in app.publish.json to change records.`
          : access === "edit",
    };
  };
  const appSource = (workspace: Workspace, adapter: VersionedLiveAdapter) =>
    personalAppSource(folderOf(workspace), workspace.workspaceId, adapter.workspace);
  const byAppRoot = async (): Promise<never> => {
    throw new Error("Verify a Personal app by appRoot on Main.");
  };
  // Checks the app against the Collection rules synced into this workspace, run as the member
  // on an empty copy. It refuses rules that differ from the revision the owner approved.
  const verifyFrontend = async (
    workspace: Workspace,
    input: Parameters<typeof verifyLocalAppFrontend>[0],
    operation: Operation,
  ) => {
    if (input.publicationId !== undefined || input.versionId !== "main") return byAppRoot();
    const { signal } = operation;
    const bindings = new Map<string, Awaited<ReturnType<typeof describe>>>();
    const artifacts = (datasetPath: string, approved: DatasetDescription) =>
      deps.withAdapter(workspace, (adapter) =>
        readCollectionRules(adapter, {
          workspaceId: workspace.workspaceId,
          versionId: "main",
          datasetPath,
          revision: approved.revision,
          revisionSha256: approved.revisionSha256,
          signal,
          readable: (path) => isShareablePath(path) && !isSharedWithMePath(path),
          missing: () => new Error("Collection rules are unavailable here."),
        }),
      );
    return verifyLocalAppFrontend(input, {
      workspaceId: workspace.workspaceId,
      workspaceRoot: [...(workspace.rootPath ? [workspace.rootPath] : []), folderOf(workspace)],
      signal,
      assertCurrent: () => operation.assertCurrent(),
      flushCapture: async () => ({ deferredWrites: [] }),
      withAdapter: (work) => deps.withAdapter(workspace, work),
      compile: deps.compile,
      ...deps.verify!(),
      appSource: (adapter) => appSource(workspace, adapter),
      async resolveDatasetCapability(reference, datasetId, alias) {
        const binding = await describe(workspace, reference, datasetId, signal);
        bindings.set(datasetId, binding);
        return memberDatasetCapability(
          reference,
          datasetId,
          binding.description,
          binding.edits,
          alias,
        );
      },
      datasetCaller: (datasetId) => ({
        access: bindings.get(datasetId)?.access ?? "view",
        helper: true,
      }),
      async approvedArtifacts(datasetId) {
        const { datasetPath, description } = bindings.get(datasetId)!;
        // A share includes a list through its actions, never its rule files.
        if (datasetPath === undefined || !joinedWorkspace(workspace.shareView))
          throw new CollectionRulesUnavailableError(
            `${description.name}'s rules aren't available to people it's shared with, so dohc can't check this app on an empty copy. Prepare it, then approve it, or say that it waits for the person in Your apps on that canvas.`,
          );
        const read = await artifacts(datasetPath, description).catch(() => {
          signal.throwIfAborted();
          return null;
        });
        if (!read)
          throw new CollectionRulesUnavailableError(
            `${description.name}'s rule files aren't available in this workspace. Its folder may be hidden from you, or still syncing.`,
          );
        if (read.revision.revisionSha256 !== description.revisionSha256)
          throw new CollectionRulesUnavailableError(
            `${description.name}'s rule files here don't match the rules the owner approved. Wait for them to finish syncing.`,
          );
        return { ...read, active: true };
      },
      verificationPublication: byAppRoot,
    });
  };
  const handler = createLocalOwnerAppPublicationHandler<Workspace, Operation>({
    flushCapture: async () => ({ deferredWrites: [] }),
    withAdapter: deps.withAdapter,
    compile: deps.compile,
    datasetForWorkspace: async (workspace, signal) => ({
      apps: (await deps.hostFor(workspace, signal)).apps,
    }),
    datasetCapability: async (workspace, reference, datasetId, alias, signal) => {
      const { description, edits } = await describe(workspace, reference, datasetId, signal);
      return memberDatasetCapability(reference, datasetId, description, edits, alias);
    },
    appSource,
    ...(deps.waits ? { waits: deps.waits } : {}),
    ...(deps.verify ? { verifyFrontend } : {}),
    launchLocalDataset: async (workspace, publicationId, signal) =>
      (await deps.hostFor(workspace, signal)).launcher.launch(publicationId, signal),
  });
  const member = (workspace: Workspace) => joinedWorkspace(workspace.shareView);
  /** Captures an app exactly as Review captures it, without leaving it waiting for approval here. */
  const capture = async (operation: Operation, appRoot: string) => {
    const callerKey = `personal-app-capture:${randomUUID()}`;
    const result = await handler(
      { action: "prepareLocal", workspaceId: operation.workspace.workspaceId, appRoot },
      callerKey,
      operation,
      null,
    );
    if (result?.kind !== "prepared") throw new Error("dohc could not capture this app.");
    return handler.take(result.approvalId, callerKey, operation.signal);
  };
  // An app is one folder, by the name it has on disk. A disk that ignores case would open one app under two names.
  // One approved here is also known by the name it had then, so a person can still review and stop it.
  const assertAppRoot = async (
    { workspace, signal }: Operation,
    appRoot: string,
    reviewing = false,
  ) => {
    if (reviewing && (await deps.hostFor(workspace, signal)).apps.approval(appRoot).revision)
      return;
    const { apps } = await openPersonalAppFolder(folderOf(workspace), []);
    if (apps.some((app) => app.appRoot === appRoot)) return;
    await deps.waits?.(workspace.workspaceId, appRoot, null);
    throw new Error("Set appRoot to the app's folder name, exactly as personalFolder lists it.");
  };
  // Every refusal comes before anything leaves this computer.
  const offer = async (
    operation: Operation,
    { appRoot, operationId }: { appRoot: string; operationId: string },
  ) => {
    const { workspace } = operation;
    const canvas = offerCanvas(workspace.shareView);
    if (!workspace.rootPath) throw new Error("dohc could not find this canvas. Open it again.");
    await assertAppRoot(operation, appRoot);
    const { candidate, likelySecrets } = await capture(operation, appRoot);
    const manifestPath = `${appRoot}/app.publish.json`;
    if (!candidate.inputs.some((file) => file.path === manifestPath))
      throw new Error(
        `Add an app.publish.json to ${appRoot} before you offer it. It tells the owner what the app asks for.`,
      );
    if (likelySecrets.length)
      throw new Error(
        `${likelySecrets[0]!.path} looks like it holds a secret, so dohc didn't send the app. Remove it and try again.`,
      );
    const source = [];
    for (const file of candidate.inputs)
      source.push(await readOwnAppFile(folderOf(workspace), appRoot, file.path, file.sha256));
    // Without a list of inputs, an app takes every data and image file in its folder, and one may
    // be the person's own.
    const manifest = source.find((file) => file.path === manifestPath)!;
    const unlisted = Object.hasOwn(
      JSON.parse(new TextDecoder().decode(manifest.bytes)) as object,
      "inputs",
    )
      ? undefined
      : source.find(
          ({ path }) => path !== manifestPath && !/\.(?:[cm]?[jt]sx?|css|html)$/iu.test(path),
        );
    if (unlisted)
      throw new Error(
        `${unlisted.path} may not be part of the app, so dohc didn't send it. List the app's files in inputs in ${manifestPath}, then offer it again.`,
      );
    const folder = `${canvas}/${appRoot}`;
    const files = promotedAppFiles(folder, source)
      .map(({ path, bytes }) => ({
        path,
        bytes,
        sha256: sha256(bytes),
        contentKind: isUtf8(bytes) && !bytes.includes(0) ? ("text" as const) : ("binary" as const),
      }))
      .sort((a, b) => (a.path < b.path ? -1 : 1));
    const taken = await readdir(join(workspace.rootPath, canvas)).catch(() => []);
    if (taken.some((name) => pathCollisionKey(name) === pathCollisionKey(appRoot)))
      throw new Error(
        `The canvas already has something named ${appRoot}. Rename your app's folder and offer it again, or change the canvas's copy and send those changes.`,
      );
    operation.assertCurrent();
    operation.signal.throwIfAborted();
    const sent = await deps.propose(operation, {
      // The same files under the same operation are one offer. Changed files are a new one.
      submitId: sha256(
        JSON.stringify([operationId, ...files.map((file) => [file.path, file.sha256])]),
      ),
      files,
    });
    return {
      kind: "offered" as const,
      proposalId: sent.proposalId,
      state: sent.state,
      folder,
      sourcePaths: files.map((file) => file.path),
    };
  };
  const publication = async (
    input: OwnerAppPublicationRequest,
    callerKey: string,
    operation: Operation,
    agent: ApprovalAgent | null,
    fromWindow: boolean,
  ) => {
    // Personal apps belong to the account that received the share.
    if (await deps.receivedByAnotherAccount(operation.workspace))
      throw new Error(JOINED_BY_ANOTHER_ACCOUNT);
    operation.assertCurrent();
    operation.signal.throwIfAborted();
    if (input.action === "offer") return offer(operation, input);
    if (!personalAppsAllowed(operation.workspace.shareView)) return null;
    if (input.action === "personalFolder") {
      const { apps } = await deps.hostFor(operation.workspace, operation.signal);
      const folder = await openPersonalAppFolder(folderOf(operation.workspace), apps.activeRoots());
      if (input.open) await deps.openFolder(folder.path);
      return folder;
    }
    if ("appRoot" in input && input.appRoot !== undefined)
      await assertAppRoot(operation, input.appRoot, /^(?:list|check)Local$/.test(input.action));
    const result = await handler(input, callerKey, operation, agent, fromWindow);
    // An offer may ask for it: the owner can publish the app on a link.
    if (result?.kind === "prepared" && result.signIn) {
      handler.take(result.approvalId, callerKey, operation.signal);
      throw new Error(
        'Visitor sign-in works only on a published link, and a Personal app has none. Remove "signIn" from its app.publish.json.',
      );
    }
    return result;
  };
  return Object.assign(publication, {
    /** The member's Personal app folder for this workspace, or null outside a joined workspace. */
    folder: (workspace: Workspace) => (member(workspace) ? folderOf(workspace) : null),
    /** Captures a Personal app as Review captures it, for sharing with members instead of approving it here. */
    async prepare(operation: Operation, appRoot: string) {
      if (!member(operation.workspace))
        throw new Error("Share Personal apps in a workspace you joined.");
      return capture(operation, appRoot);
    },
  });
}
