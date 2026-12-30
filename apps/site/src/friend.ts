// Maya looks, comments, then edits the canvas. Pick a level to see what it allows.

import { arrive, scene } from "./stage.ts";

type Level = "view" | "comment" | "edit";
const TAKES: Record<Level, number> = { view: 3800, comment: 3800, edit: 4300 };

export function startFriend(root: HTMLElement) {
  const { motion, get, after, stop } = scene(root);
  const title = get("[data-title]");
  const theirs = title.textContent!;
  const ours = title.dataset.before!;
  const steps = [...root.querySelectorAll<HTMLElement>("[data-level-step]")];
  const next: Partial<Record<Level, Level>> = { view: "comment", comment: "edit" };

  function show(level: Level, play: boolean) {
    stop();
    root.dataset.level = level;
    for (const name of ["playing", "writing", "await", "done"]) delete root.dataset[name];
    for (const step of steps)
      step.setAttribute("aria-pressed", String(step.dataset.levelStep === level));
    title.textContent = level === "edit" ? theirs : ours;
    if (!motion) return;
    if (play) {
      root.style.setProperty("--takes", `${TAKES[level]}ms`);
      root.getBoundingClientRect();
      root.dataset.playing = "";
      after(TAKES[level], () => {
        if (next[level]) show(next[level]!, true);
        else {
          delete root.dataset.playing;
          root.dataset.done = "";
        }
      });
    }
    if (level === "comment") {
      root.dataset.await = "";
      after(850, () => delete root.dataset.await);
    }
    if (level === "edit") {
      // Keep what both titles start with, take back the rest and write the new end.
      let same = 0;
      while (ours[same] === theirs[same]) same++;
      title.textContent = ours;
      root.dataset.writing = "";
      let ms = 850;
      for (let i = ours.length - 1; i >= same; i--)
        after((ms += 40), () => (title.textContent = ours.slice(0, i)));
      for (let i = same + 1; i <= theirs.length; i++)
        after((ms += 62), () => (title.textContent = theirs.slice(0, i)));
      after(ms + 500, () => delete root.dataset.writing);
    }
  }
  let chosen = false;
  for (const step of steps)
    step.addEventListener("click", () => {
      chosen = true;
      show(step.dataset.levelStep as Level, false);
    });
  if (!motion) return;
  show("view", false);
  arrive(get(".launch"), 0.5, () => {
    if (!chosen) show("view", true);
  });
}
