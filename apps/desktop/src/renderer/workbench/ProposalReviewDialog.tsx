import { useRequestSequence } from "../useRequestSequence";
import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  ReadShareProposalChangesResult,
  ShareProposalOperation,
} from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { PendingState } from "../ui/PendingState";
import { PrimaryButton, SecondaryButton } from "../ui/controls";
import { Overlay } from "../Overlay";
import { ipcErrorMessage } from "../ipcError";
import { UnifiedDiffLines, buildUnifiedDiffLines, computeTextDiff } from "./unifiedDiff";

// The name the granter reads. A submitter whose email the relay could not
// state reads the same way the share banner names an unknown account.
export function proposerName(sent: { proposedByEmail: string | null } | null): string {
  return sent?.proposedByEmail ?? "another person";
}

const EMPTY_OP_SET: ReadonlySet<number> = new Set();

function operationLabel(operation: ShareProposalOperation): string {
  return operation === "delete" ? "Removed" : "Changed";
}

function parentFolderOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash <= 0 ? "" : path.slice(0, slash);
}

function fileNameOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? path : path.slice(slash + 1);
}

// Mirror the relay's atomic Collection-create rule so toggling any file of a
// newly created Collection toggles the whole Collection together.
function collectionCreateGroups(
  files: ReadonlyArray<ReadShareProposalChangesResult["files"][number]>,
): {
  groupForOp: Map<number, readonly number[]>;
  folderForOp: Map<number, string>;
} {
  const groupForOp = new Map<number, readonly number[]>();
  const folderForOp = new Map<number, string>();
  const createdFolders = new Set<string>();
  for (const file of files) {
    if (file.isNew !== true || file.operation !== "write") continue;
    const base = fileNameOf(file.path);
    if (base !== "dataset.json" && base !== "collection.yaml") continue;
    const folder = parentFolderOf(file.path);
    if (folder !== "") createdFolders.add(folder);
  }
  for (const folder of createdFolders) {
    const prefix = `${folder}/`;
    const indices = files
      .filter(
        (file) => file.isNew === true && file.operation === "write" && file.path.startsWith(prefix),
      )
      .map((file) => file.opIndex);
    if (indices.length > 1) {
      for (const index of indices) {
        groupForOp.set(index, indices);
        folderForOp.set(index, folder);
      }
    }
  }
  return { groupForOp, folderForOp };
}

// One submitted file's diff, built once per pair of bodies instead of on
// every render of the dialog — the bound the compare page relies on.
function ProposalFileDiff(props: { currentText: string | null; incomingText: string | null }) {
  const lines = useMemo(
    () =>
      buildUnifiedDiffLines(
        computeTextDiff(props.currentText ?? undefined, props.incomingText ?? undefined, 800),
      ),
    [props.currentText, props.incomingText],
  );
  return <UnifiedDiffLines lines={lines} testId="proposal-review-diff-lines" />;
}

function sizeLabel(bytes: number | null): string | null {
  if (bytes === null) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

type ContentState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; currentText: string | null; incomingText: string | null };

function ProposalFileSection(props: {
  workspaceId: string;
  proposalId: string;
  file: ReadShareProposalChangesResult["files"][number];
  selectable: boolean;
  selected: boolean;
  disabled: boolean;
  groupedCollectionFolder: string | null;
  onToggleSelected: () => void;
}) {
  const { workspaceId, proposalId, file, selectable, selected, disabled, groupedCollectionFolder } =
    props;
  const [open, setOpen] = useState(false);
  const [content, setContent] = useState<ContentState | null>(null);
  // The renderer async-state invariant, at row scope: an answer may only
  // repaint the row that asked for it.
  const liveToken = useRequestSequence();

  const toggle = useCallback(() => {
    const nowOpen = !open;
    setOpen(nowOpen);
    // Fetched once per row. Closing and reopening shows what was already read
    // rather than asking again.
    // Read once per row. A row that failed is read again, so a granter can
    // retry a file the relay could not serve without reopening the review.
    if (!nowOpen || (content !== null && content.status !== "error")) return;
    const token = liveToken.next();
    setContent({ status: "loading" });
    void (async () => {
      try {
        const read = await bridge().readShareProposalFileContent({
          workspaceId,
          proposalId,
          opIndex: file.opIndex,
        });
        if (!liveToken.isCurrent(token)) return;
        setContent({ status: "ready", ...read });
      } catch (error) {
        if (!liveToken.isCurrent(token)) return;
        setContent({
          status: "error",
          message: ipcErrorMessage(error, "dohc could not load this file."),
        });
      }
    })();
  }, [open, content, workspaceId, proposalId, file.opIndex]);

  const size = sizeLabel(file.afterByteLength);
  return (
    <section
      data-testid="proposal-review-file"
      data-proposal-path={file.path}
      data-drifted={file.drifted || undefined}
      data-open={open || undefined}
      // A review at the bound draws 2,500 of these. `content-visibility` is
      // the browser's own answer to that: it skips layout and paint for rows
      // outside the viewport, and it does so for rows whose height nobody can
      // predict — which an expandable row's is. A scroll-math virtualizer
      // would have to measure every open row to do the same job worse.
      // `contain-intrinsic-size` keeps the scrollbar honest before a row has
      // ever been drawn.
      className="overflow-hidden rounded-lg border border-line bg-bg [contain-intrinsic-size:auto_44px] [content-visibility:auto]"
    >
      <div className="flex min-h-9 w-full items-center border-b border-line bg-panel-2">
        {selectable ? (
          <label className="flex shrink-0 cursor-pointer items-center pl-3 pr-1 py-2">
            <input
              type="checkbox"
              data-testid="proposal-review-file-select"
              data-op-index={file.opIndex}
              aria-label={`Select ${file.path}`}
              checked={selected}
              disabled={disabled}
              onChange={props.onToggleSelected}
              className="h-3.5 w-3.5 cursor-pointer accent-accent"
            />
          </label>
        ) : null}
        <button
          type="button"
          data-testid="proposal-review-file-toggle"
          aria-expanded={open}
          onClick={toggle}
          className="dohc-focus-row flex min-h-9 min-w-0 flex-1 cursor-pointer items-center gap-2 px-3 py-2 text-left hover:bg-hover"
        >
          <span className="min-w-0 flex-1 truncate text-[12px] text-ink">{file.path}</span>
          {groupedCollectionFolder ? (
            <span
              data-testid="proposal-review-collection-group"
              className="shrink-0 rounded bg-panel px-1.5 py-0.5 text-[11px] text-subtle"
            >
              New Collection
            </span>
          ) : null}
          {size ? <span className="shrink-0 text-[12px] text-subtle">{size}</span> : null}
          <span className="shrink-0 text-[12px] text-subtle">{operationLabel(file.operation)}</span>
        </button>
      </div>
      {file.drifted ? (
        <p
          data-testid="proposal-review-drift"
          className="m-0 border-b border-line bg-warning/10 px-3 py-1.5 text-[12px] leading-4 text-warning"
        >
          This file changed since they sent it.
        </p>
      ) : null}
      {open && content?.status === "loading" ? (
        <PendingState label="Loading this file…" className="px-3 py-2" />
      ) : null}
      {open && content?.status === "error" ? (
        <p
          data-testid="proposal-review-file-error"
          className="m-0 px-3 py-2 text-xs leading-5 text-danger"
          role="alert"
        >
          {content.message}
        </p>
      ) : null}
      {open && content?.status === "ready" ? (
        <ProposalFileDiff currentText={content.currentText} incomingText={content.incomingText} />
      ) : null}
    </section>
  );
}

type LoadState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; changes: ReadShareProposalChangesResult };

export function ProposalReviewDialog(props: {
  workspaceId: string;
  proposalId: string;
  // The granter's decision landed. The shell re-reads the open changes so the
  // notice that opened this dialog goes with it.
  onSettled: () => void;
  onClose: () => void;
}) {
  const { workspaceId, proposalId } = props;
  const [settling, setSettling] = useState<"accept" | "decline" | null>(null);
  const [settleError, setSettleError] = useState<string | null>(null);
  const liveToken = useRequestSequence([workspaceId, proposalId]);
  const read = useWorkspaceQuery(useWorkspaceSession(), {
    key: JSON.stringify([workspaceId, proposalId]),
    load: () => bridge().readShareProposalChanges({ workspaceId, proposalId }),
  });
  useEffect(() => {
    setSettleError(null);
  }, [workspaceId, proposalId]);
  const load: LoadState =
    read.error !== null
      ? {
          status: "error",
          message: ipcErrorMessage(read.error, "dohc could not load these changes."),
        }
      : read.value
        ? { status: "ready", changes: read.value }
        : { status: "loading" };

  const sender = proposerName(load.status === "ready" ? load.changes : null);
  const files = load.status === "ready" ? load.changes.files : [];
  const [selection, setSelection] = useState<{
    forValue: ReadShareProposalChangesResult | undefined;
    deselected: ReadonlySet<number>;
  }>({ forValue: undefined, deselected: EMPTY_OP_SET });
  const deselected = selection.forValue === read.value ? selection.deselected : EMPTY_OP_SET;
  const { groupForOp, folderForOp } = useMemo(() => collectionCreateGroups(files), [files]);
  const toggleOp = useCallback(
    (opIndex: number) => {
      const members = groupForOp.get(opIndex) ?? [opIndex];
      setSelection((current) => {
        const base = current.forValue === read.value ? current.deselected : EMPTY_OP_SET;
        const next = new Set(base);
        const unselect = !base.has(opIndex);
        for (const index of members) {
          if (unselect) next.add(index);
          else next.delete(index);
        }
        return { forValue: read.value, deselected: next };
      });
    },
    [groupForOp, read.value],
  );
  const selectedIndices = useMemo(
    () => files.filter((file) => !deselected.has(file.opIndex)).map((file) => file.opIndex),
    [files, deselected],
  );
  const allSelected = files.length > 0 && selectedIndices.length === files.length;
  const toggleAll = useCallback(() => {
    setSelection({
      forValue: read.value,
      deselected: allSelected ? new Set(files.map((file) => file.opIndex)) : EMPTY_OP_SET,
    });
  }, [allSelected, files, read.value]);
  const drifted = files.filter((file) => file.drifted).length;

  const settle = useCallback(
    async (decision: "accept" | "decline") => {
      if (decision === "accept" && selectedIndices.length === 0) return;
      const token = liveToken.current();
      setSettling(decision);
      setSettleError(null);
      try {
        const result = await bridge().settleShareProposal({
          workspaceId,
          proposalId,
          decision,
          ...(decision === "accept" && !allSelected ? { opIndices: selectedIndices } : {}),
        });
        if (!liveToken.isCurrent(token)) return;
        props.onSettled();
        if (result.state === "open") {
          setSettling(null);
          void read.retry();
          return;
        }
        props.onClose();
      } catch (error) {
        if (!liveToken.isCurrent(token)) return;
        setSettleError(ipcErrorMessage(error, "dohc could not record your decision."));
        setSettling(null);
      }
    },
    [
      props.onClose,
      props.onSettled,
      workspaceId,
      proposalId,
      allSelected,
      selectedIndices,
      read.retry,
    ],
  );

  return (
    <Overlay onClose={() => (settling ? undefined : props.onClose())}>
      <div
        data-testid="proposal-review-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="proposal-review-title"
        className="dohc-elevated flex max-h-[calc(100vh-120px)] w-[min(720px,calc(100vw-32px))] flex-col rounded-xl border border-line bg-panel"
      >
        <header className="border-b border-line px-4 py-3">
          <h3 id="proposal-review-title" className="m-0 text-base font-semibold text-ink">
            {load.status === "ready" ? `Changes from ${sender}` : "Review changes"}
          </h3>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
          {load.status === "loading" ? <PendingState label="Loading these changes…" /> : null}
          {load.status === "error" ? (
            <p className="m-0 text-xs leading-5 text-danger" role="alert">
              {load.message}
            </p>
          ) : null}
          {load.status === "ready" ? (
            <div className="flex flex-col gap-4">
              {files.length > 1 ? (
                <div className="flex items-center justify-between text-[12px] text-muted">
                  <label className="flex cursor-pointer items-center gap-2">
                    <input
                      type="checkbox"
                      data-testid="proposal-review-select-all"
                      checked={allSelected}
                      disabled={settling !== null}
                      onChange={toggleAll}
                      className="h-3.5 w-3.5 cursor-pointer accent-accent"
                    />
                    <span>{allSelected ? "Select none" : "Select all"}</span>
                  </label>
                  <span data-testid="proposal-review-selected-count">
                    {selectedIndices.length} of {files.length} selected
                  </span>
                </div>
              ) : null}
              {files.map((file) => (
                <ProposalFileSection
                  key={file.opIndex}
                  workspaceId={workspaceId}
                  proposalId={proposalId}
                  file={file}
                  selectable={files.length > 1}
                  selected={!deselected.has(file.opIndex)}
                  disabled={settling !== null}
                  groupedCollectionFolder={folderForOp.get(file.opIndex) ?? null}
                  onToggleSelected={() => toggleOp(file.opIndex)}
                />
              ))}
            </div>
          ) : null}
          {settleError ? (
            <p
              data-testid="proposal-review-error"
              role="alert"
              className="m-0 mt-3 text-xs leading-5 text-danger"
            >
              {settleError}
            </p>
          ) : null}
        </div>

        {drifted ? (
          <p
            data-testid="proposal-review-drift-summary"
            className="m-0 border-t border-line px-4 py-2 text-[12px] leading-4 text-warning"
          >
            {drifted === 1
              ? "1 file changed since they sent it."
              : `${drifted} files changed since they sent them.`}{" "}
            You will choose which copy to keep.
          </p>
        ) : null}
        <footer className="flex justify-end gap-2 border-t border-line px-4 py-3">
          {/* Deciding is never forced, and a keyboard user needs a control
              rather than only Escape. Same words the conflict review uses for
              the same act. */}
          <SecondaryButton
            data-testid="proposal-review-later"
            disabled={settling !== null}
            onClick={props.onClose}
            className="mr-auto"
          >
            Finish later
          </SecondaryButton>
          <SecondaryButton
            data-testid="proposal-review-decline"
            disabled={settling !== null}
            onClick={() => void settle("decline")}
          >
            {settling === "decline" ? "Declining…" : "Decline"}
          </SecondaryButton>
          <PrimaryButton
            data-testid="proposal-review-accept"
            disabled={load.status !== "ready" || settling !== null || selectedIndices.length === 0}
            onClick={() => void settle("accept")}
          >
            {settling === "accept"
              ? "Accepting…"
              : load.status !== "ready"
                ? "Accept changes"
                : allSelected
                  ? files.length === 1
                    ? "Accept 1 file"
                    : `Accept ${files.length} files`
                  : selectedIndices.length === 1
                    ? `Accept 1 of ${files.length} files`
                    : `Accept ${selectedIndices.length} of ${files.length} files`}
          </PrimaryButton>
        </footer>
      </div>
    </Overlay>
  );
}
