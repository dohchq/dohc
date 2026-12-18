import { bridge } from "../bridge";

/**
 * Stops live editing for the page a refusal names, or for each page in its
 * folder that still has live editing on. Answers the pages it stopped.
 */
export async function stopLiveEditing(
  workspaceId: string,
  scope: { path: string; folder: boolean },
): Promise<string[]> {
  if (!scope.folder) {
    await bridge().stopOwnerLiveDocument({ workspaceId, path: scope.path });
    return [scope.path];
  }
  const inside = `${scope.path}/`;
  // Each by its document, so a page that moved since is still the one stopped.
  const documents = new Map<string, string>();
  let cursor: string | null = null;
  do {
    const page = await bridge().listOwnerLiveDocuments({
      workspaceId,
      ...(cursor ? { retiredAfter: cursor } : {}),
    });
    for (const document of page.documents)
      if (document.path.startsWith(inside) && document.status !== "retired" && !document.stopping)
        documents.set(document.path, document.objectId);
    cursor = page.nextCursor;
  } while (cursor);
  for (const [path, objectId] of documents)
    await bridge().stopOwnerLiveDocument({ workspaceId, path, objectId });
  return [...documents.keys()];
}
