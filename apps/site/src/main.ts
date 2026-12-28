import { startCanvas } from "./canvas/canvas.ts";
import { home } from "./canvas/content.ts";
import { startOvernight } from "./overnight.ts";
import { startDesk, startFriend, startGarage } from "./scenes.ts";

const shell = document.querySelector<HTMLElement>(".cx");
if (shell) startCanvas(shell, home);
const overnight = document.querySelector<HTMLElement>(".overnight");
if (overnight) startOvernight(overnight);
startGarage(document.querySelector<HTMLElement>(".under")!);
startDesk(document.querySelector<HTMLElement>(".folder")!);
startFriend(document.querySelector<HTMLElement>(".afternoon")!);

// The wall of examples slides with the page. Once the keyboard reaches a card,
// its row holds still and scrolls to it.
document.querySelector(".wall")?.addEventListener("focusin", (event) => {
  const card = event.target as HTMLElement;
  if (!card.matches(":focus-visible")) return;
  card.closest("ul")!.toggleAttribute("data-held", true);
  card.closest("li")!.scrollIntoView({ block: "nearest", inline: "center", behavior: "instant" });
});
