import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
import {
  ArrowDown,
  ArrowUp,
  Check,
  CodeXml,
  Columns2,
  CopyPlus,
  Eye,
  Link2,
  Plus,
  X,
} from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { isUnanswered } from "../../ipc/errorWords";
import {
  WORKSPACE_TEXT_EDITOR_MAX_BYTES,
  utf8ByteLength,
} from "../../workspaces/workspaceTextLimits";
import { ipcErrorMessage } from "../ipcError";
import { dialogPanel, Overlay } from "../Overlay";
import { dirnameOf } from "../path";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { canTakeNotes, type TakeNote } from "./canvasTakesModel";
import { inCanvasOrder } from "./canvasPlayModel";
import { compareNotes, composeNote, type PickSide } from "./canvasTakeDiff";
import { compareProse, Marked, readProse } from "./CanvasTakeProse";
import { canSaveSibling, linkedSources, type LinkSources } from "./canvasTakeLinks";
import {
  NoteUnavailable,
  readTakeNotes,
  saveTake,
  sections,
  takePaths,
  type Snapshot,
} from "./canvasTakeNotes";
import { holdTypeAhead } from "./typeAhead";
import type { CanvasContext, Placement } from "./types";
import "./canvasTakes.css";

type Props = {
  ctx: CanvasContext;
  selected: readonly Placement[];
  close(): void;
};

export function CanvasTakes({ ctx, selected, close }: Props) {
  if (ctx.openVersion || !canTakeNotes(selected)) return null;
  // A and B are in canvas order, independent of the order of selection.
  const notes = inCanvasOrder(selected);
  const key = JSON.stringify([
    ctx.workspaceId,
    ctx.folder,
    ctx.channel.id,
    ctx.versionEpoch,
    ...notes.map(({ id, reference, source }) => [id, reference, source.path]),
  ]);
  return <TakeSession key={key} ctx={ctx} notes={notes} close={close} />;
}

function TakeSession({ ctx, notes, close }: Pick<Props, "ctx" | "close"> & { notes: TakeNote[] }) {
  const read = useWorkspaceQuery(useWorkspaceSession(), {
    key: ctx.folder,
    load: (signal) => readTakeNotes(ctx, notes, signal),
  });
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState<string>();
  const [slow, setSlow] = useState(false);
  const copying = notes.length === 1;
  const write = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => write.current?.abort(), []);
  useEffect(() => {
    if (!copying) return;
    const timer = setTimeout(() => setSlow(true), 350);
    return () => clearTimeout(timer);
  }, [copying]);

  async function create(text: string, destination = ctx.folder) {
    if (write.current || !read.value) return;
    write.current = new AbortController();
    const { signal } = write.current;
    setSaving(true);
    setFailed(undefined);
    let path: string;
    try {
      path = await saveTake(ctx, read.value.snapshots, text, signal, destination);
    } catch (error) {
      if (signal.aborted) return;
      ctx.refresh();
      setSaving(false);
      if (isUnanswered(error)) {
        setFailed("Couldn’t confirm the save. Check Files for the new note before trying again.");
      } else {
        write.current = null;
        setFailed(ipcErrorMessage(error, "Couldn’t create the note. Try again."));
      }
      return;
    }
    if (signal.aborted) return;
    // The stage finds the nearest free space around this corner. It never
    // moves the old widgets, even if another note arrived while we saved.
    const { x, y, width } = notes[0]!.bounds;
    const at = copying
      ? { x: x + width + 20, y }
      : { x, y: Math.max(...notes.map(({ bounds }) => bounds.y + bounds.height)) + 20 };
    ctx.refresh();
    close();
    const hold = holdTypeAhead({ workspaceId: ctx.workspaceId, versionId: "main", path }, !text);
    ctx.open({ kind: "file", path }, at, "edit", hold);
    const name = fileDisplayName(path);
    ctx.notice(
      copying
        ? "“" + name + "” is a separate note. Shift-click both titles to compare."
        : "Created “" + name + "”. Both originals are unchanged.",
    );
  }

  const snapshots = read.value?.snapshots;
  const copyLinks = useMemo(
    () => (copying && snapshots ? linkedSources(snapshots) : null),
    [copying, snapshots],
  );
  const automatic = copying && ctx.directOpen && read.value?.direct && !copyLinks?.notes.length;
  useEffect(() => {
    if (automatic && snapshots) void create(snapshots[0]!.text);
  }, [automatic, snapshots]);

  const busy = saving || !!(failed && write.current);
  const privateLocal = !!(ctx.directOpen && read.value?.direct);
  const access = privateLocal
    ? null
    : "Anyone with access to this canvas folder can read the new note.";
  const location = useSaveFolder(ctx, copyLinks, privateLocal, busy, "copy");
  const title = copying ? "Try another version" : "Compare notes";
  if (copying && ctx.directOpen && !slow && !read.error && !failed && (!snapshots || automatic))
    return (
      <span className="sr-only" role="status">
        Reading the latest edits…
      </span>
    );

  const closeButton = (
    <button className="cv-icon" aria-label="Close" disabled={saving} onClick={close}>
      <X size={17} />
    </button>
  );
  const problem = failed && (
    <div className="cv-take-problem" role="alert">
      {failed}
    </div>
  );
  return (
    <Overlay
      onClose={saving ? undefined : close}
      panelProps={{
        ...dialogPanel(title),
        className: "cv-panel cv-takes" + (!copying && snapshots ? " cv-takes-wide" : ""),
      }}
    >
      {!copying && snapshots ? (
        <Compare
          snapshots={snapshots}
          ctx={ctx}
          closeButton={closeButton}
          problem={problem}
          access={access}
          create={create}
          saving={saving}
          busy={busy}
        />
      ) : (
        <>
          <header>
            <h2>{title}</h2>
            {closeButton}
          </header>
          {read.error ? (
            <>
              <p role="alert">
                {read.error instanceof NoteUnavailable
                  ? read.error.message
                  : ipcErrorMessage(read.error, "Couldn’t read the latest edits. Try again.")}
              </p>
              <footer>
                <button className="cv-btn" onClick={close}>
                  Cancel
                </button>
                <button className="cv-primary" onClick={read.retry}>
                  Try again
                </button>
              </footer>
            </>
          ) : snapshots && (!automatic || failed) ? (
            <>
              <p>
                Make a separate, editable copy of <bdi>{snapshots[0]!.title}</bdi> on{" "}
                <bdi>{ctx.title}</bdi>. {access}
              </p>
              {location.notice}
              {problem}
              <footer>
                <button className="cv-btn" disabled={saving} onClick={close}>
                  Cancel
                </button>
                <button
                  className="cv-primary"
                  aria-describedby={location.notice ? "cv-take-links" : undefined}
                  disabled={busy}
                  onClick={() => create(snapshots[0]!.text, location.folder)}
                >
                  <CopyPlus size={15} /> {saving ? "Creating…" : "Create copy"}
                </button>
              </footer>
            </>
          ) : (
            <p role="status">
              {saving ? "Creating a separate note…" : "Reading the latest edits…"}
            </p>
          )}
        </>
      )}
    </Overlay>
  );
}

// A path shared by both drafts belongs to either folder. Keep the person's
// choice when they switch a paragraph that has nothing to do with that path.
function useSaveFolder(
  ctx: CanvasContext,
  linked: LinkSources<Snapshot> | null,
  privateLocal: boolean,
  busy: boolean,
  mode: "copy" | "mix",
) {
  const [chosen, setChosen] = useState<string>();
  const from = linked?.notes.find((note) => note.moved);
  if (!linked || !from) return { folder: ctx.folder, notice: null };
  const original = dirnameOf(from.path);
  const same = linked.notes.every((note) => dirnameOf(note.path) === original);
  const ambiguous = !same && linked.commonOnly;
  const options = (same ? [from] : ambiguous ? linked.notes : []).filter(
    (note) => note.moved && canSaveSibling(ctx, note.path, privateLocal),
  );
  const preferred = chosen ?? (mode === "copy" ? original : ctx.folder);
  const index = options.findIndex((note) => dirnameOf(note.path) === preferred);
  const beside = index >= 0;
  const notice = (
    <div className="cv-take-links" data-beside={beside && !ambiguous}>
      <Link2 size={16} aria-hidden />
      <div>
        {options.length > 0 && (
          <label>
            Save in
            <select
              disabled={busy}
              value={index === 0 ? "original" : index === 1 ? "other" : "canvas"}
              onChange={(event) => {
                const picked = options[event.target.selectedIndex];
                setChosen(picked ? dirnameOf(picked.path) : ctx.folder);
              }}
            >
              {options.map((note, i) => (
                <option key={note.path} value={i === 0 ? "original" : "other"}>
                  {note.folder} · {options.length === 1 ? "Original folder" : "Note " + sides[i]}
                </option>
              ))}
              <option value="canvas">{ctx.title} · Canvas folder</option>
            </select>
          </label>
        )}
        <div id="cv-take-links" role="status">
          {ambiguous ? (
            "Both notes use the same relative paths. The save folder determines which files open."
          ) : beside ? (
            "Relative links and images will use the same folder as the original."
          ) : (
            <>
              Relative links and images from{" "}
              {same ? <bdi title={from.folder}>{from.folder}</bdi> : "different folders"} keep their
              paths and may need updating in the new note.
            </>
          )}
        </div>
      </div>
    </div>
  );
  return { folder: beside ? preferred : ctx.folder, notice };
}

function endings(text: string) {
  const kind = text.includes("\r\n") ? "CRLF" : text.includes("\r") ? "CR" : "LF";
  return /[\r\n]$/.test(text) ? kind + " · Final line break" : kind + " · No final line break";
}

const sides = ["A", "B"] as const;

function Compare({
  snapshots,
  ctx,
  access,
  closeButton,
  problem,
  busy,
  saving,
  create,
}: {
  snapshots: Snapshot[];
  ctx: CanvasContext;
  access: string | null;
  closeButton: ReactNode;
  problem: ReactNode;
  busy: boolean;
  saving: boolean;
  create(text: string, destination: string): void;
}) {
  const { parts, changes } = useMemo(
    () => compareNotes(sections(snapshots[0]!), sections(snapshots[1]!)),
    [snapshots],
  );
  const [choices, setChoices] = useState<PickSide[]>(() => Array(changes).fill("A"));
  const [at, setAt] = useState(0);
  const [preview, setPreview] = useState(false);
  const [source, setSource] = useState(false);
  const prose = useMemo(() => compareProse(parts), [parts]);
  const revisit = useRef<"A" | "B" | undefined>(undefined);
  const list = useRef<HTMLDivElement>(null);
  const mix = useMemo(() => composeNote(parts, choices), [parts, choices]);
  const { text, pieces } = mix;
  const previewProse = useMemo(() => (preview ? readProse(pieces) : null), [preview, pieces]);
  const hasProse = (previewProse ?? prose).size > 0;
  const linked = useMemo(
    () => (changes > 0 ? linkedSources(snapshots, mix) : null),
    [changes, snapshots, mix],
  );
  const location = useSaveFolder(ctx, linked, access === null, busy, "mix");
  const name = useMemo(
    () => fileDisplayName(takePaths(ctx, snapshots, location.folder).next()),
    [ctx, snapshots, location.folder],
  );
  const bytes = useMemo(() => utf8ByteLength(text), [text]);
  const tooBig = bytes > WORKSPACE_TEXT_EDITOR_MAX_BYTES;
  const canCombine = parts.some(
    (part) => part.change !== null && part.kind === "text" && part.A.text && part.B.text,
  );

  function jump(index: number, side?: PickSide) {
    const row = list.current?.querySelector<HTMLElement>('[data-change="' + index + '"]');
    if (!row) return;
    setAt(index);
    row.scrollIntoView?.({
      block: row.clientHeight > list.current!.clientHeight ? "start" : "center",
    });
    if (side) {
      const button = row.querySelector<HTMLButtonElement>('[data-side="' + side + '"]');
      (button ?? row.querySelector("button"))?.focus({ preventScroll: true });
    }
  }

  useLayoutEffect(() => {
    if (preview) return;
    jump(at, revisit.current);
    revisit.current = undefined;
  }, [preview, source]);

  function choose(index: number, side: PickSide) {
    setAt(index);
    setChoices((before) => before.with(index, side));
  }

  function navigate(event: KeyboardEvent, index: number) {
    if (event.shiftKey || event.metaKey || event.altKey || event.ctrlKey) return;
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      jump(
        index + (event.key === "ArrowDown" ? 1 : -1),
        (event.target as HTMLElement).dataset.side as PickSide,
      );
    } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      const side = event.key === "ArrowLeft" ? "A" : "B";
      choose(index, side);
      jump(index, side);
    } else return;
    event.preventDefault();
  }

  return (
    <>
      <header>
        <Columns2 size={18} aria-hidden />
        <h2>Compare notes</h2>
        {hasProse && (
          <button
            className="cv-btn cv-take-source"
            aria-label="Show Markdown source"
            title="Show Markdown source"
            aria-pressed={source}
            onClick={() => setSource(!source)}
          >
            <CodeXml size={15} /> <span>Source</span>
          </button>
        )}
        {changes > 0 && !preview && (
          <div className="cv-take-nav" role="group" aria-label="Changes">
            <span aria-live="polite">
              <span className="max-sm:sr-only">Change </span>
              {at + 1} of {changes}
            </span>
            <button
              className="cv-icon"
              aria-label="Previous change"
              title="Previous change"
              disabled={!at}
              onClick={() => jump(at - 1)}
            >
              <ArrowUp size={16} />
            </button>
            <button
              className="cv-icon"
              aria-label="Next change"
              title="Next change"
              disabled={at + 1 === changes}
              onClick={() => jump(at + 1)}
            >
              <ArrowDown size={16} />
            </button>
          </div>
        )}
        {closeButton}
      </header>
      <div className="cv-take-stage" data-prose={hasProse && !source}>
        {preview ? (
          <div className="cv-take-preview" role="region" aria-label="New note preview" tabIndex={0}>
            <h3>{name}</h3>
            <div>
              {pieces.map((piece, index) => {
                const { text, origin } = piece;
                const content = source ? text : (previewProse?.get(piece)?.content ?? text);
                return origin ? (
                  <span className="cv-take-origin" key={index} data-side={origin.side}>
                    <button
                      data-side={origin.side}
                      aria-label={"Revisit change " + (origin.change + 1) + " from " + origin.side}
                      title={
                        "From " +
                        snapshots[origin.side === "A" ? 0 : 1]!.label +
                        " · Revisit this change"
                      }
                      onClick={() => {
                        revisit.current = origin.side;
                        setAt(origin.change);
                        setPreview(false);
                      }}
                    />
                    {content}
                  </span>
                ) : (
                  <span key={index}>{content}</span>
                );
              })}
              {!text && <em className="cv-take-empty">Empty note</em>}
            </div>
          </div>
        ) : (
          <>
            <div className="cv-take-columns">
              {sides.map((side, index) => (
                <div key={side} data-side={side}>
                  <b>{side}</b>
                  <h3
                    id={"cv-take-heading-" + side}
                    aria-label={snapshots[index]!.label}
                    title={snapshots[index]!.label}
                  >
                    <bdi>{snapshots[index]!.title}</bdi>
                    {snapshots[index]!.detail && (
                      <small dir="auto">{snapshots[index]!.detail}</small>
                    )}
                  </h3>
                  {!!changes && (
                    <button
                      className="cv-btn"
                      disabled={busy}
                      aria-pressed={choices.every((choice) => choice === side)}
                      aria-label={"Use all " + side}
                      aria-describedby={"cv-take-heading-" + side}
                      title={"Use " + side + " for every change"}
                      onClick={() => setChoices(choices.map(() => side))}
                    >
                      Use all
                    </button>
                  )}
                </div>
              ))}
            </div>
            <div
              className="cv-take-pages"
              ref={list}
              role="region"
              aria-label="Note passages"
              aria-description="On a change, use left and right to pick a side, up and down to move between changes."
              tabIndex={0}
            >
              {parts.map((part, index) => {
                const n = part.change;
                if (n === null)
                  return (
                    <div className="cv-take-common" key={index}>
                      <div dir="auto">
                        {source ? part.A.text : (prose.get(part.A)?.content ?? part.A.text)}
                      </div>
                      <div aria-hidden dir="auto">
                        {source ? part.B.text : (prose.get(part.B)?.content ?? part.B.text)}
                      </div>
                    </div>
                  );
                const both = choices[n] === "both";
                const label = "change " + (n + 1);
                return (
                  <div
                    className="cv-take-change"
                    key={index}
                    role="group"
                    aria-label={"Change " + (n + 1)}
                    data-change={n}
                    onFocus={() => setAt(n)}
                    onKeyDown={(event) => navigate(event, n)}
                  >
                    {sides.map((side) => (
                      <button
                        key={side}
                        aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown"
                        disabled={busy}
                        aria-label={"Use " + side + " for " + label}
                        aria-describedby={"cv-take-" + side + n}
                        aria-pressed={choices[n] === side}
                        data-kept={choices[n] === side || both}
                        data-side={side}
                        onClick={() => choose(n, side)}
                      >
                        <span className="cv-take-tick" aria-hidden>
                          {(choices[n] === side || both) && <Check size={13} />}
                        </span>
                        <span id={"cv-take-" + side + n} dir="auto">
                          {part.kind === "endings" && <small>{endings(part[side].text)}</small>}
                          {part.kind === "properties" && <small>Properties</small>}
                          {(!source && prose.get(part[side])?.content) || (
                            <Marked {...part[side]} />
                          )}
                        </span>
                      </button>
                    ))}
                    {part.kind === "text" && part.A.text && part.B.text && (
                      <button
                        className="cv-take-both"
                        data-side="both"
                        disabled={busy}
                        aria-label={"Keep both for " + label}
                        title="Keep both, A then B"
                        aria-pressed={both}
                        onClick={() => choose(n, "both")}
                      >
                        <Plus size={15} />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </>
        )}
      </div>
      {location.notice}
      {problem}
      {tooBig && (
        <div className="cv-take-problem" role="alert">
          The new note is {bytes.toLocaleString()} bytes. Choose less text to fit the{" "}
          {WORKSPACE_TEXT_EDITOR_MAX_BYTES.toLocaleString()} byte limit.
        </div>
      )}
      <footer>
        <div>
          <strong title={changes ? name : undefined}>{changes ? name : "Same text"}</strong>
          <span>
            {!changes
              ? "Edit either note on the canvas, then compare again."
              : preview
                ? pieces.some(({ origin }) => origin)
                  ? "Choose a letter to revisit a passage. Both originals stay unchanged."
                  : "Both originals stay unchanged."
                : "Pick a side for each change." + (canCombine ? " + keeps both." : "")}
            {changes && access ? " " + access : null}
          </span>
        </div>
        {changes > 0 && (
          <>
            <button className="cv-btn" onClick={() => setPreview(!preview)} aria-pressed={preview}>
              {preview ? <Columns2 size={15} /> : <Eye size={15} />}
              {preview ? "Compare" : "Preview"}
            </button>
            <button
              className="cv-primary"
              aria-describedby={location.notice ? "cv-take-links" : undefined}
              disabled={busy || tooBig}
              onClick={() => create(text, location.folder)}
            >
              <CopyPlus size={16} />
              {saving ? "Creating…" : "Create new note"}
            </button>
          </>
        )}
      </footer>
    </>
  );
}
