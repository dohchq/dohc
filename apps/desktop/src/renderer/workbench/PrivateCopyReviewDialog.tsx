import { ChevronDown, ChevronRight } from "lucide-react";
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { ReadPrivateCopyReviewResult } from "../../ipc/privateCopyReviewOperations";
import { bridge } from "../bridge";
import { ipcErrorMessage } from "../ipcError";
import { Overlay } from "../Overlay";
import { plain } from "../plainText";
import { PrimaryButton, SecondaryButton } from "../ui/controls";
import { PendingState } from "../ui/PendingState";
import { SegmentedControl } from "../ui/SegmentedControl";
import { useRequestSequence } from "../useRequestSequence";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { buildUnifiedDiffLines, computeTextDiff } from "@dohc/workspace-contracts/text-diff";
import { conflictPreview } from "./conflictPane";
import { PrivateCopyPeel } from "./PrivateCopyPeel";
import { UnifiedDiffLines } from "./unifiedDiff";

// A person decides here whether a private copy's files go into the workspace.
// No command or agent can answer, so this says exactly what a merge writes.

type Review = ReadPrivateCopyReviewResult;
type ReviewFile = Review["files"][number] & { index: number };

const DIFF_LINES = 800;
const PROBLEM_PATHS = 5;
const CHANGES = {
  added: "Added",
  edited: "Edited",
  deleted: "Deleted",
  moved: "Moved",
} as const;
const UNSHOWN = {
  binary: "dohc can’t show this kind of file.",
  large: "This file is too large to show.",
  changed:
    "This file changed after dohc was asked to merge it. Leave it out, or choose Don’t merge and ask again.",
} as const;

const counted = (count: number) => `${count} ${count === 1 ? "file" : "files"}`;
const whole = (file: Review["files"][number]) =>
  plain(file.from === undefined ? file.path : `${file.from} to ${file.path}`);

const previewModes = ["Current", "Proposed", "Changes", "Peel"] as const;
type PreviewMode = (typeof previewModes)[number];
const previewOptions = previewModes.map((value) => ({ value, label: value }));
const PreviewContext = createContext<PreviewMode>("Changes");

// Only open files follow the switch. A review can have thousands of closed rows.
function FilePreviews({ listed, children }: { listed: number; children: ReactNode }) {
  const [view, setView] = useState<PreviewMode>("Changes");
  return (
    <>
      {listed > 0 && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2">
          <span className="text-xs text-muted">
            {view === "Peel"
              ? "Drag, tap or hold Space on a page. Only Merge writes your picks."
              : listed === 1
                ? "Try Peel to compare both versions in place."
                : "Open files together or try Peel to compare in place."}
          </span>
          <SegmentedControl
            label="File preview"
            options={previewOptions}
            value={view}
            onChange={setView}
          />
        </div>
      )}
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-3">
        <PreviewContext.Provider value={view}>{children}</PreviewContext.Provider>
      </div>
    </>
  );
}

function FileSide(props: { view: "Current" | "Proposed"; path: string; text: string | null }) {
  const [windows, setWindows] = useState(1);
  const { text, view, path } = props;
  const preview = useMemo(
    () => (text === null ? null : conflictPreview(text, windows)),
    [text, windows],
  );
  if (!preview || text === "")
    return (
      <p className="m-0 px-3 py-2 text-xs leading-5 text-muted">
        {text === ""
          ? "Empty file"
          : view === "Current"
            ? "This file isn’t in the workspace."
            : "This file would be deleted."}
      </p>
    );
  return (
    <>
      <pre
        role="region"
        aria-label={`${view} ${plain(path)}`}
        tabIndex={0}
        className="m-0 max-h-[min(20vh,12rem)] overflow-auto px-3 py-2 font-mono text-xs leading-5 whitespace-pre-wrap text-ink [overflow-wrap:anywhere] [unicode-bidi:plaintext]"
      >
        {preview.text}
      </pre>
      {preview.hiddenChars > 0 && (
        <div className="flex items-center justify-between gap-2 border-t border-line px-3 py-1 text-xs text-muted">
          {preview.hiddenChars.toLocaleString("en-US")} more characters hidden
          <SecondaryButton
            size="row"
            aria-label={`Show more of ${plain(path)}`}
            onClick={() => setWindows((n) => n + 1)}
          >
            Show more
          </SecondaryButton>
        </div>
      )}
    </>
  );
}

type FileChoice = {
  workspaceId: string;
  reviewId: string;
  file: ReviewFile;
  /** The files it can only merge together with. */
  others: number;
  linked: Review["files"];
  chosen: boolean;
  disabled: boolean;
  onChoose: (merge: boolean) => void;
};

function FileChange(props: FileChoice) {
  const { workspaceId, reviewId } = props;
  const { index: file, change } = props.file;
  const view = useContext(PreviewContext);
  const { value, error } = useWorkspaceQuery(useWorkspaceSession(), {
    key: JSON.stringify([workspaceId, reviewId, file]),
    load: () => bridge().readPrivateCopyReviewFile({ workspaceId, reviewId, file }),
  });
  const lines = useMemo(
    () =>
      view === "Changes" && value?.state === "text"
        ? buildUnifiedDiffLines(
            computeTextDiff(value.before ?? undefined, value.after ?? undefined, DIFF_LINES),
          )
        : [],
    [view, value],
  );
  if (error !== null)
    return (
      <p role="alert" className="m-0 px-3 py-2 text-xs leading-5 text-danger">
        {ipcErrorMessage(error, "dohc could not read this file.")}
      </p>
    );
  if (!value) return <PendingState label="Loading this file…" className="px-3 py-2" />;
  if (value.state !== "text") {
    if (
      value.state !== "changed" &&
      ((view === "Current" && change === "added") || (view === "Proposed" && change === "deleted"))
    )
      return <FileSide view={view} path={props.file.path} text={null} />;
    const inWorkspace = change === "deleted" || (view === "Current" && change !== "added");
    return (
      <p className="m-0 px-3 py-2 text-xs leading-5 text-muted">
        {view === "Peel" && value.state === "binary"
          ? "Peel can’t compare pictures or other binary files."
          : UNSHOWN[value.state]}
        {value.state === "changed"
          ? null
          : ` Look at it in the ${inWorkspace ? "workspace" : "copy"}’s folder.`}
      </p>
    );
  }
  if (view === "Changes")
    return <UnifiedDiffLines lines={lines} testId="private-copy-review-diff" />;
  if (view === "Peel")
    return (
      <PrivateCopyPeel
        name={whole(props.file)}
        move={
          props.file.from === undefined
            ? undefined
            : { from: plain(props.file.from), to: plain(props.file.path) }
        }
        before={value.before}
        after={value.after}
        others={props.others}
        linked={props.others > 0 ? props.linked.map(whole) : []}
        chosen={props.chosen}
        disabled={props.disabled}
        onChoose={props.onChoose}
      />
    );
  return (
    <FileSide
      key={view}
      view={view}
      path={view === "Current" ? (props.file.from ?? props.file.path) : props.file.path}
      text={view === "Current" ? value.before : value.after}
    />
  );
}

function FileRow(props: FileChoice & { startOpen: boolean }) {
  const { file, others } = props;
  const [open, setOpen] = useState(props.startOpen);
  const Chevron = open ? ChevronDown : ChevronRight;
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
            onChange={(event) => props.onChoose(event.currentTarget.checked)}
            className="size-3.5 cursor-pointer accent-accent"
          />
        </label>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="dohc-focus-row flex min-h-9 min-w-0 flex-1 cursor-pointer items-center gap-2 px-3 py-2 text-left hover:bg-hover"
        >
          <Chevron size={14} aria-hidden className="shrink-0 text-muted" />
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
          <FileChange {...props} />
        </div>
      ) : null}
    </section>
  );
}

// One checkbox for several files. A dash says that only some of them merge.
function GroupCheckbox(props: {
  title: string;
  /** What each file merges together with. */
  groups: readonly number[];
  left: ReadonlySet<number>;
  disabled: boolean;
  onChoose: (groups: readonly number[], merge: boolean) => void;
}) {
  const { groups, left } = props;
  const merging = groups.filter((together) => !left.has(together)).length;
  const all = merging === groups.length;
  return (
    <label className="flex cursor-pointer items-center gap-2 pl-3 text-[12px] font-medium text-ink">
      <input
        type="checkbox"
        ref={(box) => {
          if (box) box.indeterminate = merging > 0 && !all;
        }}
        checked={all}
        disabled={props.disabled}
        onChange={() => props.onChoose(groups, !all)}
        className="size-3.5 cursor-pointer accent-accent"
      />
      {props.title}
    </label>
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
  /** Why a merge failed, when another review took this one's place meanwhile. */
  onFailed: (message: string) => void;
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
  const [problem, setProblem] = useState<{ text: string; paths?: string[] } | null>(null);
  const [answered, setAnswered] = useState(false);
  const live = useRequestSequence();

  const sections = useMemo(() => sectionsOf(review?.files ?? []), [review]);
  // What each file merges together with, the ones that aren't listed too.
  const every = useMemo(
    () => (review ? [...review.files.map(({ together }) => together), ...review.unlisted] : []),
    [review],
  );
  const sizes = useMemo(() => Map.groupBy(every, (together) => together), [every]);
  const linked = useMemo(() => Map.groupBy(review?.files ?? [], (file) => file.together), [review]);
  const total = every.length;
  const unlisted = review?.unlisted ?? [];
  const chosen = every.filter((together) => !left.has(together)).length;

  // An answer given here says why it ended. One given elsewhere just ends it.
  const over = answered || !props.waiting;
  useEffect(() => {
    if (over && settling === null && !(answered && problem !== null)) onClose();
  }, [over, answered, settling, problem, onClose]);

  const choose = (groups: readonly number[], merge: boolean) =>
    setLeft((current) => {
      const next = new Set(current);
      for (const together of groups) {
        if (merge) next.delete(together);
        else next.add(together);
      }
      return next;
    });

  const settle = async (decision: "merge" | "decline") => {
    const token = live.next();
    setSettling(decision);
    setProblem(null);
    let failed: { text: string; paths?: string[] };
    try {
      const result = await bridge().settlePrivateCopyReview({
        workspaceId,
        reviewId,
        decision,
        ...(decision === "merge" && left.size > 0 && { leaveOut: [...left] }),
      });
      if (result.ok)
        props.onMerged(
          `Merged ${counted(result.changesTotal)} from “${plain(result.name)}” into ${plain(result.workspace)}.`,
        );
      if (result.ok || decision === "decline") {
        if (live.isCurrent(token)) onClose();
        return;
      }
      failed = { text: result.reason, paths: result.paths };
      setAnswered(true);
    } catch (error) {
      failed = { text: ipcErrorMessage(error, "dohc could not record your answer.") };
    }
    if (!live.isCurrent(token)) {
      props.onFailed(`“${plain(review?.name ?? "")}”: ${plain(failed.text)}`);
      return;
    }
    setProblem(failed);
    setSettling(null);
  };

  const showFolder = () =>
    bridge()
      .showPrivateCopyFolder({ workspaceId, reviewId })
      .catch((error: unknown) =>
        setProblem({ text: ipcErrorMessage(error, "dohc could not show the copy’s folder.") }),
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

        <FilePreviews listed={review?.files.length ?? 0}>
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
                const title = records === null ? "Files" : `Records in ${plain(records)}`;
                return (
                  <div
                    key={records ?? ""}
                    role="group"
                    aria-label={title}
                    className="flex flex-col gap-2"
                  >
                    <GroupCheckbox
                      title={title}
                      groups={files.map(({ together }) => together)}
                      left={left}
                      disabled={disabled}
                      onChoose={choose}
                    />
                    {files.map((file) => (
                      <FileRow
                        key={file.index}
                        workspaceId={workspaceId}
                        reviewId={reviewId}
                        file={file}
                        others={(sizes.get(file.together)?.length ?? 1) - 1}
                        linked={linked.get(file.together) ?? []}
                        startOpen={total === 1}
                        chosen={!left.has(file.together)}
                        disabled={disabled}
                        onChoose={(merge) => choose([file.together], merge)}
                      />
                    ))}
                  </div>
                );
              })}
              {unlisted.length > 0 ? (
                <GroupCheckbox
                  title={`${counted(unlisted.length)} more, too many to list here`}
                  groups={unlisted}
                  left={left}
                  disabled={disabled}
                  onChoose={choose}
                />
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
                    {review.notMergedTotal > review.notMerged.length ? (
                      <li>and {counted(review.notMergedTotal - review.notMerged.length)} more</li>
                    ) : null}
                  </ul>
                </details>
              ) : null}
            </>
          ) : null}
        </FilePreviews>

        {problem !== null ? (
          <div
            role="alert"
            className="border-t border-line px-4 py-2 text-xs leading-5 text-danger [overflow-wrap:anywhere]"
          >
            {plain(problem.text)}
            {problem.paths?.length ? (
              <ul className="m-0 list-none pl-3">
                {problem.paths.slice(0, PROBLEM_PATHS).map((path) => (
                  <li key={path}>{plain(path)}</li>
                ))}
                {problem.paths.length > PROBLEM_PATHS ? <li>and more</li> : null}
              </ul>
            ) : null}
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
