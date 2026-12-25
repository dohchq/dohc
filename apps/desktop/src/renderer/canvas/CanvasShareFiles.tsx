import { useEffect, useId, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { sharedCollectionOf } from "@dohc/security-contract/share-selector";
import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
import { canvasFolder } from "../../canvasLayout";
import type { CanvasFile, CanvasFileStay } from "../../ipc/canvasFileMoveOperations";
import { bridge } from "../bridge";
import { ipcErrorMessage } from "../ipcError";
import { basenameOf, dirnameOf } from "../path";
import { RetryRow, SecondaryButton, SectionLabel } from "../ui/controls";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";

// Opening or closing a picker can move a button or checkbox label under a
// second click. Cancel the label's native activation too.
export function onlyFirstClick(event: MouseEvent) {
  if (event.detail > 1) {
    event.preventDefault();
    event.stopPropagation();
  }
}

/** Why main keeps a file where it is, beside the file and after a click. */
const STAYS: Record<CanvasFileStay, string> = {
  "another-persons": "Another person’s file",
  "kept-out": "Kept out of sharing",
  "part-of": "Part of a list or app",
  "other-sketch": "Another canvas’s sketch",
  "too-large": "Over 10 MB, too large to sync",
  "name-taken": "A file there has the same name",
  "was-list": "This canvas held a list, so a share would leave the file out",
  rules: "Folder rules differ there",
  "not-main": "Open Main to move it",
  changed: "Changed since you opened this",
  unsaved: "Has edits that aren’t saved yet",
  "canvas-shared": "This canvas is shared by a link",
  "people-changed": "Other people have this canvas now",
  shared: "Shared where it is",
  "shared-there": "An older share would show it",
  unchecked: "Couldn’t check who can open it",
  stopped: "Stopped",
};

export type PlacedFile = Pick<CanvasFile, "reference" | "path">;
type Answer = { stays: CanvasFileStay | null; people: string[]; comments: boolean };

const AND = new Intl.ListFormat("en", { type: "conjunction" });

/**
 * The files on a canvas that a share of it doesn't reach, each with one click that moves it into
 * the canvas's folder, and back. Each file names the people who have the canvas, as they get it.
 * Main decides, for the buttons and again as it moves the file, so nobody else does.
 */
export function CanvasShareFiles(props: {
  workspaceId: string;
  canvasId: string;
  /** Each file with a widget on the canvas. */
  files: readonly PlacedFile[];
  /** The folders of the Document Collections the owner includes, whose records come along. */
  collections: readonly string[];
  disabled: boolean;
  /** Changes when a share or link changes here, so main is asked again. */
  revision: string;
  onMoving: (moving: boolean) => void;
  /** Reads the canvas's files again. */
  onMoved: () => Promise<void>;
}) {
  const { workspaceId, canvasId, revision } = props;
  const heading = useId();
  const section = useRef<HTMLElement>(null);
  // Where each file moved here came from, by its reference.
  const [cameFrom, setCameFrom] = useState<ReadonlyMap<string, string>>(new Map());
  const [moving, setMoving] = useState<string | null>(null);
  const [last, setLast] = useState<string | null>(null);
  const [failed, setFailed] = useState<{
    reference: string;
    why?: CanvasFileStay;
    words?: string;
  } | null>(null);
  const files = props.files
    .flatMap(({ reference, path }): CanvasFile[] => {
      if (!path.startsWith(`${canvasFolder(canvasId)}/`))
        return sharedCollectionOf(props.collections, path) === null ? [{ reference, path }] : [];
      const backTo = cameFrom.get(reference);
      return backTo === undefined ? [] : [{ reference, path, backTo }];
    })
    // By where each came from, so a row keeps its place when its file moves.
    .sort((a, b) => ((a.backTo ?? a.path) < (b.backTo ?? b.path) ? -1 : 1));
  const checked = useWorkspaceQuery(useWorkspaceSession(), {
    key: JSON.stringify([canvasId, files, revision]),
    load: async () => {
      if (!files.length) return new Map<string, Answer>();
      const { stays, people } = await bridge().checkCanvasFileMoves({
        workspaceId,
        canvasId,
        files,
      });
      const answers = files.map(async ({ reference, path, backTo }, n) => {
        // What was said before a file comes to people stays with the owner.
        const arrives = stays[n] === null && people[n]!.length > 0 && backTo === undefined;
        const listed = arrives
          ? await bridge()
              .listFileComments({ workspaceId, path })
              .catch(() => null)
          : null;
        const comments =
          !!listed &&
          "comments" in listed &&
          listed.comments.some(({ messages }) => messages.length > 0);
        return [reference, { stays: stays[n]!, people: people[n]!, comments }] as const;
      });
      return new Map<string, Answer>(await Promise.all(answers));
    },
  });
  const { retry } = checked;

  // The dialog closed: a move main is still checking stops.
  const moveId = useRef<string | null>(null);
  useEffect(
    () => () => {
      if (moveId.current)
        void bridge()
          .stopCanvasFileMove({ workspaceId, moveId: moveId.current })
          .catch(() => undefined);
    },
    [workspaceId],
  );

  // Only the newest check's answer counts: none while it runs, and none once it failed.
  const settling = checked.error === null && (checked.pending || checked.value === undefined);
  const answered = settling || checked.error !== null ? undefined : checked.value;
  const stays = (file: CanvasFile) => answered?.get(file.reference)?.stays;
  const unchecked = checked.error !== null || files.some((file) => stays(file) === "unchecked");
  // The button just pressed keeps its place, and keyboard focus, while main checks the other way.
  const shown = (file: CanvasFile) =>
    stays(file) === null || moving === file.reference || (settling && last === file.reference);
  const pressed = files.find((file) => file.reference === last);
  const lost = pressed !== undefined && !shown(pressed);
  useLayoutEffect(() => {
    if (lost && document.activeElement === document.body) section.current?.focus();
  }, [lost]);

  async function move(file: CanvasFile) {
    if (moving !== null || settling) return;
    const { reference, path, backTo } = file;
    const people = answered?.get(reference)?.people ?? [];
    const id = crypto.randomUUID();
    moveId.current = id;
    setMoving(reference);
    setLast(reference);
    setFailed(null);
    props.onMoving(true);
    try {
      const result = await bridge().moveCanvasFile({
        workspaceId,
        canvasId,
        moveId: id,
        file,
        people,
      });
      if ("stays" in result) {
        setFailed({ reference, why: result.stays });
        await retry();
      } else {
        setCameFrom((now) => {
          const next = new Map(now);
          if (backTo === undefined) next.set(reference, path);
          else next.delete(reference);
          return next;
        });
        await props.onMoved();
      }
    } catch (cause) {
      setFailed({ reference, words: ipcErrorMessage(cause, "dohc could not move this file.") });
    } finally {
      moveId.current = null;
      setMoving(null);
      props.onMoving(false);
    }
  }

  if (!files.length) return null;
  const names = files.map((file) => fileDisplayName(file.backTo ?? file.path));
  const rows = files.map((file, n) => {
    const from = dirnameOf(file.backTo ?? file.path);
    // Two files of one name are told apart by their folders.
    const twin = names.some((name, other) => other !== n && name === names[n]);
    return { file, name: twin ? `${names[n]} (${from || "top of this home"})` : names[n]!, from };
  });
  const left = rows.filter(({ file }) => file.backTo === undefined);
  const answers = left.map(({ file }) => stays(file));
  // Someone has the canvas already, so this isn't only about whom the owner invites next.
  const had = [...(answered?.values() ?? [])].some(({ people }) => people.length > 0);
  return (
    <section
      ref={section}
      tabIndex={-1}
      aria-labelledby={heading}
      className="flex flex-col gap-2 outline-none"
    >
      <div className="flex flex-col gap-1">
        <SectionLabel as="h3" id={heading} className="m-0">
          Files outside this canvas
        </SectionLabel>
        {left.length ? (
          <p className="m-0 text-[12px] leading-4 text-muted">
            <span className="text-ink">
              They {had ? "don’t" : "won’t"} see{" "}
              {left.length <= 2
                ? left.map(({ name }) => name).join(" or ")
                : left.length === rows.length
                  ? `these ${left.length} files`
                  : `${left.length} of these files`}
              .
            </span>{" "}
            {answers.includes(null)
              ? "Move a file here to include it. Images and files it links to stay behind."
              : null}
          </p>
        ) : null}
      </div>
      {unchecked ? (
        <RetryRow testId="canvas-share-files-unchecked" onRetry={() => void retry()}>
          dohc couldn’t check who can open this canvas.
        </RetryRow>
      ) : null}
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {rows.map(({ file, name, from }) => {
          const { reference, path, backTo } = file;
          const back = backTo !== undefined;
          const why = stays(file);
          const { people = [], comments } = answered?.get(reference) ?? {};
          return (
            <li key={reference} className="flex flex-col gap-1" onClickCapture={onlyFirstClick}>
              <div className="flex items-center gap-2 text-[13px]">
                <span title={backTo ?? path} className="min-w-0 flex-1 truncate text-ink">
                  {name}
                </span>
                <span className="text-[12px] text-muted">
                  {back
                    ? "In this canvas now"
                    : why && why !== "unchecked"
                      ? STAYS[why]
                      : from && `In ${basenameOf(from)}`}
                </span>
                {shown(file) ? (
                  <SecondaryButton
                    size="compact"
                    disabled={props.disabled}
                    // Not disabled, which would drop keyboard focus from the button pressed.
                    aria-disabled={moving !== null || settling || undefined}
                    aria-label={back ? `Move ${name} back` : `Move ${name} here`}
                    onClick={() => void move(file)}
                  >
                    {moving === reference ? "Moving…" : back ? "Move back" : "Move here"}
                  </SecondaryButton>
                ) : null}
              </div>
              {people.length ? (
                <p className="m-0 text-[12px] leading-4 text-muted">
                  {AND.format(people)}{" "}
                  {!back ? "will see it." : people.length === 1 ? "sees it." : "see it."}
                  {comments ? " Its earlier comments stay with you." : null}
                </p>
              ) : null}
              {failed?.reference === reference ? (
                <p role="alert" className="m-0 text-[12px] leading-4 text-danger">
                  {failed.words ??
                    // The line above already says it when the newest check found that too.
                    `It didn’t move.${failed.why && !(unchecked && failed.why === "unchecked") ? ` ${STAYS[failed.why]}.` : ""}`}
                </p>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
