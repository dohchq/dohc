import { readCloudRegistry, type CloudRegistry, type ReportUnread } from "./cloudRegistry";
import { lstat, mkdir, readFile, realpath } from "node:fs/promises";
import { dirname, win32 } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { atomicWriteFile } from "../atomicReplaceFile";
import { CLOUD_SYNC_CANCELLED_ERROR } from "../ipc/errorWords";

export interface CloudSyncFolderMatch {
  service: string | null;
  syncRoot: string;
}

export interface GoogleDriveSqliteRoots {
  mirroredRoots: readonly string[];
  mountPoints: readonly string[];
}

export interface CloudSyncFolderProbe {
  platform: NodeJS.Platform;
  env: Readonly<Record<string, string | undefined>>;
  realpath: (path: string) => Promise<string>;
  readFile: (path: string) => Promise<string>;
  readRegistry: (reportUnread?: ReportUnread) => Promise<CloudRegistry>;
  readGoogleDriveSqlite: (
    dbPath: string,
    reportUnread?: ReportUnread,
  ) => Promise<GoogleDriveSqliteRoots>;
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

export function cloudSyncFolderCancelledError(): Error {
  const error = new Error("Cloud sync folder confirmation cancelled.");
  error.name = CLOUD_SYNC_CANCELLED_ERROR;
  return error;
}

export async function readGoogleDriveRootsFromSqlite(
  dbPath: string,
  reportUnread?: ReportUnread,
): Promise<GoogleDriveSqliteRoots> {
  const empty: GoogleDriveSqliteRoots = { mirroredRoots: [], mountPoints: [] };
  if (reportUnread) {
    try {
      await lstat(dbPath);
    } catch (error) {
      if (!isMissing(error)) reportUnread("googleDriveSqlite");
      return empty;
    }
  }
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 500 });
    const mirroredRoots: string[] = [];
    const mountPoints: string[] = [];
    try {
      const rows = db
        .prepare(
          "SELECT last_seen_absolute_path FROM roots WHERE last_seen_absolute_path IS NOT NULL",
        )
        .all() as Array<{ last_seen_absolute_path?: unknown }>;
      for (const row of rows) {
        if (
          typeof row.last_seen_absolute_path === "string" &&
          row.last_seen_absolute_path.trim() !== ""
        ) {
          mirroredRoots.push(row.last_seen_absolute_path.trim());
        }
      }
    } catch {
      // Older or partial DriveFS databases may omit the roots table.
      reportUnread?.("googleDriveSqlite");
    }
    try {
      // DriveFS records every local and removable volume in `media`; `fs_type = 10`
      // selects Google Drive's virtual streamed volume.
      const rows = db
        .prepare(
          "SELECT last_mount_point FROM media WHERE fs_type = 10 AND last_mount_point IS NOT NULL",
        )
        .all() as Array<{ last_mount_point?: unknown }>;
      for (const row of rows) {
        if (typeof row.last_mount_point === "string" && row.last_mount_point.trim() !== "") {
          mountPoints.push(row.last_mount_point.trim());
        }
      }
    } catch {
      // Older or partial DriveFS databases may omit the media table.
      reportUnread?.("googleDriveSqlite");
    }
    return { mirroredRoots, mountPoints };
  } catch {
    reportUnread?.("googleDriveSqlite");
    return empty;
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

const systemProbe: CloudSyncFolderProbe = {
  platform: process.platform,
  env: process.env,
  realpath: (path) => realpath(path),
  readFile: (path) => readFile(path, "utf8"),
  readRegistry: readCloudRegistry,
  readGoogleDriveSqlite: readGoogleDriveRootsFromSqlite,
};

function normalizeWindowsPath(rawPath: string): string | null {
  let value = rawPath.trim();
  if (!value) return null;
  if (value.startsWith("\\\\?\\UNC\\")) {
    value = `\\\\${value.slice("\\\\?\\UNC\\".length)}`;
  } else if (value.startsWith("\\\\?\\")) {
    value = value.slice("\\\\?\\".length);
  }
  value = value.replaceAll("/", "\\");
  const isUnc = value.startsWith("\\\\");
  if (isUnc) {
    value = `\\\\${value.slice(2).replace(/\\+/gu, "\\")}`;
  } else {
    value = value.replace(/\\+/gu, "\\");
  }
  value = value.replace(/\\+$/u, "");
  if (!isUnc && !/^[a-zA-Z]:(?:\\|$)/u.test(value)) return null;
  if (isUnc && !/^\\\\[^\\]+\\[^\\]+/u.test(value)) return null;
  return value.toLowerCase();
}

function isDriveRoot(normalized: string): boolean {
  return /^[a-z]:$/u.test(normalized);
}

function systemDriveRoot(env: Readonly<Record<string, string | undefined>>): string {
  const root = normalizeWindowsPath(envValue(env, "SystemDrive") ?? "");
  return root && isDriveRoot(root) ? root : "c:";
}

function expandEnvVars(
  value: string,
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  if (!value.includes("%")) return value;
  let unresolved = false;
  const expanded = value.replace(/%([^%]+)%/gu, (whole, name: string) => {
    const found = envValue(env, name);
    if (found === undefined) {
      unresolved = true;
      return whole;
    }
    return found;
  });
  return unresolved ? null : expanded;
}

function withinWindowsFolder(target: string, root: string): boolean {
  return target === root || target.startsWith(`${root}\\`);
}

// Resolve an existing ancestor when the leaf folder has not been created yet,
// so a symlinked parent pointing into a cloud-synced folder still matches.
async function resolveExistingPath(
  targetPath: string,
  resolveReal: (path: string) => Promise<string>,
): Promise<string | null> {
  try {
    return await resolveReal(targetPath);
  } catch {
    let current = targetPath;
    for (;;) {
      const parent = win32.dirname(current);
      if (parent === current) return null;
      current = parent;
      try {
        const resolvedParent = await resolveReal(current);
        const suffix = win32.relative(current, targetPath);
        return suffix ? win32.join(resolvedParent, suffix) : resolvedParent;
      } catch {}
    }
  }
}

function serviceFromSyncRootId(syncRootId: string): string | null {
  const lower = syncRootId.toLowerCase();
  if (lower.startsWith("onedrive!") || lower.includes("skydrive")) return "OneDrive";
  if (lower.includes("icloud")) return "iCloud Drive";
  if (lower.startsWith("dropbox!") || lower.includes("dropbox")) return "Dropbox";
  if (lower.includes("googledrive") || lower.includes("google.drive") || lower.includes("drivefs"))
    return "Google Drive";
  if (lower.startsWith("box!") || lower.includes("boxdrive") || lower.includes("box.sync"))
    return "Box";
  if (lower.includes("nextcloud")) return "Nextcloud";
  if (lower.includes("protondrive") || lower.includes("proton.drive")) return "Proton Drive";
  if (lower.includes("owncloud")) return "ownCloud";
  if (lower.includes("mega")) return "MEGA";
  if (lower.includes("pcloud")) return "pCloud";
  return null;
}

interface CandidateRoot {
  service: string | null;
  rawPath: string;
  allowDriveRoot?: boolean;
}

const REG_VALUE_LINE = /^\s+(.+?)\s+(REG_SZ|REG_EXPAND_SZ)\s+(.+)$/u;

function* registryValues(
  output: string | undefined,
  env: CloudSyncFolderProbe["env"],
  reportUnread?: () => void,
) {
  if (!output) return;
  let key = "";
  for (const rawLine of output.split(/\r?\n/u)) {
    const line = rawLine.trimEnd();
    if (/^HKEY_/iu.test(line)) {
      key = line;
      continue;
    }
    const match = REG_VALUE_LINE.exec(line);
    if (!match) {
      if (line) reportUnread?.();
      continue;
    }
    // DriveFS stores paths with %USERNAME% even in ordinary REG_SZ values.
    const value = expandEnvVars(match[3]!.trim(), env);
    if (value) yield { key, name: match[1]!.trim().toLowerCase(), value };
    else reportUnread?.();
  }
}

function parseSyncRootManager(
  output: string | undefined,
  env: CloudSyncFolderProbe["env"],
  reportUnread?: () => void,
): CandidateRoot[] {
  const roots: CandidateRoot[] = [];
  for (const { key, value } of registryValues(output, env, reportUnread)) {
    const match = /\\SyncRootManager\\([^\\]+)\\UserSyncRoots$/iu.exec(key);
    if (match) roots.push({ service: serviceFromSyncRootId(match[1]!), rawPath: value });
  }
  return roots;
}

function parseOneDriveAccounts(
  output: string | undefined,
  env: CloudSyncFolderProbe["env"],
  reportUnread?: () => void,
): CandidateRoot[] {
  const roots: CandidateRoot[] = [];
  for (const { key, name, value } of registryValues(output, env, reportUnread)) {
    if (name === "userfolder" || /\\ScopeIdToMountPointPathCache$/iu.test(key)) {
      roots.push({ service: "OneDrive", rawPath: value });
    }
  }
  return roots;
}

function driveFsPath(
  raw: string,
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  const expanded = expandEnvVars(raw.trim(), env);
  if (!expanded) return null;
  if (/^[a-zA-Z]:?$/u.test(expanded)) {
    return `${expanded[0]}:\\`;
  }
  return expanded;
}

interface ParsedGoogleDriveFs {
  activeMounts: CandidateRoot[];
  mirrorFolders: CandidateRoot[];
  defaultMounts: CandidateRoot[];
}

function parseGoogleDriveFs(
  output: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  reportUnread?: () => void,
): ParsedGoogleDriveFs {
  const result: ParsedGoogleDriveFs = { activeMounts: [], mirrorFolders: [], defaultMounts: [] };
  for (const { name, value } of registryValues(output, env, reportUnread)) {
    if (name === "mountpointpath" || name === "defaultmountpoint") {
      const path = driveFsPath(value, env);
      if (path) {
        result.defaultMounts.push({
          service: "Google Drive",
          rawPath: path,
          allowDriveRoot: true,
        });
      }
      continue;
    }
    if (name === "peraccountpreferences") {
      try {
        const parsed = JSON.parse(value) as {
          per_account_preferences?: Array<{
            value?: {
              mount_point_path?: unknown;
              mirror_root_path?: unknown;
              local_sync_root_path?: unknown;
            };
          }>;
        };
        for (const account of parsed.per_account_preferences ?? []) {
          const prefs = account?.value;
          if (!prefs) continue;
          if (typeof prefs.mount_point_path === "string") {
            const path = driveFsPath(prefs.mount_point_path, env);
            if (path) {
              result.activeMounts.push({
                service: "Google Drive",
                rawPath: path,
                allowDriveRoot: true,
              });
            }
          }
          for (const path of [
            prefs.mount_point_path,
            prefs.mirror_root_path,
            prefs.local_sync_root_path,
          ]) {
            const unusable = typeof path === "string" ? !driveFsPath(path, env) : path != null;
            if (unusable && path !== "") reportUnread?.();
          }
          for (const folder of [prefs.mirror_root_path, prefs.local_sync_root_path]) {
            if (typeof folder === "string" && folder.trim()) {
              const expanded = expandEnvVars(folder.trim(), env);
              if (expanded)
                result.mirrorFolders.push({ service: "Google Drive", rawPath: expanded });
            }
          }
        }
      } catch {
        // Ignore malformed DriveFS preferences JSON.
        reportUnread?.();
      }
    }
  }
  return result;
}

function resolveGoogleDriveRoots(
  policyOutput: string | undefined,
  hklmOutput: string | undefined,
  hkcuOutput: string | undefined,
  sqlite: GoogleDriveSqliteRoots,
  env: Readonly<Record<string, string | undefined>>,
  reportUnread?: () => void,
): CandidateRoot[] {
  const policy = parseGoogleDriveFs(policyOutput, env, reportUnread);
  const hklm = parseGoogleDriveFs(hklmOutput, env, reportUnread);
  const hkcu = parseGoogleDriveFs(hkcuOutput, env, reportUnread);

  const mirrorFolders: CandidateRoot[] = [
    ...policy.mirrorFolders,
    ...hklm.mirrorFolders,
    ...hkcu.mirrorFolders,
    ...sqlite.mirroredRoots.map((rawPath) => ({ service: "Google Drive", rawPath })),
  ];

  // Precedence for streamed mounts: observed DriveFS virtual mount from SQLite,
  // then managed policy override (HKLM\Software\Policies), then per-account
  // preferences, then HKLM and HKCU defaults.
  const sqliteMounts: CandidateRoot[] = sqlite.mountPoints
    .map((raw) => driveFsPath(raw, env))
    .filter((path): path is string => path !== null)
    .map((rawPath) => ({ service: "Google Drive", rawPath, allowDriveRoot: true }));
  if (sqliteMounts.length > 0) {
    return [...mirrorFolders, ...sqliteMounts];
  }

  const policyMounts = [...policy.activeMounts, ...policy.defaultMounts];
  if (policyMounts.length > 0) {
    return [...mirrorFolders, ...policyMounts];
  }

  const perAccountMounts = [...hklm.activeMounts, ...hkcu.activeMounts];
  if (perAccountMounts.length > 0) {
    return [...mirrorFolders, ...perAccountMounts];
  }

  const winningDefault = hklm.defaultMounts.length > 0 ? hklm.defaultMounts : hkcu.defaultMounts;
  return [...mirrorFolders, ...winningDefault];
}

function parseBoxPreferences(
  output: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  reportUnread?: () => void,
): CandidateRoot[] {
  const roots: CandidateRoot[] = [];
  for (const { name, value } of registryValues(output, env, reportUnread)) {
    if (name === "sync_directory_path") {
      roots.push({ service: "Box", rawPath: value });
    } else if (name === "customboxlocation") {
      // Box Drive always creates a `Box` subfolder inside CustomBoxLocation.
      const trimmed = value.replace(/[\\/]+$/u, "");
      if (trimmed) roots.push({ service: "Box", rawPath: win32.join(trimmed, "Box") });
    }
  }
  return roots;
}

function envValue(env: CloudSyncFolderProbe["env"], name: string) {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lower && value !== undefined) return value;
  }
  return undefined;
}

async function readBoxSyncRootFile(
  probe: CloudSyncFolderProbe,
  reportUnread?: () => void,
): Promise<CandidateRoot[]> {
  const localAppData = envValue(probe.env, "LOCALAPPDATA");
  if (!localAppData) {
    reportUnread?.();
    return [];
  }
  try {
    const raw = await probe.readFile(
      win32.join(localAppData, "Box", "Box", "data", "shell", "sync_root_folder.txt"),
    );
    const trimmed = raw.trim();
    if (!trimmed) reportUnread?.();
    return trimmed ? [{ service: "Box", rawPath: trimmed }] : [];
  } catch (error) {
    if (!isMissing(error)) reportUnread?.();
    return [];
  }
}

async function readDropboxInfoRoots(
  probe: CloudSyncFolderProbe,
  reportUnread?: () => void,
): Promise<CandidateRoot[]> {
  const dirs = new Set<string>();
  for (const name of ["LOCALAPPDATA", "APPDATA"]) {
    const dir = envValue(probe.env, name);
    if (dir) dirs.add(dir);
    else reportUnread?.();
  }
  const roots: CandidateRoot[] = [];
  await Promise.all(
    [...dirs].map(async (baseDir) => {
      try {
        const raw = await probe.readFile(win32.join(baseDir, "Dropbox", "info.json"));
        const parsed = JSON.parse(raw) as Record<
          string,
          { path?: unknown; root_path?: unknown } | undefined
        >;
        for (const account of [parsed.personal, parsed.business]) {
          if (typeof account?.path === "string" && account.path.trim()) {
            roots.push({ service: "Dropbox", rawPath: account.path.trim() });
          } else if (account) reportUnread?.();
          // A team's shared folders sit beside the person's own, under this one.
          if (typeof account?.root_path === "string" && account.root_path.trim())
            roots.push({ service: "Dropbox", rawPath: account.root_path.trim() });
        }
      } catch (error) {
        // Absent or unreadable Dropbox info.json means no classic Dropbox root there.
        if (!isMissing(error)) reportUnread?.();
      }
    }),
  );
  return roots;
}

async function readGoogleDriveSqlite(
  probe: CloudSyncFolderProbe,
  reportUnread?: ReportUnread,
): Promise<GoogleDriveSqliteRoots> {
  const empty: GoogleDriveSqliteRoots = { mirroredRoots: [], mountPoints: [] };
  const localAppData = envValue(probe.env, "LOCALAPPDATA");
  if (!localAppData) return empty;
  const dbPath = win32.join(localAppData, "Google", "DriveFS", "root_preference_sqlite.db");
  try {
    return await probe.readGoogleDriveSqlite(dbPath, reportUnread);
  } catch {
    reportUnread?.("googleDriveSqlite");
    return empty;
  }
}

function envOneDriveRoots(env: Readonly<Record<string, string | undefined>>): CandidateRoot[] {
  const roots: CandidateRoot[] = [];
  for (const name of ["OneDrive", "OneDriveConsumer", "OneDriveCommercial"]) {
    const rawPath = envValue(env, name)?.trim();
    if (rawPath) roots.push({ service: "OneDrive", rawPath });
  }
  return roots;
}

async function discoverWindowsCloudSyncRoots(
  probe: CloudSyncFolderProbe,
  reportUnread?: ReportUnread,
): Promise<CandidateRoot[]> {
  const unread = (source: string) => reportUnread && (() => reportUnread(source));
  const [registry, boxSyncRootFile, dropboxRoots, googleDriveSqlite] = await Promise.all([
    probe.readRegistry(reportUnread).catch((): CloudRegistry => {
      reportUnread?.("registry");
      return {};
    }),
    readBoxSyncRootFile(probe, unread("boxSyncRootFile")),
    readDropboxInfoRoots(probe, unread("dropboxInfo")),
    readGoogleDriveSqlite(probe, reportUnread),
  ]);

  return [
    ...envOneDriveRoots(probe.env),
    ...parseSyncRootManager(registry.hklmSyncRoots, probe.env, unread("hklmSyncRoots")),
    ...parseSyncRootManager(registry.hkcuSyncRoots, probe.env, unread("hkcuSyncRoots")),
    ...parseOneDriveAccounts(registry.oneDriveAccounts, probe.env, unread("oneDriveAccounts")),
    ...resolveGoogleDriveRoots(
      registry.googleDrivePolicy,
      registry.googleDriveHklm,
      registry.googleDriveHkcu,
      googleDriveSqlite,
      probe.env,
      unread("googleDrive"),
    ),
    ...parseBoxPreferences(registry.boxPrefs, probe.env, unread("boxPrefs")),
    ...parseBoxPreferences(registry.boxCustomLocation, probe.env, unread("boxCustomLocation")),
    ...boxSyncRootFile,
    ...dropboxRoots,
  ];
}

async function findCloudSyncFolder(
  rootPath: string,
  probe: CloudSyncFolderProbe,
  reportUnread?: ReportUnread,
): Promise<CloudSyncFolderMatch | null> {
  const rawTarget = normalizeWindowsPath(rootPath);
  // The strict check is for a folder that exists, so its own real path must answer.
  const resolvedTargetPath = reportUnread
    ? await probe.realpath(rootPath).catch(() => null)
    : await resolveExistingPath(rootPath, probe.realpath);
  const resolvedTarget = resolvedTargetPath ? normalizeWindowsPath(resolvedTargetPath) : null;
  if (!rawTarget || !resolvedTarget) reportUnread?.("folder");
  const targets = [rawTarget, resolvedTarget].filter((value): value is string => value !== null);
  if (targets.length === 0) return null;

  const candidates = await discoverWindowsCloudSyncRoots(probe, reportUnread);
  if (candidates.length === 0) return null;

  const sysDrive = systemDriveRoot(probe.env);
  let best: { service: string | null; syncRoot: string; normalizedLength: number } | null = null;

  const expandedCandidates = await Promise.all(
    candidates.map(async (candidate) => {
      const forms = new Set<string>();
      const rawNorm = normalizeWindowsPath(candidate.rawPath);
      if (rawNorm) forms.add(rawNorm);
      const real = await probe.realpath(candidate.rawPath).catch((error: unknown) => {
        // Google Drive's own virtual drive can't always name itself.
        const virtualDrive = candidate.allowDriveRoot && rawNorm && isDriveRoot(rawNorm);
        if (!isMissing(error) && !virtualDrive) reportUnread?.("syncedFolder");
        return null;
      });
      if (real) {
        const realNorm = normalizeWindowsPath(real);
        if (realNorm) forms.add(realNorm);
      }
      if (forms.size === 0) reportUnread?.("syncedFolder");
      return { candidate, forms: [...forms] };
    }),
  );

  for (const { candidate, forms } of expandedCandidates) {
    for (const root of forms) {
      // A whole drive is more likely a bad record than a synced folder, so only
      // the strict check believes one.
      if (!reportUnread && isDriveRoot(root) && (!candidate.allowDriveRoot || root === sysDrive))
        continue;
      if (!targets.some((target) => withinWindowsFolder(target, root))) continue;
      const betterLength = best === null || root.length > best.normalizedLength;
      const betterName =
        best !== null &&
        root.length === best.normalizedLength &&
        best.service === null &&
        candidate.service !== null;
      if (betterLength || betterName) {
        best = {
          service: candidate.service,
          syncRoot: candidate.rawPath,
          normalizedLength: root.length,
        };
      }
    }
  }

  return best ? { service: best.service, syncRoot: best.syncRoot } : null;
}

/**
 * Returns the cloud sync service syncing `rootPath` on Windows, or null when
 * the folder is outside known cloud-synced roots or on non-Windows platforms.
 * Never reads user files inside the folder.
 */
export async function detectCloudSyncFolder(
  rootPath: string,
  probe: CloudSyncFolderProbe = systemProbe,
): Promise<CloudSyncFolderMatch | null> {
  return probe.platform === "win32" ? findCloudSyncFolder(rootPath, probe) : null;
}

export type StrictCloudSyncCheck =
  | { kind: "clear" }
  | { kind: "synced"; match: CloudSyncFolderMatch }
  /** `sources` names what could not be read, for a log. It holds no path. */
  | { kind: "uncertain"; sources: string[] };

/**
 * detectCloudSyncFolder for a file that must stay on this computer. A provider
 * that isn't installed is clear; one dohc couldn't read is uncertain.
 */
export async function checkCloudSyncFolder(
  folder: string,
  probe: CloudSyncFolderProbe = systemProbe,
): Promise<StrictCloudSyncCheck> {
  if (probe.platform !== "win32") return { kind: "uncertain", sources: ["platform"] };
  const sources = new Set<string>();
  const match = await findCloudSyncFolder(folder, probe, (source) => sources.add(source));
  if (match) return { kind: "synced", match };
  return sources.size > 0 ? { kind: "uncertain", sources: [...sources] } : { kind: "clear" };
}

const USE_CLOUD_FOLDER = 0;

export function cloudSyncFolderConfirmationCopy(match: Pick<CloudSyncFolderMatch, "service">): {
  message: string;
  detail: string;
} {
  if (match.service) {
    return {
      message: `Use a folder inside ${match.service}?`,
      detail: `${match.service} can corrupt your workspace data when syncing across computers. Choose a local folder outside ${match.service} instead.`,
    };
  }
  return {
    message: "Use a cloud-synced folder?",
    detail:
      "Cloud sync can corrupt your workspace data across computers. Choose a local folder outside cloud sync instead.",
  };
}

/** Main's warning before a Windows user picks or creates a folder inside a cloud-synced root. */
export async function confirmCloudSyncFolder(
  deps: {
    showMessageBox(options: {
      type: "warning";
      message: string;
      detail: string;
      buttons: string[];
      defaultId: number;
      cancelId: number;
      noLink: boolean;
    }): Promise<{ response: number }>;
  },
  match: Pick<CloudSyncFolderMatch, "service">,
): Promise<boolean> {
  const copy = cloudSyncFolderConfirmationCopy(match);
  const { response } = await deps.showMessageBox({
    type: "warning",
    message: copy.message,
    detail: copy.detail,
    buttons: ["Use this folder", "Cancel"],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  });
  return response === USE_CLOUD_FOLDER;
}

async function pathVariants(folderPath: string): Promise<string[]> {
  const out = new Set<string>();
  const raw = normalizeWindowsPath(folderPath);
  if (raw) out.add(raw);
  const resolved = await resolveExistingPath(folderPath, realpath);
  if (resolved) {
    const norm = normalizeWindowsPath(resolved);
    if (norm) out.add(norm);
  }
  // Registered roots can also be POSIX paths.
  if (out.size === 0 && folderPath.trim()) {
    const posix = folderPath.trim().replace(/\/+$/u, "");
    if (posix) out.add(posix);
  }
  return [...out];
}

/**
 * True when `picked` names the same folder as any already-registered workspace
 * root, so Open folder does not re-prompt for a workspace that already exists.
 */
export async function matchesRegisteredWorkspaceRoot(
  picked: string,
  registeredRoots: readonly string[],
): Promise<boolean> {
  if (registeredRoots.length === 0) return false;
  const pickedSet = new Set(await pathVariants(picked));
  if (pickedSet.size === 0) return false;
  for (const root of registeredRoots) {
    const variants = await pathVariants(root);
    if (variants.some((variant) => pickedSet.has(variant))) return true;
  }
  return false;
}

/**
 * Persists cloud-synced roots the user explicitly confirmed on this computer,
 * so opening or creating a workspace inside that root does not fire a
 * duplicate post-open toast even if the app quits before the check finishes.
 */
export function createCloudSyncConfirmationTracker(options: { filePath: () => string }) {
  const confirmed = new Set<string>();
  let loadedPath: string | null = null;
  let loadPromise: Promise<void> | null = null;
  let writeQueue: Promise<void> = Promise.resolve();

  function ensureLoaded(): Promise<void> {
    const file = options.filePath();
    if (loadedPath === file && loadPromise) return loadPromise;
    loadedPath = file;
    loadPromise = (async () => {
      try {
        const raw = await readFile(file, "utf8");
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          for (const entry of parsed) {
            if (typeof entry === "string" && entry) confirmed.add(entry);
          }
        }
      } catch {
        // Missing or unreadable confirmation state starts empty.
      }
    })();
    return loadPromise;
  }

  function enqueuePersist(): Promise<void> {
    const file = options.filePath();
    const run = async () => {
      try {
        await mkdir(dirname(file), { recursive: true });
        await atomicWriteFile(file, `${JSON.stringify([...confirmed].sort())}\n`);
      } catch {
        // Ignore write failures; in-memory tracking still holds for this session.
      }
    };
    writeQueue = writeQueue.then(run, run);
    return writeQueue;
  }

  return {
    async confirm(folderPath: string): Promise<void> {
      await ensureLoaded();
      let added = false;
      for (const variant of await pathVariants(folderPath)) {
        if (!confirmed.has(variant)) {
          confirmed.add(variant);
          added = true;
        }
      }
      if (added) await enqueuePersist();
    },
    async isConfirmed(folderPath: string): Promise<boolean> {
      await ensureLoaded();
      if (confirmed.size === 0) return false;
      const targets = await pathVariants(folderPath);
      for (const target of targets) {
        for (const root of confirmed) {
          if (withinWindowsFolder(target, root) || target.startsWith(`${root}/`)) return true;
        }
      }
      return false;
    },
  };
}
