import { isRecord } from "@dohc/workspace-core/records";

// What is left of workspace membership, which ADR 0023 retired: the browser's
// list of its account's own workspaces, and the agent page's note the phone
// still shows until it stops naming joined workspaces.

/** The phone's agent page still shows it, though no workspace is joined any more. */
export const PERSONAL_AGENT_JOINED_NOTE =
  "In a workspace you joined, it reads and posts with at most your access, and changes no Collections.";

/** GET → BrowserWorkspaceList. Only share-web asks, for a signed-in browser. */
export const BROWSER_WORKSPACES_ROUTE = "/sync/members/workspaces";

/** The workspaces a browser signed in on share-web can open: the ones its account owns. */
export interface BrowserWorkspaceList {
  ok: true;
  owned: Array<{ workspaceId: string; name: string | null }>;
}

const isNullableString = (value: unknown): value is string | null =>
  value === null || typeof value === "string";

/** Reads the relay's answer. A relay that still sends `joined` sends it empty, and it is ignored. */
export function parseBrowserWorkspaceList(value: unknown): BrowserWorkspaceList | null {
  if (!isRecord(value) || value.ok !== true || !Array.isArray(value.owned)) return null;
  const owned = value.owned.map((row) =>
    isRecord(row) && typeof row.workspaceId === "string" && isNullableString(row.name)
      ? { workspaceId: row.workspaceId, name: row.name }
      : null,
  );
  if (owned.includes(null)) return null;
  return { ok: true, owned: owned as BrowserWorkspaceList["owned"] };
}
