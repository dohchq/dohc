import { normalizeShareLabel, type ShareLabels } from "@dohc/security-contract/share-labels";
import { isCanvasFolder } from "../canvasFolder";

// Keep only the folder and title for each Room during this refresh.
export function createRoomCanvasNameLookup(
  list: () => Promise<{
    canvases: Array<{ folder: string; layout: { roomId: string | null; title: string } }>;
    unreadable: string[];
  }>,
  readTitle?: (folder: string, wireId: string) => Promise<string | null>,
) {
  type Room = { folder: string; title: string };
  let rooms: Map<string, Room> | undefined;
  return async (wireId: string, recheck = false) => {
    const room = rooms?.get(wireId);
    if (rooms && !recheck) return room?.title ?? null;
    // A cached title can rule out a write. Before publishing it, confirm the
    // source. Rescan on a miss or change to catch new Rooms and moved bindings.
    if (room && readTitle && (await readTitle(room.folder, wireId)) === room.title)
      return room.title;
    rooms = undefined;
    const { canvases, unreadable } = await list();
    const found = new Map<string, Room>();
    for (const { folder, layout } of canvases) {
      // Preserve the first match in layout order for duplicate Room IDs.
      if (layout.roomId !== null && !found.has(layout.roomId))
        found.set(layout.roomId, { folder, title: layout.title });
    }
    // A partial scan cannot establish that the Room is absent. Never publish
    // a Group fallback on that evidence.
    if (recheck && unreadable.length && !found.has(wireId))
      throw new Error("Could not verify the Room title.");
    if (!unreadable.length) rooms = found;
    return found.get(wireId)?.title ?? null;
  };
}

type ShareSelector = { paths?: unknown; channelWireId?: unknown };

export async function ownerShareLabels(input: {
  rootPath: string;
  selector: ShareSelector;
  groupName(wireId: string): Promise<string | null>;
  appName?(path: string): Promise<string | null>;
  // A canvas's title, by its folder; and by its Room's wire id, for the Room half of a canvas share.
  canvasName?(folder: string): Promise<string | null>;
  roomCanvasName?(wireId: string): Promise<string | null>;
}): Promise<ShareLabels> {
  const paths = Array.isArray(input.selector.paths)
    ? input.selector.paths.filter((p): p is string => typeof p === "string")
    : [];
  const leaf = (path: string) =>
    path
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .at(-1) ?? "";
  const isGroup = typeof input.selector.channelWireId === "string";
  const wireId = input.selector.channelWireId as string;
  const group = isGroup
    ? ((await input.roomCanvasName?.(wireId)) ?? (await input.groupName(wireId)))
    : null;
  const only = !group && paths.length === 1 ? paths[0]! : null;
  const app =
    only === null
      ? null
      : isCanvasFolder(only)
        ? await input.canvasName?.(only)
        : await input.appName?.(only);
  return {
    subjectName: normalizeShareLabel(
      group ??
        app ??
        (paths.length ? paths.map(leaf).join(", ") : isGroup ? null : leaf(input.rootPath)),
    ),
  };
}

export async function refreshOwnerShareLabels(input: {
  workspaceId: string;
  list(): Promise<{
    granted: Array<{
      shareId: string;
      workspaceId: string;
      selector: unknown;
      subjectName?: string | null;
      revokedAtMs?: number | null;
      status?: string;
    }>;
  }>;
  labels(selector: ShareSelector): Promise<ShareLabels>;
  recheckChannel?(selector: ShareSelector): Promise<ShareLabels>;
  update(shareId: string, labels: ShareLabels): Promise<unknown>;
  // Some label changed, so lists of these shares are read again.
  changed?(): void;
}): Promise<void> {
  const seen = new Set<string>();
  const failures: unknown[] = [];
  let updated = false;
  for (const row of (await input.list()).granted) {
    if (
      row.revokedAtMs != null ||
      row.status === "revoked" ||
      row.workspaceId !== input.workspaceId ||
      seen.has(row.shareId) ||
      !row.selector ||
      typeof row.selector !== "object"
    )
      continue;
    seen.add(row.shareId);
    try {
      const selector: ShareSelector = row.selector;
      let labels = await input.labels(selector);
      if (labels.subjectName === row.subjectName) continue;
      if (input.recheckChannel && typeof selector.channelWireId === "string")
        labels = await input.recheckChannel(selector);
      if (labels.subjectName !== row.subjectName) {
        await input.update(row.shareId, labels);
        updated = true;
      }
    } catch (error) {
      failures.push(error);
    }
  }
  if (updated) input.changed?.();
  if (failures.length)
    throw new AggregateError(failures, "Some share labels could not be refreshed.");
}

// A sync pass can be frequent. Labels refresh in the background, with one
// request at a time and the same ten-minute cadence as the share roster.
export function createOwnerShareLabelRefresh(failed: (error: unknown) => void) {
  const workspaces = new Map<string, { pending: boolean; next: number }>();
  return (workspaceId: string, refresh: () => Promise<void>) => {
    const state = workspaces.get(workspaceId) ?? { pending: false, next: 0 };
    if (state.pending || Date.now() < state.next) return;
    workspaces.set(workspaceId, state);
    state.pending = true;
    state.next = Date.now() + 10 * 60_000;
    void refresh()
      .catch(failed)
      .finally(() => {
        state.pending = false;
      });
  };
}
