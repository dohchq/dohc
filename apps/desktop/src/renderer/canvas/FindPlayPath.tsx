import { ArrowRight, X } from "lucide-react";
import { useState } from "react";
import { dialogPanel, Overlay } from "../Overlay";
import { IconButton, PrimaryButton, SecondaryButton } from "../ui/controls";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import type { PlayEdge } from "./canvasPlayModel";
import { comparePaths } from "./canvasPlayPaths";
import { NoteUnavailable } from "./canvasTakeNotes";
import { readPlayPaths } from "./playRouteNotes";
import type { StoryFile } from "./storyFiles";
import { ownedPage } from "./timeLens";
import type { CanvasContext, Placement } from "./types";

export type PlayPath = {
  sources: [string, string];
  from: string;
  destination: string;
  edges: PlayEdge[];
};

type Props = {
  ctx: CanvasContext;
  cards: StoryFile[];
  title(p: Placement): string;
  previous?: PlayPath;
  play(path: PlayPath): void;
  close(): void;
};

function distance(label: string, count?: number, combined = false) {
  return (
    <div className={combined ? "rounded-xl bg-selected py-2" : "py-2"}>
      <bdi className="block truncate text-xs">{label}</bdi>
      <strong>{count === undefined ? "No path" : count === 1 ? "1 step" : count + " steps"}</strong>
    </div>
  );
}

export function FindPlayPath({ ctx, cards, title, previous, play, close }: Props) {
  const notes = cards.filter((card) => ownedPage(card.source.path));
  const [sources, setSources] = useState<[string, string]>(previous?.sources ?? ["", ""]);
  const [from, setFrom] = useState(previous?.from);
  const [to, setTo] = useState(previous?.destination);
  const a = notes.find((p) => p.id === sources[0]);
  const b = notes.find((p) => p.id === sources[1]);
  const read = useWorkspaceQuery(useWorkspaceSession(), {
    key: JSON.stringify(sources),
    manual: true,
    load: (signal) => readPlayPaths(ctx, [a!, b!], cards, signal),
  });
  const result = read.value;
  const hasSkipped = result && (result.first.skipped > 0 || result.second.skipped > 0);
  const first = result?.first.edges ?? [];
  const second = result?.second.edges ?? [];
  const linked = result?.linked ?? [];
  const paths = comparePaths(first, second, linked.find((p) => p.id === from)?.id);
  const start = paths?.from;
  const options = linked.filter((p) => p.id !== start);
  const goal = options.find((p) => p.id === to)?.id ?? paths?.suggested ?? options[0]?.id;
  const counts = Map.groupBy(cards, title);
  function name(card: StoryFile) {
    const label = title(card);
    return counts.get(label)!.length > 1 ? label + " · " + (cards.indexOf(card) + 1) : label;
  }
  function picker(
    label: string,
    choices: StoryFile[],
    value: string,
    change: (id: string) => void,
    hint?: (id: string) => string,
  ) {
    return (
      <label className="flex min-w-0 flex-col gap-1 text-xs text-muted">
        {label}
        <select
          className="w-full truncate rounded-lg border border-line bg-bg p-2 text-sm text-ink"
          aria-label={label}
          value={value}
          onChange={(event) => change(event.currentTarget.value)}
        >
          {!value && <option value="">Choose a note</option>}
          {choices.map((p) => (
            <option key={p.id} value={p.id}>
              {name(p)}
              {hint?.(p.id)}
            </option>
          ))}
        </select>
      </label>
    );
  }
  function source(index: 0 | 1) {
    return picker(
      index === 0 ? "First route note" : "Second route note",
      notes.filter((p) => p.id !== sources[1 - index]),
      sources[index],
      (id) => {
        setSources(index === 0 ? [id, sources[1]] : [sources[0], id]);
        setFrom(undefined);
        setTo(undefined);
      },
    );
  }

  return (
    <Overlay
      onClose={close}
      panelProps={{
        ...dialogPanel("Find a path"),
        className:
          "dohc-elevated grid w-[min(500px,100%)] gap-4 rounded-2xl border border-line bg-panel p-5 text-sm text-ink",
      }}
    >
      <header className="flex items-center justify-between">
        <h2 className="font-serif text-2xl">Find a path</h2>
        <IconButton aria-label="Close" onClick={close}>
          <X size={16} />
        </IconButton>
      </header>
      <div className="text-muted">
        Compare two notes. In each bullet, link two other cards on this canvas.
        <code className="my-1 block select-text text-xs">
          - [[Piano]] → [[Fish Market]] — Take the van.
        </code>
        Type <code>[[</code> to pick a page. Links like <code>[Piano](Piano.md)</code> work too.
      </div>
      <div className="grid grid-cols-2 gap-x-3 gap-y-1">
        {source(0)}
        {source(1)}
        {hasSkipped &&
          [result.first, result.second].map(({ edges, skipped }, index) => (
            <p key={index} role="status" className="text-xs text-muted">
              <span className="sr-only">{index === 0 ? "First note" : "Second note"} · </span>
              {edges.length} usable · {skipped} skipped
            </p>
          ))}
      </div>
      {read.error != null && (
        <p role="alert" className="text-danger">
          {read.error instanceof NoteUnavailable
            ? read.error.message
            : "Couldn’t verify these files on a private local canvas in Main. Check the cards and try again."}
        </p>
      )}
      {result && (
        <>
          {(!first.length || !second.length) && (
            <p role="status" className="text-muted">
              No usable steps in{" "}
              {[!first.length && name(a!), !second.length && name(b!)].filter(Boolean).join(" or ")}
              . Check the links and place both cards on this canvas.
            </p>
          )}
          {hasSkipped && (
            <p className="text-xs text-muted">
              For skipped steps, check that each link points to a different file placed once on this
              canvas. Keep the reason in plain text.
            </p>
          )}
        </>
      )}
      {start && goal && paths && (
        <>
          <div className="grid grid-cols-2 gap-3">
            {picker("Start", linked, start, (id) => {
              setFrom(id);
              setTo(undefined);
            })}
            {picker("Destination", options, goal, setTo, (id) =>
              paths.needsBoth(id) ? " · Needs both" : paths.together.has(id) ? "" : " · No path",
            )}
          </div>
          <div role="status" className="grid grid-cols-3 gap-2 text-center">
            {distance(name(a!), paths.first.get(goal))}
            {distance(name(b!), paths.second.get(goal))}
            {distance(
              paths.needsBoth(goal) ? "Only together" : "Together",
              paths.together.get(goal),
              true,
            )}
          </div>
        </>
      )}
      <footer className="flex items-center justify-between">
        <SecondaryButton onClick={close}>Back to Play</SecondaryButton>
        {start && goal && paths ? (
          <PrimaryButton
            className="inline-flex items-center gap-2"
            disabled={!paths.together.has(goal)}
            onClick={() => play({ sources, from: start, destination: goal, edges: paths.edges })}
          >
            Play path <ArrowRight size={14} />
          </PrimaryButton>
        ) : (
          <PrimaryButton disabled={!a || !b || read.pending} onClick={() => void read.retry()}>
            {read.pending ? "Checking links…" : "Compare links"}
          </PrimaryButton>
        )}
      </footer>
    </Overlay>
  );
}
