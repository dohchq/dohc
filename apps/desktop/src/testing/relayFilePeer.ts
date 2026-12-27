import { createHash, randomUUID } from "node:crypto";
import type {
  ActorNeutralWriteMetadata,
  MomentAppendPayload,
  SyncReplicationOpKind,
} from "@dohc/workspace-contracts/engine";
import type { RelayWorkspaceIdentity } from "@dohc/workspace-contracts/relay";

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_OPS_PER_APPEND = 500;
const BLOB_UPLOAD_CONCURRENCY = 16;

interface RelayOperation {
  originSeq: number;
  opKind: SyncReplicationOpKind;
  payload: Record<string, unknown>;
  recordedAtMs: number;
}

interface RelayResponse {
  response: Response;
  requestPath: string;
  timeoutSignal: AbortSignal;
}

export interface RelayFileHead {
  objectId: string;
  objectCreatedAtMs: number;
  path: string;
  blobSha256: string;
  updatedAtMs: number;
  latestMomentId: string;
  metadata: ActorNeutralWriteMetadata;
}

export interface RelayTextWrite {
  path: string;
  text: string;
}

export interface RelayFilePeerOptions {
  baseUrl: string;
  token: string;
  workspaceId: string;
  originId?: string;
  identity?: RelayWorkspaceIdentity;
}

/**
 * A test-only relay peer that writes protocol operations itself, with no
 * engine. It models one remote machine and one ordered origin.
 */
export class RelayFilePeer {
  readonly originId: string;
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly workspaceId: string;
  private readonly identity?: RelayWorkspaceIdentity;
  private readonly heads = new Map<string, RelayFileHead>();
  private initialized = false;
  private nextOriginSeq = 0;
  private lastRecordedAtMs = -1;
  private tail: Promise<void> = Promise.resolve();

  constructor(options: RelayFilePeerOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/u, "");
    this.token = options.token;
    this.workspaceId = options.workspaceId;
    this.originId = options.originId ?? `relay-file-peer-${randomUUID()}`;
    this.identity = options.identity;
  }

  async writeText(path: string, text: string): Promise<RelayFileHead> {
    const [head] = await this.writeTextFiles([{ path, text }]);
    return head!;
  }

  async writeTextFiles(writes: RelayTextWrite[]): Promise<RelayFileHead[]> {
    return await this.exclusive(async () => {
      await this.initializeUnlocked();
      const results: RelayFileHead[] = [];
      for (let offset = 0; offset < writes.length; offset += MAX_OPS_PER_APPEND) {
        const batch = writes.slice(offset, offset + MAX_OPS_PER_APPEND);
        const stagedHeads = new Map(this.heads);
        const prepared = batch.map((write, index) => {
          const item = this.prepareWrite(write, this.nextOriginSeq + index, stagedHeads);
          stagedHeads.set(item.head.path, item.head);
          return item;
        });
        await this.uploadBlobs(prepared.map((item) => item.blob));
        await this.append(prepared.map((item) => item.operation));
        this.nextOriginSeq += prepared.length;
        for (const item of prepared) {
          this.heads.set(item.head.path, item.head);
          results.push(item.head);
        }
      }
      return results;
    });
  }

  private async initializeUnlocked(): Promise<void> {
    if (this.initialized) return;
    const operation = this.operation("workspace.init", {}, this.nextOriginSeq);
    await this.append([operation]);
    this.nextOriginSeq += 1;
    this.initialized = true;
  }

  private prepareWrite(
    input: RelayTextWrite,
    originSeq: number,
    knownHeads: ReadonlyMap<string, RelayFileHead>,
  ): {
    blob: { sha256: string; bytes: ArrayBuffer };
    operation: RelayOperation;
    head: RelayFileHead;
  } {
    const bytes = Buffer.from(input.text, "utf8");
    const blobSha256 = createHash("sha256").update(bytes).digest("hex");
    const blobBytes = Uint8Array.from(bytes).buffer;
    const before = knownHeads.get(input.path);
    const recordedAtMs = this.recordedAtMs();
    const metadata: ActorNeutralWriteMetadata = { origin: "local-file" };
    const objectId = before?.objectId ?? `relay-file-peer-object-${randomUUID()}`;
    const objectCreatedAtMs = before?.objectCreatedAtMs ?? recordedAtMs;
    const momentId = `relay-file-peer-moment-${randomUUID()}`;
    const payload: MomentAppendPayload = {
      momentId,
      versionId: "main",
      objectId,
      objectCreatedAtMs,
      path: input.path,
      recordedAtMs,
      operation: "write",
      payloadBeforeBlobSha256: before?.blobSha256 ?? null,
      payloadBeforePath: before?.path ?? null,
      payloadAfterBlobSha256: blobSha256,
      payloadAfterPath: input.path,
      metadata,
      beforePresent: before ? "present" : "null",
      ...(before
        ? {
            beforeObjectId: before.objectId,
            beforeVersionId: "main" as const,
            beforePath: before.path,
            beforeBlobSha256: before.blobSha256,
            beforeUpdatedAtMs: before.updatedAtMs,
            beforeLatestMomentId: before.latestMomentId,
            beforeMetadata: before.metadata,
          }
        : {}),
    };
    return {
      blob: { sha256: blobSha256, bytes: blobBytes },
      operation: this.operation("moment.append", payload, originSeq, recordedAtMs),
      head: {
        objectId,
        objectCreatedAtMs,
        path: input.path,
        blobSha256,
        updatedAtMs: recordedAtMs,
        latestMomentId: momentId,
        metadata,
      },
    };
  }

  private operation(
    opKind: SyncReplicationOpKind,
    payload: object,
    originSeq: number,
    recordedAtMs = this.recordedAtMs(),
  ): RelayOperation {
    return {
      originSeq,
      opKind,
      payload: payload as Record<string, unknown>,
      recordedAtMs,
    };
  }

  private recordedAtMs(): number {
    this.lastRecordedAtMs = Math.max(Date.now(), this.lastRecordedAtMs + 1);
    return this.lastRecordedAtMs;
  }

  private async uploadBlobs(blobs: Array<{ sha256: string; bytes: ArrayBuffer }>): Promise<void> {
    const unique = new Map(blobs.map((blob) => [blob.sha256, blob]));
    if (unique.size === 0) return;
    const have = await this.request("blobs/have", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sha256s: [...unique.keys()] }),
    });
    const body = await this.requireJson(have, "blob inventory");
    const missing = body.missing;
    if (!Array.isArray(missing) || missing.some((sha) => typeof sha !== "string")) {
      throw new Error("Relay blob inventory returned an invalid missing list.");
    }
    for (let offset = 0; offset < missing.length; offset += BLOB_UPLOAD_CONCURRENCY) {
      await Promise.all(
        missing.slice(offset, offset + BLOB_UPLOAD_CONCURRENCY).map(async (sha256) => {
          const blob = unique.get(sha256);
          if (!blob) {
            throw new Error(`Relay requested an unlisted blob: ${sha256}.`);
          }
          const response = await this.request(`blobs/${sha256}`, {
            method: "PUT",
            headers: { "content-type": "application/octet-stream" },
            body: blob.bytes,
          });
          await this.requireOk(response, `blob upload ${sha256}`);
        }),
      );
    }
  }

  private async append(ops: RelayOperation[]): Promise<void> {
    if (ops.length === 0) return;
    const response = await this.request("log", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        originId: this.originId,
        ops,
        ...this.identity,
      }),
    });
    await this.requireOk(response, `log append at origin sequence ${ops[0]!.originSeq}`);
  }

  private async request(path: string, init: RequestInit): Promise<RelayResponse> {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${this.token}`);
    const requestPath = `/sync/${encodeURIComponent(this.workspaceId)}/${path}`;
    const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const response = await this.withTimeoutContext(
      requestPath,
      timeoutSignal,
      async () =>
        await fetch(`${this.baseUrl}${requestPath}`, {
          ...init,
          headers,
          signal: timeoutSignal,
        }),
    );
    return { response, requestPath, timeoutSignal };
  }

  private async requireJson(
    relayResponse: RelayResponse,
    operation: string,
  ): Promise<Record<string, unknown>> {
    await this.requireOk(relayResponse, operation);
    const value = await this.withTimeoutContext(
      relayResponse.requestPath,
      relayResponse.timeoutSignal,
      async () => (await relayResponse.response.json()) as unknown,
    );
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(`Relay ${operation} returned an invalid JSON object.`);
    }
    return value as Record<string, unknown>;
  }

  private async requireOk(relayResponse: RelayResponse, operation: string): Promise<void> {
    const { response } = relayResponse;
    if (response.ok) return;
    const body = await this.withTimeoutContext(
      relayResponse.requestPath,
      relayResponse.timeoutSignal,
      async () => await response.text(),
    );
    throw new Error(`Relay ${operation} failed with status ${response.status}: ${body}`);
  }

  private async withTimeoutContext<T>(
    requestPath: string,
    timeoutSignal: AbortSignal,
    operation: () => Promise<T>,
  ): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (
        timeoutSignal.aborted ||
        (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"))
      ) {
        throw new Error(`Relay request ${requestPath} timed out after ${REQUEST_TIMEOUT_MS} ms.`, {
          cause: error,
        });
      }
      throw error;
    }
  }

  private async exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation, operation);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return await result;
  }
}
