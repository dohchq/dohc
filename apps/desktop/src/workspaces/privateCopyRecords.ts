import { randomUUID } from "node:crypto";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PrivateCopyRecords } from "@dohc/workspace-contracts/private-copy";
import { parseDatasetRevision } from "@dohc/security-contract/dataset";
import { z } from "zod";
import { atomicWriteFile } from "../atomicReplaceFile";
import {
  namedCollections,
  type CollectionSource,
  type CollectionStart,
  type NamedCollection,
} from "./copyWorkspaceCollections";
import type { LocalDatasetHost } from "./localDatasetHost";
import { localStateFolder, type LocalStateWorkspace } from "./workspaceLocalState";

// The records in a private copy: what each of the workspace's Collections held
// when dohc made the copy or last updated it. They are an ordinary SQLite
// database, which any tool can read, beside the approved rules they fit, which
// dohc-dev needs to start an app from them. Nothing carries them back.

const FOLDER = "records";
const RULES = "rules.json";

// A database, what SQLite puts beside it, and new rules not yet in place.
const OWN_FILE =
  /^(?:records-[0-9a-f]{8}\.sqlite(?:-journal|-wal|-shm)?|rules\.json\.tmp-\d+-[0-9a-f-]{36})$/u;

const Rules = z.object({
  version: z.literal(1),
  name: z.string().min(1),
  // The database beside this file that these rules fit.
  file: z.string().regex(/^records-[0-9a-f]{8}\.sqlite$/u),
  savedAtMs: z.number().int().nonnegative(),
  revision: z.unknown().transform((value) => parseDatasetRevision(value)),
  schemaSql: z.string(),
  operationSource: z.string(),
});
const readRules = async (folder: string) =>
  Rules.parse(JSON.parse(await readFile(join(folder, RULES), "utf8")));

/** Where a workspace's Collections keep their records, as this computer can read them. */
export interface WorkspaceCollections {
  /** The workspace's own store, or null when it has none. */
  local: Pick<
    LocalDatasetHost,
    "keptDatasetIds" | "transferStatus" | "approvedArtifacts" | "copyRecords"
  > | null;
  /** Whether the workspace has a server. A Collection can go to it before the workspace does. */
  synced: boolean;
  /** This computer's copy of a Collection on that server. */
  server: CollectionSource["kept"];
}

type Read = { start: CollectionStart; savedAtMs: number };

/**
 * One Collection's records. Null when the workspace holds none, as before anyone
 * approved it. Two folders can name the same Collection, as after copying one.
 */
async function read(
  datasetId: string,
  folders: readonly NamedCollection[],
  { local, synced, server }: WorkspaceCollections,
  nowMs: number,
): Promise<Read | null> {
  const here = local?.keptDatasetIds().includes(datasetId) === true;
  if (here && local.transferStatus(datasetId)?.state !== "imported") {
    if (!local.approvedArtifacts(datasetId).active) throw new Error("It is archived.");
    return { start: await local.copyRecords({ datasetId }), savedAtMs: nowMs };
  }
  if (!here && !synced) return null;
  const kept = await server(datasetId);
  if (kept === "signed-out")
    throw new Error("Sign in to the account that synced this workspace to read its records.");
  if (kept === null)
    throw new Error("This computer has no copy of its records. Open it in dohc first.");
  if (kept.archived) throw new Error("It is archived.");
  // That copy keeps the approved operations only as dohc compiled them.
  const { revision, revisionSha256 } = kept.revision;
  const files = folders.find(
    (at) => at.describe(revision)?.revisionSha256 === revisionSha256,
  )?.read;
  if (!files) throw new Error("Its files have changes nobody approved yet.");
  const { bytes, savedAtMs } = await kept.records(new AbortController().signal);
  return { start: { revision: kept.revision, ...files, records: bytes }, savedAtMs };
}

/**
 * Saves new records beside the old ones. Replacing rules.json switches to them,
 * so wherever this stops, it names a database that fits it.
 */
async function store(folder: string, { start, savedAtMs }: Read): Promise<void> {
  const { records, ...rules } = start;
  const file = `records-${randomUUID().slice(0, 8)}.sqlite`;
  const { name } = rules.revision.definition;
  const database = join(folder, file);
  try {
    await writeFile(database, records, { mode: 0o600, flush: true });
    await atomicWriteFile(
      join(folder, RULES),
      `${JSON.stringify({ version: 1, name, file, savedAtMs, ...rules } satisfies z.input<typeof Rules>)}\n`,
    );
  } catch (error) {
    const named = await readRules(folder).then(
      (now) => now.file,
      ({ code }: NodeJS.ErrnoException) => (code === "ENOENT" ? null : undefined),
    );
    // The switch happened, but the disk didn't confirm it. The old database
    // stays until an update that does, since a power cut can bring its rules back.
    if (named === file) return;
    if (named !== undefined) await rm(database, { force: true }).catch(() => undefined);
    throw error;
  }
  // Only what dohc made here. Windows keeps a database that something has open,
  // and an update that stopped leaves its own, so the next one removes those.
  for (const old of await readdir(folder))
    if (OWN_FILE.test(old) && !old.startsWith(file))
      await rm(join(folder, old), { force: true }).catch(() => undefined);
}

/**
 * Takes the workspace's records as they are now. The copy keeps the ones it had
 * for a Collection that brings none, since they may be the last, and says so.
 */
export async function takeRecords(
  copy: LocalStateWorkspace,
  workspace: {
    rootPath: string;
    paths: readonly string[];
    collections: () => Promise<WorkspaceCollections>;
  },
  nowMs: number,
): Promise<PrivateCopyRecords> {
  // Never where a link leads: the folder is one an agent can write in.
  const own = (name: string) =>
    localStateFolder(copy, name, {
      path: `.dohc/local/${name}`,
      lead: "dohc could not copy this workspace's records.",
    });
  const folder = await own(FOLDER);
  const recordsLeftOut: PrivateCopyRecords["recordsLeftOut"] = [];
  const seen = new Set<string>();
  const absent = new Set<string>();
  let collections: Promise<WorkspaceCollections> | undefined;
  const named = await namedCollections(workspace.rootPath, workspace.paths);
  for (const { datasetId, name } of named) {
    if (datasetId === null) {
      recordsLeftOut.push({ name, reason: "Its dataset.json can't be read." });
      continue;
    }
    if (seen.has(datasetId)) continue;
    seen.add(datasetId);
    try {
      // A store that won't open is the reason for each Collection.
      const found = await read(
        datasetId,
        named.filter((other) => other.datasetId === datasetId),
        await (collections ??= workspace.collections()),
        nowMs,
      );
      if (found) await store(await own(`${FOLDER}/${datasetId}`), found);
      else absent.add(datasetId);
    } catch (error) {
      recordsLeftOut.push({
        name,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const records: PrivateCopyRecords["records"] = [];
  for (const datasetId of await readdir(folder)) {
    const rules = await readRules(join(folder, datasetId)).catch(() => null);
    if (!rules) continue;
    const { name, savedAtMs } = rules;
    records.push({ name, file: join(folder, datasetId, rules.file), savedAtMs });
    if (!seen.has(datasetId) || absent.has(datasetId))
      recordsLeftOut.push({ name, reason: "dohc found no records for it in the workspace now." });
  }
  return {
    records: records.sort((a, b) => a.name.localeCompare(b.name)),
    recordsLeftOut: recordsLeftOut.sort((a, b) => a.name.localeCompare(b.name)),
  };
}

/** The records a copy holds for a Collection, or null when it holds none. */
export async function copiedRecords(rootPath: string, datasetId: string): Promise<Read | null> {
  const folder = join(rootPath, ".dohc", "local", FOLDER, datasetId);
  for (let attempt = 0; ; attempt++) {
    try {
      const { file, savedAtMs, revision, schemaSql, operationSource } = await readRules(folder);
      const records = await readFile(join(folder, file));
      return { start: { revision, schemaSql, operationSource, records }, savedAtMs };
    } catch (error) {
      const { code, path } = error as NodeJS.ErrnoException;
      if (code === "ENOENT" && path === join(folder, RULES)) return null;
      // An update may have replaced the database just now.
      if (code === "ENOENT" && attempt === 0) continue;
      throw new Error(
        "This private copy's records can't be read. Run dohc copy update to take them again.",
        { cause: error },
      );
    }
  }
}
