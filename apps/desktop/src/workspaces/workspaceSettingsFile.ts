import { writeFile } from "node:fs/promises";
import { atomicReplaceFile } from "../atomicReplaceFile";
import { join } from "node:path";
import { decodeWorkspaceSettings } from "@dohc/workspace-contracts/workspace-settings";
import {
  isSettingsObject,
  overlaySettings,
  readSettingsLeniently,
  settingKinds,
} from "../settings/settingsFile";
import {
  DEFAULT_WORKSPACE_SETTINGS,
  mergeWorkspaceSettings,
  WorkspaceSettings,
  type WorkspaceSettingsPatch,
  type WorkspaceSettingsResult,
} from "./workspaceSettings";
import { runInKeyedLane } from "../keyedLane";
import { readOwnedFile, type OwnedFileRead } from "@dohc/workspace-core/owned-file";
import {
  LOCAL_FOLDER_WORDS,
  localStateDir,
  LocalStateFolderError,
  LocalStateUnavailableError,
  readOwnedLocalState,
  type LocalStateWorkspace,
} from "./workspaceLocalState";
import { resolveWorkspaceMetadataDir } from "./workspaceMetadata";

// Each computer keeps its own settings for a workspace, in `.dohc/local`.
export const WORKSPACE_SETTINGS_FILE = "settings.local.json";
export const MAX_WORKSPACE_SETTINGS_FILE_BYTES = 256 * 1024;

// The contract schema decides both what is valid and which keys exist.
const workspaceSettingKinds = settingKinds(WorkspaceSettings, DEFAULT_WORKSPACE_SETTINGS);

function decodedOrNull(candidate: unknown): WorkspaceSettings | null {
  try {
    return decodeWorkspaceSettings(candidate);
  } catch {
    return null;
  }
}

// The file as dohc found it, and what it means. A save writes onto `raw`, so
// keys dohc does not use stay in the file.
interface WorkspaceSettingsOnDisk {
  raw: Record<string, unknown> | null;
  result: WorkspaceSettingsResult;
  folderRefusal?: string;
}

// An unknown key, or a value dohc cannot use, turns off only that key.
function settingsFromObject(raw: Record<string, unknown>): WorkspaceSettingsResult {
  const { settings, ignored } = readSettingsLeniently({
    raw,
    defaults: DEFAULT_WORKSPACE_SETTINGS,
    kind: workspaceSettingKinds,
    parse: decodedOrNull,
  });
  return { settings, source: "stored", ...(ignored.length > 0 ? { ignored } : {}) };
}

// A settings file that EXISTS but cannot be read runs on defaults and carries
// a warning Settings shows, so the user knows their choices are not in
// effect. An ABSENT file is the ordinary new-workspace case and warns nothing.
function unreadableSettings(reason: string, path: string): WorkspaceSettingsResult {
  return {
    settings: DEFAULT_WORKSPACE_SETTINGS,
    source: "recovered",
    warning: `${reason} dohc is using default settings. Fix ${path}.`,
  };
}

/** Where the settings file is, to show and to open. Never creates `.dohc/local`. */
export async function workspaceSettingsPath(rootPath: string): Promise<string> {
  return join(await resolveWorkspaceMetadataDir(rootPath), "local", WORKSPACE_SETTINGS_FILE);
}

export async function readWorkspaceSettingsFile(
  workspace: LocalStateWorkspace,
): Promise<WorkspaceSettingsResult> {
  return (await loadWorkspaceSettings(workspace)).result;
}

const NO_SETTINGS_FILE: WorkspaceSettingsOnDisk = {
  raw: null,
  result: { settings: DEFAULT_WORKSPACE_SETTINGS, source: "default" },
};

function unusableFolder({ shown, problem }: LocalStateFolderError): WorkspaceSettingsOnDisk {
  const [fact, fix] = LOCAL_FOLDER_WORDS[problem];
  return {
    raw: null,
    result: {
      settings: DEFAULT_WORKSPACE_SETTINGS,
      source: "recovered",
      warning: `This workspace's ${shown} ${fact}, so dohc is using default settings. ${fix}`,
    },
    folderRefusal: `dohc did not save workspace settings because this workspace's ${shown} ${fact}. ${fix}`,
  };
}

async function loadWorkspaceSettings(
  workspace: LocalStateWorkspace,
): Promise<WorkspaceSettingsOnDisk> {
  // Reads then agree with saves, which refuse the same folders.
  try {
    return await readOwnedLocalState(workspace.rootPath, settingsIn);
  } catch (error) {
    if (error instanceof LocalStateFolderError) return unusableFolder(error);
    const refused = (error as Error).message;
    return {
      raw: null,
      result: {
        settings: DEFAULT_WORKSPACE_SETTINGS,
        source: "recovered",
        warning: `dohc is using default settings. ${refused}`,
        ...(error instanceof LocalStateUnavailableError && error.refusal === "not-opened"
          ? { notOpened: true }
          : {}),
      },
      folderRefusal: `dohc did not save workspace settings. ${refused}`,
    };
  }
}

// These settings change what dohc does, such as whether a link opens without
// asking, so dohc uses only a file this user owns and alone can change, read
// through one handle. On a Mac and Linux the read does not wait for the engine
// to prepare the folder, so the saved settings apply as the window opens. On
// Windows it waits for an open under way.
async function settingsIn(folder: string | null): Promise<WorkspaceSettingsOnDisk> {
  if (folder === null) return NO_SETTINGS_FILE;
  const path = join(folder, WORKSPACE_SETTINGS_FILE);
  const read = await readOwnedFile(path, MAX_WORKSPACE_SETTINGS_FILE_BYTES).catch(() => null);
  if (read?.status === "missing") return NO_SETTINGS_FILE;
  const refusedFile = read === null || read.status === "read" ? null : FILE_REFUSALS[read.status];
  if (refusedFile) return { raw: null, result: unreadableSettings(refusedFile, path) };
  if (read?.status === "read") {
    try {
      const raw: unknown = JSON.parse(read.content.replace(/^\uFEFF/u, ""));
      // Another version is a format this build cannot read, not one bad key.
      if (
        isSettingsObject(raw) &&
        (raw.version === undefined || raw.version === DEFAULT_WORKSPACE_SETTINGS.version)
      ) {
        return { raw, result: settingsFromObject(raw) };
      }
    } catch {
      // Not JSON: unreadable, as below.
    }
  }
  return {
    raw: null,
    result: unreadableSettings("Workspace settings could not be read.", path),
  };
}

const FILE_REFUSALS: Record<Exclude<OwnedFileRead["status"], "read" | "missing">, string> = {
  "not-file": "Workspace settings are not a file dohc can read.",
  "other-owner": "Another user made the workspace settings file.",
  "writable-by-others": "Other users can change the workspace settings file.",
  linked: "The workspace settings file has a second name elsewhere.",
  "too-large": "Workspace settings are too large to read.",
};

// Serialize read-modify-write so a later patch sees every earlier change.
const settingsWriteQueues = new Map<string, Promise<void>>();

export function saveWorkspaceSettingsFile(
  workspace: LocalStateWorkspace,
  patch: WorkspaceSettingsPatch,
): Promise<WorkspaceSettingsResult> {
  return runInKeyedLane(settingsWriteQueues, workspace.rootPath, () =>
    applyWorkspaceSettingsPatch(workspace, patch),
  );
}

async function applyWorkspaceSettingsPatch(
  workspace: LocalStateWorkspace,
  patch: WorkspaceSettingsPatch,
): Promise<WorkspaceSettingsResult> {
  const current = await loadWorkspaceSettings(workspace);
  if (current.result.source === "recovered") {
    return {
      ...current.result,
      refusal:
        current.folderRefusal ??
        `dohc did not save workspace settings. dohc cannot read ${await workspaceSettingsPath(workspace.rootPath)}. Fix that file.`,
    };
  }
  const settings = mergeWorkspaceSettings(current.result.settings, patch);
  const content = current.raw
    ? overlaySettings(current.raw, current.result.settings, settings)
    : settings;
  await writeSettingsContent(workspace, content);
  return settingsFromObject(content);
}

async function writeSettingsContent(
  workspace: LocalStateWorkspace,
  content: Record<string, unknown>,
): Promise<void> {
  let folder: string;
  try {
    folder = await localStateDir(workspace);
  } catch (error) {
    if (error instanceof LocalStateUnavailableError) {
      throw error.forAction("save this workspace's settings", "this computer's settings");
    }
    throw error;
  }
  const path = join(folder, WORKSPACE_SETTINGS_FILE);
  await atomicReplaceFile(path, async (tmp) => {
    // 0600 whatever the umask: the reader refuses a file others can write.
    await writeFile(tmp, `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600 });
  });
}
