import { TriangleAlert } from "lucide-react";
import { CopyButton } from "./ui/CopyButton";
import { DangerButton, SecondaryButton } from "./ui/controls";
import { useContext, useEffect, useRef, useState } from "react";
import { ShellErrorReporter } from "./shell/useShellError";
import { restoreRecoveryDraftText } from "./collab/recoverySnapshot";
import { openVersionOf } from "./documentVersionKey";
import { dismissOrphanedDraft, isFromOpenVersion, type OrphanedDraftRow } from "./orphanedDrafts";

// The path-independent recovery surface. The in-document
// notice needs a mounted inspector, and three states have none: a path whose
// read fails, a deleted file whose tab closed, and the crash screen. This
// list renders unresolved set-aside drafts with the same Copy/Dismiss the
// notice offers — so any surface that names the drafts (the close-warning
// dialog, the notice center) can also resolve them.
//
// The caller supplies the rows, because each one already has them: the notice
// center holds its workspace's drafts (another workspace's paths must not leak
// across a switch) and the close guard holds the at-risk ones
// (a persisted draft comes back on the next launch, so listing it under "these
// are lost" would be false). `showWorkspace` goes with the guard's
// cross-workspace list.
// Dismissing deletes the only copy of the text — the store is the last place
// it exists — so the destructive step requires an explicit confirmation.
// Shared by this list and the in-document notice: one
// contract for one destructive action.
export function DismissDraftControls(props: { onDismiss: () => void | Promise<void> }) {
  const [confirming, setConfirming] = useState(false);
  const [dismissing, setDismissing] = useState(false);
  const report = useContext(ShellErrorReporter);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const dismiss = () => {
    setDismissing(true);
    void Promise.resolve()
      .then(props.onDismiss)
      .catch((cause) => {
        if (mounted.current)
          report?.({
            message: "dohc could not dismiss this draft. Your saved copy is still here.",
            cause,
            retry: dismiss,
          });
      })
      .finally(() => {
        if (mounted.current) setDismissing(false);
      });
  };
  // Every control is a 24px row button, so the confirm takes the row's
  // height and nothing below it moves.
  if (!confirming) {
    return (
      <SecondaryButton
        size="row"
        data-testid="recovery-dismiss"
        onClick={() => setConfirming(true)}
      >
        Dismiss
      </SecondaryButton>
    );
  }
  return (
    <DismissConfirm
      dismissing={dismissing}
      onDismiss={dismiss}
      onKeep={() => setConfirming(false)}
    />
  );
}

// What Dismiss turns into. The states page draws it too.
export function DismissConfirm(props: {
  dismissing: boolean;
  onDismiss: () => void;
  onKeep: () => void;
}) {
  return (
    <span className="flex items-center gap-2">
      <span className="text-[12px] text-danger">Deletes the only copy.</span>
      <DangerButton
        size="row"
        data-testid="recovery-dismiss-confirm"
        disabled={props.dismissing}
        onClick={props.onDismiss}
      >
        Dismiss edit
      </DangerButton>
      <SecondaryButton size="row" data-testid="recovery-dismiss-cancel" onClick={props.onKeep}>
        Keep
      </SecondaryButton>
    </span>
  );
}

export function RecoveryList(props: {
  rows: readonly OrphanedDraftRow[];
  showWorkspace?: boolean;
}) {
  if (props.rows.length === 0) return null;
  return (
    <ul data-testid="recovery-list" className="m-0 list-none p-0">
      {props.rows.map((row) => (
        <li
          key={`${row.workspaceId}:${row.path}:${row.draft.id}`}
          data-testid="recovery-list-row"
          className="flex items-center justify-between gap-2 border-b border-line py-1.5 text-[12px] last:border-b-0"
        >
          <span className="min-w-0 flex-1 truncate">
            <span className="text-muted">{row.path}</span>
            {/* Most rows survive a quit, and one kind does not: a
                secret-classified path never enters plaintext storage,
                and a refused write leaves the text in memory. The lifetime
                belongs to the ROW, so the row carries it — a list that mixes
                the two (the notice center) would otherwise show a lost edit
                and a durable one as the same thing. No caller opts out: the
                close dialog lists only these, and repeating the fact there
                costs less than a flag a caller can set wrong. It comes before
                the workspace's name, which gives way first in a narrow row. */}
            {row.persisted ? null : (
              <span
                data-testid="recovery-list-window-only"
                className="ml-2 text-[12px] text-warning"
              >
                <TriangleAlert size={12} aria-hidden className="mr-1 inline-block align-[-2px]" />
                Only in this window
              </span>
            )}
            {/* The GLOBAL list (the close dialog) can hold two workspaces'
                identical paths — name the workspace or the rows are
                indistinguishable. The label is the name
                the UI shows elsewhere (the shell registers it); scoped lists
                need none. */}
            {isFromOpenVersion(row.draft, openVersionOf(row.workspaceId)) ? null : (
              <span data-testid="recovery-list-version" className="ml-2 text-[12px] text-subtle">
                Made in another version
              </span>
            )}
            {props.showWorkspace === true ? (
              <span data-testid="recovery-list-workspace" className="ml-2 text-[12px] text-subtle">
                {row.workspaceLabel}
              </span>
            ) : null}
          </span>
          <div className="flex shrink-0 items-center gap-2">
            <CopyButton
              testId="recovery-list-copy"
              label="Copy edits"
              getText={() => restoreRecoveryDraftText(row.draft.text)}
            />
            <DismissDraftControls
              onDismiss={() => dismissOrphanedDraft(row.workspaceId, row.path, row.draft.id)}
            />
          </div>
        </li>
      ))}
    </ul>
  );
}
