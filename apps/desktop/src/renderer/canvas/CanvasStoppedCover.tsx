import { ChevronRight } from "lucide-react";
import { Fragment, useContext, useState } from "react";
import { engineStoreRefusalSentence } from "../../ipc/bridgeConstants";
import type {
  EngineStoreRefusal,
  OldWindowState,
  WorkspaceSummary as Workspace,
} from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { displayPath } from "../NewWorkspaceCard";
import { requestGuardedReload } from "../RecoveryCloseGuard";
import { errorDetails } from "../shell/copyDetails";
import { ShellErrorReporter } from "../shell/useShellError";
import { workspaceName } from "../Titlebar";
import { CopyButton } from "../ui/CopyButton";
import { PrimaryButton, SecondaryButton } from "../ui/controls";
import { PathLine } from "../ui/PathLine";
import {
  UpdateStepLabel,
  updateStatusLine,
  type DesktopUpdate,
  type UpdateAction,
} from "../UpdateButton";

export function OldWindowScreen(props: {
  workspace: Workspace;
  oldWindow: NonNullable<OldWindowState>;
}) {
  const reportFailure = useContext(ShellErrorReporter);
  const goToWorkspaceWindow = () => {
    void bridge()
      .openWorkspaceWindow({ workspaceId: props.workspace.workspaceId })
      .catch((cause: unknown) =>
        reportFailure?.({
          message: "dohc could not switch to that window.",
          cause,
          retry: goToWorkspaceWindow,
        }),
      );
  };
  const closeThisWindow = () => {
    void bridge()
      .closeThisWindow()
      .catch((cause: unknown) =>
        reportFailure?.({
          message: "dohc could not close this window.",
          cause,
          retry: closeThisWindow,
        }),
      );
  };
  return (
    <div
      data-testid="workspace-old-window"
      role="alert"
      className="flex h-screen flex-col items-center justify-center gap-5 bg-bg px-6 text-center"
    >
      <h2 className="m-0 max-w-md select-text cursor-text text-xl font-semibold leading-tight tracking-tight text-ink">
        {props.oldWindow.openElsewhere
          ? "This workspace is open in another window."
          : "This window cannot edit this workspace anymore."}
      </h2>
      {props.oldWindow.openElsewhere ? (
        <PrimaryButton key="go" autoFocus onClick={goToWorkspaceWindow}>
          Go to that window
        </PrimaryButton>
      ) : (
        <PrimaryButton key="close" autoFocus onClick={closeThisWindow}>
          Close this window
        </PrimaryButton>
      )}
    </div>
  );
}

export function UnsupportedWorkspaceModeScreen(props: {
  workspace: Workspace;
  onManageWorkspaces: () => void;
}) {
  return (
    <div
      data-testid="workspace-unsupported-mode"
      role="alert"
      className="flex h-screen flex-col items-center justify-center gap-3 bg-bg px-8 text-center"
    >
      <h2 className="m-0 text-xl font-semibold leading-tight tracking-tight text-ink">
        {workspaceName(props.workspace)}
      </h2>
      <p className="m-0 max-w-md text-[13px] leading-relaxed text-muted">
        dohc cannot open this workspace because its storage mode ({props.workspace.mode}) is not
        supported on desktop. Your files are unchanged.
      </p>
      <PathLine
        path={displayPath(props.workspace.rootPath)}
        className="justify-center text-[12px] text-subtle"
      />
      <SecondaryButton onClick={props.onManageWorkspaces}>Open another workspace</SecondaryButton>
    </div>
  );
}

// `unreadable`: the folder is there but dohc can't open it. The cover also
// lifts by itself once it can.
export function WorkspaceFolderMissingCover(props: {
  workspace: Workspace;
  unreadable?: boolean;
  // While unreadable, Try again checks again: a reload would reopen a folder
  // dohc can't read.
  onCheckAgain?: () => void;
  onManageWorkspaces?: () => void;
}) {
  return (
    <div
      data-testid={props.unreadable ? "workspace-folder-unreadable" : "workspace-folder-missing"}
      role="dialog"
      aria-modal="true"
      aria-label={props.unreadable ? "Workspace folder can't be read" : "Workspace folder missing"}
      className="fixed inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-bg px-6 text-center"
    >
      <div className="max-w-md select-text cursor-text space-y-1.5">
        <p className="text-sm font-medium text-ink">
          {props.unreadable
            ? "dohc can't read this workspace's folder"
            : "dohc cannot find this workspace's folder"}
        </p>
        <p className="text-xs text-balance text-muted">
          {props.unreadable ? (
            "Give dohc access to this folder, then choose Try again. dohc also carries on by itself once it can."
          ) : (
            <>
              It was deleted, moved, or renamed outside dohc. If it is in the{" "}
              {bridge().platform === "win32" ? "Recycle Bin" : "Trash"}, put it back, then choose
              Try again.
            </>
          )}
        </p>
        <p title={displayPath(props.workspace.rootPath)}>
          <PathLine
            path={displayPath(props.workspace.rootPath)}
            className="justify-center text-[12px] leading-4 text-muted"
          />
        </p>
      </div>
      <div className="flex items-center gap-2">
        <PrimaryButton
          autoFocus
          onClick={props.unreadable ? props.onCheckAgain : requestGuardedReload}
        >
          Try again
        </PrimaryButton>
        {props.onManageWorkspaces ? (
          <SecondaryButton onClick={props.onManageWorkspaces}>
            Open another workspace
          </SecondaryButton>
        ) : null}
      </div>
    </div>
  );
}

export function EngineStoreRefusedCover(props: {
  workspace: Workspace;
  refusal: EngineStoreRefusal;
  detail?: string;
  update: DesktopUpdate;
  onRunUpdate: (action: UpdateAction) => Promise<void>;
  onManageWorkspaces?: () => void;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const storeDetailFields = [
    ["Workspace", workspaceName(props.workspace)],
    ["Folder", displayPath(props.workspace.rootPath)],
    ["Problem", engineStoreRefusalSentence(props.refusal)],
    ["Engine", props.detail],
    ["Platform", bridge().platform],
  ] as const;
  const storeDetailsText = errorDetails(storeDetailFields);
  const statusLine = props.update.state ? updateStatusLine(props.update.state) : null;
  return (
    <div
      data-testid="workspace-store-update-refused"
      role="dialog"
      aria-modal="true"
      aria-label="Update required to open workspace"
      className="fixed inset-0 z-20 grid grid-rows-[1fr_auto_1fr] justify-items-center overflow-y-auto bg-bg px-6 text-center"
    >
      <div className="row-start-2 flex flex-col items-center gap-5">
        <div className="max-w-md space-y-2">
          <h2 className="m-0 text-xl font-semibold leading-tight tracking-tight text-ink">
            This version of dohc cannot open this workspace
          </h2>
          <div className="space-y-1">
            <p className="m-0 text-[13px] leading-relaxed text-muted">
              {engineStoreRefusalSentence(props.refusal)} Your files are unchanged.
            </p>
            <p className="m-0 text-[13px] leading-relaxed text-muted">
              Update dohc to continue, or keep working in another workspace.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {props.update.step ? (
            <PrimaryButton
              autoFocus
              data-testid="workspace-update-step"
              disabled={props.update.step.action === null}
              onClick={() => {
                const action = props.update.step?.action;
                if (action) void props.onRunUpdate(action);
              }}
              className="inline-flex items-center gap-1.5"
            >
              {props.update.step.Icon ? <props.update.step.Icon size={14} aria-hidden /> : null}
              <UpdateStepLabel step={props.update.step} />
            </PrimaryButton>
          ) : null}
          {props.onManageWorkspaces ? (
            <SecondaryButton onClick={props.onManageWorkspaces}>
              Open another workspace
            </SecondaryButton>
          ) : null}
        </div>
        <p
          data-testid="workspace-update-check-result"
          role="status"
          className="m-0 -mt-2 min-h-4 max-w-sm select-text cursor-text text-[12px] text-subtle"
        >
          {statusLine}
        </p>
        <button
          type="button"
          aria-expanded={detailsOpen}
          onClick={() => setDetailsOpen((open) => !open)}
          className="flex items-center gap-1 rounded text-[12px] text-subtle transition-colors hover:text-ink"
        >
          <ChevronRight
            size={12}
            strokeWidth={1.9}
            aria-hidden
            className={`transition-transform${detailsOpen ? " rotate-90" : ""}`}
          />
          {detailsOpen ? "Hide technical details" : "Show technical details"}
        </button>
      </div>
      <div className="row-start-3 flex w-full max-w-md flex-col items-center gap-4 self-start pt-5">
        {detailsOpen ? (
          <section
            data-testid="workspace-update-details"
            aria-label="Technical details"
            className="w-full max-w-md rounded-lg border border-line bg-panel text-left"
          >
            <div className="flex items-center justify-between gap-2 border-b border-line px-3 py-2">
              <span className="dohc-section-label">Technical details</span>
              <CopyButton
                testId="workspace-update-copy-details"
                label="Copy"
                pinName
                iconOnly
                getText={() => storeDetailsText}
              />
            </div>
            <dl className="m-0 grid select-text cursor-text grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 px-3 py-2.5 text-[12px] leading-snug">
              {storeDetailFields.map(([label, value]) =>
                value ? (
                  <Fragment key={label}>
                    <dt className="text-subtle">{label}</dt>
                    <dd className="m-0 break-words text-ink">{value}</dd>
                  </Fragment>
                ) : null,
              )}
            </dl>
          </section>
        ) : null}
      </div>
    </div>
  );
}
