import type { ShareViewIdentity } from "./registryStore";

// A person with no profile name posts as "You", which names whoever reads it.
// In a share someone else's post under that name is named for its author instead.
export function othersAuthorName(
  record: { authorDisplayName: string; authorUserId?: string },
  view: Pick<ShareViewIdentity, "granterUserId" | "sharerName" | "granterEmail">,
): string {
  if (record.authorDisplayName !== "You") return record.authorDisplayName;
  const owner = view.granterUserId !== undefined && record.authorUserId === view.granterUserId;
  return (owner && (view.sharerName || view.granterEmail)) || "Someone";
}
