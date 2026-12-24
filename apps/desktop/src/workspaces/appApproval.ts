import { datasetRevisionsCompatibleWithSources } from "@dohc/app-backend-runtime/dataset-host";
import { addedAppAccess } from "@dohc/security-contract/app-access";
import { carriesAppGrant } from "@dohc/security-contract/app-grants";
import type { AppPublicationCandidate } from "@dohc/security-contract/app-publication";
import type { ApprovalAgent } from "@dohc/security-contract/approval-provenance";
import type { AppDatasetCapability, DatasetRevision } from "@dohc/security-contract/dataset";

/** Who approves an app, as main knows it. Never built from what a caller says about itself. */
export interface AppApprover {
  agent?: ApprovalAgent | null;
  /** dohc's own window sent it, after a click. Only this may widen what an app may use. */
  window?: true;
  /** The lists a Room's run made, at the revisions it made. It opens only an app never approved here. */
  roomLists?: ReadonlyMap<string, string>;
  /** The changed list rules `checkKeptRules` found to give the app the same reach. */
  keptRules?: ReadonlySet<string>;
  /** It restores an earlier version, which a person does from Earlier versions. */
  restoring?: true;
}

/** Main's approval of an app root. Revision 0 means it was never approved; no active app after that means it ended. */
export interface AppApproval {
  revision: number;
  active: AppPublicationCandidate | null;
}

/** The name one list's two revisions have in `keptRules`. */
export const keptRule = (held: AppDatasetCapability, next: AppDatasetCapability) =>
  `${held.datasetId}:${held.revisionSha256}:${next.revisionSha256}`;

/** Joins what an app asks for, at most three and a count. */
export const asksFor = (parts: readonly string[]) => {
  const shown = parts.slice(0, 3);
  if (parts.length > shown.length) shown.push(`${parts.length - shown.length} more`);
  return shown.length < 2 ? shown.join("") : `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`;
};

/**
 * Refuses an approval that would give an app more than Main's active approval does, unless a person gave it in
 * dohc's window or a Room opens a new app on the lists it made.
 */
export function assertMayApprove(
  candidate: AppPublicationCandidate,
  by: AppApprover,
  approval: AppApproval,
): void {
  if (by.window) return;
  if (by.roomLists) {
    const { roomLists } = by;
    if (
      candidate.versionId !== "main" ||
      approval.revision !== 0 ||
      carriesAppGrant(candidate) ||
      candidate.capabilities.some(
        (cap) => cap.kind !== "dataset" || roomLists.get(cap.datasetId) !== cap.revisionSha256,
      )
    )
      throw new Error("Place this app on the canvas. Its owner can allow access there.");
    return;
  }
  if (!approval.active && approval.revision > 0)
    throw new Error(
      "This app's approval was removed. Only a person can approve it again, in dohc: open the app and choose App access.",
    );
  const added = addedAppAccess(
    approval.active ?? { capabilities: [] },
    candidate,
    (held, next) => by.keptRules?.has(keptRule(held, next)) === true,
  );
  if (!added.length) return;
  const asks = `This app asks to ${asksFor(added)}, which ${approval.active ? "its approval doesn't allow" : "no one has approved yet"}.`;
  const keeps = approval.active ? " The approved version keeps running." : "";
  if (candidate.versionId !== "main")
    throw new Error(
      `${asks} Merge this version into Main first. A person can then approve it in dohc.${keeps}`,
    );
  if (by.restoring)
    throw new Error(
      `${asks} A person must restore it in dohc: open the app's Earlier versions and choose Review.${keeps}`,
    );
  throw new Error(
    `${asks} It is waiting for a person to approve it in dohc: open the app and choose App access.${keeps}`,
  );
}

type RulesWithSources = { revision: DatasetRevision; schemaSql: string; operationSource: string };
/** Reads a list's rules, now and as an earlier revision saved them. */
export interface ListRules {
  current(datasetId: string): Promise<RulesWithSources>;
  saved(datasetId: string, revisionSha256: string): Promise<RulesWithSources>;
}

/**
 * Which of the app's lists changed rules since `held` without giving its actions more reach: the two revisions are
 * compatible, and no action the app uses gained a field. A revision that can't be read is left out, so it waits for
 * a person. Revisions never change, so the answer still holds when the approval commits.
 */
export async function checkKeptRules(
  held: AppPublicationCandidate | null,
  next: AppPublicationCandidate,
  open: () => Promise<ListRules>,
): Promise<ReadonlySet<string>> {
  const kept = new Set<string>();
  for (const cap of next.capabilities) {
    if (cap.kind !== "dataset") continue;
    const prior = held?.capabilities.find(
      (entry): entry is AppDatasetCapability =>
        entry.kind === "dataset" && entry.datasetId === cap.datasetId,
    );
    if (!prior || prior.revisionSha256 === cap.revisionSha256) continue;
    try {
      const rules = await open();
      const [before, after] = await Promise.all([
        rules.saved(cap.datasetId, prior.revisionSha256),
        rules.current(cap.datasetId),
      ]);
      if (
        before.revision.revisionSha256 !== prior.revisionSha256 ||
        after.revision.revisionSha256 !== cap.revisionSha256 ||
        !datasetRevisionsCompatibleWithSources(before, after)
      )
        continue;
      const fieldsOf = ({ revision }: RulesWithSources, operationId: string) =>
        revision.definition.operations.find((entry) => entry.operationId === operationId)?.fieldIds;
      const gained = cap.operationIds.some((operationId) => {
        const fields = fieldsOf(before, operationId);
        return !fields || fieldsOf(after, operationId)?.some((field) => !fields.includes(field));
      });
      if (!gained) kept.add(keptRule(prior, cap));
    } catch {
      // Unread rules are not kept rules.
    }
  }
  return kept;
}
