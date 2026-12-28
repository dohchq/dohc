import { readFile, stat } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import {
  DATASET_METADATA_MAX_BYTES,
  parseDatasetDefinition,
  type DatasetRevision,
} from "@dohc/security-contract/dataset";
import { describeDatasetFiles } from "@dohc/security-contract/dataset-artifacts";
import type { CopiedCollection } from "../ipc/workspaceCopyOperations";
import { isDatasetDescriptor } from "./datasetAddress";

/** Why a Collection stays in the old workspace. */
export type CollectionLeftReason =
  /** No one is signed in, so its records can't be read here. */
  | "signed-out"
  /** This computer has no copy of its records. */
  | "no-copy"
  | "archived"
  /** Its records are in the old workspace's own store and never finished moving to the server. */
  | "not-moved"
  /** Its files don't match the rules its records were saved under. */
  | "rules"
  /** Several dataset.json files name it. */
  | "duplicate"
  /** Its copy could not be read or started. */
  | "failed";

export interface CollectionLeft {
  name: string;
  reason: CollectionLeftReason;
}

/** A Collection's records on this computer, read without asking the server. */
export interface KeptCollection extends Omit<CopiedCollection, "name"> {
  revision: DatasetRevision;
  archived: boolean;
  /** The records as they are now, and when they were last brought up to date. */
  records(signal: AbortSignal): Promise<{ bytes: Uint8Array; savedAtMs: number }>;
}

export interface CollectionSource {
  /** Collections whose records the old workspace's own store still keeps. */
  notMoved(): Promise<ReadonlySet<string>>;
  kept(datasetId: string): Promise<KeptCollection | "signed-out" | null>;
}

export interface CollectionStart {
  revision: DatasetRevision;
  schemaSql: string;
  operationSource: string;
  records: Uint8Array;
}

export interface CollectionComing extends CopiedCollection {
  datasetId: string;
  /** Its files, and the text of each that its records belong to. */
  files: ReadonlyMap<string, string>;
  start(signal?: AbortSignal): Promise<{ start: CollectionStart; savedAtMs: number }>;
}

/** Only the details shown in the preview and the finished copy. */
export function copiedCollection({
  name,
  savedAtMs,
  unsent,
  unsentIncomplete,
}: CollectionComing): CopiedCollection {
  return { name, savedAtMs, unsent, ...(unsentIncomplete && { unsentIncomplete }) };
}

export interface CollectionPlan {
  coming: CollectionComing[];
  left: CollectionLeft[];
  /** Files of the Collections left behind, except one that a Collection coming along also uses. */
  leave: Set<string>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** A Collection as its dataset.json and the files that names describe it. */
export type NamedCollection = {
  path: string;
  datasetId: string | null;
  name: string;
  files: ReadonlyMap<string, string>;
  /** The rules in its files when they are the approved ones. Null when they aren't, or don't make a Collection. */
  approved(revision: DatasetRevision): { schemaSql: string; operationSource: string } | null;
};

/** Null for a dataset.json that isn't a Collection's. */
async function readNamed(
  rootPath: string,
  path: string,
  files: ReadonlySet<string>,
): Promise<NamedCollection | null> {
  const folder = dirname(path) === "." ? "dataset.json" : dirname(path);
  const unreadable = (
    datasetId: string | null,
    sources: readonly unknown[] = [],
  ): NamedCollection => ({
    path,
    datasetId,
    name: folder,
    // Its other files stay with it, but a broken dataset.json can't name one outside its folder.
    files: new Map(
      [path, ...sources].flatMap((source) =>
        typeof source === "string" &&
        /\.(?:json|sql|js|ts)$/u.test(source) &&
        files.has(source) &&
        dirname(source) === dirname(path)
          ? [[source, ""]]
          : [],
      ),
    ),
    approved: () => null,
  });
  let text: string;
  let value: unknown;
  try {
    // A model's own dataset.json can be too large to read as text.
    if ((await stat(join(rootPath, path))).size > DATASET_METADATA_MAX_BYTES) return null;
    text = await readFile(join(rootPath, path), "utf8");
    value = JSON.parse(text);
  } catch (error) {
    // Deleted a moment ago.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    // It may be a Collection whose file broke, so it is named and not passed over.
    return unreadable(null);
  }
  const { formatVersion, datasetId, schemaPath, operationsPath } = (value ?? {}) as Record<
    string,
    unknown
  >;
  if (typeof datasetId !== "string" || !UUID.test(datasetId)) return null;
  try {
    const definition = parseDatasetDefinition(value, { descriptorPath: path });
    const sources = [definition.schemaPath, definition.operationsPath];
    // A source that stays behind, such as an untracked one, would leave the Collection broken.
    if (!sources.every((source) => files.has(source))) return unreadable(datasetId, sources);
    const [schemaSql, operationSource] = (await Promise.all(
      sources.map((source) => readFile(join(rootPath, source), "utf8")),
    )) as [string, string];
    return {
      path,
      datasetId,
      name: definition.name,
      files: new Map([
        [path, text],
        [definition.schemaPath, schemaSql],
        [definition.operationsPath, operationSource],
      ]),
      approved: ({ revision, revisionSha256 }) => {
        try {
          const files = describeDatasetFiles(
            { definition, revision, schemaSql, operationSource },
            revisionSha256,
          );
          return files.revision.revisionSha256 === revisionSha256
            ? { schemaSql, operationSource: files.operationSource }
            : null;
        } catch {
          // Such as an empty schema. The other Collections can still come along.
          return null;
        }
      },
    };
  } catch {
    if (formatVersion !== 2) return unreadable(datasetId, [schemaPath, operationsPath]);
    // Format 2 names its sources from its own folder, or not at all.
    const sources = [schemaPath ?? "schema.sql", operationsPath ?? "operations.js"];
    return unreadable(
      datasetId,
      sources.map((source) =>
        typeof source === "string" ? posix.join(posix.dirname(path), source) : source,
      ),
    );
  }
}

/** The Collections these files name, broken ones too. */
export async function namedCollections(
  rootPath: string,
  paths: readonly string[],
): Promise<NamedCollection[]> {
  const files = new Set(paths);
  const named = await Promise.all(
    paths.filter(isDatasetDescriptor).map((path) => readNamed(rootPath, path, files)),
  );
  return named.filter((entry) => entry !== null);
}

/** Whether this file is a Collection's dataset.json, even a broken one. */
export async function namesCollection(rootPath: string, path: string): Promise<boolean> {
  return isDatasetDescriptor(path) && (await readNamed(rootPath, path, new Set())) !== null;
}

/**
 * Sorts the Collections named in these files into those that come along with
 * their records and those that stay. One that can't come is always named: its
 * folder without its records would look like the Collection and be empty.
 */
export async function planCollections(
  rootPath: string,
  paths: readonly string[],
  source: CollectionSource,
  signal?: AbortSignal,
): Promise<CollectionPlan> {
  const named = await namedCollections(rootPath, paths);
  const plan: CollectionPlan = { coming: [], left: [], leave: new Set() };
  if (named.length === 0) return plan;
  const leave = (entry: NamedCollection, reason: CollectionLeftReason) => {
    plan.left.push({ name: entry.name, reason });
    for (const path of entry.files.keys()) plan.leave.add(path);
  };
  const times = new Map<string, number>();
  for (const { datasetId } of named)
    if (datasetId) times.set(datasetId, (times.get(datasetId) ?? 0) + 1);
  const notMoved = await source.notMoved().catch(() => null);
  signal?.throwIfAborted();
  for (const entry of named) {
    const { datasetId } = entry;
    if (datasetId === null) leave(entry, "rules");
    else if (times.get(datasetId)! > 1) leave(entry, "duplicate");
    else if (notMoved === null) leave(entry, "failed");
    else if (notMoved.has(datasetId)) leave(entry, "not-moved");
    else {
      const kept = await source.kept(datasetId).catch(() => "failed" as const);
      signal?.throwIfAborted();
      const rules = kept && typeof kept !== "string" ? entry.approved(kept.revision) : null;
      if (kept === null) leave(entry, "no-copy");
      else if (typeof kept === "string") leave(entry, kept);
      else if (kept.archived) leave(entry, "archived");
      else if (rules === null) leave(entry, "rules");
      else
        plan.coming.push({
          datasetId,
          name: entry.name,
          files: entry.files,
          savedAtMs: kept.savedAtMs,
          unsent: kept.unsent,
          ...(kept.unsentIncomplete && { unsentIncomplete: kept.unsentIncomplete }),
          start: async (startSignal = new AbortController().signal) => {
            const { bytes, savedAtMs } = await kept.records(startSignal);
            return { start: { revision: kept.revision, ...rules, records: bytes }, savedAtMs };
          },
        });
    }
  }
  for (const { files: used } of plan.coming)
    for (const path of used.keys()) plan.leave.delete(path);
  return plan;
}
