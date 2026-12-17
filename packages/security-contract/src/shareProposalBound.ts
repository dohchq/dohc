import { accessRuleFolder } from "./accessRuleFiles";

/**
 * How many net-changed files one share submit carries.
 *
 * The bound is measured. The test "the share submit bound" in
 * shareProposalBound.test.ts holds the evidence. Healthy work reaches 1,434
 * files, one share of a repository-sized folder. The relay stays linear well
 * past this number, with no knee in the measured range up to 5,000 changes.
 * 2,500 is 1.7x above the measured healthy maximum and leaves 4x margin below
 * where the relay starts to cost real time.
 *
 * This is deliberately not `MAX_OPS_PER_REQUEST`. That bound pages a
 * continuous replication lane, where 500 is a good page size and a bigger page
 * only lengthens each stall. A submit is one user act carrying one intent, and
 * it is bounded by what a person changes, not by what a page should hold.
 *
 * A submit with more changes than this is not refused. The recipient's scan
 * stops here, sends what it holds, and reports that more is waiting, so the
 * bound never wedges anyone.
 */
export const MAX_SHARE_PROPOSAL_OPS = 2500;

export interface CollectionCreateGroupCandidate {
  readonly opIndex: number;
  readonly path: string | null;
  readonly isCreate: boolean;
}

export interface CollectionCreateGroup {
  /** Folder holding the new Collection's descriptor (`""` for workspace root). */
  readonly folder: string;
  readonly opIndices: readonly number[];
}

function baseNameOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? path : path.slice(slash + 1);
}

/**
 * Disjoint groups of newly created files that belong to a newly created
 * Collection (`dataset.json` or `collection.yaml`) in one proposal.
 *
 * Handles both root Collections (`folder === ""`) and nested Collections by
 * collapsing nested created folders to their outermost created ancestor, so
 * the relay validation and the review dialog always agree on the exact groups.
 */
export function collectionCreateGroups(
  ops: readonly CollectionCreateGroupCandidate[],
): CollectionCreateGroup[] {
  const rawFolders = new Set<string>();
  for (const op of ops) {
    if (!op.isCreate || op.path === null) continue;
    const base = baseNameOf(op.path);
    if (base !== "dataset.json" && base !== "collection.yaml") continue;
    rawFolders.add(accessRuleFolder(op.path));
  }
  if (rawFolders.size === 0) return [];
  // Collapse nested Collection-create folders to outermost ancestors so groups
  // never overlap. If root ("") creates a Collection, it subsumes every folder.
  const outermost: string[] = [];
  if (rawFolders.has("")) {
    outermost.push("");
  } else {
    const sorted = [...rawFolders].sort((a, b) => a.length - b.length || (a < b ? -1 : 1));
    for (const folder of sorted) {
      if (!outermost.some((ancestor) => folder.startsWith(`${ancestor}/`))) {
        outermost.push(folder);
      }
    }
  }
  const groups: CollectionCreateGroup[] = [];
  for (const folder of outermost) {
    const prefix = folder === "" ? "" : `${folder}/`;
    const opIndices = ops
      .filter(
        (op) => op.isCreate && op.path !== null && (prefix === "" || op.path.startsWith(prefix)),
      )
      .map((op) => op.opIndex);
    if (opIndices.length > 1) {
      groups.push({ folder, opIndices });
    }
  }
  return groups;
}
