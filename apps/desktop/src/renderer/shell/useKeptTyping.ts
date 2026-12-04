import { useCallback, useEffect, useState } from "react";
import type { KeptTyping } from "../../ipc/bridgeContract";
import { withErrorWords } from "../../ipc/errorWords";
import { bridge } from "../bridge";
import { useRequestSequence } from "../useRequestSequence";
import type { useShellError } from "./useShellError";

const NONE: readonly KeptTyping[] = [];
export const KEPT_TYPING_LIST = "kept-typing-list";

// Typing kept for workspaces no longer in the list, such as one whose join
// failed. Main says when it changes, as it does for Notices. A list that fails
// keeps the last one and files a row with Try again.
export function useKeptTyping(notices: {
  reportFailure: ReturnType<typeof useShellError>["reportShellFailure"];
  clearIdentity: (identity: string) => void;
}): {
  keptTyping: readonly KeptTyping[];
  settled: boolean;
  failure: { error: unknown } | null;
  retry: () => void;
  dismiss: (kept: KeptTyping) => Promise<void>;
} {
  const [keptTyping, setKeptTyping] = useState(NONE);
  const [settled, setSettled] = useState(false);
  const [failure, setFailure] = useState<{ error: unknown } | null>(null);
  const requests = useRequestSequence();
  const refresh = useCallback(async () => {
    const request = requests.next();
    try {
      const listed = await bridge().listKeptTyping({});
      if (!requests.isCurrent(request)) return;
      setKeptTyping(listed);
      setFailure(null);
    } catch (error) {
      if (!requests.isCurrent(request)) return;
      setFailure({ error });
    }
    setSettled(true);
  }, [requests]);
  const retry = useCallback(() => void refresh(), [refresh]);
  useEffect(() => {
    const unsubscribe = bridge().onNoticesChanged(retry);
    retry();
    return unsubscribe;
  }, [retry]);
  const { reportFailure, clearIdentity } = notices;
  useEffect(() => {
    if (!failure) {
      clearIdentity(KEPT_TYPING_LIST);
      return;
    }
    reportFailure({
      message: withErrorWords(
        "dohc could not read typing kept from workspaces no longer in your list.",
        failure.error,
      ),
      cause: failure.error,
      retry,
      retryStays: true,
      repeat: true,
      identity: KEPT_TYPING_LIST,
    });
  }, [failure, reportFailure, clearIdentity, retry]);
  const dismiss = useCallback(
    async (kept: KeptTyping) => {
      await bridge().dismissKeptTyping({ workspaceId: kept.workspaceId, recordId: kept.recordId });
      await refresh();
    },
    [refresh],
  );
  return { keptTyping, settled, failure, retry, dismiss };
}
