import { shareSenderLabel } from "@dohc/security-contract/share-labels";
import { isCloudSyncFolderCancelled } from "../ipc/errorWords";
import type { RelayShareReceivedRow, ShareAccess } from "../ipc/bridgeContract";
import { useRequestSequence } from "./useRequestSequence";
import { useEffect, useId, useState, type ComponentProps, type ReactNode } from "react";
import type { ShareHandoffStatus, WorkspaceSummary as Workspace } from "../ipc/bridgeContract";
import { bridge } from "./bridge";
import { CloudLogin } from "./CloudLogin";
import { ipcErrorMessage } from "./ipcError";
import { OpenSharedView, shareLevel } from "./OpenSharedView";
import type { ConnectionNoticeHost } from "./shell/connectionNotices";
import { CopiedFiles, OpenCard } from "./OpenCard";
import { SHARE_ACCESS_WORDS, ShareAccessLevel, SharePersonRow } from "./shareAccess";
import { FieldError, PrimaryButton, SecondaryButton } from "./ui/controls";
import { CHATS_INVITATION_NOTE } from "../notices/noticeTarget";
import { PendingState } from "./ui/PendingState";
import { serverName } from "./workbench/accessReason";

const REFUSED_COPY = "This link no longer works. Choose Open in dohc again in your browser.";
const NETWORK_COPY = "dohc could not reach the server. Check your connection.";
const BUSY_COPY = "The server is busy. Wait a few seconds.";
const MISSING_COPY = "This share isn’t for this account, or it has ended.";
type ReceivedShareState =
  | { kind: "idle" }
  | { kind: "loading"; shareId: string }
  | { kind: "missing"; shareId: string; removed: string | null }
  | { kind: "failed"; shareId: string; message: string }
  // A Group invitation or message request waits in Chats.
  | { kind: "chats"; shareId: string }
  | {
      kind: "ready";
      shareId: string;
      share: RelayShareReceivedRow;
    };

async function lookupReceivedShare(shareId: string): Promise<ReceivedShareState> {
  const result = await bridge().getRelayReceivedShare({ shareId });
  if (!result.found) return { kind: "missing", shareId, removed: result.removed?.message ?? null };
  if ("chats" in result) return { kind: "chats", shareId };
  return { kind: "ready", shareId, share: result.share };
}

const handoffTitle = (canvas: boolean) => (canvas ? "Open a canvas" : "Open a share");

function HandoffCard(props: {
  title: string;
  onBack: () => void;
  leaveHint?: string | undefined;
  children?: ReactNode;
}) {
  return <OpenCard testId="share-handoff-surface" {...props} />;
}

// Why the share did not open, and the one thing to try.
function HandoffProblem(props: {
  children: string;
  retry?: { label: string; run: () => void } | undefined;
}) {
  return (
    <>
      <p role="alert" className="m-0 text-[13px] leading-5 text-danger wrap-anywhere">
        {props.children}
      </p>
      {props.retry ? (
        <SecondaryButton className="self-end" onClick={props.retry.run}>
          {props.retry.label}
        </SecondaryButton>
      ) : null}
    </>
  );
}

const HandoffNote = (props: { children: ReactNode; testId?: string }) => (
  <p data-testid={props.testId} className="m-0 text-[13px] leading-5 text-ink wrap-anywhere">
    {props.children}
  </p>
);

function OpeningCard(props: { canvas: boolean; onBack: () => void }) {
  return (
    <HandoffCard title={handoffTitle(props.canvas)} onBack={props.onBack}>
      <PendingState label="Opening…" />
    </HandoffCard>
  );
}

// A canvas someone shared with this account. Any website can open a dohc link,
// so nothing downloads or changes on screen until the person presses Open
// canvas. When they already have a copy, that shows it.
function CanvasInvitationCard(props: {
  share: RelayShareReceivedRow & { access: ShareAccess };
  onRechecked: (result: ReceivedShareState) => void;
  onWorkspaceReady: (workspace: Workspace) => void;
  onBack: () => void;
  onOpened: () => void;
}) {
  const { share } = props;
  const errorId = useId();
  const requests = useRequestSequence();
  const [phase, setPhase] = useState<"idle" | "opening" | "checking">("idle");
  const opening = phase === "opening";
  const [accessConfirmed, setAccessConfirmed] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [readFiles, setReadFiles] = useState<number | null>(null);
  useEffect(() => {
    if (!opening) return;
    return bridge().onSharedViewPullProgress?.((event) => {
      if (event.shareId === share.shareId) setReadFiles(event.files);
    });
  }, [opening, share.shareId]);

  async function open() {
    const request = requests.next();
    let rootPath: string | undefined;
    setPhase("opening");
    setError(null);
    setReadFiles(null);
    try {
      rootPath = await bridge().getDefaultShareRoot({
        shareId: share.shareId,
        unused: true,
      });
      if (!requests.isCurrent(request)) return;
      const { workspace } = await bridge().openSharedView({
        shareCode: share.shareCode,
        rootPath,
        reopen: true,
      });
      if (!requests.isCurrent(request)) return;
      props.onOpened();
      props.onWorkspaceReady(workspace);
    } catch (cause) {
      if (!requests.isCurrent(request) || isCloudSyncFolderCancelled(cause)) return;
      setError(ipcErrorMessage(cause, "dohc could not open this canvas."));
      if (rootPath === undefined) return;

      // Only the exact lookup can confirm removal. If it too is offline, keep
      // the open error and retry button without promising the old access level.
      setPhase("checking");
      const result = await lookupReceivedShare(share.shareId).catch(() => null);
      if (!requests.isCurrent(request)) return;
      setAccessConfirmed(result !== null);
      if (result) props.onRechecked(result);
    } finally {
      if (requests.isCurrent(request)) setPhase("idle");
    }
  }

  if (phase === "checking") return <OpeningCard canvas onBack={props.onBack} />;

  const sender = shareSenderLabel(share.sharerName, share.granterEmail);
  return (
    <HandoffCard
      title={share.subjectName ?? "Shared canvas"}
      onBack={props.onBack}
      leaveHint={opening ? "dohc keeps opening the canvas." : undefined}
    >
      <div data-testid="canvas-invitation">
        <SharePersonRow name={sender === "the owner" ? "The owner" : sender}>
          {accessConfirmed ? (
            <ShareAccessLevel>{SHARE_ACCESS_WORDS[share.access]}</ShareAccessLevel>
          ) : null}
        </SharePersonRow>
      </div>
      {error ? <FieldError id={errorId}>{error}</FieldError> : null}
      <PrimaryButton
        data-testid="canvas-invitation-open"
        disabled={opening}
        aria-describedby={error ? errorId : undefined}
        onClick={() => void open()}
      >
        {opening ? "Opening…" : "Open canvas"}
      </PrimaryButton>
      {opening && readFiles !== null ? <CopiedFiles count={readFiles} /> : null}
    </HandoffCard>
  );
}

export function ShareHandoffSurface(
  props: {
    status: ShareHandoffStatus;
    onWorkspaceReady: (workspace: Workspace) => void;
    onBack: () => void;
    onOpened: () => void;
  } & ConnectionNoticeHost,
) {
  // A new handoff can name the same share, and a single invitation survives
  // account switches. Discard both the lookup and the open with the old card.
  const { status } = props;
  const key =
    status.status === "done" && status.invitation
      ? JSON.stringify([
          status.statusId,
          status.shareId,
          status.invitation.serverUrl,
          status.invitation.email,
        ])
      : undefined;
  return <HandoffContent key={key} {...props} />;
}

function HandoffContent(props: ComponentProps<typeof ShareHandoffSurface>) {
  const shareId = props.status.status === "done" ? props.status.shareId : null;
  const invitation = "invitation" in props.status ? props.status.invitation : undefined;
  const signIn = (key: string) => (
    <CloudLogin
      key={key}
      onConnected={() => undefined}
      embedded
      untitled
      onConnectionError={props.onConnectionError}
      initialServerUrl={invitation?.serverUrl ?? props.initialServerUrl}
      onlyThere={!!invitation?.serverUrl}
    />
  );
  const [lookupAttempt, setLookupAttempt] = useState(0);
  const [receivedShare, setReceivedShare] = useState<ReceivedShareState>({
    kind: "idle",
  });
  const lookupRequest = useRequestSequence();
  const [failedCall, setFailedCall] = useState<{ key: string; message: string } | null>(null);
  const statusKey =
    props.status.status === "idle" ? "idle" : `${props.status.status}:${props.status.statusId}`;
  const callError = failedCall?.key === statusKey ? failedCall.message : null;
  const call = (send: () => Promise<unknown>) => {
    const key = statusKey;
    setFailedCall(null);
    void send().catch((error: unknown) =>
      setFailedCall({ key, message: ipcErrorMessage(error, "dohc could not open this share.") }),
    );
  };
  useEffect(() => {
    const request = lookupRequest.next();
    if (shareId === null) {
      setReceivedShare({ kind: "idle" });
      return;
    }

    setReceivedShare({ kind: "loading", shareId });
    void lookupReceivedShare(shareId)
      .then((result) => {
        if (!lookupRequest.isCurrent(request)) return;
        setReceivedShare(result);
      })
      .catch((error) => {
        if (!lookupRequest.isCurrent(request)) return;
        setReceivedShare({
          kind: "failed",
          shareId,
          message: ipcErrorMessage(error, "dohc could not look up this share."),
        });
      });

    return () => {
      lookupRequest.next();
    };
  }, [lookupAttempt, shareId]);

  if (props.status.status === "idle") return null;

  const title = handoffTitle(!!invitation);
  const problem = (children: string, retry?: { label: string; run: () => void }) => (
    <HandoffCard title={title} onBack={props.onBack}>
      <HandoffProblem retry={retry}>{children}</HandoffProblem>
    </HandoffCard>
  );
  const lookUpAgain = (label: string) => ({
    label,
    run: () => setLookupAttempt((attempt) => attempt + 1),
  });

  if (props.status.status === "waiting-for-sign-in") {
    return (
      <HandoffCard title={title} onBack={props.onBack}>
        {invitation ? <HandoffNote>Sign in with the email that was invited.</HandoffNote> : null}
        {signIn("sign-in")}
      </HandoffCard>
    );
  }

  if (props.status.status === "waiting-for-acceptance") {
    const { statusId, email } = props.status;
    return (
      <HandoffCard title={title} onBack={props.onBack}>
        <HandoffNote>The person who shared this will see your email, {email}.</HandoffNote>
        {callError ? <HandoffProblem>{callError}</HandoffProblem> : null}
        <PrimaryButton onClick={() => call(() => bridge().acceptShareHandoff({ statusId }))}>
          Open share
        </PrimaryButton>
      </HandoffCard>
    );
  }

  if (props.status.status === "redeeming") {
    return <OpeningCard canvas={!!invitation} onBack={props.onBack} />;
  }

  if (props.status.status === "failed-wrong-server" && invitation) {
    return (
      <HandoffCard title={title} onBack={props.onBack}>
        <HandoffProblem>
          {`This invitation is on ${serverName(invitation.serverUrl)}. Disconnect, then sign in there.`}
        </HandoffProblem>
        {signIn("other-server")}
      </HandoffCard>
    );
  }

  if (props.status.status === "failed-wrong-server") {
    return problem(
      `This share is on ${serverName(props.status.linkRelayUrl)}. Sign in there, then choose Open in dohc again.`,
    );
  }

  if (props.status.status === "failed-refused") return problem(REFUSED_COPY);

  if (props.status.status === "failed-network" || props.status.status === "failed-busy") {
    return problem(
      callError ?? (props.status.status === "failed-busy" ? BUSY_COPY : NETWORK_COPY),
      { label: "Try again", run: () => call(() => bridge().retryShareHandoff()) },
    );
  }

  if (receivedShare.kind === "ready" && receivedShare.shareId === shareId) {
    const { share } = receivedShare;
    if (invitation && share.roomShareId !== undefined && !share.damaged) {
      return (
        <CanvasInvitationCard
          share={share}
          onRechecked={setReceivedShare}
          onWorkspaceReady={props.onWorkspaceReady}
          onBack={props.onBack}
          onOpened={props.onOpened}
        />
      );
    }
    return (
      <OpenSharedView
        key={receivedShare.shareId}
        level={shareLevel(share)}
        resolvedShare={{
          shareId: receivedShare.shareId,
          shareCode: share.shareCode,
          share,
        }}
        onWorkspaceReady={props.onWorkspaceReady}
        onBack={props.onBack}
        onOpened={props.onOpened}
        onConnectionError={props.onConnectionError}
        initialServerUrl={props.initialServerUrl}
      />
    );
  }

  if (receivedShare.kind === "missing" && receivedShare.shareId === shareId) {
    const { removed } = receivedShare;
    return (
      <HandoffCard title={title} onBack={props.onBack}>
        <HandoffProblem retry={lookUpAgain("Check again")}>
          {removed ??
            (invitation
              ? `This invitation isn’t for ${invitation.email ?? "this account"}, or it has ended.`
              : MISSING_COPY)}
        </HandoffProblem>
        {invitation && removed === null ? signIn("other-account") : null}
      </HandoffCard>
    );
  }

  if (receivedShare.kind === "chats" && receivedShare.shareId === shareId) {
    return (
      <HandoffCard title={title} onBack={props.onBack}>
        <div role="status">
          <HandoffNote testId="handoff-opens-in-chats">{CHATS_INVITATION_NOTE}</HandoffNote>
        </div>
      </HandoffCard>
    );
  }

  if (receivedShare.kind === "failed" && receivedShare.shareId === shareId)
    return problem(receivedShare.message, lookUpAgain("Try again"));

  return <OpeningCard canvas={!!invitation} onBack={props.onBack} />;
}
