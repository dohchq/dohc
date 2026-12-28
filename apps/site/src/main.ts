import { startCanvas } from "./canvas/canvas.ts";
import { home } from "./canvas/content.ts";
import { startOvernight } from "./overnight.ts";
import { startShortlist } from "./shortlist.ts";

const shell = document.querySelector<HTMLElement>(".cx");
if (shell) startCanvas(shell, home);
const overnight = document.querySelector<HTMLElement>(".overnight");
if (overnight) startOvernight(overnight);
const shortlist = document.querySelector<HTMLElement>("#lists");
if (shortlist) startShortlist(shortlist);

// Widgets move by their title, as on a canvas. Things on the desk move from anywhere.
let front = 1;
for (const handle of document.querySelectorAll<HTMLElement>(".w > .w-head, .thing"))
  handle.addEventListener("pointerdown", (down) => {
    if (down.pointerType === "touch" || down.button !== 0) return;
    down.preventDefault();
    const widget = handle.matches(".thing") ? handle : handle.parentElement!;
    const x = Number(widget.dataset.x ?? 0) - down.clientX;
    const y = Number(widget.dataset.y ?? 0) - down.clientY;
    const move = (event: PointerEvent) => {
      widget.dataset.x = String(x + event.clientX);
      widget.dataset.y = String(y + event.clientY);
      widget.style.translate = `${widget.dataset.x}px ${widget.dataset.y}px`;
    };
    widget.style.zIndex = String(++front);
    widget.toggleAttribute("data-lift", true);
    handle.setPointerCapture(down.pointerId);
    handle.addEventListener("pointermove", move);
    handle.addEventListener(
      "lostpointercapture",
      () => {
        widget.removeAttribute("data-lift");
        handle.removeEventListener("pointermove", move);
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
    document.querySelector<HTMLElement>(".guest-view")!.dataset.level = choice.textContent;
  });
}
choices(document.querySelector<HTMLElement>(".levels"));

// The wall of examples slides with the page. Once the keyboard reaches a card,
// its row holds still and scrolls to it.
document.querySelector(".wall")?.addEventListener("focusin", (event) => {
  const card = event.target as HTMLElement;
  if (!card.matches(":focus-visible")) return;
  card.closest("ul")!.toggleAttribute("data-held", true);
  card.closest("li")!.scrollIntoView({ block: "nearest", inline: "center", behavior: "instant" });
});
