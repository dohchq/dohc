import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
} from "react";
import { Plug, TriangleAlert } from "lucide-react";
import { AgentGlyph } from "../ui/KindGlyph";
import { isConnectedAgentId, shownAgentName } from "@dohc/workspace-contracts/actor-presentation";
import {
  MIN_SECRET_PASSPHRASE_LENGTH,
  NO_PASSPHRASE_YET,
  OTHER_KEY_PROTECTS,
} from "@dohc/security-contract/secret-passphrase";
import type { CloudStatusResult, SyncStatusResult } from "../../ipc/bridgeContract";
import { listAgents, type DesktopUserSettings } from "../../settings/userSettings";
import {
  canonicalCloudOrigin,
  DRIVE_CONNECTION_FAILED,
  SIGN_IN_UNFINISHED,
  DRIVE_SERVER_ORIGIN,
} from "../../workspaces/cloudConfiguration";
import { buildSyncCode } from "../../workspaces/syncCode";
import { NOT_ON_SERVER } from "../../workspaces/syncFailureWords";
import { bridge } from "../bridge";
import { DriveConnectionHelp } from "../CloudLogin";
import { stopKeepingEngineDocs } from "../collab/engineDocLease";
import {
  changesSent,
  SERVER_UNREACHABLE_KEEPS,
  SYNC_NOT_CONNECTED,
  SYNC_SIGN_IN_EXPIRED,
  SYNC_UNCONFIRMED_ACCOUNT,
} from "../cloudSyncWords";
import { ipcErrorMessage } from "../ipcError";
import { openLinkExternally } from "../linkActivation";
import type { ConnectionErrorReport } from "../shell/connectionNotices";
import { formatChatTime } from "../time";
import { PrimaryButton, SecondaryButton } from "../ui/controls";
import { CopyButton, type CopySecret } from "../ui/CopyButton";
import { PendingState } from "../ui/PendingState";
import { useRequestSequence } from "../useRequestSequence";
import {
  changesUploading,
  filesSyncedAtMs,
  UPDATE_REQUIRED_LABEL,
} from "../workbench/WorkspaceSyncStatus";
import { CloudAccountRow } from "./CloudAccountRow";
import { AccountDevicesRow } from "./AccountDevicesRow";
import { CloudUsageRow } from "./CloudUsageRow";
import { PhoneConnectRow } from "./PhoneConnectRow";
import { SettingRow, SwitchControl } from "./SettingRow";
import { WorkspaceCopyRow } from "./WorkspaceCopyRow";

const SYNC_CODE_SECRET: CopySecret = {
  what: "the workspace code",
  again: "Copy it again from Settings.",
};
const PASSPHRASE_TOO_SHORT = `Enter at least ${MIN_SECRET_PASSPHRASE_LENGTH} characters to protect synced secrets.`;
const PASSPHRASE_EMPTY = "Enter the protected-file passphrase.";
export const REPLACES_PASSPHRASE =
  "A new passphrase replaces any earlier one, and the earlier one stops working.";
// What turning sync off leaves alone. Groups and received shares sync on
// their own, so a pause here does not reach them.
export const SYNC_OFF_KEEPS =
  "Turning this off keeps your work, History, and shares. Groups you joined keep syncing.";
export const SYNC_OFF_KEEPS_WITH_RECEIVED =
  "Turning this off keeps your work, History, and shares. Groups you joined and received shares keep syncing.";
// Why the switch cannot turn on while nobody is signed in. The Server row sits
// in the row above.
export const SYNC_ON_NEEDS_SERVER = "Sign in to turn sync on.";

// The shell's own read of this workspace's server connection, so opening
// Settings reads nothing new.
export type CloudSettings = {
  homeName?: string;
  // Null while the shell reads it, or after the read failed.
  status: CloudStatusResult | null;
  unreadable: boolean;
  // Reads the status again. The shell ignores a call made for a workspace
  // it no longer shows.
  onChanged: () => void;
  // Signs in to the given server, or asks for your own server's address.
  onConnect: (serverUrl?: string) => void;
  // A sign-in to your own server that this page asked for just finished, so
  // this home syncs with it. Taken once.
  signedInToSync?: number | null;
  onSignedInToSyncTaken?: () => void;
  // How this home's sync is going, for the line under its switch.
  syncStatus?: SyncStatusResult | null;
  // Signs in again to the same server, with no Disconnect first.
  onSignInAgain?: () => void;
  // The same guard as onChanged applies.
  onError: (error: ConnectionErrorReport) => void;
  // Retires the previous setup notice and returns this attempt's failure
  // reporter. The shell keeps track even if Settings closes and opens again.
  beginEnableSync: () => (error: ConnectionErrorReport) => void;
  // A failure that reaches every workspace, such as Disconnect's. It goes to
  // whichever workspace is open when it arrives, with no workspace guard.
  onAccountError: (error: ConnectionErrorReport) => void;
  // Whether shared-with-me holds a received share, which keeps syncing while
  // this workspace's sync is off.
  hasReceivedShares?: boolean;
  // Opens the deletion review. The shell owns it, so it outlives this page
  // and the account row.
  onDeleteAccount: (account: { email: string; server: string }) => void;
};

type SyncPause = NonNullable<CloudStatusResult["syncPause"]>;

type WorkspaceSync = Required<
  Pick<CloudStatusResult, "workspaceSynced" | "workspaceSyncConnected" | "workspaceSecretState">
> & { syncPause?: SyncPause };

type PassphrasePurpose = "protect" | "unlock";

// Turning on dohc Drive from a signed-out page: the browser signs in, then
// this workspace starts syncing.
type DriveSignIn =
  | { kind: "idle" }
  | { kind: "failed" }
  | { kind: "starting" }
  | { kind: "waiting"; userCode: string; verificationUri: string }
  | { kind: "refused"; reason: string };

const DRIVE_POLL_MS = 3000;

// Settings' Sync and sharing page: the server account and this workspace's
// local sync setting. Pausing needs no account.
export function CloudSyncSettings(props: {
  workspaceId: string;
  sharedView?: boolean;
  cloud: CloudSettings;
  // Settings › Agents, which names the agent that paused sync.
  agents?: DesktopUserSettings["agents"];
}) {
  const { status } = props.cloud;
  const home = props.cloud.homeName ? `“${props.cloud.homeName}”` : "this home";
  const [changed, setChanged] = useState<WorkspaceSync | null>(null);
  const [syncBusy, setSyncBusy] = useState<"enable" | "stop" | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [prompt, setPrompt] = useState<{
    purpose: PassphrasePurpose;
    loginAttempt?: number;
  } | null>(null);
  // Turning sync on was refused because the server doesn't have this workspace.
  const [refusedNotOnServer, setRefusedNotOnServer] = useState(false);
  // Why turning sync on failed. Other failures can take the place of its toast,
  // so the row keeps the reason until the next try.
  const [stopped, setStopped] = useState<string | null>(null);
  const [lastFailedEnable, setLastFailedEnable] = useState(0);
  const passphrasePurpose = prompt?.purpose ?? null;
  const [passphrase, setPassphrase] = useState("");
  const [drive, setDrive] = useState<DriveSignIn>({ kind: "idle" });
  // Bumped on a workspace switch and when the page closes, so an answer that
  // arrives after either paints nothing here.
  const requests = useRequestSequence([props.workspaceId]);
  // Drive's sign-in waits on the browser, so it counts apart: pausing sync
  // meanwhile doesn't end it. This home then stays paused once it finishes.
  const driveRequests = useRequestSequence([props.workspaceId]);
  // Read between polls: a sign-in finished elsewhere ends Drive's wait.
  const connected = useRef(status?.connected === true);
  connected.current = status?.connected === true;
  // Retire a previous account's form and retries before painting a new account.
  // Counted apart from requests, so stops and enables still supersede each other.
  const account = useRef(status?.sessionKey);
  const signOuts = useRef(0);

  useEffect(() => {
    setSyncBusy(null);
    setSyncError(null);
    setPrompt(null);
    setPassphrase("");
    setDrive({ kind: "idle" });
    setRefusedNotOnServer(false);
    setStopped(null);
  }, [props.workspaceId]);
  useEffect(() => setChanged(null), [status, props.workspaceId]);
  useLayoutEffect(() => {
    if (!status?.settled) return;
    const previous = account.current;
    account.current = status.sessionKey;
    if (status.connected && (!previous || status.sessionKey === previous)) return;
    signOuts.current += 1;
    setSyncBusy((busy) => (busy === "enable" ? null : busy));
    setSyncError(null);
    setPrompt(null);
    setPassphrase("");
    setRefusedNotOnServer(false);
    setStopped(null);
  }, [status?.settled, status?.connected, status?.sessionKey]);

  const sync: WorkspaceSync = changed ?? {
    workspaceSynced: status?.workspaceSynced ?? false,
    workspaceSyncConnected: status?.workspaceSyncConnected ?? false,
    workspaceSecretState: status?.workspaceSecretState ?? "none",
    ...(status?.syncPause ? { syncPause: status.syncPause } : {}),
  };
  useEffect(() => {
    if (sync.workspaceSynced) setStopped(null);
  }, [sync.workspaceSynced]);
  // Sync is on, but nothing syncs. A switch can only read on or off, so the
  // row offers Try again, or Sign in again, and Pause sync in its place.
  const unconfirmed = sync.workspaceSynced && !sync.workspaceSyncConnected;
  const { syncStatus } = props.cloud;
  // A conflict can take priority over the expired session in the status line.
  const expired =
    sync.workspaceSynced &&
    sync.workspaceSyncConnected &&
    (syncStatus?.signInExpired === true || syncStatus?.state === "sign-in-expired");
  const held = unconfirmed || expired;
  // The buttons go when either action works or the account is confirmed on
  // its own. Focus they held moves to the switch that takes their place once
  // it can be used, or to the Server row while signed out, where the switch
  // can't turn on. Focus the person moved to another control stays there.
  // A busy switch or a status still loading has nothing to focus yet, so the
  // move waits for the next answer.
  const syncSwitch = useRef<HTMLButtonElement | null>(null);
  const connectButton = useRef<HTMLButtonElement | null>(null);
  const actionHeldFocus = useRef(false);
  useEffect(() => {
    if (held || !actionHeldFocus.current) return;
    const target =
      syncSwitch.current?.disabled === false ? syncSwitch.current : connectButton.current;
    if (!target) return;
    actionHeldFocus.current = false;
    if (document.activeElement === document.body) target.focus();
  }, [held, syncBusy, status]);
  const holdsFocus = {
    onFocus: () => {
      actionHeldFocus.current = true;
    },
    onBlur: (event: FocusEvent) => {
      if (event.relatedTarget) actionHeldFocus.current = false;
    },
  };
  const relayUrl = status?.relayUrl?.trim() ?? "";
  // The join handle: one copyable line carrying the workspace id and its
  // relay. Absent when anything it needs is missing.
  const syncCode = useMemo(() => {
    if (!sync.workspaceSynced || !sync.workspaceSyncConnected || expired || !relayUrl) return null;
    try {
      return buildSyncCode({ workspaceId: props.workspaceId, relayUrl });
    } catch {
      return null;
    }
  }, [expired, props.workspaceId, relayUrl, sync.workspaceSyncConnected, sync.workspaceSynced]);

  async function enableSync(options?: { loginAttempt?: number }) {
    const request = requests.next();
    const signOutsAtStart = signOuts.current;
    // The callbacks of the workspace this attempt is for. The page can close
    // before main answers, and the result still matters: the shell's status
    // and its notices hear it, for this workspace only.
    const cloud = props.cloud;
    const reportEnableFailure = cloud.beginEnableSync();
    const here = () => requests.isCurrent(request) && signOuts.current === signOutsAtStart;
    const purpose = passphrasePurpose;
    setSyncBusy("enable");
    setSyncError(null);
    setRefusedNotOnServer(false);
    setStopped(null);
    const keepAgain = stopKeepingEngineDocs(props.workspaceId);
    try {
      await bridge().cloudEnableSync({
        workspaceId: props.workspaceId,
        ...(purpose ? { passphrase } : {}),
        ...(status?.sessionKey ? { expectedSessionKey: status.sessionKey } : {}),
        ...(options?.loginAttempt !== undefined ? { loginAttempt: options.loginAttempt } : {}),
      });
      if (here()) {
        setChanged({
          workspaceSynced: true,
          workspaceSyncConnected: true,
          workspaceSecretState:
            purpose === "unlock" ? "protected-key-present" : sync.workspaceSecretState,
        });
        setPrompt(null);
        setPassphrase("");
      }
      cloud.onChanged();
    } catch (cause) {
      keepAgain();
      const message = cause instanceof Error ? cause.message : String(cause);
      const reason = [NO_PASSPHRASE_YET, OTHER_KEY_PROTECTS].find((words) =>
        message.includes(words),
      );
      if (here() && reason) {
        setPrompt({ purpose: purpose ?? "unlock", ...options });
        setSyncError(reason);
        return;
      }
      // Without the quoted names, which can say "passphrase" too.
      if (here() && /passphrase/i.test(message.replace(/[“"].*[”"]/gsu, ""))) {
        const nextPurpose = /unlock/i.test(message) ? "unlock" : "protect";
        setPrompt({ purpose: nextPurpose, ...options });
        // When enabling sync triggered the prompt before the user saw a field,
        // open the form cleanly instead of showing a premature validation error.
        setSyncError(
          purpose === null && /passphrase required/i.test(message)
            ? null
            : /could not/i.test(message)
              ? "That passphrase could not unlock synced secrets."
              : PASSPHRASE_TOO_SHORT,
        );
        return;
      }
      // The row below says so, and offers the way on.
      if (here() && message.includes(NOT_ON_SERVER)) {
        setRefusedNotOnServer(true);
        return;
      }
      // Nothing on this page can fix an engine, relay, or claim failure, so
      // it leaves with the toast and Notices row every operational failure
      // uses. So does any failure that arrives after the page closed. Its
      // retry then opens the page again.
      const words = ipcErrorMessage(cause, "dohc could not enable sync for this workspace.");
      if (here() && !sync.workspaceSynced) {
        setStopped(words);
        // Some Collections may already be on the server even though sync stayed off.
        setLastFailedEnable(request);
      }
      reportEnableFailure({
        message: words,
        cause,
        serverUrl: null,
        retry: () => {
          if (!here()) return false;
          void enableSync(options);
          return true;
        },
      });
    } finally {
      if (here()) setSyncBusy(null);
    }
  }

  // One click: sign in to dohc Drive in the browser, then sync this workspace.
  // Enabling asks for the passphrase here when protected files need one. Each
  // poll names this sign-in, so one started for another server, here or in
  // another window, never completes it.
  async function turnOnDrive() {
    const request = driveRequests.next();
    const here = () => driveRequests.isCurrent(request);
    const cloud = props.cloud;
    const stop = () => {
      if (here()) driveRequests.next();
      setDrive({ kind: "idle" });
    };
    // Main resumes a home that already syncs, unless it was paused meanwhile.
    const syncsNext = !props.sharedView && !sync.workspaceSynced;
    // The sign-in finished, but this page couldn't go on to sync. Closing the
    // page leaves setup, so sync never starts by itself afterwards.
    const signedInOnly = (loginAttempt: number, cause?: unknown) => {
      cloud.onChanged();
      cloud.onError({
        message: `You're signed in to dohc Drive, but ${home} isn't syncing yet.`,
        cause,
        serverUrl: null,
        retry: () => {
          if (!here()) return false;
          void enableSync({ loginAttempt });
          return true;
        },
      });
    };
    let attempt: number | null = null;
    setDrive({ kind: "starting" });
    try {
      const started = await bridge().cloudLoginStart({ serverUrl: DRIVE_SERVER_ORIGIN });
      attempt = started.attempt;
      if (!here()) return;
      if (connected.current) return stop();
      setDrive({
        kind: "waiting",
        userCode: started.userCode,
        verificationUri: started.verificationUri,
      });
      void openLinkExternally(started.verificationUri);
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, DRIVE_POLL_MS));
        if (!here()) return;
        if (connected.current) return stop();
        const result = await bridge().cloudLoginPoll({ attempt: started.attempt });
        if (!here()) {
          if (result.status === "complete" && syncsNext) signedInOnly(started.attempt);
          return;
        }
        if (result.status === "pending") continue;
        if (result.status !== "complete") {
          setDrive({
            kind: "refused",
            reason:
              result.status === "denied"
                ? "The request was denied in the browser."
                : "This code expired. Try again.",
          });
          return;
        }
        break;
      }
      setDrive({ kind: "idle" });
      cloud.onChanged();
      if (syncsNext) await enableSync({ loginAttempt: started.attempt });
    } catch (cause) {
      const message = ipcErrorMessage(cause, "dohc could not reach dohc Drive.");
      if (attempt !== null && syncsNext && message === SIGN_IN_UNFINISHED) {
        if (here()) setDrive({ kind: "idle" });
        signedInOnly(attempt, cause);
        return;
      }
      if (!here()) return;
      // Another sign-in took over this one; there is nothing to report.
      if (connected.current) return stop();
      setDrive({ kind: message === DRIVE_CONNECTION_FAILED ? "failed" : "idle" });
      cloud.onError({
        message,
        cause,
        serverUrl: DRIVE_SERVER_ORIGIN,
        retry: () => {
          if (!here()) return false;
          void turnOnDrive();
          return true;
        },
      });
    }
  }

  // Your own server's address is asked for above this page. Its sign-in ends
  // here the way Drive's does, with this home syncing.
  const signedInToSync = props.cloud.signedInToSync ?? null;
  useEffect(() => {
    if (signedInToSync === null || !status?.settled || !status.connected) return;
    props.cloud.onSignedInToSyncTaken?.();
    if (!props.sharedView && !status.workspaceSynced)
      void enableSync({ loginAttempt: signedInToSync });
  }, [signedInToSync, status]);

  // A local pause: main keeps the workspace's relay claim, shares, and history,
  // and turning sync on again resumes it.
  async function stopSync() {
    const request = requests.next();
    const cloud = props.cloud;
    const workspaceId = props.workspaceId;
    const here = () => requests.isCurrent(request);
    const secretState = sync.workspaceSecretState;
    setSyncBusy("stop");
    setSyncError(null);
    try {
      const result = await bridge().cloudStopSync();
      if (here() && result.workspaceId === workspaceId) {
        setChanged({
          workspaceSynced: false,
          workspaceSyncConnected: false,
          workspaceSecretState: secretState,
          ...(result.syncPause ? { syncPause: result.syncPause } : {}),
        });
        setPrompt(null);
        setPassphrase("");
      }
      cloud.onChanged();
    } catch (cause) {
      cloud.onError({
        message: ipcErrorMessage(cause, "dohc could not pause sync for this workspace."),
        cause,
        serverUrl: null,
        retry: () => {
          if (!here()) return false;
          void stopSync();
          return true;
        },
      });
    } finally {
      if (here()) setSyncBusy(null);
    }
  }

  if (!status?.settled) {
    if (!props.cloud.unreadable) {
      return (
        <PendingState label="Checking your server connection…" testId="settings-cloud-checking" />
      );
    }
    // The shell's toast and Notices row give the reason. The row says what
    // failed, in the unconfirmed account line's look, and reads again.
    return (
      <SettingRow
        title="Server"
        testId="settings-row-server"
        description={
          <span data-testid="settings-cloud-unreadable" className="flex gap-1 text-danger">
            <TriangleAlert size={12} aria-hidden className="mt-0.5 shrink-0" />
            <span>dohc could not read this workspace's sync status.</span>
          </span>
        }
      >
        <SecondaryButton onClick={props.cloud.onChanged}>Try again</SecondaryButton>
      </SettingRow>
    );
  }

  // Signed out of a workspace that already syncs with another server: the way
  // back is that server, not Drive.
  const workspaceServer = status.connected
    ? null
    : canonicalCloudOrigin(
        status.workspaceServerUrl ?? "",
        bridge().insecureLoopbackServersForTests,
      );
  const otherServer =
    workspaceServer !== null && workspaceServer !== DRIVE_SERVER_ORIGIN ? workspaceServer : null;
  // A home that belongs to Drive syncs nowhere else.
  const ownServer = workspaceServer !== DRIVE_SERVER_ORIGIN;
  const ownInstead = ownServer && drive.kind === "failed";
  const connectRow = otherServer ? (
    <SettingRow
      title="Server"
      testId="settings-row-server"
      description={
        <span data-testid="settings-workspace-server">
          This workspace syncs with {new URL(otherServer).host}.
        </span>
      }
    >
      <PrimaryButton
        ref={connectButton}
        data-testid="settings-cloud-connect"
        onClick={() => props.cloud.onConnect(otherServer)}
      >
        Sign in
      </PrimaryButton>
    </SettingRow>
  ) : (
    <SettingRow
      title="Server"
      testId="settings-row-server"
      description={
        drive.kind === "waiting" ? (
          <span data-testid="settings-drive-waiting">
            Approve code <span className="font-mono text-ink">{drive.userCode}</span> in your
            browser.
          </span>
        ) : drive.kind === "refused" ? (
          <span data-testid="settings-drive-refused" role="alert" className="text-danger">
            {drive.reason}
          </span>
        ) : drive.kind === "failed" ? (
          <DriveConnectionHelp ownServer={ownServer} />
        ) : !props.sharedView && !status.workspaceSynced ? (
          <>
            Signing in uploads all of {home} and keeps it in sync. You choose what to share
            separately.
          </>
        ) : undefined
      }
    >
      {drive.kind === "waiting" ? (
        <>
          <SecondaryButton
            data-testid="settings-drive-cancel"
            onClick={() => {
              driveRequests.next();
              setDrive({ kind: "idle" });
            }}
          >
            Cancel
          </SecondaryButton>
          <PrimaryButton
            data-testid="settings-drive-open-browser"
            onClick={() => void openLinkExternally(drive.verificationUri)}
          >
            Open browser
          </PrimaryButton>
        </>
      ) : (
        <>
          {ownInstead ? (
            <PrimaryButton
              ref={connectButton}
              data-testid="settings-cloud-connect"
              onClick={() => props.cloud.onConnect()}
            >
              Use your own server
            </PrimaryButton>
          ) : ownServer ? (
            <SecondaryButton
              data-testid="settings-cloud-connect"
              disabled={drive.kind === "starting"}
              onClick={() => props.cloud.onConnect()}
            >
              Use your own server
            </SecondaryButton>
          ) : null}
          {ownInstead ? (
            <SecondaryButton data-testid="settings-cloud-drive" onClick={() => void turnOnDrive()}>
              Try dohc Drive again
            </SecondaryButton>
          ) : (
            <PrimaryButton
              ref={connectButton}
              data-testid="settings-cloud-drive"
              disabled={drive.kind === "starting"}
              onClick={() => void turnOnDrive()}
            >
              {drive.kind === "starting"
                ? "Starting…"
                : drive.kind === "failed"
                  ? "Try dohc Drive again"
                  : "Turn on dohc Drive"}
            </PrimaryButton>
          )}
        </>
      )}
    </SettingRow>
  );
  // Signed out, a workspace this computer's person owns still offers its
  // switch: pausing needs no account, and turning sync on does.
  if (!status.connected && !status.workspaceSyncOwned) return connectRow;

  const syncPause = sync.workspaceSynced ? undefined : sync.syncPause;
  const needsServer = !status.connected && !sync.workspaceSynced;
  const secretState: WorkspaceSync["workspaceSecretState"] =
    sync.workspaceSynced && sync.workspaceSyncConnected
      ? syncStatus?.protectedFiles === "locked"
        ? "protected-key-missing"
        : syncStatus?.protectedFiles === "need-passphrase"
          ? "protected-key-present"
          : sync.workspaceSecretState
      : "none";
  // The server a phone can connect to, while this computer is signed in to it.
  const phoneServer = status.connected
    ? canonicalCloudOrigin(status.serverUrl ?? "", bridge().insecureLoopbackServersForTests)
    : null;

  return (
    <>
      {status.connected ? (
        <CloudAccountRow
          email={status.email ?? ""}
          presentation={status.ownPresentation}
          serverUrl={status.serverUrl ?? ""}
          networkAccess={status.networkAccess ?? null}
          onSettled={props.cloud.onChanged}
          onError={props.cloud.onAccountError}
          onDelete={props.cloud.onDeleteAccount}
        />
      ) : (
        connectRow
      )}
      {status.connected ? (
        <CloudUsageRow
          sessionKey={
            // Read again after setup succeeds or stops, and when a limit
            // stops sync or there is room again.
            status.sessionKey
              ? [
                  status.sessionKey,
                  lastFailedEnable,
                  sync.workspaceSynced,
                  !!syncStatus?.lastSyncedAtMs,
                  syncStatus?.syncFailure?.cause === "limit-reached",
                ].join("|")
              : null
          }
        />
      ) : null}
      {status.connected && status.sessionKey ? (
        <AccountDevicesRow sessionKey={status.sessionKey} serverUrl={status.serverUrl ?? ""} />
      ) : null}
      {/* Main refuses to enroll a shared view: it syncs through its share. */}
      {props.sharedView ? null : (
        <>
          <SettingRow
            title="Sync this workspace"
            testId="settings-row-sync-workspace"
            description={
              unconfirmed && !status.connected ? (
                // Disconnecting is a choice, not a fault: the Server row sits
                // in the row above.
                <span data-testid="cloud-workspace-not-connected">{SYNC_NOT_CONNECTED}</span>
              ) : held ? (
                <span
                  data-testid={
                    expired ? "cloud-workspace-sign-in-expired" : "cloud-workspace-relink"
                  }
                  className="flex gap-1 text-danger"
                >
                  <TriangleAlert size={12} aria-hidden className="mt-0.5 shrink-0" />
                  <span>{expired ? SYNC_SIGN_IN_EXPIRED : SYNC_UNCONFIRMED_ACCOUNT}</span>
                </span>
              ) : stopped !== null && syncBusy === null && !sync.workspaceSynced ? (
                <span data-testid="cloud-sync-stopped" className="flex gap-1 text-danger">
                  <TriangleAlert size={12} aria-hidden className="mt-0.5 shrink-0" />
                  <span>{stopped}</span>
                </span>
              ) : syncPause || needsServer ? (
                <>
                  {syncPause ? <SyncPausedLine pause={syncPause} agents={props.agents} /> : null}
                  {needsServer ? (
                    <span data-testid="cloud-sync-needs-server" className="block">
                      {SYNC_ON_NEEDS_SERVER}
                    </span>
                  ) : null}
                </>
              ) : sync.workspaceSynced || (syncBusy === "enable" && passphrasePurpose === null) ? (
                <>
                  <SyncProgressLine status={syncStatus ?? null} starting={syncBusy === "enable"} />
                  <span className="block">
                    {props.cloud.hasReceivedShares ? SYNC_OFF_KEEPS_WITH_RECEIVED : SYNC_OFF_KEEPS}
                  </span>
                </>
              ) : (
                <>Sync uploads all of {home} to your server. You choose what to share separately.</>
              )
            }
          >
            {held ? (
              <>
                {/* Enabling again reads this account's saved session, which
                    resumes sync when it owns the workspace. Another account
                    gets main's reason in a notice, and Disconnect above is
                    the way to the right one. */}
                {expired ? (
                  // Main stopped this workspace's engine on the refused
                  // sign-in. A new sign-in rebuilds it; enabling again can't.
                  <SecondaryButton
                    data-testid="cloud-sign-in-again"
                    disabled={syncBusy !== null || !props.cloud.onSignInAgain}
                    onClick={() => props.cloud.onSignInAgain?.()}
                  >
                    Sign in again
                  </SecondaryButton>
                ) : status.connected ? (
                  <SecondaryButton
                    data-testid="cloud-relink-workspace"
                    disabled={syncBusy !== null}
                    {...holdsFocus}
                    onClick={() => void enableSync()}
                  >
                    Try again
                  </SecondaryButton>
                ) : null}
                {/* The switch's off: it saves the pause, so neither a restart
                    nor a sign-in resumes sync. */}
                <SecondaryButton
                  data-testid="cloud-pause-sync"
                  disabled={syncBusy !== null}
                  {...holdsFocus}
                  onClick={() => void stopSync()}
                >
                  Pause sync
                </SecondaryButton>
              </>
            ) : (
              // Off pauses sync on this computer, and on resumes it, so
              // neither asks first. The switch moves at the click and holds
              // still until main answers.
              <SwitchControl
                ref={syncSwitch}
                label="Sync this workspace"
                checked={
                  syncBusy === "stop"
                    ? false
                    : sync.workspaceSynced || (syncBusy === "enable" && passphrasePurpose === null)
                }
                busy={syncBusy !== null}
                disabled={
                  syncBusy !== null ||
                  needsServer ||
                  (!sync.workspaceSynced && passphrasePurpose !== null)
                }
                onChange={(on) => void (on ? enableSync() : stopSync())}
              />
            )}
          </SettingRow>
          <WorkspaceCopyRow
            key={props.workspaceId}
            workspaceId={props.workspaceId}
            home={home}
            offered={
              status.connected &&
              (refusedNotOnServer ||
                (sync.workspaceSynced &&
                  syncStatus?.syncFailure?.cause === "workspace-unavailable"))
            }
          />
          {syncCode ? (
            <SettingRow title="Workspace code" testId="cloud-sync-code-block">
              <CopyButton
                key={syncCode}
                getText={() => syncCode}
                label="Copy code"
                size="button"
                sensitive={SYNC_CODE_SECRET}
                testId="cloud-sync-code"
              />
            </SettingRow>
          ) : null}
          {passphrasePurpose !== null || secretState !== "none" ? (
            <ProtectedFilesRow
              secretState={secretState}
              protectedFiles={syncStatus?.protectedFiles}
              protectedFilesConfirmed={syncStatus?.protectedFilesConfirmed === true}
              workspaceSynced={sync.workspaceSynced}
              purpose={passphrasePurpose}
              passphrase={passphrase}
              error={syncError}
              busy={syncBusy !== null}
              onStart={(next) => {
                setSyncError(null);
                setPrompt({ purpose: next });
              }}
              onCancel={() => {
                requests.next();
                setPrompt(null);
                setPassphrase("");
                setSyncError(null);
              }}
              onPassphrase={setPassphrase}
              onSubmit={() => {
                // Try again asked for the passphrase; the form goes once it unlocks.
                if (held) actionHeldFocus.current = true;
                void enableSync({ loginAttempt: prompt?.loginAttempt });
              }}
            />
          ) : null}
        </>
      )}
      {phoneServer ? <PhoneConnectRow serverOrigin={phoneServer} /> : null}
    </>
  );
}

// How far this home's files are: uploading, on the server, or waiting for the
// server to come back. Anything that needs the person has its own Notice.
function SyncProgressLine(props: { status: SyncStatusResult | null; starting: boolean }) {
  const { status } = props;
  const words = () => {
    if (status?.updateRequired) return UPDATE_REQUIRED_LABEL[status.updateRequired];
    if (status?.state === "sync-failed")
      return status.syncFailure?.cause === "server-unreachable" ? SERVER_UNREACHABLE_KEEPS : null;
    const uploaded = status ? changesUploading(status) : undefined;
    if (props.starting || uploaded)
      return uploaded ? `Uploading… ${changesSent(uploaded)} so far.` : "Uploading…";
    if (status?.state === "syncing") return "Syncing…";
    const syncedAtMs = status && filesSyncedAtMs(status);
    return syncedAtMs ? `Files synced as of ${formatChatTime(syncedAtMs).label}.` : null;
  };
  const line = words();
  return line ? (
    <span data-testid="cloud-sync-progress" className="block tabular-nums text-ink">
      {line}
    </span>
  ) : null;
}

// Who paused this workspace's sync, and when. An agent carries the agent mark.
function SyncPausedLine(props: {
  pause: SyncPause;
  agents: DesktopUserSettings["agents"] | undefined;
}) {
  const { author } = props.pause;
  const time = formatChatTime(props.pause.atMs);
  // A person pause from another installation id (a copied or reset registry)
  // names nobody. A connected agent takes the plug beside the name it gave, or "Agent".
  // Your agent goes by its name in Settings › Agents, or its id once Settings no longer lists it.
  const connected = author.kind === "agent" && isConnectedAgentId(author.agentId);
  const settingsName =
    author.kind === "agent" && !connected && props.agents
      ? listAgents({ agents: props.agents }).find(({ id }) => id === author.agentId)?.name
      : undefined;
  const Mark = connected ? Plug : AgentGlyph;
  const by =
    author.kind === "agent" ? (
      <span className="text-agent">
        <Mark
          size={12}
          strokeWidth={1.9}
          aria-hidden
          data-agent-mark={connected ? "connected" : "agent"}
          className="mr-0.5 inline align-[-2px]"
        />
        <span className="sr-only">{connected ? "connected agent " : "agent "}</span>
        {shownAgentName(author.agentName) ??
          (connected ? "Agent" : (settingsName ?? author.agentId))}
      </span>
    ) : author.self ? (
      "you"
    ) : null;
  return (
    <span data-testid="cloud-sync-paused" className="inline-flex flex-wrap gap-x-2">
      <span>Paused{by ? <> by {by}</> : null}</span> <time dateTime={time.iso}>{time.label}</time>
    </span>
  );
}

// Protect and Unlock, and the passphrase field either one opens.
export function ProtectedFilesRow(props: {
  secretState: WorkspaceSync["workspaceSecretState"];
  protectedFiles?: SyncStatusResult["protectedFiles"];
  protectedFilesConfirmed?: boolean;
  workspaceSynced?: boolean;
  purpose: PassphrasePurpose | null;
  passphrase: string;
  error: string | null;
  busy: boolean;
  onStart: (purpose: PassphrasePurpose) => void;
  onCancel: () => void;
  onPassphrase: (passphrase: string) => void;
  onSubmit: () => void;
}) {
  const tooShort =
    props.purpose === "protect"
      ? props.passphrase.length < MIN_SECRET_PASSPHRASE_LENGTH
      : props.passphrase.length === 0;
  // A passphrase left in the field, rather than taken to its button, says how
  // to use it. Every other Settings field saves on leave; this one doesn't.
  const [left, setLeft] = useState(false);
  const [refused, setRefused] = useState<PassphrasePurpose | null>(null);
  if (refused !== null && refused !== props.purpose) setRefused(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (props.purpose !== null) input.current?.focus();
  }, [props.purpose]);
  const errorId = useId();
  const error =
    (refused === null ? null : refused === "protect" ? PASSPHRASE_TOO_SHORT : PASSPHRASE_EMPTY) ??
    props.error;
  const needPassphrase = props.protectedFiles === "need-passphrase";
  const confirmedProtected =
    !needPassphrase &&
    props.secretState === "protected-key-present" &&
    props.protectedFilesConfirmed === true;
  const settingFirst = needPassphrase || props.workspaceSynced === false;
  const ProtectButton = needPassphrase ? PrimaryButton : SecondaryButton;
  const hint =
    !left || !props.passphrase
      ? null
      : props.purpose === "protect" && tooShort
        ? PASSPHRASE_TOO_SHORT
        : `Press ${props.purpose === "protect" ? "Protect" : "Unlock"} to use this passphrase.`;
  const idleDescription =
    props.secretState === "protected-key-missing" || props.protectedFiles === "locked"
      ? "Protected files from your other computers wait until you unlock them."
      : needPassphrase
        ? "Other computers can't open protected files such as .env until you set a passphrase."
        : confirmedProtected
          ? "Protected with a passphrase. Other computers use it to unlock files such as .env."
          : undefined;
  return (
    <SettingRow
      title="Protected files"
      testId="settings-row-protected-files"
      description={
        error ? (
          <span id={errorId} data-testid="cloud-sync-error" role="alert" className="text-danger">
            {error}
          </span>
        ) : hint ? (
          <span data-testid="cloud-sync-hint" role="alert" className="text-warning">
            {hint}
          </span>
        ) : props.purpose === "protect" ? (
          settingFirst ? (
            `Choose a passphrase of at least ${MIN_SECRET_PASSPHRASE_LENGTH} characters so your other computers can open protected files.`
          ) : (
            <span data-testid="cloud-sync-replace-warning">{REPLACES_PASSPHRASE}</span>
          )
        ) : (
          idleDescription
        )
      }
    >
      {props.purpose !== null ? (
        <form
          className="flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (props.busy) return;
            if (tooShort) {
              setRefused(props.purpose);
              input.current?.focus();
            } else props.onSubmit();
          }}
          // Moving between the passphrase and its button isn't leaving.
          onBlur={(event) => {
            const next = event.relatedTarget;
            setLeft(!(next instanceof Node && event.currentTarget.contains(next)));
          }}
        >
          <input
            ref={input}
            type="password"
            spellCheck={false}
            aria-label="Passphrase"
            aria-invalid={error !== null}
            aria-describedby={error ? errorId : undefined}
            // A passphrase typed and not yet used is lost if Settings closes.
            data-unsaved={props.passphrase ? true : undefined}
            data-testid="cloud-sync-passphrase"
            value={props.passphrase}
            onChange={(event) => {
              setLeft(false);
              setRefused(null);
              props.onPassphrase(event.currentTarget.value);
            }}
            className="h-8 w-40 rounded-md border border-line bg-bg px-2 text-[13px] text-ink aria-invalid:border-danger"
          />
          <PrimaryButton
            type="submit"
            data-testid="cloud-sync-passphrase-submit"
            disabled={props.busy}
          >
            {props.purpose === "protect"
              ? props.busy
                ? "Protecting…"
                : "Protect"
              : props.busy
                ? "Unlocking…"
                : "Unlock"}
          </PrimaryButton>
          <SecondaryButton
            type="button"
            data-testid="cloud-sync-passphrase-cancel"
            disabled={props.busy}
            onClick={props.onCancel}
          >
            Cancel
          </SecondaryButton>
        </form>
      ) : props.secretState === "protected-key-present" ? (
        <ProtectButton data-testid="cloud-protect-secrets" onClick={() => props.onStart("protect")}>
          {needPassphrase
            ? "Set passphrase"
            : confirmedProtected
              ? "Change passphrase"
              : "Protect with a passphrase"}
        </ProtectButton>
      ) : (
        <SecondaryButton data-testid="cloud-unlock-secrets" onClick={() => props.onStart("unlock")}>
          Unlock protected files
        </SecondaryButton>
      )}
    </SettingRow>
  );
}
