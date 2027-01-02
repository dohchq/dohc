import {
  shareAccessLabel,
  shareSubjectFallback,
  shareSenderLabel,
} from "@dohc/security-contract/share-labels";
import { isComposingKey } from "./ui/keys";
import { useEscapeBack } from "./useMouseBackButton";
import { useRequestSequence } from "./useRequestSequence";
import { isCloudSyncFolderCancelled } from "../ipc/errorWords";
import { ipcErrorMessage } from "./ipcError";
import { AppWindow, Check, FolderInput, FolderOpen } from "lucide-react";
import { useContext, useEffect, useId, useRef, useState } from "react";
import { bridge } from "./bridge";
import { displayPath } from "./NewWorkspaceCard";
import { CloudLogin } from "./CloudLogin";
import { CopiedFiles, OpenCard } from "./OpenCard";
import {
  SHARE_ACCESS_WORDS,
  ShareAccessLevel,
  SharePersonRow,
  ShareSettingRow,
} from "./shareAccess";
import type {
  MountShareResult,
  RelayShareReceivedRow,
  ShareAccess,
  WorkspaceSummary as Workspace,
} from "../ipc/bridgeContract";
import { parseShareCode } from "../workspaces/syncCode";
import type { ConnectionNoticeHost } from "./shell/connectionNotices";
import { ShellErrorReporter, type ReportShellFailure } from "./shell/useShellError";
import { FieldError, GhostButton, PrimaryButton } from "./ui/controls";
import { PathLine } from "./ui/PathLine";
import {
  SEGMENT_TRACK,
  segmentOption,
  useRadioGroup,
  type SegmentedOption,
} from "./ui/SegmentedControl";

// "Open a share": the receive side of an external share grant. One card:
// the code someone sent, where it goes, and Open. Signing in is dohc's
// requirement, not the person's task, so it appears inline only when Open
// is pressed without a session. Opening as a separate view defaults to a
// folder next to the default workspace root, named after the share, so
// nobody has to pick a folder to see the files.

export type MountedShare = {
  shareId: string;
  label: string;
  name: string;
  files: number;
  access: ShareAccess | null;
  alreadyAdded: boolean;
  left: boolean;
};

type MountInto = { workspaceId: string; onMounted: (mounted: MountedShare) => void };

function mountedShare(result: MountShareResult, left: boolean, name: string | null): MountedShare {
  const pinned = result.workspace.shareMounts?.find(
    (mount) => mount.shareId === result.mount.shareId,
  );
  return {
    shareId: result.mount.shareId,
    label: result.mount.label,
    name: name ?? result.mount.label,
    files: result.mount.changedPaths,
    access: pinned?.access ?? null,
    alreadyAdded: result.alreadyAdded === true,
    left,
  };
}

function reportAddAfterLeaving(
  report: ReportShellFailure | null,
  into: MountInto,
  shareCode: string,
  name: string | null,
  cause: unknown,
) {
  const shareId = parseShareCode(shareCode)?.shareId;
  report?.({
    message: ipcErrorMessage(cause, "dohc could not add the share."),
    cause,
    ...(shareId === undefined ? {} : { identity: `share-add:${shareId}` }),
    retry: () =>
      void bridge()
        .mountShare({ workspaceId: into.workspaceId, shareCode })
        .then(
          (result) => into.onMounted(mountedShare(result, true, name)),
          (again: unknown) => reportAddAfterLeaving(report, into, shareCode, name, again),
        ),
  });
}

type Gate = "checking" | "signed-out" | "signed-in";

// Edit on the live version is the grant a separate view can edit. A folder
// added to a workspace is read-only at every level.
export function opensForLiveEditing(share: RelayShareReceivedRow): boolean {
  return (
    share.access === "edit" &&
    share.selector !== null &&
    "paths" in share.selector &&
    (share.selector.versionId === null || share.selector.versionId === "main")
  );
}

export function shareLevel(share: RelayShareReceivedRow | null): ShareAccess | null {
  return share === null || share.damaged ? null : share.access;
}

// Where each way of opening puts the share, for its tooltip.
function openingWords(mode: "mount" | "separate", level: ShareAccess | null): string {
  if (mode === "mount") return `Adds it to ${displayPath("shared-with-me/")} in this workspace.`;
  if (level === "edit") return "Opens as its own editable workspace.";
  return level === null ? "Opens as its own workspace." : "Opens as its own read-only workspace.";
}

const OPEN_MODES = [
  { value: "mount", label: "Add read-only copy", icon: FolderInput },
  { value: "separate", label: "Open separately", icon: AppWindow },
] as const satisfies ReadonlyArray<SegmentedOption<"mount" | "separate">>;

export function OpenSharedView(
  props: {
    onWorkspaceReady: (workspace: Workspace) => void;
    onBack: () => void;
    onOpened?: () => void;
    level?: ShareAccess | null;
    resolvedShare?: {
      shareId: string;
      shareCode: string;
      share?: RelayShareReceivedRow;
    };
    // Present when opened from inside a workspace: enables the default
    // "Add read-only copy" mode (a shared-with-me/ mount). Absent on
    // first-run, where there is no workspace to mount into yet.
    mountInto?: MountInto;
  } & ConnectionNoticeHost,
) {
  const [gate, setGate] = useState<Gate>(props.resolvedShare ? "signed-in" : "checking");
  const [code, setCode] = useState("");
  const [loadedPreview, setPreview] = useState<RelayShareReceivedRow | null>(null);
  const preview = props.resolvedShare?.share ?? loadedPreview;
  // The folder the person chose, or the default dohc suggested for this
  // share. `chosen` wins; `suggested` counts only for the share it answers.
  const [chosen, setChosen] = useState<string | null>(null);
  const [suggested, setSuggested] = useState<{ shareId: string; root: string } | null>(null);
  const [pickedMode, setPickedMode] = useState<"mount" | "separate" | null>(null);
  const [pastedLevels, setPastedLevels] = useState<ReadonlyMap<string, ShareAccess | null>>(
    () => new Map(),
  );
  const accessLookups = useRef(new Map<string, Promise<RelayShareReceivedRow | null>>());
  const [signingIn, setSigningIn] = useState(false);
  const errorId = useId();
  const codeErrorId = useId();
  const signInPanel = useRef<HTMLDivElement>(null);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notCode, setNotCode] = useState(false);
  // How many files the open's first pull has read, while it runs.
  const [readFiles, setReadFiles] = useState<number | null>(null);
  const reportShellError = useContext(ShellErrorReporter);
  const sessionRef = useRequestSequence();
  const folderRequestRef = useRequestSequence();
  const suggestRequestRef = useRequestSequence();
  const actionRequests = useRequestSequence();
  const accessRequests = useRequestSequence();

  useEffect(() => {
    if (signingIn) signInPanel.current?.focus();
  }, [signingIn]);

  function checkSession() {
    const session = sessionRef.next();
    void bridge()
      .cloudStatus({})
      .then((status) => {
        if (!sessionRef.isCurrent(session)) return;
        setGate(status.connected ? "signed-in" : "signed-out");
        if (status.connected) setSigningIn(false);
      })
      .catch(() => {
        if (sessionRef.isCurrent(session)) setGate("signed-out");
      });
  }

  useEffect(() => {
    if (!props.resolvedShare) checkSession();
    // Session check runs once on mount; CloudLogin's onConnected re-runs it.
  }, []);

  const shareCode = props.resolvedShare?.shareCode ?? code.trim();
  const shareId = props.resolvedShare?.shareId ?? parseShareCode(shareCode)?.shareId ?? null;
  const level = props.resolvedShare
    ? (props.level ?? null)
    : shareId === null
      ? null
      : (pastedLevels.get(shareId) ?? null);
  // Edit defaults to Open separately, as the browser handoff does, because
  // a folder added to this workspace cannot be edited.
  const mode = pickedMode ?? (props.mountInto && level !== "edit" ? "mount" : "separate");
  const mounting = mode === "mount" && !!props.mountInto;

  // A folder choice or error belongs to the mode that requested it.
  useEffect(() => {
    folderRequestRef.next();
    setError(null);
  }, [mounting, folderRequestRef]);

  // Only a pasted code has an unknown grant, and only a signed-in session
  // can ask the relay about it. A mode the person picked needs no answer.
  const accessShareId = !props.resolvedShare && gate === "signed-in" ? shareId : null;
  const checkingAccess =
    pickedMode === null && accessShareId !== null && !pastedLevels.has(accessShareId);
  // Neither half is checked until the grant decides the default, so a click
  // while checking is a choice, not a confirmation.
  const modeGroup = useRadioGroup({
    value: checkingAccess ? null : mode,
    options: OPEN_MODES,
    onChange: setPickedMode,
  });
  useEffect(() => {
    const request = accessRequests.next();
    setPreview(null);
    if (accessShareId === null) return;
    // One relay request per share id: a code pasted again reuses its answer.
    let lookup = accessLookups.current.get(accessShareId);
    if (lookup === undefined) {
      lookup = bridge()
        .getRelayReceivedShare({ shareId: accessShareId })
        .then((result) => ("share" in result ? result.share : null))
        .catch(() => {
          accessLookups.current.delete(accessShareId);
          return null;
        });
      accessLookups.current.set(accessShareId, lookup);
      setPastedLevels((current) => {
        if (!current.has(accessShareId)) return current;
        const asking = new Map(current);
        asking.delete(accessShareId);
        return asking;
      });
    }
    void lookup.then((share) => {
      if (!accessRequests.isCurrent(request)) return;
      setPreview(share);
      setPastedLevels((current) => new Map(current).set(accessShareId, shareLevel(share)));
    });
  }, [accessShareId, accessRequests]);

  // Ask main for the default folder whenever the share id changes. Main
  // approves the path, so opening into it needs no dialog. Any change
  // retires the request in flight, so an old answer never lands.
  useEffect(() => {
    const request = suggestRequestRef.next();
    if (mounting || shareId === null) return;
    void bridge()
      .getDefaultShareRoot({ shareId })
      .then((root) => {
        if (suggestRequestRef.isCurrent(request)) setSuggested({ shareId, root });
      })
      .catch(() => {
        if (suggestRequestRef.isCurrent(request)) setSuggested(null);
      });
    // suggestRequestRef is a stable ref holder.
  }, [mounting, shareId]);

  // The first pull's count, for this share only, while Open runs.
  useEffect(() => {
    if (!opening || shareId === null) return;
    return bridge().onSharedViewPullProgress?.((event) => {
      if (event.shareId === shareId) setReadFiles(event.files);
    });
  }, [opening, shareId]);

  const folder = chosen ?? (!mounting && suggested?.shareId === shareId ? suggested.root : null);

  async function chooseFolder() {
    const request = folderRequestRef.next();
    try {
      const picked = await bridge().pickWorkspaceRoot();
      if (picked && folderRequestRef.isCurrent(request)) {
        setChosen(picked);
        setError(null);
      }
    } catch (cause) {
      if (folderRequestRef.isCurrent(request)) setError(ipcErrorMessage(cause));
    }
  }

  async function open() {
    // Enter reaches here without the button, so the lookup gates both.
    if (opening || checkingAccess || shareCode.length === 0) return;
    if (shareId === null) return setNotCode(true);
    if (!mounting && !folder) return;
    if (gate !== "signed-in") {
      setSigningIn(true);
      return;
    }
    folderRequestRef.next();
    const actionRequest = actionRequests.next();
    setOpening(true);
    setError(null);
    setReadFiles(null);
    const adding = mounting && props.mountInto ? props.mountInto : null;
    const name = (preview?.shareId === shareId ? preview.subjectName : null) ?? null;
    try {
      if (adding) {
        const result = await bridge().mountShare({
          workspaceId: adding.workspaceId,
          shareCode,
        });
        const left = actionRequests.isCutOff(actionRequest);
        if (!left && !actionRequests.isCurrent(actionRequest)) return;
        if (!left) props.onOpened?.();
        adding.onMounted(mountedShare(result, left, name));
      } else {
        const result = await bridge().openSharedView({
          shareCode,
          rootPath: folder!,
        });
        if (!actionRequests.isCurrent(actionRequest)) return;
        props.onOpened?.();
        props.onWorkspaceReady(result.workspace);
      }
    } catch (cause) {
      if (adding && actionRequests.isCutOff(actionRequest)) {
        reportAddAfterLeaving(reportShellError, adding, shareCode, name, cause);
        return;
      }
      if (!actionRequests.isCurrent(actionRequest)) return;
      if (isCloudSyncFolderCancelled(cause)) return;
      setError(ipcErrorMessage(cause, "dohc could not open this share."));
    } finally {
      if (actionRequests.isCurrent(actionRequest)) setOpening(false);
    }
  }

  useEscapeBack(props.onBack, opening);

  const canOpen =
    gate !== "checking" &&
    !opening &&
    !checkingAccess &&
    shareId !== null &&
    (mounting || folder !== null);
  const shown = preview !== null && preview.shareId === shareId ? preview : null;
  const subject = shown ? (shown.subjectName ?? shareSubjectFallback(shown.selector)) : null;
  const sender = shown ? shareSenderLabel(shown.sharerName, shown.granterEmail) : null;

  return (
    <OpenCard
      testId="open-shared-view"
      title={(props.resolvedShare ? subject : null) ?? "Open a share"}
      onBack={props.onBack}
      leaveHint={opening ? `dohc keeps ${mounting ? "adding" : "opening"} the share.` : undefined}
    >
      {props.resolvedShare ? null : (
        <div className="flex flex-col gap-1.5">
          <div className="relative">
            <input
              data-testid="open-share-code"
              aria-label="Share code"
              aria-invalid={notCode || undefined}
              aria-describedby={notCode ? codeErrorId : undefined}
              value={code}
              onChange={(event) => {
                setCode(event.currentTarget.value);
                setError(null);
                setNotCode(false);
              }}
              onBlur={() => setNotCode(shareCode.length > 0 && shareId === null)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !isComposingKey(event)) void open();
              }}
              placeholder="Share code"
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              autoFocus
              className="h-9 w-full rounded-lg border border-line bg-bg pl-3 pr-9 text-[13px] text-ink placeholder:text-subtle aria-invalid:border-danger!"
            />
            {shareId !== null ? (
              <Check
                size={13}
                strokeWidth={2.2}
                aria-label="Valid share code"
                className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-success"
              />
            ) : null}
          </div>
          {notCode ? <FieldError id={codeErrorId}>This isn’t a share code.</FieldError> : null}
        </div>
      )}

      {shareId === null ? null : (
        <div className="flex flex-col">
          {shown && sender ? (
            <div data-testid="open-share-summary">
              {props.resolvedShare ? null : <ShareSettingRow name={subject!} />}
              <SharePersonRow name={sender === "the owner" ? "The owner" : sender}>
                <ShareAccessLevel>
                  {shown.damaged
                    ? shareAccessLabel(shown.access)
                    : SHARE_ACCESS_WORDS[shown.access]}
                </ShareAccessLevel>
              </SharePersonRow>
            </div>
          ) : null}
          {props.mountInto ? (
            <div
              className={`my-1 grid grid-cols-2 gap-1 ${SEGMENT_TRACK}`}
              role="radiogroup"
              aria-label="How to open it"
              onKeyDown={modeGroup.onKeyDown}
            >
              {OPEN_MODES.map(({ value, label, icon: Icon }, index) => (
                <button
                  key={value}
                  {...modeGroup.radio(index)}
                  title={openingWords(value, level)}
                  data-testid={`open-share-mode-${value}`}
                  className={`flex h-8 items-center justify-center gap-2 text-xs font-medium ${segmentOption(!checkingAccess && mode === value)}`}
                >
                  <Icon size={14} strokeWidth={1.9} aria-hidden />
                  {label}
                </button>
              ))}
            </div>
          ) : null}
          {mounting ? null : (
            <ShareSettingRow name="Folder">
              <GhostButton
                data-testid="open-share-choose-folder"
                aria-label={folder ? "Change folder" : "Choose folder"}
                title={folder ? displayPath(folder) : undefined}
                disabled={opening}
                onClick={() => void chooseFolder()}
                className="-mr-2 min-w-0 max-w-[75%]"
              >
                <FolderOpen
                  size={13}
                  strokeWidth={1.9}
                  aria-hidden
                  className="shrink-0 text-subtle"
                />
                {folder ? <PathLine path={displayPath(folder)} /> : "Choose…"}
              </GhostButton>
            </ShareSettingRow>
          )}
        </div>
      )}

      {error ? (
        <FieldError id={errorId} testId="open-share-error">
          {error}
        </FieldError>
      ) : null}
      <PrimaryButton
        data-testid="open-share-start"
        disabled={!canOpen}
        aria-describedby={error ? errorId : undefined}
        onClick={() => void open()}
      >
        {/* The busy label is the disabled button's reason, and it names no
            mode before the grant decides one. */}
        {checkingAccess
          ? "Checking…"
          : opening
            ? mounting
              ? "Adding…"
              : "Opening…"
            : mounting
              ? "Add"
              : "Open"}
      </PrimaryButton>

      {signingIn && gate !== "signed-in" ? (
        <div
          ref={signInPanel}
          tabIndex={-1}
          aria-describedby="open-share-sign-in-description"
          className="border-t border-line outline-none"
        >
          <p id="open-share-sign-in-description" className="sr-only">
            Shares are addressed to your account on the server. Sign in to that server to open this
            share.
          </p>
          <CloudLogin
            onConnected={checkSession}
            embedded
            untitled
            onConnectionError={props.onConnectionError}
            initialServerUrl={props.initialServerUrl}
          />
        </div>
      ) : null}
      {opening && readFiles !== null ? (
        <CopiedFiles count={readFiles} testId="open-share-progress" />
      ) : null}
    </OpenCard>
  );
}
