import { normalizeShareLabel, type ShareLabels } from "@dohc/security-contract/share-labels";
import { isCanvasFolder } from "../canvasFolder";

// One lookup per refresh. Keep only the titles, and let the next share retry
// if any layout was unreadable or the scan failed.
export function createRoomCanvasNameLookup(
  list: () => Promise<{
    canvases: Array<{ layout: { roomId: string | null; title: string } }>;
    unreadable: string[];
  }>,
) {
  let names: Map<string, string> | undefined;
  return async (wireId: string) => {
    if (names) return names.get(wireId) ?? null;
    const { canvases, unreadable } = await list();
    const titles = new Map<string, string>();
    for (const { layout } of canvases) {
      // Preserve the first match in layout order for duplicate Room IDs.
      if (layout.roomId !== null && !titles.has(layout.roomId))
        titles.set(layout.roomId, layout.title);
    }
    if (!unreadable.length) names = titles;
    return titles.get(wireId) ?? null;
  };
}

export async function ownerShareLabels(input: {
  rootPath: string;
  selector: { paths?: unknown; channelWireId?: unknown };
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
  labels(selector: { paths?: unknown; channelWireId?: unknown }): Promise<ShareLabels>;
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
      const labels = await input.labels(row.selector);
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
