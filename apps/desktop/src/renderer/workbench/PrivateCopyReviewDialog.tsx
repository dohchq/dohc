import { useEffect, useMemo, useState } from "react";
import type { ReadPrivateCopyReviewResult } from "../../ipc/privateCopyReviewOperations";
import { bridge } from "../bridge";
import { ipcErrorMessage } from "../ipcError";
import { Overlay } from "../Overlay";
import { PrimaryButton, SecondaryButton } from "../ui/controls";
import { PendingState } from "../ui/PendingState";
import { useRequestSequence } from "../useRequestSequence";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { UnifiedDiffLines, buildUnifiedDiffLines, computeTextDiff } from "./unifiedDiff";

// A person decides here whether a private copy's files go into the workspace.
// No command or agent can answer, so this says exactly what a merge writes.

type Review = ReadPrivateCopyReviewResult;
type ReviewFile = Review["files"][number] & { index: number };

const DIFF_LINES = 800;
const CHANGES = {
  added: "Added",
  edited: "Edited",
  deleted: "Deleted",
  moved: "Moved",
} as const;
const UNSHOWN = {
  binary: "dohc can’t show this kind of file. Look at it in the copy’s folder.",
  large: "This file is too large to show. Look at it in the copy’s folder.",
  changed:
    "This file changed after dohc was asked to merge it, so a merge will refuse. Choose Don’t merge, then ask again.",
} as const;

const counted = (count: number) => `${count} ${count === 1 ? "file" : "files"}`;
// A name can hold a mark that shows the text after it backwards.
const plain = (path: string) => path.replace(/[\p{Cc}\p{Bidi_Control}]/gu, "\uFFFD");
const whole = (file: ReviewFile) =>
  plain(file.from === undefined ? file.path : `${file.from} to ${file.path}`);

function FileChange(props: { workspaceId: string; reviewId: string; file: number }) {
  const { workspaceId, reviewId, file } = props;
  const { value, error } = useWorkspaceQuery(useWorkspaceSession(), {
    key: JSON.stringify([workspaceId, reviewId, file]),
    load: () => bridge().readPrivateCopyReviewFile({ workspaceId, reviewId, file }),
  });
  const lines = useMemo(
    () =>
      value?.state === "text"
        ? buildUnifiedDiffLines(
            computeTextDiff(value.before ?? undefined, value.after ?? undefined, DIFF_LINES),
          )
        : [],
    [value],
  );
  if (error !== null)
    return (
      <p role="alert" className="m-0 px-3 py-2 text-xs leading-5 text-danger">
        {ipcErrorMessage(error, "dohc could not read this file.")}
      </p>
    );
  if (!value) return <PendingState label="Loading this file…" className="px-3 py-2" />;
  if (value.state !== "text")
    return <p className="m-0 px-3 py-2 text-xs leading-5 text-muted">{UNSHOWN[value.state]}</p>;
  return <UnifiedDiffLines lines={lines} testId="private-copy-review-diff" />;
}

function FileRow(props: {
  workspaceId: string;
  reviewId: string;
  file: ReviewFile;
  /** The files it can only merge together with. */
  others: number;
  startOpen: boolean;
  chosen: boolean;
  disabled: boolean;
  onToggle: () => void;
}) {
  const { file, others } = props;
  const [open, setOpen] = useState(props.startOpen);
  const change = `${CHANGES[file.change]}${file.edited ? " and edited" : ""}`;
  return (
    <section
      data-testid="private-copy-review-file"
      // A review can list 2,500 files, so the browser lays out only those in view.
      className="overflow-hidden rounded-lg border border-line bg-bg [contain-intrinsic-size:auto_38px] [content-visibility:auto]"
    >
      <div className="flex min-h-9 items-center bg-panel-2">
        <label className="flex shrink-0 cursor-pointer items-center py-2 pl-3 pr-1">
          <input
            type="checkbox"
            aria-label={`Merge ${whole(file)}`}
            checked={props.chosen}
            disabled={props.disabled}
            onChange={props.onToggle}
            className="size-3.5 cursor-pointer accent-accent"
          />
        </label>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="dohc-focus-row flex min-h-9 min-w-0 flex-1 cursor-pointer items-center gap-2 px-3 py-2 text-left hover:bg-hover"
        >
          <span className="min-w-0 flex-1 text-[12px] text-ink [overflow-wrap:anywhere]">
            {whole(file)}
          </span>
          {others > 0 ? (
            <span className="shrink-0 text-[12px] text-subtle">with {counted(others)} more</span>
          ) : null}
          <span className="shrink-0 text-[12px] text-subtle">{change}</span>
        </button>
      </div>
      {open ? (
        <div className="border-t border-line">
          <FileChange workspaceId={props.workspaceId} reviewId={props.reviewId} file={file.index} />
        </div>
      ) : null}
    </section>
  );
}

// The files first, then each Document Collection's records apart from them.
function sectionsOf(files: Review["files"]): { records: string | null; files: ReviewFile[] }[] {
  const byPath = files
    .map((file, index) => ({ ...file, index }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return [...Map.groupBy(byPath, ({ records }) => records ?? null)]
    .map(([records, inSection]) => ({ records, files: inSection }))
    .sort((a, b) => Number(a.records !== null) - Number(b.records !== null));
}

export function PrivateCopyReviewDialog(props: {
  workspaceId: string;
  reviewId: string;
  /** False once it was answered in another window, or dohc stopped asking. */
  waiting: boolean;
  onMerged: (message: string) => void;
  onClose: () => void;
}) {
  const { workspaceId, reviewId, onClose } = props;
  const read = useWorkspaceQuery(useWorkspaceSession(), {
    key: JSON.stringify([workspaceId, reviewId]),
    load: () => bridge().readPrivateCopyReview({ workspaceId, reviewId }),
  });
  const review = read.value;
  // The files to leave in the copy, by what they merge together with.
  const [left, setLeft] = useState<ReadonlySet<number>>(new Set());
  const [settling, setSettling] = useState<"merge" | "decline" | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [answered, setAnswered] = useState(false);
  const live = useRequestSequence();

  const sections = useMemo(() => sectionsOf(review?.files ?? []), [review]);
  const sizes = useMemo(
    () => Map.groupBy(review?.files ?? [], ({ together }) => together),
    [review],
  );
  const total = review?.filesTotal ?? 0;
  const unlisted = total - (review?.files.length ?? 0);
  const chosen = (review?.files.filter((file) => !left.has(file.together)).length ?? 0) + unlisted;

  // An answer given here says why it ended. One given elsewhere just ends it.
  const over = answered || !props.waiting;
  useEffect(() => {
    if (over && settling === null && problem === null) onClose();
  }, [over, settling, problem, onClose]);

  const choose = (files: readonly ReviewFile[], merge: boolean) =>
    setLeft((current) => {
      const next = new Set(current);
      for (const { together } of files) {
        if (merge) next.delete(together);
        else next.add(together);
      }
      return next;
    });

  const settle = async (decision: "merge" | "decline") => {
    const token = live.next();
    setSettling(decision);
    setProblem(null);
    try {
      const result = await bridge().settlePrivateCopyReview({
        workspaceId,
        reviewId,
        decision,
        ...(decision === "merge" && left.size > 0 && { leaveOut: [...left] }),
      });
      if (!live.isCurrent(token)) return;
      if (result.ok)
        props.onMerged(
          `Merged ${counted(result.changesTotal)} from “${plain(result.name)}” into ${plain(result.workspace)}.`,
        );
      if (result.ok || decision === "decline") return onClose();
      setAnswered(true);
      setProblem(result.reason);
    } catch (error) {
      if (!live.isCurrent(token)) return;
      setProblem(ipcErrorMessage(error, "dohc could not record your answer."));
    }
    setSettling(null);
  };

  const showFolder = () =>
    bridge()
      .showPrivateCopyFolder({ workspaceId, reviewId })
      .catch((error: unknown) =>
        setProblem(ipcErrorMessage(error, "dohc could not show the copy’s folder.")),
      );

  const disabled = settling !== null || over;
  return (
    <Overlay
      onClose={settling === null ? onClose : undefined}
      panelProps={{
        role: "dialog",
        "aria-modal": true,
        "aria-labelledby": "private-copy-review-title",
        "data-testid": "private-copy-review",
      }}
    >
      <div className="dohc-elevated flex max-h-[calc(100vh-120px)] w-[min(760px,calc(100vw-32px))] flex-col rounded-xl border border-line bg-panel">
        <header className="flex items-center gap-3 border-b border-line px-4 py-3">
          <h3
            id="private-copy-review-title"
            className="m-0 min-w-0 flex-1 text-base font-semibold text-ink [overflow-wrap:anywhere]"
          >
            {review
              ? `Merge “${plain(review.name)}” into ${plain(review.workspace)}?`
              : "Merge a private copy?"}
          </h3>
          {review && !over ? (
            <SecondaryButton size="compact" onClick={() => void showFolder()}>
              Show the copy’s folder
            </SecondaryButton>
          ) : null}
        </header>

        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-3">
          {read.error !== null ? (
            <p role="alert" className="m-0 text-xs leading-5 text-danger">
              {ipcErrorMessage(read.error, "dohc could not load these changes.")}
            </p>
          ) : null}
          {!review && read.error === null ? <PendingState label="Loading these changes…" /> : null}
          {review ? (
            <>
              <p className="m-0 text-[13px] leading-5 text-muted [overflow-wrap:anywhere]">
                dohc changes only the files you leave checked, in {plain(review.workspaceFolder)}.
                You can restore each one from History afterwards.
              </p>
              {sections.map(({ records, files }) => {
                const all = files.every((file) => !left.has(file.together));
                const title = records === null ? "Files" : `Records in ${plain(records)}`;
                return (
                  <div
                    key={records ?? ""}
                    role="group"
                    aria-label={title}
                    className="flex flex-col gap-2"
                  >
                    <label className="flex cursor-pointer items-center gap-2 pl-3 text-[12px] font-medium text-ink">
                      <input
                        type="checkbox"
                        checked={all}
                        disabled={disabled}
                        onChange={() => choose(files, !all)}
                        className="size-3.5 cursor-pointer accent-accent"
                      />
                      {title}
                    </label>
                    {files.map((file) => (
                      <FileRow
                        key={file.index}
                        workspaceId={workspaceId}
                        reviewId={reviewId}
                        file={file}
                        others={(sizes.get(file.together)?.length ?? 1) - 1}
                        startOpen={total === 1}
                        chosen={!left.has(file.together)}
                        disabled={disabled}
                        onToggle={() => choose([file], left.has(file.together))}
                      />
                    ))}
                  </div>
                );
              })}
              {unlisted > 0 ? (
                <p className="m-0 text-[13px] leading-5 text-warning">
                  {counted(unlisted)} more {unlisted === 1 ? "merges" : "merge"} too, but{" "}
                  {unlisted === 1 ? "isn’t" : "aren’t"} listed here.
                </p>
              ) : null}
              {review.notMergedTotal > 0 ? (
                <details className="text-[12px] text-muted">
                  <summary className="cursor-pointer">
                    {counted(review.notMergedTotal)} can’t merge and{" "}
                    {review.notMergedTotal === 1 ? "stays" : "stay"} in the copy
                  </summary>
                  <ul className="m-0 mt-1 list-none pl-3">
                    {review.notMerged.map((path) => (
                      <li key={path} className="[overflow-wrap:anywhere]">
                        {plain(path)}
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}
            </>
          ) : null}
          {problem !== null ? (
            <p role="alert" className="m-0 text-xs leading-5 text-danger">
              {problem}
            </p>
          ) : null}
        </div>

        <footer className="flex justify-end gap-2 border-t border-line px-4 py-3">
          {over && settling === null ? (
            <SecondaryButton onClick={onClose}>Close</SecondaryButton>
          ) : (
            <>
              <SecondaryButton disabled={disabled} onClick={onClose} className="mr-auto">
                Finish later
              </SecondaryButton>
              <SecondaryButton disabled={disabled} onClick={() => void settle("decline")}>
                Don’t merge
              </SecondaryButton>
              <PrimaryButton
                disabled={disabled || !review || chosen === 0}
                onClick={() => void settle("merge")}
              >
                {settling === "merge"
                  ? "Merging…"
                  : !review
                    ? "Merge"
                    : chosen === total
                      ? `Merge ${counted(total)}`
                      : `Merge ${chosen} of ${counted(total)}`}
              </PrimaryButton>
            </>
          )}
        </footer>
      </div>
    </Overlay>
  );
}
