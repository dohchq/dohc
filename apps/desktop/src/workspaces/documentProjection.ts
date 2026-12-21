import { createHash } from "node:crypto";
import { Worker } from "node:worker_threads";
import {
  CURRENT_READING,
  documentCreateUpdate,
  documentEditUpdate,
  documentMarkdownOf,
  keepsFileSpelling,
  markdownToYDoc,
  NoteDoesNotFitError,
  settledDocumentMarkdown,
  yDocToArtifactMarkdown,
  yDocToMarkdown,
  type DocumentEdit,
} from "@dohc/ydoc-projection";
import * as Y from "yjs";
import { declareBodySequence, readsBodySequence } from "@dohc/ydoc-projection/body-sequence-yjs";
import {
  isLossyDocumentState,
  isLossyMarkdownCached,
  lossyNoteRefusal,
} from "@dohc/ydoc-projection/lossy-markdown";
import { recoveredDocument, type RecoveredDocument } from "./recoveredDocument";

// Reading a live document as Markdown and computing an edit to it take time
// in proportion to the document: about 250 ms for 700 KB. Main runs them in a
// worker, so no window's IPC waits behind an agent's edit.

export type SeedClients = {
  seedClientId?: number | undefined;
  reshapedSeedClientId?: number | undefined;
};

export type SeedProjectionError = {
  readonly seedError: "note-does-not-fit" | "response-mismatch";
  readonly message: string;
};

export type SeedProjectionResult = Uint8Array | SeedProjectionError;

const DEFAULT_RICHDOC_SEED_BUILDER_SYMBOL = Symbol.for(
  "dohc.workspaceEngineClient.defaultRichdocSeedBuilder",
);

type GlobalSeedSlot = typeof globalThis & {
  [DEFAULT_RICHDOC_SEED_BUILDER_SYMBOL]?: (
    markdown: string,
    clients: SeedClients,
  ) => Promise<SeedProjectionResult>;
};

const validSeedClient = (id: number | undefined): id is number =>
  id !== undefined && Number.isInteger(id) && id >= 1 && id <= 0xffff_ffff;

// Matches buildRichdocSeed in packages/workspace-engine-client/src/ydoc/ydocLiveAdapter.ts
// byte-for-byte without pulling @dohc/workspace-engine-client (and effect) into the worker.
function buildRichdocSeedInWorker(markdown: string, clients: SeedClients): SeedProjectionResult {
  const reshaped = keepsFileSpelling(markdown);
  const clientID = reshaped ? clients.reshapedSeedClientId : clients.seedClientId;
  if (!validSeedClient(clientID)) {
    return {
      seedError: "response-mismatch",
      message: "The engine returned seed content without a valid seed client id.",
    };
  }
  let doc: Y.Doc;
  try {
    doc = markdownToYDoc(markdown, { clientID, ...CURRENT_READING });
  } catch (error) {
    if (error instanceof NoteDoesNotFitError) {
      return { seedError: "note-does-not-fit", message: error.message };
    }
    throw error;
  }
  try {
    let projection: string | undefined;
    try {
      projection = yDocToMarkdown(doc);
    } catch {
      // Imports the serializer cannot read carry no source witness.
    }
    if (projection !== undefined && projection !== markdown) {
      const meta = doc.getMap("meta");
      meta.set("dohcMarkdownSource", markdown);
      meta.set("dohcMarkdownSourceSha256", createHash("sha256").update(markdown).digest("hex"));
      meta.set(
        "dohcMarkdownSourceProjectionSha256",
        createHash("sha256").update(projection).digest("hex"),
      );
    }
    return Y.encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
  }
}

export type DocumentProjectionRequest =
  // Null for an old-format note, such as a shared note's unopened draft, which reads as its file.
  | { kind: "read"; state: Uint8Array }
  // The note's file text, keeping the source a file read records, as the
  // engine writes a paused note's copy.
  | { kind: "file"; state: Uint8Array }
  | { kind: "read-settled"; markdown: string }
  // `refuseLossy` names the note, which refuses here if it is a lossy note
  // (CONTEXT.md): this is the turn that would change it.
  | {
      kind: "edit";
      state: Uint8Array;
      edit: DocumentEdit;
      keepBlocks: boolean;
      refuseLossy?: string;
      headSha256?: string | null;
    }
  | { kind: "create"; state: Uint8Array; markdown: string; keepBlocks: boolean }
  // Whether a file's text is a lossy note (CONTEXT.md). The worker remembers
  // the verdict by `digest`, the SHA-256 of the text.
  | { kind: "lossy"; markdown: string; digest: string }
  // `kept` are a refused queue's edits, after the `accepted` updates they build on.
  | { kind: "recover"; accepted: readonly Uint8Array[]; kept: readonly Uint8Array[] }
  // Builds a local note's initial CRDT seed update off the main thread.
  | { kind: "seed"; markdown: string; clients: SeedClients };

type DocumentProjectionResult<Request extends DocumentProjectionRequest> = Request extends {
  kind: "recover";
}
  ? RecoveredDocument | null
  : Request extends { kind: "file" }
    ? NoteFile
    : Request extends { kind: "seed" }
      ? SeedProjectionResult
      : Request extends { kind: "edit" | "create" }
        ? Uint8Array | null
        : Request extends { kind: "lossy" }
          ? boolean
          : Request extends { kind: "read" }
            ? string | null
            : string;

/** A note's file text, and whether it leaves out edits the state holds. */
export type NoteFile = { markdown: string; leftOut: boolean };

export interface DocumentProjection {
  run<Request extends DocumentProjectionRequest>(
    request: Request,
  ): Promise<DocumentProjectionResult<Request>>;
}

// A request's encoded state moves to the worker instead of being copied, so
// main does not clone the document. The caller must not use it afterwards.
export function transferList(value: unknown): ArrayBuffer[] {
  const bytes =
    value instanceof Uint8Array
      ? value
      : typeof value === "object" &&
          value !== null &&
          "state" in value &&
          value.state instanceof Uint8Array
        ? value.state
        : null;
  if (!bytes || !(bytes.buffer instanceof ArrayBuffer)) return [];
  return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? [bytes.buffer]
    : [];
}

type WorkerMessage =
  | {
      id: number;
      ok: true;
      result:
        | string
        | Uint8Array
        | boolean
        | RecoveredDocument
        | NoteFile
        | SeedProjectionError
        | null;
    }
  | { id: number; ok: false; message: string };

export function runDocumentProjection(
  request: DocumentProjectionRequest,
): string | Uint8Array | boolean | RecoveredDocument | NoteFile | SeedProjectionError | null {
  switch (request.kind) {
    case "read": {
      const doc = new Y.Doc();
      try {
        declareBodySequence(doc);
        Y.applyUpdate(doc, request.state);
        return readsBodySequence(doc) ? documentMarkdownOf(doc) : null;
      } finally {
        doc.destroy();
      }
    }
    case "file": {
      const doc = new Y.Doc();
      try {
        Y.applyUpdate(doc, request.state);
        // An edit that waits for one the state lacks is not in the text.
        const waits = doc.store.pendingStructs !== null || doc.store.pendingDs !== null;
        return { markdown: yDocToArtifactMarkdown(doc), leftOut: waits };
      } catch {
        // Like the engine's copy, a state that can't be shown as text leaves everything out.
        return { markdown: "", leftOut: true };
      } finally {
        doc.destroy();
      }
    }
    case "read-settled":
      return settledDocumentMarkdown(request.markdown);
    case "edit":
      // While the head is unknown, only a source the note records that keeps
      // its meaning shows the edit is safe. Otherwise the head decides, so
      // the caller tries again once it arrives.
      if (
        request.refuseLossy !== undefined &&
        isLossyDocumentState(request.state, request.headSha256 ?? null)
      ) {
        throw new Error(
          request.headSha256 === undefined
            ? `dohc is still checking ${request.refuseLossy} for parts it can't show, so nothing changed. Try again in a moment.`
            : lossyNoteRefusal(request.refuseLossy),
        );
      }
      return documentEditUpdate(request.state, request.edit, {
        keepBlocks: request.keepBlocks,
      });
    case "create":
      return documentCreateUpdate(request.state, request.markdown, {
        keepBlocks: request.keepBlocks,
      });
    case "lossy":
      return isLossyMarkdownCached(request.digest, request.markdown);
    case "recover":
      return recoveredDocument(request.accepted, request.kept);
    case "seed":
      return buildRichdocSeedInWorker(request.markdown, request.clients);
  }
}

/** The projection on the calling thread, for tests and tools. */
export const directDocumentProjection: DocumentProjection = {
  async run(request) {
    return runDocumentProjection(request) as DocumentProjectionResult<typeof request>;
  },
};

// Generous against the measured cost of the largest live document (2 MB), and
// short of the CLI socket's 15 s request deadline, so the caller hears why.
const DOCUMENT_PROJECTION_DEADLINE_MS = 12_000;

/**
 * Runs projections one at a time in a worker thread started on first use.
 * A worker that fails or passes the deadline is stopped, and the next request
 * starts a new one.
 */
export function createDocumentProjectionWorker(
  options: { workerUrl?: URL; deadlineMs?: number; registerDefaultSeed?: boolean } = {},
): DocumentProjection {
  const workerUrl =
    options.workerUrl ??
    new URL(
      import.meta.url.endsWith(".ts")
        ? "documentProjectionThread.ts"
        : "document-projection-worker.js",
      import.meta.url,
    );
  const deadlineMs = options.deadlineMs ?? DOCUMENT_PROJECTION_DEADLINE_MS;
  let worker: Worker | null = null;
  let nextId = 1;
  let queue: Promise<unknown> = Promise.resolve();

  function started(): Worker {
    if (worker) return worker;
    const created = new Worker(workerUrl);
    created.unref();
    worker = created;
    return created;
  }

  function stop(stopped: Worker): void {
    if (worker === stopped) worker = null;
    void stopped.terminate().catch(() => undefined);
  }

  function timeoutMessage(request: DocumentProjectionRequest): string {
    return request.kind === "seed"
      ? `dohc stopped preparing the note after ${deadlineMs / 1000} s. Try again.`
      : `dohc stopped preparing the document after ${deadlineMs / 1000} s, and nothing changed. Try a smaller edit, or try again.`;
  }

  function send(
    request: DocumentProjectionRequest,
    remainingMs: number,
  ): Promise<
    string | Uint8Array | boolean | RecoveredDocument | NoteFile | SeedProjectionError | null
  > {
    if (remainingMs <= 0) {
      return Promise.reject(new Error(timeoutMessage(request)));
    }
    const current = started();
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const finish = (outcome: () => void): void => {
        clearTimeout(timer);
        current.off("message", onMessage);
        current.off("error", onError);
        current.off("exit", onExit);
        outcome();
      };
      const onMessage = (message: WorkerMessage): void => {
        if (message.id !== id) return;
        finish(() => (message.ok ? resolve(message.result) : reject(new Error(message.message))));
      };
      const onError = (error: Error): void => {
        stop(current);
        finish(() => reject(new Error(`dohc could not prepare the document: ${error.message}`)));
      };
      const onExit = (code: number): void => {
        stop(current);
        finish(() =>
          reject(
            new Error(`dohc could not prepare the document (its worker exited with ${code}).`),
          ),
        );
      };
      const timer = setTimeout(() => {
        stop(current);
        finish(() => reject(new Error(timeoutMessage(request))));
      }, remainingMs);
      current.on("message", onMessage);
      current.on("error", onError);
      current.on("exit", onExit);
      current.postMessage({ id, request }, transferList(request));
    });
  }

  const projection: DocumentProjection = {
    run(request) {
      if (request.kind !== "seed") {
        const result = queue.then(() => send(request, deadlineMs));
        queue = result.catch(() => undefined);
        return result as Promise<DocumentProjectionResult<typeof request>>;
      }

      const queuedAt = performance.now();
      let expired = false;
      let startedInWorker = false;
      let rejectQueued!: (error: Error) => void;
      const queueTimeout = new Promise<never>((_, reject) => {
        rejectQueued = reject;
      });
      const enqueueTimer = setTimeout(
        () => {
          if (startedInWorker) return;
          expired = true;
          rejectQueued(new Error(timeoutMessage(request)));
        },
        Math.max(0, deadlineMs),
      );

      const scheduled = queue.then(() => {
        clearTimeout(enqueueTimer);
        if (expired) return undefined;
        const remainingMs = deadlineMs - (performance.now() - queuedAt);
        if (remainingMs <= 0) {
          expired = true;
          throw new Error(timeoutMessage(request));
        }
        startedInWorker = true;
        return send(request, remainingMs);
      });
      queue = scheduled.catch(() => undefined);
      void scheduled.catch(() => undefined);

      const raced = Promise.race([scheduled, queueTimeout]).finally(() => {
        clearTimeout(enqueueTimer);
      });
      return raced as Promise<DocumentProjectionResult<typeof request>>;
    },
  };

  // Register only for default production worker creation (no custom workerUrl/deadlineMs),
  // or when explicitly opted in, so isolated test workers never pollute global state.
  const shouldRegisterDefaultSeed =
    options.registerDefaultSeed ??
    (options.workerUrl === undefined && options.deadlineMs === undefined);
  if (shouldRegisterDefaultSeed) {
    const slot = globalThis as GlobalSeedSlot;
    if (slot[DEFAULT_RICHDOC_SEED_BUILDER_SYMBOL] === undefined) {
      slot[DEFAULT_RICHDOC_SEED_BUILDER_SYMBOL] = (markdown, clients) =>
        projection.run({ kind: "seed", markdown, clients });
    }
  }

  return projection;
}
