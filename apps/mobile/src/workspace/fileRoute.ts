/** Expo decodes query values again in useLocalSearchParams. */
export const routeParam = (value: string) => value.replaceAll("%", "%25");

type FileScreen =
  | "page"
  | "sketch"
  | "file"
  | "document-collection"
  | "file-changes"
  | "page-versions";

/**
 * Opens the file or Document Collection at `path` in `workspaceId`, the workspace the link was made in. Another
 * workspace can hold the same path, so the screen refuses once the phone has switched.
 */
export function fileRoute<S extends FileScreen>(
  screen: S,
  workspaceId: string,
  path: string,
  to: {
    readonly objectId?: string;
    readonly heading?: string;
    /** Set when the screen must also refuse once this workspace has been closed and opened again. */
    readonly instance?: number;
    /** For what changed in the file: the change this person last saw. */
    readonly since?: string;
  } = {},
) {
  const params: Record<string, string> = {
    workspace: routeParam(workspaceId),
    path: routeParam(path),
  };
  if (to.objectId) params.objectId = routeParam(to.objectId);
  if (to.heading) params.heading = routeParam(to.heading);
  if (to.instance !== undefined) params.instance = String(to.instance);
  if (to.since) params.since = routeParam(to.since);
  // When it was tapped, for the page's timings.
  if (screen === "page") params.t0 = String(Date.now());
  return { pathname: `/${screen}` as const, params };
}
