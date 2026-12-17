import type { SyncRelayStorage } from "./storage.js";
import { serverLogLine } from "./serverLogWords.js";

type Document = { readonly workspaceId: string; readonly objectId: string };
const documentKey = (document: Document) =>
  JSON.stringify([document.workspaceId, document.objectId]);

/** Counts the live connections to each document across every live route. A host unloads only documents with none. */
export class LiveEditors {
  readonly #connections = new Map<string, number>();
  readonly #lastDisconnectedAt = new Map<string, number>();
  readonly #drainingWorkspaces = new Map<string, number>();
  readonly #drainGenerations = new Map<string, number>();
  readonly #rotatingWorkspaces = new Set<string>();
  readonly #listeners = new Set<(document: Document) => void>();

  /** Counts one connection until the returned release runs. Each change notifies listeners. */
  acquire(value: Document): () => void {
    const document = { workspaceId: value.workspaceId, objectId: value.objectId },
      key = documentKey(document);
    this.#connections.set(key, (this.#connections.get(key) ?? 0) + 1);
    this.#lastDisconnectedAt.delete(key);
    this.#notify(document);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = this.#connections.get(key)! - 1;
      if (remaining) this.#connections.set(key, remaining);
      else {
        this.#connections.delete(key);
        this.#lastDisconnectedAt.set(key, Date.now());
      }
      this.#notify(document);
    };
  }

  liveObjects(workspaceId: string): Set<string> {
    const objects = new Set<string>();
    for (const key of this.#connections.keys()) {
      const [workspace, objectId] = JSON.parse(key) as [string, string];
      if (workspace === workspaceId) objects.add(objectId);
    }
    return objects;
  }

  connected(document: Document): boolean {
    return this.#connections.has(documentKey(document));
  }

  lastDisconnectedAtMs(document: Document): number | undefined {
    return this.#lastDisconnectedAt.get(documentKey(document));
  }

  forgetLastDisconnected(document: Document): void {
    this.#lastDisconnectedAt.delete(documentKey(document));
  }

  /** Acquires an exclusive identity-rotation fence for `workspaceId`, or returns null if one is already running. */
  tryBeginWorkspaceRotation(workspaceId: string): (() => void) | null {
    if (this.#rotatingWorkspaces.has(workspaceId)) return null;
    this.#rotatingWorkspaces.add(workspaceId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#rotatingWorkspaces.delete(workspaceId);
    };
  }

  /** Monotonic counter incremented when a workspace drain starts or finishes. */
  workspaceDrainGeneration(workspaceId: string): number {
    return this.#drainGenerations.get(workspaceId) ?? 0;
  }

  /** Blocks new live admissions and edits for `workspaceId` while a workspace-wide drain runs. */
  beginWorkspaceDrain(workspaceId: string): () => void {
    this.#drainGenerations.set(workspaceId, (this.#drainGenerations.get(workspaceId) ?? 0) + 1);
    this.#drainingWorkspaces.set(workspaceId, (this.#drainingWorkspaces.get(workspaceId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#drainGenerations.set(workspaceId, (this.#drainGenerations.get(workspaceId) ?? 0) + 1);
      const remaining = (this.#drainingWorkspaces.get(workspaceId) ?? 1) - 1;
      if (remaining > 0) this.#drainingWorkspaces.set(workspaceId, remaining);
      else this.#drainingWorkspaces.delete(workspaceId);
    };
  }

  isWorkspaceDraining(workspaceId: string): boolean {
    return (this.#drainingWorkspaces.get(workspaceId) ?? 0) > 0;
  }

  subscribe(listener: (document: Document) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  #notify(document: Document) {
    for (const listener of [...this.#listeners]) {
      try {
        listener(document);
      } catch (error) {
        try {
          console.error("Live editor listener failed.", serverLogLine(error));
        } catch {
          /* Counting must not stop for reporting. */
        }
      }
    }
  }
}

const shared = new WeakMap<SyncRelayStorage, LiveEditors>();
/** The editors of one relay's documents, shared by its live routes and service host. */
export function liveEditors(storage: SyncRelayStorage): LiveEditors {
  let editors = shared.get(storage);
  if (!editors) {
    editors = new LiveEditors();
    shared.set(storage, editors);
  }
  return editors;
}
