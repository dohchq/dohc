import { startCanvas } from "./canvas/canvas.ts";
import { home } from "./canvas/content.ts";
import { lists, onListChange, repaint, step } from "./canvas/store.ts";
import { standHtml } from "./canvas/stand.ts";

const shell = document.querySelector<HTMLElement>(".cx");
if (shell) startCanvas(shell, home);

// The Shop and Print fair canvases side by side. Both draw the one stock list,
// which the demo's Shop canvas shows too.
const stands = document.querySelectorAll<HTMLElement>("[data-stand]");
onListChange((name) => {
  if (name !== "Stock") return;
  for (const stand of stands) repaint(stand, standHtml(lists.Stock!, stand.dataset.stand!));
});
for (const stand of stands)
  stand.addEventListener("click", (event) => {
    const button = (event.target as Element).closest<HTMLElement>("[data-sell]");
    if (!button) return;
    const index = Number(button.dataset.sell);
    step(`Stock/${index}/2`, -1);
    for (const each of stands) each.children[index]?.toggleAttribute("data-sold", true);
  });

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
choices(document.querySelector<HTMLElement>(".thread"));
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
