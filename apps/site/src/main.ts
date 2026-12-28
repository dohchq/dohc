import { startCanvas } from "./canvas/canvas.ts";
import { home } from "./canvas/content.ts";
import { chooseCover, lists } from "./canvas/store.ts";
import { startShortlist } from "./shortlist.ts";

const shell = document.querySelector<HTMLElement>(".cx");
const canvas = shell && startCanvas(shell, home);
const shortlist = document.querySelector<HTMLElement>("#lists");
if (shortlist) startShortlist(shortlist);

const review = document.querySelector<HTMLFormElement>(".cover-review");
if (shell && canvas && review) {
  const receipt = review.querySelector<HTMLElement>(".answer-receipt")!;
  const note = review.querySelector<HTMLInputElement>("input[type=text]")!;
  const title = review.querySelector<HTMLElement>("[data-review-title]")!;

  const reviewing = (editing: boolean) => {
    title.textContent = editing ? "Needs you" : "Answered";
    review.toggleAttribute("data-answered", !editing);
    receipt.hidden = editing;
    review.querySelector("fieldset")!.disabled = !editing;
  };
  review.querySelector<HTMLButtonElement>('[type="submit"]')!.disabled = false;
  review.addEventListener("submit", (event) => {
    event.preventDefault();
    const checked = review.querySelector<HTMLInputElement>("input:checked");
    if (!checked) return;
    const index = Number(checked.value);
    chooseCover(index);
    reviewing(false);
    receipt.querySelector("#cover-confirmation")!.textContent =
      `${lists.Stock!.rows[index]![0]} is on the cover.`;
    receipt.querySelector(".answer-note")!.textContent = note.value.trim();
    receipt.querySelector("a")!.focus({ preventScroll: true });
  });
  receipt.querySelector("a")!.addEventListener("click", (event) => {
    event.preventDefault();
    shell.closest("#demo")!.scrollIntoView();
    canvas.showApp("fair", "catalogue");
  });
  receipt.querySelector("button")!.addEventListener("click", () => {
    reviewing(true);
    review.querySelector<HTMLInputElement>("input:checked")?.focus();
  });
  shell.addEventListener("canvas-reset", () => {
    review.reset();
    reviewing(true);
    receipt.querySelector(".answer-note")!.textContent = "";
  });
}

// Widgets on the page can be picked up by their title and moved, as on a canvas.
let front = 1;
for (const title of document.querySelectorAll<HTMLElement>(".w > .w-head"))
  title.addEventListener("pointerdown", (down) => {
    if (down.pointerType === "touch" || down.button !== 0) return;
    down.preventDefault();
    const widget = title.parentElement!;
    const x = Number(widget.dataset.x ?? 0) - down.clientX;
    const y = Number(widget.dataset.y ?? 0) - down.clientY;
    const move = (event: PointerEvent) => {
      widget.dataset.x = String(x + event.clientX);
      widget.dataset.y = String(y + event.clientY);
      widget.style.translate = `${widget.dataset.x}px ${widget.dataset.y}px`;
    };
    widget.style.zIndex = String(++front);
    widget.toggleAttribute("data-lift", true);
    title.setPointerCapture(down.pointerId);
    title.addEventListener("pointermove", move);
    title.addEventListener(
      "lostpointercapture",
      () => {
        widget.removeAttribute("data-lift");
        title.removeEventListener("pointermove", move);
      },
      { once: true },
    );
  });

/** One choice from a row of buttons, with the words it stands for shown below. */
function choices(root: HTMLElement | null) {
  root?.addEventListener("click", (event) => {
    const choice = (event.target as Element).closest<HTMLElement>("[data-says]");
    if (!choice) return;
    for (const each of root.querySelectorAll("[data-says]"))
      each.setAttribute("aria-pressed", String(each === choice));
    root.querySelector('[role="status"]')!.textContent = choice.dataset.says!;
  });
}
choices(document.querySelector<HTMLElement>(".levels"));

// The canvas tabs along the bottom show which part of the page you are in.
// They stay away while the demo, which has its own tabs, is on screen. The page
// takes on the look of the open tab's canvas.
const strip = document.querySelector<HTMLElement>(".page-tabs");
if (strip) {
  const tabs = [...strip.querySelectorAll<HTMLAnchorElement>("a")];
  const parts = tabs.map((tab) => document.querySelector(tab.hash));
  const seen = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const at = parts.indexOf(entry.target);
        strip.toggleAttribute("data-on", at >= 0);
        document.documentElement.dataset.tone =
          tabs[at]?.querySelector<HTMLElement>("i")!.dataset.swatch ??
          (entry.target.matches(".footer") ? "Lakeside" : "Paper");
        tabs.forEach((tab, i) => {
          if (i === at) tab.setAttribute("aria-current", "true");
          else tab.removeAttribute("aria-current");
        });
      }
    },
    { rootMargin: "-50% 0px -50% 0px" },
  );
  for (const part of [...parts, ...document.querySelectorAll(".hero, #demo, .footer")])
    if (part) seen.observe(part);
}
