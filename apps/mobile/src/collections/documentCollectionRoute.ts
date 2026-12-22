/** Expo decodes query values again in useLocalSearchParams. */
export const routeParam = (value: string) => value.replaceAll("%", "%25");

/**
 * Opens the Document Collection at `folder` in the workspace showing it now. Another workspace can hold the same
 * folder, so the screen refuses once the phone has switched.
 */
export const documentCollectionRoute = (workspaceId: string, folder: string) => ({
  pathname: "/document-collection" as const,
  params: { workspace: routeParam(workspaceId), path: routeParam(folder) },
});
