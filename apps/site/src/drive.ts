import { startComputers } from "./computers.ts";
import { startFriend } from "./friend.ts";
import { startRoad } from "./road.ts";
import { startShop } from "./shop.ts";
import { restWhenAway } from "./stage.ts";
import { startWaitlist } from "./waitlist.ts";

startComputers(document.querySelector<HTMLElement>(".computers")!);
startRoad(document.querySelector<HTMLElement>(".opening")!);
startFriend(document.querySelector<HTMLElement>(".afternoon")!);
startShop(document.querySelector<HTMLElement>(".evening")!);
for (const form of document.querySelectorAll<HTMLFormElement>("[data-waitlist]"))
  startWaitlist(form);
restWhenAway(".overnight, .nightfall");
