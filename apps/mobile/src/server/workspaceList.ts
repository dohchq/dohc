import type { ServerProblemKind } from "@dohc/interface-words/account";
import type { SignIn } from "./account";
import { listWorkspacesConditional, setShowOnPhone, type AccountWorkspace } from "./api";
import { requestGenerations, shownProblem } from "./client";

/** The signed-in account's workspaces, as the server lists them. */
export type WorkspaceList =
  | { readonly status: "loading" }
  | {
      readonly status: "ready";
      readonly workspaces: readonly AccountWorkspace[];
      readonly problem: ServerProblemKind | null;
      /** Workspaces whose Show on phone change the server hasn't answered yet. */
      readonly pending: ReadonlySet<string>;
    }
  | { readonly status: "failed"; readonly problem: ServerProblemKind };

/** Whether the account joined this workspace rather than owns it. A workspace the list doesn't name isn't joined. */
export const isJoined = (workspaces: readonly AccountWorkspace[], workspaceId: string) =>
  (workspaces.find((entry) => entry.workspaceId === workspaceId)?.role ?? "owner") !== "owner";

/** The workspaces the account owns, then those it joined, each in the list's order. */
export function workspaceGroups<Entry extends { readonly role?: AccountWorkspace["role"] }>(
  workspaces: readonly Entry[],
): { readonly own: readonly Entry[]; readonly shared: readonly Entry[] } {
  const owned = (entry: Entry) => (entry.role ?? "owner") === "owner";
  return {
    own: workspaces.filter(owned),
    shared: workspaces.filter((entry) => !owned(entry)),
  };
}

/**
 * Why no workspace is open, once the list says: it could not load, the account has none, none that shows on the phone
 * is synced yet, or none shows. Null while the list loads, while the choice saved last is read, or once a workspace
 * is open.
 */
export type WorkspaceGap =
  | { readonly kind: "failed"; readonly problem: ServerProblemKind }
  | { readonly kind: "no-workspaces" | "none-synced" | "none-shown" };

export function workspaceGap(
  list: WorkspaceList,
  open: { readonly currentWorkspaceId: string | null; readonly choosing: boolean },
): WorkspaceGap | null {
  if (list.status === "failed") return { kind: "failed", problem: list.problem };
  if (list.status !== "ready" || open.currentWorkspaceId !== null || open.choosing) return null;
  if (list.workspaces.length === 0) return { kind: "no-workspaces" };
  return {
    kind: list.workspaces.some((entry) => entry.showOnPhone) ? "none-synced" : "none-shown",
  };
}

/** The list as this phone saved it for one sign-in (src/server/workspaceData.ts, `ReadCache.savedList`). */
export interface SavedList {
  /** The list last saved, or null. It never rejects. */
  load(): Promise<readonly AccountWorkspace[] | null>;
  /** The list as the server answered it, or as a change on this phone left it: it's saved, and decides what the cache keeps. */
  listed(workspaces: readonly AccountWorkspace[]): void | Promise<boolean | void>;
  /** The workspace the person chose last, or null. It never rejects. */
  loadChosen(): Promise<string | null>;
  chose(workspaceId: string): void;
}

export interface WorkspaceListStore {
  state(): WorkspaceList;
  subscribe(listener: () => void): () => void;
  reload(): void;
  /** Reads the list now and answers it; a Show on phone change made meanwhile wins over the answer. */
  fresh(): Promise<readonly AccountWorkspace[]>;
  /** Changes Show on phone at once, then as the server answers. A workspace takes one change at a time. */
  setShowOnPhone(workspaceId: string, showOnPhone: boolean): void;
}

const unchanged = (
  shown: Extract<WorkspaceList, { status: "ready" }>,
  workspacesJson: string,
  problem: ServerProblemKind | null,
  pending: ReadonlySet<string>,
) =>
  shown.problem === problem &&
  shown.pending.size === pending.size &&
  [...pending].every((workspaceId) => shown.pending.has(workspaceId)) &&
  JSON.stringify(shown.workspaces) === workspacesJson;

export function createWorkspaceList(
  signIn: Pick<SignIn, "client" | "isCurrent">,
  saved?: SavedList | null,
): WorkspaceListStore {
  let state: WorkspaceList = { status: "loading" };
  let lastEtag: string | null = null;
  const listeners = new Set<() => void>();
  const reads = requestGenerations();
  const pending = new Set<string>();
  /** The list this store last handed to `saved`, as JSON: the same list again rewrites nothing. */
  let savedJson: string | null = null;

  function set(next: WorkspaceList) {
    if (!signIn.isCurrent()) return;
    state = next;
    for (const listener of listeners) listener();
  }

  /** The list as the server or this phone has it now. */
  function settle(workspaces: readonly AccountWorkspace[], problem: ServerProblemKind | null) {
    if (!signIn.isCurrent()) return;
    const json = JSON.stringify(workspaces);
    if (json !== savedJson) {
      savedJson = json;
      const write = saved?.listed(workspaces);
      if (write) {
        void write.then(
          (ok) => {
            if (ok === false && savedJson === json) savedJson = null;
          },
          () => {
            if (savedJson === json) savedJson = null;
          },
        );
      }
    }
    if (state.status === "ready" && unchanged(state, json, problem, pending)) return;
    set({ status: "ready", workspaces, problem, pending: new Set(pending) });
  }

  function setEntry(workspaceId: string, showOnPhone: boolean, problem: ServerProblemKind | null) {
    if (state.status !== "ready") return;
    settle(
      state.workspaces.map((entry) =>
        entry.workspaceId === workspaceId ? { ...entry, showOnPhone } : entry,
      ),
      problem,
    );
  }

  void saved?.load().then((found) => {
    if (found === null || state.status === "ready") return;
    set({
      status: "ready",
      workspaces: found,
      problem: state.status === "failed" ? state.problem : null,
      pending: new Set(),
    });
  });

  /** Reads the list. A read after changes keeps the problem a failed change showed. */
  async function fetchList(afterChanges: boolean) {
    const request = reads.next();
    const etag = state.status === "ready" && pending.size === 0 ? lastEtag : null;
    const res = await listWorkspacesConditional(signIn.client, etag).catch((error: unknown) => {
      failed(request, error);
      throw error;
    });
    if (!reads.isLatest(request) || pending.size > 0) return;
    lastEtag = res.etag ?? (res.notModified ? lastEtag : null);
    const list = res.notModified ? (state.status === "ready" ? state.workspaces : null) : res.value;
    if (list) settle(list, afterChanges && state.status === "ready" ? state.problem : null);
  }
  const read = (afterChanges: boolean) => void fetchList(afterChanges).catch(() => undefined);

  function failed(request: number, error: unknown) {
    lastEtag = null;
    const problem = shownProblem(error);
    if (!reads.isLatest(request) || problem === null) return;
    set(state.status === "ready" ? { ...state, problem } : { status: "failed", problem });
  }

  return {
    state: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    reload: () => read(false),
    async fresh() {
      await fetchList(false);
      return state.status === "ready" ? state.workspaces : [];
    },
    setShowOnPhone(workspaceId, showOnPhone) {
      if (state.status !== "ready" || pending.has(workspaceId)) return;
      const confirmed = state.workspaces.find(
        (entry) => entry.workspaceId === workspaceId,
      )?.showOnPhone;
      if (confirmed === undefined || confirmed === showOnPhone) return;
      lastEtag = null;
      pending.add(workspaceId);
      reads.next();
      setEntry(workspaceId, showOnPhone, null);
      void setShowOnPhone(signIn.client, workspaceId, showOnPhone)
        .then(
          (stored) => {
            pending.delete(workspaceId);
            setEntry(workspaceId, stored, null);
          },
          (error: unknown) => {
            pending.delete(workspaceId);
            setEntry(workspaceId, confirmed, shownProblem(error));
          },
        )
        .then(() => {
          if (pending.size === 0 && signIn.isCurrent()) read(true);
        });
    },
  };
}
