import { Download, LoaderCircle, RefreshCw, type LucideIcon } from "lucide-react";
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import type { UpdateStateEvent } from "../ipc/bridgeContract";
import { readError } from "../ipc/errorWords";
import { bridge } from "./bridge";
import { onRestartStopped, requestGuardedUpdateInstall } from "./RecoveryCloseGuard";
import type { ErrorDetailField } from "./shell/copyDetails";
import type { ReportShellFailure, ShellErrorKind } from "./shell/useShellError";
import { useDesktopUpdateStateFeed } from "./useDesktopUpdateStateFeed";

export type UpdateAction = "check" | "download" | "install";

// One step of updating dohc, as every update control shows it: the title
// bar, Settings, and the stopped workspace. Nothing downloads until a person
// presses Update, and nothing installs until they press Restart to update.
export interface UpdateStep {
  // What pressing it does; null while the step runs.
  action: UpdateAction | null;
  label: string;
  // The download's progress, shown after the label.
  percent?: number;
  // The step with its version, for the tooltip and the icon-only name.
  title: string;
  // The title bar shows only the steps with an icon: from a found update
  // to the restart.
  Icon: LucideIcon | null;
}

export function updateStep(
  state: UpdateStateEvent | null,
  pending: "check" | "install" | null,
): UpdateStep | null {
  if (!state) return null;
  const version = state.version ?? "";
  if (pending === "install") {
    return {
      action: null,
      label: "Restarting…",
      title: `Restarting to install update ${version}`,
      Icon: RefreshCw,
    };
  }
  switch (state.status) {
    case "available":
      return {
        action: "download",
        label: "Update",
        title: `Download update ${version}`,
        Icon: Download,
      };
    case "downloading": {
      if (state.percent === undefined) {
        return {
          action: null,
          label: "Downloading…",
          title: `Downloading update ${version}`,
          Icon: Download,
        };
      }
      const percent = Math.round(state.percent);
      return {
        action: null,
        label: "Downloading",
        percent,
        title: `Downloading update ${version}, ${percent}%`,
        Icon: Download,
      };
    }
    case "ready":
      return {
        action: "install",
        label: "Restart to update",
        title: `Restart to install update ${version}`,
        Icon: RefreshCw,
      };
    case "checking":
      return { action: null, label: "Checking…", title: "Checking for updates", Icon: null };
    default:
      return pending === "check"
        ? { action: null, label: "Checking…", title: "Checking for updates", Icon: null }
        : {
            action: state.canCheck === false ? null : "check",
            label: "Check for updates",
            title: "Check for updates",
            Icon: null,
          };
  }
}

const FAILED_STEP: Record<UpdateAction, string> = {
  check: "check for updates",
  download: "download the update",
  install: "install the update",
};

// A title names no version; the Settings line does.
export function updateFailureTitle(step: UpdateAction): string {
  return `dohc could not ${FAILED_STEP[step]}`;
}

// The step a failure main reports stopped. An update dohc opened without is
// one it could not install, though Try again downloads it again.
function failedStep(failure: NonNullable<UpdateStateEvent["failure"]>): UpdateAction {
  return failure.notInstalled ? "install" : failure.step;
}

// The updater's sentence, or the step that failed, with its version, when
// main reports one.
export function updateStatusLine(state: UpdateStateEvent): string {
  if (!state.failure) return state.message;
  const step = failedStep(state.failure);
  const version = state.failure.notInstalled ?? state.version;
  const said =
    step === "check" || !version
      ? updateFailureTitle(step)
      : `dohc could not ${step} version ${version}`;
  // One sentence, so it names dohc once.
  if (state.failure.notInstalled && state.currentVersion)
    return `${said} and is still on version ${state.currentVersion}.`;
  return readError(state.message).words ? `${said}. ${state.message}` : `${said}.`;
}

/** The step's label, with a download's progress in fixed-width digits so
 * the control does not change width as it counts. */
export function UpdateStepLabel(props: { step: UpdateStep; className?: string }) {
  const { step } = props;
  return (
    <span className={props.className}>
      {step.label}
      {step.percent === undefined ? null : (
        <>
          {" "}
          <span className="inline-block w-[4ch] text-left tabular-nums">{step.percent}%</span>
        </>
      )}
    </span>
  );
}

export interface DesktopUpdate {
  state: UpdateStateEvent | null;
  step: UpdateStep | null;
  run: (action: UpdateAction) => Promise<void>;
  checking: boolean;
  answer: UpdateStateEvent | null;
}

/** The updater's state and the step a person can take next. A failure main
 * reports arrives in the state; `report` hears only a request that never
 * reached the updater. */
export function useDesktopUpdate(report: ReportShellFailure | null): DesktopUpdate {
  const liveStates = useRef(0);
  const { updateState, acceptUpdateResult } = useDesktopUpdateStateFeed(() => {
    liveStates.current += 1;
  });
  const [pending, setPending] = useState<"check" | "install" | null>(null);
  const reportRef = useRef(report);
  reportRef.current = report;
  // A failed install ends the restart.
  const failureId = updateState?.failure?.id;
  useEffect(() => {
    if (failureId !== undefined) setPending(null);
  }, [failureId]);
  // So does a person going back, in any window, on a restart a late draft
  // stopped.
  useEffect(() => onRestartStopped(() => setPending(null)), []);
  const [checking, setChecking] = useState(false);
  const [answer, setAnswer] = useState<UpdateStateEvent | null>(null);
  if (checking && pending !== "check" && updateState && updateState.status !== "checking") {
    setChecking(false);
    setAnswer({ ...updateState });
  }

  const run = useCallback(
    async function run(action: UpdateAction): Promise<void> {
      const failed = (cause: unknown) => {
        setChecking(false);
        reportRef.current?.({
          message: `${updateFailureTitle(action)}.`,
          cause,
          retry: () => void run(action),
        });
      };
      if (action === "download") {
        try {
          acceptUpdateResult((await bridge().downloadUpdate({})).state);
        } catch (error) {
          failed(error);
        }
        return;
      }
      setPending(action);
      if (action === "check") setChecking(true);
      let restarting = false;
      try {
        if (action === "check") {
          const seen = liveStates.current;
          const result = await bridge().checkForUpdates();
          if (result.checked || liveStates.current === seen) acceptUpdateResult(result.state);
          return;
        }
        // Through the guard: with set-aside drafts present the recovery
        // dialog opens instead of the one-shot install. Null means the dialog
        // took over or someone went back.
        const result = await requestGuardedUpdateInstall();
        if (result === null) return;
        acceptUpdateResult(result.state);
        restarting = result.accepted;
        if (!result.accepted && !result.state.failure) {
          failed(result.reason === undefined ? undefined : new Error(result.reason));
        }
      } catch (error) {
        failed(error);
      } finally {
        if (!restarting) setPending(null);
      }
    },
    [acceptUpdateResult],
  );

  return useMemo(
    () => ({ state: updateState, step: updateStep(updateState, pending), run, checking, answer }),
    [updateState, pending, run, checking, answer],
  );
}

type ReportUpdateFailure = (failure: {
  kind: ShellErrorKind;
  title?: string;
  message: string;
  command?: string;
  details: ReadonlyArray<ErrorDetailField>;
  retry: () => void;
  quiet?: boolean;
}) => void;

// Failure ids this renderer already toasted. The workspace shell remounts on
// every switch, so a failure it showed returns as a row without a toast.
const toastedFailures = new Set<number>();

/** A toast and one Notices row for each failure main reports. A background
 * check that fails as the last one did keeps its id, so it does not toast
 * again; the row goes once the step works. `scope` is the notice owner's
 * workspace, whose change clears its rows. */
export function useUpdateFailureNotices(
  update: DesktopUpdate,
  scope: string,
  report: ReportUpdateFailure,
  clear: () => void,
  success?: (message: string) => void,
): void {
  const shown = useRef<string | null>(null);
  const { state, run, answer } = update;
  const answered = useEffectEvent((answer: UpdateStateEvent) => {
    if (answer.status === "up-to-date") {
      const dohc = answer.currentVersion ? `dohc ${answer.currentVersion}` : "dohc";
      success?.(`${dohc} is the latest version.`);
    } else if (answer.status === "offline") {
      shown.current = `${scope}:offline`;
      report({
        kind: "update",
        title: updateFailureTitle("check"),
        message: answer.message,
        details: [],
        retry: () => void run("check"),
      });
    }
  });
  useEffect(() => {
    if (answer) answered(answer);
  }, [answer]);
  useEffect(() => {
    if (!state) return;
    const failure = state.failure;
    if (!failure) {
      // A check that runs again may fail as before; its row waits.
      const offlineShown = state.status === "offline" && shown.current === `${scope}:offline`;
      if (state.status === "checking" || offlineShown || shown.current === null) return;
      shown.current = null;
      clear();
      return;
    }
    const key = `${scope}:${failure.id}`;
    if (shown.current === key) return;
    shown.current = key;
    const quiet = toastedFailures.has(failure.id);
    toastedFailures.add(failure.id);
    const title = updateFailureTitle(failedStep(failure));
    report({
      kind: "update",
      quiet,
      ...(readError(state.message).words
        ? { title, message: state.message }
        : { message: `${title}.` }),
      ...(state.installCommand ? { command: state.installCommand } : {}),
      // dohc does not know why an update it opened without did not install.
      details: failure.notInstalled ? [] : [["Cause", state.message]],
      retry: () => {
        shown.current = null;
        toastedFailures.delete(failure.id);
        void run(failure.step);
      },
    });
  }, [state, scope, report, clear, run]);
}

/** The title bar's update button, from a found update to the restart.
 * Where its box is narrower than "Restart to update" needs, it shows only
 * its icon, and its words become its name. */
export function TitlebarUpdateButton(props: { update: DesktopUpdate }) {
  const step = props.update.step;
  if (!step?.Icon) {
    return props.update.checking ? (
      <span
        role="status"
        title="Checking for updates"
        data-testid="titlebar-update-checking"
        className="dohc-reveal-if-slow inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap px-2 text-[12px] text-muted"
      >
        <LoaderCircle size={12} aria-hidden className="shrink-0 animate-spin" />
        <span aria-hidden className="hidden @min-[9.75rem]:inline">
          Checking…
        </span>
        <span className="sr-only">Checking for updates</span>
      </span>
    ) : null;
  }
  const { action, Icon } = step;
  return (
    <button
      type="button"
      data-testid="titlebar-update"
      data-update-status={props.update.state?.status}
      title={step.title}
      aria-disabled={action === null ? true : undefined}
      onClick={action === null ? undefined : () => void props.update.run(action)}
      className={`titlebar-no-drag inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2 text-[12px] font-semibold @min-[9.75rem]:px-2.5 ${
        action === null
          ? "cursor-default border border-line text-muted"
          : "cursor-pointer bg-accent text-bg hover:opacity-90"
      }`}
    >
      <Icon size={12} aria-hidden className="shrink-0" />
      <UpdateStepLabel step={step} className="hidden @min-[9.75rem]:inline" />
      <span className="sr-only @min-[9.75rem]:hidden">{step.title}</span>
    </button>
  );
}
