import type { VisibilityPolicyResult } from "@dohc/security-contract/visibility-policy";
import { prepareSharePath } from "@dohc/security-contract/share-selector";
import { pathCollisionKey } from "@dohc/workspace-contracts/path-floor";
import { isSharedWithMePath } from "@dohc/workspace-contracts/workspace-paths";
import { inkPath, isCanvasFolder } from "../../canvasFolder";
import { bridge } from "../bridge";
import { basenameOf, dirnameOf } from "../path";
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

/** Who can open the work at a path now. Only a current answer from the server says nobody. */
type Reach = "nobody" | "someone" | "unknown";

export async function reachOf(workspaceId: string, path: string): Promise<Reach> {
  const answer = await bridge().getObjectAccess({
    workspaceId,
    ref: { kind: "path", path, versionId: null },
  });
  if (answer.coverage.kind !== "granted" || answer.freshness !== "fresh") return "unknown";
  return answer.rows.length ? "someone" : "nobody";
}

/** Lists the shares again when that is due, and waits for a listing under way. */
export const refreshShares = (workspaceId: string) =>
  bridge()
    .requestAccessRefresh({ workspaceId, reason: "sharing-open" })
    .catch(() => undefined);

export const layoutOf = (folder: string) => `${folder}/canvas.dohc.json`;
