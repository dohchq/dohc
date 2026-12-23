import { namedInvitationGrant } from "./namedInvitation";
import { WORKSPACES_PATH } from "./pages";

/**
 * What a workspace page opens: a member's grant, a workspace its owner opens, or the list of the account's workspaces.
 * An owner's `canvas` opens their canvases instead of the files: one by ID, or "" for the one last used here.
 * An owner's `file` is the file, or the folder, the files open at.
 */
export type WorkspaceTarget =
  | { kind: "member"; grantId: string }
  | { kind: "owner"; workspaceId: string; canvas?: string; file?: string }
  | { kind: "list" };

const WORKSPACE_ID = /^[A-Za-z0-9_.:-]{1,256}$/;
const CANVAS_ID = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;

export function workspaceId(value: string): string | null {
  return WORKSPACE_ID.test(value) ? value : null;
}

/** The canvas an address names, "" for no one canvas, or null when it opens the files. */
export function canvasParameter(search: string): string | null {
  const canvas = new URLSearchParams(search).get("canvas");
  return canvas === null || CANVAS_ID.test(canvas) ? canvas : "";
}

export function workspaceTarget(pathname: string, search = ""): WorkspaceTarget | null {
  if (pathname === WORKSPACES_PATH) return { kind: "list" };
  const owner = /^\/s\/workspace\/owner\/([^/]+)\/?$/.exec(pathname);
  if (owner) {
    try {
      const id = workspaceId(decodeURIComponent(owner[1]!));
      if (!id) return null;
      const canvas = canvasParameter(search),
        file = new URLSearchParams(search).get("file");
      return {
        kind: "owner",
        workspaceId: id,
        ...(canvas !== null ? { canvas } : file ? { file } : {}),
      };
    } catch {
      return null;
    }
  }
  const grantId = namedInvitationGrant(pathname, "workspace");
  return grantId ? { kind: "member", grantId } : null;
}

/** The view routes' session: the grant or the owned workspace, which the account cookie must hold. */
export const viewSession = (
  target: { kind: "member"; grantId: string } | { kind: "owner"; workspaceId: string },
) => (target.kind === "owner" ? `owner.${target.workspaceId}` : `member.${target.grantId}`);

export const ownerPagePath = (id: string) => `/s/workspace/owner/${encodeURIComponent(id)}`;
export const ownerFilePath = (id: string, path: string) =>
  `${ownerPagePath(id)}?file=${encodeURIComponent(path)}`;
export const ownerCanvasPath = (id: string, canvasId = "") =>
  `${ownerPagePath(id)}?canvas=${canvasId}`;
export const memberPagePath = (grantId: string) => `/s/workspace/${encodeURIComponent(grantId)}`;
