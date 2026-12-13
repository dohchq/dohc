import type { SyncStatusResult, WorkspaceSummary } from "../../desktop/src/ipc/bridgeContract";
import {
  CHATS_TAB_PATH,
  GRAPH_TAB_PATH,
  siteTabPath,
  transactionalCollectionTabPath,
} from "../../desktop/src/renderer/workbench/workbenchState";
import { DEMO_APPS, type DemoApp } from "./demoApps";
import { DEMO_COLLECTIONS, GUESTS, type DemoCollection } from "./demoCollection";
import { DEMO_AUTOMATION_FILES, DEMO_WORKSPACE_NAME } from "./demoWorkspace";

export const WORKSPACE_ID = "marketing-demo";

export const DEMO_WORKSPACE: WorkspaceSummary = {
  workspaceId: WORKSPACE_ID,
  rootPath: DEMO_WORKSPACE_NAME,
  kind: "personal",
  mode: "local-first",
};

// The demo keeps every edit in this browser and has no sync to report.
export const DEMO_SYNC_STATUS: SyncStatusResult = {
  state: "synced",
  pendingChangeCount: 0,
  lastSyncedAtMs: null,
  historyRecordingUnavailable: false,
  historyShareView: false,
  liveSessionsGeneration: 0,
};

export const appTab = (app: DemoApp) => siteTabPath(app.root);
export const collectionTab = (collection: DemoCollection) =>
  transactionalCollectionTabPath(collection.path, collection.tableId);

export const JOB_PLANNER = { tab: appTab(DEMO_APPS[0]!), name: DEMO_APPS[0]!.title };
export const JOB_GUESTS = { tab: collectionTab(GUESTS), name: GUESTS.description.name };

export const TRIP_STOPS = [
  { path: JOB_PLANNER.tab, hint: "Mark a deposit paid", icon: "folder" },
  { path: JOB_GUESTS.tab, hint: "Check the Paid column", icon: "data" },
  { path: appTab(DEMO_APPS[1]!), hint: "Split an expense", icon: "ramen" },
] as const;

export const TAB_LABELS: ReadonlyMap<string, string> = new Map([
  ...DEMO_APPS.map((app) => [appTab(app), app.title] as const),
  ...DEMO_COLLECTIONS.map(
    (collection) => [collectionTab(collection), collection.description.name] as const,
  ),
  [GRAPH_TAB_PATH, "Graph"],
  [CHATS_TAB_PATH, "Chats"],
]);

export const TAB_ICONS: ReadonlyMap<string, string> = new Map(
  DEMO_APPS.flatMap((app) => (app.icon ? [[appTab(app), app.icon] as const] : [])),
);

// Files the visitor reads but does not edit, with their text. A Collection's
// dataset.json opens as the Collection.
export const FIXED_FILES: ReadonlyMap<string, string> = new Map([
  ...DEMO_APPS.flatMap((app) => Object.entries(app.files)),
  ...DEMO_COLLECTIONS.map((collection) => [collection.path, ""] as const),
  ...DEMO_AUTOMATION_FILES.map((file) => [file.path, file.text] as const),
]);

export const FIXED_PATHS = [...FIXED_FILES.keys()];

// The demo has no editing pipeline, so no tab ever holds a set-aside draft.
export const NO_PATHS: ReadonlySet<string> = new Set();

export function filename(path: string): string {
  return path.split("/").pop() ?? path;
}

export function filenameStem(path: string): string {
  return filename(path).replace(/\.md$/i, "");
}
