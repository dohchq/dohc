import "./field-guide.css";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { sprite } from "./game/art.ts";
import { MESSAGES } from "./game/bottles.ts";
import { CRATES } from "./game/crates.ts";
import { placeName } from "./game/keeper.ts";
import { AWAY } from "./game/phone.ts";
import type { Thing } from "./game/types.ts";
import {
  FLAGS,
  isFloor,
  isRegion,
  isTaughtWord,
  isWater,
  kindOf,
  type Art,
  type Flag,
  type Kind,
  type World,
} from "./game/world.ts";

// What each flag does under the laws in game/laws.ts and game/game.ts. Keep in step with them.
const RULES: Readonly<Record<Flag, string>> = {
  heavy: "Stays put in the stream. Sinks at sea unless it floats.",
  floats: "Stays afloat in the bay and the strait, even when heavy.",
  burns: "Turns to ash beside something hot, on land or up high.",
  hot: "Burns what's beside it. Water turns it to ash.",
  brief: "When hot, it goes out with nothing to burn, except on the hearth.",
  glows: "Lights the lamp.",
  shiny:
    "Unless the gull is fed, it takes this from your hands at sea, or from the water if it isn't heavy.",
  tasty: "The gull scoops up light food from the bay or strait.",
  flies: "Blows off Gull Rock back to the beach.",
  carries: "Carries you across the strait from a shore.",
};

export function WordSprite({ art }: { art: Art }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const ctx = ref.current?.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, 16, 16);
    // The baked sprite has a 1-pixel outline margin round its 16 rows.
    ctx.drawImage(sprite(art, "morning"), 1, 1, 16, 16, 0, 0, 16, 16);
  }, [art]);
  return <canvas ref={ref} className="island-sprite" width={16} height={16} aria-hidden="true" />;
}

interface Group {
  readonly kind: Kind;
  readonly things: Thing[];
}

const flagsOf = (kind: Kind) => FLAGS.filter((flag) => kind.flags[flag] === true);
const lying = (where: string) => {
  if (where === "pack") return "in your hands";
  if (where === "sky") return "in the sky";
  if (where === "ledge") return "on Gull Rock";
  if (isRegion(where)) return "that's you";
  if (isFloor(where)) return `at the bottom of the ${where.split("-")[0]}`;
  if (isWater(where)) return `in the ${where.replace(/-\d$/, "")}`;
  return `on ${placeName(where)}`;
};

export function FieldGuide(props: {
  world: World;
  things: readonly Thing[];
  bottles: number;
  crates: number;
  scoring: boolean;
  onOpen: (target: "things" | "history" | "world" | number) => void;
  onClose: () => void;
}) {
  const { world, things, onOpen } = props;
  const dialog = useRef<HTMLDialogElement>(null);
  const [idea, setIdea] = useState(0);
  useEffect(() => {
    const element = dialog.current;
    if (element && !element.open) element.showModal();
  }, []);

  const byKind = new Map<string, Group>();
  for (const thing of [...things].sort((a, b) => a.line - b.line)) {
    if (thing.where === "kept" || thing.where === "stowing") continue;
    const kind = kindOf(world, thing.word);
    const key = kind.known ? kind.name : "?";
    const group = byKind.get(key) ?? { kind, things: [] };
    group.things.push(thing);
    byKind.set(key, group);
  }
  const groups = [...byKind.values()].sort(
    (a, b) =>
      Number(!a.kind.known) - Number(!b.kind.known) || a.kind.name.localeCompare(b.kind.name),
  );
  const found = groups.filter((group) => world.words.has(group.kind.name)).length;
  // Try a new word on the starting shell's line. It can change over and over without filling the beach.
  const shell = things.find((item) => item.line === 3 && item.where === "beach");
  const unseen =
    props.scoring || !shell
      ? []
      : [...world.words.values()]
          .filter(
            (kind) =>
              !byKind.has(kind.name) &&
              kind.name.length <= 24 &&
              !["visitor", "bottle"].includes(kind.name) &&
              !(kind.flags.hot && kind.flags.brief),
          )
          .sort(
            (a, b) => Number(isTaughtWord(world, b.name)) - Number(isTaughtWord(world, a.name)),
          );
  const now = unseen.length ? unseen[idea % unseen.length]! : null;

  return (
    <dialog
      ref={dialog}
      className="island-guide"
      aria-labelledby="island-guide-title"
      onClose={props.onClose}
    >
      <header className="island-guide-head">
        <WordSprite art="map" />
        <h2 id="island-guide-title">Field guide</h2>
        <button type="button" className="quiet" onClick={() => dialog.current?.close()}>
          Close
        </button>
      </header>

      <p className="island-guide-tally">
        <span>
          <WordSprite art="lantern" /> {found} of {world.words.size} words in Things
        </span>
        <span>
          <WordSprite art="bottle" /> {props.bottles} of {MESSAGES.length} bottles
        </span>
        <span>
          <WordSprite art="crate" /> {props.crates} of {CRATES.length} crates
        </span>
      </p>

      {now && shell && (
        <section className="island-guide-try" aria-label="Something to try">
          <WordSprite art={now.art} />
          <div>
            <p>
              <b>Missing from Things · {now.name}</b>
            </p>
            <p>
              Turn <b>{shell.word}</b> on the beach into <b>{now.name}</b>. Change its Word, then
              check here again.
            </p>
            <div className="island-guide-actions">
              <button type="button" onClick={() => onOpen(shell.line)}>
                Open line {shell.line}
              </button>
              {unseen.length > 1 && (
                <button type="button" className="quiet" onClick={() => setIdea(idea + 1)}>
                  Another word
                </button>
              )}
            </div>
          </div>
        </section>
      )}

      <ul className="island-guide-kinds">
        {groups.map(({ kind, things: rows }) => (
          <li key={kind.known ? kind.name : "?"}>
            <WordSprite art={kind.art} />
            <div>
              <div className="island-guide-kind">
                <h3>{kind.known ? kind.name : "Not in world.json"}</h3>
                {kind.known && isTaughtWord(world, kind.name) && (
                  <span className="taught">Taught</span>
                )}
                {flagsOf(kind).map((flag) => (
                  <span key={flag} className="flag" title={RULES[flag]}>
                    {flag}
                  </span>
                ))}
                {kind.rooted && (
                  <span className="flag" title="Can't be picked up.">
                    rooted
                  </span>
                )}
              </div>
              {!kind.known && (
                <p className="island-guide-note">
                  {AWAY
                    ? "These arrive as parcels. Teach their words in world.json on your computer."
                    : "These arrive as parcels. Ask Tock, or add their words to world.json."}
                </p>
              )}
              <div className="island-guide-records">
                {rows.map((thing) => (
                  <button
                    key={thing.line}
                    type="button"
                    aria-label={`Open line ${thing.line}, ${thing.word}, ${lying(thing.where)}`}
                    onClick={() => onOpen(thing.line)}
                  >
                    {(!kind.known || thing.word.trim().toLowerCase() !== kind.name) && (
                      <span>{thing.word}</span>
                    )}
                    <small>
                      Line {thing.line} · {lying(thing.where)}
                    </small>
                  </button>
                ))}
              </div>
            </div>
          </li>
        ))}
      </ul>

      <details className="island-guide-rules">
        <summary>What each flag does</summary>
        <dl>
          {FLAGS.map((flag) => (
            <div key={flag}>
              <dt>{flag}</dt>
              <dd>{RULES[flag]}</dd>
            </div>
          ))}
        </dl>
        <p>The current carries light objects unless the gull gets there first.</p>
      </details>

      <footer className="island-guide-actions">
        <button type="button" onClick={() => onOpen("things")}>
          Open Things
        </button>
        {!AWAY && (
          <>
            <button type="button" className="quiet" onClick={() => onOpen("history")}>
              History
            </button>
            <button type="button" className="quiet" onClick={() => onOpen("world")}>
              world.json
            </button>
          </>
        )}
      </footer>
      {AWAY && <p className="island-guide-note">History and world.json are on your computer.</p>}
    </dialog>
  );
}
