import { narrowsAppCollectionCapability } from "./appCollectionChecks";
import type { AppCollectionCapability } from "./appCollection";
import { exactCapabilityJson, type AppPublicationCandidate } from "./appPublication";
import type { AppDatasetCapability } from "./dataset";

/** What an app may use. The rest of a candidate says how it was built. */
export type AppAccess = Pick<
  AppPublicationCandidate,
  "capabilities" | "external" | "workSummary" | "agent" | "signIn"
>;

// A candidate field in neither list counts as access, so a new one waits for a person until it is placed here.
const BUILD_FIELDS = {
  versionId: true,
  appRoot: true,
  entryPath: true,
  packageMap: true,
  sourceRevision: true,
  sourceDigest: true,
  dependencyLockDigest: true,
  bundleDigest: true,
  buildDigest: true,
  compilerIdentity: true,
  inputs: true,
  dependencies: true,
  files: true,
} satisfies Record<Exclude<keyof AppPublicationCandidate, keyof AppAccess>, true>;
const ACCESS_FIELDS = {
  capabilities: true,
  external: true,
  workSummary: true,
  agent: true,
  signIn: true,
} satisfies Record<keyof AppAccess, true>;
const DATASET_FIELDS = {
  kind: true,
  datasetId: true,
  revision: true,
  revisionSha256: true,
  operationIds: true,
  createFields: true,
  linkReads: true,
  fieldNames: true,
  alias: true,
  name: true,
  operations: true,
} satisfies Record<keyof AppDatasetCapability, true>;
// `fields` repeats linkReads with names, and `display` is only what Review shows.
const OPERATION_FIELDS = {
  operationId: true,
  name: true,
  access: true,
  readOnly: true,
  fields: true,
  display: true,
} satisfies Record<keyof AppDatasetCapability["operations"][number], true>;
const COLLECTION_FIELDS = {
  kind: true,
  collectionPath: true,
  schemaSha256: true,
  allowedFields: true,
  requiredFields: true,
  readFields: true,
} satisfies Record<keyof AppCollectionCapability, true>;

const same = (left: unknown, right: unknown) =>
  exactCapabilityJson(left) === exactCapabilityJson(right);

/** Fields this comparison doesn't know that the two hold differently. One that's gone may have been a limit. */
function unknownFields(held: object, next: object, known: object): string[] {
  const value = (of: object, key: string) => (of as Record<string, unknown>)[key];
  return [...new Set([...Object.keys(held), ...Object.keys(next)])].filter(
    (key) => !Object.hasOwn(known, key) && !same(value(held, key), value(next, key)),
  );
}

type FieldLimit = { operationId: string; fieldIds: string[] };
const limitOf = (limits: readonly FieldLimit[] | undefined, operationId: string) =>
  limits?.find((entry) => entry.operationId === operationId)?.fieldIds;

function addedDatasetAccess(
  held: AppDatasetCapability,
  next: AppDatasetCapability,
  rulesKept: (held: AppDatasetCapability, next: AppDatasetCapability) => boolean,
): string[] {
  const list = next.name;
  const added = unknownFields(held, next, DATASET_FIELDS).map((key) => `use "${key}" in ${list}`);
  if (held.revisionSha256 !== next.revisionSha256 && !rulesKept(held, next))
    added.unshift(`use the changed rules of ${list}`);
  for (const operation of next.operations) {
    const { operationId, name } = operation;
    const prior = held.operations.find((entry) => entry.operationId === operationId);
    if (
      !prior ||
      prior.name !== name ||
      prior.access !== operation.access ||
      prior.readOnly !== operation.readOnly ||
      unknownFields(prior, operation, OPERATION_FIELDS).length
    ) {
      added.push(`run "${name}" in ${list}`);
      continue;
    }
    // A create without a limit writes every field, so dropping one widens it.
    const writes = limitOf(held.createFields, operationId);
    const nextWrites = limitOf(next.createFields, operationId);
    if (writes && !nextWrites?.every((fieldId) => writes.includes(fieldId)))
      added.push(`write more fields with "${name}" in ${list}`);
    const shown = limitOf(held.linkReads, operationId);
    const nextShown = limitOf(next.linkReads, operationId);
    if (nextShown && !(shown && nextShown.every((fieldId) => shown.includes(fieldId))))
      added.push(`show "${name}" in ${list} to anyone with its link`);
  }
  return added;
}

/**
 * What `next` may do that `held` may not, in words for a refusal. Empty when `next` stays within `held`.
 * Anything it can't compare counts as added. `rulesKept` says that a list's two revisions give the app's actions
 * the same reach; without it, changed rules count as added.
 */
export function addedAppAccess(
  held: AppAccess,
  next: AppAccess,
  rulesKept: (held: AppDatasetCapability, next: AppDatasetCapability) => boolean = () => false,
): string[] {
  const added = unknownFields(held, next, { ...BUILD_FIELDS, ...ACCESS_FIELDS }).map(
    (key) => `use "${key}"`,
  );
  for (const capability of next.capabilities) {
    if (capability.kind === "dataset") {
      const prior = held.capabilities.find(
        (entry): entry is AppDatasetCapability =>
          entry.kind === "dataset" && entry.datasetId === capability.datasetId,
      );
      added.push(
        ...(prior ? addedDatasetAccess(prior, capability, rulesKept) : [`use ${capability.name}`]),
      );
      continue;
    }
    const prior = held.capabilities.find(
      (entry): entry is AppCollectionCapability =>
        entry.kind === "collection-create" && entry.collectionPath === capability.collectionPath,
    );
    if ((capability.kind as string) !== "collection-create") {
      // A kind this comparison doesn't know is the same access only when the whole capability is.
      if (!held.capabilities.some((entry) => same(entry, capability)))
        added.push(`use "${String(capability.kind)}" access`);
      continue;
    }
    if (
      !prior ||
      !narrowsAppCollectionCapability(prior, capability) ||
      unknownFields(prior, capability, COLLECTION_FIELDS).length
    )
      added.push(`use more of ${capability.collectionPath}`);
  }
  for (const operation of next.external ?? [])
    if (!held.external?.some((entry) => same(entry, operation)))
      added.push(`call ${operation.host}`);
  for (const [key, words] of [
    ["workSummary", "read the daily work summary"],
    ["agent", "message an agent"],
    ["signIn", "let visitors sign in"],
  ] as const)
    if (next[key] !== undefined && !same(held[key], next[key])) added.push(words);
  return added;
}
