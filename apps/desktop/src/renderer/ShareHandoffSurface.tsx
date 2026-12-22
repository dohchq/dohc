import { shareSenderLabel } from "@dohc/security-contract/share-labels";
import { isCloudSyncFolderCancelled } from "../ipc/errorWords";
import type { RelayShareReceivedRow, ShareAccess } from "../ipc/bridgeContract";
import { useMouseBackButton } from "./useMouseBackButton";
import { useRequestSequence } from "./useRequestSequence";
import { ArrowLeft } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { ShareHandoffStatus, WorkspaceSummary as Workspace } from "../ipc/bridgeContract";
import { bridge } from "./bridge";
import { CloudLogin } from "./CloudLogin";
import { ipcErrorMessage } from "./ipcError";
import { OpenSharedView, shareLevel, type MountedShare } from "./OpenSharedView";
import type { ConnectionNoticeHost } from "./shell/connectionNotices";
import { CopyButton } from "./ui/CopyButton";
import { FieldError, IconButton, PrimaryButton, SecondaryButton } from "./ui/controls";
import { inputCount } from "./ui/inputCount";
import { CHATS_INVITATION_NOTE } from "../notices/noticeTarget";
import { PendingState } from "./ui/PendingState";

const REFUSED_COPY =
  "dohc could not open this share link. It may have expired or already been used. Go back to the share page in your browser and choose Open in dohc again.";
const NETWORK_COPY = "dohc could not reach the server. Check your connection.";
const BUSY_COPY = "The server is busy. Wait a few seconds.";
const MISSING_COPY =
  "dohc could not find this share in your account. The person who shared it may have ended it.";
// A Group invitation or message request is opened on the web or phone.
const CHATS_COPY = CHATS_INVITATION_NOTE;
const CANVAS_ACCESS_COPY: Record<ShareAccess, string> = {
  view: "You can view it.",
  comment: "You can comment on it.",
  edit: "You can edit it.",
};
const NO_OWN_WORKSPACE_COPY = CHATS_COPY;
// Why Chats has not shown the invitation. With chats off there is nothing to
// read again, so `copy` stands alone, without Try again.
export type HandoffChatsOutcome =
  | { shareId: string; outcome: "absent" | "failed" | "late" }
  | { shareId: string; outcome: "off"; copy: string };
// What Chats found when it could not show the invitation. `late`: Chats did
// not answer in time.
const CHATS_OUTCOME_COPY = {
  absent:
    "This invitation is not in Chats for this account. The person who shared it may have ended it.",
  failed: "dohc could not read Chats to find this invitation. Check your connection.",
  late: "dohc could not open this invitation in Chats yet.",
} as const;

type ReceivedShareState =
  | { kind: "idle" }
  | { kind: "loading"; shareId: string }
  | { kind: "missing"; shareId: string; removed: string | null }
  | { kind: "failed"; shareId: string }
  // `inputs` counts input before the lookup, so a click elsewhere during it
  // keeps Join from taking focus.
  | { kind: "chats"; shareId: string; inputs: number }
  | {
      kind: "ready";
      shareId: string;
      shareCode: string;
      share: RelayShareReceivedRow;
      // This account's copy already open on this computer.
      openCopy: Workspace | null;
    };

async function openCopyOf(workspaceId: string | undefined): Promise<Workspace | null> {
  if (workspaceId === undefined) return null;
  const { workspaces } = await bridge().getWorkspaceRegistry();
  return workspaces.find((workspace) => workspace.workspaceId === workspaceId) ?? null;
}

function HandoffCard(props: { title: string; onBack?: () => void; children?: ReactNode }) {
  useMouseBackButton(props.onBack);
  return (
    <div
      data-testid="share-handoff-surface"
      className="dohc-elevated flex w-105 flex-col gap-3 rounded-xl border border-line bg-panel p-5"
    >
      <div className="flex items-center gap-2">
        {props.onBack ? (
          <IconButton aria-label="Back" title="Back" onClick={props.onBack} className="shrink-0">
            <ArrowLeft size={13} aria-hidden />
          </IconButton>
        ) : null}
        <h2 className="m-0 text-base font-semibold text-ink">{props.title}</h2>
      </div>
      {props.children}
    </div>
  );
}

function OpeningCard(props: { onBack: () => void }) {
  return (
    <HandoffCard title="Opening share…" onBack={props.onBack}>
      <PendingState label="Waiting for the server…" />
    </HandoffCard>
  );
}

// A canvas someone shared with this account. Any website can open a dohc link,
// so nothing downloads until the person presses Open canvas.
function CanvasInvitationCard(props: {
  shareCode: string;
  share: RelayShareReceivedRow & { access: ShareAccess };
  onWorkspaceReady: (workspace: Workspace) => void;
  onBack: () => void;
  onOpened: () => void;
}) {
  const { share } = props;
  const errorId = useId();
  const requests = useRequestSequence();
  const [opening, setOpening] = useState(false);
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
    setOpening(true);
    setError(null);
    setReadFiles(null);
    try {
      const rootPath = await bridge().getDefaultShareRoot({ shareId: share.shareId });
      if (!requests.isCurrent(request)) return;
      const { workspace } = await bridge().openSharedView({
        shareCode: props.shareCode,
        rootPath,
        reopen: true,
      });
      if (!requests.isCurrent(request)) return;
      props.onOpened();
      props.onWorkspaceReady(workspace);
    } catch (cause) {
      if (!requests.isCurrent(request) || isCloudSyncFolderCancelled(cause)) return;
      setError(ipcErrorMessage(cause, "dohc could not open this canvas."));
    } finally {
      if (requests.isCurrent(request)) setOpening(false);
    }
  }

  const sender = shareSenderLabel(share.sharerName, share.granterEmail);
  return (
    <HandoffCard title="Open a canvas" onBack={props.onBack}>
      <p
        data-testid="canvas-invitation"
        className="m-0 text-[13px] leading-relaxed text-ink [overflow-wrap:anywhere]"
      >
        <strong>{sender === "the owner" ? "The owner" : sender}</strong> shared{" "}
        {share.subjectName ? <strong>{share.subjectName}</strong> : "a canvas"} with you.{" "}
        {CANVAS_ACCESS_COPY[share.access]}
      </p>
      {error ? <FieldError id={errorId}>{error}</FieldError> : null}
      <PrimaryButton
        type="button"
        data-testid="canvas-invitation-open"
        disabled={opening}
        aria-describedby={error ? errorId : undefined}
        onClick={() => void open()}
      >
        {opening ? "Opening canvas…" : "Open canvas"}
      </PrimaryButton>
      {opening ? (
        <p role="status" className="m-0 text-xs tabular-nums text-muted">
          {readFiles === null
            ? "If you go back, dohc keeps opening the canvas."
            : `Copied ${readFiles} ${readFiles === 1 ? "file" : "files"} so far. If you go back, dohc keeps opening the canvas.`}
        </p>
      ) : null}
    </HandoffCard>
  );
}

export function ShareHandoffSurface(
  props: {
    status: ShareHandoffStatus;
    onWorkspaceReady: (workspace: Workspace) => void;
    onBack: () => void;
    onOpened: () => void;
    // Whether the person has a workspace of their own, not only shared views.
    ownWorkspace?: boolean;
    // Shows Chats at a Group invitation or message request, where it waits
    // with Join or Accept. Without it, the card says where to find it.
    openInChats?: (invitation: { shareId: string; inputs: number }) => void;
    // Why Chats has not shown it yet, and Try again, which reads Chats again.
    chatsOutcome?: HandoffChatsOutcome;
    onRetryChats?: () => void;
    mountInto?: {
      workspaceId: string;
      onMounted: (mounted: MountedShare) => void;
    };
  } & ConnectionNoticeHost,
) {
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
    />
  );
  const [lookupAttempt, setLookupAttempt] = useState(0);
  const [receivedShare, setReceivedShare] = useState<ReceivedShareState>({
    kind: "idle",
  });
  const lookupRequest = useRequestSequence();
  const errorId = useId();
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
  // The acceptance card has no Back control; Cancel is its way out, so the
  // mouse's back button follows Cancel there.
  useMouseBackButton(props.status.status === "waiting-for-acceptance" ? props.onBack : undefined);

  useEffect(() => {
    const request = lookupRequest.next();
    if (shareId === null) {
      setReceivedShare({ kind: "idle" });
      return () => {
        lookupRequest.next();
      };
    }

    const inputs = inputCount();
    setReceivedShare({ kind: "loading", shareId });
    void bridge()
      .getRelayReceivedShare({ shareId })
      .then(async (result) => {
        const openCopy =
          invitation && "share" in result ? await openCopyOf(result.openWorkspaceId) : null;
        if (!lookupRequest.isCurrent(request)) return;
        setReceivedShare(
          !result.found
            ? { kind: "missing", shareId, removed: result.removed?.message ?? null }
            : "chats" in result
              ? { kind: "chats", shareId, inputs }
              : {
                  kind: "ready",
                  shareId,
                  shareCode: result.share.shareCode,
                  share: result.share,
                  openCopy,
                },
        );
      })
      .catch(() => {
        if (!lookupRequest.isCurrent(request)) return;
        setReceivedShare({ kind: "failed", shareId });
      });

    return () => {
      lookupRequest.next();
    };
    // The same invitation is looked up again for each account that signs in.
  }, [lookupAttempt, shareId, invitation?.email]);

  const openCopy = receivedShare.kind === "ready" ? receivedShare.openCopy : null;
  const showOpenCopy = useRef((_copy: Workspace) => {});
  showOpenCopy.current = (copy) => {
    props.onOpened();
    props.onWorkspaceReady(copy);
  };
  useEffect(() => {
    if (openCopy) showOpenCopy.current(openCopy);
  }, [openCopy]);

  const chatsInvitation =
    receivedShare.kind === "chats" &&
    receivedShare.shareId === shareId &&
    props.openInChats !== undefined
      ? receivedShare
      : null;
  const opensInChats = chatsInvitation !== null;
  const openInChats = useRef(props.openInChats);
  openInChats.current = props.openInChats;
  useEffect(() => {
    if (chatsInvitation)
      openInChats.current?.({ shareId: chatsInvitation.shareId, inputs: chatsInvitation.inputs });
  }, [chatsInvitation]);

  if (props.status.status === "idle") return null;

  if (props.status.status === "waiting-for-sign-in") {
    return (
      <HandoffCard
        title={invitation ? "Open a canvas" : "Open a share"}
        onBack={props.onBack}
      >
        <p className="m-0 text-xs leading-relaxed text-muted">
          {invitation
            ? "Sign in with the email address the invitation was sent to."
            : "Connect your server to open the share from your browser."}
        </p>
        {signIn("sign-in")}
      </HandoffCard>
    );
  }

  if (props.status.status === "waiting-for-acceptance") {
    const acceptanceStatus = props.status;
    return (
      <HandoffCard title="Open a share">
        <div className="flex flex-col gap-1 text-xs leading-relaxed text-muted">
          <p className="m-0">Signed in as {acceptanceStatus.email}.</p>
          <p className="m-0">Opening this share shows that email to the person who shared it.</p>
        </div>
        {callError ? <FieldError id={errorId}>{callError}</FieldError> : null}
        <div className="flex items-center justify-end gap-2">
          <SecondaryButton type="button" onClick={props.onBack}>
            Cancel
          </SecondaryButton>
          <PrimaryButton
            type="button"
            onClick={() =>
              call(() => bridge().acceptShareHandoff({ statusId: acceptanceStatus.statusId }))
            }
          >
            Open share
          </PrimaryButton>
        </div>
      </HandoffCard>
    );
  }

  if (props.status.status === "redeeming") {
    return <OpeningCard onBack={props.onBack} />;
  }

  if (props.status.status === "failed-wrong-server" && invitation) {
    return (
      <HandoffCard title="Open a canvas" onBack={props.onBack}>
        <p role="alert" className="m-0 text-xs leading-relaxed text-ink [overflow-wrap:anywhere]">
          This invitation is on {invitation.serverUrl}. Disconnect from the server below, then sign
          in there. The invitation waits here.
        </p>
        {signIn("other-server")}
      </HandoffCard>
    );
  }

  if (props.status.status === "failed-wrong-server") {
    return (
      <HandoffCard title="Open a share" onBack={props.onBack}>
        <p role="alert" className="m-0 text-xs leading-relaxed text-danger">
          This share link belongs to {props.status.linkRelayUrl}, not the server you are signed in
          to. Sign in to that server, then choose Open in dohc again.
        </p>
      </HandoffCard>
    );
  }

  if (props.status.status === "failed-refused") {
    return (
      <HandoffCard title="Open a share" onBack={props.onBack}>
        <div className="flex items-start gap-2">
          <p role="alert" className="m-0 min-w-0 flex-1 text-xs leading-relaxed text-danger">
            {REFUSED_COPY}
          </p>
          <CopyButton label="Copy" pinName iconOnly getText={() => REFUSED_COPY} />
        </div>
      </HandoffCard>
    );
  }

  if (props.status.status === "failed-network" || props.status.status === "failed-busy") {
    return (
      <HandoffCard title="Open a share" onBack={props.onBack}>
        <p role="alert" className="m-0 text-xs leading-relaxed text-danger">
          {callError ?? (props.status.status === "failed-busy" ? BUSY_COPY : NETWORK_COPY)}
        </p>
        <SecondaryButton type="button" onClick={() => call(() => bridge().retryShareHandoff())}>
          Try again
        </SecondaryButton>
      </HandoffCard>
    );
  }

  if (receivedShare.kind === "ready" && receivedShare.shareId === shareId) {
    const { share, shareCode } = receivedShare;
    if (receivedShare.openCopy) return <OpeningCard onBack={props.onBack} />;
    if (invitation && share.roomShareId !== undefined && !share.damaged) {
      return (
        <CanvasInvitationCard
          key={`${shareId} ${invitation.email ?? ""}`}
          shareCode={shareCode}
          share={share}
          onWorkspaceReady={props.onWorkspaceReady}
          onBack={props.onBack}
          onOpened={props.onOpened}
        />
      );
    }
    return (
      <OpenSharedView
        key={receivedShare.shareId}
        level={shareLevel(receivedShare.share)}
        resolvedShare={{
          shareId: receivedShare.shareId,
          shareCode: receivedShare.shareCode,
          share: receivedShare.share,
        }}
        onWorkspaceReady={props.onWorkspaceReady}
        onBack={props.onBack}
        onOpened={props.onOpened}
        onConnectionError={props.onConnectionError}
        initialServerUrl={props.initialServerUrl}
        {...(props.mountInto ? { mountInto: props.mountInto } : {})}
      />
    );
  }

  if (receivedShare.kind === "missing" && receivedShare.shareId === shareId) {
    return (
      <HandoffCard
        title={invitation ? "Open a canvas" : "Open a share"}
        onBack={props.onBack}
      >
        <p
          role="alert"
          className="m-0 text-xs leading-relaxed text-danger [overflow-wrap:anywhere]"
        >
          {receivedShare.removed ??
            (invitation
              ? `This invitation isn’t for ${invitation.email ?? "this account"}, or it has ended.`
              : MISSING_COPY)}
        </p>
        <SecondaryButton type="button" onClick={() => setLookupAttempt((attempt) => attempt + 1)}>
          Check again
        </SecondaryButton>
        {invitation && receivedShare.removed === null ? (
          <>
            <p className="m-0 text-xs leading-relaxed text-muted">
              Sent to another address? Disconnect, then sign in with that one. The invitation waits
              here.
            </p>
            {signIn("other-account")}
          </>
        ) : null}
      </HandoffCard>
    );
  }

  if (receivedShare.kind === "chats" && receivedShare.shareId === shareId && !opensInChats) {
    return (
      <HandoffCard title="Open a share" onBack={props.onBack}>
        <p
          role="status"
          data-testid="handoff-opens-in-chats"
          className="m-0 text-xs leading-relaxed text-muted"
        >
          {props.ownWorkspace ? CHATS_COPY : NO_OWN_WORKSPACE_COPY}
        </p>
      </HandoffCard>
    );
  }

  const chatsOutcome =
    opensInChats && props.chatsOutcome?.shareId === shareId ? props.chatsOutcome : null;
  if (chatsOutcome !== null) {
    const copy =
      chatsOutcome.outcome === "off" ? chatsOutcome.copy : CHATS_OUTCOME_COPY[chatsOutcome.outcome];
    return (
      <HandoffCard title="Open a share" onBack={props.onBack}>
        <div className="flex items-start gap-2">
          <p
            role="alert"
            data-testid={`handoff-chats-${chatsOutcome.outcome}`}
            className="m-0 min-w-0 flex-1 text-xs leading-relaxed text-danger"
          >
            {copy}
          </p>
          <CopyButton label="Copy" pinName iconOnly getText={() => copy} />
        </div>
        {chatsOutcome.outcome === "off" ? null : (
          <SecondaryButton type="button" onClick={props.onRetryChats}>
            Try again
          </SecondaryButton>
        )}
      </HandoffCard>
    );
  }

  if (receivedShare.kind === "failed" && receivedShare.shareId === shareId) {
    return (
      <HandoffCard title="Open a share" onBack={props.onBack}>
        <p role="alert" className="m-0 text-xs leading-relaxed text-danger">
          {NETWORK_COPY}
        </p>
        <SecondaryButton type="button" onClick={() => setLookupAttempt((attempt) => attempt + 1)}>
          Try again
        </SecondaryButton>
      </HandoffCard>
    );
  }

  return <OpeningCard onBack={props.onBack} />;
}
