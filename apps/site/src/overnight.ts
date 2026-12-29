// The launch on the home page. You ask in the evening, agents work through the
// night and you decide in the morning. The HTML holds the morning, so the page
// is complete before this runs and for anyone who prefers no motion.

type Phase = "evening" | "night" | "morning";

const COVERS: Record<string, string> = { lemons: "Lemon Season", night: "Night Watch" };
const EVENING = 18 * 60 + 40;
const MORNING = 32 * 60 + 5;
const TYPING = 3600;
const WORKING = 7600;

function clockText(minutes: number) {
  const hour = Math.floor(minutes / 60) % 24;
  const minute = String(minutes % 60).padStart(2, "0");
  return `${minutes < 1440 ? "Wed" : "Thu"} ${hour % 12 || 12}:${minute} ${hour < 12 ? "am" : "pm"}`;
}

export function startOvernight(section: HTMLElement) {
  const get = <T extends Element = HTMLElement>(selector: string) =>
    section.querySelector<T>(selector)!;
  const all = (selector: string) => [...section.querySelectorAll<HTMLElement>(selector)];
  const motion = matchMedia("(prefers-reduced-motion: no-preference)").matches;

  const canvas = get(".launch");
  const clock = get("time");
  const typed = get(".room-type span");
  const request = get(".room-ask").textContent!;
  // In the order the agents make them, which is also the order of the log.
  const made = [".card-page", ".card-post", ".card-list", ".card-mail"].map((name) => get(name));
  const log = all(".room-log li");
  const chores = all(".card-list li");
  const pointers = all(".pointer");
  const choices = get(".room-choices");
  const finished = get('.room-choices [role="status"]');
  const words = all("[data-lead], [data-name], [data-when]:not(button)").map((each) => ({
    each,
    undecided: each.textContent,
  }));

  let timers: ReturnType<typeof setTimeout>[] = [];
  const after = (ms: number, run: () => void) => timers.push(setTimeout(run, ms));

  const change = (card: HTMLElement) => {
    // Dropping the attribute for a frame restarts the light.
    delete card.dataset.changed;
    card.getBoundingClientRect();
    card.dataset.changed = "";
  };

  /** Shows a time of day as it is before anything moves. */
  function show(phase: Phase) {
    timers.forEach(clearTimeout);
    timers = [];
    const ready = phase === "morning";
    section.dataset.phase = phase;
    for (const name of ["playing", "decided", "cover"]) delete section.dataset[name];
    for (const step of all("[data-step]"))
      step.setAttribute("aria-pressed", String(step.dataset.step === phase));
    clock.textContent = clockText(ready ? MORNING : EVENING);
    typed.textContent = "";
    finished.textContent = "";
    for (const button of all(".room-choices button")) button.setAttribute("aria-pressed", "false");
    for (const { each, undecided } of words) each.textContent = undecided;
    for (const card of made) {
      card.toggleAttribute("data-waiting", !ready);
      delete card.dataset.arrived;
      delete card.dataset.changed;
    }
    for (const line of log) line.hidden = !ready;
    chores.forEach((chore, i) => chore.toggleAttribute("data-done", ready && i < 4));
    for (const pointer of pointers) delete pointer.dataset.working;
  }

  function play(ms: number) {
    section.style.setProperty("--takes", `${ms}ms`);
    section.dataset.playing = "";
  }

  function evening() {
    show("evening");
    if (!motion) return void (typed.textContent = request);
    play(TYPING);
    for (let i = 1; i <= request.length; i++)
      after(500 + (i * (TYPING - 1100)) / request.length, () => {
        typed.textContent = request.slice(0, i);
      });
    after(TYPING, night);
  }

  function night() {
    show("night");
    if (!motion) {
      clock.textContent = clockText(1440);
      for (const card of made) card.removeAttribute("data-waiting");
      for (const line of log) line.hidden = false;
      for (const chore of chores.slice(0, -1)) chore.dataset.done = "";
      return;
    }
    play(WORKING);
    for (let ms = 0; ms < WORKING; ms += 100)
      after(ms, () => {
        const minutes = EVENING + (ms / WORKING) * (MORNING - EVENING);
        const time = clockText(Math.floor(minutes / 5) * 5);
        if (clock.textContent !== time) clock.textContent = time;
      });
    made.forEach((card, i) => {
      const pointer = pointers[i % 2]!;
      const start = 900 + i * 1480;
      after(start, () => {
        const [stage, spot] = [canvas.getBoundingClientRect(), card.getBoundingClientRect()];
        if (!spot.width) return;
        const x = spot.left - stage.left + spot.width * 0.55;
        const y = spot.top - stage.top + spot.height * 0.7;
        pointer.style.translate = `${x}px ${y}px`;
        pointer.dataset.working = "";
      });
      after(start + 620, () => {
        card.removeAttribute("data-waiting");
        card.dataset.arrived = "";
        change(card);
      });
      after(start + 1300, () => {
        log[i]!.hidden = false;
        // The checklist arrives third and catches up with the work before it.
        if (i > 1) chores.slice(0, i + 1).forEach((chore) => (chore.dataset.done = ""));
      });
    });
    after(WORKING, () => show("morning"));
  }

  choices.addEventListener("click", (event) => {
    const button = (event.target as Element).closest<HTMLButtonElement>("button");
    if (!button) return;
    for (const each of button.parentElement!.children)
      each.setAttribute("aria-pressed", String(each === button));
    const { cover, when } = button.dataset;
    if (cover) {
      section.dataset.cover = cover;
      get("[data-lead]").textContent = `${COVERS[cover]} is on the cover.`;
      get("[data-name]").textContent = COVERS[cover]!;
    }
    if (when) for (const each of all("[data-when]:not(button)")) each.textContent = when;
    for (const card of made) if (!card.matches(".card-list")) change(card);
    if (choices.querySelectorAll('[aria-pressed="true"]').length < 2) return;
    section.dataset.decided = "";
    chores.at(-1)!.dataset.done = "";
    finished.textContent = finished.dataset.says!;
  });
  for (const set of choices.querySelectorAll("fieldset")) set.disabled = false;

  const steps: Record<Phase, () => void> = { evening, night, morning: () => show("morning") };
  for (const step of all("[data-step]"))
    step.addEventListener("click", () => {
      section.dataset.started = "";
      steps[step.dataset.step as Phase]();
    });

  if (!motion) return;
  show("evening");
  // It plays by itself the first time you reach it.
  const arrival = new IntersectionObserver(
    ([entry]) => {
      if (!entry!.isIntersecting) return;
      arrival.disconnect();
      if ("playing" in section.dataset || section.dataset.phase !== "evening") return;
      section.dataset.started = "";
      evening();
    },
    { threshold: 0.45 },
  );
  arrival.observe(canvas);
}
