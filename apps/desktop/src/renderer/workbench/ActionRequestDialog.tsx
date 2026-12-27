import { useEffect, useState } from "react";
import type { ActionRequest } from "../../ipc/actionRequestOperations";
import { bridge } from "../bridge";
import { ipcErrorMessage } from "../ipcError";
import { Overlay } from "../Overlay";
import { plain, plainJson } from "../plainText";
import { relativeTime } from "@dohc/interface-words/notices";
import { PrimaryButton, SecondaryButton } from "../ui/controls";
import { useRequestSequence } from "../useRequestSequence";

// A person decides here whether an action runs. No command or agent can
// answer, so this shows exactly what the action would take.

export function ActionRequestDialog(props: {
  workspaceId: string;
  request: ActionRequest;
  /** False once it was answered in another window, or dohc stopped asking. */
  waiting: boolean;
  onRan: (message: string) => void;
  /** Why it did not run, when another request took this one's place meanwhile. */
  onFailed: (message: string) => void;
  onClose: () => void;
}) {
  const { request, onClose } = props;
  const name = `“${plain(request.action)}”`;
  const collection = plain(request.collection);
  const [settling, setSettling] = useState<"run" | "decline" | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [answered, setAnswered] = useState(false);
  const live = useRequestSequence();

  // An answer given here says why it ended. One given elsewhere just ends it.
  const over = answered || !props.waiting;
  useEffect(() => {
    if (over && settling === null && !(answered && problem !== null)) onClose();
  }, [over, answered, settling, problem, onClose]);

  const settle = async (decision: "run" | "decline") => {
    const token = live.next();
    setSettling(decision);
    setProblem(null);
    let failed: string;
    try {
      const { workspaceId } = props;
      const { requestId } = request;
      const { refused } = await bridge().settleActionRequest({ workspaceId, requestId, decision });
      if (refused === null) {
        if (decision === "run") props.onRan(`Ran ${name} in ${collection}.`);
        if (live.isCurrent(token)) onClose();
        return;
      }
      failed = `It did not run: ${refused}`;
      setAnswered(true);
    } catch (error) {
      failed = ipcErrorMessage(error, "dohc could not confirm your answer.");
    }
    if (!live.isCurrent(token)) {
      props.onFailed(`${name}: ${plain(failed)}`);
      return;
    }
    setProblem(plain(failed));
    setSettling(null);
  };

  const disabled = settling !== null || over;
  return (
    <Overlay
      onClose={settling === null ? onClose : undefined}
      panelProps={{
        role: "dialog",
        "aria-modal": true,
        "aria-labelledby": "action-request-title",
        "data-testid": "action-request",
      }}
    >
      <div className="dohc-elevated flex max-h-[calc(100vh-120px)] w-[min(560px,calc(100vw-32px))] flex-col rounded-xl border border-line bg-panel">
        <header className="border-b border-line px-4 py-3">
          <h3
            id="action-request-title"
            className="m-0 text-base font-semibold text-ink [overflow-wrap:anywhere]"
          >
            Run {name} in {collection}?
          </h3>
        </header>

        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-3 text-[13px] leading-5 text-muted">
          <p className="m-0 [overflow-wrap:anywhere]">
            {request.askedBy === null
              ? "Asked from the command line"
              : `${plain(request.askedBy)} asked for this`}{" "}
            {relativeTime(request.askedAtMs)}. It runs{" "}
            <code className="text-ink">{plain(request.operation)}</code> from{" "}
            <code className="text-ink">{plain(request.datasetPath)}</code> once, with this input:
          </p>
          <pre
            aria-label="Input"
            className="m-0 rounded-md border border-line bg-bg p-3 font-mono text-[12px] whitespace-pre-wrap text-ink [overflow-wrap:anywhere]"
          >
            {plainJson(request.input)}
          </pre>
          <p className="m-0">
            The action’s own code decides which records change. History shows them afterwards.
          </p>
        </div>

        {problem !== null ? (
          <div
            role="alert"
            className="border-t border-line px-4 py-2 text-xs leading-5 text-danger [overflow-wrap:anywhere]"
          >
            {problem}
          </div>
        ) : null}

        <footer className="flex justify-end gap-2 border-t border-line px-4 py-3">
          {over && settling === null ? (
            <SecondaryButton onClick={onClose}>Close</SecondaryButton>
          ) : (
            <>
              <SecondaryButton disabled={disabled} onClick={onClose} className="mr-auto">
                Finish later
              </SecondaryButton>
              <SecondaryButton disabled={disabled} onClick={() => void settle("decline")}>
                Don’t run
              </SecondaryButton>
              <PrimaryButton disabled={disabled} onClick={() => void settle("run")}>
                {settling === "run" ? "Running…" : "Run"}
              </PrimaryButton>
            </>
          )}
        </footer>
      </div>
    </Overlay>
  );
}
