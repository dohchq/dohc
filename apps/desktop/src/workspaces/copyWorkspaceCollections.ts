import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  DATASET_METADATA_MAX_BYTES,
  parseDatasetDefinition,
  type DatasetRevision,
} from "@dohc/security-contract/dataset";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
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
export interface KeptCollection {
  revision: DatasetRevision;
  savedAtMs: number;
  archived: boolean;
  /** Changes made offline that were never sent. They stay in the old workspace. */
  unsent: number;
  records(signal?: AbortSignal): Promise<Uint8Array>;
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

export interface CollectionComing {
  datasetId: string;
  name: string;
  files: string[];
  savedAtMs: number;
  unsent: number;
  /** Its actions use attached files, which this computer's copy doesn't have. */
  mayHaveFiles: boolean;
  start(signal?: AbortSignal): Promise<CollectionStart>;
}

export interface CollectionPlan {
  coming: CollectionComing[];
  left: CollectionLeft[];
  /** Files of the Collections left behind, except one that a Collection coming along also uses. */
  leave: Set<string>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type Named = {
  path: string;
  datasetId: string | null;
  name: string;
  read: { files: string[]; schemaSql: string; operationSource: string } | null;
  describe(revision: number): DatasetRevision | null;
};

/** Null for a dataset.json that isn't a Collection's. */
async function readNamed(
  rootPath: string,
  path: string,
  files: ReadonlySet<string>,
): Promise<Named | null> {
  const folder = dirname(path) === "." ? "dataset.json" : dirname(path);
  const unreadable = (datasetId: string | null): Named => ({
    path,
    datasetId,
    name: folder,
    read: null,
    describe: () => null,
  });
  const text = await readFile(join(rootPath, path), "utf8");
  if (Buffer.byteLength(text) > DATASET_METADATA_MAX_BYTES) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // It may be a Collection whose file broke, so it is named and not passed over.
    return unreadable(null);
  }
  const datasetId = (value as { datasetId?: unknown } | null)?.datasetId;
  if (typeof datasetId !== "string" || !UUID.test(datasetId)) return null;
  try {
    const definition = parseDatasetDefinition(value, { descriptorPath: path });
    const sources = [definition.schemaPath, definition.operationsPath];
    // A source that stays behind, such as an untracked one, would leave the Collection broken.
    if (!sources.every((source) => files.has(source))) return unreadable(datasetId);
    const [schemaSql, operationSource] = await Promise.all(
      sources.map((source) => readFile(join(rootPath, source), "utf8")),
    );
    return {
      path,
      datasetId,
      name: definition.name,
      read: {
        files: [path, ...sources],
        schemaSql: schemaSql!,
        operationSource: operationSource!,
      },
      describe: (revision) =>
        describeDatasetRevision({
          definition,
          revision,
          schemaSql: schemaSql!,
          operationSource: operationSource!,
        }),
    };
  } catch {
    return unreadable(datasetId);
  }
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
  const files = new Set(paths);
  const named = (
    await Promise.all(
      paths.filter(isDatasetDescriptor).map((path) => readNamed(rootPath, path, files)),
    )
  ).filter((entry) => entry !== null);
  const plan: CollectionPlan = { coming: [], left: [], leave: new Set() };
  if (named.length === 0) return plan;
  const leave = (entry: Named, reason: CollectionLeftReason) => {
    plan.left.push({ name: entry.name, reason });
    for (const path of entry.read?.files ?? [entry.path]) plan.leave.add(path);
  };
  const times = new Map<string, number>();
  for (const { datasetId } of named)
    if (datasetId) times.set(datasetId, (times.get(datasetId) ?? 0) + 1);
  const notMoved = await source.notMoved().catch(() => null);
  signal?.throwIfAborted();
  for (const entry of named) {
    const { datasetId, read } = entry;
    if (datasetId === null) leave(entry, "rules");
    else if (times.get(datasetId)! > 1) leave(entry, "duplicate");
    else if (notMoved === null) leave(entry, "failed");
    else if (notMoved.has(datasetId)) leave(entry, "not-moved");
    else {
      const kept = await source.kept(datasetId).catch(() => "failed" as const);
      signal?.throwIfAborted();
      if (kept === null) leave(entry, "no-copy");
      else if (typeof kept === "string") leave(entry, kept);
      else if (kept.archived) leave(entry, "archived");
      else if (
        read === null ||
        entry.describe(kept.revision.revision)?.revisionSha256 !== kept.revision.revisionSha256
      )
        leave(entry, "rules");
      else
        plan.coming.push({
          datasetId,
          name: entry.name,
          files: read.files,
          savedAtMs: kept.savedAtMs,
          unsent: kept.unsent,
          mayHaveFiles: /\bfiles\b/u.test(read.operationSource),
          start: async (startSignal) => ({
            revision: kept.revision,
            schemaSql: read.schemaSql,
            operationSource: read.operationSource,
            records: await kept.records(startSignal),
          }),
        });
    }
  }
  for (const { files: used } of plan.coming) for (const path of used) plan.leave.delete(path);
  return plan;
}
