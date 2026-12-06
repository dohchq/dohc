import { workspaceWords } from "@dohc/interface-words/workspace";
import type { SignIn } from "../server/account";
import type { AccountWorkspace } from "../server/api";
import type { CacheRows } from "../server/cacheRows";
import { directInitials } from "../server/directStore";
import { cacheScope, views, type ReadCache } from "../server/workspaceData";
import type { ChatGroup } from "../server/workspaceReads";
import type { ChatRowData, ChatSection } from "./types";
import { workspaceName } from "./workspaceName";

/** Eligible other workspaces: shown on phone, openable, and not the current workspace. */
export const otherChatWorkspaces = (
  workspaces: readonly AccountWorkspace[],
  currentWorkspaceId: string | null,
): readonly AccountWorkspace[] =>
  workspaces.filter((w) => w.showOnPhone && w.canOpen && w.workspaceId !== currentWorkspaceId);

function parseCachedGroups(value: unknown): readonly ChatGroup[] | null {
  if (!Array.isArray(value)) return null;
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) return null;
    const { id, name, kind } = entry as Record<string, unknown>;
    if (typeof id !== "string" || typeof name !== "string") return null;
    if (kind !== "group" && kind !== "dm" && kind !== "agent") return null;
  }
  return value as readonly ChatGroup[];
}

/**
 * Reads cached `views.chats` for other eligible workspaces strictly from `cache.db` (and in-memory `ReadCache`).
 * Zero network calls and zero background `ServerCopy` sessions; fenced by `[origin, userId]` and `SignIn.isCurrent()`.
 */
export async function readOtherWorkspaceChats(input: {
  readonly signIn: Pick<SignIn, "origin" | "userId" | "isCurrent">;
  readonly workspaces: readonly AccountWorkspace[];
  readonly currentWorkspaceId: string | null;
  readonly cacheRows: Pick<CacheRows, "readViews">;
  readonly memoryCache?: Pick<ReadCache, "get">;
}): Promise<ReadonlyMap<string, readonly ChatGroup[]> | null> {
  const { signIn, workspaces, currentWorkspaceId, cacheRows, memoryCache } = input;
  if (!signIn.isCurrent()) return null;
  const others = otherChatWorkspaces(workspaces, currentWorkspaceId);
  const result = new Map<string, readonly ChatGroup[]>();
  const missing: { readonly workspaceId: string; readonly scope: string }[] = [];
  for (const ws of others) {
    const scope = cacheScope(signIn, ws.workspaceId, ws.role);
    const inMem = memoryCache?.get(scope, views.chats.id);
    const parsed = inMem ? parseCachedGroups(inMem.value) : null;
    if (parsed !== null) result.set(ws.workspaceId, parsed);
    else missing.push({ workspaceId: ws.workspaceId, scope });
  }
  if (missing.length > 0) {
    const saved = await cacheRows.readViews(
      missing.map((m) => m.scope),
      views.chats.id,
    );
    if (!signIn.isCurrent()) return null;
    for (const { workspaceId, scope } of missing) {
      const parsed = parseCachedGroups(saved.get(scope)?.value);
      if (parsed !== null) result.set(workspaceId, parsed);
    }
  }
  return signIn.isCurrent() ? result : null;
}

const KIND_ORDER: Record<ChatGroup["kind"], number> = { group: 0, dm: 1, agent: 2 };

/** Projects one other-workspace cached chat with unread styling and counts stripped. */
export function otherWorkspaceChatRow(
  workspaceId: string,
  group: ChatGroup,
  colorFor?: (id: string) => string,
): ChatRowData {
  const kind = group.kind === "dm" ? "person" : group.kind;
  const base: ChatRowData = { id: group.id, kind, name: group.name, unread: false, workspaceId };
  return kind === "person"
    ? {
        ...base,
        initials: directInitials(group.name),
        ...(colorFor ? { hue: colorFor(group.id) } : {}),
      }
    : base;
}

/** Collapsible sections for other eligible workspaces: cached chats without unread badges, or "Open to load chats". */
export function buildOtherWorkspaceSections(
  workspaces: readonly AccountWorkspace[],
  currentWorkspaceId: string | null,
  cachedByWorkspace: ReadonlyMap<string, readonly ChatGroup[]>,
  colorFor?: (id: string) => string,
): readonly ChatSection[] {
  return otherChatWorkspaces(workspaces, currentWorkspaceId).map((ws) => {
    const cached = cachedByWorkspace.get(ws.workspaceId);
    const base = {
      key: `ws:${ws.workspaceId}`,
      title: workspaceName(ws),
      defaultCollapsed: true,
      otherWorkspace: true,
    };
    if (cached === undefined) {
      return {
        ...base,
        rows: [],
        openAction: { workspaceId: ws.workspaceId, label: workspaceWords.openToLoadChats },
      };
    }
    const rows = cached
      .filter((g) => !g.archived)
      .sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind])
      .map((g) => otherWorkspaceChatRow(ws.workspaceId, g, colorFor));
    return { ...base, rows };
  });
}
