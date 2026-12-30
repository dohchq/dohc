import type { ServerProblemKind } from "@dohc/interface-words/account";
import { useCallback, useEffect, useRef, useState } from "react";
import type { SignIn } from "../server/account";
import { requestGenerations, ServerError, shownProblem, type ServerClient } from "../server/client";

export type ServerLoad<T> =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly value: T; readonly problem: ServerProblemKind | null }
  | { readonly status: "failed"; readonly problem: ServerProblemKind };

export function useServerList<T>(
  signIn: SignIn,
  /** The signal aborts once the list closes, or another read or a change's answer replaces this one. */
  read: (client: ServerClient, signal: AbortSignal) => Promise<T>,
  merge?: (incoming: T, previous: T) => T,
) {
  const [load, setLoad] = useState<ServerLoad<T>>({ status: "loading" });
  const requests = useRef(requestGenerations());
  const reload = useCallback(() => {
    const { id: request, signal } = requests.current.nextAbortable();
    // A retry replaces the error while it runs. A refresh keeps the rows already on screen.
    setLoad((previous) => (previous.status === "failed" ? { status: "loading" } : previous));
    read(signIn.client, signal).then(
      (value) => {
        if (signIn.isCurrent() && requests.current.isLatest(request))
          setLoad((previous) => ({
            status: "ready",
            value: previous.status === "ready" && merge ? merge(value, previous.value) : value,
            problem: null,
          }));
      },
      (error: unknown) => {
        const problem = shownProblem(error);
        if (!signIn.isCurrent() || !requests.current.isLatest(request) || problem === null) return;
        setLoad((previous) =>
          previous.status === "ready" ? { ...previous, problem } : { status: "failed", problem },
        );
      },
    );
  }, [signIn, read, merge]);
  useEffect(() => {
    const { abort } = requests.current;
    reload();
    return abort;
  }, [reload]);
  // A change's answer supersedes any read already in flight; nothing reads again so removed agents keep Restore.
  const update = useCallback(
    (change: (value: T) => T) => {
      if (!signIn.isCurrent()) return;
      requests.current.next();
      setLoad((previous) =>
        previous.status === "ready"
          ? { status: "ready", value: change(previous.value), problem: null }
          : previous,
      );
    },
    [signIn],
  );
  // A refusal means the list is out of date, so it is read again, unless the caller has just read it.
  const fail = useCallback(
    (error: unknown, justRead = false) => {
      if (!signIn.isCurrent()) return;
      if (
        !justRead &&
        error instanceof ServerError &&
        (error.problem === "not-found" || error.problem === "refused")
      ) {
        reload();
        return;
      }
      const problem = shownProblem(error);
      if (problem !== null)
        setLoad((previous) => (previous.status === "ready" ? { ...previous, problem } : previous));
    },
    [signIn, reload],
  );
  return { load, reload, update, fail };
}

export function useRowPending(signIn: SignIn) {
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const inflight = useRef<Set<string>>(new Set());
  const act = useCallback(
    async (key: string, run: () => Promise<void>) => {
      if (inflight.current.has(key)) return;
      inflight.current.add(key);
      setPending(new Set(inflight.current));
      try {
        await run();
      } finally {
        inflight.current.delete(key);
        if (signIn.isCurrent()) setPending(new Set(inflight.current));
      }
    },
    [signIn],
  );
  return { pending, act };
}
