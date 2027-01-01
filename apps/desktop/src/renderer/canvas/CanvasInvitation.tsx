import { useMemo } from "react";
import { Check } from "lucide-react";
import { pathCollisionKey } from "@dohc/workspace-contracts/path-floor";
import { sharedCollectionOf, visibleSharePath } from "@dohc/security-contract/share-selector";
import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
import { dirnameOf } from "../path";
import { ShareSettingRow } from "../shareAccess";
import type { CanvasListsRead } from "./CanvasShareLists";

// The canvas's own files with a widget that a share still leaves out: one in
// a list's folder, or one sharing rules hide. Local files cannot prove
// delivery. The server also remembers former list folders.
function keptOut(
  paths: readonly string[],
  lists: CanvasListsRead,
  collections: readonly string[],
): { path: string; name: string }[] {
  if (!lists.inventory) return [];
  const { policy, listFolders } = lists.inventory;
  const scope = { paths, versionId: null };
  const out = new Map<string, string>();
  for (const { path } of lists.files) {
    if (visibleSharePath(scope, path) === null || sharedCollectionOf(collections, path) !== null)
      continue;
    let folder = dirnameOf(pathCollisionKey(path));
    while (folder && !listFolders.has(folder)) folder = dirnameOf(folder);
    if (!folder) continue;
    // A rule that hides a file keeps its name out of the sheet, not the file out of a share.
    const named = policy && policy(path).visibility !== "hidden";
    out.set(path, named ? fileDisplayName(path) : "Hidden file");
  }
  return [...out].map(([path, name]) => ({ path, name }));
}

const always = (
  <>
    <Check size={15} aria-hidden className="mr-2.5 shrink-0 text-muted" />
    <span className="sr-only">Always included</span>
  </>
);

/** What every invitation to a canvas brings, and the exceptions in its own folder. */
export function CanvasInvitation(props: {
  paths: readonly string[];
  lists: CanvasListsRead;
  /** The folders of the Document Collections the owner includes. */
  collections: readonly string[];
}) {
  const { paths, lists, collections } = props;
  const out = useMemo(() => keptOut(paths, lists, collections), [paths, lists, collections]);
  return (
    <section aria-label="Always included">
      <ShareSettingRow
        name="All files"
        title="Every synced file in this canvas, now or later, placed or not. List folders stay out."
      >
        {always}
      </ShareSettingRow>
      {out.map(({ path, name }) => (
        <ShareSettingRow key={path} name={name}>
          <span className="text-[12px] text-muted">Not shared</span>
        </ShareSettingRow>
      ))}
      <ShareSettingRow
        name="Room history"
        title="Every message, including quotes from work you leave out."
      >
        {always}
      </ShareSettingRow>
    </section>
  );
}
