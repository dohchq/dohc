import { useEffect, useRef, useState } from "react";
import { Trash2 } from "lucide-react";
import { bridge } from "../bridge";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { typingRecoveryMessage } from "../../workspaces/typingRecoveryWords";
import type { TypingRecoveryFailure } from "../../workspaces/outageTypingRecovery";
import type { useShellError } from "./useShellError";

const dismissedTypingNotices = new Set<string>();

// Unidentified failures share a row per kind. Clear it separately from the kept copies.
function noticeIdentity(failure: TypingRecoveryFailure) {
  return failure.checkpointId ? `typing-import:${failure.checkpointId}` : `typing-${failure.kind}`;
}

export function useTypingRecoveryNotices(
  input: {
    workspaceId: string;
    ready: boolean;
    openHistory: () => void;
    importedRecovery: (momentId: string, path: string) => Promise<void>;
  } & Pick<
    ReturnType<typeof useShellError>,
    "reportShellFailure" | "showSuccessNotice" | "showWarningNotice" | "clearKind" | "clearIdentity"
  >,
) {
  const {
    workspaceId,
    ready,
    openHistory,
    importedRecovery,
    reportShellFailure,
    showSuccessNotice,
    showWarningNotice,
    clearKind,
    clearIdentity,
  } = input;
  const [discarding, setDiscarding] = useState<{
    workspaceId: string;
    path: string;
    run: () => void;
  } | null>(null);
  useEffect(() => setDiscarding(null), [workspaceId, ready]);
  // A pause in readiness stops reads but leaves this home's notices displayed.
  const shown = useRef(new Set<string>());
  useEffect(() => {
    shown.current.clear();
  }, [workspaceId]);
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    let request = 0;
    // Until a read succeeds, any activity reads again.
    let unread = true;
    const refresh = async (action: "read" | "retry" = "read") => {
      const asked = ++request;
      unread = true;
      try {
        const { failures } = await bridge().typingRecovery({ workspaceId, action });
        if (cancelled || asked !== request) return;
        unread = false;
        const listed = new Set(failures.map(noticeIdentity));
        for (const identity of shown.current) if (!listed.has(identity)) clearIdentity(identity);
        shown.current = listed;
        for (const kind of ["checkpoint", "import"] as const) {
          const noticeKind = kind === "checkpoint" ? "typing-checkpoint" : "typing-import";
          const rows = failures.filter((f) => f.kind === kind);
          if (!rows.length) {
            clearKind(noticeKind);
            continue;
          }
          for (const failure of kind === "checkpoint" ? rows.slice(0, 1) : rows) {
            const identity = noticeIdentity(failure);
            if (dismissedTypingNotices.has(`${workspaceId}:${identity}`)) continue;
            const requestDiscard = () => {
              if (!cancelled)
                setDiscarding({
                  workspaceId,
                  path: failure.path,
                  run: () => {
                    void actOnCopy("discard");
                  },
                });
            };
            const actOnCopy = async (action: "copy" | "discard") => {
              if (cancelled || !failure.checkpointId) return;
              try {
                const result = await bridge().typingRecovery({
                  workspaceId,
                  action,
                  checkpointId: failure.checkpointId,
                });
                if (cancelled) return;
                if (
                  result.outcome === "missing" ||
                  result.outcome === "imported" ||
                  result.outcome === "replayed" ||
                  result.outcome === "covered"
                ) {
                  clearIdentity(identity);
                  if (result.outcome === "imported") {
                    void importedRecovery(result.momentId, failure.path);
                  } else if (result.outcome !== "missing") {
                    showSuccessNotice(
                      `dohc recovered your typing in "${failure.path}".`,
                      undefined,
                      undefined,
                      { label: "Open History", run: openHistory },
                      { to: "history" },
                    );
                  } else showWarningNotice("This kept copy is no longer on this computer.");
                }
                void refresh();
              } catch (error) {
                if (!cancelled)
                  reportShellFailure({
                    message:
                      action === "copy"
                        ? "dohc could not copy your typing."
                        : "dohc could not discard your typing.",
                    cause: error,
                    retry:
                      action === "discard"
                        ? requestDiscard
                        : () => {
                            void actOnCopy("copy");
                          },
                  });
              }
            };
            reportShellFailure({
              message: typingRecoveryMessage(failure),
              details: [
                ["File", failure.path || "Unknown file"],
                ["Reason", failure.detail],
              ],
              identity,
              kind: noticeKind,
              repeat: true,
              ...(failure.path ? { target: { to: "file" as const, path: failure.path } } : {}),
              ...(failure.checkpointId
                ? {
                    action: {
                      label: "Copy your typing",
                      run: () => {
                        void actOnCopy("copy");
                      },
                      additional: [{ label: "Discard your typing", run: requestDiscard }],
                    },
                    onDismiss: () => {
                      dismissedTypingNotices.add(`${workspaceId}:${identity}`);
                      if (!cancelled)
                        void bridge()
                          .typingRecovery({
                            workspaceId,
                            action: "dismiss",
                            checkpointId: failure.checkpointId!,
                          })
                          .catch(() => undefined);
                    },
                  }
                : {}),
              ...(failure.reason
                ? {}
                : {
                    retry: () => {
                      void refresh("retry");
                    },
                  }),
            });
          }
        }
      } catch {
        // The next activity event reads again.
      }
    };
    const unsubscribe = bridge().onWorkspaceActivity((event) => {
      if (
        event.workspaceId === undefined ||
        (event.workspaceId === workspaceId && (unread || !event.paths))
      )
        void refresh();
    });
    void refresh();
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [
    workspaceId,
    ready,
    openHistory,
    importedRecovery,
    reportShellFailure,
    showSuccessNotice,
    showWarningNotice,
    clearKind,
    clearIdentity,
  ]);
  return discarding && discarding.workspaceId === workspaceId && ready ? (
    <ConfirmDialog
      intent="danger"
      icon={Trash2}
      title="Discard your typing?"
      confirmLabel="Discard your typing"
      testId="typing-discard-dialog"
      cancelTestId="typing-discard-cancel"
      confirmTestId="typing-discard-confirm"
      onCancel={() => setDiscarding(null)}
      onConfirm={() => {
        setDiscarding(null);
        discarding.run();
      }}
    >
      <p>
        This deletes the kept typing for{" "}
        {discarding.path ? `"${discarding.path}"` : "an unknown file"} from this computer. This
        cannot be undone.
      </p>
    </ConfirmDialog>
  ) : null;
}
