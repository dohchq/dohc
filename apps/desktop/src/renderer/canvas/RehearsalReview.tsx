import { ArrowLeft, ArrowUpRight, RefreshCw, X } from "lucide-react";
import { useMemo, useState } from "react";
import { dialogPanel, Overlay } from "../Overlay";
import { formatClock } from "../time";
import { CopyButton } from "../ui/CopyButton";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { useRehearsalCell } from "./CanvasRehearsal";
import { Marked } from "./CanvasTakeProse";
import { canvasFolder, type CanvasRecord } from "./canvasStore";
import { compareNotes } from "./canvasTakeDiff";
import { NoteUnavailable, sections, type Snapshot } from "./canvasTakeNotes";
import type { RoundSource } from "./nextRound";
import { compareRehearsal, sideKey } from "./rehearsal";
import type { Rehearsal } from "./rehearsalLink";
import type { Sheet } from "./rehearsalLists";
import { alignRows, type Row, type RowPair } from "./rehearsalModel";
import { enclosingBounds } from "./stageGeometry";
import "./rehearsal.css";

type Props = RoundSource & {
  original: CanvasRecord;
  book: Rehearsal;
  go(canvas: string, card?: string): void;
  close(): void;
};

function Notes({ a, b }: { a: Snapshot; b: Snapshot }) {
  const { parts } = useMemo(() => compareNotes(sections(a), sections(b)), [a, b]);
  return (
    <div className="rh-notes">
      {parts.map(({ A, B, change, kind }, i) => (
        <div key={i} className="rh-split" data-change={change !== null || undefined}>
          <pre>
            <Marked {...A} />
          </pre>
          <pre>
            <Marked {...B} />
            {change !== null && B.text && (
              <CopyButton label="Copy draft passage" iconOnly getText={() => B.text} />
            )}
            {kind === "endings" && <small>Check line breaks and spaces</small>}
          </pre>
        </div>
      ))}
      {!parts.length && <p>Both notes are empty.</p>}
    </div>
  );
}

function sum(rows: Row[], column: number) {
  let total = 0;
  for (const row of rows) {
    const value = row.cells[column];
    if (typeof value === "number") total += value;
  }
  return total.toLocaleString(undefined, { maximumSignificantDigits: 15 });
}

function Lists({
  a,
  b,
  pairs,
  cell,
}: {
  a: Sheet;
  b: Sheet;
  pairs: RowPair[];
  cell: ReturnType<typeof useRehearsalCell>;
}) {
  const rows = useMemo(() => alignRows(a.rows, b.rows, pairs), [a, b, pairs]);
  const differences = rows.filter((row) => row.different);
  const [all, setAll] = useState(false);
  const [limit, setLimit] = useState(50);
  const visible = all || !differences.length ? rows : differences;
  return (
    <>
      <div className="rh-split rh-stat">
        {[a, b].map((sheet, index) => (
          <div key={index}>
            {sheet.rows.length} rows
            {sheet.columns.map((column, i) =>
              column.type === "number" ? (
                <strong key={i}>
                  {column.name} total {sum(sheet.rows, i)}
                </strong>
              ) : null,
            )}
          </div>
        ))}
      </div>
      <div className="rh-grid">
        <table>
          <thead>
            <tr>
              <th>Row</th>
              {a.columns.map((column, i) => (
                <th key={i}>{column.name}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visible.slice(0, limit).map(({ original, draft }) => (
              <tr key={original?.key ?? draft!.key}>
                <th>{!original ? "Draft only" : !draft ? "Original only" : "Both"}</th>
                {a.columns.map((_, i) => {
                  const before = original?.cells[i];
                  const after = draft?.cells[i];
                  const same = JSON.stringify(before) === JSON.stringify(after);
                  return (
                    <td key={i}>
                      {same ? (
                        cell(before!)
                      ) : (
                        <>
                          {original && <del aria-label="Original">{cell(before!)}</del>}
                          {draft && <ins aria-label="Draft">{cell(after!)}</ins>}
                        </>
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
        {visible.length > limit && (
          <button className="cv-btn" onClick={() => setLimit(limit + 50)}>
            Show more rows · {visible.length - limit} left
          </button>
        )}
      </div>
      {differences.length > 0 && differences.length < rows.length && (
        <button className="cv-btn" onClick={() => setAll(!all)}>
          {all ? "Only differences" : "Show matching rows"}
        </button>
      )}
    </>
  );
}

type Result = Awaited<ReturnType<typeof compareRehearsal>>;

function copySummary(changed: number, total: number) {
  if (!total) return "No completed copies.";
  if (!changed) return "The copied content matches.";
  if (total === 1) return "1 copy needs a look.";
  return `${changed} of ${total} copies ${changed === 1 ? "needs" : "need"} a look.`;
}

function Maps({ result }: { result: Result }) {
  const sides = [result.left, result.right];
  const cards = sides.flatMap((side) => side.pieces.flatMap(({ item }) => item.cards));
  if (!cards.length) return null;
  const { x, y, width, height } = enclosingBounds(cards.map((card) => card.bounds));
  return (
    <div className="rh-split rh-maps" aria-hidden>
      {sides.map((side, i) => (
        <svg key={i} viewBox={[x, y, width, height].join(" ")}>
          {result.pairs.map((pair) => {
            const piece = side === result.left ? pair.a : pair.b;
            return piece?.item.cards.map((card) => (
              <rect key={card.id} {...card.bounds} rx={24} data-status={pair.status} />
            ));
          })}
        </svg>
      ))}
    </div>
  );
}

export function RehearsalReview(props: Props) {
  const { book, original, ctx, layout, close, go } = props;
  const cell = useRehearsalCell(ctx);
  const source: RoundSource = {
    ...props,
    ctx: {
      ...ctx,
      channel: original.channel,
      folder: canvasFolder(original.layout.id),
      title: original.layout.title,
    },
    layout: original.layout,
  };
  const [all, setAll] = useState(false);
  const read = useWorkspaceQuery(useWorkspaceSession(), {
    key: JSON.stringify([sideKey(source), sideKey(props)]),
    load: async (signal) => ({
      ...(await compareRehearsal(source, props, book, signal)),
      at: Date.now(),
    }),
  });
  const result = read.error || read.pending ? undefined : read.value;
  // Attach the original bookmark before hiding matching copies. A failed
  // read leaves no piece, but its widget can still be on the canvas.
  const copies = result?.pairs.map((pair, i) => ({ ...pair, link: book.pairs[i]! })) ?? [];
  const changes = copies.filter((pair) => pair.status !== "Same");
  const pairs = all || !changes.length ? copies : changes;
  const placed = [original.layout, layout].map(
    (canvas) => new Set(canvas.cards.map((card) => card.reference)),
  );
  return (
    <Overlay
      onClose={close}
      panelProps={{
        ...dialogPanel("Compare rehearsal"),
        className: "cv-panel cv-rehearse rh-review",
      }}
    >
      <header>
        <h2>Compare rehearsal</h2>
        {result && <small>Saved work at {formatClock(result.at)}</small>}
        <button
          className="cv-icon"
          aria-label="Refresh comparison"
          disabled={read.pending}
          onClick={read.retry}
        >
          <RefreshCw size={16} />
        </button>
        <button className="cv-icon" aria-label="Close" onClick={close}>
          <X size={17} />
        </button>
      </header>
      <div className="rh-split rh-titles">
        <div>
          <small>Original now</small>
          <bdi>{source.ctx.title}</bdi>
        </div>
        <div>
          <small>Draft now</small>
          <bdi>{ctx.title}</bdi>
        </div>
      </div>
      <div className="rh-items">
        {read.error ? (
          <p role="alert">
            {read.error instanceof NoteUnavailable
              ? read.error.message
              : "Couldn’t check both canvases. Refresh to try again."}
          </p>
        ) : !result ? (
          <p role="status">Checking both canvases…</p>
        ) : (
          <>
            <Maps result={result} />
            <div className="rh-summary">
              <span>{copySummary(changes.length, copies.length)}</span>
              {changes.length > 0 && changes.length < copies.length && (
                <button className="cv-btn" onClick={() => setAll(!all)}>
                  {all ? "Only differences" : "Show all copies"}
                </button>
              )}
            </div>
            {[result.left, result.right].map(({ problems }, i) =>
              [...new Set(problems)].map((message) => (
                <p key={i + message}>
                  {i ? "Draft" : "Original"} · {message}
                </p>
              )),
            )}
            {pairs.map(({ a, b, status, rows, link }) => (
              <section key={link.to}>
                <div className="rh-status" data-status={status}>
                  {status}
                </div>
                <div className="rh-split rh-names">
                  {[a, b].map((piece, index) =>
                    piece ? (
                      <button
                        key={index}
                        className="cv-btn"
                        aria-label={(index ? "Open draft " : "Open original ") + piece.name}
                        onClick={() =>
                          go(index ? layout.id : original.layout.id, piece.item.cards[0]!.id)
                        }
                      >
                        <bdi>{piece.name}</bdi> <ArrowUpRight size={14} aria-hidden />
                      </button>
                    ) : (
                      <small key={index}>
                        {placed[index]!.has(index ? link.to : link.from)
                          ? "Can’t read this widget"
                          : "No matching widget"}
                      </small>
                    ),
                  )}
                </div>
                {status === "Fields differ" ? (
                  <p>These lists have different fields or field restrictions.</p>
                ) : status === "Unavailable" &&
                  a?.material.kind === "list" &&
                  b?.material.kind === "list" ? (
                  <p>
                    The row matches are unavailable on this device. Both lists are still editable.
                    Start a new rehearsal to compare fresh copies.
                  </p>
                ) : status === "Unavailable" ? (
                  <p>Can’t compare this pair. Refresh after both widgets are available.</p>
                ) : a?.material.kind === "note" && b?.material.kind === "note" ? (
                  <Notes a={a.material.note} b={b.material.note} />
                ) : a?.material.kind === "list" && b?.material.kind === "list" && rows ? (
                  <Lists a={a.material.sheet} b={b.material.sheet} pairs={rows} cell={cell} />
                ) : null}
              </section>
            ))}
          </>
        )}
      </div>
      <small>
        Highlights compare saved text and records now. Labels show which side changed since copying.
        {result && (result.left.skipped > 0 || result.right.skipped > 0)
          ? " Outside this comparison · " +
            `${result.left.skipped} original widget${result.left.skipped === 1 ? "" : "s"} and ` +
            `${result.right.skipped} draft widget${result.right.skipped === 1 ? "" : "s"}.`
          : ""}{" "}
        Other widgets can still be linked. Nothing merges back.
      </small>
      <footer>
        <button className="cv-btn" onClick={() => go(original.layout.id)}>
          <ArrowLeft size={15} aria-hidden /> Go to original
        </button>
        <button className="cv-primary" onClick={close}>
          Keep editing draft
        </button>
      </footer>
    </Overlay>
  );
}
