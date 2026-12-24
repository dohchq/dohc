import { useId } from "react";
import type { VisibilityPolicyResult } from "@dohc/security-contract/visibility-policy";
import { prepareSharePath, sharedCollectionOf } from "@dohc/security-contract/share-selector";
import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
import { pathCollisionKey } from "@dohc/workspace-contracts/path-floor";
import { isSharedWithMePath } from "@dohc/workspace-contracts/workspace-paths";
import { inkPath, isCanvasFolder } from "../../canvasFolder";
import { basenameOf, dirnameOf } from "../path";
import { SectionLabel } from "../ui/controls";
import type { Source } from "./types";

/** A file with a widget on the canvas that a share of the canvas's folder doesn't reach. */
export type OutsideFile = {
  path: string;
  /** Why it has to stay where it is, or null when the owner can move it. */
  stays: string | null;
};

// A folder that holds one of these is a list or an app, and its files belong together.
const OWNS_ITS_FILES = ["collection.yaml", "dataset.json", "app.publish.json", "index.html"];
const LIST_DEFINITIONS = ["collection.yaml", "dataset.json"];

/** The outside files among a canvas's widgets. A list's own widget has its own section. */
export function outsideFiles(
  folder: string,
  sources: Iterable<Source>,
  files: readonly string[],
  policy: ((path: string) => VisibilityPolicyResult) | undefined,
): OutsideFile[] {
  const owning = new Set<string>();
  for (const file of files) {
    const path = pathCollisionKey(file);
    if (OWNS_ITS_FILES.includes(basenameOf(path)) && dirnameOf(path)) owning.add(dirnameOf(path));
  }
  const found = new Map<string, OutsideFile>();
  for (const source of sources) {
    if (source.kind !== "file") continue;
    const { path } = source;
    const key = pathCollisionKey(path);
    if (path.startsWith(`${folder}/`) || LIST_DEFINITIONS.includes(basenameOf(key))) continue;
    let above = dirnameOf(key);
    while (above && !owning.has(above)) above = dirnameOf(above);
    const canvas = dirnameOf(path);
    found.set(path, {
      path,
      stays: isSharedWithMePath(path)
        ? "Another person’s file"
        : !policy
          ? "Couldn’t check"
          : policy(path).visibility === "hidden" || !prepareSharePath(path)
            ? "Kept out of sharing"
            : above
              ? "Part of a list or app"
              : isCanvasFolder(canvas) && path === inkPath(canvas)
                ? "Another canvas’s sketch"
                : null,
    });
  }
  return [...found.values()];
}

const placeOf = (path: string) => {
  const folder = dirnameOf(path);
  return isCanvasFolder(folder) ? "In another canvas" : folder ? `In ${basenameOf(folder)}` : null;
};

export function CanvasShareFiles(props: {
  files: readonly OutsideFile[];
  /** The folders of the Document Collections the owner includes, whose records come along. */
  collections: readonly string[];
}) {
  const heading = useId();
  const files = props.files.filter(
    ({ path }) => sharedCollectionOf(props.collections, path) === null,
  );
  if (!files.length) return null;
  return (
    <section aria-labelledby={heading} className="flex flex-col gap-2">
      <div className="flex flex-col gap-1">
        <SectionLabel as="h3" id={heading} className="m-0">
          Files outside this canvas
        </SectionLabel>
        <p className="m-0 text-[12px] leading-4 text-ink">
          They won’t see {files.length === 1 ? "this file" : "these files"}.
        </p>
      </div>
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {files.map(({ path, stays }) => (
          <li key={path} className="flex items-center gap-2 text-[13px]">
            <span title={path} className="min-w-0 flex-1 truncate text-ink">
              {fileDisplayName(path)}
            </span>
            <span className="text-[12px] text-muted">{stays ?? placeOf(path)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
