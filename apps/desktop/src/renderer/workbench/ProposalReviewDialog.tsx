import { collectionCreateGroups } from "@dohc/security-contract/share-proposal-bound";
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
import { proposalLiveFiles, type ProposalLiveFile } from "../../ipc/errorWords";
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

function buildCollectionCreateLookup(
  files: ReadonlyArray<ReadShareProposalChangesResult["files"][number]>,
): {
  groupForOp: Map<number, readonly number[]>;
  folderForOp: Map<number, string>;
} {
  const groupForOp = new Map<number, readonly number[]>();
  const folderForOp = new Map<number, string>();
  const groups = collectionCreateGroups(
    files.map((file) => ({
      opIndex: file.opIndex,
      path: file.path,
      isCreate: file.isNew === true && file.operation === "write",
    })),
  );
  for (const group of groups) {
    for (const index of group.opIndices) {
      groupForOp.set(index, group.opIndices);
      folderForOp.set(index, group.folder);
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
          disabled={disabled}
          onClick={toggle}
          className="dohc-focus-row flex min-h-9 min-w-0 flex-1 cursor-pointer items-center gap-2 px-3 py-2 text-left hover:bg-hover disabled:cursor-default disabled:opacity-60"
        >
          <span className="min-w-0 flex-1 truncate text-[12px] text-ink">{file.path}</span>
          {groupedCollectionFolder !== null ? (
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

// The files named in a sentence: "a.md", "a.md and b.md", "a.md, b.md and 2 more".
function fileList(paths: readonly string[]): string {
  const shown = paths.slice(0, 3);
  const more = paths.length - shown.length;
  if (more > 0) return `${shown.join(", ")} and ${more} more`;
  return shown.length < 2 ? shown.join("") : `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`;
}

type ProposedApp = NonNullable<ReadShareProposalChangesResult["apps"]>[number];

// What an offered app asks for, in the owner's own names for their lists. Every
// one is named: this is what the owner decides on.
function askedForWords({ lists, more }: ProposedApp): string {
  if (lists === null)
    return "dohc can’t say which lists it asks for. Check its app.publish.json below.";
  const named = lists.filter((name) => name !== null);
  const missing = lists.length - named.length;
  const last = named.at(-1);
  return [
    lists.length === 0 ? "It asks for none of your lists." : null,
    last
      ? `It asks to use ${named.length > 1 ? `${named.slice(0, -1).join(", ")} and ` : ""}${last}.`
      : null,
    missing
      ? `It asks for ${missing === 1 ? "a list" : `${missing} lists`} that dohc can’t find here.`
      : null,
    more ? "It also asks for access beyond your lists, which you’ll see when you open it." : null,
  ]
    .filter(Boolean)
    .join(" ");
}

function ProposedAppSummary(props: { app: ProposedApp; files: number; selected: number }) {
  const { app, files, selected } = props;
  const left = files - selected;
  return (
    <p data-testid="proposal-review-app" className="m-0 text-[13px] leading-5 text-ink">
      {/* The sender chose the name, so its characters can't reorder the sentence. */}
      <bdi className="font-semibold">{app.folder.split("/").at(-1)}</bdi> is an app.{" "}
      {askedForWords(app)}{" "}
      {selected === 0
        ? "You’ve selected none of its files, so accepting won’t add it."
        : `${left > 0 ? `You’ve left out ${left === 1 ? "one of its files" : `${left} of its files`}, so it may not work. ` : ""}Accepting adds its files to this canvas, where everyone you share it with can read them. The app can’t run or use your data until you review it and open it.`}
    </p>
  );
}

function liveRefusalWords(paths: readonly string[]): string {
  const names = fileList(paths);
  return paths.length === 1
    ? `dohc could not accept these changes because ${names} is being edited live. Stopping live editing ends it for everyone editing ${names}. Stop it, then accept them.`
    : `dohc could not accept these changes because ${names} are being edited live. Stopping live editing ends it for everyone editing them. Stop it, then accept them.`;
}

function liveStoppedWords(paths: readonly string[], kept: readonly string[]): string {
  const one = paths.length === 1;
  const stopped = `Live editing stopped for ${fileList(paths)}. Accept the changes again. Others can't edit ${one ? "it" : "them"} live until you resume ${one ? "it" : "them"} with dohc document resume.`;
  if (kept.length === 0) return stopped;
  return `${stopped} Your kept edits for ${fileList(kept)} are not in the ${kept.length === 1 ? "file" : "files"} yet. See Notices.`;
}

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
  // Accept was refused because these files are edited live: the owner can
  // stop live editing for them here, then accept again.
  const [liveRefusal, setLiveRefusal] = useState<readonly ProposalLiveFile[] | null>(null);
  const [stoppingLive, setStoppingLive] = useState(false);
  const [liveStopped, setLiveStopped] = useState<{ paths: string[]; kept: string[] } | null>(null);
  const liveToken = useRequestSequence([workspaceId, proposalId]);
  const read = useWorkspaceQuery(useWorkspaceSession(), {
    key: JSON.stringify([workspaceId, proposalId]),
    load: () => bridge().readShareProposalChanges({ workspaceId, proposalId }),
  });
  useEffect(() => {
    setSettleError(null);
    setLiveRefusal(null);
    setLiveStopped(null);
    setStoppingLive(false);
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

  const proposalKey = JSON.stringify([workspaceId, proposalId]);
  const sender = proposerName(load.status === "ready" ? load.changes : null);
  const files = load.status === "ready" ? load.changes.files : [];
  const [selection, setSelection] = useState<{
    forKey: string;
    deselected: ReadonlySet<number>;
  }>({ forKey: proposalKey, deselected: EMPTY_OP_SET });
  // Keyed by (workspaceId, proposalId) rather than `read.value`, so a refresh
  // after a partial accept or failed accept never re-selects files the owner
  // explicitly unchecked.
  const deselected = selection.forKey === proposalKey ? selection.deselected : EMPTY_OP_SET;
  const { groupForOp, folderForOp } = useMemo(() => buildCollectionCreateLookup(files), [files]);
  const toggleOp = useCallback(
    (opIndex: number) => {
      const members = groupForOp.get(opIndex) ?? [opIndex];
      setSelection((current) => {
        const base = current.forKey === proposalKey ? current.deselected : EMPTY_OP_SET;
        const next = new Set(base);
        const unselect = !base.has(opIndex);
        for (const index of members) {
          if (unselect) next.add(index);
          else next.delete(index);
        }
        return { forKey: proposalKey, deselected: next };
      });
    },
    [groupForOp, proposalKey],
  );
  const selectedIndices = useMemo(
    () => files.filter((file) => !deselected.has(file.opIndex)).map((file) => file.opIndex),
    [files, deselected],
  );
  const allSelected = files.length > 0 && selectedIndices.length === files.length;
  const toggleAll = useCallback(() => {
    setSelection({
      forKey: proposalKey,
      deselected: allSelected ? new Set(files.map((file) => file.opIndex)) : EMPTY_OP_SET,
    });
  }, [allSelected, files, proposalKey]);
  const drifted = files.filter((file) => file.drifted).length;

  const settle = useCallback(
    async (decision: "accept" | "decline") => {
      if (decision === "accept" && selectedIndices.length === 0) return;
      const token = liveToken.current();
      setSettling(decision);
      setSettleError(null);
      setLiveRefusal(null);
      setLiveStopped(null);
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
          // Wait for the refreshed open-file list before re-enabling controls
          // so the dialog cannot submit stale already-accepted opIndices.
          await read.retry();
          if (!liveToken.isCurrent(token)) return;
          setSettling(null);
          return;
        }
        props.onClose();
      } catch (error) {
        if (!liveToken.isCurrent(token)) return;
        const live = decision === "accept" ? proposalLiveFiles(error) : [];
        if (live.length > 0) setLiveRefusal(live);
        else setSettleError(ipcErrorMessage(error, "dohc could not record your decision."));
        setSettling(null);
        if (decision === "accept" && !allSelected) {
          void read.retry();
        }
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

  // Stops live editing for each refused file, as `dohc document stop` does.
  // A file stopped before one fails is said to have stopped, and the refusal
  // names only the rest. Files an earlier Stop stopped stay named, with their
  // kept edits, until the review starts again.
  const stopLive = useCallback(async () => {
    if (!liveRefusal || liveRefusal.length === 0) return;
    const token = liveToken.current();
    setStoppingLive(true);
    setSettleError(null);
    const stopped = [...(liveStopped?.paths ?? [])];
    const kept = [...(liveStopped?.kept ?? [])];
    for (const file of liveRefusal) {
      try {
        const result = await bridge().stopOwnerLiveDocument({
          workspaceId,
          path: file.path,
          objectId: file.objectId,
        });
        if (!liveToken.isCurrent(token)) return;
        stopped.push(file.path);
        if (result.keptEdits === "kept") kept.push(file.path);
      } catch (error) {
        if (!liveToken.isCurrent(token)) return;
        setLiveRefusal(liveRefusal.filter((other) => !stopped.includes(other.path)));
        setLiveStopped(stopped.length > 0 ? { paths: stopped, kept } : null);
        setSettleError(
          ipcErrorMessage(error, `dohc could not stop live editing for ${file.path}.`),
        );
        setStoppingLive(false);
        return;
      }
    }
    setLiveRefusal(null);
    setLiveStopped({ paths: stopped, kept });
    setStoppingLive(false);
  }, [liveRefusal, liveStopped, liveToken, workspaceId]);

  const busy = settling !== null || read.pending || stoppingLive;

  return (
    <Overlay onClose={() => (busy ? undefined : props.onClose())}>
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
              {load.changes.apps?.map((app, index) => {
                const own = files.filter((file) => file.path.startsWith(`${app.folder}/`));
                return (
                  <ProposedAppSummary
                    key={`${index}:${app.folder}`}
                    app={app}
                    files={own.length}
                    selected={own.filter((file) => !deselected.has(file.opIndex)).length}
                  />
                );
              })}
              {files.length > 1 ? (
                <div className="flex items-center justify-between text-[12px] text-muted">
                  <label className="flex cursor-pointer items-center gap-2">
                    <input
                      type="checkbox"
                      data-testid="proposal-review-select-all"
                      checked={allSelected}
                      disabled={busy}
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
                  selectable={files.length > 1 || selectedIndices.length < files.length}
                  selected={!deselected.has(file.opIndex)}
                  disabled={busy}
                  groupedCollectionFolder={folderForOp.get(file.opIndex) ?? null}
                  onToggleSelected={() => toggleOp(file.opIndex)}
                />
              ))}
            </div>
          ) : null}
          {liveRefusal && liveRefusal.length > 0 ? (
            <div
              data-testid="proposal-review-live"
              role="alert"
              className="mt-3 flex items-start gap-3 text-xs leading-5 text-danger"
            >
              <p className="m-0 min-w-0 flex-1">
                {liveRefusalWords(liveRefusal.map((file) => file.path))}
              </p>
              <SecondaryButton
                data-testid="proposal-review-stop-live"
                disabled={busy}
                aria-busy={stoppingLive || undefined}
                onClick={() => void stopLive()}
                className="shrink-0"
              >
                {stoppingLive ? "Stopping…" : "Stop live editing"}
              </SecondaryButton>
            </div>
          ) : null}
          {liveStopped ? (
            <p
              data-testid="proposal-review-live-stopped"
              role="status"
              className="m-0 mt-3 text-xs leading-5 text-ink"
            >
              {liveStoppedWords(liveStopped.paths, liveStopped.kept)}
            </p>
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
            disabled={busy}
            onClick={props.onClose}
            className="mr-auto"
          >
            Finish later
          </SecondaryButton>
          <SecondaryButton
            data-testid="proposal-review-decline"
            disabled={busy}
            onClick={() => void settle("decline")}
          >
            {settling === "decline"
              ? "Declining…"
              : files.length > 1
                ? "Decline all remaining"
                : "Decline"}
          </SecondaryButton>
          <PrimaryButton
            data-testid="proposal-review-accept"
            disabled={load.status !== "ready" || busy || selectedIndices.length === 0}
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
