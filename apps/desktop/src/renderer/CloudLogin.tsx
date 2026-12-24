import { useRequestSequence } from "./useRequestSequence";
import { Cloud, ExternalLink, Loader2, X } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Overlay, dialogPanel } from "./Overlay";
import type { CloudStatusResult } from "../ipc/bridgeContract";
import {
  canonicalCloudOrigin,
  DRIVE_CONNECTION_FAILED,
  DRIVE_SERVER_ORIGIN,
  serverDisplayName,
} from "../workspaces/cloudConfiguration";
import { bridge } from "./bridge";
import { ipcErrorMessage } from "./ipcError";
import { openLinkExternally } from "./linkActivation";
import { CloudAccountRow } from "./settings/CloudAccountRow";
import {
  ConnectionNotices,
  useConnectionNotices,
  type ConnectionNoticeHost,
} from "./shell/connectionNotices";
import { FieldError, IconButton, PrimaryButton, RetryRow, SecondaryButton } from "./ui/controls";
import { CopyButton } from "./ui/CopyButton";

// A link can arrive while someone is signing in. Keep the address they
// are editing and let an existing share or join flow finish first.
export function ServerLinkDialog({
  serverUrl,
  onShown,
  defer,
  notices,
  children,
}: {
  serverUrl?: string | null;
  onShown?: () => void;
  defer: boolean;
  notices?: Pick<ReturnType<typeof useConnectionNotices>, "reporter">;
  children?: ReactNode;
}) {
  const [connectingTo, setConnectingTo] = useState<string | null>(null);
  useEffect(() => {
    if (!serverUrl || defer) return;
    onShown?.();
    setConnectingTo((open) => open ?? serverUrl);
  }, [serverUrl, onShown, defer]);
  if (connectingTo === null) return children ?? null;
  const close = () => setConnectingTo(null);
  return (
    <Overlay key="connect" onClose={close} panelProps={dialogPanel("Sync and sharing")}>
      <CloudLogin
        initialServerUrl={connectingTo}
        onClose={close}
        onConnected={close}
        onConnectionError={notices?.reporter((url) => setConnectingTo(url ?? ""))}
      />
    </Overlay>
  );
}

const SETUP_GUIDE_URL = "https://github.com/dohchq/dohc/blob/main/docs/how-to/self-host.md";
function DriveInfoLink() {
  return (
    <button
      type="button"
      onClick={() => void openLinkExternally("https://dohc.computer/#drive")}
      className="inline-flex items-center gap-1 text-[12px] text-muted underline underline-offset-2 transition-colors hover:text-ink"
    >
      <ExternalLink size={12} aria-hidden />
      About dohc Drive
    </button>
  );
}

function ChoiceButton(props: {
  testId: string;
  disabled: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      data-testid={props.testId}
      disabled={props.disabled}
      onClick={props.onClick}
      className="mt-3 block w-fit text-[12px] text-muted underline underline-offset-2 transition-colors hover:text-ink"
    >
      {props.children}
    </button>
  );
}

// Your own server helps only where someone can still choose one.
export function DriveConnectionHelp(props: { ownServer: boolean }) {
  return (
    <span className="block text-[12px] leading-relaxed text-muted">
      dohc Drive is paused or unavailable right now. Your work on this computer is fine
      {props.ownServer ? ", and you can sync with your own server" : ""}. <DriveInfoLink />
    </span>
  );
}

type Phase =
  | { kind: "loading" }
  // Main could not say whether this machine has a session. Say that rather
  // than guessing "disconnected"; the notice carries the failure and Try again.
  | { kind: "unknown" }
  | { kind: "disconnected"; driveFailed?: boolean }
  | { kind: "connecting" }
  | { kind: "code"; userCode: string; verificationUri: string }
  | { kind: "connected"; email: string }
  // The browser answered and refused the code. That is an outcome of the flow
  // the user just watched, not an error to route elsewhere, so it stays here
  // next to the form that restarts it.
  | { kind: "refused"; reason: string };

function checkServerAddress(value: string): { origin: string } | { problem: string } {
  const typed = value.trim();
  if (!typed) return { problem: "Enter your server address." };
  const origin = canonicalCloudOrigin(typed, bridge().insecureLoopbackServersForTests);
  if (origin) return { origin };
  try {
    if (new URL(typed).protocol === "http:") {
      return { problem: "Enter an HTTPS server address." };
    }
  } catch {
    // Not a URL at all — the example address is the useful correction.
  }
  return { problem: "Enter a server address like https://dohc.example.com." };
}

// Signing in: dohc Drive first, or your own server by its address, then the
// device-authorization flow. Open the browser to approve it, show the short
// code to compare, poll until the session lands. The token never reaches this process — main stores
// it encrypted; we only ever render status, server, and email. Main discovers
// the sync relay from the server, so there is no relay field here. Local work
// needs none of this: this panel only ever adds sync and sharing on top.
// Syncing a workspace is a setting, on Settings' Sync and sharing page. Hosts
// outside a workspace have no such page, so a session found here shows its
// account row, the same one that page shows.
export function CloudLogin(
  props: {
    // Fired when a device-flow login completes inside this panel (the join
    // surface re-checks its own gate on it; the shell moves on to Settings).
    // `attempt` names the sign-in that finished, for a host that syncs next.
    onConnected?: (attempt?: number) => void;
    // Also fire onConnected when the first check finds a session already here.
    // The shell's dialog uses it to hand an existing session to Settings, where
    // its account row and sync switch live.
    handOffSession?: boolean;
    // Sign in again to the server of the session already here, for a session
    // the server stopped accepting, or to initialServerUrl while signed out of
    // it. The first check starts the sign-in, with no Disconnect first, and
    // its approval replaces the session. Every retry stays at that server.
    // Ahead of handOffSession.
    renew?: boolean;
    // Open on the address field, for a host whose own button was "Use your own
    // server".
    ownServer?: boolean;
    // The work this opens lives on initialServerUrl, so no other server can stand in for it.
    onlyThere?: boolean;
    // What signing in here does, above the choice.
    note?: ReactNode;
    // Nested inside another elevated card (join/open-shared/handoff signed-out
    // gates): drop this panel's own frame so cards never stack elevation, and
    // leave focus to the host.
    embedded?: boolean;
    // The host already titles the step (a step title, a section header): drop
    // this panel's own heading so the name is not said twice.
    untitled?: boolean;
    onClose?: () => void;
    // onConnectionError decides where a failed connect, poll, status check, or
    // disconnect goes. A host that takes it owns the toast and the Notices row,
    // so the failure outlives this panel and survives the route change that
    // closes it. Without it the panel raises its own through the same
    // components.
  } & ConnectionNoticeHost,
) {
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });
  const [statusAttempt, setStatusAttempt] = useState(0);
  // Inline only for what the user can fix in the field in front of them.
  const [addressProblem, setAddressProblem] = useState<string | null>(null);
  const [serverUrlTouched, setServerUrlTouched] = useState(false);
  const [serverUrl, setServerUrl] = useState(props.initialServerUrl ?? "");
  // Drive needs no address, so the field waits until someone picks their own
  // server. A host that names your own server decides, and so does the last
  // one here.
  const canChoose =
    !props.ownServer && (!props.initialServerUrl || props.initialServerUrl === DRIVE_SERVER_ORIGIN);
  const startsOwn = !canChoose;
  const [own, setOwn] = useState(startsOwn);
  // Reported by the server itself: whether it answers from the open internet
  // or only from a private network.
  const [networkAccess, setNetworkAccess] = useState<"private" | "public" | null>(null);
  // The session's server while signing in again there. A failed or refused
  // attempt offers Sign in again at it, never an address to change.
  const [renewOrigin, setRenewOrigin] = useState<string | null>(null);
  // The sign-in the browser approved here. Asking again about its session
  // doesn't start another, and still tells the host which one finished.
  const approvedRef = useRef<number | null>(null);
  const pollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Set only by a Try again on a failed status check, read by the check it
  // starts.
  const recheckRef = useRef(false);
  const serverUrlInput = useRef<HTMLInputElement | null>(null);
  const driveButton = useRef<HTMLButtonElement | null>(null);
  const serverUrlId = useId();
  const sessionRef = useRequestSequence();
  // Used only when nothing above this panel owns connection notices, so a
  // panel rendered on its own still reaches the same toast and Notices row.
  const ownNotices = useConnectionNotices();
  const ownsNotices = props.onConnectionError === undefined;
  const reportOwnError = useMemo(() => ownNotices.reporter(), [ownNotices.reporter]);
  const reportConnectionError = props.onConnectionError ?? reportOwnError;

  function clearPollTimer() {
    if (pollTimer.current) {
      clearTimeout(pollTimer.current);
      pollTimer.current = null;
    }
  }

  // Runs the status check again. The ref is what tells that run it was asked
  // for, so a session it finds reaches the host like a fresh sign-in does.
  function recheckStatus() {
    recheckRef.current = true;
    setStatusAttempt((attempt) => attempt + 1);
  }

  // A retry the owner can hold after this panel closes. It answers false once
  // the panel is gone or has started a newer attempt, and the owner reopens
  // the panel instead of rerunning an attempt nothing is watching.
  function retryFor(session: number, run: () => void): () => boolean {
    return () => {
      if (!sessionRef.isCurrent(session)) return false;
      run();
      return true;
    };
  }

  // Main owns the truth about the session. The address only moves when main
  // reports it, so a status without one leaves what the user typed in place
  // to retry with.
  function applyStatus(status: CloudStatusResult, email?: string) {
    if (status.serverUrl) {
      const drive = status.serverUrl === DRIVE_SERVER_ORIGIN;
      // The field is for your own server, so it never holds Drive's address.
      setServerUrl(drive && !status.connected ? "" : status.serverUrl);
      if (!props.initialServerUrl && !props.ownServer) setOwn(!drive);
    }
    setNetworkAccess(status.networkAccess ?? null);
    setPhase(
      status.connected
        ? { kind: "connected", email: email ?? status.email ?? "" }
        : { kind: "disconnected" },
    );
  }

  useEffect(() => {
    const session = sessionRef.next();
    // Only a user-asked recheck tells the host about a session it found. A
    // mount is not news: the host ran its own check, unless it asked to hear.
    const announceSession = recheckRef.current || props.handOffSession === true;
    recheckRef.current = false;
    clearPollTimer();
    setPhase({ kind: "loading" });
    setAddressProblem(null);
    setServerUrlTouched(false);
    setServerUrl(props.initialServerUrl ?? "");
    setOwn(startsOwn);
    setNetworkAccess(null);
    void bridge()
      .cloudStatus()
      .then((status) => {
        if (!sessionRef.isCurrent(session)) return;
        // A session at another server belongs to someone else's choice, so a
        // named renewal shows it instead of replacing it.
        const named = props.initialServerUrl;
        const elsewhere = status.connected && !!named && status.serverUrl !== named;
        const renewAt = named || status.serverUrl;
        if (props.renew && approvedRef.current === null && renewAt && !elsewhere) {
          setRenewOrigin(renewAt);
          void connect(renewAt);
          return;
        }
        applyStatus(status);
        if (announceSession && status.connected)
          props.onConnected?.(approvedRef.current ?? undefined);
      })
      .catch((cause: unknown) => {
        if (!sessionRef.isCurrent(session)) return;
        // Nothing on screen can recover this one, so the notice carries the
        // only way back: run the check again.
        setPhase({ kind: "unknown" });
        reportConnectionError({
          // Main rejects a status check with an engine or IPC failure, not
          // with a sentence for the user. Say what dohc could not do.
          message: "dohc could not check this connection.",
          cause,
          serverUrl: null,
          retry: retryFor(session, recheckStatus),
        });
      });
    return () => {
      if (sessionRef.isCurrent(session)) sessionRef.next();
      clearPollTimer();
    };
    // A notice can retry a different address while this panel is already open.
  }, [props.initialServerUrl, statusAttempt]);

  function pollUntilDone(session: number, origin: string, attempt: number) {
    pollTimer.current = setTimeout(() => {
      void bridge()
        .cloudLoginPoll({ attempt })
        .then((result) => {
          if (!sessionRef.isCurrent(session)) return;
          if (result.status === "pending") return pollUntilDone(session, origin, attempt);
          if (result.status === "complete") {
            approvedRef.current = attempt;
            void bridge()
              .cloudStatus()
              .then((status) => {
                if (!sessionRef.isCurrent(session)) return;
                // Main owns the session, and this answer is newer than the
                // poll. A browser approval that did not leave a session on
                // this machine has to read as disconnected.
                applyStatus(status, result.email ?? status.email ?? "");
                if (status.connected) props.onConnected?.(attempt);
              })
              .catch((cause: unknown) => {
                if (!sessionRef.isCurrent(session)) return;
                // The approval happened, but nothing here can say what the
                // session is now. Do not announce a connection main has not
                // confirmed; the notice carries the way to ask again.
                setPhase({ kind: "unknown" });
                reportConnectionError({
                  message: "dohc could not check this connection after sign-in.",
                  cause,
                  serverUrl: origin,
                  retry: retryFor(session, recheckStatus),
                });
              });
          } else {
            setPhase({
              kind: "refused",
              reason:
                result.status === "denied"
                  ? "The request was denied in the browser."
                  : "This code expired. Try again.",
            });
          }
        })
        .catch((cause) => {
          if (!sessionRef.isCurrent(session)) return;
          // The code on screen is unreachable now, so the form comes back and
          // a retry starts the whole flow again at the same address.
          connectionFailed(session, origin, cause, "dohc could not reach the server.");
        });
    }, 3000);
  }

  function cancelCode() {
    sessionRef.next();
    clearPollTimer();
    setPhase({ kind: "disconnected" });
  }

  function connectionFailed(session: number, origin: string, cause: unknown, fallback: string) {
    const message = ipcErrorMessage(cause, fallback);
    setPhase({
      kind: "disconnected",
      driveFailed: origin === DRIVE_SERVER_ORIGIN && message === DRIVE_CONNECTION_FAILED,
    });
    reportConnectionError({
      message,
      cause,
      serverUrl: origin,
      retry: retryFor(session, () => void connect(origin)),
    });
  }

  function submitConnect() {
    setServerUrlTouched(true);
    const address = checkServerAddress(serverUrl);
    if ("problem" in address) {
      setAddressProblem(address.problem);
      serverUrlInput.current?.focus();
      return;
    }
    void connect(address.origin);
  }

  // Takes the canonical origin rather than reading the field, so a retry runs
  // the address that failed even after the field moved on or went away.
  async function connect(origin: string) {
    const session = sessionRef.next();
    clearPollTimer();
    setAddressProblem(null);
    setServerUrl(origin);
    setNetworkAccess(null);
    setPhase({ kind: "connecting" });
    try {
      const started = await bridge().cloudLoginStart({ serverUrl: origin });
      if (!sessionRef.isCurrent(session)) return;
      setPhase({
        kind: "code",
        userCode: started.userCode,
        verificationUri: started.verificationUri,
      });
      void openLinkExternally(started.verificationUri);
      pollUntilDone(session, origin, started.attempt);
    } catch (cause) {
      if (!sessionRef.isCurrent(session)) return;
      connectionFailed(
        session,
        origin,
        cause,
        "dohc could not reach this server. Check the address.",
      );
    }
  }

  // A failed disconnect is already reported, so the read after it raises no
  // second notice: the panel just stops claiming to know.
  async function settleDisconnect(failed: boolean) {
    const session = sessionRef.next();
    clearPollTimer();
    if (!failed) {
      // The panel was opened for a named server, so its field goes back to it.
      setServerUrl((url) => props.initialServerUrl || (url === DRIVE_SERVER_ORIGIN ? "" : url));
      setPhase({ kind: "disconnected" });
      return;
    }
    try {
      const status = await bridge().cloudStatus();
      if (sessionRef.isCurrent(session)) applyStatus(status);
    } catch {
      if (sessionRef.isCurrent(session)) setPhase({ kind: "unknown" });
    }
  }

  const connecting = phase.kind === "connecting";
  const driveFailed = phase.kind === "disconnected" && phase.driveFailed === true;
  const ownInstead = driveFailed && !props.onlyThere && renewOrigin === null;

  // In its own dialog the first step takes focus when it appears. A host that
  // embeds the panel decides its own focus.
  useEffect(() => {
    if (props.embedded || phase.kind !== "disconnected") return;
    (serverUrlInput.current ?? driveButton.current)?.focus();
  }, [phase.kind, props.embedded]);
  // The button that was pressed goes away, so focus moves to what replaced it.
  const choseRef = useRef(false);
  useEffect(() => {
    if (!choseRef.current) return;
    choseRef.current = false;
    (serverUrlInput.current ?? driveButton.current)?.focus();
  }, [own]);
  function choose(next: boolean) {
    choseRef.current = true;
    if (serverUrl === DRIVE_SERVER_ORIGIN) setServerUrl("");
    setAddressProblem(null);
    setServerUrlTouched(false);
    if (driveFailed || phase.kind === "refused") setPhase({ kind: "disconnected" });
    setOwn(next);
  }

  const panel = (
    <div
      data-testid="cloud-sync-panel"
      className={
        props.embedded
          ? "w-full"
          : "dohc-elevated w-105 max-w-[80vw] rounded-xl border border-line bg-panel p-5"
      }
    >
      {props.untitled ? null : (
        <div className="flex items-center gap-2">
          <h2 className="m-0 flex flex-1 items-center gap-1.5 text-base font-semibold text-ink">
            <Cloud size={14} aria-hidden className="text-subtle" />
            Sync and sharing
          </h2>
          {props.onClose ? (
            <IconButton aria-label="Close" title="Close" onClick={props.onClose}>
              <X size={14} aria-hidden />
            </IconButton>
          ) : null}
        </div>
      )}

      {phase.kind === "loading" ? (
        <p className="mb-0 mt-2 text-xs text-subtle">Checking your connection…</p>
      ) : null}

      {/* The check failed, so this panel cannot say what the session is. The
          notice holds the reason; Try again here asks again. */}
      {phase.kind === "unknown" ? (
        <div className="-ml-2 mt-2">
          <RetryRow testId="cloud-connection-unknown" onRetry={recheckStatus} />
        </div>
      ) : null}

      {driveFailed ? (
        <div className="mt-2">
          <DriveConnectionHelp ownServer={ownInstead} />
        </div>
      ) : null}

      {renewOrigin !== null &&
      (phase.kind === "disconnected" || phase.kind === "refused" || phase.kind === "connecting") ? (
        <div data-testid="cloud-renew">
          {phase.kind === "refused" ? (
            <p
              data-testid="cloud-login-refused"
              role="alert"
              className="mb-0 mt-2 text-xs text-danger"
            >
              {phase.reason}
            </p>
          ) : null}
          <p className="mb-2 mt-3 text-[12px] text-muted">Server</p>
          <p data-testid="cloud-renew-server" className="m-0 break-all text-[13px] text-ink">
            {serverDisplayName(renewOrigin) ?? renewOrigin}
          </p>
          <PrimaryButton
            data-testid="cloud-renew-start"
            onClick={() => void connect(renewOrigin)}
            disabled={connecting}
            className="mt-3"
          >
            {connecting ? "Connecting…" : "Sign in again"}
          </PrimaryButton>
        </div>
      ) : phase.kind === "disconnected" ||
        phase.kind === "refused" ||
        phase.kind === "connecting" ? (
        <>
          {/* The browser's own answer, next to the form that starts over. */}
          {phase.kind === "refused" ? (
            <p
              data-testid="cloud-login-refused"
              role="alert"
              className="mb-0 mt-2 text-xs text-danger"
            >
              {phase.reason}
            </p>
          ) : null}
          {props.note ? (
            <p className="mb-0 mt-2 text-[12px] leading-relaxed text-muted">{props.note}</p>
          ) : null}
          {own ? (
            <>
              <form
                noValidate
                onSubmit={(event) => {
                  event.preventDefault();
                  submitConnect();
                }}
              >
                <label
                  htmlFor={serverUrlId}
                  className="mb-2 mt-3 block w-fit text-[12px] text-muted"
                >
                  Server address
                </label>
                {/* While it connects, the address stays in view as the one being tried. */}
                <input
                  ref={serverUrlInput}
                  id={serverUrlId}
                  readOnly={connecting}
                  spellCheck={false}
                  aria-invalid={addressProblem !== null ? true : undefined}
                  aria-describedby={addressProblem !== null ? "cloud-connection-error" : undefined}
                  data-testid="cloud-server-url"
                  // A typed address keeps the dialog open on a click outside it.
                  data-unsaved={serverUrl.trim() !== "" && !connecting ? "" : undefined}
                  value={serverUrl}
                  onChange={(event) => {
                    if (driveFailed) setPhase({ kind: "disconnected" });
                    setServerUrlTouched(true);
                    setServerUrl(event.currentTarget.value);
                    setAddressProblem(null);
                  }}
                  onBlur={() => {
                    if (connecting) return;
                    if (!serverUrlTouched && serverUrl.trim() === "") return;
                    const address = checkServerAddress(serverUrl);
                    setAddressProblem("problem" in address ? address.problem : null);
                  }}
                  placeholder="https://dohc.example.com"
                  className={`w-full rounded-md border bg-bg px-2.5 py-1.5 text-[13px] text-ink placeholder:text-subtle read-only:text-muted ${
                    addressProblem !== null
                      ? "border-danger focus:border-danger!"
                      : "border-line focus:border-ink"
                  }`}
                />
                {/* The one error that stays inline: the field in front of the user
                    is the thing to fix. */}
                {addressProblem ? (
                  <FieldError
                    id="cloud-connection-error"
                    testId="cloud-connection-error"
                    className="mt-2"
                  >
                    {addressProblem}
                  </FieldError>
                ) : null}
                <div className="mt-3 flex flex-wrap items-center gap-3">
                  <PrimaryButton
                    type="submit"
                    data-testid="cloud-connect-start"
                    disabled={connecting}
                  >
                    {connecting ? "Connecting…" : "Connect server"}
                  </PrimaryButton>
                  <button
                    type="button"
                    data-testid="cloud-setup-guide"
                    onClick={() => void openLinkExternally(SETUP_GUIDE_URL)}
                    className="flex items-center gap-1 text-[12px] text-muted underline underline-offset-2 transition-colors hover:text-ink"
                  >
                    <ExternalLink size={12} aria-hidden />
                    How to set up a server
                  </button>
                </div>
              </form>
              {canChoose ? (
                <ChoiceButton
                  testId="cloud-use-drive"
                  disabled={connecting}
                  onClick={() => choose(false)}
                >
                  Use dohc Drive instead
                </ChoiceButton>
              ) : null}
            </>
          ) : (
            <div data-testid="cloud-drive" className="mt-3">
              {ownInstead ? (
                <div className="flex flex-wrap items-center gap-3">
                  <PrimaryButton
                    ref={driveButton}
                    data-testid="cloud-own-server"
                    onClick={() => choose(true)}
                  >
                    Use your own server
                  </PrimaryButton>
                  <SecondaryButton
                    data-testid="cloud-drive-connect"
                    onClick={() => void connect(DRIVE_SERVER_ORIGIN)}
                  >
                    Try dohc Drive again
                  </SecondaryButton>
                </div>
              ) : (
                <>
                  <div className="flex flex-wrap items-center gap-3">
                    <PrimaryButton
                      ref={driveButton}
                      data-testid="cloud-drive-connect"
                      onClick={() => void connect(DRIVE_SERVER_ORIGIN)}
                      disabled={connecting}
                    >
                      {connecting
                        ? "Opening your browser…"
                        : driveFailed
                          ? "Try dohc Drive again"
                          : "Sign in to dohc Drive"}
                    </PrimaryButton>
                    {driveFailed ? null : <DriveInfoLink />}
                  </div>
                  {driveFailed ? null : (
                    <ChoiceButton
                      testId="cloud-own-server"
                      disabled={connecting}
                      onClick={() => choose(true)}
                    >
                      Use your own server
                    </ChoiceButton>
                  )}
                </>
              )}
            </div>
          )}
        </>
      ) : null}

      {phase.kind === "code" ? (
        <div data-testid="cloud-login-pending">
          <p className="mb-0 mt-2 text-xs leading-relaxed text-muted">
            Sign in and approve this computer in your browser. Check that it shows this code.
          </p>
          <div className="my-3 flex items-center justify-between gap-2 rounded-md border border-line bg-panel-2 px-3 py-2">
            <p
              data-testid="cloud-user-code"
              className="m-0 flex-1 text-center font-mono text-2xl font-medium tracking-[0.04em] text-ink"
            >
              {phase.userCode}
            </p>
            <CopyButton
              iconOnly
              label="Copy code"
              testId="cloud-copy-code"
              getText={() => phase.userCode}
            />
          </div>
          <div className="flex items-center gap-2">
            <SecondaryButton
              data-testid="cloud-open-browser"
              onClick={() => void openLinkExternally(phase.verificationUri)}
              className="flex items-center gap-1.5"
            >
              <ExternalLink size={12} aria-hidden />
              Open browser
            </SecondaryButton>
            <SecondaryButton data-testid="cloud-login-cancel" onClick={cancelCode}>
              Cancel
            </SecondaryButton>
          </div>
          <p
            role="status"
            data-testid="cloud-waiting-status"
            className="mb-0 mt-2 flex items-center gap-1.5 text-[12px] text-subtle"
          >
            <Loader2 size={12} aria-hidden className="shrink-0 animate-spin" />
            Waiting for approval
          </p>
        </div>
      ) : null}

      {phase.kind === "connected" ? (
        <div data-testid="cloud-connected" className="mt-2">
          <CloudAccountRow
            email={phase.email}
            serverUrl={serverUrl}
            networkAccess={networkAccess}
            onSettled={settleDisconnect}
            onError={reportConnectionError}
          />
        </div>
      ) : null}
    </div>
  );

  if (!ownsNotices) return panel;
  return (
    <>
      {panel}
      <ConnectionNotices
        notices={ownNotices.notices}
        reportFailure={ownNotices.reportFailure}
        onRetry={ownNotices.retryNotice}
        onHide={ownNotices.hideNotice}
        onDismiss={ownNotices.dismissNotice}
      />
    </>
  );
}
