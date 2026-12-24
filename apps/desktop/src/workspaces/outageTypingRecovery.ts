import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { decodeStateVector } from "yjs";
import type {
  CaptureRecoveryImportParams,
  CaptureRecoveryImportResult,
} from "@dohc/workspace-engine-client";
import { classifyEngineFilePathForRead } from "@dohc/security-contract/engine-path-floor";
import { liveDocumentKindForPath } from "@dohc/workspace-contracts/live-documents";
import { retryWhileWindowsBusy } from "../atomicReplaceFile";

const attribution = z
  .object({
    actorKind: z.enum(["human", "agent", "automation"]),
    onBehalfOf: z.string().optional(),
    depth: z.number().int().nonnegative().optional(),
    run: z.object({ claimId: z.string(), automationName: z.string() }).strict().optional(),
    agentRunId: z.string().optional(),
  })
  .strict();
const checkpointSchema = z
  .object({
    version: z.literal(2),
    checkpointId: z.string().min(1),
    workspaceId: z.string().min(1),
    versionId: z.string().min(1),
    objectId: z.string().min(1),
    path: z.string().min(1),
    expectedClaimId: z.string().nullable(),
    expectedStateVectorSha256: z.string().regex(/^[a-f0-9]{64}$/),
    expectedDiskSha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
    text: z.string(),
    updateBase64: z.string(),
    admittedBaseBase64: z.string(),
    updates: z
      .array(
        z
          .object({
            requestId: z.string().min(1),
            updateBase64: z.string(),
            actorOriginId: z.string().optional(),
            attribution: attribution.optional(),
          })
          .strict(),
      )
      .max(4096),
  })
  .strict();
export type OutageTypingCheckpoint = z.infer<typeof checkpointSchema>;
export type TypingRecoveryFailure = {
  kind: "checkpoint" | "import";
  path: string;
  detail: string;
  checkpointId?: string;
  reason?: "author-refused" | "invalid-author" | "history-missing";
};
export function typingRecoveryFailure(
  kind: "checkpoint" | "import",
  path: string,
  error: unknown,
): TypingRecoveryFailure {
  const detail = String(error);
  const reason = /remote-human-author/.test(detail)
    ? "author-refused"
    : /invalid-author/.test(detail)
      ? "invalid-author"
      : /object-history-missing/.test(detail)
        ? "history-missing"
        : undefined;
  return { kind, path, detail, ...(reason ? { reason } : {}) };
}
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
export function typingRecoveryStateVectorSha256(vector: Uint8Array): string {
  const entries = [...decodeStateVector(vector)].sort(([left], [right]) => left - right);
  const bytes: number[] = [];
  const append = (value: number) => {
    while (value >= 128) {
      bytes.push((value % 128) + 128);
      value = Math.floor(value / 128);
    }
    bytes.push(value);
  };
  append(entries.length);
  for (const [client, clock] of entries) {
    append(client);
    append(clock);
  }
  return createHash("sha256").update(new Uint8Array(bytes)).digest("hex");
}
const checkpointName = (c: OutageTypingCheckpoint) =>
  digest(JSON.stringify(["outage", c.workspaceId, c.versionId, c.objectId, c.checkpointId])) +
  ".json";
const fileRevisions = new Map<string, number>();
const fileWrites = new Map<string, Promise<unknown>>();
function withCheckpointFile<T>(file: string, operation: () => Promise<T>): Promise<T> {
  const pending = (fileWrites.get(file) ?? Promise.resolve())
    .catch(() => undefined)
    .then(operation);
  fileWrites.set(file, pending);
  return pending.finally(() => {
    if (fileWrites.get(file) === pending) fileWrites.delete(file);
  });
}
export async function writeTypingCheckpoint(
  directory: string,
  checkpoint: OutageTypingCheckpoint,
): Promise<void> {
  const file = join(directory, checkpointName(checkpoint));
  const revision = (fileRevisions.get(file) ?? 0) + 1;
  fileRevisions.set(file, revision);
  return withCheckpointFile(file, async () => {
    checkpointSchema.parse(checkpoint);
    if (classifyEngineFilePathForRead(checkpoint.path, process.platform).kind !== "tracked")
      throw new Error("This path cannot enter draft recovery.");
    await mkdir(directory, { recursive: true });
    const content = JSON.stringify(checkpoint);
    const temporary = join(directory, checkpointName(checkpoint) + "." + randomUUID() + ".tmp");
    try {
      await writeFile(temporary, content, {
        encoding: "utf8",
        flag: "wx",
        flush: true,
        mode: 0o600,
      });
      if (fileRevisions.get(file) === revision) renameSync(temporary, file);
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  });
}
/** A record dohc cannot use, of this workspace or of none it still names. Its file stays where it is. */
export type DamagedTypingCheckpoint = {
  file: string;
  content: string;
  /** The file's name, because the id inside cannot be trusted. */
  checkpointId: string;
  path: string;
  text: string | null;
};
// What a record cut off or altered on disk still says. Quotes inside kept text
// are escaped, so a name only matches the record's own field.
function brokenRecord(content: string): Record<string, unknown> {
  const field = (name: string): unknown => {
    const opening = new RegExp(`"${name}"\\s*:\\s*"`).exec(content);
    if (!opening) return undefined;
    const start = opening.index + opening[0].length;
    // Scanned by hand: a pattern overflows on the megabytes a text can hold.
    let end = start;
    while (end < content.length && content[end] !== '"') end += content[end] === "\\" ? 2 : 1;
    // Cut off inside the value. A part of it must not pass for all of it.
    if (end >= content.length) return undefined;
    try {
      return JSON.parse(`"${content.slice(start, end)}"`);
    } catch {
      return undefined;
    }
  };
  const version = /"version"\s*:\s*(\d+)\b/.exec(content)?.[1];
  return {
    version: version === undefined ? undefined : Number(version),
    workspaceId: field("workspaceId"),
    path: field("path"),
    text: field("text"),
  };
}
function parseRecord(content: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(content);
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return brokenRecord(content);
  }
}
/**
 * The workspace's records, each file on its own: one dohc cannot use goes to
 * `damaged`, and one it could not read to `unread`, without stopping the rest.
 */
export async function readTypingCheckpoints(
  directory: string,
  workspaceId: string,
  {
    damaged,
    unread,
  }: {
    damaged?: (row: DamagedTypingCheckpoint) => void;
    unread?: (error: unknown) => void;
  } = {},
): Promise<{ file: string; content: string; checkpoint: OutageTypingCheckpoint }[]> {
  const names = await readdir(directory).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return [];
    throw e;
  });
  const rows = [];
  for (const name of names) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const file = join(directory, name);
    let content: string;
    try {
      content = await retryWhileWindowsBusy(() => readFile(file, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") unread?.(error);
      continue;
    }
    const raw = parseRecord(content);
    // Set-aside drafts share this folder, as version 1. A record that no longer
    // says its version or workspace may be this one's, so it is not passed over.
    if (raw.version !== undefined && raw.version !== 2) continue;
    if (raw.workspaceId !== undefined && raw.workspaceId !== workspaceId) continue;
    const parsed = checkpointSchema.safeParse(raw);
    if (
      parsed.success &&
      checkpointName(parsed.data) === name &&
      classifyEngineFilePathForRead(parsed.data.path, process.platform).kind === "tracked"
    ) {
      rows.push({ file, content, checkpoint: parsed.data });
      continue;
    }
    damaged?.({
      file,
      content,
      checkpointId: name.slice(0, 64),
      path: typeof raw.path === "string" ? raw.path : name,
      text: typeof raw.text === "string" ? raw.text : null,
    });
  }
  return rows;
}
export async function retireTypingCheckpoint(row: {
  file: string;
  content: string;
}): Promise<void> {
  return withCheckpointFile(row.file, async () => {
    let current: string;
    try {
      current = readFileSync(row.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (current === row.content) rmSync(row.file, { force: true });
  });
}
export async function importTypingCheckpoints(
  directory: string,
  workspaceId: string,
  importer: (input: CaptureRecoveryImportParams) => Promise<CaptureRecoveryImportResult>,
  failure: (failure: TypingRecoveryFailure) => void,
  refresh: (path: string, checkpointId: string, result: CaptureRecoveryImportResult) => void,
): Promise<void> {
  const rows = await readTypingCheckpoints(directory, workspaceId, {
    damaged: ({ path, checkpointId }) =>
      failure({
        kind: "import",
        path,
        detail: "Invalid typing recovery record.",
        checkpointId,
      }),
    unread: (error) => failure({ kind: "import", path: "", detail: String(error) }),
  });
  for (const row of rows) {
    if (
      [...checkpoints.values()].some(
        (owner) =>
          owner.workspaceId === workspaceId &&
          owner.identity?.checkpointId === row.checkpoint.checkpointId,
      )
    )
      continue;
    let result: CaptureRecoveryImportResult;
    try {
      if (
        Buffer.byteLength(row.checkpoint.text) > 16 * 1024 * 1024 ||
        row.checkpoint.updates.reduce(
          (n, u) => n + Buffer.from(u.updateBase64, "base64").length,
          0,
        ) >
          32 * 1024 * 1024
      )
        throw new Error("Typing recovery record exceeds its limit.");
      const {
        version: _version,
        checkpointId: _checkpointId,
        workspaceId: _workspace,
        updateBase64: stateBase64,
        ...input
      } = row.checkpoint;
      result = await importer({
        ...input,
        stateBase64: liveDocumentKindForPath(input.path) === "scene" ? stateBase64 : "",
      });
      if (result.committed !== true) throw new Error("Recovery was not committed.");
    } catch (error) {
      failure({
        ...typingRecoveryFailure("import", row.checkpoint.path, error),
        checkpointId: row.checkpoint.checkpointId,
      });
      continue;
    }
    refresh(row.checkpoint.path, row.checkpoint.checkpointId, result);
    await retireTypingCheckpoint(row).catch((error) => {
      console.warn(
        "[desktop] typing recovery checkpoint cleanup failed",
        row.checkpoint.path,
        error,
      );
    });
  }
}

export function writeTypingCheckpointSync(
  directory: string,
  checkpoint: OutageTypingCheckpoint,
): void {
  checkpointSchema.parse(checkpoint);
  if (classifyEngineFilePathForRead(checkpoint.path, process.platform).kind !== "tracked")
    throw new Error("This path cannot enter draft recovery.");
  const file = join(directory, checkpointName(checkpoint));
  mkdirSync(directory, { recursive: true });
  const temporary = file + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temporary, JSON.stringify(checkpoint), {
      encoding: "utf8",
      flag: "wx",
      flush: true,
      mode: 0o600,
    });
    renameSync(temporary, file);
    fileRevisions.set(file, (fileRevisions.get(file) ?? 0) + 1);
  } finally {
    rmSync(temporary, { force: true });
  }
}
type CheckpointOwner = {
  workspaceId: string;
  flush: () => Promise<void>;
  pending: () => boolean;
  identity?: { checkpointId: string; path: string };
  flushSync?: () => void;
  unresolved: () => boolean;
};
const checkpoints = new Map<object, CheckpointOwner>();
export function registerTypingCheckpoint(
  workspaceId: string,
  flush: () => Promise<void>,
  pending: () => boolean = () => true,
  identity?: CheckpointOwner["identity"],
  flushSync?: () => void,
  unresolved: () => boolean = pending,
): () => void {
  const token = {};
  checkpoints.set(token, { workspaceId, flush, pending, identity, flushSync, unresolved });
  return () => checkpoints.delete(token);
}
export async function flushTypingCheckpoints(workspaceId?: string): Promise<void> {
  const results = await Promise.allSettled(
    [...checkpoints.values()]
      .filter((c) => workspaceId === undefined || c.workspaceId === workspaceId)
      .map((c) => c.flush()),
  );
  const failure = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failure) throw failure.reason;
}
export function flushTypingCheckpointsSync(workspaceId?: string): void {
  let failure: unknown;
  for (const checkpoint of checkpoints.values()) {
    if (workspaceId !== undefined && checkpoint.workspaceId !== workspaceId) continue;
    try {
      checkpoint.flushSync?.();
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure) throw failure;
}
export function hasUnresolvedTypingCheckpoints(): boolean {
  return [...checkpoints.values()].some((c) => c.pending());
}
export function isTypingSessionUnresolved(workspaceId: string, path: string): boolean {
  return [...checkpoints.values()].some(
    (c) => c.workspaceId === workspaceId && c.identity?.path === path && c.unresolved(),
  );
}
