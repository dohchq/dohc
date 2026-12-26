import { jsonResponse } from "@dohc/service-http";
import { sha256Hex } from "@dohc/workspace-core/hash";
import { MAX_VERSIONED_BINARY_FILE_BYTES } from "@dohc/workspace-contracts/engine";
import { FILE_PARTS_HEADER } from "@dohc/workspace-contracts/relay-values";
import { badRequest, notFound, relayError } from "./errors";
import { arrayBufferForBytes, readBytes } from "./relayBytes";
import { assertSha256, parseString, readJsonObject } from "./requestInputs";
import type { SyncRelayStorage } from "./storage";
import { FilePartsError } from "./storage/fileParts";
import { MAX_BLOB_BYTES } from "./wireLimits";

const MAX_FILE_ID_CHARS = 512;

export type WorkspaceBlobRoute =
  | { route: "gc"; workspaceId: string }
  | { route: "blob"; workspaceId: string; sha256: string }
  | { route: "blob-have"; workspaceId: string }
  | { route: "large-files"; workspaceId: string }
  | { route: "large-file"; workspaceId: string; sha256: string };

const MAX_LARGE_FILES_ASKED = 50;

/** Whether this caller reads a file's content in parts. */
export function readsFileParts(request: Pick<Request, "headers">): boolean {
  return request.headers.get(FILE_PARTS_HEADER) === "1";
}

export function createWorkspaceBlobRoutes(
  storage: Pick<
    SyncRelayStorage,
    "collectUnreferencedBlobs" | "putBlob" | "getBlob" | "missingBlobs" | "largeFiles"
  >,
  nowMs: () => number,
) {
  async function respondToWorkspaceBlobs(
    request: Request,
    route: WorkspaceBlobRoute,
    guard: () => void = () => {},
  ): Promise<Response> {
    guard();
    if (route.route === "gc" && request.method === "POST") {
      const result = await storage.collectUnreferencedBlobs(route.workspaceId, {
        nowMs: nowMs(),
      });
      return jsonResponse({ ok: true, ...result });
    }
    if (route.route === "gc") throw relayError("method_not_allowed");

    if (route.route === "blob" && request.method === "PUT") {
      assertSha256(route.sha256);
      const bytes = await readBytes(request, MAX_BLOB_BYTES);
      const actual = sha256Hex(bytes);
      if (actual !== route.sha256) {
        throw badRequest("blob content does not match sha256 path");
      }
      guard();
      const put = storage.putBlob({
        workspaceId: route.workspaceId,
        sha256: route.sha256,
        content: bytes,
        createdAtMs: nowMs(),
      });
      return jsonResponse({
        ok: true,
        workspaceId: route.workspaceId,
        sha256: route.sha256,
        byteLength: put.byteLength,
        alreadyHad: put.alreadyHad,
      });
    }

    if (route.route === "blob" && request.method === "GET") {
      assertSha256(route.sha256);
      // Only the owner's own engines and this server's copy reach this route. A
      // file in parts is asked for by the file's digest, never by a part's alone.
      if (readsFileParts(request)) {
        const part = new URL(request.url).searchParams.get("part");
        if (part !== null) {
          if (!/^(0|[1-9][0-9]?)$/.test(part)) throw badRequest("part must be a part's position");
          const bytes = storage.largeFiles.part(route.workspaceId, route.sha256, Number(part));
          if (!bytes) throw relayError("blob_not_found");
          return new Response(arrayBufferForBytes(bytes), {
            status: 200,
            headers: { "content-type": "application/octet-stream" },
          });
        }
        const file = storage.largeFiles.parts(route.workspaceId, route.sha256);
        if (file)
          return jsonResponse(
            { ok: true, byteLength: file.byteLength, partSha256s: file.partSha256s },
            200,
            { [FILE_PARTS_HEADER]: "1" },
          );
      }
      const blob = storage.getBlob(route.workspaceId, route.sha256);
      // Distinct from the absent-workspace 404: the caller already proved
      // workspace ownership, so this leaks nothing about other tenants, and
      // sync clients must be able to tell missing content apart from an
      // unavailable workspace.
      if (!blob) throw relayError("blob_not_found");
      return new Response(arrayBufferForBytes(blob), {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    }

    if (route.route === "blob-have" && request.method === "POST") {
      const input = await readJsonObject(request);
      if (!Array.isArray(input.sha256s)) throw badRequest("sha256s must be an array");
      if (input.sha256s.length > 2_000) throw badRequest("too many sha256s");
      const sha256s = input.sha256s.map((value) => {
        if (typeof value !== "string") throw badRequest("sha256s must be strings");
        assertSha256(value);
        return value;
      });
      guard();
      let missing = storage.missingBlobs(route.workspaceId, sha256s);
      if (readsFileParts(request)) {
        const large = storage.largeFiles.stored(route.workspaceId, missing);
        missing = missing.filter((sha256) => !large.has(sha256));
      }
      return jsonResponse({ ok: true, missing });
    }

    // Without large files these addresses answer as if they didn't exist.
    if (route.route === "large-files" && !storage.largeFiles.present) throw notFound();
    if (route.route === "large-file" && !storage.largeFiles.accepted) throw notFound();
    if (route.route === "large-files" && request.method === "GET") {
      const { largeFiles } = storage;
      // A computer that waits for these files asks which ones were sent.
      const query = new URL(request.url).searchParams;
      const objects = query.getAll("object");
      if (objects.length > MAX_LARGE_FILES_ASKED)
        throw badRequest(
          `Asked for ${objects.length} files. The limit is ${MAX_LARGE_FILES_ASKED}.`,
        );
      if (query.getAll("version").length > 1) throw badRequest("Ask about one version at a time");
      const version = parseString(query.get("version") ?? "main", "version", MAX_FILE_ID_CHARS);
      const ids = new Set(objects.map((id) => parseString(id, "object", MAX_FILE_ID_CHARS)));
      const sent: string[] = [];
      const pending: string[] = [];
      for (const id of ids) {
        const state = largeFiles.delivery(route.workspaceId, version, id);
        if (state === "sent") sent.push(id);
        if (state === "pending") pending.push(id);
      }
      const uploads = largeFiles.uploads(route.workspaceId, nowMs());
      return jsonResponse({
        ok: true,
        accepted: largeFiles.accepted,
        uploads:
          !ids.size && !query.has("version")
            ? uploads
            : uploads.filter(
                (file) => file.versionId === version && (!ids.size || ids.has(file.objectId)),
              ),
        sent,
        pending,
        usage: largeFiles.usage(route.workspaceId),
      });
    }

    if (route.route === "large-file" && request.method === "PUT") {
      assertSha256(route.sha256);
      const input = await readJsonObject(request);
      const objectId = parseString(input.objectId, "objectId", MAX_FILE_ID_CHARS);
      const versionId = parseString(input.versionId, "versionId", MAX_FILE_ID_CHARS);
      // Naming a file stored in parts pauses older engines, so it must need them.
      if (Number(input.byteLength) <= MAX_VERSIONED_BINARY_FILE_BYTES)
        throw badRequest(
          `A file of up to ${MAX_VERSIONED_BINARY_FILE_BYTES} bytes is uploaded whole`,
        );
      guard();
      try {
        const missing = await storage.largeFiles.store({
          workspaceId: route.workspaceId,
          objectId,
          versionId,
          file: {
            sha256: route.sha256,
            byteLength: input.byteLength as number,
            partSha256s: input.partSha256s as string[],
          },
          nowMs: nowMs(),
          guard,
        });
        return jsonResponse({ ok: true, missing });
      } catch (error) {
        if (error instanceof FilePartsError && error.reason === "invalid")
          throw badRequest(error.message);
        throw error;
      }
    }

    throw relayError("method_not_allowed");
  }

  return respondToWorkspaceBlobs;
}
