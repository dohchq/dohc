// The app off the workbench, the file on the desk and the friend on the canvas.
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

const escaped = (text: string) =>
  text.replace(/[&<>]/g, (each) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[each]!);

export function startDesk(root: HTMLElement) {
  const { motion, get, after, stop } = scene(root);
  const text = get<HTMLTextAreaElement>("textarea");
  const note = get(".follows-note");
  const caret = get(".editor-caret");
  const finished = text.value;
  let before = finished.split("\n");
  let yours = false;

  const follow = (light = true) => {
    const lines = text.value.split("\n");
    note.innerHTML = lines
      .map((line, i) => {
        const words = escaped(line.replace(/^(#+|-) ?/, ""));
        const shown = light && line !== before[i] ? `<mark>${words}</mark>` : words;
        if (line.startsWith("#")) return `<h3>${shown}</h3>`;
        return `<p${line.startsWith("-") ? ' class="dot"' : ""}>${shown}</p>`;
      })
      .join("");
    before = lines;
  };
  text.addEventListener("input", () => follow());
  drag(get(".print"));
  if (!motion) return;

  const { from, to } = text.dataset as { from: string; to: string };
  const at = finished.indexOf(to);
  const put = (words: string) => {
    text.value = finished.slice(0, at) + words + finished.slice(at + to.length);
    const typed = (finished.slice(0, at) + words).split("\n");
    caret.style.setProperty("--row", String(typed.length - 1));
    caret.style.setProperty("--col", String(typed.at(-1)!.length));
  };
  put(from);
  follow(false);
  text.addEventListener("focus", () => {
    yours = true;
    stop();
    if (!("typing" in root.dataset)) return;
    delete root.dataset.typing;
    put(to);
    follow(false);
  });
  arrive(get(".same-file"), 0.5, () => {
    if (yours) return;
    root.dataset.typing = "";
    let ms = 1100;
    for (let i = from.length - 1; i >= 0; i--) after((ms += 130), () => put(from.slice(0, i)));
    ms += 200;
    for (let i = 1; i <= to.length; i++) after((ms += 130), () => put(to.slice(0, i)));
    after(ms + 380, () => follow());
    after(ms + 2600, () => delete root.dataset.typing);
  });
}

// A print lies loose on the desk, so you can push it around.
function drag(thing: HTMLElement) {
  let x = 0;
  let y = 0;
  thing.addEventListener("pointerdown", (down) => {
    if (down.pointerType === "touch" || down.button !== 0) return;
    down.preventDefault();
    const from = { x: x - down.clientX, y: y - down.clientY };
    const move = (event: PointerEvent) => {
      x = from.x + event.clientX;
      y = from.y + event.clientY;
      thing.style.translate = `${x}px ${y}px`;
    };
    thing.toggleAttribute("data-lift", true);
    thing.setPointerCapture(down.pointerId);
    thing.addEventListener("pointermove", move);
    const drop = () => {
      thing.removeAttribute("data-lift");
      thing.removeEventListener("pointermove", move);
    };
    thing.addEventListener("lostpointercapture", drop, { once: true });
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
