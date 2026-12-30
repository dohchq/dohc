// One canvas on two computers. A line typed on the laptop is driven over to the desktop,
// then you can type on either. The HTML holds both notes finished and the car parked.

import { arrive, scene } from "./stage.ts";

/** Matches the loaded car's transition in computers.css. */
const DRIVE = 900;

export function startComputers(root: HTMLElement) {
  const { motion, get, after, stop } = scene(root);
  const laptop = get<HTMLTextAreaElement>(".laptop textarea");
  const desktop = get<HTMLTextAreaElement>(".desktop textarea");
  const caret = get(".laptop .screen-caret");
  const car = get(".car");
  const finished = laptop.value;
  const start = finished.lastIndexOf("\n") + 1;

  const receive = (note: HTMLTextAreaElement, text: string) => {
    if (note.value === text) return;
    note.value = text;
    const card = note.parentElement!;
    // Dropping the attribute for a frame lights the note up again.
    delete card.dataset.received;
    card.getBoundingClientRect();
    card.dataset.received = "";
  };
  const drive = (to: HTMLTextAreaElement) => {
    const place = to === laptop ? "laptop" : "desktop";
    if (root.dataset.car === place) return;
    root.dataset.car = place;
    root.dataset.driving = "";
  };
  for (const end of ["transitionend", "transitioncancel"])
    car.addEventListener(end, (event) => {
      if (event.target === car) delete root.dataset.driving;
    });
  /** Loads the last edit and drives it to the other computer. */
  const deliver = (to: HTMLTextAreaElement, text: () => string) => {
    root.dataset.load = "";
    drive(to);
    after(DRIVE, () => {
      delete root.dataset.load;
      receive(to, text());
    });
  };
  const write = (text: string) => {
    laptop.value = text;
    caret.textContent = text;
  };
  const takeOver = () => {
    if (root.dataset.typing === undefined) return;
    delete root.dataset.typing;
    write(finished);
    receive(desktop, finished);
  };
  let send = () => {};
  for (const [from, to] of [
    [laptop, desktop],
    [desktop, laptop],
  ] as const) {
    from.addEventListener("focus", () => {
      stop();
      takeOver();
      // The last edit may still be on its way.
      delete root.dataset.load;
      send();
    });
    from.addEventListener("input", () => {
      stop();
      send = () => receive(to, from.value);
      if (!motion) return after(350, send);
      // The car pulls up while you type and leaves when you pause.
      delete root.dataset.load;
      drive(from);
      after(500, () => deliver(to, () => from.value));
    });
  }
  if (!motion) return;

  root.dataset.typing = "";
  root.dataset.car = "laptop";
  const before = finished.slice(0, start);
  write(before);
  desktop.value = before;
  arrive(car, 0.8, () => {
    // Already yours.
    if (root.dataset.typing === undefined) return;
    let ms = 700;
    for (let i = start + 1; i <= finished.length; i++)
      after((ms += 75), () => write(finished.slice(0, i)));
    after(ms + 450, () => deliver(desktop, () => finished));
    after(ms + 450 + DRIVE + 1000, () => delete root.dataset.typing);
  });
}
