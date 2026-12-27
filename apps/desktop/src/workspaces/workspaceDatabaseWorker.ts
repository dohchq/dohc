import { Worker } from "node:worker_threads";
import type { FsEntryIdentity } from "@dohc/workspace-core/fs-entry-identity";
import type {
  WorkspaceDatabaseWorkerInput,
  WorkspaceDatabaseWorkerRequest,
  WorkspaceDatabaseWorkerResponse,
  WorkspaceDatabaseWorkerResult,
  DatabaseImportResult,
} from "./workspaceDatabaseProtocol.ts";
import type { ImportDataInput } from "@dohc/sqlite-worker";
import type {
  DatabaseEdit,
  DatabaseEditResult,
  DatabaseOperationInput,
  DatabasePageView,
  DatabaseSnapshotView,
} from "./workspaceDatabaseTypes.ts";

export interface WorkspaceDatabaseWorkerOwner {
  importData(input: ImportDataInput, signal?: AbortSignal): Promise<DatabaseImportResult>;
  readPath(input: {
    absolutePath: string;
    path: string;
    signal?: AbortSignal;
  }): Promise<DatabaseSnapshotView>;
  readBytes(input: {
    bytes: Uint8Array;
    path: string;
    signal?: AbortSignal;
  }): Promise<DatabaseSnapshotView>;
  readPagePath(input: {
    absolutePath: string;
    path: string;
    table: string;
    offset: number;
    signal?: AbortSignal;
  }): Promise<DatabasePageView>;
  readPageBytes(input: {
    bytes: Uint8Array;
    path: string;
    table: string;
    offset: number;
    signal?: AbortSignal;
  }): Promise<DatabasePageView>;
  editPath(input: {
    absolutePath: string;
    path: string;
    logPath: string;
    statePath: string;
    storageIdentity: FsEntryIdentity;
    edit: DatabaseEdit;
    operation: DatabaseOperationInput;
    signal?: AbortSignal;
  }): Promise<DatabaseEditResult>;
  dispose(): Promise<void>;
}

interface QueuedRequest<
  Result extends WorkspaceDatabaseWorkerResult = WorkspaceDatabaseWorkerResult,
> {
  request: WorkspaceDatabaseWorkerRequest;
  signal?: AbortSignal;
  resolve(result: Result): void;
  reject(error: unknown): void;
  abortListener?: () => void;
}

function cancellationMessage(kind: WorkspaceDatabaseWorkerInput["kind"]): string {
  if (kind === "import-data") return "Database import was cancelled.";
  return kind === "edit-path" ? "Database edit was cancelled." : "Database read was cancelled.";
}

function requestError(
  response: Extract<WorkspaceDatabaseWorkerResponse, { kind: "error" }>,
): Error {
  const error = new Error(response.error.message);
  error.name = response.error.name;
  if (response.error.stack) error.stack = response.error.stack;
  if (response.error.code) {
    (error as NodeJS.ErrnoException).code = response.error.code;
  }
  return error;
}

export function createWorkspaceDatabaseWorkerOwner(
  workerFactory: (url: URL) => Worker = (url) => new Worker(url),
): WorkspaceDatabaseWorkerOwner {
  const workerFile = import.meta.url.endsWith(".ts")
    ? "workspaceDatabaseThread.ts"
    : "workspace-database-worker.js";
  const workerUrl = new URL(workerFile, import.meta.url);
  const queue: QueuedRequest[] = [];
  let worker: Worker | null = null;
  let active: QueuedRequest | null = null;
  let nextId = 1;
  let disposePromise: Promise<void> | null = null;
  let resolveDrained: (() => void) | null = null;

  function removeAbortListener(entry: QueuedRequest): void {
    if (entry.abortListener) {
      entry.signal?.removeEventListener("abort", entry.abortListener);
    }
  }

  function cleanCrashError(detail: string): Error {
    return new Error(
      `Workspace database worker stopped unexpectedly while handling a request (${detail}).`,
    );
  }

  function workerFailed(failed: Worker, error: Error): void {
    if (worker !== failed) return;
    worker = null;
    active?.reject(error);
    active = null;
    void failed.terminate().catch(() => undefined);
    pump();
  }

  function ensureWorker(): Worker {
    if (worker) return worker;
    const created = workerFactory(workerUrl);
    worker = created;
    created.unref();
    created.on("message", (message: WorkspaceDatabaseWorkerResponse) => {
      if (worker !== created || !active) return;
      if (message?.id !== active.request.id) {
        workerFailed(created, cleanCrashError("response id mismatch"));
        return;
      }
      const completed = active;
      active = null;
      if (message.kind === "error") {
        completed.reject(requestError(message));
      } else if (completed.signal?.aborted && completed.request.kind !== "edit-path") {
        completed.reject(new Error(cancellationMessage(completed.request.kind)));
      } else {
        // A dispatched edit can commit even if its caller aborts.
        completed.resolve(message.result);
      }
      pump();
    });
    created.on("error", (error: unknown) => {
      workerFailed(
        created,
        cleanCrashError(error instanceof Error ? error.message : "worker error"),
      );
    });
    created.on("exit", (code) => {
      workerFailed(
        created,
        cleanCrashError(code === 0 ? "exited without a response" : `exit code ${code}`),
      );
    });
    return created;
  }

  function pump(): void {
    if (active) return;
    while (queue.length > 0) {
      const entry = queue.shift()!;
      removeAbortListener(entry);
      active = entry;
      try {
        ensureWorker().postMessage(entry.request);
      } catch (error) {
        active = null;
        entry.reject(error);
        const failed = worker;
        worker = null;
        if (failed) void failed.terminate().catch(() => undefined);
        continue;
      }
      return;
    }
    resolveDrained?.();
    resolveDrained = null;
  }

  function enqueue<Result extends WorkspaceDatabaseWorkerResult>(
    request: WorkspaceDatabaseWorkerInput,
    signal: AbortSignal | undefined,
  ): Promise<Result> {
    if (disposePromise) {
      return Promise.reject(new Error("Workspace database worker is disposed."));
    }
    if (signal?.aborted) {
      return Promise.reject(new Error(cancellationMessage(request.kind)));
    }
    return new Promise<Result>((resolve, reject) => {
      const entry: QueuedRequest<Result> = {
        request: { ...request, id: nextId++ },
        signal,
        resolve,
        reject,
      };
      if (signal && active) {
        entry.abortListener = () => {
          const index = queue.indexOf(entry);
          if (index >= 0) queue.splice(index, 1);
          reject(new Error(cancellationMessage(request.kind)));
        };
        signal.addEventListener("abort", entry.abortListener, { once: true });
      }
      queue.push(entry);
      pump();
    });
  }

  return {
    importData(input, signal) {
      return enqueue<DatabaseImportResult>({ kind: "import-data", input }, signal);
    },
    readPath(input) {
      return enqueue<DatabaseSnapshotView>(
        {
          kind: "read-path",
          absolutePath: input.absolutePath,
          resultPath: input.path,
        },
        input.signal,
      );
    },
    readBytes(input) {
      return enqueue<DatabaseSnapshotView>(
        { kind: "read-bytes", bytes: input.bytes, resultPath: input.path },
        input.signal,
      );
    },
    readPagePath(input) {
      return enqueue<DatabasePageView>(
        {
          kind: "read-page-path",
          absolutePath: input.absolutePath,
          resultPath: input.path,
          table: input.table,
          offset: input.offset,
        },
        input.signal,
      );
    },
    readPageBytes(input) {
      return enqueue<DatabasePageView>(
        {
          kind: "read-page-bytes",
          bytes: input.bytes,
          resultPath: input.path,
          table: input.table,
          offset: input.offset,
        },
        input.signal,
      );
    },
    editPath(input) {
      return enqueue<DatabaseEditResult>(
        {
          kind: "edit-path",
          absolutePath: input.absolutePath,
          resultPath: input.path,
          logPath: input.logPath,
          statePath: input.statePath,
          storageIdentity: input.storageIdentity,
          edit: input.edit,
          operation: input.operation,
        },
        input.signal,
      );
    },
    dispose() {
      if (disposePromise) return disposePromise;
      for (const entry of queue.splice(0)) {
        removeAbortListener(entry);
        entry.reject(new Error("Workspace database worker is disposed."));
      }
      disposePromise = (async () => {
        if (active) {
          await new Promise<void>((resolve) => {
            resolveDrained = resolve;
          });
        }
        const current = worker;
        worker = null;
        if (current) await current.terminate();
      })();
      return disposePromise;
    },
  };
}
