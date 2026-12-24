import { useCallback, useEffect, useMemo, useState } from "react";
import { bridge } from "../bridge";
import { ipcErrorMessage } from "../ipcError";
import { useRequestSequence } from "../useRequestSequence";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";

export type OpenVersion = { name: string; switching: boolean; backToMain: () => void };

/** The version this workspace is on and the way back to Main, or null on Main. */
export function useOpenVersion(options: {
  workspaceId: string;
  ready: boolean;
  /** Moves when the open version may have changed. */
  versionEpoch: number;
  /** Saves open edits and holds writes, or throws, until the returned release. */
  beginLineageOperation: () => Promise<() => void>;
  onWorkspaceStateChanged: () => void;
  reportError: (message: string, error: unknown) => void;
}): OpenVersion | null {
  const {
    workspaceId,
    ready,
    versionEpoch,
    beginLineageOperation,
    onWorkspaceStateChanged,
    reportError,
  } = options;
  const { value: name, retry } = useWorkspaceQuery(useWorkspaceSession(), {
    key: "open-version",
    manual: true,
    load: async () => {
      const { versions, activeVersionId } = await bridge().listWorkspaceVersions({ workspaceId });
      const open = versions.find(({ id }) => id === activeVersionId);
      return open?.kind === "named" ? open.name : null;
    },
  });
  useEffect(() => {
    if (ready) void retry();
  }, [ready, versionEpoch, retry]);
  const [switching, setSwitching] = useState(false);
  const requests = useRequestSequence([workspaceId]);
  const backToMain = useCallback(async () => {
    const mine = requests.next();
    setSwitching(true);
    let release: (() => void) | undefined;
    let sent = false;
    try {
      release = await beginLineageOperation();
      if (!requests.isCurrent(mine)) return;
      sent = true;
      await bridge().switchWorkspaceVersion({ workspaceId, versionId: "main" });
    } catch (error) {
      if (requests.isCurrent(mine))
        reportError(ipcErrorMessage(error, "dohc could not go back to Main."), error);
    } finally {
      // Main closes open documents before it switches, so they reopen even when the switch failed.
      if (sent && requests.isCurrent(mine)) onWorkspaceStateChanged();
      release?.();
      if (requests.isCurrent(mine)) setSwitching(false);
    }
  }, [workspaceId, requests, beginLineageOperation, onWorkspaceStateChanged, reportError]);
  return useMemo(
    () => (name ? { name, switching, backToMain: () => void backToMain() } : null),
    [name, switching, backToMain],
  );
}
