import { workspaceWords } from "@dohc/interface-words/workspace";
import type { SignIn } from "../server/account";
import type { AccountWorkspace } from "../server/api";
import type { CacheRows } from "../server/cacheRows";
import { cacheScope, views } from "../server/workspaceData";
import type { ChatGroup } from "../server/workspaceReads";
import type { ChatRowData, ChatSection } from "./types";
import { workspaceName } from "./workspaceName";

export type OtherWorkspaceSection = Omit<ChatSection, "rows"> & {
  readonly rows: readonly ChatRowData[] | null;
  readonly workspaceId: string;
};

export type ChatsListItem =
  | {
      type: "header";
      key: string;
      title: string;
      collapsed: boolean;
      unread: boolean;
      first: boolean;
    }
  | { type: "groupLabel"; key: string; title: string }
  | { type: "row"; key: string; row: ChatRowData }
  | { type: "openAction"; key: string; workspaceId: string }
  | { type: "emptySection"; key: string }
  | { type: "state"; key: string };

export const otherChatWorkspaces = (
  workspaces: readonly AccountWorkspace[],
  currentWorkspaceId: string | null,
): readonly AccountWorkspace[] =>
  workspaces.filter((w) => w.showOnPhone && w.canOpen && w.workspaceId !== currentWorkspaceId);

const isChatGroup = (e: unknown): e is ChatGroup =>
  typeof e === "object" &&
  e !== null &&
  typeof (e as ChatGroup).id === "string" &&
  typeof (e as ChatGroup).name === "string" &&
  ["group", "dm", "agent"].includes((e as ChatGroup).kind);

/** Reads cached `views.chats` strictly from `cache.db`, keyed by full `cacheScope`, fenced by `SignIn.isCurrent()`. */
export async function readOtherWorkspaceChats(input: {
  readonly signIn: Pick<SignIn, "origin" | "userId" | "isCurrent">;
  readonly workspaces: readonly AccountWorkspace[];
  readonly currentWorkspaceId: string | null;
  readonly cacheRows: Pick<CacheRows, "readView">;
}): Promise<ReadonlyMap<string, readonly ChatGroup[]> | null> {
  const { signIn, workspaces, currentWorkspaceId, cacheRows } = input;
  if (!signIn.isCurrent()) return null;
  const scopes = otherChatWorkspaces(workspaces, currentWorkspaceId).map((ws) =>
    cacheScope(signIn, ws.workspaceId, ws.role),
  );
  const found = await Promise.all(
    scopes.map(async (scope) => [scope, await cacheRows.readView(scope, views.chats.id)] as const),
  );
  if (!signIn.isCurrent()) return null;
  const result = new Map<string, readonly ChatGroup[]>();
  for (const [scope, saved] of found) {
    if (Array.isArray(saved?.value) && saved.value.every(isChatGroup))
      result.set(scope, saved.value);
  }
  return result;
}

/** Collapsible other-workspace sections (Groups & Agents only, unread stripped, `rows: null` when uncached). */
export function buildOtherWorkspaceSections(
  signIn: Pick<SignIn, "origin" | "userId">,
  workspaces: readonly AccountWorkspace[],
  currentWorkspaceId: string | null,
  cachedByScope: ReadonlyMap<string, readonly ChatGroup[]>,
  toRow: (group: ChatGroup, workspaceId: string) => ChatRowData,
): readonly OtherWorkspaceSection[] {
  return otherChatWorkspaces(workspaces, currentWorkspaceId).map((ws) => {
    const cached = cachedByScope.get(cacheScope(signIn, ws.workspaceId, ws.role));
    const rows =
      cached === undefined
        ? null
        : cached
            .filter((g) => !g.archived && (g.kind === "group" || g.kind === "agent"))
            .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "group" ? -1 : 1))
            .map((g) => toRow({ ...g, unreadCount: 0 }, ws.workspaceId));
    return {
      key: `ws:${ws.workspaceId}`,
      title: workspaceName(ws),
      rows,
      defaultCollapsed: true,
      workspaceId: ws.workspaceId,
    };
  });
}

function expandSection(
  s: ChatSection | OtherWorkspaceSection,
  first: boolean,
  toggled: ReadonlySet<string>,
): ChatsListItem[] {
  const closed = toggled.has(s.key) ? !s.defaultCollapsed : s.defaultCollapsed === true;
  const header: ChatsListItem = {
    type: "header",
    key: `h-${s.key}`,
    title: s.title,
    collapsed: closed,
    unread: s.rows?.some((r) => r.unread) ?? false,
    first,
  };
  if (closed) return [header];
  if (s.rows === null)
    return s.workspaceId
      ? [header, { type: "openAction", key: `open-${s.workspaceId}`, workspaceId: s.workspaceId }]
      : [header];
  if (s.rows.length === 0)
    return s.workspaceId ? [header, { type: "emptySection", key: `empty-${s.key}` }] : [header];
  return [
    header,
    ...s.rows.map((row): ChatsListItem => ({
      type: "row",
      key: row.workspaceId ? `ws:${row.workspaceId}:${row.id}` : row.id,
      row,
    })),
  ];
}

/** Flattens active and other-workspace sections, keeping active loading/error/empty states and "Other workspaces" label. */
export function buildChatsListItems(input: {
  readonly sections: readonly ChatSection[] | null;
  readonly otherSections?: readonly OtherWorkspaceSection[];
  readonly showActiveState?: boolean;
  readonly toggled: ReadonlySet<string>;
}): ChatsListItem[] {
  const { sections, otherSections = [], showActiveState, toggled } = input;
  const primary: ChatsListItem[] = sections?.length
    ? [
        ...sections.flatMap((s, i) => expandSection(s, i === 0, toggled)),
        ...(showActiveState ? [{ type: "state" as const, key: "state" }] : []),
      ]
    : [{ type: "state", key: "state" }];
  return otherSections.length === 0
    ? primary
    : [
        ...primary,
        { type: "groupLabel", key: "other-workspaces", title: workspaceWords.otherWorkspaces },
        ...otherSections.flatMap((s, i) => expandSection(s, i === 0, toggled)),
      ];
}
