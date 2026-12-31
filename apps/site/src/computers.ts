// One canvas on two computers. A line typed on the laptop turns up on the desktop, then
// you can type on either. The HTML holds both notes finished.

import { arrive, scene } from "./stage.ts";

export function startComputers(root: HTMLElement) {
  const { motion, get, after, stop } = scene(root);
  const laptop = get<HTMLTextAreaElement>(".laptop textarea");
  const desktop = get<HTMLTextAreaElement>(".desktop textarea");
  const caret = get(".laptop .screen-caret");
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
      send();
    });
    from.addEventListener("input", () => {
      stop();
      send = () => receive(to, from.value);
      after(350, send);
    });
  }
  // You may have started typing before this script arrived.
  const edited = [laptop, desktop].filter((note) => note.value !== note.defaultValue);
  const latest = edited.length > 1 ? edited.find((note) => note.matches(":focus")) : edited[0];
  if (latest) for (const note of [laptop, desktop]) receive(note, latest.value);
  if (!motion || edited.length || root.contains(document.activeElement)) return;

  root.dataset.typing = "";
  const before = finished.slice(0, start);
  write(before);
  desktop.value = before;
  arrive(get(".laptop"), 0.5, () => {
    // Already yours.
    if (root.dataset.typing === undefined) return;
    let ms = 900;
    for (let i = start + 1; i <= finished.length; i++)
      after((ms += 75), () => write(finished.slice(0, i)));
    after(ms + 650, () => receive(desktop, finished));
    after(ms + 1800, () => delete root.dataset.typing);
  });
}
