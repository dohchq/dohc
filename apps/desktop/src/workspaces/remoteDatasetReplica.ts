import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { readBoundedJson } from "@dohc/service-http";
import {
  equalRecoveryCursor,
  parseRecoveryCursor,
  parseRecoveryJournalRecord,
  type DatasetReplicaSource,
} from "@dohc/app-backend-runtime/replica";
import { JOURNAL_RECORD_BYTES, type DatasetCursor } from "@dohc/app-backend-runtime/journal";
import { DATASET_COPY_CHANGES_HEADER } from "@dohc/security-contract/app-backend";
import type { CloudCredentials } from "./cloudCredentialStore";
import { credentialScopedOperation } from "./credentialScopedOperation";

const MAX_BYTES = 1024 * 1024;
export class DatasetCopyOfflineError extends Error {}
/** The relay answered, and refused this Collection. That may be ended access, or a server that lost its storage. */
export class DatasetCopyRefusedError extends Error {
  constructor() {
    super("The server no longer has this Collection for you.");
  }
}

/**
 * Whether the relay itself refused this owner the Collection: a 403 or 404 with its own JSON refusal.
 * A 401, or the relay asking the person to sign in again, is a session to renew. A 401, 403 or 404 without that
 * refusal comes from something in front of the relay, such as a proxy, a captive portal or Tailscale Serve.
 */
async function relayRefused(response: Response, signal: AbortSignal): Promise<boolean> {
  if (response.status !== 403 && response.status !== 404) return false;
  const refusal = (await readBoundedJson(response, 16 * 1024, signal).catch(() => null)) as {
    ok?: unknown;
    error?: unknown;
    code?: unknown;
  } | null;
  return (
    refusal?.ok === false &&
    typeof refusal.error === "string" &&
    typeof refusal.code === "string" &&
    refusal.code !== "sign_in_again"
  );
}

/** Says whether the server was out of reach or refused, so the copy can tell the two apart. */
export function createRemoteDatasetReplicaSource(input: {
  workspaceId: string;
  datasetId: string;
  origin: string;
  credentials: CloudCredentials;
  credentialGeneration: number;
  currentCredentialGeneration(): number;
  signal: AbortSignal;
  assertCurrent(): void;
  relayResponse(credentials: CloudCredentials, path: string, init: RequestInit): Promise<Response>;
  onCollectionFileMissing?(missing: boolean): void;
}): DatasetReplicaSource {
  z.string().uuid().parse(input.datasetId);
  const origin = new URL(input.origin);
  if (
    !["https:", "http:"].includes(origin.protocol) ||
    origin.username ||
    origin.password ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash ||
    !input.credentials.relayUrl ||
    new URL(input.credentials.relayUrl).origin !== origin.origin
  )
    throw Error("Reconnect to this Collection's sharing server before downloading its copy.");
  const session = credentialScopedOperation({
    capturedGeneration: input.credentialGeneration,
    currentGeneration: input.currentCredentialGeneration,
    assertCurrent() {
      input.signal.throwIfAborted();
      input.assertCurrent();
    },
  });
  const scoped = (cursor: DatasetCursor) => {
    if (cursor.workspaceId !== input.workspaceId || cursor.datasetId !== input.datasetId)
      throw Error("The copy belongs to another Collection.");
    return cursor;
  };
  const base = `/sync/${encodeURIComponent(input.workspaceId)}/datasets/${input.datasetId}/replica`;
  const signalFor = (signal?: AbortSignal) =>
    signal ? AbortSignal.any([input.signal, signal]) : input.signal;
  async function request<T>(
    path: string,
    body: unknown,
    signal: AbortSignal,
    read: (response: Response) => Promise<T>,
  ): Promise<T> {
    return session.run(async () => {
      signal.throwIfAborted();
      let response: Response;
      try {
        const send = () =>
          input.relayResponse(input.credentials, path, {
            method: body === undefined ? "GET" : "POST",
            signal,
            cache: "no-store",
            redirect: "error",
            headers: {
              authorization: `Bearer ${input.credentials.token}`,
              ...(body === undefined ? {} : { "content-type": "application/json" }),
              ...(path.endsWith("/page") ? { [DATASET_COPY_CHANGES_HEADER]: "1" } : {}),
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          });
        response = await send();
        if (response.status === 429 || response.status === 503) {
          // The relay replenishes 20 owner requests per second, or is busy. Retry this read
          // once after a full wave can fit, without restarting a long download.
          await response.body?.cancel().catch(() => undefined);
          await delay(500, undefined, { signal });
          session.assertCurrent();
          signal.throwIfAborted();
          response = await send();
        }
      } catch (error) {
        session.assertCurrent();
        signal.throwIfAborted();
        if (error instanceof TypeError)
          throw new DatasetCopyOfflineError(
            "The sharing server is offline. Showing the saved Collection copy.",
            { cause: error },
          );
        throw error;
      }
      try {
        session.assertCurrent();
        signal.throwIfAborted();
        if (await relayRefused(response, signal)) {
          session.assertCurrent();
          signal.throwIfAborted();
          throw new DatasetCopyRefusedError();
        }
        if (!response.ok) throw Error(`The Collection copy server returned ${response.status}.`);
        const value = await read(response);
        session.assertCurrent();
        signal.throwIfAborted();
        return value;
      } finally {
        if (!response.body?.locked) await response.body?.cancel().catch(() => undefined);
      }
    });
  }
  const json = (path: string, body: unknown, signal: AbortSignal, max = MAX_BYTES) =>
    request(path, body, signal, (response) => readBoundedJson(response, max, signal));
  return {
    async capture(abort) {
      const signal = signalFor(abort);
      let fileMissing = false;
      const value = z
        .object({ head: z.unknown(), checkpoint: z.unknown() })
        .strict()
        .parse(
          await request(`${base}/capture`, undefined, signal, async (response) => {
            fileMissing = response.headers.get("x-dohc-collection-file-missing") === "1";
            return readBoundedJson(response, MAX_BYTES, signal);
          }),
        );
      const head = scoped(parseRecoveryCursor(value.head)),
        checkpoint = parseRecoveryJournalRecord(value.checkpoint);
      scoped(checkpoint.cursor);
      if (checkpoint.kind !== "checkpoint")
        throw Error("The server returned an invalid Collection checkpoint.");
      input.onCollectionFileMissing?.(fileMissing);
      return { head, checkpoint };
    },
    async page(page) {
      scoped(page.through);
      scoped(page.after);
      const limit = Math.min(32, z.number().int().positive().parse(page.limit)),
        signal = signalFor(page.signal);
      const value = z
        .object({
          through: z.unknown(),
          after: z.unknown(),
          records: z.array(z.unknown()).max(limit),
          changes: z.array(z.string().nullable()).max(limit).optional(),
        })
        .strict()
        .parse(
          await json(
            `${base}/page`,
            { through: page.through, after: page.after, limit },
            signal,
            JOURNAL_RECORD_BYTES + 4096,
          ),
        );
      const through = scoped(parseRecoveryCursor(value.through)),
        after = scoped(parseRecoveryCursor(value.after));
      if (!equalRecoveryCursor(through, page.through) || !equalRecoveryCursor(after, page.after))
        throw Error("The server returned another Collection history page.");
      const records = value.records.map((raw) => {
        const record = parseRecoveryJournalRecord(raw);
        scoped(record.cursor);
        return record;
      });
      if (!value.changes) return { through, after, records };
      const changes = value.changes.map((text) =>
        text === null ? null : Buffer.from(text, "base64"),
      );
      // The copy checks each change's hash as it applies it.
      if (
        changes.length !== records.length ||
        records.some(({ kind, byteLength }, index) => {
          const change = changes[index];
          return change && (kind !== "event" || change.length !== byteLength);
        })
      )
        throw Error("The server sent changes that do not match this Collection's history.");
      return { through, after, records, changes };
    },
    async blob(chunk) {
      scoped(chunk.record.cursor);
      if (
        !Number.isSafeInteger(chunk.offset) ||
        !Number.isSafeInteger(chunk.length) ||
        chunk.offset < 0 ||
        chunk.length < 1 ||
        chunk.length > MAX_BYTES ||
        chunk.offset + chunk.length > chunk.record.byteLength
      )
        throw Error("Invalid Collection copy chunk.");
      const signal = signalFor(chunk.signal);
      return request(
        `${base}/blob`,
        { record: chunk.record, offset: chunk.offset, length: chunk.length },
        signal,
        async (response) => {
          const reader = response.body?.getReader();
          if (!reader) throw Error("The Collection copy chunk is missing.");
          const bytes = new Uint8Array(chunk.length);
          let offset = 0;
          const abort = () => {
            void reader.cancel().catch(() => undefined);
          };
          signal.addEventListener("abort", abort, { once: true });
          try {
            while (true) {
              const next = await reader.read();
              session.assertCurrent();
              signal.throwIfAborted();
              if (next.done) break;
              if (next.value.length > bytes.length - offset)
                throw Error("The Collection copy chunk exceeds its limit.");
              bytes.set(next.value, offset);
              offset += next.value.length;
            }
            if (offset !== bytes.length) throw Error("The Collection copy chunk is incomplete.");
            return bytes;
          } finally {
            signal.removeEventListener("abort", abort);
            await reader.cancel().catch(() => undefined);
            reader.releaseLock();
          }
        },
      );
    },
  };
}
