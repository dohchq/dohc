import { AppWindow, FilePlus2, Link2, Table2, X } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { appKey } from "../../canvasPlacement";
import { dialogPanel, Overlay } from "../Overlay";
import { basenameOf, dirnameOf } from "../path";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import {
  choiceFor,
  nextTitle,
  prepareRound,
  readRound,
  stillCurrent,
  type Choice,
  type Round,
  type RoundItem,
  type RoundSource,
} from "./nextRound";
import { sourceName } from "./canvasReport";
import { NoteUnavailable } from "./canvasTakeNotes";
import { fileDetails } from "./fileScope";
import { enclosingBounds } from "./stageGeometry";
import "./canvasNextRound.css";

type Props = RoundSource & {
  names: Readonly<Record<string, string>>;
  create(round: Round): Promise<void>;
  close(): void;
};

function Footprint({ items, choices }: { items: RoundItem[]; choices: Map<string, Choice> }) {
  const { x, y, width, height } = enclosingBounds(
    items.flatMap((item) => item.cards.map((card) => card.bounds)),
  );
  return (
    <svg aria-hidden viewBox={`${x} ${y} ${width} ${height}`} className="cv-round-map">
      {items.map((item) => (
        <g key={item.key} data-choice={choiceFor(item, choices)}>
          {item.cards.map((card) => (
            <rect key={card.id} {...card.bounds} rx={26} />
          ))}
        </g>
      ))}
    </svg>
  );
}

export function CanvasNextRound(props: Props) {
  const { ctx, layout, names, create, close } = props;
  const session = useWorkspaceSession();
  const [title, setTitle] = useState(() => nextTitle(ctx));
  const [choices, setChoices] = useState(new Map<string, Choice>());
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState("");
  const attempt = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => attempt.current?.abort(), [session]);
  const key = JSON.stringify([
    layout.id,
    ctx.channel.id,
    props.visibility,
    [...props.deletedFolders],
    layout.cards.map((c) => [
      c.id,
      c.reference,
      c.bounds,
      c.z,
      c.sticky,
      "view" in c ? c.view : null,
    ]),
  ]);
  // Retiring a manual query can leave its last successful value readable
  // by an older submit handler. Accept only the very same preview session.
  const revision = useRef(0);
  useLayoutEffect(() => {
    revision.current++;
  }, [key]);
  const preview = useWorkspaceQuery(session, {
    key,
    load: (signal) => readRound(props, signal),
  });
  const check = useWorkspaceQuery(session, {
    key,
    manual: true,
    load: (signal) => readRound(props, signal, choices),
  });
  const items = preview.value ?? [];
  const browsers = layout.cards.filter((card) => card.reference === "browser").length;
  const unavailable =
    layout.cards.filter((card) => card.reference !== "room").length -
    browsers -
    items.reduce((n, item) => n + item.cards.length, 0);
  const details = fileDetails(
    items.map(({ source }) => source.path),
    ctx.canvasTitles,
  );
  const ready =
    !saving &&
    !preview.pending &&
    !preview.error &&
    items.some((item) => choiceFor(item, choices) !== "omit") &&
    items.every((item) => {
      const choice = choiceFor(item, choices);
      return (choice !== "carry" && choice !== "repeat") || (item.note && "carry" in item.note);
    });

  async function submit() {
    if (attempt.current || !ready || !title.trim()) return;
    attempt.current = new AbortController();
    const { signal } = attempt.current;
    setSaving(true);
    setFailure("");
    let destination: string | undefined;
    try {
      // A task may have been checked off in another window. Never silently
      // replace what the person saw, or copy after the Room became shared.
      const started = revision.current;
      await check.retry();
      if (signal.aborted) return;
      if (check.error) throw check.error;
      if (
        started !== revision.current ||
        !check.value ||
        !stillCurrent(items, check.value, choices)
      )
        throw new NoteUnavailable("The source changed. Refresh the preview before creating.");
      await create({
        title: title.trim(),
        prepare: (folder, checkpoint) => {
          destination = folder;
          return prepareRound(ctx.workspaceId, folder, layout, items, choices, signal, checkpoint);
        },
      });
      if (!signal.aborted) close();
    } catch (error) {
      if (signal.aborted) return;
      attempt.current = null;
      setSaving(false);
      if (destination) ctx.refresh();
      setFailure(
        destination
          ? `Couldn’t finish the new notes. Check “${destination}” in Files before trying again.`
          : error instanceof NoteUnavailable
            ? error.message
            : "Couldn’t start the canvas. Refresh the preview and try again.",
      );
    }
  }

  return (
    <Overlay
      onClose={saving ? undefined : close}
      panelProps={{ ...dialogPanel("Next round"), className: "cv-panel cv-next-round" }}
    >
      <header>
        <h2>Next round</h2>
        <button className="cv-icon" aria-label="Close" disabled={saving} onClick={close}>
          <X size={17} />
        </button>
      </header>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className="cv-round-title">
          <label className="cv-form">
            Canvas name
            <input
              autoFocus
              required
              maxLength={64}
              value={title}
              disabled={saving}
              onFocus={(event) => event.currentTarget.select()}
              onChange={(event) => setTitle(event.currentTarget.value)}
            />
          </label>
          {items.length > 0 && <Footprint items={items} choices={choices} />}
        </div>
        <p>New notes are separate. Linked widgets edit the originals. The Room starts empty.</p>
        {preview.value &&
          !preview.pending &&
          !preview.error &&
          (browsers > 0 || unavailable > 0) && (
            <p role="status">
              {browsers > 0 && "Browser widgets stay on this canvas. "}
              {unavailable > 0 &&
                `${unavailable} unavailable or unsupported widget${unavailable === 1 ? " stays" : "s stay"} here.`}
            </p>
          )}
        <div className="cv-round-items">
          {preview.pending || (!preview.value && !preview.error) ? (
            <p role="status">Reading the latest edits…</p>
          ) : preview.error ? (
            <p role="alert">
              {preview.error instanceof NoteUnavailable
                ? preview.error.message
                : "Couldn’t read this canvas."}
            </p>
          ) : !items.length ? (
            <p role="status">No notes or other available sources on this canvas.</p>
          ) : (
            items.map((item) => {
              const { source, cards, note, key } = item;
              const choice = choiceFor(item, choices);
              const tasks =
                note && "carry" in note && (choice === "carry" || choice === "repeat")
                  ? note[choice]
                  : "";
              const name =
                (source.kind === "table" &&
                  (names[appKey(layout.id, cards[0]!.id)] || basenameOf(dirnameOf(source.path)))) ||
                sourceName(source);
              const detail = details.get(source.path);
              const Icon =
                source.kind === "table"
                  ? Table2
                  : source.kind === "app"
                    ? AppWindow
                    : note
                      ? FilePlus2
                      : Link2;
              return (
                <section key={key} data-choice={choice}>
                  <label>
                    <Icon size={16} aria-hidden />
                    <span>
                      {name}
                      {detail && <small> · {detail}</small>}
                      {cards.length > 1 && <small> × {cards.length}</small>}
                    </span>
                    <select
                      value={choice}
                      disabled={saving}
                      onChange={(event) =>
                        setChoices(new Map(choices).set(key, event.currentTarget.value as Choice))
                      }
                    >
                      {note && <option value="carry">Headings &amp; open tasks</option>}
                      {note && <option value="repeat">Repeat checklist</option>}
                      {note && <option value="blank">Blank note</option>}
                      <option value="linked">Keep linked</option>
                      <option value="omit">Leave out</option>
                    </select>
                  </label>
                  {(choice === "carry" || choice === "repeat") &&
                    note &&
                    ("error" in note ? (
                      <p role="alert">{note.error} Choose another option or refresh.</p>
                    ) : tasks ? (
                      <pre aria-label={`New note preview for ${name}`} tabIndex={0}>
                        {tasks}
                      </pre>
                    ) : (
                      <p>The new note will be blank.</p>
                    ))}
                  {choice === "carry" && note && "carry" in note && note.repeat !== note.carry && (
                    <button
                      className="cv-btn"
                      type="button"
                      disabled={saving}
                      onClick={() => setChoices(new Map(choices).set(key, "repeat"))}
                    >
                      Reopen completed tasks
                    </button>
                  )}
                  {choice === "linked" && source.kind === "app" && <p>Starts paused.</p>}
                </section>
              );
            })
          )}
        </div>
        {failure && <p role="alert">{failure}</p>}
        <footer>
          <button
            type="button"
            className="cv-btn"
            disabled={saving || preview.pending}
            onClick={() => {
              setFailure("");
              void preview.retry();
            }}
          >
            Refresh preview
          </button>
          <button type="button" className="cv-btn" disabled={saving} onClick={close}>
            Cancel
          </button>
          <button className="cv-primary" disabled={!ready || !title.trim()}>
            {saving ? "Creating…" : "Create canvas"}
          </button>
        </footer>
      </form>
    </Overlay>
  );
}
