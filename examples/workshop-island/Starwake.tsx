import "./starwake.css";
import { useLayoutEffect, useRef, useState } from "react";
import { WordSprite } from "./FieldGuide.tsx";
import { glow, sailboat, sprite } from "./game/art.ts";
import type { IslandAudio } from "./game/audio.ts";
import type { Facing } from "./game/game.ts";
import { SIDE, WINDS, chart, col, course, home, row, sail, type Boat } from "./game/starwake.ts";
import type { Thing } from "./game/types.ts";
import { digest } from "./game/crates.ts";
import { isSpot, kindOf, type World } from "./game/world.ts";

const ARROWS = { up: "↑", down: "↓", left: "←", right: "→" };
const CELL = 24;
const SIZE = CELL * SIDE;
const pos = (at: number) => ({
  left: (col(at) * 100) / SIDE + "%",
  top: (row(at) * 100) / SIDE + "%",
});

const SKIES = [
  ["#10284c", "#6369ac", "#ffac7c", "#274e7d"],
  ["#132750", "#297f9e", "#92ffd7", "#13617c"],
  ["#271946", "#995ca1", "#ffb893", "#514077"],
  ["#22265a", "#4762b5", "#ffdaa0", "#284891"],
] as const;

function horizon(ctx: CanvasRenderingContext2D, seed: number) {
  const colors = SKIES[seed % SKIES.length]!;
  const sky = ctx.createLinearGradient(0, 0, 0, 32);
  sky.addColorStop(0, colors[0]);
  sky.addColorStop(0.65, colors[1]);
  sky.addColorStop(1, colors[2]);
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, SIZE, 32);
  ctx.fillStyle = "#fffadf";
  for (let i = 0; i < 40; i++)
    ctx.fillRect((i * 31 + seed) % SIZE, (i * i + 3 * i + seed) % 22, 1, 1);
  const x = 44 + (seed % 60);
  ctx.drawImage(glow("255,198,100"), x - 23, -5, 46, 46);
  for (let y = -8; y <= 8; y++) {
    const w = Math.round(Math.sqrt(64 - y * y));
    ctx.fillRect(x - w, 19 + y, w * 2, 1);
  }
  for (let layer = 0; layer < 2; layer++) {
    ctx.fillStyle = layer ? "#102a4b" : colors[3];
    for (let i = 0; i < SIZE; i++) {
      const height = Math.max(
        0,
        Math.abs(i - x) / 6 + Math.sin(i / 8 + seed) * 4 + Math.sin(i / 3 + layer) * 2 - 3 * layer,
      );
      ctx.fillRect(i, 32, 1, -Math.round(height));
    }
  }
  ctx.fillStyle = colors[3];
  ctx.fillRect(0, 32, SIZE, 5);
  ctx.fillStyle = colors[2];
  for (let y = 0; y < 5; y++) ctx.fillRect(x - 9 + (y % 3) * 3, 32 + y, 16 - y * 2, 1);
  ctx.drawImage(sailboat("morning"), x - 26, 18, 17, 15);
}
function paint(
  ctx: CanvasRenderingContext2D,
  trip: ReturnType<typeof voyage>,
  boat: Boat,
  last?: Boat,
) {
  const { kind, sea, seed } = trip;
  ctx.imageSmoothingEnabled = false;
  const ocean = ctx.createLinearGradient(0, 0, 0, SIZE);
  ocean.addColorStop(0, SKIES[seed % SKIES.length]![3]);
  ocean.addColorStop(0.48, "#133461");
  ocean.addColorStop(1, "#0b1c3d");
  ctx.fillStyle = ocean;
  ctx.fillRect(0, 0, SIZE, SIZE);
  for (let i = 0; i < 310; i++) {
    ctx.fillStyle = i % 5 ? "#559dc633" : "#75d3de66";
    ctx.fillRect((i * 61 + i * i) % SIZE, (i * 43 + Math.floor(i / 4)) % SIZE, (i % 4) + 1, 1);
  }
  for (let y = 0; y < SIDE; y++) {
    for (let x = 0; x < SIDE; x++) {
      ctx.fillStyle = (x + y) % 2 ? "#72d9eb0c" : "#02153314";
      ctx.fillRect(x * CELL, y * CELL, CELL, CELL);
      ctx.fillStyle = "#93deec70";
      ctx.fillRect(x * CELL, y * CELL, 1, 1);
    }
  }
  if (last) {
    const x = Math.min(col(last.at), col(boat.at)) * CELL;
    const y = Math.min(row(last.at), row(boat.at)) * CELL;
    const w = Math.abs(col(last.at) - col(boat.at)) * CELL;
    const h = Math.abs(row(last.at) - row(boat.at)) * CELL;
    for (let i = 0; i < w + h; i += 3) {
      ctx.fillStyle = "#80fff0a6";
      ctx.fillRect(x + 11 + (w ? i : i % 5), y + 11 + (h ? i : i % 5), 2, 1);
    }
  }
  const at = (cell: number, draw: () => void) => {
    ctx.save();
    ctx.translate(col(cell) * CELL + 12, row(cell) * CELL + 12);
    draw();
    ctx.restore();
  };
  for (const cell of sea.reefs)
    at(cell, () => {
      const strip = (color: string, w: number, y: number, h: number) => {
        ctx.fillStyle = color;
        ctx.fillRect(-w / 2, y, w, h);
      };
      strip("#217997", 22, -1, 7);
      strip("#79d4d4", 18, 5, 2);
      strip("#113049", 18, -2, 7);
      strip("#684057", 16, -3, 6);
      strip("#d99065", 18, -4, 5);
      strip("#fee5a2", 14, -5, 3);
      strip("#42ae75", 12, -6, 3);
      strip("#a0e189", 8, -7, 2);
      if (cell % 3) {
        ctx.fillStyle = "#133a43";
        ctx.fillRect(-1, -11, 2, 7);
        strip("#085b58", 8, -8, 3);
        strip("#26a474", 6, -10, 3);
        strip("#8ade89", 2, -12, 3);
      } else ctx.drawImage(sprite("stone", "morning"), -7, -12, 14, 14);
    });
  sea.stars.forEach((cell, i) =>
    at(cell, () => {
      if (boat.caught & (1 << i)) return;
      ctx.drawImage(glow("255,164,54"), -17, -17, 34, 34);
      for (let y = -8; y <= 8; y++) {
        const r = [7, 5, 3, 2, 1, 1, 0, 0, 0][Math.abs(y)]!;
        ctx.fillStyle = "#ffab27";
        ctx.fillRect(-r, y + 1, r * 2 + 1, 1);
        ctx.fillStyle = Math.abs(y) < 3 ? "#fffce2" : "#ffdf63";
        ctx.fillRect(-r, y, r * 2 + 1, 1);
      }
    }),
  );
  at(sea.dock, () => {
    ctx.drawImage(glow("59,252,215"), -20, -20, 40, 40);
    ctx.strokeStyle = "#6cffe6";
    ctx.strokeRect(-10.5, -10.5, 21, 21);
    if (boat.at !== sea.dock) ctx.drawImage(sprite(kind.art, "morning"), -9, -9);
  });
}

function voyage(thing: Thing, world: World, tide: string, number: number) {
  const kind = kindOf(world, thing.word);
  const { sea, par } = chart(thing.word, !!kind.flags.heavy, tide, number);
  return {
    thing,
    kind,
    sea,
    par,
    number,
    tide,
    seed: parseInt(digest(thing.word + tide + number), 16),
  };
}

export function Starwake(props: {
  keys: Readonly<Record<string, Facing>>;
  open: boolean;
  onWin: (stars: readonly number[]) => void;
  world: World;
  things: readonly Thing[];
  bottles: number;
  crates: number;
  scoring: boolean;
  audio: IslandAudio | null;
  onOpenRecord: (line: number) => Promise<boolean>;
  onClose: () => void;
}) {
  const { world, things, bottles, crates, audio, onClose, open } = props;
  const choices = things.filter((t) => isSpot(t.where));
  const tide = bottles + "/" + crates;
  const [trip, setTrip] = useState(() =>
    voyage(choices.find((t) => t.where === "lamp") ?? choices[0]!, world, tide, 1),
  );
  const { thing, kind, sea, number, par } = trip;
  const [moves, setMoves] = useState<Boat[]>([]);
  const [hint, setHint] = useState(false);
  const [retryOpen, setRetryOpen] = useState(false);
  const boat = moves.at(-1) ?? { at: sea.start, caught: 0 };
  const won = home(sea, boat);
  const remaining = sea.stars.filter((_, i) => !(boat.caught & (1 << i))).length;
  const path = open ? course(sea, boat) : null;
  const current = choices.find((t) => t.line === thing.line);
  const changed = current?.word !== thing.word || trip.tide !== tide;
  if (!moves.length && current && changed) setTrip(voyage(current, world, tide, number));
  const dialog = useRef<HTMLDialogElement>(null);
  const sky = useRef<HTMLCanvasElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const ship = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    if (!open) return;
    dialog.current?.showModal();
    dialog.current?.focus({ preventScroll: true });
    ship.current?.getContext("2d")?.drawImage(sailboat("morning"), 0, 0);
  }, [open]);
  useLayoutEffect(() => {
    if (open) horizon(sky.current!.getContext("2d")!, trip.seed);
  }, [trip, open]);
  useLayoutEffect(() => {
    if (!open) return;
    paint(
      canvas.current!.getContext("2d")!,
      trip,
      boat,
      moves.at(-2) ?? (moves.length ? { at: sea.start, caught: 0 } : undefined),
    );
  }, [boat, trip, moves, open]);
  if (!open) return null;

  const focus = () => dialog.current?.focus({ preventScroll: true });
  async function openCargo() {
    const chart = dialog.current;
    const opened = await props.onOpenRecord(thing.line);
    if (!chart?.open || chart !== dialog.current) return;
    if (opened) chart.close();
    else setRetryOpen(true);
  }
  function reset(next = trip) {
    setTrip(next);
    setRetryOpen(false);
    setMoves([]);
    setHint(false);
    audio?.sfx("page-turn");
    focus();
  }
  function go(wind: Facing) {
    if (won) return;
    const next = sail(sea, boat, wind);
    if (next.at === boat.at) return audio?.sfx("bump");
    if (home(sea, next)) {
      audio?.resolve();
      props.onWin(sea.stars);
    } else if (next.caught !== boat.caught) audio?.chime(moves.length + 1);
    else audio?.sfx("splash");
    setMoves([...moves, next]);
    setHint(false);
    focus();
  }
  const prompt = won
    ? moves.length === par
      ? "Perfect passage! Look up when you get back."
      : "Stars returned! Look up on the island."
    : !path
      ? "Stranded! Undo a turn to find open water."
      : hint
        ? "Sail " + path.first + " " + ARROWS[path.first!]
        : !remaining
          ? "Sail to the glowing dock."
          : sea.heavy
            ? "Heavy cargo stops at each star. Gather them all and dock."
            : "Glide to the next reef or edge. Catch every star and dock.";
  return (
    <dialog
      ref={dialog}
      className="starwake"
      aria-label="Starwake"
      onClose={() => {
        setRetryOpen(false);
        onClose();
      }}
      onKeyDown={(event) => {
        if (
          event.target instanceof HTMLSelectElement ||
          event.altKey ||
          event.metaKey ||
          event.ctrlKey
        )
          return;
        const wind = props.keys[event.code];
        if (wind) {
          event.preventDefault();
          if (!event.repeat) go(wind);
        }
      }}
    >
      <header>
        <h2>Starwake</h2>
        <select
          aria-label="Passage"
          value={number}
          disabled={!current}
          onChange={(event) => {
            if (current) reset(voyage(current, world, tide, Number(event.target.value)));
          }}
        >
          {[...new Set([1, 3, 6, number])]
            .sort((a, b) => a - b)
            .map((n) => (
              <option key={n} value={n}>
                Passage {n}
              </option>
            ))}
        </select>
        <button type="button" onClick={() => dialog.current?.close()}>
          Back to island
        </button>
      </header>
      <div className="wake-layout">
        <div className="wake-sea" data-won={won || undefined}>
          <canvas ref={canvas} width={SIZE} height={SIZE} aria-hidden="true" />
          <canvas
            className="wake-ship"
            ref={ship}
            width="23"
            height="20"
            aria-hidden="true"
            style={{ transform: `translate(${col(boat.at) * 100}%,${row(boat.at) * 100}%)` }}
          />
          {sea.stars.map((cell, index) =>
            boat.caught & (1 << index) ? (
              <i key={cell} className="wake-catch" aria-hidden="true" style={pos(cell)}>
                ✦
              </i>
            ) : null,
          )}
          {!won &&
            WINDS.map((wind) => {
              const next = sail(sea, boat, wind);
              if (next.at === boat.at) return null;
              const dx = col(next.at) - col(boat.at);
              const dy = row(next.at) - row(boat.at);
              const begin = boat.at + (dx > 0 ? 1 : dx) + (dy > 0 ? 1 : dy) * SIDE;
              return (
                <button
                  key={wind}
                  type="button"
                  aria-label={"Sail " + wind}
                  data-hint={(hint && path && path.first === wind) || undefined}
                  className={"wake-lane " + wind}
                  style={{
                    ...pos(begin),
                    width: ((Math.abs(dx) || 1) * 100) / SIDE + "%",
                    height: ((Math.abs(dy) || 1) * 100) / SIDE + "%",
                  }}
                  onClick={() => go(wind)}
                >
                  <span>{ARROWS[wind]}</span>
                </button>
              );
            })}
        </div>
        <div className="wake-log">
          <canvas className="wake-sky" ref={sky} width={SIZE} height={37} aria-hidden="true" />
          <div className="wake-score">
            <strong aria-label={sea.stars.length - remaining + " stars of " + sea.stars.length}>
              {"★".repeat(sea.stars.length - remaining)}
              {"☆".repeat(remaining)}
            </strong>
            <span>
              Turns {moves.length} · Par {par}
            </span>
          </div>
          <p role="status">{prompt}</p>
          <div className="wake-actions">
            <button
              type="button"
              disabled={!moves.length}
              onClick={() => {
                setMoves(moves.slice(0, -1));
                setHint(false);
                audio?.sfx("tick");
                focus();
              }}
            >
              Undo
            </button>
            <button type="button" onClick={() => reset()}>
              Retry
            </button>
            {won && current ? (
              <button
                type="button"
                className="wake-next"
                onClick={() => reset(voyage(current, world, tide, number + 1))}
              >
                Next passage
              </button>
            ) : (
              <button type="button" disabled={!path || won} onClick={() => setHint(!hint)}>
                {hint ? "Hide hint" : "Hint"}
              </button>
            )}
          </div>
          <div className="wake-manifest">
            <WordSprite art={kind.art} />
            <select
              aria-label="Cargo from Things"
              value={changed ? "" : thing.line}
              onChange={(event) => {
                const cargo = choices.find((t) => t.line === Number(event.target.value));
                if (cargo) reset(voyage(cargo, world, tide, number));
              }}
            >
              {changed && (
                <option disabled value="">
                  {thing.word} · Old chart
                </option>
              )}
              {choices.map((t) => (
                <option key={t.line} value={t.line}>
                  {t.word} · Line {t.line}
                </option>
              ))}
            </select>
            {current && changed && (
              <button type="button" onClick={() => reset(voyage(current, world, tide, number))}>
                New chart
              </button>
            )}
            {current && !props.scoring && !changed && (
              <button type="button" onClick={openCargo}>
                Open record
              </button>
            )}
          </div>
          <small role="status">
            {changed
              ? current
                ? "The tide or your Word changed. New chart restarts this passage."
                : "This cargo left Things. Pick another Word to start over."
              : retryOpen
                ? "Things couldn't open this record. Try Open record again in a moment."
                : "Pick another Word from Things to restart on a new route."}
          </small>
          <small>
            {bottles || crates
              ? `Tide ${1 + bottles + crates} · ${bottles} ${bottles === 1 ? "bottle" : "bottles"} read · ${crates} ${crates === 1 ? "crate" : "crates"} cleared`
              : "Read a bottle or clear a crate to shift the tide."}
          </small>
        </div>
      </div>
    </dialog>
  );
}
