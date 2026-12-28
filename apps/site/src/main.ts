import { startCanvas } from "./canvas/canvas.ts";
import { home } from "./canvas/content.ts";
import { catalogue } from "./canvas/stand.ts";
import { chooseCover, lists, onListChange } from "./canvas/store.ts";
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

  const talk = document.querySelector<HTMLElement>(".talk ol")!;
  const result = document.querySelector<HTMLElement>(".result")!;
  let reply: ReturnType<typeof setTimeout> | undefined;

  // The finished catalogue draws from the same list as the one on the canvas.
  onListChange((names) => {
    if (names.includes("Stock")) result.querySelector(".w-body")!.innerHTML = catalogue(lists);
  });
  /** Holds the chosen print up to the empty cover before it's sent. */
  const preview = () => {
    const picked = review.querySelector<HTMLInputElement>("input:checked");
    result.toggleAttribute("data-preview", Boolean(picked));
    if (!picked) return;
    const cover = result.querySelector("img")!;
    cover.srcset = "";
    cover.src = `/${lists.Stock!.art![Number(picked.value)]}-print.webp`;
  };
  review.querySelector("fieldset")!.addEventListener("change", preview);
  const say = (from: string, text: string) => {
    const line = document.createElement("li");
    line.className = "new";
    line.dataset.from = from;
    line.textContent = text;
    talk.append(line);
    return line;
  };

  const reviewing = (editing: boolean) => {
    if (editing) {
      clearTimeout(reply);
      for (const line of talk.querySelectorAll(".new")) line.remove();
    }
    result.toggleAttribute("data-waiting", editing);
    title.textContent = editing ? "Needs you" : "Answered";
    review.toggleAttribute("data-answered", !editing);
    receipt.hidden = editing;
    review.querySelector("fieldset")!.disabled = !editing;
    if (editing) preview();
    else result.removeAttribute("data-preview");
  };
  review.querySelector<HTMLButtonElement>('[type="submit"]')!.disabled = false;
  review.addEventListener("submit", (event) => {
    event.preventDefault();
    const checked = review.querySelector<HTMLInputElement>("input:checked");
    if (!checked) return;
    const index = Number(checked.value);
    chooseCover(index);
    reviewing(false);
    const print = String(lists.Stock!.rows[index]![0]);
    const words = note.value.trim();
    receipt.querySelector("#cover-confirmation")!.textContent = `${print} is on the cover.`;
    receipt.querySelector(".answer-note")!.textContent = words;
    say("you", words ? `${print}. ${words}` : print);
    const typing = say("agent", "");
    typing.classList.add("typing");
    typing.setAttribute("aria-hidden", "true");
    typing.append(...Array.from({ length: 3 }, () => document.createElement("i")));
    reply = setTimeout(() => {
      typing.remove();
      say("agent", `I’ve put ${print} on the cover.`);
    }, 1100);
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
