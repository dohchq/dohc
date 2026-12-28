import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { resolveEffectivePolicy } from "@dohc/security-contract/effective-policy";
import { classifyEngineFilePath } from "@dohc/security-contract/engine-path-floor";
import {
  VERSIONED_METHOD,
  type EngineTransport,
  type JsonValue,
  type Request,
  type Response,
} from "@dohc/workspace-engine-client";
import { VersionedLoopbackEngine } from "@dohc/workspace-engine-client/testing";
import { scanWorkspaceFilesTolerant } from "@dohc/workspace-fs";
import { identityOf } from "../workspaces/folderIdentity";
import { readDiskContent } from "../workspaces/workspaceEngineCapture";
import {
  policyAdmitsNewPath,
  readWorkspaceEnginePolicy,
} from "../workspaces/workspaceEnginePolicyFile";

type JsonObject = { [key: string]: JsonValue | undefined };

/**
 * The daemon's disk side, in front of a `VersionedLoopbackEngine`.
 *
 * The Rust daemon, not the desktop capture chain, reads and writes the
 * workspace folder. The loopback models only the store, so this fake adds the
 * disk half the daemon owns, with the daemon's rules:
 *
 * - `capture.flush` and `capture.reconcile` scan the root and ingest every
 *   policy-tracked path into the active version (text, binary, and secret
 *   files by the same classification as `readDiskTextState`), retiring paths
 *   the store tracks that the disk no longer holds. A path under a live
 *   `ydoc.open` lease is left alone, as `ensure_capture_target_not_leased`
 *   does. The store's content-equality no-op keeps bytes the chain itself
 *   just wrote from becoming a second moment.
 * - `versions.setActive` ingests the outgoing version first (the fence), then
 *   rewrites the folder to the incoming version's text, binary, and secret
 *   heads and removes paths the incoming version lacks.
 * - `versionedText.merge` and `secrets.apply` into the active version, and
 *   a conflict resolution, rewrite the affected path.
 *
 * Every rewrite is the daemon's own write, so the next ingest of the path
 * sees content equal to the head and records nothing.
 */
export interface FakeDaemonCapture {
  // Answers the methods the daemon's disk side owns; null for every other.
  sendRequest(request: Request): Promise<Response | null>;
  // The paths currently held by a live Y.Doc session, keyed by session id.
  readonly leases: Map<string, string>;
}

// `.env` has no text media type, so the capture's text reader would class it
// as binary. The secret rule is the daemon's: a regular file whose bytes
// round-trip through UTF-8 is secret text.
async function readSecret(
  absolute: string,
): Promise<{ kind: "text"; text: string } | { kind: "absent" } | { kind: "other" }> {
  try {
    const info = await lstat(absolute);
    if (info.isSymbolicLink() || !info.isFile()) return { kind: "other" };
    const bytes = await readFile(absolute);
    const text = bytes.toString("utf8");
    if (!Buffer.from(text, "utf8").equals(bytes)) return { kind: "other" };
    return { kind: "text", text };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "absent" };
    return { kind: "other" };
  }
}

async function scratchDigest(target: string): Promise<string | null> {
  return lstat(target).then(
    async (info) =>
      info.isFile()
        ? createHash("sha256")
            .update(await readFile(target))
            .digest("hex")
        : "not-a-file",
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    },
  );
}

/**
 * Answers `files.replace`, the desktop's macOS and Windows disk write. The
 * engine checks the path and swaps a temp in, which a scratch disk needs no
 * more than a plain write for.
 */
export async function replaceFileOnScratchDisk(
  rootPath: string,
  loopback: Pick<VersionedLoopbackEngine, "binaryBodyForDigest">,
  request: Request,
): Promise<Response> {
  const params = request.params as Record<string, JsonValue | undefined>;
  const target = join(rootPath, String(params.path));
  const bytes =
    typeof params.sha256 === "string"
      ? loopback.binaryBodyForDigest(String(request.workspace), params.sha256)
      : Buffer.from(String(params.bytesBase64), "base64");
  if (!bytes) throw new Error("file-not-found");
  await mkdir(dirname(target), { recursive: true });
  if (typeof params.sha256 === "string" || typeof params.keepAs === "string") {
    if ((await scratchDigest(target)) !== params.diskSha256)
      throw new Error("conflict-stale-target");
    if (typeof params.keepAs === "string") {
      if (identityOf(await lstat(target, { bigint: true })) !== params.diskIdentity)
        throw new Error("conflict-stale-target");
      const copy = join(dirname(target), params.keepAs);
      if (await scratchDigest(copy)) throw new Error("conflict-stale-target");
      await rename(target, copy);
    }
    await writeFile(target, bytes, { flag: "wx" });
  } else {
    await writeFile(target, bytes);
  }
  return { id: request.id, result: { replaced: true } };
}

/**
 * Answers `files.materializeHeads` as the daemon does: a file gets its head
 * only where the disk still holds the digest the caller approved. A file that
 * changed to anything but its head, a head that is gone, or a folder link on
 * the way to the file refuses the request.
 */
export async function materializeHeadsOnScratchDisk(
  rootPath: string,
  loopback: Pick<VersionedLoopbackEngine, "sendRequest" | "binaryBodyForDigest">,
  request: Request,
): Promise<Response> {
  const files = (
    request.params as {
      files: {
        path: string;
        diskSha256: string | null;
        pull?: { versionId: string; target: string };
      }[];
    }
  ).files;
  const ask = async (method: string, params: JsonObject) =>
    (await loopback.sendRequest({ id: request.id, method, workspace: request.workspace, params }))
      .result as {
      id?: string;
      text?: string;
      sha256?: string;
      contentKind?: string;
    } | null;
  const versionId = (await ask(VERSIONED_METHOD.versionsActive, {}))?.id ?? "main";
  const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
  for (const file of files) {
    const target = join(rootPath, file.path);
    let disk = await scratchDigest(target);
    const head = await ask(VERSIONED_METHOD.textRead, { versionId, path: file.path });
    if (file.pull && file.pull.versionId !== versionId) throw new Error("conflict-stale-target");
    if (file.pull?.target === "delete") {
      if (head || disk === null) continue;
      if (disk !== file.diskSha256) throw new Error("conflict-stale-target");
      await rm(target);
      continue;
    }
    const content =
      head?.contentKind === "binary"
        ? loopback.binaryBodyForDigest(String(request.workspace), String(head.sha256))
        : head?.text;
    if (typeof content !== "string" && !content) throw new Error("conflict-stale-target");
    if (disk === sha256(content)) continue;
    if (
      file.pull &&
      file.diskSha256 === null &&
      disk === "not-a-file" &&
      (await lstat(target)).isDirectory()
    ) {
      if ((await realpath(dirname(target))) !== join(await realpath(rootPath), dirname(file.path)))
        throw new Error("symlink-target");
      await rmdir(target);
      disk = await scratchDigest(target);
    }
    if (disk !== file.diskSha256) throw new Error("conflict-stale-target");
    await mkdir(dirname(target), { recursive: true });
    if ((await realpath(dirname(target))) !== join(await realpath(rootPath), dirname(file.path)))
      throw new Error("symlink-target");
    await writeFile(target, content);
  }
  return { id: request.id, result: { materialized: true } };
}

export function createFakeDaemonCapture(input: {
  rootPath: string;
  workspaceId: string;
  loopback: VersionedLoopbackEngine;
  // The Y.Doc transport, when the suite has one. `ydoc.open` takes a lease
  // on its path and `ydoc.close`/`ydoc.evict` release it, so capture skips
  // the path while a session is live, as the daemon's lease registry does.
  ydoc?: Pick<EngineTransport, "sendRequest">;
  // Answers `capture.moveFile` with a rename on the scratch disk, as the
  // daemon does where the filesystem has a rename that refuses to replace.
  // Off, the lifecycle default answers that no such rename exists.
  nativeMove?: boolean;
}): FakeDaemonCapture {
  const { rootPath, workspaceId, loopback, ydoc, nativeMove } = input;
  async function writeDisk(absolutePath: string, bytes: Uint8Array | string): Promise<void> {
    await mkdir(dirname(absolutePath), { recursive: true });
    await writeFile(absolutePath, bytes);
  }
  const leases = new Map<string, string>();
  const publishedRequests = new Set<string>();
  let nextId = 5_000_000;
  let nextSecretMoment = 1;

  async function call(method: string, params: JsonObject): Promise<JsonValue> {
    const response = await loopback.sendRequest({
      id: nextId++,
      method,
      workspace: workspaceId,
      params: params as JsonValue,
    });
    return response.result;
  }

  async function activeVersionId(): Promise<string> {
    const active = (await call(VERSIONED_METHOD.versionsActive, {})) as {
      id: string;
    } | null;
    if (active) return active.id;
    await call(VERSIONED_METHOD.versionsEnsureMain, {});
    return "main";
  }

  async function listText(
    versionId: string,
  ): Promise<Array<{ path: string; contentKind: "text" | "binary"; sha256: string }>> {
    const files: Array<{ path: string; contentKind: "text" | "binary"; sha256: string }> = [];
    let afterPath: string | undefined;
    do {
      const page = (await call(VERSIONED_METHOD.textList, {
        versionId,
        limit: 500,
        ...(afterPath === undefined ? {} : { afterPath }),
      })) as {
        files: Array<{ path: string; contentKind: "text" | "binary"; sha256: string }>;
        nextAfterPath: string | null;
      };
      files.push(...page.files);
      afterPath = page.nextAfterPath ?? undefined;
    } while (afterPath !== undefined);
    return files;
  }

  async function listSecrets(versionId: string): Promise<string[]> {
    const page = (await call(VERSIONED_METHOD.secretsList, { versionId, limit: 500 })) as {
      secrets: Array<{ path: string }>;
    };
    return page.secrets.map((secret) => secret.path);
  }

  function leased(path: string): boolean {
    return [...leases.values()].includes(path);
  }

  async function ingestPath(versionId: string, path: string): Promise<void> {
    if (leased(path)) return;
    if (classifyEngineFilePath(path).kind === "secret") {
      const secret = await readSecret(join(rootPath, path));
      if (secret.kind === "text") {
        await call(VERSIONED_METHOD.secretsWrite, {
          workspaceId,
          versionId,
          path,
          text: secret.text,
          origin: "local-file",
          momentId: `fake-secret-${nextSecretMoment++}`,
          summary: `Updated ${path.split("/").at(-1)}`,
        });
        return;
      }
      if (secret.kind === "absent") {
        await call(VERSIONED_METHOD.secretsDelete, {
          workspaceId,
          versionId,
          path,
          origin: "local-file",
          momentId: `fake-secret-${nextSecretMoment++}`,
          summary: `Deleted ${path.split("/").at(-1)}`,
        });
      }
      return;
    }
    const disk = await readDiskContent(join(rootPath, path));
    if (disk.kind === "unreadable" || disk.kind === "untracked-content") return;
    const head = (await call(VERSIONED_METHOD.textRead, { versionId, path })) as {
      contentKind: "text" | "binary";
      sha256: string;
      blobSha256?: string;
    } | null;
    if (disk.kind === "absent") {
      if (head) {
        await call(VERSIONED_METHOD.textDelete, { versionId, path, origin: "local-file" });
      }
      return;
    }
    if (head?.contentKind === disk.kind && head.sha256 === disk.sha256) return;
    if (disk.kind === "text") {
      await call(VERSIONED_METHOD.textWrite, {
        versionId,
        path,
        text: disk.text,
        origin: "local-file",
      });
      return;
    }
    await call(VERSIONED_METHOD.binaryWrite, {
      versionId,
      path,
      bytesBase64: Buffer.from(disk.bytes).toString("base64"),
      origin: "local-file",
      summary: `Updated ${path.split("/").at(-1)}`,
    });
  }

  // One pass over the folder into `versionId`: the daemon's reconcile.
  async function ingest(versionId: string): Promise<void> {
    const policy = await readWorkspaceEnginePolicy(rootPath);
    const scan = await scanWorkspaceFilesTolerant(rootPath);
    const onDisk = new Set<string>();
    for (const file of scan.files) {
      const classification = classifyEngineFilePath(file.path).kind;
      if (classification === "ignored") continue;
      if (
        classification === "tracked" &&
        !resolveEffectivePolicy({
          path: file.path,
          filesPolicy: policy.filesPolicy,
          visibilityPolicy: policy.visibilityPolicy,
        }).tracked
      ) {
        continue;
      }
      onDisk.add(file.path);
      if (
        classification === "tracked" &&
        !policyAdmitsNewPath(policy, file.path) &&
        !(await call(VERSIONED_METHOD.textRead, { versionId, path: file.path }))
      ) {
        continue;
      }
      await ingestPath(versionId, file.path);
    }
    for (const file of await listText(versionId)) {
      if (onDisk.has(file.path)) continue;
      await ingestPath(versionId, file.path);
    }
    for (const path of await listSecrets(versionId)) {
      if (onDisk.has(path)) continue;
      await ingestPath(versionId, path);
    }
  }

  async function writeHead(versionId: string, path: string): Promise<void> {
    const head = (await call(VERSIONED_METHOD.textRead, { versionId, path })) as {
      contentKind: "text" | "binary";
      text: string | null;
      sha256: string;
    } | null;
    if (!head) return;
    const disk = await readDiskContent(join(rootPath, path));
    if (disk.kind === "untracked-content" || disk.kind === "unreadable") return;
    if (head.contentKind === "binary") {
      const blob = (await call(VERSIONED_METHOD.binaryRead, { versionId, path })) as {
        bytesBase64: string | null;
      } | null;
      if (!blob?.bytesBase64) return;
      const bytes = Buffer.from(blob.bytesBase64, "base64");
      if (disk.kind === "binary" && disk.sha256 === head.sha256) return;
      await writeDisk(join(rootPath, path), bytes);
      return;
    }
    let text = head.text;
    if (text === null) {
      text = loopback.textBodyForDigest(workspaceId, head.sha256);
      if (text === null) return;
    }
    if (disk.kind === "text" && disk.sha256 === head.sha256) return;
    await writeDisk(join(rootPath, path), text);
  }

  async function writeSecret(versionId: string, path: string): Promise<void> {
    const materialized = (await call(VERSIONED_METHOD.secretsMaterialize, {
      versionId,
      path,
    })) as { text: string | null } | null;
    if (!materialized?.text) return;
    const disk = await readSecret(join(rootPath, path));
    if (disk.kind === "text" && disk.text === materialized.text) return;
    await writeDisk(join(rootPath, path), materialized.text);
  }

  async function removePath(path: string): Promise<void> {
    try {
      const info = await lstat(join(rootPath, path));
      if (!info.isFile()) return;
    } catch {
      return;
    }
    await rm(join(rootPath, path), { force: true });
  }

  // The switch's disk rewrite: the incoming version's heads land, paths only
  // the outgoing version had are removed.
  async function materializeSwitch(from: string, to: string): Promise<void> {
    const target = await listText(to);
    const targetPaths = new Set(target.map((file) => file.path));
    for (const file of target) {
      if (leased(file.path)) continue;
      await writeHead(to, file.path);
    }
    for (const file of await listText(from)) {
      if (targetPaths.has(file.path)) continue;
      await removePath(file.path);
    }
    const targetSecrets = await listSecrets(to);
    for (const path of targetSecrets) await writeSecret(to, path);
    for (const path of await listSecrets(from)) {
      if (targetSecrets.includes(path)) continue;
      await removePath(path);
    }
  }

  return {
    leases,
    async sendRequest(request) {
      const params = (request.params ?? {}) as JsonObject;
      switch (request.method) {
        case "capture.flush":
        case "capture.reconcile":
        case "capture.retry": {
          await ingest(await activeVersionId());
          const result = {
            deferredWrites: [],
            settled: true,
            running: true,
            degraded: false,
            heldFiles: [],
          };
          return {
            id: request.id,
            result: request.method === "capture.retry" ? { ...result, restarted: false } : result,
          };
        }
        case VERSIONED_METHOD.textWrite:
        case VERSIONED_METHOD.textWriteBlob:
        case VERSIONED_METHOD.binaryWrite:
        case VERSIONED_METHOD.binaryWriteBlob: {
          const response = await loopback.sendRequest(request);
          const result = response.result as { materializeOutcome?: string };
          const key = request.idempotencyKey ?? null;
          if (
            result.materializeOutcome === "applied" &&
            (!key || !publishedRequests.has(key)) &&
            String(params.versionId) === (await activeVersionId())
          ) {
            await writeHead(String(params.versionId), String(params.path));
            if (key) publishedRequests.add(key);
          }
          return response;
        }
        case VERSIONED_METHOD.textDelete: {
          if (typeof params.expectedSha256 === "string") {
            const disk = await readDiskContent(join(rootPath, String(params.path)));
            if (
              (disk.kind !== "text" && disk.kind !== "binary") ||
              disk.sha256 !== params.expectedSha256
            ) {
              throw Object.assign(new Error("write-precondition-failed"), {
                wireError: {
                  code: "CONFLICT",
                  message: "write-precondition-failed",
                  retry: "no",
                },
              });
            }
            const response = await loopback.sendRequest(request);
            await rm(join(rootPath, String(params.path)));
            return response;
          }
          // Like the engine, confirm the caller's absence against the disk.
          if (params.onlyIfAbsentOnDisk === true) {
            const present = await lstat(join(rootPath, String(params.path))).then(
              () => true,
              () => false,
            );
            if (present) throw new Error("retryable state: path-present-on-disk");
          }
          return null;
        }
        case VERSIONED_METHOD.versionsSetActive: {
          const from = await activeVersionId();
          const to = String(params.versionId);
          if (from === to) return null;
          await ingest(from);
          const response = await loopback.sendRequest(request);
          await materializeSwitch(from, to);
          return response;
        }
        case VERSIONED_METHOD.versionsCreateNamed: {
          await ingest(await activeVersionId());
          return null;
        }
        case VERSIONED_METHOD.versionsMerge: {
          const response = await loopback.sendRequest(request);
          const result = response.result as { status: string; writeKind?: string };
          const target = String(params.targetVersionId);
          if (result.status === "merged" && target === (await activeVersionId())) {
            const path = String(params.path);
            if (result.writeKind === "delete") await removePath(path);
            else await writeHead(target, path);
          }
          return response;
        }
        case "conflicts.resolve": {
          const response = await loopback.sendRequest(request);
          const result = response.result as {
            placed?: boolean;
            conflict?: { path: string; targetVersionId: string };
          };
          const conflict = result.conflict;
          if (result.placed && conflict && conflict.targetVersionId === (await activeVersionId())) {
            const head = await call(VERSIONED_METHOD.textRead, {
              versionId: conflict.targetVersionId,
              path: conflict.path,
            });
            if (head) await writeHead(conflict.targetVersionId, conflict.path);
            else await removePath(conflict.path);
          }
          return response;
        }
        case VERSIONED_METHOD.secretsApply: {
          const response = await loopback.sendRequest(request);
          const result = response.result as { changed: boolean };
          const target = String(params.targetVersionId);
          if (result.changed && target === (await activeVersionId())) {
            const path = String(params.path);
            const secrets = await listSecrets(target);
            if (secrets.includes(path)) await writeSecret(target, path);
            else await removePath(path);
          }
          return response;
        }
        case "capture.moveFile": {
          if (!nativeMove) return null;
          // A fixture's check-then-rename: nothing races it on a test's scratch disk.
          const from = join(rootPath, String(params.fromPath));
          const to = join(rootPath, String(params.toPath));
          const present = (absolute: string) =>
            lstat(absolute).then(
              () => true,
              () => false,
            );
          if (await present(to))
            return { id: request.id, result: { moved: false, reason: "destination-exists" } };
          if (!(await present(from)))
            return { id: request.id, result: { moved: false, reason: "source-missing" } };
          await rename(from, to);
          return { id: request.id, result: { moved: true } };
        }
        case "files.replace":
          return replaceFileOnScratchDisk(rootPath, loopback, request);
        case "files.materializeHeads":
          return materializeHeadsOnScratchDisk(rootPath, loopback, request);
        case "ydoc.open": {
          if (!ydoc) return null;
          const response = await ydoc.sendRequest(request);
          const result = response.result as { sessionId: string; path: string };
          leases.set(result.sessionId, result.path);
          return response;
        }
        case "ydoc.close":
        case "ydoc.evict": {
          if (!ydoc) return null;
          const response = await ydoc.sendRequest(request);
          leases.delete(String(params.sessionId));
          return response;
        }
        default:
          return ydoc && request.method.startsWith("ydoc.")
            ? await ydoc.sendRequest(request)
            : null;
      }
    },
  };
}
