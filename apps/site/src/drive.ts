import { startComputers } from "./computers.ts";
import { startFriend } from "./friend.ts";
import { startShop } from "./shop.ts";
import { restWhenAway } from "./stage.ts";
import { startWaitlist } from "./waitlist.ts";

startComputers(document.querySelector<HTMLElement>(".computers")!);
startFriend(document.querySelector<HTMLElement>(".afternoon")!);
startShop(document.querySelector<HTMLElement>(".evening")!);
startWaitlist(document.querySelector<HTMLFormElement>("[data-waitlist]")!);
restWhenAway(".overnight, .nightfall");
