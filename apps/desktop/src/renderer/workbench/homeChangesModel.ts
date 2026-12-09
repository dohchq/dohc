import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
import {
  effectiveSeenAt,
  lastSeenAppKey,
  lastSeenCollectionKey,
  lastSeenDatasetKey,
  lastSeenFileKey,
  type WorkspaceLastSeenCursor,
} from "@dohc/workspace-contracts/last-seen";
import type {
  EngineMomentRecord,
  ListHistoryPayload,
  ListHistoryResult,
  TimelineEntry,
  WorkspaceFileEntry,
} from "../../ipc/bridgeContract";
import { basenameOf, dirnameOf } from "../path";
import { engineMomentAuthorName, engineOriginLabel } from "./EngineHistory";
import type { DataCollection } from "./explorerHomeModel";
import {
  collectionTabPath,
  parseTab,
  siteTabPath,
  transactionalCollectionTabPath,
} from "./workbenchState";

export const MAX_HOME_CHANGES_SHOWN = 8;
export const MAX_HOME_HISTORY_PAGES = 4;
export const HOME_HISTORY_PAGE_LIMIT = 50;

export type HomeChangeOpenTarget =
  | { kind: "tab"; tabPath: string }
  | { kind: "moment"; momentId: string; path: string }
  | { kind: "history" };

export interface HomeChangedItem {
  key: string;
  kind: "file" | "app" | "collection";
  title: string;
  subtitle?: string;
  authorLabel: string;
  recordedAtMs: number;
  openTarget: HomeChangeOpenTarget;
  fileKind?: WorkspaceFileEntry["kind"];
  icon?: string;
  deleted?: boolean;
  changeCount: number;
}

export interface HomeChangesFeed {
  items: HomeChangedItem[];
  moreCount: number;
  hasMoreUnknown: boolean;
  newestUnseenAtMs: number;
}

export interface HomeAppLookup {
  root: string;
  title: string;
  icon?: string | undefined;
}

export function tabPathToLastSeenKey(
  tabPath: string | null | undefined,
  options: {
    dataCollections: readonly Pick<DataCollection, "datasetId" | "datasetPath" | "tableId">[];
  },
): string | null {
  if (!tabPath) return null;
  const parsed = parseTab(tabPath);
  if (parsed.kind === "file") return lastSeenFileKey(tabPath);
  if (parsed.kind === "site" && parsed.siteRoot) return lastSeenAppKey(parsed.siteRoot);
  if (parsed.kind === "collection" && parsed.collectionPath) {
    return lastSeenCollectionKey(parsed.collectionPath);
  }
  if (parsed.kind === "transactionalCollection" && parsed.datasetPath && parsed.tableId) {
    const matched = options.dataCollections.find(
      (c) => c.datasetPath === parsed.datasetPath && c.tableId === parsed.tableId,
    );
    return matched ? lastSeenDatasetKey(matched.datasetId) : null;
  }
  return null;
}

export function isOwnFileMoment(
  moment: EngineMomentRecord,
  currentUserId?: string | null,
): boolean {
  if (
    moment.agentAuthorName !== undefined ||
    moment.automationAuthor !== undefined ||
    moment.linkAuthor !== undefined ||
    moment.publicAuthor !== undefined
  ) {
    return false;
  }
  if (moment.authors && moment.authors.length > 0) {
    return moment.authors.every((author, index) => {
      const presentation = moment.authorPresentations?.[index];
      if (author.kind === "human") {
        if (presentation?.self === true) return true;
        if (currentUserId && author.humanId === currentUserId) return true;
        return moment.authors!.length === 1 && moment.personAuthorName !== undefined;
      }
      if (author.kind === "named") {
        if (presentation?.self === true) return true;
        return Boolean(currentUserId && author.userId === currentUserId);
      }
      return false;
    });
  }
  return moment.personAuthorName !== undefined && moment.namedAuthor === undefined;
}

type CollectionEntry = Extract<TimelineEntry, { kind: "collection" }>;

export function isOwnCollectionChange(
  entry: CollectionEntry,
  options: { currentUserId?: string | null; receivedShare?: boolean },
): boolean {
  const { change } = entry;
  if (change.automation !== undefined || change.approvalAgent) return false;
  if (change.actor) {
    if (change.actor.kind === "agent" || change.actor.kind === "link") return false;
    if (change.actor.kind === "owner") return !options.receivedShare && !change.actor.agentId;
    if (change.actor.kind === "named") {
      return Boolean(options.currentUserId && change.actor.userId === options.currentUserId);
    }
  }
  if (change.by) {
    if (change.by.kind === "agent" || change.by.kind === "link") return false;
    return change.by.kind === "person" && change.by.name === "You";
  }
  return false;
}

function collectionAuthorLabel(entry: CollectionEntry): string {
  const { change } = entry;
  if (change.approvalAgent) return change.approvalAgent.label ?? "Agent";
  if (change.automation) {
    return (
      change.automation.name ??
      change.automation.automationId.slice(change.automation.automationId.lastIndexOf("#") + 1)
    );
  }
  if (change.by) return change.by.name;
  if (change.actor?.kind === "agent") return "Agent";
  if (change.actor?.kind === "link") return "Link holder";
  return "Updated";
}

function findContainingApp(path: string, apps: readonly HomeAppLookup[]): HomeAppLookup | null {
  let matched: HomeAppLookup | null = null;
  for (const app of apps) {
    if (path === app.root || path.startsWith(`${app.root}/`)) {
      if (matched === null || app.root.length > matched.root.length) matched = app;
    }
  }
  return matched;
}

function collectionFolderForMetaFile(
  path: string,
  collectionFolders: ReadonlySet<string>,
): string | null {
  const base = basenameOf(path);
  if (base !== "collection.yaml" && base !== "automations.yaml") return null;
  const folder = dirnameOf(path);
  return folder && collectionFolders.has(folder) ? folder : null;
}

function entryTimestamp(entry: TimelineEntry): number | null {
  if (entry.kind === "file") return entry.moment.recordedAtMs;
  if (entry.kind === "collection") return entry.change.recordedAtMs ?? entry.sortAtMs;
  return entry.version.createdAtMs;
}

export async function readHomeHistoryEntries(input: {
  workspaceId: string;
  workspaceSeenAtMs: number;
  receivedShare?: boolean;
  listHistory: (payload: ListHistoryPayload) => Promise<ListHistoryResult>;
  signal?: AbortSignal;
}): Promise<{ entries: TimelineEntry[]; truncatedByPageLimit: boolean }> {
  const collected: TimelineEntry[] = [];
  let cursor: ListHistoryPayload["cursor"] = undefined;
  let truncatedByPageLimit = false;

  for (let pageIndex = 0; pageIndex < MAX_HOME_HISTORY_PAGES; pageIndex += 1) {
    if (input.signal?.aborted) break;
    const result = await input.listHistory({
      workspaceId: input.workspaceId,
      limit: HOME_HISTORY_PAGE_LIMIT,
      ...(cursor ? { cursor } : {}),
    });
    if (result.status !== "ready") break;
    const entries = input.receivedShare
      ? result.entries.filter((entry) => entry.kind === "file")
      : result.entries;
    collected.push(...entries);

    let reachedFloor = false;
    for (let i = result.entries.length - 1; i >= 0; i -= 1) {
      const ts = entryTimestamp(result.entries[i]!);
      if (ts !== null) {
        if (ts <= input.workspaceSeenAtMs) reachedFloor = true;
        break;
      }
    }
    if (reachedFloor || result.nextCursor === null) break;
    if (pageIndex === MAX_HOME_HISTORY_PAGES - 1) {
      truncatedByPageLimit = true;
      break;
    }
    cursor = result.nextCursor;
  }

  return { entries: collected, truncatedByPageLimit };
}

export function deriveHomeChanges(input: {
  entries: readonly TimelineEntry[];
  cursor: WorkspaceLastSeenCursor | null;
  apps: readonly HomeAppLookup[];
  collectionFolders: ReadonlySet<string>;
  folderIcons?: ReadonlyMap<string, string>;
  dataCollections: readonly DataCollection[];
  files: readonly { path: string; kind?: WorkspaceFileEntry["kind"]; icon?: string | undefined }[];
  currentUserId?: string | null;
  receivedShare?: boolean;
  truncatedByPageLimit?: boolean;
}): HomeChangesFeed {
  if (input.cursor === null) {
    return { items: [], moreCount: 0, hasMoreUnknown: false, newestUnseenAtMs: 0 };
  }
  const cursor = input.cursor;
  const liveFiles = new Map(input.files.map((file) => [file.path, file] as const));
  const dataById = new Map(input.dataCollections.map((c) => [c.datasetId, c] as const));

  type Acc = HomeChangedItem & { appFiles?: Set<string> };
  const byKey = new Map<string, Acc>();
  let newestUnseenAtMs = 0;

  for (const entry of input.entries) {
    if (entry.kind === "version") continue;
    if (input.receivedShare && entry.kind !== "file") continue;

    if (entry.kind === "file") {
      const { moment } = entry;
      if (isOwnFileMoment(moment, input.currentUserId)) continue;
      const app = findContainingApp(moment.path, input.apps);
      const collectionFolder = app
        ? null
        : collectionFolderForMetaFile(moment.path, input.collectionFolders);
      const key = app
        ? lastSeenAppKey(app.root)
        : collectionFolder
          ? lastSeenCollectionKey(collectionFolder)
          : lastSeenFileKey(moment.path);
      if (moment.recordedAtMs <= effectiveSeenAt(cursor, key)) continue;
      if (moment.recordedAtMs > newestUnseenAtMs) newestUnseenAtMs = moment.recordedAtMs;

      const authorLabel = engineMomentAuthorName(moment) ?? engineOriginLabel(moment.origin);
      const existing = byKey.get(key);
      if (existing) {
        existing.changeCount += 1;
        if (existing.appFiles) {
          existing.appFiles.add(moment.path);
          existing.subtitle =
            existing.appFiles.size > 1
              ? `${existing.appFiles.size} files`
              : basenameOf([...existing.appFiles][0]!);
        }
        if (moment.recordedAtMs > existing.recordedAtMs) {
          existing.recordedAtMs = moment.recordedAtMs;
          existing.authorLabel = authorLabel;
        }
        continue;
      }

      if (app) {
        const appFiles = new Set([moment.path]);
        byKey.set(key, {
          key,
          kind: "app",
          title: app.title,
          subtitle: basenameOf(moment.path),
          authorLabel,
          recordedAtMs: moment.recordedAtMs,
          openTarget: { kind: "tab", tabPath: siteTabPath(app.root) },
          icon: app.icon,
          changeCount: 1,
          appFiles,
        });
      } else if (collectionFolder) {
        byKey.set(key, {
          key,
          kind: "collection",
          title: basenameOf(collectionFolder),
          authorLabel,
          recordedAtMs: moment.recordedAtMs,
          openTarget: { kind: "tab", tabPath: collectionTabPath(collectionFolder) },
          icon: input.folderIcons?.get(collectionFolder),
          changeCount: 1,
        });
      } else {
        const listed = liveFiles.get(moment.path);
        const deleted = moment.operation === "delete" && !listed;
        const folder = dirnameOf(moment.path);
        byKey.set(key, {
          key,
          kind: "file",
          title: fileDisplayName(moment.path),
          ...(folder ? { subtitle: folder } : {}),
          authorLabel,
          recordedAtMs: moment.recordedAtMs,
          openTarget: deleted
            ? { kind: "moment", momentId: moment.id, path: moment.path }
            : { kind: "tab", tabPath: moment.path },
          fileKind: listed?.kind,
          icon: listed?.icon,
          ...(deleted ? { deleted: true } : {}),
          changeCount: 1,
        });
      }
      continue;
    }

    // Transactional Collection change.
    const atMs = entry.change.recordedAtMs ?? entry.sortAtMs;
    if (atMs === null) continue;
    if (
      isOwnCollectionChange(entry, {
        currentUserId: input.currentUserId,
        receivedShare: input.receivedShare,
      })
    ) {
      continue;
    }
    const key = lastSeenDatasetKey(entry.datasetId);
    if (atMs <= effectiveSeenAt(cursor, key)) continue;
    if (atMs > newestUnseenAtMs) newestUnseenAtMs = atMs;

    const matched = dataById.get(entry.datasetId);
    const authorLabel = collectionAuthorLabel(entry);
    const existing = byKey.get(key);
    if (existing) {
      existing.changeCount += 1;
      if (atMs > existing.recordedAtMs) {
        existing.recordedAtMs = atMs;
        existing.authorLabel = authorLabel;
      }
      continue;
    }
    byKey.set(key, {
      key,
      kind: "collection",
      title: matched?.name ?? entry.name,
      authorLabel,
      recordedAtMs: atMs,
      openTarget:
        matched && !matched.archived && matched.datasetPath !== null
          ? {
              kind: "tab",
              tabPath: transactionalCollectionTabPath(matched.datasetPath, matched.tableId),
            }
          : { kind: "history" },
      icon: matched?.icon,
      changeCount: 1,
    });
  }

  const sorted: HomeChangedItem[] = [...byKey.values()]
    .map(({ appFiles: _, ...item }) => item)
    .sort(
      (left, right) => right.recordedAtMs - left.recordedAtMs || left.key.localeCompare(right.key),
    );

  const items = sorted.slice(0, MAX_HOME_CHANGES_SHOWN);
  const moreCount = Math.max(0, sorted.length - items.length);
  return {
    items,
    moreCount,
    hasMoreUnknown: Boolean(input.truncatedByPageLimit),
    newestUnseenAtMs,
  };
}
