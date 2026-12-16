import { useRef, useState, type CSSProperties } from "react";
import type { WorkspaceSummary } from "../ipc/bridgeContract";
import { isPrivacyDenied, readError } from "../ipc/errorWords";
import { bridge } from "./bridge";
import { ipcErrorMessage } from "./ipcError";
import { REMOVE_FAILED, RemoveFromListDialog } from "./RemoveFromListDialog";
import { removalFacts } from "./workspaceRemoval";
import { PathLine } from "./ui/PathLine";
import { displayPath } from "./NewWorkspaceCard";
import { PrimaryButton, SecondaryButton } from "./ui/controls";
import { CopyButton } from "./ui/CopyButton";
import { errorDetails, type ErrorDetailField } from "./shell/copyDetails";

export function workspaceOpenFailureFor(error: unknown) {
  const { words, cause, refusal } = readError(error);
  return {
    message: words ?? "dohc could not open this workspace.",
    ...(cause ? { cause } : {}),
    ...(refusal === "not-a-workspace" ? { notAWorkspace: true as const } : {}),
  };
}

export function WorkspaceOpenFailure(props: {
  workspace: WorkspaceSummary;
  failure: { message: string; cause?: string; notAWorkspace?: true };
  style?: CSSProperties;
  retry: () => void;
  refreshWorkspaceRegistry: () => Promise<WorkspaceSummary[]>;
  report: (fallback: string, cause: unknown, retry: () => void) => void;
  privacy: { label: string; run: () => void };
  facts?: (at: number) => readonly ErrorDetailField[];
  manage?: () => void;
}) {
  const {
    workspace: { workspaceId },
    failure,
    style,
    retry,
    report,
    privacy,
  } = props;
  // Removing a listing keeps the folder. Ask first if it also disconnects shared work.
  const [failedRemoval, setFailedRemoval] = useState<{
    busy: boolean;
    error: string | null;
  } | null>(null);
  const removingFailed = useRef(false);
  async function removeFailedWorkspace(asked: boolean) {
    if (removingFailed.current) return;
    removingFailed.current = true;
    if (asked) setFailedRemoval({ busy: true, error: null });
    try {
      await bridge().forgetWorkspace({ workspaceId });
    } catch (error) {
      removingFailed.current = false;
      if (asked) setFailedRemoval({ busy: false, error: ipcErrorMessage(error, REMOVE_FAILED) });
      else report(REMOVE_FAILED, error, requestFailedRemoval);
      return;
    }
    await refreshAfterFailedRemoval();
    // A list that could not be read leaves this screen up, and its toast
    // reads the list again.
    removingFailed.current = false;
    setFailedRemoval(null);
  }
  // The removal already worked, so trying again only reads the list.
  async function refreshAfterFailedRemoval() {
    try {
      await props.refreshWorkspaceRegistry();
    } catch (error) {
      report(
        "dohc could not refresh the workspace list.",
        error,
        () => void refreshAfterFailedRemoval(),
      );
    }
  }
  function requestFailedRemoval() {
    if (removalFacts(props.workspace).length > 0) setFailedRemoval({ busy: false, error: null });
    else void removeFailedWorkspace(false);
  }

  return (
    <>
      <div
        data-testid="workspace-open-failed"
        role="alert"
        style={style ?? { left: 0, background: "transparent" }}
        className="absolute right-0 bottom-0 top-10 z-10 flex flex-col items-center justify-center gap-3 bg-bg px-6 text-center"
      >
        <div className="max-w-md select-text cursor-text space-y-1.5">
          <p className="text-sm font-medium text-ink">dohc could not open this workspace</p>
          <p className="text-xs text-balance text-muted">{failure.message}</p>
          <p
            data-testid="workspace-open-failed-folder"
            title={displayPath(props.workspace.rootPath)}
          >
            <PathLine
              path={displayPath(props.workspace.rootPath)}
              className="justify-center text-[12px] leading-4 text-muted"
            />
          </p>
          {/* The button is the next step for a folder that can never be a workspace. */}
          {failure.notAWorkspace || props.manage ? null : (
            <p className="text-xs text-muted">Choose another workspace from the title bar.</p>
          )}
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2">
          {failure.notAWorkspace ? (
            <PrimaryButton autoFocus onClick={requestFailedRemoval}>
              Remove from list
            </PrimaryButton>
          ) : isPrivacyDenied(failure.message) ? (
            <>
              <PrimaryButton onClick={privacy.run}>{privacy.label}</PrimaryButton>
              <SecondaryButton onClick={retry}>Try again</SecondaryButton>
            </>
          ) : (
            <PrimaryButton onClick={retry}>Try again</PrimaryButton>
          )}
          {props.manage && (
            <SecondaryButton onClick={props.manage}>Open another workspace</SecondaryButton>
          )}
          <CopyButton
            label="Copy details"
            pinName
            getText={() =>
              errorDetails([
                ["Error", "dohc could not open this workspace"],
                ["Detail", failure.message],
                ["Cause", failure.cause],
                ...(props.facts?.(Date.now()) ?? [["Folder", props.workspace.rootPath] as const]),
              ])
            }
          />
        </div>
      </div>
      {failedRemoval ? (
        <RemoveFromListDialog
          workspace={props.workspace}
          busy={failedRemoval.busy}
          error={failedRemoval.error}
          onCancel={() => setFailedRemoval(null)}
          onConfirm={() => void removeFailedWorkspace(true)}
        />
      ) : null}
    </>
  );
}
