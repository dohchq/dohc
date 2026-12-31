// The app off the workbench, the router on the desk and the friend on the canvas.
// Each plays once when you reach it. The HTML holds the finished scene.

function scene(root: HTMLElement) {
  let timers: ReturnType<typeof setTimeout>[] = [];
  return {
    motion: matchMedia("(prefers-reduced-motion: no-preference)").matches,
    get: <T extends Element = HTMLElement>(selector: string) => root.querySelector<T>(selector)!,
    after: (ms: number, run: () => void) => void timers.push(setTimeout(run, ms)),
    stop() {
      timers.forEach(clearTimeout);
      timers = [];
    },
  };
}

function arrive(target: Element, threshold: number, run: () => void) {
  const arrival = new IntersectionObserver(
    ([entry]) => {
      if (!entry!.isIntersecting) return;
      arrival.disconnect();
      run();
    },
    { threshold },
  );
  arrival.observe(target);
}

export function startGarage(root: HTMLElement) {
  const { motion, get, after, stop } = scene(root);
  const wish = get(".wish span");
  const words = wish.textContent!;
  const [less, more] = root.querySelectorAll<HTMLButtonElement>(".calc button");
  let prints = 3;

  const total = () => {
    const off = prints > 2;
    get("[data-count]").textContent = `${prints} ${prints === 1 ? "print" : "prints"}`;
    get(".calc-total b").textContent = `$${(prints * 28 * (off ? 0.9 : 1)).toFixed(2)}`;
    get(".calc-off").textContent = off ? get(".calc-off").dataset.says! : "";
    less!.disabled = prints === 1;
    more!.disabled = prints === 12;
  };
  less!.addEventListener("click", () => (prints--, total()));
  more!.addEventListener("click", () => (prints++, total()));
  total();

  // The engine builds the app, and builds it again each time you press it.
  const build = () => {
    // Dropping the attribute for a frame restarts the engine.
    delete root.dataset.ran;
    root.getBoundingClientRect();
    root.dataset.ran = "";
    if (!motion) return;
    stop();
    wish.textContent = words;
    root.dataset.step = "running";
    after(2900, () => (root.dataset.step = "made"));
  };
  get(".engine-art button").addEventListener("click", build);
  if (!motion) return;
  root.dataset.step = "typing";
  wish.textContent = "";
  arrive(get(".wish"), 1, () => {
    if (root.dataset.step !== "typing") return;
    const each = 1900 / words.length;
    for (let i = 1; i <= words.length; i++)
      after(250 + i * each, () => (wish.textContent = words.slice(0, i)));
    after(2350, () => (root.dataset.step = "sent"));
    after(2600, build);
  });
}

export function startDesk(root: HTMLElement) {
  const { motion, get, after, stop } = scene(root);
  const text = get<HTMLTextAreaElement>("textarea");
  const label = get(".router span");
  const off = label.textContent!;
  const file = get("[data-saved]");
  const finished = text.value;
  let yours = false;

  const wifi = (on: boolean) => {
    root.toggleAttribute("data-wifi", on);
    label.textContent = on ? label.dataset.on! : off;
  };
  const save = () => {
    delete root.dataset.before;
    // Dropping the attribute for a frame lights the file up again.
    delete file.dataset.saved;
    file.getBoundingClientRect();
    file.dataset.saved = "now";
  };
  root.toggleAttribute("data-waves", motion);
  text.addEventListener("input", save);

  const { from, to } = text.dataset as { from: string; to: string };
  const at = finished.indexOf(to);
  const put = (words: string) => {
    text.value = finished.slice(0, at) + words + finished.slice(at + to.length);
    get(".work-caret").textContent = finished.slice(0, at) + words;
  };
  // Save freezes the words on screen, even before the first scripted edit.
  const takeOver = (finish = true) => {
    stop();
    if (!yours && motion) {
      if (finish) put(to);
      save();
    }
    yours = true;
    delete root.dataset.typing;
  };
  text.addEventListener("focus", () => {
    if (!yours) wifi(false);
    takeOver();
  });
  get("[data-save-note]").addEventListener("click", () => takeOver(false));
  get(".router").addEventListener("click", () => {
    takeOver();
    wifi(!root.hasAttribute("data-wifi"));
  });
  if (!motion) return;

  wifi(true);
  put(from);
  root.dataset.before = "";
  arrive(get(".work"), 0.5, () => {
    if (yours) return;
    let ms = 1500;
    after(ms, () => wifi(false));
    after((ms += 900), () => (root.dataset.typing = ""));
    ms += 700;
    for (let i = from.length - 1; i >= 0; i--) after((ms += 150), () => put(from.slice(0, i)));
    ms += 200;
    for (let i = 1; i <= to.length; i++) after((ms += 150), () => put(to.slice(0, i)));
    after(ms + 450, save);
    after(ms + 2600, () => delete root.dataset.typing);
  });
}

type Level = "view" | "comment" | "edit";
const TAKES: Record<Level, number> = { view: 3800, comment: 3800, edit: 3400 };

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
  for (const step of steps)
    step.addEventListener("click", () => show(step.dataset.levelStep as Level, false));
  if (!motion) return;
  show("view", false);
  arrive(get(".launch"), 0.5, () => {
    if (root.dataset.level === "view") show("view", true);
  });
}
