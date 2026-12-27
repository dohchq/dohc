import type { ShareMountStatusRow } from "../../ipc/bridgeContract";

// The one closing line a manual "Refresh shares" leaves behind.
//
// One line, because a second call replaces the first: damage reported before
// the summary was overwritten by it, and the user saw only "Shares
// refreshed", which is exactly the wrong half. Damage is carried INTO the
// summary, and the instruction that fixes it survives. So is a share that
// did not refresh: the line counts the shares that did.
export function shareRefreshSummary(
  results: ReadonlyArray<Pick<ShareMountStatusRow, "label" | "status" | "changedPaths">>,
): string {
  if (results.length === 0) return "No shares are added to this workspace.";
  const changed = results.reduce((sum, row) => sum + row.changedPaths, 0);
  const ended = results.filter((row) => row.status === "ended");
  const damaged = results.filter((row) => row.status === "damaged");
  const arriving = results.filter((row) => row.status === "arriving");
  const refreshedCount = results.filter(
    (row) => row.status !== "failed" && row.status !== "damaged",
  ).length;
  const updated = `${changed} ${changed === 1 ? "file" : "files"} updated${
    ended.length > 0 ? `; ${ended.map((row) => row.label).join(", ")} ended` : ""
  }.`;
  const shares = `${results.length} ${results.length === 1 ? "share" : "shares"}`;
  const refreshed =
    refreshedCount === results.length
      ? `Shares refreshed. ${updated}`
      : refreshedCount === 0
        ? `dohc could not refresh ${shares}.`
        : `Refreshed ${refreshedCount} of ${shares}. ${updated}`;
  const summary =
    arriving.length === 0
      ? refreshed
      : `${refreshed} A large file is still downloading in ${arriving
          .map((row) => row.label)
          .join(", ")}.`;
  if (damaged.length === 0) return summary;
  return `${summary} dohc cannot read what ${damaged
    .map((row) => row.label)
    .join(", ")} ${damaged.length === 1 ? "grants" : "grant"}. Remove ${
    damaged.length === 1 ? "it" : "them"
  } and add ${damaged.length === 1 ? "the share" : "those shares"} again.`;
}
