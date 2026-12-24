import { useCallback, useEffect, useRef, useState } from "react";
import { bridge } from "../bridge";
import { noteOpenVersion } from "../documentVersionKey";
import { ipcErrorMessage } from "../ipcError";
import { useRequestSequence } from "../useRequestSequence";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";

/** The version this workspace is on. Its name can come later than its id. */
export type ActiveVersion = { id: string; name?: string };

const READ_AGAIN_MS = 2_000;

/** The version this workspace is on, or null until it is known. */
export function useActiveVersion(options: {
  workspaceId: string;
  ready: boolean;
  /** Moves when the open version may have changed. */
  versionEpoch: number;
  /** The version the canvases shown were read in. */
  home: ActiveVersion | null;
  /** The version changed without anyone telling this window, as while it was opening. */
  onMoved: (versionId: string) => void;
}) {
  const { workspaceId, ready, versionEpoch, home } = options;
  const [known, setKnown] = useState<ActiveVersion | null>(null);
  const version = !known || (known.id === home?.id && !known.name) ? (home ?? known) : known;
  if (version) noteOpenVersion(workspaceId, version.id);
  const latest = useRef({ version, onMoved: options.onMoved });
  latest.current = { version, onMoved: options.onMoved };
  const { value, error, retry } = useWorkspaceQuery(useWorkspaceSession(), {
    key: "open-version",
    manual: true,
    load: async (): Promise<ActiveVersion> => {
      const { versions, activeVersionId } = await bridge().listWorkspaceVersions({ workspaceId });
      return { id: activeVersionId, name: versions.find(({ id }) => id === activeVersionId)?.name };
    },
  });
  useEffect(() => {
    if (ready) void retry();
  }, [ready, versionEpoch, retry]);
  useEffect(() => {
    if (!value) return;
    const { version, onMoved } = latest.current;
    setKnown((now) => (now?.id === value.id && now.name === value.name ? now : value));
    if (version && version.id !== value.id) onMoved(value.id);
  }, [value]);
  useEffect(() => {
    if (!error) return;
    const timer = setTimeout(() => void retry(), READ_AGAIN_MS);
    return () => clearTimeout(timer);
  }, [error, retry]);
  // A change says which version it left open, so another version's name never outlives it.
  const changedTo = useCallback(
    (id: string) => setKnown((now) => (now?.id === id ? now : { id })),
    [],
  );
  return { version, changedTo };
}

/** Goes back to Main once this window's open edits are saved. */
export function useBackToMain(options: {
  workspaceId: string;
  /** Saves open edits and holds writes, or throws, until the returned release. */
  beginLineageOperation: () => Promise<() => void>;
  onWorkspaceStateChanged: (activeVersionId?: string) => void;
  reportError: (message: string, error: unknown) => void;
}): { switching: boolean; backToMain: () => void } {
  const { workspaceId, beginLineageOperation, onWorkspaceStateChanged, reportError } = options;
  const [switching, setSwitching] = useState(false);
  const running = useRef(false);
  const requests = useRequestSequence([workspaceId]);
  const run = useCallback(async () => {
    if (running.current) return;
    running.current = true;
    const mine = requests.next();
    setSwitching(true);
    let release: (() => void) | undefined;
    let sent = false;
    let activeVersionId: string | undefined;
    try {
      release = await beginLineageOperation();
      if (!requests.isCurrent(mine)) return;
      sent = true;
      ({ activeVersionId } = await bridge().switchWorkspaceVersion({
        workspaceId,
        versionId: "main",
      }));
    } catch (error) {
      if (requests.isCurrent(mine))
        reportError(ipcErrorMessage(error, "dohc could not go back to Main."), error);
    } finally {
      // Main closes open documents before it switches, so they reopen even when the switch failed.
      if (sent && requests.isCurrent(mine)) onWorkspaceStateChanged(activeVersionId);
      release?.();
      running.current = false;
      if (requests.isCurrent(mine)) setSwitching(false);
    }
  }, [workspaceId, requests, beginLineageOperation, onWorkspaceStateChanged, reportError]);
  return { switching, backToMain: useCallback(() => void run(), [run]) };
}
