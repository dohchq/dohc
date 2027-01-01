import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Clock3,
  FilePlus2,
  GripVertical,
  PanelLeft,
  PanelRight,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent,
  type ReactNode,
  type WheelEvent,
} from "react";
import { createPortal } from "react-dom";
import { WORKSPACE_POLICY_PATHS } from "@dohc/security-contract/effective-policy";
import {
  WYSIWYG_MARKDOWN_THRESHOLD_BYTES,
  utf8ByteLength,
} from "../../workspaces/workspaceTextLimits";
import { bridge } from "../bridge";
import { dialogPanel, Overlay } from "../Overlay";
import { dirnameOf } from "../path";
import { useShownWorkspaceId } from "../workspace/workspaceSession";
import { canvasFolderLabel } from "./canvasPages";
import { canLinkInRoom } from "./CanvasRoom";
import { canSaveSibling, checkTakeLinks } from "./canvasTakeLinks";
import { RippleReview, type ReviewMemory } from "./RippleReview";
import { otherNotes, type Ripple } from "./rippleNotes";
import { changedWording } from "./rippleWords";
import { canPack } from "./storyFiles";
import { world } from "./stageGeometry";
import {
  compareSaves,
  onScreen,
  ownedPage,
  pageAt,
  saveKey,
  type LensPage,
  type Save,
} from "./timeLens";
import { useLensRecovery, useTimeLensHistory } from "./useTimeLens";
import type { Camera, CanvasContext, Placement, Point } from "./types";
import "./timeLens.css";

type Props = {
  ctx: CanvasContext;
  placements: readonly Placement[];
  camera: Camera;
  title(p: Placement): string;
  activeId?: string | null;
  close(): void;
};

const date = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });
const clock = new Intl.DateTimeFormat(undefined, {
  hour: "numeric",
  minute: "2-digit",
  second: "2-digit",
});
const when = (save: Save) => (save.before ? "Before " : "") + date.format(save.moment.recordedAtMs);

export function CanvasTimeLens(props: Props) {
  const { ctx } = props;
  const shown = useShownWorkspaceId();
  if (ctx.openVersion || ctx.workspaceId !== shown) return null;
  return <Lens key={JSON.stringify([shown, ctx.folder, ctx.versionEpoch])} {...props} />;
}

// An overlay over the real stage. No second editor, browser, app or canvas
// camera. The page picker also reaches covered and offscreen pages.
function Lens({ ctx, placements, camera, title, activeId, close }: Props) {
  const pages = useMemo(() => {
    const files = new Set(ctx.files.filter((f) => f.kind === "file").map((f) => f.path));
    return placements.filter(
      (p): p is LensPage =>
        p.source?.kind === "file" && files.has(p.source.path) && ownedPage(p.source.path),
    );
  }, [ctx.files, placements]);
  const [picked, pick] = useState(activeId);
  const options = useMemo(() => {
    const counts = new Map<string, number>();
    const names = pages.map(title);
    for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
    return pages.map((p, i) => {
      const name = names[i]!;
      const folder = dirnameOf(p.source.path);
      const where = canvasFolderLabel(folder, ctx.canvasTitles) ?? (folder || "Home");
      return (
        <option key={p.id} value={p.id}>
          {name}
          {counts.get(name) === 1 ? "" : " · " + where}
        </option>
      );
    });
  }, [pages, title, ctx.canvasTitles]);
  const page =
    pages.find((p) => p.id === picked) ??
    pages.reduce<LensPage | undefined>((best, p) => (!best || p.z > best.z ? p : best), undefined);
  const path = page?.source.path;
  const [field, setField] = useState<HTMLDivElement | null>(null);
  const [point, move] = useState<Point>();
  const [left, setLeft] = useState(() => {
    if (!page) return false;
    const bounds = onScreen(page.bounds, camera);
    return bounds.x + bounds.width / 2 > window.innerWidth / 2;
  });
  const [generation, refresh] = useState(0);
  const [revision, reread] = useState(0);
  const [review, setReview] = useState<{
    room: string;
    change: Ripple;
    memory: ReviewMemory;
    view: "review" | "saves" | "line";
  }>();
  const scope = JSON.stringify([ctx.channel.id, page?.id, page?.reference, path, generation]);
  const privateHere = ctx.directOpen && canLinkInRoom(ctx.channel);
  // Reading a match changes the active widget. Only the original file and
  // canvas determine whether this review is still available.
  const original =
    review &&
    privateHere &&
    review.room === ctx.channel.id &&
    pages.find(
      (p) =>
        p.reference === review.change.source.reference &&
        p.source.path === review.change.source.source.path &&
        canPack(p),
    );
  if (review && !original) setReview(undefined);
  function begin(change: Ripple) {
    const prior = review?.change;
    const same =
      prior &&
      prior.source.reference === change.source.reference &&
      prior.source.source.path === change.source.source.path &&
      saveKey(prior.save) === saveKey(change.save) &&
      prior.latest === change.latest &&
      prior.oldAt === change.oldAt &&
      prior.newAt === change.newAt &&
      prior.wording.before === change.wording.before &&
      prior.wording.after === change.wording.after;
    pick(change.source.id);
    setReview({
      room: ctx.channel.id,
      change,
      memory: same && review ? review.memory : { choices: new Map() },
      view: "review",
    });
  }
  const recovery = useLensRecovery(ctx, close, JSON.stringify([scope, revision]));
  const { workspaceId } = ctx;
  useEffect(() => {
    const api = bridge();
    function accessChanged() {
      setReview(undefined);
      refresh((n) => n + 1);
    }
    const stop = api.onWorkspaceActivity((event) => {
      if (event.workspaceId && event.workspaceId !== workspaceId) return;
      const named = event.paths ?? event.namedPaths;
      if (named?.some((p) => WORKSPACE_POLICY_PATHS.some((rule) => p.toLowerCase() === rule)))
        accessChanged();
      else if (!event.paths || (path && event.paths.includes(path))) reread((n) => n + 1);
    });
    const account = api.onCloudSessionChanged(accessChanged);
    return () => {
      stop();
      account();
    };
  }, [path, workspaceId]);

  function aim(event: PointerEvent<HTMLDivElement>) {
    if (recovery.busy || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
    const at = { x: event.clientX, y: event.clientY };
    const hit = pageAt(pages, world(camera, at));
    move(at);
    if (hit && hit.id !== page?.id) {
      pick(hit.id);
      recovery.reset();
    }
  }
  const bounds = page && onScreen(page.bounds, camera);
  const center =
    point ?? (bounds && { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 });
  const offPage = point && !pageAt(pages, world(camera, point));
  const swap = left ? "Move controls right" : "Move controls left";

  const resume = review && original && (
    <button
      className="cv-ripple-find"
      disabled={recovery.busy}
      onClick={() => {
        pick(original.id);
        setReview({ ...review, view: "review" });
      }}
    >
      <Search size={16} aria-hidden />
      Return to review
    </button>
  );
  if (review && original && review.view === "line") {
    return (
      <div className="cv-ripple-return cv-glass">
        {resume}
        <button className="cv-icon" aria-label="Close review" onClick={close}>
          <X size={16} />
        </button>
      </div>
    );
  }
  if (review && original && review.view === "review") {
    const targets = otherNotes(review.change.source, pages);
    return (
      <RippleReview
        ctx={ctx}
        change={review.change}
        memory={review.memory}
        targets={targets}
        camera={camera}
        title={title}
        left={left}
        readLine={() => setReview({ ...review, view: "line" })}
        back={() => setReview({ ...review, view: "saves" })}
        close={close}
      />
    );
  }

  return (
    <Overlay
      onClose={recovery.busy ? undefined : close}
      scrim={false}
      panelProps={{ ...dialogPanel("Time lens"), className: "cv-time" }}
    >
      <div
        className="cv-time-field"
        ref={setField}
        data-moving={point ? "" : undefined}
        aria-hidden
        onPointerDown={(event) => {
          if (!event.isPrimary || event.button !== 0 || recovery.busy) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          aim(event);
        }}
        onPointerMove={aim}
        onLostPointerCapture={() => move(undefined)}
      >
        {pages.map((p) => {
          const b = onScreen(p.bounds, camera);
          return (
            <div
              className="cv-time-frame"
              key={p.id}
              data-chosen={p === page && !offPage ? "" : undefined}
              style={{
                left: b.x,
                top: b.y,
                width: b.width,
                height: b.height,
                borderRadius: 19 * camera.zoom,
              }}
            />
          );
        })}
      </div>
      <aside className="cv-time-desk cv-glass" data-left={left ? "" : undefined}>
        <header>
          <Clock3 size={17} aria-hidden />
          <h2>Time lens</h2>
          <button
            className="cv-icon cv-time-swap"
            aria-label={swap}
            title={swap}
            onClick={() => setLeft(!left)}
          >
            {left ? <PanelRight size={16} /> : <PanelLeft size={16} />}
          </button>
          <button
            className="cv-icon"
            aria-label="Refresh saves"
            title="Refresh saves"
            disabled={recovery.busy}
            onClick={() => {
              recovery.reset();
              refresh((n) => n + 1);
            }}
          >
            <RefreshCw size={15} />
          </button>
          <button
            className="cv-icon"
            aria-label="Close time lens"
            title="Close (Esc)"
            disabled={recovery.busy}
            onClick={close}
          >
            <X size={18} />
          </button>
        </header>
        {resume}
        {!page || !center ? (
          <p role="status" className="cv-time-empty">
            Add a Markdown page from this home to see its saves. You can also make a note and come
            back after editing it.
          </p>
        ) : (
          <>
            <select
              aria-label="Page to look back through"
              value={page.id}
              disabled={recovery.busy}
              onChange={(event) => {
                pick(event.target.value);
                recovery.reset();
              }}
            >
              {options}
            </select>
            {!recovery.blocked && (
              <Timeline
                key={scope}
                revision={revision}
                ctx={ctx}
                page={page}
                name={title(page)}
                camera={camera}
                glass={{ field, center, left, offPage: !!offPage }}
                recovery={recovery}
                review={
                  privateHere && canPack(page) && otherNotes(page, pages).length ? begin : undefined
                }
              />
            )}
          </>
        )}
        {recovery.busy && <p role="status">Creating a new note…</p>}
        {recovery.failure && <p role="alert">{recovery.failure}</p>}
      </aside>
    </Overlay>
  );
}

type Glass = { field: HTMLDivElement | null; center: Point; left: boolean; offPage: boolean };
type Reading = {
  revision: number;
  ctx: CanvasContext;
  page: LensPage;
  name: string;
  camera: Camera;
  glass: Glass;
  recovery: ReturnType<typeof useLensRecovery>;
  review?: (change: Ripple) => void;
};

function Timeline(props: Reading) {
  const { page, ctx, recovery, glass } = props;
  const history = useTimeLensHistory(ctx.workspaceId, page.source.path, props.revision);
  const { points, index, save, message, older, latest, past } = history;
  const [range, select] = useState<SavedRange>();
  function choose(next: number) {
    if (next !== index) select(undefined);
    history.choose(next);
  }
  const end = points.length - 1;
  const busy = recovery.busy;
  const amount = useRef(0);
  const last = useRef(0);
  const scrubber = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    const input = scrubber.current;
    if (
      end > 0 &&
      (input?.closest(".cv-time") === document.activeElement ||
        (!range && document.activeElement === document.body))
    )
      input?.focus({ preventScroll: true });
  }, [end, range]);
  function wheel(event: WheelEvent | globalThis.WheelEvent) {
    if (event.ctrlKey || busy || end <= 0) return;
    const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
    if (event.timeStamp - last.current > 180 || Math.sign(delta) !== Math.sign(amount.current))
      amount.current = 0;
    last.current = event.timeStamp;
    amount.current += delta * (event.deltaMode === 0 ? 1 : 40);
    if (Math.abs(amount.current) < 40) return;
    choose(Math.min(end, Math.max(0, index - Math.sign(amount.current))));
    amount.current = 0;
  }
  const { field } = glass;
  useEffect(() => {
    field?.addEventListener("wheel", wheel);
    return () => field?.removeEventListener("wheel", wheel);
  });

  return (
    <>
      {save && (
        <section className="cv-time-track" aria-label="Page history" onWheel={wheel}>
          <div aria-live="polite" aria-atomic="true">
            <time>{when(save)}</time>
            <span>{index === 0 ? "Latest" : end + 1 - index + " of " + points.length}</span>
          </div>
          <div>
            <button
              className="cv-icon"
              aria-label="Earlier save"
              title="Earlier save"
              disabled={busy || index === end}
              onClick={() => choose(index + 1)}
            >
              <ChevronLeft size={17} />
            </button>
            <div
              className="cv-time-scale"
              style={
                {
                  "--step": (end ? 100 / end : 100) + "%",
                  "--elapsed": (end ? (100 * (end - index)) / end : 100) + "%",
                } as CSSProperties
              }
            >
              <input
                ref={scrubber}
                type="range"
                aria-label="Saved moment"
                min={0}
                max={end}
                step={1}
                value={end - index}
                aria-valuetext={when(save)}
                disabled={busy || !end}
                onChange={(event) => choose(end - event.target.valueAsNumber)}
              />
            </div>
            <button
              className="cv-icon"
              aria-label="Later save"
              title="Later save"
              disabled={busy || !index}
              onClick={() => choose(index - 1)}
            >
              <ChevronRight size={17} />
            </button>
          </div>
        </section>
      )}
      {older && (
        <button className="cv-btn cv-time-older" disabled={busy} onClick={older}>
          Load older saves
        </button>
      )}
      {!save || past == null || latest == null || message ? (
        <>
          <Loupe
            {...glass}
            save={save}
            index={index}
            end={Math.max(0, end)}
            text={message ? "No preview" : "Reading…"}
          />
          <p role="status" className="cv-time-empty">
            {message ?? "Reading saved text…"}
          </p>
        </>
      ) : (
        <Comparison
          key={saveKey(save)}
          {...props}
          range={range?.key === saveKey(save) ? range : undefined}
          select={select}
          save={save}
          past={past}
          latest={latest}
          index={index}
          end={end}
        />
      )}
    </>
  );
}

type SavedRange = {
  key: string;
  start: number;
  end: number;
  direction: HTMLTextAreaElement["selectionDirection"];
  whole: boolean;
};

type ComparisonProps = Reading & {
  range?: SavedRange;
  select(range?: SavedRange): void;
  save: Save;
  past: string;
  latest: string;
  index: number;
  end: number;
};

// Chromium disables caret movement and Shift+Arrow selection in readonly
// textareas. Keep its native keyboard/IME and grapheme navigation, but stop
// every edit before it lands. React also holds the exact historical value.
function keepText(input: HTMLTextAreaElement | null) {
  if (!input) return;
  const stop = (event: Event) => event.preventDefault();
  input.addEventListener("beforeinput", stop);
  return () => input.removeEventListener("beforeinput", stop);
}

function Comparison(props: ComparisonProps) {
  const { past, latest, save, index, end, glass, recovery, page, name, camera, range, select } =
    props;
  const { passages, large } = useMemo(() => compareSaves(past, latest), [past, latest]);
  // Edits to the latest page can split or merge a diff. Anchor a selection
  // to the saved page, falling back to full text when the diff no longer
  // contains it. No selected text is carried across the access recheck.
  const [initial] = useState(
    () =>
      range &&
      passages.findIndex((p) => range.start >= p.offset && range.end <= p.offset + p.past.length),
  );
  const [whole, setWhole] = useState(!!range?.whole || initial === -1);
  const [change, setChange] = useState(() =>
    initial !== undefined && initial >= 0
      ? initial
      : Math.max(
          0,
          passages.findIndex((p) => p.past.trim()),
        ),
  );
  const part = !whole && passages[change];
  const earlier = part ? part.past : past;
  const recent = part ? part.latest : latest;
  const offset = part ? part.offset : 0;
  const selection = range
    ? earlier.replace(/\r\n?/g, "\n").slice(range.start - offset, range.end - offset)
    : "";
  const input = useRef<HTMLTextAreaElement | null>(null);
  useLayoutEffect(() => {
    const field = input.current;
    if (!range || !field) return;
    const start = range.start - offset;
    const end = range.end - offset;
    if (field.selectionStart !== start || field.selectionEnd !== end)
      field.setSelectionRange(start, end, range.direction);
    if (document.activeElement === document.body) field.focus({ preventScroll: true });
  }, [range, offset]);
  const text = selection || earlier;
  const canFind = !!(
    props.review &&
    part &&
    save.moment.path === page.source.path &&
    earlier.trim() &&
    recent.trim()
  );
  // A hand-picked replacement belongs only to that exact Then selection.
  const [replacement, setReplacement] = useState<{ range: SavedRange; from: number; to: number }>();
  const picked = range && replacement?.range === range ? replacement : undefined;
  const choices = useMemo(() => {
    if (!canFind) return [];
    if (!range) return changedWording.choices(earlier, recent);
    const wording = changedWording(
      earlier,
      recent,
      { from: range.start - offset, to: range.end - offset },
      picked,
    );
    return wording ? [wording] : [];
  }, [canFind, earlier, recent, range, offset, picked]);
  const bytes = useMemo(() => utf8ByteLength(text), [text]);
  const limit = WYSIWYG_MARKDOWN_THRESHOLD_BYTES;
  const what = selection ? "selection" : part ? "passage" : "page";
  const { ctx } = props;
  const linkHint = useId();
  const savedFolder = dirnameOf(save.moment.path);
  const moving = index > 0 && bytes <= limit && savedFolder !== ctx.folder;
  const links = useMemo(() => moving && checkTakeLinks([{ text, moved: true }]), [text, moving]);
  // A renamed page may have left this folder long ago. Never recreate an
  // old folder or write to it on the strength of a historical path alone.
  const beside =
    links &&
    savedFolder === dirnameOf(page.source.path) &&
    canSaveSibling(ctx, page.source.path, canLinkInRoom(ctx.channel));
  const author =
    save.moment.personAuthorName ??
    save.moment.agentAuthorName ??
    save.moment.namedAuthor?.label ??
    save.moment.liveAuthorName ??
    save.moment.automationAuthor?.name;
  const { bounds } = page;
  function recover(at: Point = { x: bounds.x + bounds.width + 20, y: bounds.y }) {
    // The widget's title may quote today's text, which isn't what was recovered.
    const title = fileDisplayName(page.source.path);
    recovery.recover({ save, path: page.source.path, title, text, at, beside });
  }
  const pull = {
    camera,
    field: glass.field,
    text,
    disabled: recovery.busy || !text.trim(),
    label: "Recover " + what + " as note",
    describedBy: links ? linkHint : undefined,
    recover,
  };
  const hint = !end
    ? "This is the first saved text. Come back after your next edit."
    : !index
      ? "This is the latest save. Step back to recover earlier text."
      : large
        ? "Showing both pages in full. Select the text to recover."
        : past === latest
          ? "This save matches the latest text."
          : !part
            ? "Select any earlier text to recover just that part."
            : !earlier.trim()
              ? "This passage was added later. Open the full page to select earlier text."
              : "Select part of the passage or take it all.";
  return (
    <>
      <Loupe {...glass} text={text || "No earlier text"} save={save} index={index} end={end}>
        {!!index && !pull.disabled && bytes <= limit && <PullOut {...pull} fromGlass />}
      </Loupe>
      {!!index && !!passages.length && (
        <div className="cv-time-options">
          <button
            className="cv-btn"
            aria-pressed={!whole}
            onClick={() => {
              setWhole(false);
              select();
            }}
          >
            Changes
          </button>
          <button
            className="cv-btn"
            aria-pressed={whole}
            onClick={() => {
              setWhole(true);
              select();
            }}
          >
            Full page
          </button>
          {!whole && passages.length > 1 && (
            <>
              <span aria-live="polite">
                {change + 1} / {passages.length}
              </span>
              <button
                className="cv-icon"
                aria-label="Previous change"
                title="Previous change"
                disabled={!change}
                onClick={() => {
                  setChange(change - 1);
                  select();
                }}
              >
                <ChevronUp size={16} />
              </button>
              <button
                className="cv-icon"
                aria-label="Next change"
                title="Next change"
                disabled={change === passages.length - 1}
                onClick={() => {
                  setChange(change + 1);
                  select();
                }}
              >
                <ChevronDown size={16} />
              </button>
            </>
          )}
        </div>
      )}
      <div className="cv-time-pages" key={String(whole) + change}>
        {!!index && (
          <label className="cv-time-then">
            <strong>Then</strong>
            {!save.before && author && <span title={author}>{author}</span>}
            <textarea
              aria-label="Earlier text"
              aria-readonly="true"
              ref={(field) => {
                input.current = field;
                return keepText(field);
              }}
              spellCheck={false}
              value={earlier}
              placeholder="No text here yet"
              onChange={(event) => {
                event.currentTarget.value = earlier;
              }}
              onSelect={({ currentTarget: t }) =>
                select(
                  t.selectionStart === t.selectionEnd
                    ? undefined
                    : {
                        key: saveKey(save),
                        start: offset + t.selectionStart,
                        end: offset + t.selectionEnd,
                        direction: t.selectionDirection,
                        whole: !part,
                      },
                )
              }
            />
          </label>
        )}
        <label>
          <strong>Latest save</strong>
          <textarea
            aria-label="Latest saved text"
            aria-readonly="true"
            readOnly={!canFind}
            ref={canFind ? keepText : undefined}
            spellCheck={false}
            value={recent}
            placeholder={part ? "Removed since this save" : "Empty page"}
            onChange={(event) => {
              event.currentTarget.value = recent;
            }}
            onSelect={({ currentTarget: t }) => {
              if (!canFind || !range) return;
              setReplacement(
                t.selectionStart === t.selectionEnd
                  ? undefined
                  : { range, from: t.selectionStart, to: t.selectionEnd },
              );
            }}
          />
        </label>
      </div>
      {!!choices.length && part && (
        <PhrasePicker
          key={"phrase-" + String(!!range) + change}
          choices={choices}
          disabled={recovery.busy}
          find={(wording) => {
            if (canPack(page))
              props.review?.({
                source: page,
                save,
                past,
                latest,
                wording,
                oldAt: part.offset + wording.from,
                newAt: part.latestOffset + (wording.latestFrom ?? wording.from),
              });
          }}
        />
      )}
      {links ? (
        <p className="cv-time-hint" id={linkHint} role="status">
          {beside
            ? "The new note will be saved beside the original so relative links and images keep their paths."
            : "The new note will be in this canvas’s folder. Relative links and images may open different files."}
        </p>
      ) : (
        <p className="cv-time-hint">{canFind ? phraseHint(choices, !!range, !!picked) : hint}</p>
      )}
      {!!index &&
        (bytes > limit ? (
          <p role="alert">
            Select a shorter passage. The selection is {bytes.toLocaleString()} bytes. The limit for
            a new editable note is {limit.toLocaleString()} bytes.
          </p>
        ) : (
          <PullOut {...pull} />
        ))}
    </>
  );
}

type Phrase = NonNullable<ReturnType<typeof changedWording>>;

function phraseHint(choices: Phrase[], selected: boolean, paired: boolean) {
  if (selected && choices.length) {
    const { before, after } = choices[0]!;
    return (
      <>
        <bdi>{before}</bdi> → <bdi>{after}</bdi>. Select words in Latest save to adjust.
      </>
    );
  }
  if (choices.length) return "Select words in Then to adjust the phrase or recover a passage.";
  if (paired) return "Select whole words on one line in each save. Include units with numbers.";
  if (selected) return "Select the matching phrase in Latest save to search other notes.";
  return "To search other notes, select a phrase in Then and its replacement in Latest save.";
}

function PhrasePicker({
  choices,
  disabled,
  find,
}: {
  choices: Phrase[];
  disabled: boolean;
  find(wording: Phrase): void;
}) {
  const [index, choose] = useState(-1);
  const wording = choices[choices.length === 1 ? 0 : index];
  return (
    <>
      {choices.length > 1 && (
        <select
          aria-label="Change to find in other notes"
          value={index}
          disabled={disabled}
          onChange={(event) => choose(Number(event.currentTarget.value))}
        >
          <option value={-1} disabled>
            Choose a phrase to find in other notes
          </option>
          {choices.map((choice, i) => (
            <option key={choice.from} value={i}>
              {choice.before} → {choice.after}
            </option>
          ))}
        </select>
      )}
      {wording && (
        <button
          className="cv-ripple-find"
          aria-label={"Find “" + wording.before + "” in other notes"}
          disabled={disabled}
          onClick={() => find(wording)}
        >
          <Search size={16} aria-hidden />
          <span>
            Find “<bdi>{wording.before}</bdi>” in other notes
          </span>
        </button>
      )}
    </>
  );
}

function Loupe({
  field,
  center,
  left,
  offPage,
  text,
  save,
  index = 0,
  end = 0,
  children,
}: Glass & { text: string; save?: Save; index?: number; end?: number; children?: ReactNode }) {
  if (!field) return null;
  const progress = end ? (end - index) / end : 1;
  return createPortal(
    <div
      className="cv-time-loupe"
      data-left={left ? "" : undefined}
      style={{ "--x": center.x + "px", "--y": center.y + "px" } as CSSProperties}
    >
      <svg viewBox="0 0 100 100" fill="none" aria-hidden>
        <circle
          cx="50"
          cy="50"
          r="46"
          pathLength="100"
          stroke="currentColor"
          strokeWidth="0.45"
          opacity="0.32"
          strokeDasharray="75 25"
          transform="rotate(135 50 50)"
        />
        {save && !offPage && (
          <>
            <circle
              cx="50"
              cy="50"
              r="46"
              pathLength="100"
              stroke="currentColor"
              strokeWidth="0.95"
              strokeDasharray={75 * progress + " 100"}
              transform="rotate(135 50 50)"
            />
            <circle
              cx="50"
              cy="4"
              r="1.75"
              fill="currentColor"
              transform={"rotate(" + (progress * 270 - 135) + " 50 50)"}
            />
          </>
        )}
      </svg>
      <div>
        <strong>
          {!offPage &&
            save &&
            (save.before ? "Before " : "") + clock.format(save.moment.recordedAtMs)}
        </strong>
        <p dir="auto">{offPage ? "Move over a page" : text.trim().slice(0, 360)}</p>
        <small>
          {!offPage && children}
          Drag glass · Scroll for saves
        </small>
      </div>
    </div>,
    field,
  );
}

// Clicking (including Space and Enter) places beside the source. Dragging
// drops a copy in canvas coordinates. No native data transfer out of dohc.
function PullOut({
  camera,
  field,
  disabled,
  label,
  describedBy,
  text,
  recover,
  fromGlass,
}: {
  camera: Camera;
  field: HTMLDivElement | null;
  disabled: boolean;
  label: string;
  describedBy?: string;
  text: string;
  fromGlass?: boolean;
  recover(at?: Point): void;
}) {
  const origin = useRef<Point | null>(null);
  const dragged = useRef(false);
  const [ghost, show] = useState<Point>();
  function cancel() {
    origin.current = null;
    show(undefined);
  }
  function drag(event: PointerEvent<HTMLElement>) {
    const start = origin.current;
    if (!start || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
    const { clientX: x, clientY: y } = event;
    if (!dragged.current && Math.hypot(x - start.x, y - start.y) < 8) return;
    dragged.current = true;
    const over = document.elementFromPoint(x, y);
    const glass =
      fromGlass && event.currentTarget.closest(".cv-time-loupe")?.getBoundingClientRect();
    const inside =
      glass &&
      Math.hypot(x - glass.left - glass.width / 2, y - glass.top - glass.height / 2) <
        glass.width / 2;
    const at = !inside && field && over && field.contains(over) ? { x, y } : undefined;
    show(at);
    return at;
  }
  const gesture = {
    onPointerDown(event: PointerEvent<HTMLElement>) {
      if (disabled || event.button !== 0 || !event.isPrimary) return;
      event.stopPropagation();
      origin.current = { x: event.clientX, y: event.clientY };
      dragged.current = false;
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    onPointerMove: drag,
    onPointerUp(event: PointerEvent<HTMLElement>) {
      const at = drag(event);
      cancel();
      if (at) recover(world(camera, at));
    },
    onLostPointerCapture: cancel,
  };
  return (
    <>
      {fromGlass ? (
        <span className="cv-time-grip" {...gesture}>
          <GripVertical size={13} /> Drag out a note
        </span>
      ) : (
        <button
          className="cv-time-pull"
          aria-describedby={describedBy}
          disabled={disabled}
          title="Click to place beside the original or drag onto the canvas"
          {...gesture}
          onClick={(event) => {
            if (!event.detail || !dragged.current) recover();
          }}
        >
          <GripVertical size={16} aria-hidden />
          <FilePlus2 size={17} aria-hidden />
          {label}
        </button>
      )}
      {field &&
        ghost &&
        createPortal(
          <div
            className="cv-time-copy"
            style={{
              left: Math.min(ghost.x, window.innerWidth - 238),
              top: Math.min(ghost.y, window.innerHeight - 150),
            }}
          >
            <strong>
              <FilePlus2 size={14} /> Release for a new note
            </strong>
            <p dir="auto">{text.slice(0, 180)}</p>
          </div>,
          field,
        )}
    </>
  );
}
