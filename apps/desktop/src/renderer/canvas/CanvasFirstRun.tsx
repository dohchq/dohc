import { useCallback, useState } from "react";
import type {
  DesktopUserSettingsResult,
  WorkspaceSummary as Workspace,
} from "../../ipc/bridgeContract";
import { useMenuCommandsWithoutWorkspace } from "../appMenuCommands";
import { JoinSyncedWorkspace } from "../JoinSyncedWorkspace";
import { NewWorkspaceCard, openExistingFolder } from "../NewWorkspaceCard";
import { OpenSharedView } from "../OpenSharedView";
import { dialogPanel, Overlay } from "../Overlay";
import { ReportsPrivacyDialog } from "../settings/ReportsPrivacyDialog";
import { ConnectionNotices, useConnectionNotices } from "../shell/connectionNotices";
import { useStandalonePrivacy } from "../shell/useStandalonePrivacy";
import { ShellErrorReporter, ShellNoticeClear } from "../shell/useShellError";
import { useWindowNotices } from "../shell/useWindowNotices";
// Welcome loads before the canvas home, so it brings the canvas styles itself.
import "./shell.css";

export function CanvasFirstRun(props: {
  onWorkspaceCreated: (workspace: Workspace) => void;
  onWorkspaceReady: (workspace: Workspace) => void;
  userSettings?: DesktopUserSettingsResult | null;
  onUserSettingsChange?: (result: DesktopUserSettingsResult) => void;
}) {
  const [route, setRoute] = useState<"share" | "join" | null>(null);
  const [joining, setJoining] = useState(false);
  const [retryServerUrl, setRetryServerUrl] = useState("");

  const connectionNotices = useConnectionNotices();
  const {
    update,
    crash: crashReportNotice,
    keptTyping,
  } = useWindowNotices(null, connectionNotices);

  const openExisting = useCallback(async () => {
    const workspace = await openExistingFolder((cause, folder) =>
      connectionNotices.reportOpenFolderFailure(cause, folder, () => void openExisting()),
    );
    if (workspace) props.onWorkspaceReady(workspace);
  }, [connectionNotices, props.onWorkspaceReady]);

  useMenuCommandsWithoutWorkspace(
    connectionNotices.reportError,
    update.run,
    () => void openExisting(),
  );

  const {
    privacyOpen,
    setPrivacyOpen,
    savePrivacy,
    effectivePrivacy,
    reportsNoticeShown,
    openNoticeTarget,
  } = useStandalonePrivacy(props, connectionNotices);
  const reopen = useCallback((target: "share" | "join") => {
    return (serverUrl: string | null) => {
      setRetryServerUrl(serverUrl ?? "");
      setRoute(target);
    };
  }, []);

  const closeRoute = useCallback(() => {
    setRetryServerUrl("");
    setRoute(null);
  }, []);

  return (
    <ShellErrorReporter.Provider value={connectionNotices.reportFailure}>
      <ShellNoticeClear.Provider value={connectionNotices.clearIdentity}>
        <NewWorkspaceCard
          canvasHome
          onOpenExisting={openExisting}
          onWorkspaceReady={props.onWorkspaceCreated}
          onOpenShare={() => setRoute("share")}
          onJoinSynced={() => setRoute("join")}
        />
        {route === "share" ? (
          <Overlay onClose={closeRoute} panelProps={dialogPanel("Open a share")}>
            <div className="dohc-elevated w-[min(480px,calc(100vw-32px))] rounded-xl border border-line bg-panel p-5">
              <OpenSharedView
                onWorkspaceReady={props.onWorkspaceReady}
                onBack={closeRoute}
                onConnectionError={connectionNotices.reporter(reopen("share"))}
                initialServerUrl={retryServerUrl}
              />
            </div>
          </Overlay>
        ) : route === "join" ? (
          <Overlay
            onClose={joining ? undefined : closeRoute}
            panelProps={dialogPanel("Join a synced workspace")}
          >
            <JoinSyncedWorkspace
              onWorkspaceReady={props.onWorkspaceReady}
              onJoiningChange={setJoining}
              onBack={closeRoute}
              onConnectionError={connectionNotices.reporter(reopen("join"))}
              initialServerUrl={retryServerUrl}
            />
          </Overlay>
        ) : null}
        {privacyOpen && effectivePrivacy ? (
          <ReportsPrivacyDialog
            privacy={effectivePrivacy}
            onChange={savePrivacy}
            onError={(message, cause, retry) =>
              connectionNotices.reportFailure({
                message,
                cause,
                retry: retry ? () => void retry() : null,
              })
            }
            onClose={() => setPrivacyOpen(false)}
          />
        ) : null}
        <ConnectionNotices
          notices={connectionNotices.notices}
          reportFailure={connectionNotices.reportFailure}
          onRetry={connectionNotices.retryNotice}
          onAction={connectionNotices.runNoticeAction}
          onHide={connectionNotices.hideNotice}
          onDismiss={connectionNotices.dismissNotice}
          onShown={reportsNoticeShown}
          onOpenTarget={openNoticeTarget}
          {...crashReportNotice}
          keptTyping={keptTyping.keptTyping}
          onDismissKeptTyping={keptTyping.dismiss}
        />
      </ShellNoticeClear.Provider>
    </ShellErrorReporter.Provider>
  );
}
