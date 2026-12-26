import {
  parseAppExternalDeclaration,
  sortAppExternalOperations,
  type AppExternalOperation,
} from "@dohc/security-contract/app-external";
import type { AppAccess } from "@dohc/security-contract/app-access";
import { appGrantRefusal } from "@dohc/security-contract/app-grants";
import { resolveDatasetAddress } from "./datasetAddress";
import { assertSourcePathsNotDeferred } from "./datasetSourceCapture";
import { isAppSourcePath, nameSlug } from "@dohc/workspace-contracts/names";
import {
  parseAppPublicationCandidate,
  parseAppCollectionCapability,
  APP_PUBLICATION_MAX_BLOB_BYTES,
  APP_PUBLICATION_MAX_FILES,
  APP_PUBLICATION_MAX_BUNDLE_BYTES,
  APP_PUBLICATION_MAX_METADATA_BYTES,
  type AppPublicationCandidate,
} from "@dohc/security-contract/app-publication";
import { parseCollectionSchema } from "@dohc/workspace-contracts/collection-values";
import {
  isShareablePath,
  isShareablePathList,
  isValidShareVersionId,
} from "@dohc/security-contract/share-selector";
import { isSharedWithMePath } from "@dohc/workspace-core";
import {
  APP_DATASET_MAX_BINDINGS,
  DATASET_METADATA_MAX_BYTES,
  parseAppDatasetReference,
  parseDatasetAlias,
  parseDatasetDefinition,
  resolveAppDatasetReferenceBinding,
  type AppDatasetCapability,
  type AppDatasetReference,
  type AppDatasetRevisionLookup,
  type DatasetRevision,
} from "@dohc/security-contract/dataset";
import { resolveAppDatasetCapability } from "@dohc/security-contract/dataset-authorization";
import { likelySecretPrefix, type SecretPrefix } from "@dohc/security-contract/secret-prefix";
import { isUtf8 } from "node:buffer";
import { posix } from "node:path";
import { appPublishVersionError } from "@dohc/workspace-contracts/file-version";
import { collectionVersionError } from "@dohc/workspace-contracts/collection";
import { DaemonRefusalError, type VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import type { ClosedAppBuild, ClosedAppBuildRequest } from "./closedAppCompiler";
import { isReservedAppPackage } from "./reservedAppPackages";

export const APP_PUBLICATION_LIMITS = {
  maxFiles: APP_PUBLICATION_MAX_FILES,
  maxMetadataBytes: APP_PUBLICATION_MAX_METADATA_BYTES,
  maxBundleBytes: APP_PUBLICATION_MAX_BUNDLE_BYTES,
};
const inputBounds = { maxInputFiles: 512, maxInputBytes: 128 * 1024 * 1024 };
const manifestLimit = 64 * 1024;
// Without app.publish.json a folder publishes as a static page: index.html and the styles, scripts,
// images, and fonts beside it. The compiler names a referenced file this leaves out and says why.
// These are the types the compiler accepts. Build configuration and installed packages stay out.
const staticAppFile = /\.(?:css|js|jsx|ts|tsx|json|png|jpe?g|gif|webp|avif|woff2)$/i;
const staticAppExcluded = (path: string) =>
  /(?:^|\/)(?:package\.json|dohc\.json|tsconfig(?:\.[^/]*)?\.json)$/.test(path) ||
  /(?:^|\/)[^/]+\.(?:test|spec)\.[^/]+$/i.test(path) ||
  path.split("/").some((part) => part === "node_modules" || part.startsWith("."));
const autoManifestExcludedNames = new Set([
  "app.publish.json",
  "dataset.json",
  "collection.yaml",
  "automations.yaml",
]);
function discoverAppInputs(
  appRoot: string,
  entryPath: string,
  folder: readonly string[],
  packageMapTargets: readonly string[],
  extraExcluded?: ReadonlySet<string>,
): string[] {
  const collectionSubfolders = new Set<string>();
  const prefix = `${appRoot}/`;
  for (const path of folder) {
    if (path === `${prefix}dataset.json` || path === `${prefix}collection.yaml`) continue;
    if (path.endsWith("/dataset.json") || path.endsWith("/collection.yaml")) {
      collectionSubfolders.add(posix.dirname(path));
    }
  }
  const excluded = (path: string): boolean => {
    if (staticAppExcluded(path)) return true;
    if (extraExcluded?.has(path)) return true;
    if (autoManifestExcludedNames.has(posix.basename(path))) return true;
    if (path.startsWith(prefix)) {
      const firstSegment = path.slice(prefix.length).split("/", 1)[0];
      if (firstSegment === "changes" || firstSegment === "revisions") return true;
    }
    for (const sub of collectionSubfolders) {
      if (path === sub || path.startsWith(`${sub}/`)) return true;
    }
    return false;
  };
  const discovered = folder.filter(
    (path) => isAppSourcePath(path) && staticAppFile.test(path) && !excluded(path),
  );
  return [...new Set([entryPath, ...discovered, ...packageMapTargets])].sort();
}
/**
 * Whether the app in `appRoot` is built from `path`: publishing's own answer for that one file.
 * `manifest` is its app.publish.json, or null without one. One dohc can't read selects as none does.
 */
export function appIsBuiltFrom(appRoot: string, manifest: Uint8Array | null, path: string) {
  let inputs: readonly string[] | undefined;
  try {
    if (manifest)
      ({ inputs } = parseAppPublicationDeclaration(manifest, appRoot, { folder: [path] }));
  } catch {}
  return (inputs ?? discoverAppInputs(appRoot, "", [path], [])).includes(path);
}
export interface OwnerPublicationSelection {
  workspaceId: string;
  appRoot: string;
  audience?: "link" | "unlinked";
  shareId?: string;
  grantId?: string;
}
const localAllowed = (path: string) => isShareablePath(path) && !isSharedWithMePath(path);
export interface OwnerPublicationGrant {
  shareId: string;
  grantId: string;
  generation: number;
  status: "active" | "revoked";
  revokedAtMs: number | null;
  selector: { paths: string[]; versionId: string | null } | null;
}
type SourceAdapter = Pick<
  VersionedLiveAdapter,
  "captureSourceMetadata" | "hydrateCapturedSources" | "listTextFileMetadata" | "workspace"
>;
/** What an app's captured source says before it compiles: its revision and everything it asks to use. */
export type AppSourceAccess = AppAccess & Pick<AppPublicationCandidate, "sourceRevision">;
export interface AppPublicationPreparationDependencies {
  deferredWrites: readonly string[];
  adapter: SourceAdapter;
  signal: AbortSignal;
  assertCurrent(): void;
  compile(request: ClosedAppBuildRequest, signal: AbortSignal): Promise<ClosedAppBuild>;
  /** Resolves from the owner's approved catalog. Publication preparation cannot approve a dataset. */
  resolveDatasetRevision?(binding: AppDatasetRevisionLookup): Promise<DatasetRevision>;
  /** Resolves a Personal app's Collection from what the member's own grant shows, in place of the owner's catalog. */
  resolveDatasetCapability?(
    reference: AppDatasetReference,
    datasetId: string,
    alias: string | undefined,
  ): Promise<AppDatasetCapability>;
  /** Where the app's dataset.json references resolve, when the app's files are read from elsewhere. */
  datasetAdapter?: SourceAdapter;
  /** A received share's files, read from the local Main whatever version it pins. Its app compiles first. */
  sharedPath?(path: string): boolean;
  /** A received share's Collection id, read from its one descriptor rather than the workspace's. */
  sharedDatasetId?(reference: AppDatasetReference, adapter: SourceAdapter): Promise<string>;
  onCollectionSchema?(text: string): void;
  onManifest?(): void;
  onSelected?(paths: readonly string[], kind: "source" | "descriptor"): void;
  /** Runs once the source and access of an app in the home are known. Throwing stops before it compiles. A received share has compiled by then. */
  beforeCompile?(source: AppSourceAccess): Promise<void>;
}
/** A received share holds the app but not the Collection rule files it binds. */
export class CollectionRulesNotSharedError extends Error {}
function describeJsonSyntaxLocation(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  const posLineCol = / at position \d+ \(line (\d+) column (\d+)\)$/.exec(error.message);
  if (posLineCol) return `at line ${posLineCol[1]}, column ${posLineCol[2]}`;
  const posOnly = / at position (\d+)$/.exec(error.message);
  if (posOnly) return `at position ${posOnly[1]}`;
  return undefined;
}

/**
 * Reads app.publish.json. Its paths are relative to the app folder, so the folder can move;
 * "../" reaches files beside it. Dataset references use workspace-relative dataset.json paths.
 */
export function parseAppPublicationDeclaration(
  bytes: Uint8Array,
  appRoot: string,
  discovery?: { folder: readonly string[]; extraExcluded?: ReadonlySet<string> },
) {
  const manifestPath = `${appRoot}/app.publish.json`;
  if (bytes.byteLength > manifestLimit) throw new Error(`${manifestPath} is larger than 64 KB.`);
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (error) {
    const location = describeJsonSyntaxLocation(error);
    throw new Error(
      `${manifestPath} is not valid JSON${location ? ` (${location})` : ""}. Check its syntax.`,
    );
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(
      `${manifestPath} must hold entryPath, optional inputs and packageMap, and at most one of collection, dataset, or datasets.`,
    );
  }
  const row = value as Record<string, unknown>;
  const versionError = appPublishVersionError(row.version, appRoot);
  if (versionError) throw new Error(versionError);
  const unknownKey = Object.keys(row).find(
    (key) =>
      ![
        "version",
        "entryPath",
        "inputs",
        "packageMap",
        "collection",
        "dataset",
        "datasets",
        "external",
        "workSummary",
        "agent",
        "signIn",
      ].includes(key),
  );
  if (unknownKey !== undefined) {
    throw new Error(
      `${manifestPath} has an unknown key: ${unknownKey}. Remove it or correct its name.`,
    );
  }
  const dataBindings = ["collection", "dataset", "datasets"].filter((key) =>
    Object.hasOwn(row, key),
  );
  if (dataBindings.length > 1) {
    throw new Error(`${manifestPath} must hold at most one of collection, dataset, or datasets.`);
  }
  const resolve = (path: unknown, field: string): string => {
    if (typeof path !== "string" || path === "")
      throw new Error(`${manifestPath} names no file in ${field}.`);
    if (path.startsWith("/"))
      throw new Error(
        `${manifestPath} lists ${path}. Write the path relative to ${appRoot}, without a leading /.`,
      );
    const resolved = posix.normalize(`${appRoot}/${path}`);
    if (resolved === ".." || resolved.startsWith("../"))
      throw new Error(`${manifestPath} lists ${path}, which is outside the workspace.`);
    if (!isShareablePath(resolved) || !isAppSourcePath(resolved)) {
      const folder = appRoot.split("/").find((part) => !isAppSourcePath(part));
      const portable = folder === undefined ? "" : nameSlug(folder);
      throw new Error(
        folder === undefined
          ? `${manifestPath} lists ${path}, which dohc cannot publish.`
          : `Rename the folder ${folder} without spaces or symbols${portable ? `, such as ${portable}` : ""}.`,
      );
    }
    return resolved;
  };
  const entryPath = resolve(row.entryPath, "entryPath");
  const rawPackageMap = Object.hasOwn(row, "packageMap") ? row.packageMap : {};
  if (!rawPackageMap || typeof rawPackageMap !== "object" || Array.isArray(rawPackageMap))
    throw new Error(`${manifestPath} has a packageMap that is not an object.`);
  const entries = Object.entries(rawPackageMap).map(
    ([name, path]) => [name, resolve(path, `packageMap target for ${name}`)] as const,
  );
  if (entries.length > inputBounds.maxInputFiles)
    throw new Error(`${manifestPath} maps more than ${inputBounds.maxInputFiles} packages.`);

  let inputs: string[];
  const explicitInputs = Object.hasOwn(row, "inputs");
  if (explicitInputs) {
    if (!Array.isArray(row.inputs) || row.inputs.length === 0)
      throw new Error(`${manifestPath} must list at least one input.`);
    if (row.inputs.length >= inputBounds.maxInputFiles)
      throw new Error(`${manifestPath} lists more than ${inputBounds.maxInputFiles - 1} inputs.`);
    inputs = row.inputs.map((path) => resolve(path, "input"));
    const repeated = inputs.find((path, index) => inputs.indexOf(path) !== index);
    if (repeated) throw new Error(`${manifestPath} lists ${repeated} twice.`);
    if (!inputs.includes(entryPath))
      throw new Error(`${manifestPath} must list its entryPath ${entryPath} among its inputs.`);
  } else {
    if (!discovery) {
      throw new Error(
        `${manifestPath} omits inputs; folder discovery is required to resolve its files.`,
      );
    }
    inputs = discoverAppInputs(
      appRoot,
      entryPath,
      discovery.folder,
      entries.map(([, path]) => path),
      discovery.extraExcluded,
    );
    if (inputs.length >= inputBounds.maxInputFiles)
      throw new Error(
        `${appRoot} has more than ${inputBounds.maxInputFiles - 1} files to publish. List the files to publish in ${manifestPath}.`,
      );
  }
  for (const [name, path] of entries) {
    if (isReservedAppPackage(name))
      throw new Error(
        `${manifestPath} maps built-in package ${name}. Remove it from packageMap; dohc provides it automatically.`,
      );
    if (name.length > 256)
      throw new Error(`${manifestPath} maps a package name longer than 256 characters.`);
    if (!inputs.includes(path))
      throw new Error(`${manifestPath} maps ${name} to ${path}, which is not among its inputs.`);
  }
  let collection;
  if (Object.hasOwn(row, "collection")) {
    if (
      !row.collection ||
      typeof row.collection !== "object" ||
      Array.isArray(row.collection) ||
      Object.hasOwn(row.collection, "schemaSha256")
    )
      throw new Error(
        `${manifestPath} has a collection that is not an object without schemaSha256.`,
      );
    const declared = row.collection as Record<string, unknown>;
    collection = parseAppCollectionCapability({
      ...declared,
      collectionPath: resolve(declared.collectionPath, "collectionPath"),
      schemaSha256: "0".repeat(64),
    });
  }
  const dataset = Object.hasOwn(row, "dataset") ? parseAppDatasetReference(row.dataset) : undefined;
  let datasets: ReadonlyArray<{ alias: string; reference: AppDatasetReference }> | undefined;
  if (Object.hasOwn(row, "datasets")) {
    if (!row.datasets || typeof row.datasets !== "object" || Array.isArray(row.datasets)) {
      throw new Error(`${manifestPath} has a datasets field that is not an object.`);
    }
    const rawEntries = Object.entries(row.datasets as Record<string, unknown>);
    if (rawEntries.length === 0) {
      throw new Error(`${manifestPath} must list at least one Collection in datasets.`);
    }
    if (rawEntries.length > APP_DATASET_MAX_BINDINGS) {
      throw new Error(
        `${manifestPath} lists ${rawEntries.length} Collections in datasets, exceeding the limit of ${APP_DATASET_MAX_BINDINGS}.`,
      );
    }
    datasets = rawEntries.map(([alias, reference]) => ({
      alias: parseDatasetAlias(alias),
      reference: parseAppDatasetReference(reference),
    }));
  }
  let external: AppExternalOperation[] | undefined;
  if (Object.hasOwn(row, "external")) {
    try {
      external = sortAppExternalOperations(parseAppExternalDeclaration(row.external));
    } catch (error) {
      throw new Error(
        `${manifestPath} external: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (Object.hasOwn(row, "workSummary") && row.workSummary !== true)
    throw new Error(`${manifestPath} workSummary must be true.`);
  if (Object.hasOwn(row, "agent") && row.agent !== true)
    throw new Error(`${manifestPath} agent must be true.`);
  if (Object.hasOwn(row, "signIn") && row.signIn !== true)
    throw new Error(`${manifestPath} signIn must be true.`);
  return {
    entryPath,
    inputs,
    packageMap: Object.fromEntries(entries) as Record<string, string>,
    collection,
    dataset,
    datasets,
    external,
    workSummary: row.workSummary === true,
    agent: row.agent === true,
    signIn: row.signIn === true,
  };
}

/** A missing app.publish.json requests no capabilities; the folder publishes as a static page. */
function staticDeclaration(
  appRoot: string,
  paths: readonly string[],
  extraExcluded?: ReadonlySet<string>,
): ReturnType<typeof parseAppPublicationDeclaration> {
  const entryPath = `${appRoot}/index.html`;
  if (!paths.includes(entryPath))
    throw new Error(
      `dohc found no index.html or app.publish.json in ${appRoot}. Add one to publish this app.`,
    );
  // The same files an app.publish.json without inputs selects, so a Collection's files stay out.
  const inputs = discoverAppInputs(appRoot, entryPath, paths, [], extraExcluded);
  if (inputs.length >= inputBounds.maxInputFiles)
    throw new Error(
      `${appRoot} has more than ${inputBounds.maxInputFiles - 1} files to publish. List the files to publish in an app.publish.json.`,
    );
  return {
    entryPath,
    inputs,
    packageMap: {},
    collection: undefined,
    dataset: undefined,
    datasets: undefined,
    external: undefined,
    workSummary: false,
    agent: false,
    signIn: false,
  };
}

interface AppSourceSecret {
  path: string;
  prefix: SecretPrefix;
}

interface PreparedAppSources {
  candidate: AppPublicationCandidate;
  files: ClosedAppBuild["files"];
  likelySecrets: AppSourceSecret[];
}

/** Source capture grants no publication authority. The relay repeats the grant check at commit. A null grant prepares the app for the workspace's members, from main. */
export async function prepareOwnerAppPublication(
  input: OwnerPublicationSelection,
  grant: OwnerPublicationGrant | null,
  dependencies: AppPublicationPreparationDependencies,
): Promise<PreparedAppSources & { generation?: number }> {
  if (!grant) return prepareAppSources(input, "main", localAllowed, dependencies);
  const selector = grant.selector;
  if (
    grant.shareId !== input.shareId ||
    grant.grantId !== input.grantId ||
    grant.status !== "active" ||
    grant.revokedAtMs !== null ||
    !Number.isSafeInteger(grant.generation) ||
    grant.generation < 1 ||
    !selector ||
    !isShareablePathList(selector.paths) ||
    (selector.versionId !== null && !isValidShareVersionId(selector.versionId)) ||
    (selector.paths.length === 0 && selector.versionId === null)
  )
    throw new Error("This app link is unavailable. Choose an active link.");
  const versionId = selector.versionId ?? "main";
  const allowed = (path: string) =>
    isShareablePath(path) &&
    !isSharedWithMePath(path) &&
    (selector.paths.length === 0 ||
      selector.paths.some((root) => path === root || path.startsWith(root + "/")));
  return {
    ...(await prepareAppSources(input, versionId, allowed, dependencies)),
    generation: grant.generation,
  };
}

/**
 * Local approval captures the same immutable source without creating a share grant. A folder without
 * app.publish.json prepares as a static page that requests no capabilities, as it publishes.
 */
export async function prepareLocalAppPublication(
  input: Pick<OwnerPublicationSelection, "workspaceId" | "appRoot"> & { versionId: string },
  dependencies: AppPublicationPreparationDependencies,
  publicRoot?: string,
): Promise<PreparedAppSources> {
  const allowed = dependencies.sharedPath ?? localAllowed;
  return prepareAppSources(input, input.versionId, allowed, dependencies, true, publicRoot);
}

/** Selects the files local preparation would capture, without compiling them. Its sourceRevision matches an unchanged approval's. */
export async function readLocalAppSource(
  input: Pick<OwnerPublicationSelection, "workspaceId" | "appRoot"> & { versionId: string },
  dependencies: SourceDependencies,
): Promise<{ sourceRevision: string; sourcePaths: string[]; datasets: AppDatasetReference[] }> {
  const { declared, metadata } = await selectAppSources(
    input,
    input.versionId,
    localAllowed,
    dependencies,
  );
  return {
    datasets:
      declared.datasets?.map(({ reference }) => reference) ??
      (declared.dataset ? [declared.dataset] : []),
    sourceRevision: metadata.sourceDigest,
    sourcePaths: metadata.files.map((file) => file.path),
  };
}

type SourceDependencies = Pick<
  AppPublicationPreparationDependencies,
  | "adapter"
  | "signal"
  | "assertCurrent"
  | "deferredWrites"
  | "onManifest"
  | "onSelected"
  | "sharedPath"
>;

async function selectAppSources(
  input: Pick<OwnerPublicationSelection, "workspaceId" | "appRoot">,
  versionId: string,
  allowed: (path: string) => boolean,
  dependencies: SourceDependencies,
) {
  const { adapter, signal, assertCurrent } = dependencies;
  // A received share may grant an app's files one by one, without its folder.
  const shared = dependencies.sharedPath !== undefined;
  if (!shared && !allowed(input.appRoot))
    throw new Error("The app is outside this link's shared files.");
  const manifestPath = `${input.appRoot}/app.publish.json`;
  if (!allowed(manifestPath))
    throw new Error("The app declaration is outside this link's shared files.");
  assertCurrent();
  signal.throwIfAborted();
  assertSourcePathsNotDeferred(dependencies.deferredWrites, [], input.appRoot);
  // Files under appRoot that a received share doesn't hold aren't the app's.
  const listFolder = async () =>
    (
      await adapter.listTextFileMetadata({
        workspaceId: input.workspaceId,
        versionId,
        under: input.appRoot,
      })
    ).filter((file) => !shared || allowed(file.path));
  const listedFiles = await listFolder();
  const folder = listedFiles.map((file) => file.path);
  assertCurrent();
  signal.throwIfAborted();
  const hasManifest = folder.includes(manifestPath);
  if (hasManifest) dependencies.onManifest?.();
  const capture = async (paths: string[], maxInputBytes: number) => {
    assertCurrent();
    signal.throwIfAborted();
    assertSourcePathsNotDeferred(dependencies.deferredWrites, paths);
    const metadata = await adapter
      .captureSourceMetadata({
        workspaceId: input.workspaceId,
        versionId,
        paths,
        bounds: { maxInputFiles: inputBounds.maxInputFiles, maxInputBytes },
        signal,
      })
      .catch(async (error: unknown) => {
        throw await captureRefusal(error, paths, maxInputBytes);
      });
    assertCurrent();
    return metadata;
  };
  // The engine's refusal carries only its code. Only after a refusal, list the workspace to name the file.
  const captureRefusal = async (
    error: unknown,
    paths: readonly string[],
    maxInputBytes: number,
  ): Promise<unknown> => {
    if (!(error instanceof DaemonRefusalError)) return error;
    const listed = new Map(
      (await adapter.listTextFileMetadata({ workspaceId: input.workspaceId, versionId })).map(
        (file) => [file.path, file],
      ),
    );
    assertCurrent();
    signal.throwIfAborted();
    const missing = paths.find((path) => !listed.has(path));
    if (missing && (missing === manifestPath || !hasManifest))
      return new Error(`${missing} changed while dohc prepared the app. Prepare the app again.`);
    if (missing)
      return new Error(
        `${manifestPath} lists ${missing}, which does not exist. Write its paths relative to ${input.appRoot}.`,
      );
    const live = paths.find((path) => listed.get(path)!.hasYdocMarker);
    if (live)
      return new Error(`${live} is a live document. Published apps cannot include live documents.`);
    const bytes = paths.reduce((total, path) => total + (listed.get(path)!.byteLength ?? 0), 0);
    if (bytes > maxInputBytes) {
      const subject = paths.length === 1 ? paths[0] : `The total size of files in ${input.appRoot}`;
      return new Error(
        `${subject} exceeds the ${maxInputBytes} byte limit (${bytes} bytes observed).`,
      );
    }
    return error;
  };
  const first = hasManifest ? await capture([manifestPath], manifestLimit) : null;
  const manifest = first && (await adapter.hydrateCapturedSources(first, signal))[0]!;
  assertCurrent();
  let extraExcluded: Set<string> | undefined;
  const colocatedDescriptor = `${input.appRoot}/dataset.json`;
  const descriptor = listedFiles.find((file) => file.path === colocatedDescriptor);
  let colocatedDescriptorSha256 = descriptor?.sha256;
  let autoDiscovered = !manifest && folder.includes(`${input.appRoot}/index.html`);
  if (manifest) {
    let parsedManifest: unknown;
    try {
      parsedManifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifest.bytes));
    } catch {
      parsedManifest = null;
    }
    // A newer app's dataset.json may use what this build cannot read, so its level is checked first.
    const versionError = appPublishVersionError(
      (parsedManifest as { version?: unknown } | null)?.version,
      input.appRoot,
    );
    if (versionError) throw new Error(versionError);
    autoDiscovered =
      parsedManifest !== null &&
      typeof parsedManifest === "object" &&
      !Array.isArray(parsedManifest) &&
      !Object.hasOwn(parsedManifest, "inputs");
  }
  // A static site can have unrelated data that cannot be a Collection descriptor.
  // Keep its listed digest for the check after capture without reading its contents.
  if (
    autoDiscovered &&
    descriptor &&
    (manifest ||
      (!descriptor.hasYdocMarker && (descriptor.byteLength ?? 0) <= DATASET_METADATA_MAX_BYTES))
  ) {
    if (!allowed(colocatedDescriptor)) {
      throw new Error(
        `${colocatedDescriptor} is outside this link's shared files. List explicit inputs in ${manifestPath}.`,
      );
    }
    const descriptorMeta = await capture([colocatedDescriptor], DATASET_METADATA_MAX_BYTES);
    const descriptorFile = (await adapter.hydrateCapturedSources(descriptorMeta, signal))[0];
    assertCurrent();
    signal.throwIfAborted();
    if (!descriptorFile) {
      throw new Error(
        `${colocatedDescriptor} changed while dohc prepared the app. Prepare the app again.`,
      );
    }
    colocatedDescriptorSha256 = descriptorFile.sha256;
    try {
      const def = parseDatasetDefinition(
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(descriptorFile.bytes)),
        { descriptorPath: colocatedDescriptor },
      );
      extraExcluded = new Set([def.operationsPath, def.schemaPath]);
    } catch {
      // A plain static site may use dataset.json for unrelated page data.
      if (manifest)
        throw new Error(
          `dohc could not read ${colocatedDescriptor} while selecting files for ${input.appRoot}. Fix ${colocatedDescriptor} or list explicit inputs in ${manifestPath}.`,
        );
    }
  }
  const declared = manifest
    ? parseAppPublicationDeclaration(manifest.bytes, input.appRoot, { folder, extraExcluded })
    : staticDeclaration(input.appRoot, folder, extraExcluded);
  const schemaPath = declared.collection && `${declared.collection.collectionPath}/collection.yaml`;
  // A received share's Collection rules may be outside it. Preparation reads them after compiling.
  if (declared.collection && !shared && !allowed(declared.collection.collectionPath))
    throw new Error(
      `${manifestPath} names the collection ${declared.collection.collectionPath}, which is outside this link's shared files. Choose a link that includes it.`,
    );
  const paths = [
    ...new Set([
      ...(first ? [manifestPath] : []),
      ...declared.inputs,
      ...(schemaPath && !shared ? [schemaPath] : []),
    ]),
  ];
  dependencies.onSelected?.(paths, "source");
  const outsidePaths = paths.filter((path) => !allowed(path));
  if (outsidePaths.length > 0) {
    const maxListed = 5;
    const listed =
      outsidePaths.length > maxListed
        ? `${outsidePaths.slice(0, maxListed).join(", ")} (and ${outsidePaths.length - maxListed} more)`
        : outsidePaths.join(", ");
    const subject = first ? `${manifestPath} lists ${listed}` : listed;
    const verb = outsidePaths.length === 1 ? "is" : "are";
    const files = outsidePaths.length === 1 ? "the file" : "those files";
    const them = outsidePaths.length === 1 ? "it" : "them";
    throw new Error(
      `${subject}, which ${verb} outside this link's shared files. Move ${files} inside ${input.appRoot}, or create a link whose paths include ${them}.`,
    );
  }
  const metadata = await capture(paths, inputBounds.maxInputBytes);
  if (
    manifest &&
    metadata.files.find((file) => file.path === manifestPath)?.sha256 !== manifest.sha256
  )
    throw new Error("The app declaration changed. Prepare the app again.");
  if (autoDiscovered && (manifest || descriptor)) {
    const afterList = await listFolder();
    assertCurrent();
    signal.throwIfAborted();
    const afterDescriptor = afterList.find((file) => file.path === colocatedDescriptor);
    if (
      (colocatedDescriptorSha256 !== undefined &&
        afterDescriptor?.sha256 !== colocatedDescriptorSha256) ||
      (colocatedDescriptorSha256 === undefined && afterDescriptor !== undefined)
    ) {
      throw new Error(
        `${colocatedDescriptor} changed while dohc prepared the app. Prepare the app again.`,
      );
    }
    const afterInputs = discoverAppInputs(
      input.appRoot,
      declared.entryPath,
      afterList.map((file) => file.path),
      Object.values(declared.packageMap),
      extraExcluded,
    );
    if (
      afterInputs.length !== declared.inputs.length ||
      afterInputs.some((path, index) => path !== declared.inputs[index])
    ) {
      throw new Error(
        `The files in ${input.appRoot} changed while dohc prepared the app. Prepare the app again.`,
      );
    }
  }
  return { declared, schemaPath, metadata };
}

/** Why a staged app can't name a Collection by its id: the Collection comes from the staged files, by path. */
export const namedByDatasetId = (appRoot: string) =>
  `${appRoot}/app.publish.json names a Collection by datasetId. Name it by its dataset.json path.`;

async function prepareAppSources(
  input: Pick<OwnerPublicationSelection, "workspaceId" | "appRoot">,
  versionId: string,
  allowed: (path: string) => boolean,
  dependencies: AppPublicationPreparationDependencies,
  local = false,
  publicRoot?: string,
): Promise<PreparedAppSources> {
  const { adapter, signal, assertCurrent } = dependencies;
  const readVersion = dependencies.sharedPath ? "main" : versionId;
  const { declared, schemaPath, metadata } = await selectAppSources(
    input,
    readVersion,
    allowed,
    dependencies,
  );
  if (declared.external && dependencies.sharedPath)
    throw new Error("Shared app verification does not run external service calls.");
  const refused =
    dependencies.resolveDatasetCapability && appGrantRefusal("member", declared, false);
  if (refused) throw new Error(refused.reason);
  if (declared.collection && dependencies.resolveDatasetCapability && !dependencies.sharedPath)
    throw new Error(
      "Personal apps can't add files to a document Collection. Use a Collection with actions instead.",
    );
  if (declared.external && declared.collection && !local)
    throw new Error("Apps that create Collection files can't call outside services when shared.");
  const selected = { metadata, files: await adapter.hydrateCapturedSources(metadata, signal) };
  assertCurrent();
  const decoder = new TextDecoder();
  const likelySecrets = selected.files.flatMap((file) => {
    if (!isUtf8(file.bytes)) return [];
    const prefix = likelySecretPrefix(decoder.decode(file.bytes));
    return prefix ? [{ path: file.path, prefix }] : [];
  });
  // A form from a private home uses the same capture and review. Compile once
  // at its public path, without the manifest that addresses the private list.
  const rooted = (path: string) => {
    if (!publicRoot) return path;
    if (!path.startsWith(input.appRoot + "/"))
      throw new Error(
        `${path} is outside ${input.appRoot}. Move it into the app folder before publishing.`,
      );
    return publicRoot + path.slice(input.appRoot.length);
  };
  const inputs = publicRoot
    ? selected.files
        .filter((file) => file.path !== input.appRoot + "/app.publish.json")
        .map((file) => ({ ...file, path: rooted(file.path) }))
    : selected.files;
  const entryPath = rooted(declared.entryPath);
  const packageMap = publicRoot
    ? Object.fromEntries(
        Object.entries(declared.packageMap ?? {}).map(([name, path]) => [name, rooted(path)]),
      )
    : declared.packageMap;
  const compileApp = async () => {
    const built = await dependencies.compile(
      {
        entryPath,
        inputs,
        packageMap,
        bounds: {
          ...inputBounds,
          maxOutputBytes: APP_PUBLICATION_LIMITS.maxBundleBytes,
          maxOutputFileBytes: APP_PUBLICATION_MAX_BLOB_BYTES,
        },
      },
      signal,
    );
    assertCurrent();
    signal.throwIfAborted();
    return built;
  };
  // Others refuse bad Collection bindings before compiling. A received share may lack its Collection
  // rules, so it compiles first and still reports frontend errors.
  const sharedBuild = dependencies.sharedPath && (await compileApp());
  const capabilities: AppPublicationCandidate["capabilities"] = [];
  const datasetBindings: ReadonlyArray<{ alias?: string; reference: AppDatasetReference }> =
    declared.datasets ?? (declared.dataset ? [{ reference: declared.dataset }] : []);
  if (datasetBindings.length > 0) {
    if (!dependencies.resolveDatasetRevision && !dependencies.resolveDatasetCapability)
      throw new Error("This app's Collection is unavailable. Open the Collection and try again.");
    const descriptors = datasetBindings.flatMap((entry) => entry.reference.datasetPath ?? []);
    dependencies.onSelected?.(descriptors, "descriptor");
    assertSourcePathsNotDeferred(dependencies.deferredWrites, descriptors);
    const seenDatasetIds = new Set<string>();
    for (const { alias, reference } of datasetBindings) {
      const datasetId = dependencies.sharedDatasetId
        ? await dependencies.sharedDatasetId(reference, dependencies.datasetAdapter ?? adapter)
        : reference.datasetPath === undefined
          ? reference.datasetId
          : await resolveDatasetAddress(
              dependencies.datasetAdapter ?? adapter,
              input.workspaceId,
              reference.datasetPath,
              signal,
              versionId,
            );
      assertCurrent();
      signal.throwIfAborted();
      if (seenDatasetIds.has(datasetId)) {
        throw new Error(
          `${input.appRoot}/app.publish.json binds the same Collection more than once.`,
        );
      }
      seenDatasetIds.add(datasetId);
      if (dependencies.resolveDatasetCapability) {
        capabilities.push(await dependencies.resolveDatasetCapability(reference, datasetId, alias));
        assertCurrent();
        signal.throwIfAborted();
        continue;
      }
      const { datasetPath: _path, ...rest } = reference;
      const lookup: AppDatasetRevisionLookup =
        "operationIds" in rest && rest.revision !== undefined
          ? { ...rest, datasetId }
          : {
              datasetId,
              ...(reference.revision !== undefined
                ? {
                    revision: reference.revision,
                    revisionSha256: reference.revisionSha256,
                  }
                : {}),
            };
      const approved = await dependencies.resolveDatasetRevision!(lookup);
      assertCurrent();
      signal.throwIfAborted();
      const resolved = resolveAppDatasetReferenceBinding(reference, datasetId, approved);
      const { linkReads: _requestedReads, ...binding } = resolved;
      capabilities.push(
        resolveAppDatasetCapability(
          alias === undefined ? binding : { ...binding, alias },
          approved,
        ),
      );
    }
  }
  if (declared.collection && schemaPath) {
    const [file] = !dependencies.sharedPath
      ? selected.files.filter((file) => file.path === schemaPath)
      : dependencies.sharedPath(schemaPath)
        ? await adapter
            .captureSourceMetadata({
              workspaceId: input.workspaceId,
              versionId: readVersion,
              paths: [schemaPath],
              bounds: { maxInputFiles: 1, maxInputBytes: 65_536 },
              signal,
            })
            .then((captured) => adapter.hydrateCapturedSources(captured, signal))
            .catch(() => {
              signal.throwIfAborted();
              return [];
            })
        : [];
    assertCurrent();
    if (!file && dependencies.sharedPath) throw new CollectionRulesNotSharedError();
    if (!file || file.bytes.byteLength > 65_536)
      throw new Error("The collection schema is unavailable or too large.");
    const schemaText = new TextDecoder("utf-8", { fatal: true }).decode(file.bytes);
    const parsed = parseCollectionSchema(schemaText);
    const versionError = collectionVersionError(parsed.reasons, schemaPath);
    if (versionError) throw new Error(versionError);
    if (
      parsed.status !== "valid" ||
      [...declared.collection.allowedFields, ...declared.collection.readFields].some(
        (name) => !parsed.schema.fields.some((field) => field.name === name),
      )
    )
      throw new Error("Collection fields do not match its schema.");
    dependencies.onCollectionSchema?.(schemaText);
    capabilities.push(
      parseAppCollectionCapability({ ...declared.collection, schemaSha256: file.sha256 }),
    );
  }
  const access = {
    capabilities,
    ...(declared.external ? { external: declared.external } : {}),
    ...(declared.workSummary ? { workSummary: true as const } : {}),
    ...(declared.agent ? { agent: true as const } : {}),
    ...(declared.signIn ? { signIn: true as const } : {}),
  };
  await dependencies.beforeCompile?.({
    sourceRevision: selected.metadata.sourceDigest,
    ...access,
  });
  const built = sharedBuild || (await compileApp());
  const candidate = parseAppPublicationCandidate(
    {
      versionId,
      appRoot: publicRoot ?? input.appRoot,
      entryPath,
      packageMap,
      sourceRevision: publicRoot ? built.sourceDigest : selected.metadata.sourceDigest,
      sourceDigest: built.sourceDigest,
      dependencyLockDigest: built.dependencyLockDigest,
      bundleDigest: built.bundleDigest,
      buildDigest: built.buildDigest,
      compilerIdentity: built.compiler,
      inputs: publicRoot
        ? inputs.map(({ path, sha256, bytes }) => ({ path, sha256, byteLength: bytes.byteLength }))
        : selected.metadata.files.map(({ path, sha256, byteLength }) => ({
            path,
            sha256,
            byteLength,
          })),
      dependencies: built.dependencyLock.map((file) => file.path),
      files: built.files.map(({ bytes: _, ...file }) => file),
      ...access,
    },
    APP_PUBLICATION_LIMITS,
  );
  return {
    candidate,
    files: built.files.map((file) => ({ ...file, bytes: Uint8Array.from(file.bytes) })),
    likelySecrets,
  };
}
