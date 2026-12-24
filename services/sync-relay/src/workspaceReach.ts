import { isWorkspaceGroup } from "@dohc/security-contract/chat-wire-ids";
import type { ChatShareAccess } from "@dohc/security-contract/share-grant";
import type { ShareAccess } from "@dohc/security-contract/share-selector";
import type { SqliteDb } from "./storage/types";

// What the owner, or the owner's personal agent, reaches through their own
// workspace: every tracked path on main, current and future, and every
// ordinary Group, all at one level. The engine path floor still applies, so
// secret and engine paths stay out. Only the relay builds one, for the owner's
// own account, never from a stored row or a request.

export interface StoredWorkspaceShareSelector {
  kind: "workspace";
}

export interface WorkspaceReach {
  /** Edit for the owner. A personal agent's is the level its owner chose for it. */
  level: ShareAccess;
  levelAt(path: string): ShareAccess;
  folderLevel(folder: string): ShareAccess;
  groupLevel(channelWireId: string): ShareAccess;
  /** Whether a current Main file is at or below this path. */
  pathExists(path: string): boolean;
  /** Whether Main ever placed this object at a path. */
  objectVisible(objectId: string): boolean;
  /** The object's path on Main, or its last one when it was deleted. */
  objectPath(objectId: string): string | null;
}

export interface WorkspaceShareSelector extends StoredWorkspaceShareSelector {
  reach: WorkspaceReach;
}

/** Build inside the caller's read or committing transaction. */
export function workspaceReach(
  db: SqliteDb,
  workspaceId: string,
  level: ShareAccess = "edit",
): WorkspaceReach {
  const objects = new Map<string, string | null>();
  const objectPath = (id: string) => {
    if (objects.has(id)) return objects.get(id)!;
    const last = db
      .prepare(`SELECT COALESCE(
        (SELECT path FROM sync_relay_object_paths WHERE workspace_id = ?1 AND object_id = ?2),
        (SELECT path FROM sync_relay_object_moments WHERE workspace_id = ?1 AND version_id = 'main'
          AND object_id = ?2 AND path IS NOT NULL ORDER BY relay_seq DESC LIMIT 1)) AS path`)
      .get(workspaceId, id)?.path;
    const path = typeof last === "string" ? last : null;
    objects.set(id, path);
    return path;
  };
  return {
    level,
    levelAt: () => level,
    folderLevel: () => level,
    groupLevel: () => level,
    pathExists: (path) =>
      db
        .prepare(`SELECT 1 FROM sync_relay_current_files
        WHERE workspace_id = ? AND version_id = 'main' AND path = ?
        UNION ALL SELECT 1 FROM sync_relay_current_files
        WHERE workspace_id = ? AND version_id = 'main' AND path >= ? AND path < ? LIMIT 1`)
        .get(workspaceId, path, workspaceId, `${path}/`, `${path}0`) !== undefined,
    objectVisible: (id) => objectPath(id) !== null,
    objectPath,
  };
}

/** The file side: a scope only the relay builds, never stored or sent. */
export function workspaceFileReach(selector: WorkspaceShareSelector) {
  return {
    paths: [] as string[],
    versionId: null,
    wholeWorkspace: true as const,
    reach: selector.reach,
    levelAt: selector.reach.levelAt,
  };
}

/** Whether the workspace share reaches this channel's messages: an ordinary Group. */
export function workspaceGroupReachable(
  channelWireId: unknown,
  chat: { channelKind(channelWireId: string): string | null | undefined } | undefined,
): channelWireId is string {
  return (
    typeof channelWireId === "string" &&
    isWorkspaceGroup(channelWireId, chat?.channelKind(channelWireId))
  );
}

/** View reads a Group. Comment and Edit read and post. */
export function workspaceChatAccess(selector: WorkspaceShareSelector): ChatShareAccess {
  return selector.reach.level === "view" ? "read-only" : "read-write";
}

/** The chat side for one Group, or null when the workspace share does not reach it. */
export function workspaceGroupReach(
  selector: WorkspaceShareSelector,
  channelWireId: unknown,
  chat: { channelKind(channelWireId: string): string | null | undefined } | undefined,
): { kind: "chat"; channelWireId: string; access: ChatShareAccess } | null {
  return workspaceGroupReachable(channelWireId, chat)
    ? { kind: "chat", channelWireId, access: workspaceChatAccess(selector) }
    : null;
}
