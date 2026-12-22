import {
  discoverSites,
  isSharedWithMePath,
  parseDohcSiteConfig,
  sameFsEntry,
  type SiteDiagnostic,
  type SitePackageManager,
  type SiteScripts,
  type WorkspaceSite,
  type WorkspaceSiteSource,
} from "@dohc/workspace-core";
import { lstat, open, readFile, stat } from "node:fs/promises";
import { join, posix } from "node:path";
import type { ListWorkspaceFilesResult, WorkspaceFileEntry } from "../ipc/bridgeContract";
import { readFileHandleExact } from "./boundedFileRead";
import { parseAppPublicationDeclaration } from "./ownerAppPublication";
import { assertLoopbackOnlyDevServerCommand, splitCommandLine } from "./siteCommandValidation";
import { assertResolvedWorkspacePath } from "./workspaceRealPath";

export type SiteAuthority = { kind: "workspace" } | { kind: "share"; mountRoot: string };

export interface SiteDeclaredCollections {
  datasetPaths: string[];
  collectionPaths: string[];
}

export interface SitePackageInfo {
  root: string;
  title: string;
  icon?: string;
  summary?: string;
  kind: "static" | "package" | "configured";
  confidence: "high" | "medium" | "low";
  entryPath: string | null;
  configPath: string | null;
  packagePath: string | null;
  packageManager: SitePackageManager | null;
  scripts: Record<string, string>;
  configuredScripts: SiteScripts;
  configuredPreviewMode: "static" | "dev" | "build" | null;
  configuredBuildOutput: string | null;
  buildOutputs: string[];
  sourceFiles: string[];
  diagnostics: SiteDiagnostic[];
  authority: SiteAuthority;
  declaredCollections?: SiteDeclaredCollections;
}

function normalizeRoot(root: string): string {
  return root === "" ? "." : root;
}

function joinSitePath(root: string, relativePath: string): string {
  const normalized = normalizeRoot(root);
  return normalized === "." ? relativePath : `${normalized}/${relativePath}`;
}

function isUnder(root: string, path: string): boolean {
  const normalized = normalizeRoot(root);
  // `shared-with-me` is a real local folder, not hidden metadata; shared sites
  // under it should be detected and previewed like any other local website.
  if (normalized === ".") return !path.startsWith(".dohc/");
  return path === normalized || path.startsWith(`${normalized}/`);
}

/**
 * Returns the collaboration mount that owns a site, if any. Mounted shares
 * always have the shape shared-with-me/<label>/...; keeping the mount root on
 * the detected package lets preview/runtime surfaces preserve that authority
 * without treating the shared files as an owned workspace site.
 */
export function shareMountRootForSite(root: string): string | null {
  const parts = normalizeRoot(root).split("/");
  if (
    parts.length < 2 ||
    !isSharedWithMePath(root) ||
    !parts[1] ||
    parts[1] === "." ||
    parts[1] === ".."
  ) {
    return null;
  }
  // isSharedWithMePath recognizes case variants and Windows aliases (a
  // trailing dot, etc.) as the same reserved segment — but the returned
  // mount root must still be a literal PREFIX of the original root string,
  // or downstream validation that checks root.startsWith(mountRoot) rejects
  // an otherwise-legitimate site. Preserve parts[0]'s own spelling instead
  // of reconstructing a canonical lowercase literal.
  return `${parts[0]}/${parts[1]}`;
}

function packagePathFor(root: string, sourceFiles: string[]): string | null {
  const packagePath = joinSitePath(root, "package.json");
  return sourceFiles.includes(packagePath) ? packagePath : null;
}

function entryPathFor(root: string, entry?: string): string | null {
  if (!entry) return null;
  const normalized = normalizeRoot(root);
  if (normalized !== "." && (entry === normalized || entry.startsWith(`${normalized}/`))) {
    return entry;
  }
  return joinSitePath(root, entry);
}

function configuredServerCommand(command: string, configPath: string): string | null {
  try {
    const parsed = splitCommandLine(command);
    assertLoopbackOnlyDevServerCommand(parsed.command, parsed.args);
    return command;
  } catch (error) {
    console.warn("[desktop] ignoring configured site command", {
      configPath,
      error,
    });
    return null;
  }
}

const MAX_APP_MANIFEST_BYTES = 64 * 1024;

async function declaredCollectionsForSite(
  rootPath: string,
  root: string,
  sourceFiles: readonly string[],
  shareMountRoot: string | null,
  skipDeclaredCollections: boolean,
): Promise<SiteDeclaredCollections | undefined> {
  if (skipDeclaredCollections || shareMountRoot !== null) return undefined;
  const manifestPath = joinSitePath(root, "app.publish.json");
  if (!sourceFiles.includes(manifestPath)) return undefined;
  try {
    const absolute = join(rootPath, manifestPath);
    const leaf = await lstat(absolute, { bigint: true });
    if (!leaf.isFile() || leaf.size > BigInt(MAX_APP_MANIFEST_BYTES)) return undefined;
    // "write" access refuses symlinks into both .dohc/ and shared-with-me/.
    const resolved = await assertResolvedWorkspacePath({
      rootPath,
      absolutePath: absolute,
      spelled: manifestPath,
      label: "App manifest",
      access: "write",
    });
    const handle = await open(resolved.resolvedAbsolute, "r");
    let bytes: Buffer;
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile() || sameFsEntry(leaf, opened) !== "same") return undefined;
      bytes = (await readFileHandleExact(handle, MAX_APP_MANIFEST_BYTES)).bytes;
    } finally {
      await handle.close();
    }
    const declared = parseAppPublicationDeclaration(bytes, root, { folder: sourceFiles });
    const datasetPaths = [
      ...new Set([
        ...(declared.dataset?.datasetPath ? [declared.dataset.datasetPath] : []),
        ...(declared.datasets ?? []).flatMap((entry) => entry.reference.datasetPath ?? []),
      ]),
    ]
      .filter((path) => !isSharedWithMePath(path))
      .sort();
    const cp = declared.collection?.collectionPath;
    const collectionPaths = cp && cp !== "." && !isSharedWithMePath(cp) ? [cp] : [];
    return datasetPaths.length > 0 || collectionPaths.length > 0
      ? { datasetPaths, collectionPaths }
      : undefined;
  } catch {
    return undefined;
  }
}

async function mapWorkspaceSite(
  rootPath: string,
  site: WorkspaceSite,
  sortedFilePaths: readonly string[],
  configuredScripts: SiteScripts,
  options?: {
    skipDeclaredCollections?: boolean;
    metadataBodies?: ReadonlyMap<string, string | null>;
  },
): Promise<SitePackageInfo> {
  const root = normalizeRoot(site.root);
  const sourceFiles = sortedFilePaths.filter((path) => isUnder(root, path));
  const entryPath = entryPathFor(root, site.entry);
  const shareMountRoot = shareMountRootForSite(root);
  const packagePath = packagePathFor(root, sourceFiles);
  const [{ scripts, diagnostics: scriptDiagnostics }, declaredCollections] = await Promise.all([
    packageScriptsForSite(rootPath, packagePath, options?.metadataBodies),
    declaredCollectionsForSite(
      rootPath,
      root,
      sourceFiles,
      shareMountRoot,
      options?.skipDeclaredCollections ?? false,
    ),
  ]);
  return {
    root,
    title: site.title,
    ...(site.icon ? { icon: site.icon } : {}),
    ...(site.summary ? { summary: site.summary } : {}),
    kind: site.kind,
    confidence: site.confidence,
    entryPath,
    configPath: site.configPath ?? null,
    packagePath,
    packageManager: site.packageManager ?? null,
    scripts,
    configuredScripts,
    configuredPreviewMode: site.configuredPreviewMode ?? null,
    configuredBuildOutput: site.configuredBuildOutput ?? null,
    buildOutputs: site.buildOutputs,
    sourceFiles,
    diagnostics: [...site.diagnostics, ...scriptDiagnostics],
    authority: shareMountRoot
      ? { kind: "share", mountRoot: shareMountRoot }
      : { kind: "workspace" },
    ...(declaredCollections ? { declaredCollections } : {}),
  };
}

/**
 * A metadata file's content, bounded the same way sourceForFile bounds it at
 * detection time — used as a fallback when a caller did not pass pre-read
 * discovery bodies. `sourceForFile` already recorded the site's
 * metadata-too-large diagnostic; this one just silently declines to read.
 */
async function readBoundedMetadataFile(absolutePath: string): Promise<string | null> {
  const info = await stat(absolutePath);
  if (info.size > MAX_METADATA_FILE_BYTES) return null;
  return readFile(absolutePath, "utf8");
}

function collectMetadataBodies(
  sources: readonly (string | WorkspaceSiteSource)[],
): Map<string, string | null> {
  const bodies = new Map<string, string | null>();
  for (const source of sources) {
    if (typeof source !== "string") bodies.set(source.path, source.body ?? null);
  }
  return bodies;
}

// sitePackage.test.ts checks these bounds against the bridge contract's SitePackageScripts.
// A script over these limits fails Zod parsing for the whole response. Drop
// (not truncate) the offending script: a truncated shell command is a
// different, possibly dangerous, command, not a shorter version of the same
// one — mirroring the title-too-long fix without inheriting its truncation.
const MAX_SCRIPT_NAME_CHARS = 200;
const MAX_SCRIPT_BODY_CHARS = 10_000;

async function packageScriptsForSite(
  rootPath: string,
  packagePath: string | null,
  metadataBodies?: ReadonlyMap<string, string | null>,
): Promise<{ scripts: Record<string, string>; diagnostics: SiteDiagnostic[] }> {
  if (!packagePath) return { scripts: {}, diagnostics: [] };
  try {
    const body = metadataBodies?.has(packagePath)
      ? (metadataBodies.get(packagePath) ?? null)
      : await readBoundedMetadataFile(join(rootPath, packagePath));
    if (body === null) return { scripts: {}, diagnostics: [] };
    const parsed: unknown = JSON.parse(body);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { scripts: {}, diagnostics: [] };
    }
    const scripts = (parsed as Record<string, unknown>).scripts;
    if (!scripts || typeof scripts !== "object" || Array.isArray(scripts)) {
      return { scripts: {}, diagnostics: [] };
    }
    const result: Record<string, string> = {};
    const diagnostics: SiteDiagnostic[] = [];
    for (const [name, scriptBody] of Object.entries(scripts)) {
      if (typeof scriptBody !== "string") continue;
      if (name.length === 0) {
        // The bridge contract's SitePackageScripts schema requires every
        // key to have at least one character — an empty name here would
        // make the whole ListSitesResult fail Zod parsing and hide every
        // other site in the response, the same class of producer-consumer
        // mismatch the oversized-script bound below already guards.
        diagnostics.push({
          path: packagePath,
          severity: "warning",
          code: "script-name-empty",
          message:
            "package.json has a script with an empty name, which the bridge contract requires at least one character for, and was dropped.",
        });
        continue;
      }
      if (name.length > MAX_SCRIPT_NAME_CHARS || scriptBody.length > MAX_SCRIPT_BODY_CHARS) {
        diagnostics.push({
          path: packagePath,
          severity: "warning",
          code: "script-too-large",
          message: `package.json script "${name.slice(0, MAX_SCRIPT_NAME_CHARS)}" exceeds the ${MAX_SCRIPT_NAME_CHARS}-character name or ${MAX_SCRIPT_BODY_CHARS}-character body limit and was dropped.`,
        });
        continue;
      }
      result[name] = scriptBody;
    }
    return { scripts: result, diagnostics };
  } catch {
    return { scripts: {}, diagnostics: [] };
  }
}

async function configuredScriptsForSite(
  rootPath: string,
  site: WorkspaceSite,
  metadataBodies?: ReadonlyMap<string, string | null>,
): Promise<SiteScripts> {
  if (!site.configPath || !site.configPath.endsWith("dohc.json")) return {};
  if (
    hasTraversalSegment(site.configPath) ||
    site.configPath.startsWith("/") ||
    site.configPath.startsWith("\\") ||
    /^[A-Za-z]:[\\/]/.test(site.configPath)
  ) {
    return {};
  }
  try {
    const body = metadataBodies?.has(site.configPath)
      ? (metadataBodies.get(site.configPath) ?? null)
      : await readBoundedMetadataFile(join(rootPath, site.configPath));
    if (body === null) return {};
    const parsed = parseDohcSiteConfig(body, site.configPath);
    const scripts: SiteScripts = {};
    const preview = parsed.config?.preview;
    if (preview?.command) {
      if (preview.mode !== "build" && preview.mode !== "static") {
        const command = configuredServerCommand(preview.command, site.configPath);
        if (command) scripts.dev = command;
      }
    }
    if (parsed.config?.build?.command) scripts.build = parsed.config.build.command;
    return scripts;
  } catch (error) {
    console.warn("[desktop] failed to read configured site scripts", {
      configPath: site.configPath,
      error,
    });
    return {};
  }
}

function hasTraversalSegment(relativePath: string): boolean {
  return relativePath.replaceAll("\\", "/").split("/").includes("..");
}

// A healthy package.json or dohc.json — even a large monorepo root listing
// hundreds of dependencies — measures in the tens of kilobytes. 1 MiB stays
// generous well past that while bounding how much a single metadata file can
// cost to read and parse. The number of such files in a workspace is bounded
// by the number of real projects a user has (not attacker-controlled fan-out
// the way file content is), so a concurrency cap on top of this byte bound
// would be machinery without a matching cost to bound.
const MAX_METADATA_FILE_BYTES = 1024 * 1024;

function isSiteMetadataFile(path: string): boolean {
  const name = posix.basename(path);
  return name === "package.json" || name === "dohc.json";
}

export async function sourceForFile(
  rootPath: string,
  path: string,
  metadata?: () => Promise<{ size: number; read(): Promise<string> }>,
): Promise<string | WorkspaceSiteSource> {
  if (!isSiteMetadataFile(path)) return path;
  const name = posix.basename(path);
  const absolute = join(rootPath, path);
  try {
    const info = metadata
      ? await metadata()
      : { size: (await stat(absolute)).size, read: () => readFile(absolute, "utf8") };
    if (info.size > MAX_METADATA_FILE_BYTES) {
      return {
        path,
        body: null,
        diagnostics: [
          {
            path,
            severity: "warning",
            code: "metadata-too-large",
            message: `${name} exceeds the ${MAX_METADATA_FILE_BYTES / (1024 * 1024)} MiB metadata read limit (${info.size} bytes observed) and was not read.`,
          },
        ],
      };
    }
    return { path, body: await info.read() };
  } catch {
    return { path, body: null };
  }
}

async function loadSiteSources(
  rootPath: string,
  files: readonly WorkspaceFileEntry[],
): Promise<Array<string | WorkspaceSiteSource>> {
  const result: Array<string | WorkspaceSiteSource> = new Array(files.length);
  const pending: Array<Promise<void>> = [];
  for (let i = 0; i < files.length; i++) {
    const path = files[i]!.path;
    if (isSiteMetadataFile(path)) {
      pending.push(
        sourceForFile(rootPath, path).then((source) => {
          result[i] = source;
        }),
      );
    } else {
      result[i] = path;
    }
  }
  await Promise.all(pending);
  return result;
}

export async function listSitePackages(
  rootPath: string,
  ownedListing: Pick<ListWorkspaceFilesResult, "files">,
  options?: { skipDeclaredCollections?: boolean },
): Promise<SitePackageInfo[]> {
  const sources = await loadSiteSources(rootPath, ownedListing.files);
  const metadataBodies = collectMetadataBodies(sources);
  const sortedFilePaths = ownedListing.files.map((file) => file.path).sort();
  const sites = discoverSites(sources);
  const mapped = await Promise.all(
    sites.map(async (site) =>
      mapWorkspaceSite(
        rootPath,
        site,
        sortedFilePaths,
        await configuredScriptsForSite(rootPath, site, metadataBodies),
        { ...options, metadataBodies },
      ),
    ),
  );
  return mapped.sort((a, b) => a.root.localeCompare(b.root));
}

export async function listSiteRoots(
  rootPath: string,
  ownedListing: Pick<ListWorkspaceFilesResult, "files">,
): Promise<Array<Pick<SitePackageInfo, "root" | "title" | "entryPath" | "sourceFiles">>> {
  const sources = await loadSiteSources(rootPath, ownedListing.files);
  const paths = ownedListing.files.map((file) => file.path).sort();
  return discoverSites(sources).map((site) => {
    const root = normalizeRoot(site.root);
    return {
      root,
      title: site.title,
      entryPath: entryPathFor(root, site.entry),
      sourceFiles: paths.filter((path) => isUnder(root, path)),
    };
  });
}

export async function getDetectedSitePackage(
  rootPath: string,
  site: WorkspaceSite,
  files: WorkspaceFileEntry[],
  options?: {
    skipDeclaredCollections?: boolean;
    metadataBodies?: ReadonlyMap<string, string | null>;
  },
): Promise<SitePackageInfo> {
  const sortedFilePaths = files.map((file) => file.path).sort();
  return mapWorkspaceSite(
    rootPath,
    site,
    sortedFilePaths,
    await configuredScriptsForSite(rootPath, site, options?.metadataBodies),
    {
      skipDeclaredCollections: options?.skipDeclaredCollections ?? true,
      metadataBodies: options?.metadataBodies,
    },
  );
}
