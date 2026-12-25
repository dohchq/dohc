import type { EngineStoreRefusal } from "@dohc/workspace-engine-client";

// Pure runtime constants and helpers shared by the desktop renderer and site
// demo without loading the Zod IPC schemas in bridgeContract.ts.

export const WRITE_ASSET_MAX_BYTES = 20 * 1024 * 1024;
// The most files one check may name.
export const MAX_FILE_TOKENS = 256;
/** The kind of a notice that an app waits for a person. Only its own workspace shows it. */
export const APP_WAITS_KIND = "app-waits";
export const ISLAND_APP_ROOT = "workshop-island";
export const ENGINE_STORE_BACKUP_DIR = ".dohc/engine/pre-v2-backup";
export const ENGINE_STORE_UPDATE_NEXT_STEP = "Update dohc to continue. Your files are unchanged.";

// `chatChanged` with an empty path list means only what chat views show changed: a message, a run or the sync status.
export function activityAffectsFiles(event: { chatChanged?: true; paths?: readonly string[] }) {
  return !(event.chatChanged && event.paths?.length === 0);
}

export function engineStoreRefusalSentence(cause: EngineStoreRefusal): string {
  switch (cause) {
    case "unsupported-fingerprint":
      return "This workspace's data store is not in the format this version of dohc uses.";
    case "foreign-database":
      return "dohc cannot read this workspace's data store.";
    case "state-corrupt":
      return "This workspace's data store is damaged.";
    case "migration-failed":
      return "dohc could not update this workspace's data store to this version.";
    case "migrated-by-newer-build":
      return "A newer version of dohc updated this workspace's data store.";
  }
}

// What the refusal needs. A store from another format, a file that is not a
// dohc database, or a damaged one, is rebuilt from the workspace files. A store this build
// could not migrate, or one a newer build migrated, is intact and waits for a
// build that can open it.
export function engineStoreRefusalRecovery(cause: EngineStoreRefusal): "rebuild" | "update" {
  switch (cause) {
    case "unsupported-fingerprint":
    case "foreign-database":
    case "state-corrupt":
      return "rebuild";
    case "migration-failed":
    case "migrated-by-newer-build":
      return "update";
  }
}

// The sentence and its next step, for surfaces that show no control.
export function engineStoreRefusalCopy(cause: EngineStoreRefusal): string {
  const next =
    engineStoreRefusalRecovery(cause) === "rebuild"
      ? "Open Notices and choose Rebuild to review recovery options."
      : ENGINE_STORE_UPDATE_NEXT_STEP;
  return `${engineStoreRefusalSentence(cause)} ${next}`;
}
