import { ArrowLeft, ArrowRight, ArrowUpRight, Check, RefreshCw, Undo2, X } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { bridge } from "../bridge";
import { dialogPanel, Overlay } from "../Overlay";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import {
  checkReview,
  identify,
  readOriginal,
  readSaved,
  ReviewProblem,
  scanNotes,
  type MatchedNote,
  type Ripple,
} from "./rippleNotes";
import type { Wording } from "./rippleWords";
import type { StoryFile } from "./storyFiles";
import { onScreen } from "./timeLens";
import type { Camera, CanvasContext, Placement } from "./types";
import "./rippleReview.css";

type Row = MatchedNote & { manual?: string; failure?: string };
type Choices = Pick<MatchedNote, "objectId" | "hash" | "places">;

// The lens owns the decisions, never the last scan's permission to show or edit a note.
export type ReviewMemory = {
  choices: Map<string, Choices>;
  examined?: Set<string>;
  returnTo?: { key: string; objectId: string; hash: string; at: number };
};

type Props = {
  ctx: CanvasContext;
  change: Ripple;
  targets: StoryFile[];
  camera: Camera;
  title(p: Placement): string;
  left: boolean;
  memory: ReviewMemory;
  readLine(): void;
  back(): void;
  close(): void;
};

const count = (n: number, what: string) => n + " " + what + (n === 1 ? "" : "s");
type Progress = "checking" | "saving" | null;
const fileKey = (page: StoryFile) => JSON.stringify([page.reference, page.source.path]);
const partial = ({ reason }: { reason: string }) => reason.startsWith("Partial review");
const fullySkipped = (skipped: { page: StoryFile; reason: string }[]) =>
  new Set(skipped.filter((s) => !partial(s)).map(({ page }) => fileKey(page)));

async function checkNotes(
  { ctx, change, targets: current, memory }: Props,
  includeNew: boolean,
  signal: AbortSignal,
) {
  // Returning from a line revalidates the review the person opened. Only
  // an explicit new check may pull in files placed since then.
  const { examined } = memory;
  const targets =
    examined && !includeNew ? current.filter((page) => examined.has(fileKey(page))) : current;
  const result = await scanNotes(ctx, change, targets, signal);
  const found = new Map(result.matches.map((note) => [fileKey(note.page), note]));
  const skipped = fullySkipped(result.skipped);
  const matches: Row[] = [];
  const restored: StoryFile[] = [];
  for (const page of targets) {
    const key = fileKey(page);
    const previous = memory.choices.get(key);
    const note = found.get(key);
    if (note) {
      matches.push(
        previous && previous.objectId === note.objectId && previous.hash === note.hash
          ? { ...note, places: previous.places }
          : note,
      );
    } else if (
      previous &&
      !skipped.has(key) &&
      previous.places.every((p) => p.decision === "changed")
    ) {
      // After the last replacement there's no old wording for scanNotes to
      // find. Recheck both the saved bytes and the object behind this path.
      signal.throwIfAborted();
      const { workspaceId } = ctx;
      try {
        const [saved, objectId] = await Promise.all([
          readSaved(workspaceId, page, signal),
          identify(workspaceId, page, signal),
        ]);
        signal.throwIfAborted();
        if (
          objectId === previous.objectId &&
          saved.hash === previous.hash &&
          previous.places.every((p) => saved.text.startsWith(change.wording.after, p.at))
        ) {
          matches.push({ ...saved, ...previous });
          restored.push(page);
        }
      } catch {
        signal.throwIfAborted();
        result.skipped.push({
          page,
          reason: "Partial review. Couldn’t confirm this edit for Undo. Check History.",
        });
      }
    }
  }
  if (restored.length) await checkReview(ctx, change, restored, signal);
  return { ...result, matches, examined: new Set(targets.map(fileKey)) };
}

export function RippleReview(props: Props) {
  const { ctx, change, title, left, back, close } = props;
  const [attempt, restart] = useState(0);
  const [failure, fail] = useState<string>();
  const [progress, setProgress] = useState<Progress>(null);
  const saving = progress === "saving";
  const [field, setField] = useState<HTMLDivElement | null>(null);
  const session = useWorkspaceSession();
  const { value, error } = useWorkspaceQuery(session, {
    key: String(attempt),
    load: (signal) => checkNotes(props, attempt > 0, signal),
  });
  // The notification for the save that opened this review can arrive after
  // the first correction. Confirm the source without rescanning the targets.
  // Each edit also verifies both live documents immediately before writing.
  const { retry: verifySource, error: sourceError } = useWorkspaceQuery(session, {
    key: String(attempt),
    manual: true,
    load: async (signal) => {
      await checkReview(ctx, change, [], signal);
      await readOriginal(ctx.workspaceId, change, signal);
    },
  });
  function recheck() {
    fail(undefined);
    setProgress(null);
    restart((n) => n + 1);
  }
  const sourcePath = change.source.source.path;
  useLayoutEffect(() => {
    return bridge().onWorkspaceActivity((event) => {
      if (event.workspaceId && event.workspaceId !== ctx.workspaceId) return;
      if ((event.paths ?? event.namedPaths)?.includes(sourcePath)) void verifySource();
    });
  }, [ctx.workspaceId, sourcePath, verifySource]);
  useLayoutEffect(() => {
    if (!sourceError) return;
    fail("The original note may have changed. Check notes again.");
    // Keep a submitted save mounted until it can record the outcome.
    setProgress((stage) => (stage === "saving" ? stage : null));
  }, [sourceError]);
  const { before, after } = change.wording;
  return (
    <Overlay
      onClose={saving ? undefined : back}
      scrim={false}
      panelProps={{ ...dialogPanel("Other notes"), className: "cv-time cv-ripple" }}
    >
      <div className="cv-ripple-field" ref={setField} />
      <aside className="cv-time-desk cv-glass" data-left={left ? "" : undefined}>
        <header>
          <button className="cv-icon" aria-label="Back to saves" disabled={saving} onClick={back}>
            <ArrowLeft size={17} />
          </button>
          <h2>Other notes</h2>
          <button
            className="cv-icon"
            aria-label="Check notes again"
            title="Check again and keep choices for unchanged notes"
            disabled={!!progress}
            onClick={recheck}
          >
            <RefreshCw size={15} />
          </button>
          <button className="cv-icon" aria-label="Close review" disabled={saving} onClick={close}>
            <X size={17} />
          </button>
        </header>
        {(failure && !saving) || error ? (
          <p role="alert">
            {failure ??
              (error instanceof ReviewProblem
                ? error.message
                : "Couldn’t verify the saved notes on this private canvas in Main. Check again.")}
          </p>
        ) : value ? (
          <>
            <div className="cv-ripple-change">
              <small>
                Changed in <bdi>{title(change.source)}</bdi>
              </small>
              <div>
                <del dir="auto">{before}</del>
                <ArrowRight size={17} aria-label="to" />
                <ins dir="auto">{after}</ins>
              </div>
            </div>
            <Results
              key={attempt}
              {...props}
              field={field}
              data={value}
              progress={progress}
              setProgress={setProgress}
              failReview={fail}
              recheck={recheck}
            />
          </>
        ) : (
          <p role="status">Checking saved notes on this canvas…</p>
        )}
      </aside>
    </Overlay>
  );
}

type ResultsProps = Props & {
  field: HTMLDivElement | null;
  data: Awaited<ReturnType<typeof checkNotes>>;
  progress: Progress;
  setProgress(value: Progress): void;
  failReview(message: string): void;
  recheck(): void;
};

function Results(props: ResultsProps) {
  const { ctx, change, targets, camera, title, close, field, data, progress, setProgress, memory } =
    props;
  const busy = !!progress;
  const [reviewed, setNotes] = useState(data.matches);
  const [returnTo] = useState(memory.returnTo);
  const pending = useRef<{ controller: AbortController; key: string; submitted: boolean } | null>(
    null,
  );
  const rows = useRef(new Map<string, HTMLElement>());
  const current = new Map(targets.map((page) => [fileKey(page), page]));
  useLayoutEffect(() => () => pending.current?.controller.abort(), []);
  useLayoutEffect(() => {
    const edit = pending.current;
    if (edit && !edit.submitted && !current.has(edit.key)) {
      edit.controller.abort();
      pending.current = null;
      setProgress(null);
    }
  });
  // Use current placement geometry. A new reference or path has never been
  // checked, even when the widget id happens to be the same.
  const [examined, setExamined] = useState(data.examined);
  const retained = new Set([...examined].filter((key) => current.has(key)));
  if (retained.size < examined.size) setExamined(retained);
  useLayoutEffect(() => {
    memory.examined = examined;
    memory.returnTo = undefined;
  }, [examined, memory]);
  const unchecked = targets.filter((page) => !retained.has(fileKey(page)));
  const notes = reviewed.flatMap((note) => {
    const key = fileKey(note.page);
    const page = retained.has(key) && current.get(key);
    return page ? [{ ...note, page }] : [];
  });
  const skipped = data.skipped.filter(({ page }) => retained.has(fileKey(page)));
  const checked =
    retained.size === data.examined.size
      ? data.checked
      : retained.size - fullySkipped(skipped).size;
  const places = notes.flatMap((note) => note.places);
  const left = places.filter((p) => !p.decision).length;
  const changed = places.filter((p) => p.decision === "changed").length;
  const status = busy
    ? progress === "checking"
      ? "Checking both notes…"
      : "Saving this change…"
    : !checked
      ? "No notes could be checked"
      : !places.length
        ? "No exact matches in the text checked"
        : left
          ? `${count(places.length, "place")} in ${count(notes.length, "note")} · ${left} left`
          : `${changed} changed · ${places.length - changed} kept`;
  function replace(next: Row) {
    const key = fileKey(next.page);
    const { hash, objectId, places } = next;
    if (places.some((p) => p.decision)) memory.choices.set(key, { hash, objectId, places });
    else memory.choices.delete(key);
    setNotes((all) => all.map((n) => (fileKey(n.page) === key ? next : n)));
  }
  function keep(note: Row, index?: number) {
    if (pending.current) return;
    replace({
      ...note,
      places: note.places.map((p, i) => {
        if (p.decision === "changed") return p;
        if (index === undefined) return { at: p.at, decision: "kept" };
        return index === i ? { at: p.at, decision: p.decision ? undefined : "kept" } : p;
      }),
    });
  }
  async function edit(note: Row, index: number) {
    if (pending.current) return;
    if ((note.manual || note.failure) && note.places[index]?.decision !== "changed") return;
    const controller = new AbortController();
    const request = { controller, key: fileKey(note.page), submitted: false };
    pending.current = request;
    setProgress("checking");
    try {
      const { changeOne } = await import("./rippleEdit");
      controller.signal.throwIfAborted();
      const next = await changeOne(ctx, change, data.source, note, index, controller.signal, () => {
        controller.signal.throwIfAborted();
        request.submitted = true;
        setProgress("saving");
      });
      if (!controller.signal.aborted) replace(next);
    } catch (error) {
      if (controller.signal.aborted) return;
      const message =
        error instanceof ReviewProblem ? error.message : "Couldn’t verify the edit. Check again.";
      if (error instanceof ReviewProblem && "scope" in error && error.scope === "review")
        props.failReview(message);
      else replace({ ...note, failure: message });
    } finally {
      if (pending.current === request) {
        pending.current = null;
        if (!controller.signal.aborted) setProgress(null);
      }
    }
  }
  function open(note: Row, line: number, at: number) {
    if (pending.current) return;
    const { source } = note.page;
    memory.returnTo = { key: fileKey(note.page), hash: note.hash, objectId: note.objectId, at };
    props.readLine();
    ctx.open(source, undefined, "reference", undefined, undefined, {
      path: source.path,
      line,
      nonce: Date.now(),
    });
  }
  return (
    <>
      <div className="cv-ripple-summary">
        <strong role="status">{status}</strong>
        <p>
          Checked {count(checked, "other note")} on this canvas. Exact wording in saved prose only.
          Skips links, math, crossed-out text, block quotes, code and properties.
        </p>
        {!!unchecked.length && (
          <div className="cv-ripple-unchecked">
            <details>
              <summary>{count(unchecked.length, "note")} not checked</summary>
              {unchecked.map((page) => (
                <p key={fileKey(page)}>{title(page)}</p>
              ))}
            </details>
            <button className="cv-btn" disabled={busy} onClick={props.recheck}>
              Check now
            </button>
          </div>
        )}
        {!!skipped.length && (
          <details>
            <summary>
              {count(skipped.length, "note")}{" "}
              {skipped.some(partial) ? "skipped or partly checked" : "skipped"}
            </summary>
            {skipped.map(({ page, reason }, index) => (
              <p key={index}>
                {title(page)} · {reason}
              </p>
            ))}
          </details>
        )}
      </div>
      {!!notes.length && (
        <div className="cv-ripple-list">
          {notes.map((note, n) => {
            const { page } = note;
            const bounds = onScreen(page.bounds, camera);
            const resolved = note.places.every((p) => p.decision);
            return (
              <section
                key={fileKey(page)}
                aria-label={title(page)}
                ref={(element) => {
                  if (element) rows.current.set(page.id, element);
                  else rows.current.delete(page.id);
                }}
              >
                <h3>
                  <span>{n + 1}</span>
                  <bdi>{title(page)}</bdi>
                  {note.places.length > 1 && note.places.every((p) => !p.decision) && (
                    <button className="cv-btn" disabled={busy} onClick={() => keep(note)}>
                      Leave note alone
                    </button>
                  )}
                </h3>
                {note.manual && <p className="cv-ripple-manual">{note.manual}</p>}
                {note.failure && <p role="alert">{note.failure}</p>}
                {field &&
                  createPortal(
                    <div
                      className="cv-ripple-frame"
                      data-resolved={resolved ? "" : undefined}
                      style={{
                        left: bounds.x,
                        top: bounds.y,
                        width: bounds.width,
                        height: bounds.height,
                        borderRadius: 19 * camera.zoom,
                      }}
                    >
                      <button
                        aria-label={"Show matches in " + title(page)}
                        tabIndex={-1}
                        onClick={() =>
                          rows.current.get(page.id)?.scrollIntoView({ block: "nearest" })
                        }
                      >
                        {n + 1} · {resolved ? "Reviewed" : count(note.places.length, "place")}
                      </button>
                    </div>,
                    field,
                  )}
                <Occurrences
                  note={note}
                  wording={change.wording}
                  busy={busy}
                  returnTo={returnTo}
                  edit={edit}
                  keep={keep}
                  open={open}
                />
              </section>
            );
          })}
        </div>
      )}
      <footer>
        <small>Open a line and return here. Done ends the review. Edits stay in History.</small>
        <button className="cv-btn" disabled={busy} onClick={close}>
          Done
        </button>
      </footer>
    </>
  );
}

function Occurrences({
  note,
  wording,
  busy,
  returnTo,
  edit,
  keep,
  open,
}: {
  note: Row;
  wording: Wording;
  busy: boolean;
  returnTo: ReviewMemory["returnTo"];
  edit(note: Row, index: number): Promise<void>;
  keep(note: Row, index: number): void;
  open(note: Row, line: number, at: number): void;
}) {
  const { text, places } = note;
  const [resume] = useState(() =>
    returnTo?.key === fileKey(note.page) &&
    returnTo.objectId === note.objectId &&
    returnTo.hash === note.hash
      ? places.findIndex((p) => p.at === returnTo.at)
      : -1,
  );
  const [shown, more] = useState(Math.max(5, resume + 1));
  const lineButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => lineButton.current?.focus(), []);
  return (
    <>
      {places.slice(0, shown).map(({ at, decision }, i) => {
        const changed = decision === "changed";
        const kept = decision === "kept";
        const phrase = changed ? wording.after : wording.before;
        const end = at + phrase.length;
        const prefix = text.slice(0, at).split(/\r\n?|\n/);
        const line = prefix.length;
        const previous = prefix.at(-1)!;
        const next = text.slice(end).split(/\r\n?|\n/, 1)[0]!;
        return (
          <div className="cv-ripple-hit" key={i} data-decision={decision}>
            <button
              className="cv-ripple-open"
              ref={i === resume ? lineButton : undefined}
              title="Open this line and pause the review"
              disabled={busy}
              onClick={() => open(note, line, at)}
            >
              Line {line} · Column {Array.from(previous).length + 1} <ArrowUpRight size={12} />
            </button>
            <p dir="auto">
              {previous.length > 95 ? "…" : ""}
              {previous.slice(-95)}
              <mark>{phrase}</mark>
              {next.slice(0, 95)}
              {next.length > 95 ? "…" : ""}
            </p>
            <div className="cv-ripple-actions">
              {decision && (
                <strong>
                  <Check size={14} />
                  {kept ? "Kept as written" : "Saved"}
                </strong>
              )}
              {!kept && (changed || !(note.manual || note.failure)) && (
                <button className="cv-btn" disabled={busy} onClick={() => void edit(note, i)}>
                  {changed ? (
                    <>
                      <Undo2 size={14} /> Undo
                    </>
                  ) : (
                    "Change just this"
                  )}
                </button>
              )}
              {!changed && (
                <button className="cv-btn" disabled={busy} onClick={() => keep(note, i)}>
                  {kept ? "Reconsider" : "Leave as is"}
                </button>
              )}
            </div>
          </div>
        );
      })}
      {shown < places.length && (
        <button className="cv-btn" onClick={() => more(shown + 10)}>
          Show more · {places.length - shown} remaining
        </button>
      )}
    </>
  );
}
