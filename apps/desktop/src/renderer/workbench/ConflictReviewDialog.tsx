import { documentWords } from "@dohc/interface-words/documents";
import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
import { ChevronDown, FileArchive, FileText, Hourglass } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ResolveWorkspaceVersionConflictResult,
  WorkspaceVersionConflict,
} from "../../ipc/bridgeContract";
import { isConflictStaleTarget, readError } from "../../ipc/errorWords";
import {
  SyncedDeletionRevivalError,
  SyncedDeletionStaleError,
} from "../../workspaces/syncedDeletionRefusal";
import { exceedsUtf8Bytes } from "../../workspaces/workspaceTextLimits";
import { bridge } from "../bridge";
import { ipcErrorMessage } from "../ipcError";
import { Overlay } from "../Overlay";
import { PrimaryButton, RetryRow, SecondaryButton, SectionLabel } from "../ui/controls";
import { useRequestSequence } from "../useRequestSequence";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { createActivityCoalescer } from "../workspaceActivityCoalescer";
import {
  CONFLICT_COMBINED_EDIT_MAX_BYTES,
  applyCombinedChange,
  conflictPreview,
} from "./conflictPane";

const CHANGED_BEFORE_CHOICE =
  "This file changed before your choice was applied, so nothing was replaced. Read it again, then choose.";

const shownPath = (path: string) =>
  `${path.slice(0, path.lastIndexOf("/") + 1)}${fileDisplayName(path)}`;

type OpenHistory = (path: string) => void;

type ConflictPage = Awaited<ReturnType<ReturnType<typeof bridge>["listWorkspaceVersionConflicts"]>>;

function ConflictSidePane(props: {
  heading: string;
  text: string | null;
  /// What the pane says when it has no text to show: this side is a binary
  /// copy, or this side has no file at all.
  note: string;
  /// Where this side has the file, as shown when the two sides have it at two
  /// paths.
  path: string | null;
}) {
  // How many preview windows this side is showing. One press of "Show more"
  // adds one, so the pane paints a bounded amount per press and the rest of
  // the side stays reachable.
  const [windows, setWindows] = useState(1);
  const preview = useMemo(
    () => (props.text === null ? null : conflictPreview(props.text, windows)),
    [props.text, windows],
  );
  return (
    <div className="flex min-w-0 flex-col overflow-hidden rounded-md border border-line">
      <SectionLabel as="div" className="border-b border-line bg-panel-2 px-2 py-1">
        {props.heading}
      </SectionLabel>
      {props.path === null ? null : (
        <p
          data-testid="version-conflict-side-path"
          className="m-0 truncate border-b border-line px-2 py-1 text-[12px] leading-4 text-ink"
        >
          {props.path}
        </p>
      )}
      {preview === null ? (
        <p className="m-0 px-2 py-2 text-[12px] italic leading-4 text-subtle">{props.note}</p>
      ) : (
        <>
          <pre
            data-testid="version-conflict-side-text"
            className="m-0 max-h-40 overflow-auto whitespace-pre-wrap break-words px-2 py-1.5 font-mono text-[11px] leading-4 text-muted"
          >
            {preview.text}
          </pre>
          {preview.hiddenChars > 0 ? (
            <div className="flex items-center justify-between gap-2 border-t border-line bg-panel-2 px-2 py-1">
              <span
                data-testid="version-conflict-side-hidden"
                className="text-[12px] leading-4 text-subtle"
              >
                {preview.hiddenChars.toLocaleString("en-US")} more characters hidden
              </span>
              <button
                type="button"
                data-testid="version-conflict-side-show-more"
                onClick={() => setWindows((shown) => shown + 1)}
                className="h-5 shrink-0 cursor-pointer rounded px-1.5 text-[12px] text-muted hover:bg-hover hover:text-ink"
              >
                Show more
              </button>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

// What one side says when it carries no text: its size when it is a binary
// copy, or the side's own "no file here" line. A side is never described by
// its sibling's kind — a mixed conflict shows the readable text on one side
// and the size on the other.
function sideNote(binary: { byteLength: number } | null | undefined, missingNote: string): string {
  return binary ? `Binary copy, ${binary.byteLength} bytes` : missingNote;
}

function conflictSideLabels(
  origin: WorkspaceVersionConflict["origin"],
  [sourceName, targetName]: readonly [string, string],
): {
  currentHeading: string;
  incomingHeading: string;
  /// Each side's owner, as a possessive subject: "Keep Main's copy",
  /// "Started from this machine's copy". One name per side, so the two
  /// sentences can never call the same side different things.
  currentName: string;
  incomingName: string;
  keepCurrent: string;
  keepIncoming: string;
  currentMissing: string;
  incomingMissing: string;
} {
  if (origin === "sync") {
    return {
      currentHeading: "On this machine",
      incomingHeading: "On your other machine",
      currentName: "this machine",
      incomingName: "your other machine",
      keepCurrent: "Keep this machine's copy",
      keepIncoming: "Keep your other machine's copy",
      currentMissing: "This machine does not have this file.",
      incomingMissing: "Your other machine removed this file.",
    };
  }
  return {
    currentHeading: targetName === "Main" ? "On Main" : `In ${targetName}`,
    incomingHeading: sourceName === "Main" ? "On Main" : `In ${sourceName}`,
    currentName: targetName,
    incomingName: sourceName,
    keepCurrent: `Keep ${targetName}'s copy`,
    keepIncoming: `Keep ${sourceName}'s copy`,
    currentMissing: `${targetName} does not have this file.`,
    incomingMissing: `Removed in ${sourceName}.`,
  };
}

/// One side, as a candidate to start a hand-written combined copy from.
type SeedCandidate = {
  /// null means the side has no file at all, which is a legitimate — and
  /// zero-byte — place to start from.
  text: string | null;
  /// Whose copy it is, for "Started from Main's copy."
  name: string;
  /// What that side says when it has no file, for the sentence that explains
  /// an empty start.
  missing: string;
};

/// Where "Combine by hand" starts, and the line that says where that is.
type CombineSeed = { text: string; startedFrom: string };

function chooseCombineSeed(candidates: SeedCandidate[]): CombineSeed {
  const present = candidates.filter(
    (candidate): candidate is SeedCandidate & { text: string } => candidate.text !== null,
  );
  const fitting = present.find(
    (candidate) => !exceedsUtf8Bytes(candidate.text, CONFLICT_COMBINED_EDIT_MAX_BYTES),
  );
  if (fitting) {
    return { text: fitting.text, startedFrom: `Started from ${fitting.name}'s copy.` };
  }
  // Ranked below every present side: starting empty must never beat starting
  // from a copy the user could have edited.
  const absent = candidates.find((candidate) => candidate.text === null);
  if (absent) {
    return { text: "", startedFrom: `${absent.missing} This starts empty.` };
  }
  return {
    text: "",
    startedFrom:
      `Both copies are larger than ` +
      `${CONFLICT_COMBINED_EDIT_MAX_BYTES.toLocaleString("en-US")} bytes, so this ` +
      `starts empty. That is the largest copy you can combine by hand.`,
  };
}

// One conflict card. Expanded, it paints two side panes; collapsed, only its
// header row — so a workspace with many open conflicts paints two panes, not
// two per conflict. The card stays MOUNTED while collapsed, so a
// hand-written combined copy survives being collapsed.
function ConflictResolver(props: {
  workspaceId: string;
  onError?: (message: string, cause: unknown) => void;
  beginLineageOperation: () => Promise<() => void>;
  onWorkspaceStateChanged: () => void;
  conflict: WorkspaceVersionConflict;
  names: readonly [source: string, target: string];
  pair?: { sourceVersionId: string; targetVersionId: string };
  expanded: boolean;
  /// The question closed while the person was writing a combined copy.
  closed: boolean;
  onToggle: () => void;
  onDraft: (conflictId: string, draft: WorkspaceVersionConflict | null) => void;
  onResolved: (remaining: ResolveWorkspaceVersionConflictResult) => void;
  onStale?: () => void;
  onOpenHistory?: OpenHistory;
}) {
  const { closed, conflict, expanded, onDraft, onOpenHistory, workspaceId } = props;
  const asksAboutNote =
    conflict.origin === "sync" &&
    conflict.currentText !== null &&
    conflict.incomingText !== null &&
    conflict.incomingPath === null &&
    conflict.path.endsWith(".md");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [combined, setCombined] = useState<string | null>(null);
  const [combineStart, setCombineStart] = useState("");
  // This card holds the only copy of what the person wrote.
  const { conflictId } = conflict;
  const hasDraft = combined !== null && combined !== combineStart;
  useEffect(() => {
    onDraft(conflictId, hasDraft ? conflict : null);
  }, [conflict, conflictId, hasDraft, onDraft]);
  useEffect(() => () => onDraft(conflictId, null), [conflictId, onDraft]);
  // A combined copy answers the copies it was started from. After a refusal
  // told the person that the file changed, it answers the newer copies they
  // see: those already shown, or else those the next list shows. It never
  // answers later ones.
  const reviewId = conflict.review?.id;
  const [combinedReviewId, setCombinedReviewId] = useState(reviewId);
  const [refusedConflict, setRefusedConflict] = useState<WorkspaceVersionConflict | null>(null);
  useEffect(() => {
    if (refusedConflict === null || refusedConflict === conflict) return;
    setRefusedConflict(null);
    setCombinedReviewId(reviewId);
  }, [conflict, refusedConflict, reviewId]);
  // The last change refused for being over the apply cap, in bytes. See the
  // change handler: the combined copy in state is never over the cap, so this
  // is how the attempt is reported.
  const [refusedBytes, setRefusedBytes] = useState<number | null>(null);
  const isBinary = conflict.contentKind === "binary";
  // The text can no longer answer the question, but the person may want it.
  const textOnly = closed || (isBinary && hasDraft);
  // Two names that would look the same are shown in full.
  const [currentPath, incomingPath] =
    conflict.incomingPath === null
      ? [null, null]
      : [conflict.path, conflict.incomingPath].map((path, _, both) =>
          shownPath(both[0]!) === shownPath(both[1]!) ? path : shownPath(path),
        );
  const labels = conflictSideLabels(conflict.origin, props.names);
  const { currentName, incomingName, currentMissing, incomingMissing } = labels;
  const combineSeed = useMemo<CombineSeed | null>(
    () =>
      expanded && !isBinary
        ? chooseCombineSeed([
            {
              text: conflict.incomingText,
              name: incomingName,
              missing: incomingMissing,
            },
            { text: conflict.currentText, name: currentName, missing: currentMissing },
          ])
        : null,
    [
      conflict.currentText,
      conflict.incomingText,
      expanded,
      isBinary,
      currentName,
      incomingName,
      currentMissing,
      incomingMissing,
    ],
  );
  const liveToken = useRequestSequence([workspaceId, conflict.conflictId]);

  // The combined copy in state is never over the apply cap: every value it can
  // hold comes from here or from a seed that already fits, so the controlled
  // textarea is never handed an oversized body. A refused change keeps the box
  // at its last good content and names the size the user tried. Opening the
  // box is the one place that clears the last refusal; the warning only
  // renders inside the box, so a clear on Cancel would be dead code.
  const startCombine = useCallback((seed: string, answers: string | undefined) => {
    setRefusedBytes(null);
    setCombined(seed);
    setCombineStart(seed);
    setCombinedReviewId(answers);
    setRefusedConflict(null);
  }, []);

  const onCombinedChange = useCallback((next: string) => {
    const change = applyCombinedChange(next);
    if (!change.accepted) {
      setRefusedBytes(change.refusedBytes);
      return;
    }
    setRefusedBytes(null);
    setCombined(change.text);
  }, []);

  const resolve = useCallback(
    async (
      resolution:
        | { kind: "keep-current" }
        | { kind: "keep-incoming" }
        | { kind: "keep-combined"; text: string },
    ) => {
      const answers = resolution.kind === "keep-combined" ? combinedReviewId : reviewId;
      const token = liveToken.next();
      setBusy(true);
      setError(null);
      let releaseOperation: (() => void) | null = null;
      // Main closes the open documents before it resolves, so once the
      // resolve has started, a failure reopens the editors too, as a failed
      // switch does.
      let resolveIssued = false;
      try {
        releaseOperation = await props.beginLineageOperation();
        if (!liveToken.isCurrent(token)) return;
        resolveIssued = true;
        const result = await bridge().resolveWorkspaceVersionConflict({
          workspaceId,
          conflictId: conflict.conflictId,
          resolution,
          ...(answers === undefined ? {} : { reviewId: answers }),
          ...(props.pair ? { pair: props.pair } : {}),
        });
        props.onWorkspaceStateChanged();
        if (!liveToken.isCurrent(token)) return;
        onDraft(conflict.conflictId, null);
        props.onResolved(result);
      } catch (caught) {
        if (resolveIssued) props.onWorkspaceStateChanged();
        if (!liveToken.isCurrent(token)) return;
        const stale = isConflictStaleTarget(caught);
        if (stale) {
          if (resolution.kind === "keep-combined") {
            if (answers === reviewId) setRefusedConflict(conflict);
            else setCombinedReviewId(reviewId);
          }
          props.onStale?.();
        }
        const error =
          readError(caught).refusal === "synced-deletion"
            ? new SyncedDeletionRevivalError(conflict.path, { cause: caught })
            : conflict.origin === "sync" &&
                conflict.contentKind === "text" &&
                conflict.currentText !== null &&
                conflict.incomingText === null &&
                answers === undefined &&
                stale
              ? new SyncedDeletionStaleError(conflict.path, { cause: caught })
              : caught;
        setError(
          stale && answers !== undefined
            ? CHANGED_BEFORE_CHOICE
            : (readError(error).title ??
                ipcErrorMessage(error, "dohc could not apply that choice.")),
        );
        props.onError?.("dohc could not apply that choice.", error);
        setBusy(false);
      } finally {
        releaseOperation?.();
      }
    },
    [
      conflict,
      reviewId,
      combinedReviewId,
      onDraft,
      props.beginLineageOperation,
      props.onError,
      props.onResolved,
      props.onStale,
      props.onWorkspaceStateChanged,
      props.pair,
      workspaceId,
    ],
  );

  return (
    <section
      data-testid="version-conflict"
      data-conflict-path={conflict.path}
      aria-label={`Conflict in ${conflict.path}`}
      className="rounded-lg border border-line bg-bg p-2"
    >
      <button
        type="button"
        data-testid="version-conflict-toggle"
        aria-expanded={expanded}
        onClick={props.onToggle}
        className="flex w-full cursor-pointer items-center gap-1.5 rounded text-left hover:text-ink"
      >
        {isBinary ? (
          <FileArchive size={12} aria-hidden className="shrink-0 text-subtle" />
        ) : (
          <FileText size={12} aria-hidden className="shrink-0 text-subtle" />
        )}
        <span className="min-w-0 flex-1 truncate text-[12px] text-ink">
          {shownPath(conflict.path)}
        </span>
        {!expanded && !closed && combined !== null ? (
          <span
            data-testid="version-conflict-draft-marker"
            className="shrink-0 text-[12px] text-subtle"
          >
            Combined copy in progress
          </span>
        ) : null}
        <ChevronDown
          size={12}
          aria-hidden
          className={`shrink-0 text-subtle ${expanded ? "" : "-rotate-90"}`}
        />
      </button>
      {textOnly && !busy ? (
        <p
          data-testid={closed ? "version-conflict-closed" : "version-conflict-not-text"}
          role="status"
          className="mb-0 mt-2 text-[12px] leading-4 text-muted"
        >
          {closed ? "dohc no longer asks about this file." : "This file is no longer text."} Copy
          your text if you still need it.
        </p>
      ) : null}
      {expanded && textOnly ? (
        <textarea
          data-testid="version-conflict-draft-text"
          aria-label="Combined copy"
          value={combined ?? ""}
          readOnly
          rows={6}
          className="mt-2 w-full resize-y rounded-md border border-line bg-bg px-2 py-1.5 font-mono text-[11px] leading-4 text-ink dohc-focus-input"
        />
      ) : null}
      {expanded && !closed ? (
        <div className="pt-2">
          {conflict.origin === "sync" && conflict.waitingVersion ? (
            <p
              data-testid="version-conflict-waiting"
              className="mb-2 mt-0 flex items-start gap-1.5 text-[12px] leading-4 text-muted"
            >
              <Hourglass size={12} aria-hidden className="mt-0.5 shrink-0 text-subtle" />
              A newer version from another computer is waiting. It comes in after you resolve this
              conflict.
            </p>
          ) : null}
          {asksAboutNote && onOpenHistory ? (
            <div
              data-testid="version-conflict-own-text"
              className="mb-2 flex flex-wrap items-center gap-2 text-[12px] leading-4 text-muted"
            >
              {documentWords.ownTextInHistory}
              <SecondaryButton
                size="compact"
                type="button"
                data-testid="version-conflict-open-history"
                onClick={() => onOpenHistory(conflict.path)}
              >
                {documentWords.openHistory}
              </SecondaryButton>
            </div>
          ) : null}
          {isBinary ? (
            <div
              data-testid="version-conflict-binary"
              className="mb-2 rounded-md border border-line bg-panel-2 px-3 py-2 text-[12px] leading-4 text-muted"
            >
              Binary file. Choose which copy to keep.
            </div>
          ) : null}
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div className="flex min-w-0 flex-col gap-1.5">
              <ConflictSidePane
                heading={labels.currentHeading}
                path={currentPath}
                text={conflict.currentText}
                note={sideNote(conflict.currentBinary, labels.currentMissing)}
              />
              <SecondaryButton
                size="compact"
                type="button"
                data-testid="version-conflict-keep-current"
                disabled={busy}
                onClick={() => void resolve({ kind: "keep-current" })}
              >
                {labels.keepCurrent}
              </SecondaryButton>
            </div>
            <div className="flex min-w-0 flex-col gap-1.5">
              <ConflictSidePane
                heading={labels.incomingHeading}
                path={incomingPath}
                text={conflict.incomingText}
                note={sideNote(conflict.incomingBinary, labels.incomingMissing)}
              />
              <SecondaryButton
                size="compact"
                type="button"
                data-testid="version-conflict-keep-incoming"
                disabled={busy}
                onClick={() => void resolve({ kind: "keep-incoming" })}
              >
                {labels.keepIncoming}
              </SecondaryButton>
            </div>
          </div>
          {combined === null && combineSeed !== null ? (
            <button
              type="button"
              data-testid="version-conflict-combine"
              disabled={busy}
              onClick={() => startCombine(combineSeed.text, reviewId)}
              className="mt-2 h-7 cursor-pointer rounded-md px-2 text-[12px] text-subtle hover:bg-hover hover:text-ink disabled:cursor-wait disabled:opacity-50"
            >
              Combine by hand…
            </button>
          ) : !isBinary ? (
            <div className="mt-2 flex flex-col gap-1.5">
              <label className="dohc-section-label" htmlFor={`combined-${conflict.conflictId}`}>
                Combined copy
              </label>
              {combineSeed !== null ? (
                <p
                  data-testid="version-conflict-combined-source"
                  className="m-0 text-[12px] leading-4 text-subtle"
                >
                  {combineSeed.startedFrom}
                </p>
              ) : null}
              <textarea
                id={`combined-${conflict.conflictId}`}
                data-testid="version-conflict-combined-input"
                value={combined ?? ""}
                disabled={busy}
                rows={6}
                onChange={(event) => onCombinedChange(event.target.value)}
                className="w-full resize-y rounded-md border border-line bg-bg px-2 py-1.5 font-mono text-[11px] leading-4 text-ink dohc-focus-input"
              />
              {refusedBytes !== null ? (
                <p
                  data-testid="version-conflict-combined-too-large"
                  role="alert"
                  className="mb-0 text-[12px] leading-4 text-danger"
                >
                  That change makes the combined copy {refusedBytes.toLocaleString("en-US")} bytes,
                  which exceeds the {CONFLICT_COMBINED_EDIT_MAX_BYTES.toLocaleString("en-US")}-byte
                  limit for combining by hand. Add less text.
                </p>
              ) : null}
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  data-testid="version-conflict-combine-cancel"
                  disabled={busy}
                  onClick={() => setCombined(null)}
                  className="h-7 cursor-pointer rounded-md border border-line px-2 text-[12px] text-muted hover:bg-hover hover:text-ink disabled:opacity-50"
                >
                  Cancel
                </button>
                <PrimaryButton
                  size="compact"
                  type="button"
                  data-testid="version-conflict-apply-combined"
                  disabled={busy}
                  onClick={() => void resolve({ kind: "keep-combined", text: combined ?? "" })}
                >
                  Use this combined copy
                </PrimaryButton>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
      {/*
        outside the collapsible region on purpose. A resolution can be running,
        or can have failed, while the card is collapsed — nothing stops the
        user opening another conflict mid-request — and a refusal that renders
        only inside the expanded body tells them nothing at all.
      */}
      {error && !closed ? (
        <p
          data-testid="version-conflict-error"
          role="alert"
          className="mb-0 mt-2 text-[12px] leading-4 text-danger"
        >
          {error}
        </p>
      ) : null}
      {busy ? (
        <p
          data-testid="version-conflict-busy"
          role="status"
          className="mb-0 mt-2 text-[12px] leading-4 text-subtle"
        >
          Applying…
        </p>
      ) : null}
    </section>
  );
}

// The loaded window of open conflicts, one card each, one of them expanded.
// Both conflict surfaces render through this: the merge dialog and
// the standalone review dialog. The window is one or more engine pages:
// "Show more files" fetches the next page, and resolving replaces
// the window with the first page of what remains.
export function ConflictList(props: {
  workspaceId: string;
  onError?: (message: string, cause: unknown) => void;
  beginLineageOperation: () => Promise<() => void>;
  onWorkspaceStateChanged: () => void;
  conflicts: WorkspaceVersionConflict[];
  // Files with an unsent combined copy that are not in `conflicts`, and which
  // of their questions are known to be closed.
  unlistedDrafts: WorkspaceVersionConflict[];
  closedIds: readonly string[];
  onDraft: (conflictId: string, draft: WorkspaceVersionConflict | null) => void;
  hasMore: boolean;
  onLoadMore: () => Promise<void>;
  namesFor: (conflict: WorkspaceVersionConflict) => readonly [source: string, target: string];
  pair?: { sourceVersionId: string; targetVersionId: string };
  onResolved: (remaining: ResolveWorkspaceVersionConflictResult) => void;
  // Reads the window again after a refusal, because a file in it changed.
  onStale?: () => void;
  onOpenHistory?: OpenHistory;
}) {
  // `undefined` means the user has not chosen yet. `null` means the user
  // collapsed the open card, which is a state they are allowed to be in — the
  // two must not be the same value, or closing a card reopens the first one.
  const [chosen, setChosen] = useState<WorkspaceVersionConflict | null | undefined>(undefined);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const { conflicts, onLoadMore, unlistedDrafts } = props;
  const cards = [...unlistedDrafts, ...conflicts];
  const openId = openConflictId(cards, chosen);
  // The pending flag belongs to the loaded window: when the
  // window changes identity (a resolution replaced it, or a page appended),
  // any in-flight Show more belongs to the old window — clear the flag now
  // rather than when the abandoned request settles (indefinitely, if it
  // never does), and let its settle repaint nothing.
  const loadToken = useRef(0);
  useEffect(() => {
    loadToken.current += 1;
    setLoadingMore(false);
    setLoadMoreError(null);
  }, [conflicts]);
  const loadMore = useCallback(() => {
    const token = ++loadToken.current;
    setLoadingMore(true);
    setLoadMoreError(null);
    void onLoadMore()
      .catch((error) => {
        if (token !== loadToken.current) return;
        setLoadMoreError(ipcErrorMessage(error, "dohc could not load more files."));
      })
      .finally(() => {
        if (token === loadToken.current) setLoadingMore(false);
      });
  }, [onLoadMore]);

  return (
    <div className="flex flex-col gap-3">
      {cards.map((conflict) => (
        <ConflictResolver
          key={conflict.conflictId}
          workspaceId={props.workspaceId}
          onError={props.onError}
          beginLineageOperation={props.beginLineageOperation}
          onWorkspaceStateChanged={props.onWorkspaceStateChanged}
          conflict={conflict}
          names={props.namesFor(conflict)}
          pair={props.pair}
          expanded={conflict.conflictId === openId}
          closed={props.closedIds.includes(conflict.conflictId)}
          onDraft={props.onDraft}
          onToggle={() => setChosen(conflict.conflictId === openId ? null : conflict)}
          onResolved={props.onResolved}
          onStale={props.onStale}
          onOpenHistory={props.onOpenHistory}
        />
      ))}
      {props.hasMore ? (
        <div className="flex flex-col items-start gap-1">
          <SecondaryButton
            size="compact"
            type="button"
            data-testid="conflict-list-show-more"
            disabled={loadingMore}
            onClick={loadMore}
          >
            {loadingMore ? "Loading…" : "Show more files"}
          </SecondaryButton>
          {loadMoreError ? (
            <p className="m-0 text-[12px] leading-4 text-danger" role="alert">
              {loadMoreError}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/// The count sentence both conflict surfaces open with. The loaded window may
/// not be the whole listing: while a continuation is open more
/// conflicts exist past the window, so the sentence says "more than" — never
/// a number that could be under the truth.
export function conflictCountCopy(count: number, hasMore: boolean): string {
  if (hasMore) {
    return count === 1
      ? "More than one file has two copies."
      : `More than ${count} files have two copies.`;
  }
  return count === 1 ? "One file has two copies." : `${count} files have two copies.`;
}

/// Which conflict is expanded. Exported for its own tests: the three states it
/// distinguishes are not obvious from either call site.
export function openConflictId(
  conflicts: Pick<WorkspaceVersionConflict, "conflictId" | "path">[],
  chosen: Pick<WorkspaceVersionConflict, "conflictId" | "path"> | null | undefined,
): string | null {
  if (chosen === null) return null;
  // A conflict whose file changed on either side can come back under a new id.
  // A resolved one leaves the list, which hands the turn to the next file.
  const open =
    conflicts.find(({ conflictId }) => conflictId === chosen?.conflictId) ??
    conflicts.find(({ path }) => path === chosen?.path) ??
    conflicts[0];
  return open?.conflictId ?? null;
}

// Standalone review of every open conflict. Two machines editing the same file
// while apart, or a merge closed with "Finish later". Opened from notices or
// the sync status control; reuses ConflictList so choosing what stays works
// consistently.
export function ConflictReviewDialog(props: {
  workspaceId: string;
  onError?: (message: string, cause: unknown) => void;
  beginLineageOperation: () => Promise<() => void>;
  // Pass the version that is active now when this operation set it. The
  // shell needs the boundary before it can judge answers still in flight,
  // and a lookup it has to await is a window those answers slip through.
  // Omit it only when the operation did not change the active version, or
  // when it failed and nobody knows what stuck.
  onWorkspaceStateChanged: (activeVersionId?: string) => void;
  onOpenHistory?: OpenHistory;
  /** Another window is open above this one, and dims for both. */
  covered?: boolean;
  onClose: () => void;
}) {
  const { workspaceId } = props;
  const session = useWorkspaceSession();
  const [state, setState] = useState<
    | { status: "loading" }
    | { status: "error" }
    | {
        status: "ready";
        conflicts: WorkspaceVersionConflict[];
        nextAfterConflictId: string | null;
        resolvedAny: boolean;
      }
  >({ status: "loading" });
  const [versionNames, setVersionNames] = useState<Map<string, string>>(new Map());
  // Every window change (initial load, resolution, reread, append) advances this,
  // so a "Show more" or reread answer only applies to the window that asked.
  const windowGeneration = useRef(0);
  const pageWindow = useRef<number | null>(null);

  const initQuery = useWorkspaceQuery(session, {
    key: `conflict-review-init:${workspaceId}`,
    load: async () => {
      const [result, versions] = await Promise.all([
        bridge().listWorkspaceVersionConflicts({ workspaceId }),
        // Version names label merge-origin conflicts; a failure here only
        // degrades labels, never the review itself.
        bridge()
          .listWorkspaceVersions({ workspaceId })
          .catch(() => null),
      ]);
      return { result, versions };
    },
  });

  useEffect(() => {
    if (initQuery.pending) {
      setState({ status: "loading" });
      return;
    }
    if (initQuery.error !== null) {
      setState({ status: "error" });
      return;
    }
    if (!initQuery.value) return;
    const { result, versions } = initQuery.value;
    setVersionNames(
      new Map((versions?.versions ?? []).map((version) => [version.id, version.name])),
    );
    windowGeneration.current += 1;
    setState({
      status: "ready",
      conflicts: result.conflicts,
      nextAfterConflictId: result.nextAfterConflictId,
      resolvedAny: false,
    });
  }, [initQuery.pending, initQuery.error, initQuery.value]);

  const onResolved = useCallback((remaining: ResolveWorkspaceVersionConflictResult) => {
    windowGeneration.current += 1;
    setState({
      status: "ready",
      conflicts: remaining.conflicts,
      nextAfterConflictId: remaining.nextAfterConflictId,
      resolvedAny: true,
    });
  }, []);

  const moreRequestRef = useRef<{
    afterConflictId: string;
    resolve: (page: ConflictPage | null) => void;
    reject: (error: unknown) => void;
  } | null>(null);
  const moreQuery = useWorkspaceQuery(session, {
    key: `conflict-review-more:${workspaceId}`,
    manual: true,
    load: async (signal) => {
      const req = moreRequestRef.current;
      moreRequestRef.current = null;
      if (!req) return null;
      signal.addEventListener("abort", () => req.resolve(null), { once: true });
      try {
        const page = await bridge().listWorkspaceVersionConflicts({
          workspaceId,
          afterConflictId: req.afterConflictId,
        });
        if (signal.aborted) {
          req.resolve(null);
          return null;
        }
        req.resolve(page);
        return page;
      } catch (error) {
        if (!signal.aborted) req.reject(error);
        else req.resolve(null);
        throw error;
      }
    },
  });

  const loadMoreConflicts = useCallback(async () => {
    if (state.status !== "ready" || state.nextAfterConflictId === null) return;
    const generation = windowGeneration.current;
    pageWindow.current = generation;
    try {
      const afterConflictId = state.nextAfterConflictId;
      const page = await new Promise<ConflictPage | null>((resolve, reject) => {
        const req = { afterConflictId, resolve, reject };
        moreRequestRef.current?.resolve(null);
        moreRequestRef.current = req;
        void moreQuery.retry();
        if (moreRequestRef.current === req) {
          moreRequestRef.current = null;
          resolve(null);
        }
      });
      if (page === null) return;
      // A resolution replaced the window while this page was in flight; its
      // rows belong to the window that asked, not the one that remains.
      if (generation !== windowGeneration.current) return;
      windowGeneration.current += 1;
      setState((current) =>
        current.status === "ready"
          ? {
              ...current,
              conflicts: [...current.conflicts, ...page.conflicts],
              nextAfterConflictId: page.nextAfterConflictId,
            }
          : current,
      );
    } finally {
      if (pageWindow.current === generation) pageWindow.current = null;
    }
  }, [state, moreQuery.retry]);

  // A sync pass can hold a newer version behind a conflict on screen, and a
  // save changes this computer's side, so any activity reads the loaded window again. Keys
  // stay the conflict ids, so the open card and its combined copy survive.
  // A signal during the first load or a Show more, or a window that changes
  // during the reread, reads again once the window settles.
  const stateRef = useRef(state);
  stateRef.current = state;
  const rereadRequestRef = useRef<{ generation: number; targetCount: number } | null>(null);
  const rereadQuery = useWorkspaceQuery(session, {
    key: `conflict-review-reread:${workspaceId}`,
    manual: true,
    load: async (signal) => {
      const req = rereadRequestRef.current;
      rereadRequestRef.current = null;
      if (!req) return null;
      const rows: WorkspaceVersionConflict[] = [];
      let after: string | null = null;
      do {
        const page = await bridge().listWorkspaceVersionConflicts({
          workspaceId,
          ...(after === null ? {} : { afterConflictId: after }),
        });
        if (signal.aborted) return null;
        if (req.generation !== windowGeneration.current) {
          return { stale: true as const };
        }
        rows.push(...page.conflicts);
        after = page.nextAfterConflictId;
      } while (after !== null && rows.length < req.targetCount);
      return {
        stale: false as const,
        generation: req.generation,
        rows,
        nextAfterConflictId: after,
      };
    },
  });
  const refreshRef = useRef<ReturnType<typeof createActivityCoalescer> | null>(null);

  useEffect(() => {
    const answer = rereadQuery.value;
    if (!answer) return;
    if (
      answer.stale ||
      answer.generation !== windowGeneration.current ||
      pageWindow.current === windowGeneration.current
    ) {
      refreshRef.current?.schedule();
      return;
    }
    windowGeneration.current += 1;
    setState((current) =>
      current.status === "ready"
        ? {
            ...current,
            conflicts: answer.rows,
            nextAfterConflictId: answer.nextAfterConflictId,
          }
        : current,
    );
  }, [rereadQuery.value]);

  useEffect(() => {
    const refresh = createActivityCoalescer(() => {
      const shown = stateRef.current;
      if (shown.status === "loading" || pageWindow.current === windowGeneration.current) {
        refresh.schedule();
        return;
      }
      if (shown.status !== "ready") return;
      rereadRequestRef.current = {
        generation: windowGeneration.current,
        targetCount: shown.conflicts.length,
      };
      void rereadQuery.retry();
    });
    refreshRef.current = refresh;
    const unsubscribe = bridge().onWorkspaceActivity((event) => {
      if (event.workspaceId !== undefined && event.workspaceId !== workspaceId) return;
      refresh.schedule();
    });
    return () => {
      refreshRef.current = null;
      refresh.cancel();
      unsubscribe();
    };
  }, [workspaceId, rereadQuery.retry]);

  const [drafts, setDrafts] = useState<readonly WorkspaceVersionConflict[]>([]);
  const onDraft = useCallback((conflictId: string, draft: WorkspaceVersionConflict | null) => {
    setDrafts((current) => {
      const others = current.filter((held) => held.conflictId !== conflictId);
      if (draft !== null) return [...others, draft];
      return others.length === current.length ? current : others;
    });
  }, []);
  const conflicts = state.status === "ready" ? state.conflicts : [];
  const unlistedDrafts = drafts.filter(
    (draft) => !conflicts.some((conflict) => conflict.conflictId === draft.conflictId),
  );
  const hasMoreConflicts = state.status === "ready" && state.nextAfterConflictId !== null;
  // An answer or a reread can leave a file the person is writing about on a
  // later page. Read on until the list shows it, or ends without it. Once it
  // ended without it, the question is closed until a list shows it again.
  const [endedWithout, setEndedWithout] = useState<readonly string[]>([]);
  useEffect(() => {
    if (state.status !== "ready") return;
    const listed = new Set(state.conflicts.map((conflict) => conflict.conflictId));
    const ended = state.nextAfterConflictId === null;
    setEndedWithout((current) =>
      drafts
        .map((draft) => draft.conflictId)
        .filter((id) => !listed.has(id) && (ended || current.includes(id))),
    );
  }, [state, drafts]);
  const closedIds = unlistedDrafts
    .map((draft) => draft.conflictId)
    .filter((id) => !hasMoreConflicts || endedWithout.includes(id));
  const seeksDraft = closedIds.length < unlistedDrafts.length;
  useEffect(() => {
    // After a failed read the card stays open, and "Show more files" tries again.
    if (seeksDraft) void loadMoreConflicts().catch(() => {});
  }, [seeksDraft, loadMoreConflicts]);
  // A continuation with an empty window still means open conflicts exist —
  // the empty state and the close discipline must not read it as "all done".
  const anyOpen = conflicts.length > 0 || hasMoreConflicts;
  // Same close discipline as the merge dialog: while conflicts are open,
  // closing is explicit only — Escape must not discard a hand-written
  // combined copy.
  const canCloseByEscape = state.status !== "ready" || (!anyOpen && unlistedDrafts.length === 0);

  return (
    <Overlay
      scrim={!props.covered}
      onClose={() => (canCloseByEscape ? props.onClose() : undefined)}
    >
      <div
        data-testid="conflict-review-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="conflict-review-title"
        className="dohc-elevated flex max-h-[calc(100vh-120px)] w-[min(720px,calc(100vw-32px))] flex-col rounded-xl border border-line bg-panel"
      >
        <header className="border-b border-line px-6 py-4">
          <h3 id="conflict-review-title" className="m-0 text-base font-semibold text-ink">
            Decide what to keep
          </h3>
          {state.status === "ready" && conflicts.length > 0 ? (
            <p className="m-0 mt-1 text-[13px] leading-5 text-muted">
              {conflictCountCopy(conflicts.length, hasMoreConflicts)}
            </p>
          ) : null}
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto p-6">
          {state.status === "loading" ? (
            <p className="m-0 text-[13px] leading-5 text-muted" role="status">
              Looking for files with two copies…
            </p>
          ) : null}
          {state.status === "error" ? (
            <RetryRow
              testId="conflict-review-retry"
              onRetry={() => {
                void initQuery.retry();
              }}
            />
          ) : null}
          {state.status === "ready" && !anyOpen && unlistedDrafts.length === 0 ? (
            <p
              data-testid="conflict-review-empty"
              className="m-0 text-[13px] leading-5 text-muted"
              role="status"
            >
              {state.resolvedAny ? "You chose a copy for every file." : "No files have two copies."}
            </p>
          ) : null}
          {state.status === "ready" && conflicts.length + unlistedDrafts.length > 0 ? (
            <ConflictList
              workspaceId={workspaceId}
              onError={props.onError}
              beginLineageOperation={props.beginLineageOperation}
              onWorkspaceStateChanged={props.onWorkspaceStateChanged}
              conflicts={conflicts}
              unlistedDrafts={unlistedDrafts}
              closedIds={closedIds}
              onDraft={onDraft}
              hasMore={hasMoreConflicts}
              onLoadMore={loadMoreConflicts}
              namesFor={(conflict) => [
                versionNames.get(conflict.sourceVersionId) ?? "the other version",
                versionNames.get(conflict.targetVersionId) ?? "Main",
              ]}
              onResolved={onResolved}
              onStale={() => refreshRef.current?.schedule()}
              onOpenHistory={props.onOpenHistory}
            />
          ) : null}
        </div>

        <footer className="flex justify-end gap-2 border-t border-line px-6 py-4">
          <SecondaryButton data-testid="conflict-review-done" onClick={props.onClose}>
            {anyOpen ? "Finish later" : "Done"}
          </SecondaryButton>
        </footer>
      </div>
    </Overlay>
  );
}
