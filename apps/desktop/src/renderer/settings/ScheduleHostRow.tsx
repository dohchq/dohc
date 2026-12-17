import { AUTOMATION_SERVER_OFF } from "@dohc/workspace-contracts/relay";
import { Check } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import type { ScheduleHostComputer, ScheduleHostResult } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { ipcErrorMessage } from "../ipcError";
import { computerInSentence, computerName, shownScheduleHost } from "../scheduleHost";
import { PrimaryButton, SecondaryButton } from "../ui/controls";
import { useRequestSequence } from "../useRequestSequence";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { SettingRow, SettingsSection } from "./SettingRow";

// "Schedules run on": which of the owner's computers, or their dohc server,
// runs this workspace's schedules. The server heads the list while it runs
// automations. Choosing another starts a handover; while it waits, the old
// computer's last check-in shows, with a way to take over without it. A
// workspace that does not sync runs them on the one computer its folder
// names; another computer shows that one, with a way to take over.

const dayFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

// Two computers can share a name, so dohc does not decide which this is.
export const SAME_NAME =
  "Same name as this computer. It could be an earlier dohc installation here.";

type TakeOverFrom = Pick<ScheduleHostComputer, "kind" | "label" | "thisComputer">;

export function ScheduleHostRow(props: {
  workspaceId: string;
  onError?: (message: string, cause?: unknown) => void;
}) {
  const { workspaceId, onError } = props;
  const session = useWorkspaceSession();
  const requests = useRequestSequence([workspaceId]);
  const [overrideState, setOverrideState] = useState<ScheduleHostResult | null>(null);
  const [sessionEpoch, setSessionEpoch] = useState(0);
  const [sessionChanging, setSessionChanging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmingTakeOver, setConfirmingTakeOver] = useState(false);
  const takeOverRef = useRef<HTMLButtonElement | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const computerRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const warningId = useId();
  const reportedError = useRef<unknown>(null);

  const query = useWorkspaceQuery(session, {
    key: `schedule-host:${workspaceId}:${sessionEpoch}`,
    manual: sessionChanging,
    load: () => bridge().readScheduleHost({ workspaceId }),
  });
  const retryQuery = query.retry;

  useEffect(() => {
    setOverrideState(null);
    setBusy(false);
    setConfirmingTakeOver(false);
    reportedError.current = null;
  }, [workspaceId]);

  useEffect(() => {
    if (query.error && query.error !== reportedError.current) {
      reportedError.current = query.error;
      onError?.(
        ipcErrorMessage(query.error, "dohc could not read which computer runs schedules."),
        query.error,
      );
    }
  }, [onError, query.error]);

  const run = useCallback(
    async (ask: () => Promise<ScheduleHostResult>, fallback: string) => {
      const token = requests.next();
      setBusy(true);
      try {
        const state = await ask();
        if (!requests.isCurrent(token)) return;
        setOverrideState(state);
        setConfirmingTakeOver(false);
      } catch (error) {
        if (!requests.isCurrent(token)) return;
        onError?.(ipcErrorMessage(error, fallback), error);
      } finally {
        if (requests.isCurrent(token)) setBusy(false);
      }
    },
    [onError, requests],
  );
  const read = useCallback(() => {
    requests.next();
    setBusy(false);
    setOverrideState(null);
    reportedError.current = null;
    void retryQuery();
  }, [requests, retryQuery]);
  // Another account's answer never fills the row: a session change starts
  // over, and reads again once the new session is ready.
  useEffect(
    () =>
      bridge().onCloudSessionChanged(({ phase }) => {
        requests.next();
        setBusy(false);
        setConfirmingTakeOver(false);
        setOverrideState(null);
        reportedError.current = null;
        if (phase === "ready") {
          setSessionChanging(false);
          setSessionEpoch((epoch) => epoch + 1);
        } else {
          setSessionChanging(true);
          setSessionEpoch((epoch) => epoch + 1);
        }
      }),
    [requests],
  );
  // A handover that finished in the background, or a choice from another
  // window, shows here.
  useEffect(
    () =>
      bridge().onScheduleHostChanged((changed) => {
        if (changed === workspaceId) read();
      }),
    [read, workspaceId],
  );
  // The confirmation takes focus on its safe choice.
  useEffect(() => {
    if (confirmingTakeOver) cancelRef.current?.focus();
  }, [confirmingTakeOver]);

  // Asks first, since the old computer may still run what is due.
  const takeOverControls = (from: TakeOverFrom, generation: number) =>
    confirmingTakeOver ? (
      <div className="flex flex-col gap-2">
        <p id={warningId} role="alert" className="m-0 text-[12px] text-ink">
          {from.kind === "server"
            ? "If this server has not stopped yet, a scheduled run could repeat."
            : `If ${computerInSentence(from)} is still on, a scheduled run could repeat.`}
        </p>
        <div className="flex gap-2">
          <PrimaryButton
            aria-describedby={warningId}
            disabled={busy}
            onClick={() => takeOver(generation)}
          >
            Take over now
          </PrimaryButton>
          <SecondaryButton
            ref={cancelRef}
            aria-describedby={warningId}
            disabled={busy}
            onClick={cancelTakeOver}
          >
            Cancel
          </SecondaryButton>
        </div>
      </div>
    ) : (
      <SecondaryButton
        ref={takeOverRef}
        className="self-start"
        disabled={busy}
        onClick={() => setConfirmingTakeOver(true)}
      >
        Take over now
      </SecondaryButton>
    );
  const takeOver = (generation: number) =>
    void run(
      () => bridge().takeOverScheduleHost({ workspaceId, generation }),
      "dohc could not take over this workspace's schedules.",
    );
  const cancelTakeOver = () => {
    setConfirmingTakeOver(false);
    // The trigger comes back in place of the confirmation.
    requestAnimationFrame(() => takeOverRef.current?.focus());
  };

  if (sessionChanging) return null;
  const state = overrideState ?? query.value;
  if (!state && query.error) {
    return (
      <SettingsSection>
        <SettingRow title="Schedules run on" testId="settings-row-schedule-host">
          <SecondaryButton disabled={busy || query.pending} onClick={read}>
            Try again
          </SecondaryButton>
        </SettingRow>
      </SettingsSection>
    );
  }
  if (!state) return null;
  if (state.kind === "none") return null;
  // A workspace that does not sync runs its schedules on the one computer
  // its folder names. Moving them needs no answer from the other computer:
  // it stops at its next read.
  if (state.kind === "another-computer" || state.kind === "no-computer") {
    const named = state.kind === "another-computer";
    const from = {
      kind: "computer" as const,
      label: named ? state.label : "another computer",
      thisComputer: false,
    };
    return (
      <SettingsSection>
        <SettingRow title="Schedules run on" testId="settings-row-schedule-host">
          <div data-testid="schedule-host-elsewhere" className="flex max-w-sm flex-col gap-2">
            <span className={`text-[12px] ${named ? "text-muted" : "text-ink"}`}>
              {named ? state.label : state.message}
            </span>
            {named && state.sameName ? (
              <span className="text-[12px] text-muted">{SAME_NAME}</span>
            ) : null}
            {takeOverControls(from, 0)}
          </div>
        </SettingRow>
      </SettingsSection>
    );
  }
  if (state.kind === "this-computer" || state.kind === "note") {
    return (
      <SettingsSection>
        <SettingRow title="Schedules run on" testId="settings-row-schedule-host">
          <span data-testid="schedule-host-note" className="text-[12px] text-muted">
            {state.kind === "this-computer" ? "This computer" : state.message}
          </span>
          {/* A note can pass, as when the connection comes back. */}
          {state.kind === "note" ? (
            <SecondaryButton disabled={busy} onClick={read}>
              Check again
            </SecondaryButton>
          ) : null}
        </SettingRow>
      </SettingsSection>
    );
  }

  const shown = shownScheduleHost(state);
  const handingOver =
    shown.handoverFrom === null
      ? null
      : (state.computers.find((computer) => computer.installId === shown.handoverFrom) ?? null);
  const choose = (computer: ScheduleHostComputer) =>
    void run(
      () =>
        bridge().chooseScheduleHost({
          workspaceId,
          installId: computer.installId,
          generation: state.generation,
        }),
      "dohc could not move this workspace's schedules.",
    );
  // One tab stop for the list; arrows, Home, and End move between computers.
  const focusedIndex = state.computers.findIndex((computer) => computer.installId === focusedId);
  const chosenIndex = state.computers.findIndex(
    (computer) => computer.installId === shown.hostInstallId,
  );
  const tabStop = focusedIndex !== -1 ? focusedIndex : chosenIndex !== -1 ? chosenIndex : 0;
  const moveFocus = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const last = state.computers.length - 1;
    const target =
      event.key === "ArrowDown" || event.key === "ArrowRight"
        ? Math.min(index + 1, last)
        : event.key === "ArrowUp" || event.key === "ArrowLeft"
          ? Math.max(index - 1, 0)
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? last
              : null;
    if (target === null) return;
    event.preventDefault();
    computerRefs.current[target]?.focus();
  };

  return (
    <SettingsSection>
      <SettingRow title="Schedules run on" testId="settings-row-schedule-host">
        <div className="flex min-w-[260px] flex-col gap-2">
          <div role="group" aria-label="Schedules run on" className="flex flex-col">
            {state.computers.map((computer, index) => {
              const chosen = computer.installId === shown.hostInstallId;
              return (
                <button
                  key={computer.installId}
                  ref={(element) => {
                    computerRefs.current[index] = element;
                  }}
                  type="button"
                  aria-pressed={chosen}
                  tabIndex={index === tabStop ? 0 : -1}
                  data-testid={`schedule-host-${computer.installId}`}
                  // Focus stays on the computer while dohc asks, so the keyboard does not lose its place.
                  aria-disabled={busy}
                  onKeyDown={(event) => moveFocus(event, index)}
                  onFocus={() => setFocusedId(computer.installId)}
                  onClick={() => {
                    if (!chosen && !busy) choose(computer);
                  }}
                  className={`flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-[13px] transition-colors aria-disabled:cursor-default ${
                    chosen
                      ? "bg-selected text-ink font-medium"
                      : "text-muted hover:bg-hover hover:text-ink"
                  }`}
                >
                  <span className="grid size-4 place-items-center" aria-hidden>
                    {chosen ? <Check size={12} /> : null}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{computerName(computer)}</span>
                  {/* The server is on whenever it is listed, so it has no last check-in to show. */}
                  {computer.kind === "server" ? null : (
                    <span className="shrink-0 tabular-nums text-[12px] text-subtle">
                      {dayFormat.format(computer.lastSeenMs)}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          {shown.serverOff && shown.hostInstallId === null ? (
            <p data-testid="schedule-host-server-off" className="m-0 text-[12px] text-muted">
              {AUTOMATION_SERVER_OFF}
            </p>
          ) : null}
          {handingOver ? (
            <div data-testid="schedule-host-handover" className="flex flex-col gap-2">
              <p className="m-0 text-[12px] text-muted">
                {handingOver.kind === "computer" && !handingOver.thisComputer
                  ? `Waiting for ${handingOver.label} to hand over. Last seen ${dayFormat.format(handingOver.lastSeenMs)}.`
                  : `Waiting for ${computerInSentence(handingOver)} to hand over.`}
              </p>
              {takeOverControls(handingOver, state.generation)}
            </div>
          ) : null}
        </div>
      </SettingRow>
    </SettingsSection>
  );
}
