import { FileText, GitFork, Table2, X } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { dialogPanel, Overlay } from "../Overlay";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { useCanvasListLinks } from "./CanvasListLinks";
import { listNames } from "./canvasNewList";
import { NoteUnavailable } from "./canvasTakeNotes";
import { nextTitle, type Round, type RoundItem, type RoundSource } from "./nextRound";
import {
  listTitles,
  readSide,
  rehearsalRound,
  sideKey,
  stillReviewed,
  type Piece,
} from "./rehearsal";
import { rehearsalSelection, type Row } from "./rehearsalModel";
import "./rehearsal.css";

type Props = RoundSource & {
  create(round: Round): Promise<void>;
  close(): void;
};

// A rehearsal compares the stored values. Two links can have the same name,
// so let the reader inspect either value without leaving the comparison.
export function useRehearsalCell(ctx: RoundSource["ctx"]) {
  const link = useCanvasListLinks(ctx);
  return (value: Row["cells"][number]) => {
    if (value === null) return <em>Empty</em>;
    if (value === "") return <em>Blank text</em>;
    if (typeof value === "boolean") return value ? "Yes" : "No";
    if (typeof value === "string") {
      const name = link(value, "label");
      if (!name) return value;
      return (
        <details key={value}>
          <summary>{name}</summary>
          <code>{value}</code>
        </details>
      );
    }
    return typeof value === "object" ? JSON.stringify(value) : String(value);
  };
}

// A large table costs no DOM nodes while someone names the draft.
function Preview({
  material,
  cell,
}: Pick<Piece, "material"> & { cell: ReturnType<typeof useRehearsalCell> }) {
  const [open, setOpen] = useState(false);
  const [limit, setLimit] = useState(50);
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        {material.kind === "note"
          ? material.note.folder + " · Preview note"
          : "Preview all rows & fields"}
      </summary>
      {open &&
        (material.kind === "note" ? (
          <pre>{material.note.text || "Empty note"}</pre>
        ) : (
          <div className="rh-grid">
            <table>
              <thead>
                <tr>
                  {material.sheet.columns.map((col) => (
                    <th key={col.name}>
                      {col.name} · {col.type}
                      {col.required && " · required"}
                      {col.unique && " · unique"}
                      {col.options && <small>{col.options.join(", ")}</small>}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {material.sheet.rows.slice(0, limit).map((row) => (
                  <tr key={row.key}>
                    {row.cells.map((value, i) => (
                      <td key={i}>{cell(value)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
            {material.sheet.rows.length > limit && (
              <button className="cv-btn" onClick={() => setLimit(limit + 50)}>
                Show more rows
              </button>
            )}
          </div>
        ))}
    </details>
  );
}

export function CanvasRehearsal(props: Props) {
  const { ctx, close } = props;
  const cell = useRehearsalCell(ctx);
  const key = sideKey(props);
  const session = useWorkspaceSession();
  const lists = listNames(ctx, session);
  const [title, setTitle] = useState(() => {
    const draft =
      ctx.title
        .slice(0, 56)
        .replace(/\p{Cs}/gu, "")
        .trimEnd() + " · Draft";
    return [...(ctx.canvasTitles?.values() ?? [])].some(
      (name) => name.toLowerCase() === draft.toLowerCase(),
    )
      ? nextTitle({ ...ctx, title: draft })
      : draft;
  });
  const [selection, setSelection] = useState<Set<RoundItem>>();
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState("");
  const attempt = useRef<AbortController | null>(null);
  const epoch = useRef(0);
  useLayoutEffect(() => {
    epoch.current++;
  }, [key]);
  useLayoutEffect(() => () => attempt.current?.abort(), [session]);
  const preview = useWorkspaceQuery(session, { key, load: (signal) => readSide(props, signal) });
  const side = !preview.error && !preview.pending ? preview.value : undefined;
  useLayoutEffect(() => {
    if (!side) return;
    const items = side.pieces.map((piece) => piece.item);
    setSelection((previous) => rehearsalSelection(items, previous, side.placed));
  }, [side]);
  const chosen = (side?.pieces ?? []).filter(({ item }) => selection?.has(item));
  const missing = (selection?.size ?? 0) - chosen.length;
  const names = listTitles(side?.pieces ?? [], title, lists.taken);
  const check = useWorkspaceQuery(session, {
    key,
    manual: true,
    load: (signal) => readSide(props, signal, new Set(chosen.map((p) => p.item.key))),
  });
  const duplicate = [...(ctx.canvasTitles?.values() ?? [])].some(
    (name) => name.toLowerCase() === title.trim().toLowerCase(),
  );
  const ready = !!chosen.length && !missing && !saving && !!title.trim() && !duplicate;
  async function start() {
    if (!ready || attempt.current) return;
    const started = epoch.current;
    attempt.current = new AbortController();
    const { signal } = attempt.current;
    setProblem("");
    setSaving(true);
    let creating = false;
    try {
      await check.retry();
      if (signal.aborted) return;
      if (started !== epoch.current || check.error || !check.value)
        throw new NoteUnavailable("The source changed. Refresh and check what will be copied.");
      if (check.value.problems.length) throw new NoteUnavailable(check.value.problems[0]!);
      if (!stillReviewed(chosen, check.value))
        throw new NoteUnavailable("The source changed. Refresh and check what will be copied.");
      const round = await rehearsalRound(props, chosen, title.trim(), names, lists, signal);
      if (signal.aborted) return;
      if (started !== epoch.current)
        throw new NoteUnavailable("The source changed. Refresh and check what will be copied.");
      creating = true;
      await props.create(round);
      if (!signal.aborted) close();
    } catch (error) {
      if (signal.aborted) return;
      attempt.current = null;
      setSaving(false);
      setProblem(
        !creating && error instanceof Error
          ? error.message
          : "Couldn’t finish the rehearsal. Check Files and the Library before trying again.",
      );
    }
  }

  return (
    <Overlay
      onClose={saving ? undefined : close}
      panelProps={{ ...dialogPanel("Rehearse changes"), className: "cv-panel cv-rehearse" }}
    >
      <header>
        <GitFork size={18} aria-hidden />
        <h2>Rehearse changes</h2>
        <button className="cv-icon" aria-label="Close" disabled={saving} onClick={close}>
          <X size={17} />
        </button>
      </header>
      <p>
        Try a different plan beside <bdi>{ctx.title}</bdi>. Edit the copies as usual, then compare
        both canvases on this device. Nothing is merged back.
      </p>
      <label className="cv-form">
        Draft name
        <input
          autoFocus
          maxLength={64}
          value={title}
          disabled={saving}
          onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => setTitle(event.currentTarget.value)}
        />
      </label>
      {duplicate && <small>Give the draft a different name.</small>}
      <div className="rh-items">
        {preview.error ? (
          <p role="alert">
            {preview.error instanceof NoteUnavailable
              ? preview.error.message
              : "Couldn’t check this canvas."}
          </p>
        ) : !side ? (
          <p role="status">Reading the saved notes and lists…</p>
        ) : (
          <>
            {side.pieces.map(({ item, name, material }) => {
              const Icon = material.kind === "list" ? Table2 : FileText;
              const ownerFields =
                material.kind === "list"
                  ? material.sheet.columns.slice(material.sheet.standardColumns)
                  : [];
              return (
                <section key={item.key}>
                  <label>
                    <input
                      type="checkbox"
                      disabled={saving}
                      checked={selection?.has(item) ?? false}
                      onChange={(event) => {
                        const next = new Set(selection);
                        if (event.currentTarget.checked) next.add(item);
                        else next.delete(item);
                        setSelection(next);
                      }}
                    />
                    <Icon size={16} aria-hidden />
                    <bdi>{name}</bdi>
                    {item.cards.length > 1 && <small>× {item.cards.length}</small>}
                    {material.kind === "list" && (
                      <small>{material.sheet.rows.length} rows · unfiltered</small>
                    )}
                  </label>
                  {material.kind === "list" && (
                    <p>
                      New Library table · <bdi>{names.get(item.key)}</bdi>
                    </p>
                  )}
                  {ownerFields.length > 0 && (
                    <p>
                      Owner-only in both lists ·{" "}
                      <bdi>{ownerFields.map((field) => field.name).join(", ")}</bdi>
                    </p>
                  )}
                  <Preview material={material} cell={cell} />
                </section>
              );
            })}
            {!side.pieces.length && (
              <p>Place a Markdown note or a simple local list here to start.</p>
            )}
            {side.skipped > 0 && (
              <p>
                {side.skipped} other or unavailable{" "}
                {side.skipped === 1 ? "widget stays" : "widgets stay"} behind.
              </p>
            )}
            {[...new Set(side.problems)].map((message) => (
              <p key={message}>{message}</p>
            ))}
            {missing > 0 && (
              <div role="alert">
                {missing === 1
                  ? "One selection is unavailable."
                  : missing + " selections are unavailable."}{" "}
                Refresh to try again.{" "}
                <button
                  className="cv-btn"
                  disabled={saving}
                  onClick={() => setSelection(new Set(chosen.map((piece) => piece.item)))}
                >
                  Leave unavailable selections behind
                </button>
              </div>
            )}
          </>
        )}
      </div>
      <small>
        Copies live in this home. The new Room starts empty. Links in notes and lists may open
        originals or become unavailable.
        {names.size > 0 && (
          <>
            {" "}
            Checking a list copies every saved row, including filtered rows. Views keep their
            settings and the same field restrictions. Record pins, apps and sharing stay behind.
          </>
        )}
      </small>
      {problem && <p role="alert">{problem}</p>}
      <footer>
        <button
          className="cv-btn"
          disabled={saving || preview.pending}
          onClick={() => {
            setProblem("");
            void preview.retry();
          }}
        >
          Refresh
        </button>
        <button className="cv-btn" disabled={saving} onClick={close}>
          Cancel
        </button>
        <button className="cv-primary" disabled={!ready} onClick={() => void start()}>
          {saving ? "Making copies…" : "Create draft"}
        </button>
      </footer>
    </Overlay>
  );
}
