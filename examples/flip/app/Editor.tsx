import { useState, type ReactNode } from "react";
import { Check, Copy, Eye, EyeOff, Trash2, Undo2, X } from "dohc/icons";
import {
  blank,
  empty,
  nibs,
  other,
  pens,
  type Card,
  type Drawing,
  type Face,
  type Side,
} from "./model";
import { Paper } from "./Paper";

type History = { past: Face[]; present: Face; future: Face[] };
const history = (face: Face): History => ({ past: [], present: face, future: [] });
type Props = {
  original: Card | null;
  initialSide: Side;
  defaultTitle: string;
  changed: boolean;
  locked: boolean;
  message: ReactNode;
  save: (drawing: Drawing) => void;
  cancel: () => void;
};

export function Editor({
  original,
  initialSide,
  defaultTitle,
  changed,
  locked,
  message,
  save,
  cancel,
}: Props) {
  const [side, turn] = useState<Side>(initialSide);
  const [title, setTitle] = useState(original?.title ?? "");
  const [front, setFront] = useState(original?.front ?? "");
  const [back, setBack] = useState(original?.back ?? "");
  const [morning, setMorning] = useState(original?.morning ?? false);
  const [copyMorning, setCopyMorning] = useState(false);
  const [pages, setPages] = useState(() => (original?.art ?? [blank(), blank()]).map(history));
  const [color, choose] = useState(0);
  const [nib, size] = useState(1);
  const [trace, toggle] = useState(true);
  const { past, present, future } = pages[side];
  const opposite = pages[other(side)].present;
  const drawing: Drawing = {
    title: title.trim() || defaultTitle,
    front: front.trim() || "Front",
    back: back.trim() || "Back",
    art: [pages[0].present, pages[1].present],
    morning: changed ? copyMorning : morning,
  };

  function update(page: History) {
    setPages((items) => items.map((item, i) => (i === side ? page : item)));
  }

  function paint(face: Face) {
    update({ past: [...past, present], present: face, future: [] });
  }

  function undo() {
    if (past.length)
      update({ past: past.slice(0, -1), present: past.at(-1)!, future: [present, ...future] });
  }

  function redo() {
    if (future.length)
      update({ past: [...past, present], present: future[0], future: future.slice(1) });
  }

  return (
    <main className="editor">
      <div
        className="studio"
        inert={locked}
        onKeyDown={(event) => {
          if (
            !(event.target instanceof HTMLInputElement) &&
            (event.ctrlKey || event.metaKey) &&
            event.key.toLowerCase() === "z"
          ) {
            event.preventDefault();
            if (event.shiftKey) redo();
            else undo();
          }
        }}
      >
        <header>
          <button
            className="icon"
            aria-label="Cancel drawing"
            title="Cancel drawing"
            onClick={cancel}
          >
            <X />
          </button>
          <input
            aria-label="Card name"
            autoComplete="off"
            placeholder={defaultTitle}
            maxLength={60}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
          />
          <button
            className="primary"
            disabled={!original && !front.trim() && !back.trim() && drawing.art.every(empty)}
            onClick={() => save(drawing)}
          >
            <Check />
            {changed ? "Save a copy" : "Save"}
          </button>
        </header>
        <div className="sides" role="group" aria-label="Draw a side">
          {(["Front", "Back"] as const).map((name, index) => (
            <button key={name} aria-pressed={side === index} onClick={() => turn(index as Side)}>
              {name}
            </button>
          ))}
          <input
            aria-label={side ? "Back label" : "Front label"}
            maxLength={32}
            placeholder={side ? "Back label" : "Front label"}
            value={side ? back : front}
            onChange={(event) => (side ? setBack : setFront)(event.target.value)}
          />
        </div>
        <div className="table">
          <div className="leaf">
            <Paper
              drawing={drawing}
              side={side}
              pen={{
                trace,
                color,
                width: nibs[nib],
                add: (line) => paint({ ...present, lines: [...present.lines, line] }),
              }}
            />
          </div>
        </div>
        <div className="pens" role="group" aria-label="Pens and history">
          {pens.map(([name, hex], i) => (
            <button
              key={name}
              title={name}
              aria-label={name}
              aria-pressed={color === i}
              className="swatch"
              onClick={() => choose(i)}
            >
              <span style={{ backgroundColor: hex }} />
            </button>
          ))}
          <button
            className="nib"
            title="Change pen size"
            aria-label={`Change pen size, now ${["fine", "medium", "bold"][nib]}`}
            onClick={() => size((nib + 1) % nibs.length)}
          >
            <span style={{ width: nibs[nib] + 2 }} />
          </button>
          <button
            className="icon"
            title="Undo"
            aria-label="Undo drawing"
            disabled={!past.length}
            onClick={undo}
          >
            <Undo2 />
          </button>
          <button
            className="icon redo"
            title="Redo"
            aria-label="Redo drawing"
            disabled={!future.length}
            onClick={redo}
          >
            <Undo2 />
          </button>
        </div>
        <div className="tools">
          <button
            className="trace"
            title="Show the other side faintly"
            aria-label="Trace other side"
            aria-pressed={trace}
            onClick={() => toggle(!trace)}
          >
            {trace ? <Eye /> : <EyeOff />}
            <span>Trace</span>
          </button>
          <button
            disabled={empty(opposite)}
            title={`Replace with a copy of the ${side ? "front" : "back"}`}
            aria-label={side ? "Copy front" : "Copy back"}
            onClick={() => paint(opposite)}
          >
            <Copy />
            <span>Copy {side ? "front" : "back"}</span>
          </button>
          <button
            className="icon"
            title="Clear this side"
            aria-label="Clear this side"
            disabled={empty(present)}
            onClick={() => paint(blank())}
          >
            <Trash2 />
          </button>
          <label title="Return this card to the front at 8 am local time">
            <input
              type="checkbox"
              checked={drawing.morning}
              onChange={(event) => (changed ? setCopyMorning : setMorning)(event.target.checked)}
            />
            Reset at 8 am
          </label>
        </div>
      </div>
      {message}
    </main>
  );
}
