import { useLayoutEffect, useReducer, useState } from "react";
import type { WorkspaceSession } from "./workspaceSession";

export type WorkspaceQueryOptions<T> = {
  // What is read in this session. A new key retires the old key's reads and
  // starts from no value.
  key: string;
  // A newer read aborts this signal, and only the newest read sets the value,
  // the error, or the end of pending. An answer that ignores the signal is
  // still dropped.
  load: (signal: AbortSignal) => Promise<T>;
  // Read only when retry is called, not when the query starts.
  manual?: boolean;
};

export type WorkspaceQuery<T> = {
  value: T | undefined;
  pending: boolean;
  // The newest read's failure, or null.
  error: unknown;
  // Reads again. Resolves when that read settles or is dropped; never rejects.
  retry: () => Promise<void>;
  // Reads again only if the newest read has failed by the time it is called.
  retryIfFailed: () => Promise<void>;
};

type State<T> = Omit<WorkspaceQuery<T>, "retry" | "retryIfFailed">;

type Owner<T> = {
  session: WorkspaceSession;
  key: string;
  options: WorkspaceQueryOptions<T>;
  state: State<T>;
  // The fields the caller has read. Only a change to one of them repaints.
  shown: Set<keyof State<T>>;
  start: () => void;
  retire: () => void;
  retry: () => Promise<void>;
  retryIfFailed: () => Promise<void>;
};

function createOwner<T>(
  session: WorkspaceSession,
  options: WorkspaceQueryOptions<T>,
  repaint: () => void,
): Owner<T> {
  let live = false;
  let newest: AbortController | null = null;
  const publish = (next: Partial<State<T>>) => {
    const before = owner.state;
    const changed = (Object.keys(next) as (keyof State<T>)[]).filter(
      (field) => !Object.is(before[field], next[field]),
    );
    if (changed.length === 0) return;
    owner.state = { ...before, ...next };
    if (changed.some((field) => owner.shown.has(field))) repaint();
  };
  const owner: Owner<T> = {
    session,
    key: options.key,
    options,
    state: { value: undefined, pending: false, error: null },
    shown: new Set(),
    // React retires and starts an owner again when it hides and shows its
    // subtree. The retired read was dropped, so a query that reads on start
    // asks again, and a manual one stops pending.
    start: () => {
      live = true;
      if (!owner.options.manual) void owner.retry();
      else if (owner.state.pending) publish({ pending: false });
    },
    retire: () => {
      live = false;
      newest?.abort();
      newest = null;
    },
    retry: async () => {
      if (!live) return;
      newest?.abort();
      const read = new AbortController();
      newest = read;
      publish({ pending: true, error: null });
      let answer: { ok: true; value: T } | { ok: false; error: unknown };
      try {
        answer = { ok: true, value: await owner.options.load(read.signal) };
      } catch (error) {
        answer = { ok: false, error };
      }
      if (read.signal.aborted) return;
      newest = null;
      if (answer.ok) {
        publish({ value: answer.value, pending: false });
      } else {
        publish({ error: answer.error, pending: false });
      }
    },
    retryIfFailed: async () => {
      if (owner.state.error !== null) await owner.retry();
    },
  };
  return owner;
}

// A workspace read that owns its value, its ordering, and its retirement. The
// caller gets no setter and no request token, so a late answer cannot reach
// state the query does not own. A loader that writes other state itself can
// still write it late: keep loaders to reading and returning.
//
// The caller renders again only when a field it has read has changed: a
// caller that never reads `pending` does not render for a read that starts,
// and one whose read answers with the value it holds does not render at all.
// A render's effects and handlers see each field as that render first read
// it. A field read for the first time after the render reads the query as it
// then stands, since no render was owed for it.
export function useWorkspaceQuery<T>(
  session: WorkspaceSession,
  options: WorkspaceQueryOptions<T>,
): WorkspaceQuery<T> {
  const [, repaint] = useReducer((count: number) => count + 1, 0);
  const [held, hold] = useState(() => createOwner(session, options, repaint));
  let owner = held;
  if (owner.session !== session || owner.key !== options.key) {
    owner = createOwner(session, options, repaint);
    hold(owner);
  }
  useLayoutEffect(() => {
    owner.options = options;
  });
  // Layout cleanup retires the owner before the browser paints the next one.
  useLayoutEffect(() => {
    owner.start();
    return owner.retire;
  }, [owner]);
  const seen: Partial<State<T>> = {};
  const read = <Field extends keyof State<T>>(field: Field): State<T>[Field] => {
    if (!(field in seen)) {
      owner.shown.add(field);
      seen[field] = owner.state[field];
    }
    return seen[field] as State<T>[Field];
  };
  return {
    get value() {
      return read("value");
    },
    get pending() {
      return read("pending");
    },
    get error() {
      return read("error");
    },
    retry: owner.retry,
    retryIfFailed: owner.retryIfFailed,
  };
}
