import { collectionWords } from "@dohc/interface-words/collections";

export type PropertySave =
  | { readonly to: "live" }
  | { readonly to: "file"; readonly expectedObjectId: string }
  | { readonly to: "nowhere"; readonly reason: string };

/**
 * Where an open property edit saves: the live document, the file through the server, or nowhere. An edit saves only to
 * the file it was opened on. A web view's live document never changes files, and the server checks the ID again as it
 * writes, so a file that arrives after this check doesn't take the edit either.
 */
export function propertySave(
  openedOn: string,
  page: { readonly objectId: string | null; readonly live: boolean; readonly fallback: boolean },
): PropertySave {
  if (page.objectId !== null && page.objectId !== openedOn)
    return { to: "nowhere", reason: collectionWords.propertyFileReplaced };
  if (page.live) return { to: "live" };
  if (page.fallback) return { to: "file", expectedObjectId: openedOn };
  return { to: "nowhere", reason: collectionWords.editPropertyFailed };
}
