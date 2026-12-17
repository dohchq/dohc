import { AlertTriangle, Users } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { APP_CHECK_FALLBACK_MESSAGE } from "../appCopy";
import type { SitePackageInfo } from "../../../../desktop/src/ipc/bridgeContract";
import { bridge } from "../../../../desktop/src/renderer/bridge";
import { useAsyncResponseEffect } from "../../../../desktop/src/renderer/useAsyncResponseEffect";
import type { AboutNotices } from "../../../../desktop/src/renderer/workbench/AccessStatus";
import type { PinnedApp } from "./pinnedApps";
import { ipcErrorMessage } from "../../../../desktop/src/renderer/ipcError";
import type { AppLookup } from "../../../../desktop/src/renderer/HtmlPreviewView";

export type AppsLoadState =
  | { status: "loading" }
  | { status: "ready"; workspaceId: string; apps: SitePackageInfo[] }
  | { status: "failed"; workspaceId: string };

export interface WorkspaceApps {
  state: AppsLoadState;
  retry: () => void;
}

/** Whether the workspace has an app to show. */
export function hasApps(apps: WorkspaceApps): boolean {
  return apps.state.status === "ready" && apps.state.apps.length > 0;
}

// The workspace's apps, for the sidebar's App rows and Pinned. Every settled file listing refetches them, so an app an
// agent writes appears by itself. The list stays while that runs; only a
// first load, or another workspace, shows loading. Try again keeps the
// failure on screen until the new answer replaces it. A failed read goes to
// the shell's error hook as one Notices row per workspace, which a later read
// clears.
export function useApps(
  workspaceId: string,
  filesSettledRevision: number,
  notices: AboutNotices,
  enabled: boolean,
): WorkspaceApps & { lookup: AppLookup } {
  const [state, setState] = useState<AppsLoadState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  // The request key (`workspaceId:revision:attempt`) that the latest settled answer covers.
  const requestKey = `${workspaceId}:${filesSettledRevision}:${attempt}`;
  const [settledKey, setSettledKey] = useState<string | null>(null);
  const retry = useCallback(() => setAttempt((current) => current + 1), []);

  useAsyncResponseEffect(
    () => (enabled ? bridge().listSites({ workspaceId }) : null),
    {
      onSuccess: (result) => {
        notices.clear(appsIdentity(workspaceId));
        // An unchanged list keeps the shown state, so the sidebar and the
        // app folder sets built from it keep their identity.
        setState((current) =>
          current.status === "ready" &&
          current.workspaceId === workspaceId &&
          JSON.stringify(current.apps) === JSON.stringify(result.sites)
            ? current
            : { status: "ready", workspaceId, apps: result.sites },
        );
        setSettledKey(requestKey);
      },
      onError: (error) => {
        setState({ status: "failed", workspaceId });
        setSettledKey(requestKey);
        notices.report({
          identity: appsIdentity(workspaceId),
          message: ipcErrorMessage(error, "dohc could not load apps."),
          cause: error,
          retry,
        });
      },
    },
    [workspaceId, filesSettledRevision, attempt, notices, enabled],
  );

  // The row goes when the workspace closes or changes, so its Try again
  // always reads the workspace on screen.
  useEffect(() => () => notices.clear(appsIdentity(workspaceId)), [notices, workspaceId]);

  return useMemo(() => {
    const shown: AppsLoadState =
      state.status !== "loading" && state.workspaceId !== workspaceId
        ? { status: "loading" }
        : state;
    const lookup: AppLookup = !enabled
      ? "unknown"
      : settledKey !== requestKey
        ? "pending"
        : shown.status === "ready"
          ? "known"
          : "unknown";
    return { state: shown, lookup, retry };
  }, [enabled, requestKey, retry, settledKey, state, workspaceId]);
}

function appsIdentity(workspaceId: string): string {
  return `apps:${workspaceId}`;
}

function appDiagnosticLabel(app: SitePackageInfo): string | null {
  const diagnostic =
    app.diagnostics.find((entry) => entry.severity === "error") ?? app.diagnostics[0];
  if (!diagnostic) return null;
  const prefix = diagnostic.severity === "error" ? "Error" : "Warning";
  const detail = diagnostic.message || APP_CHECK_FALLBACK_MESSAGE;
  return diagnostic.path ? `${prefix}: ${detail} (${diagnostic.path})` : `${prefix}: ${detail}`;
}

export function AppMarks({ app }: { app: SitePackageInfo }) {
  const diagnosticLabel = appDiagnosticLabel(app);
  return (
    <>
      {app.authority.kind === "share" ? (
        <span
          data-testid="sites-shared-label"
          role="img"
          aria-label="Shared"
          title="Shared"
          className="shrink-0 text-muted"
        >
          <Users size={13} aria-hidden />
        </span>
      ) : null}
      {diagnosticLabel ? (
        <span
          data-testid="sites-diagnostic-indicator"
          role="img"
          aria-label={diagnosticLabel}
          title={diagnosticLabel}
          className="shrink-0 text-warning"
        >
          <AlertTriangle size={13} aria-hidden />
        </span>
      ) : null}
    </>
  );
}

/** What the shell hands the sidebar about the workspace's Apps. */
export interface ExplorerApps extends WorkspaceApps {
  // Apps pinned to the sidebar in this workspace, by folder.
  pinnedApps: readonly string[];
  // Resolved titles for pinned apps so Apps shows immediately before listSites settles.
  pinnedAppDetails?: readonly PinnedApp[];
  onSetPinned: (appRoot: string, pinned: boolean) => void;
  onNewApp?: (() => void) | undefined;
  onAddWorkshopIsland?: (() => void) | undefined;
  // The workspace's Workshop Island has an update waiting.
  islandUpdate?: boolean;
}
