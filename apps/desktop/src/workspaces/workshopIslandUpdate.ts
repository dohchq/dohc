import { ISLAND_APP_ROOT } from "../ipc/bridgeConstants";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { MembersResult } from "@dohc/cli/members";
import type { OwnerAppPublicationResult, StagedAppSummary } from "@dohc/cli/app-publication";
import { liveDocumentKindForPath } from "@dohc/workspace-contracts/live-documents";
import { shareViewIsPresent } from "./shareViewMarker";

type World = Record<string, unknown>;

/** One island a dohc build shipped, as releases.json records it. */
export interface IslandRelease {
  id: number;
  notes: string[];
  /** collectionKey of its Collection rules. */
  collection: string;
  /** world.json as it shipped, so an update knows which words the player changed. */
  world: World;
  /** Each shipped file, by its path in the island folder, to islandFileHash of its bytes. */
  files: Record<string, string>;
}

export type IslandUpdateResult = Extract<OwnerAppPublicationResult, { kind: "islandUpdate" }>;
type Available = IslandUpdateResult & { state: "available"; finish: boolean };
export interface IslandWrite {
  path: string;
  bytes: Uint8Array;
  // The bytes the write replaces, or undefined for a new file.
  before: Uint8Array | undefined;
}

/** The island folder's files that are dohc's bookkeeping, not the island. Play and Add leave them out. */
export const ISLAND_BOOKKEEPING = new Set(["releases.json", "migrations"]);
const WORLD = "world.json";
export const UNRECOGNIZED =
  "This island's Collection rules didn't come from this version of dohc, so dohc can't tell what changed. Update dohc, or play a new island.";
export const CRATE_OPEN =
  "A crate is open, and this update changes world.json, which would turn off par for it. Finish the crate first, then update.";
const INVALID_WORLD =
  "world.json isn't valid JSON, so dohc can't keep your words. Fix it, or restore it from History, then update.";

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
/** SHA-256 of a file's text with CRLF read as LF, so a copy saved on Windows still matches. */
export const islandFileHash = (bytes: Uint8Array) =>
  sha256(Buffer.from(bytes).toString("utf8").replaceAll("\r\n", "\n"));
/** A Collection's rules, without its revision number, which counts this workspace's approvals. */
export const collectionKey = (revision: {
  definitionSha256: string;
  schemaSha256: string;
  operationsSha256: string;
}) =>
  sha256(
    JSON.stringify([revision.definitionSha256, revision.schemaSha256, revision.operationsSha256]),
  );

const isObject = (value: unknown): value is World =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// A key the player left as it shipped follows the release, and one they changed, added or removed stays theirs.
export function mergeWorld(base: World, mine: World, next: World): World {
  // Object.fromEntries keeps a word named __proto__ as a word, where assigning it would set the prototype.
  return Object.fromEntries(
    [...new Set([...Object.keys(next), ...Object.keys(mine)])]
      .map((key) => {
        const [was, is, will] = [base[key], mine[key], next[key]];
        const value =
          key === "words" && isObject(was) && isObject(is) && isObject(will)
            ? mergeWorld(was, is, will)
            : isDeepStrictEqual(is, was)
              ? will
              : is;
        return [key, value] as const;
      })
      .filter(([, value]) => value !== undefined),
  );
}

const inline = (value: unknown): string =>
  isObject(value) && Object.keys(value).length
    ? `{ ${Object.entries(value)
        .map(([key, entry]) => `${JSON.stringify(key)}: ${inline(entry)}`)
        .join(", ")} }`
    : JSON.stringify(value);
/** world.json in the shipped layout: one word to a line. */
export function formatWorld(world: World): string {
  const lines = Object.entries(world).map(([key, value]) =>
    key === "words" && isObject(value)
      ? `  "words": {\n${Object.entries(value)
          .map(([word, kind]) => `    ${JSON.stringify(word)}: ${inline(kind)}`)
          .join(",\n")}\n  }`
      : `  ${JSON.stringify(key)}: ${inline(value)}`,
  );
  return `{\n${lines.join(",\n")}\n}\n`;
}

/**
 * What updating an installed island to the last release takes, or null when it is that release. The approved
 * Collection names the releases it could be; the installed files pick the closest, and the later one on a tie.
 */
export function planIslandUpdate(input: {
  releases: readonly IslandRelease[];
  migrations: ReadonlyMap<number, string>;
  approved: string;
  installed: ReadonlyMap<string, Uint8Array>;
  shipped: ReadonlyMap<string, Uint8Array>;
}): { status: Available; writes: IslandWrite[]; migration: string | null } | null {
  const { releases, installed, shipped } = input;
  const target = releases.at(-1)!;
  const hashes = new Map([...installed].map(([path, bytes]) => [path, islandFileHash(bytes)]));
  // A missing new file also matches the release before it existed, even if the player edited every changed file.
  const paths = Object.keys(target.files);
  const matching = (release: IslandRelease) =>
    paths.filter((path) => hashes.get(path) === release.files[path]).length;
  const base = releases
    .filter((release) => release.collection === input.approved)
    .reduce<IslandRelease | undefined>(
      (best, release) => (!best || matching(release) >= matching(best) ? release : best),
      undefined,
    );
  if (base === target) return null;
  const status = (fields: Partial<Available>): Available => ({
    kind: "islandUpdate",
    state: "available",
    finish: false,
    notes: [],
    changed: [],
    ...fields,
  });
  if (!base) return { status: status({ refusal: UNRECOGNIZED }), writes: [], migration: null };

  const writes: IslandWrite[] = [];
  const changed: string[] = [];
  for (const [path, hash] of Object.entries(target.files)) {
    const mine = hashes.get(path);
    // A Markdown file is a live document, which a file write can't replace, so it stays as the player has it.
    if (path === WORLD || mine === hash || liveDocumentKindForPath(path) !== null) continue;
    // A shipped file the player deleted counts too, since the update brings it back.
    if (mine !== base.files[path]) changed.push(path);
    writes.push({ path, bytes: shipped.get(path)!, before: installed.get(path) });
  }
  const finish = writes.length === 0;
  const notes = releases.slice(releases.indexOf(base) + 1).flatMap((release) => release.notes);
  const installedWorld = installed.get(WORLD);
  let world: World | undefined;
  try {
    if (installedWorld) world = JSON.parse(Buffer.from(installedWorld).toString("utf8"));
  } catch {}
  if (installedWorld && !isObject(world))
    return {
      status: status({ finish, notes, changed, refusal: INVALID_WORLD }),
      writes: [],
      migration: null,
    };
  const merged =
    !world || isDeepStrictEqual(world, base.world)
      ? shipped.get(WORLD)!
      : isDeepStrictEqual(mergeWorld(base.world, world, target.world), world)
        ? installedWorld!
        : Buffer.from(formatWorld(mergeWorld(base.world, world, target.world)));
  if (islandFileHash(merged) !== hashes.get(WORLD))
    writes.push({ path: WORLD, bytes: merged, before: installedWorld });
  const migration = releases
    .slice(releases.indexOf(base), -1)
    .flatMap((release) => input.migrations.get(release.id) ?? [])
    .join("\n");
  return {
    status: status({ finish, notes, changed }),
    writes,
    migration: migration || null,
  };
}

async function readOptional(path: string): Promise<Uint8Array | undefined> {
  try {
    return await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Checks for, or applies, an update of a workspace's island to the one this build ships. Applying writes the
 * island's files, and the migration when its Collection changes, then stages them for the person's review.
 */
export function createIslandUpdate<Operation extends { workspace: { rootPath: string } }>(deps: {
  exampleRoot: string;
  /** The rules the island's Collection runs now, or null when it has none here. */
  approvedCollection(
    operation: Operation,
    datasetId: string,
  ): Promise<Parameters<typeof collectionKey>[0] | null>;
  crateOpen(operation: Operation, datasetId: string): Promise<boolean>;
  /** Why this workspace can't take an update now: its version, members, or this computer. */
  refusal(operation: Operation): Promise<string | undefined>;
  /** Writes the files under the island folder as one change in History. */
  write(operation: Operation, files: readonly IslandWrite[]): Promise<void>;
}) {
  return async (
    operation: Operation,
    apply: boolean,
    stage: (migrations?: Record<string, string>) => Promise<StagedAppSummary>,
  ): Promise<IslandUpdateResult> => {
    const example = (path: string) => readFile(join(deps.exampleRoot, path));
    const { releases } = JSON.parse((await example("releases.json")).toString("utf8")) as {
      releases: IslandRelease[];
    };
    const paths = Object.keys(releases.at(-1)!.files);
    const island = join(operation.workspace.rootPath, ISLAND_APP_ROOT);
    const installed = new Map<string, Uint8Array>();
    for (const path of paths) {
      const bytes = await readOptional(join(island, path));
      if (bytes) installed.set(path, bytes);
    }
    const { datasetId } = JSON.parse((await example("dataset.json")).toString("utf8")) as {
      datasetId: string;
    };
    const approved = installed.has("app.publish.json")
      ? await deps.approvedCollection(operation, datasetId)
      : null;
    if (!approved) return { kind: "islandUpdate", state: "none" };
    const migrations = new Map<number, string>();
    for (const release of releases) {
      const sql = await readOptional(join(deps.exampleRoot, "migrations", `${release.id}.sql`));
      if (sql) migrations.set(release.id, Buffer.from(sql).toString("utf8"));
    }
    const shipped = new Map(
      await Promise.all(paths.map(async (path) => [path, await example(path)] as const)),
    );
    const plan = planIslandUpdate({
      releases,
      migrations,
      approved: collectionKey(approved),
      installed,
      shipped,
    });
    if (!plan) return { kind: "islandUpdate", state: "current" };
    const refusal =
      plan.status.refusal ??
      (await deps.refusal(operation)) ??
      (plan.writes.some((write) => write.path === WORLD) &&
      (await deps.crateOpen(operation, datasetId))
        ? CRATE_OPEN
        : undefined);
    const status: Available = { ...plan.status, ...(refusal ? { refusal } : {}) };
    if (!apply) return status;
    if (refusal) throw new Error(refusal);
    const writes = [...plan.writes];
    const migrationPath = `migrations/update-to-${releases.at(-1)!.id}.sql`;
    if (plan.migration) {
      const bytes = Buffer.from(plan.migration);
      const before = await readOptional(join(island, migrationPath));
      if (!before || sha256(before) !== sha256(bytes))
        writes.push({ path: migrationPath, bytes, before });
    }
    if (writes.length) await deps.write(operation, writes);
    const staged = await stage(
      plan.migration
        ? { [`${ISLAND_APP_ROOT}/dataset.json`]: `${ISLAND_APP_ROOT}/${migrationPath}` }
        : undefined,
    );
    return { ...status, stage: staged };
  };
}

type IslandWorkspace = { shareView?: unknown; remote?: unknown; pausedRemote?: unknown };

export type IslandUpdateChecks<Operation> = {
  appCompilerRefusal(): Promise<string | undefined>;
  readMembers(operation: Operation): Promise<MembersResult>;
  activeVersion(operation: Operation): Promise<string>;
};

/** Why Workshop Island can't be updated in this workspace now, or undefined when it can. */
export async function workshopIslandUpdateRefusal<Operation extends { workspace: IslandWorkspace }>(
  deps: IslandUpdateChecks<Operation>,
  operation: Operation,
): Promise<string | undefined> {
  if ((await deps.appCompilerRefusal()) !== undefined)
    return "Workshop Island needs local apps, which this computer can't run.";
  const { workspace } = operation;
  if (shareViewIsPresent(workspace.shareView))
    return "Workshop Island can only be updated in your own workspace without other members.";
  if (workspace.remote || workspace.pausedRemote) {
    const members = await deps.readMembers(operation);
    if (
      members.status !== "ready" ||
      members.view.people.some((person) => person.state === "active" && person.role !== "owner")
    ) {
      return "Workshop Island can only be updated in your own workspace without other members.";
    }
  }
  if ((await deps.activeVersion(operation)) !== "main")
    return "Switch to Main to update Workshop Island.";
  return undefined;
}
