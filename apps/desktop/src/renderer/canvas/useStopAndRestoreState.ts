import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { StopAndRestoreResult, StopAndRestoreTarget } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import type {
  StopAndRestoreSession,
  StopAndRestoreStart,
  StopTarget,
} from "../StopAndRestoreDialog";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";

const keyOf = (target: StopAndRestoreTarget): string =>
  target.kind === "person" ? `person:${target.userId}` : `link:${target.grantId}`;

type Restored = Extract<StopAndRestoreResult, { status: "restored" }>;
type Receipt = Restored["restored"][number];

interface RunTotals {
  runsUndone: number;
  fieldsMissing: number;
  otherKept: number;
}

interface Shown {
  result: Restored;
  undone: boolean;
}

const otherKept = (result: Restored): number =>
  result.runChangesKept - result.keptFields.length - result.fieldsMissing;

export function useStopAndRestore(
  workspaceId: string,
  recovery?: {
    ready: boolean;
    onError(fallback: string, error: unknown, retry: (() => void) | null, identity: string): void;
  },
) {
  const workspaceSession = useWorkspaceSession();
  const [session, setSession] = useState<StopAndRestoreSession | null>(null);
  const receipts = useRef(new Map<string, Receipt[]>());
  const runs = useRef(new Map<string, RunTotals>());
  const shown = useRef(new Map<string, Shown>());
  const initialized = useRef(new Set<string>());
  const key = useRef(0);
  const retry = useCallback(
    (forWorkspace: string, target: StopTarget, start: StopAndRestoreStart) => {
      key.current += 1;
      setSession({ workspaceId: forWorkspace, target, start, key: key.current });
    },
    [],
  );
  const open = useCallback(
    (target: StopTarget) => retry(workspaceId, target, null),
    [retry, workspaceId],
  );
  const close = useCallback(() => setSession(null), []);
  const store = useMemo(() => {
    const id = (forWorkspace: string, target: StopAndRestoreTarget) =>
      JSON.stringify([forWorkspace, keyOf(target)]);
    return {
      get: (forWorkspace: string, target: StopAndRestoreTarget): Receipt[] =>
        receipts.current.get(id(forWorkspace, target)) ?? [],
      set: (forWorkspace: string, target: StopAndRestoreTarget, list: Receipt[]): void => {
        initialized.current.add(id(forWorkspace, target));
        receipts.current.set(id(forWorkspace, target), list);
      },
      runs: (forWorkspace: string, target: StopAndRestoreTarget): RunTotals =>
        runs.current.get(id(forWorkspace, target)) ?? {
          runsUndone: 0,
          fieldsMissing: 0,
          otherKept: 0,
        },
      addRuns: (forWorkspace: string, target: StopAndRestoreTarget, more: RunTotals): RunTotals => {
        initialized.current.add(id(forWorkspace, target));
        const before = runs.current.get(id(forWorkspace, target)) ?? {
          runsUndone: 0,
          fieldsMissing: 0,
          otherKept: 0,
        };
        const after = {
          runsUndone: before.runsUndone + more.runsUndone,
          fieldsMissing: before.fieldsMissing + more.fieldsMissing,
          otherKept: before.otherKept + more.otherKept,
        };
        runs.current.set(id(forWorkspace, target), after);
        return after;
      },
      shown: (forWorkspace: string, target: StopAndRestoreTarget): Shown | null =>
        shown.current.get(id(forWorkspace, target)) ?? null,
      show: (forWorkspace: string, target: StopAndRestoreTarget, value: Shown): void => {
        initialized.current.add(id(forWorkspace, target));
        shown.current.set(id(forWorkspace, target), value);
      },
      recover: (
        forWorkspace: string,
        target: StopAndRestoreTarget,
        list: Receipt[],
        value: Shown | null,
      ): boolean => {
        const key = id(forWorkspace, target);
        if (initialized.current.has(key)) return false;
        initialized.current.add(key);
        receipts.current.set(key, list);
        if (value) {
          shown.current.set(key, value);
          runs.current.set(key, {
            runsUndone: value.result.runsUndone,
            fieldsMissing: value.result.fieldsMissing,
            otherKept: otherKept(value.result),
          });
        }
        return true;
      },
      forget: (forWorkspace: string, target: StopAndRestoreTarget): void => {
        const key = id(forWorkspace, target);
        initialized.current.add(key);
        receipts.current.delete(key);
        runs.current.delete(key);
        shown.current.delete(key);
      },
    };
  }, []);
  const recoveryRef = useRef(recovery);
  recoveryRef.current = recovery;
  const ready = Boolean(recovery?.ready);
  const pendingQuery = useWorkspaceQuery(workspaceSession, {
    key: `pending-stop-and-restores:${workspaceId}:${ready ? "1" : "0"}`,
    manual: !ready,
    load: () => bridge().pendingStopAndRestores({ workspaceId }),
  });
  const retryPending = pendingQuery.retry;
  useEffect(() => {
    if (!ready) return;
    return bridge().onCollectionAutomationsChanged((event) => {
      if (event.workspaceId === workspaceId) void retryPending();
    });
  }, [ready, workspaceId, retryPending]);
  useEffect(() => {
    if (!ready || !pendingQuery.value) return;
    for (const entry of pendingQuery.value) {
      const target = { target: entry.target, label: entry.label };
      if (
        !store.recover(
          workspaceId,
          entry.target,
          entry.receipts,
          entry.result.status === "restored"
            ? { result: entry.result, undone: entry.filesUndone }
            : null,
        )
      )
        continue;
      const message =
        entry.result.status === "restored" && entry.result.unfinished?.step === "runs"
          ? "dohc has not finished undoing runs."
          : "dohc stopped before restoring every file.";
      recoveryRef.current?.onError(
        message,
        new Error(message),
        () => retry(workspaceId, target, entry.undoingFiles ? "undo" : "stop"),
        `stop-and-restore:${JSON.stringify([workspaceId, keyOf(entry.target)])}`,
      );
    }
  }, [ready, pendingQuery.value, workspaceId, store, retry]);
  useEffect(() => {
    if (!ready || pendingQuery.error === null) return;
    recoveryRef.current?.onError(
      "dohc could not read unfinished Stop and restore progress.",
      pendingQuery.error,
      () => void retryPending(),
      `stop-and-restore:recovery:${workspaceId}`,
    );
  }, [ready, pendingQuery.error, workspaceId, retryPending]);
  return {
    session: session?.workspaceId === workspaceId ? session : null,
    open,
    retry,
    close,
    dismiss: async (identity: string): Promise<boolean> => {
      if (!identity.startsWith("stop-and-restore:")) return false;
      let parsed: unknown;
      try {
        parsed = JSON.parse(identity.slice("stop-and-restore:".length));
      } catch {
        return false;
      }
      if (
        !Array.isArray(parsed) ||
        parsed.length !== 2 ||
        parsed[0] !== workspaceId ||
        typeof parsed[1] !== "string"
      )
        return false;
      const key = parsed[1];
      const target: StopAndRestoreTarget | null = key.startsWith("person:")
        ? { kind: "person", userId: key.slice(7) }
        : key.startsWith("link:")
          ? { kind: "link", grantId: key.slice(5) }
          : null;
      if (target === null) return false;
      await bridge().dismissStopAndRestore({ workspaceId, target });
      store.forget(workspaceId, target);
      setSession((current) =>
        current?.workspaceId === workspaceId && keyOf(current.target.target) === key
          ? null
          : current,
      );
      return true;
    },
    receipts: store,
  };
}
