import { startCanvas } from "./canvas/canvas.ts";
import { home } from "./canvas/content.ts";
import { startFiles } from "./files.ts";
import { startOvernight } from "./overnight.ts";
import { startDesk, startFriend, startGarage } from "./scenes.ts";

const overnight = document.querySelector<HTMLElement>(".overnight");
if (overnight) startOvernight(overnight);
startGarage(document.querySelector<HTMLElement>(".under")!);
startDesk(document.querySelector<HTMLElement>(".folder")!);
const shell = document.querySelector<HTMLElement>(".cx");
if (shell) startFiles(shell, startCanvas(shell, home));
startFriend(document.querySelector<HTMLElement>(".afternoon")!);

// A browser works on every frame of an animation, even one far off screen. These wait
// until their part of the page is near.
const nearby = new IntersectionObserver(
  (entries) => {
    for (const { target, isIntersecting } of entries)
      target.toggleAttribute("data-away", !isIntersecting);
  },
  { rootMargin: "100px" },
);
for (const part of document.querySelectorAll(
  ".hero, .demo-section, .under, .overnight, .folder, .nightfall",
))
  nearby.observe(part);

// The wall of examples slides with the page. Once the keyboard reaches a card,
// its row holds still and scrolls to it.
document.querySelector(".wall")?.addEventListener("focusin", (event) => {
  const card = event.target as HTMLElement;
  if (!card.matches(":focus-visible")) return;
  card.closest("ul")!.toggleAttribute("data-held", true);
  card.closest("li")!.scrollIntoView({ block: "nearest", inline: "center", behavior: "instant" });
});
