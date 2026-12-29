// A shop page on your canvas and on a customer's phone. A reservation on the phone
// turns up in the list on the canvas. The HTML holds the first one finished.

import { arrive, scene } from "./stage.ts";

export function startShop(root: HTMLElement) {
  const { motion, get, after, stop } = scene(root);
  const form = get<HTMLFormElement>(".phone");
  const name = get<HTMLInputElement>("input");
  const button = get<HTMLButtonElement>(".phone button");
  const done = get(".phone-done");
  const rows = get("tbody");
  const counts = root.querySelectorAll<HTMLElement>("[data-left]");
  let left = parseInt(counts[0]!.textContent!, 10);

  const count = () => {
    for (const each of counts) each.textContent = left ? `${left} left` : "Sold out";
    button.disabled = name.disabled = !left;
  };
  const reserve = (who: string) => {
    stop();
    delete root.dataset.playing;
    left--;
    count();
    done.textContent = done.dataset.says!;
    const row = rows.querySelector("tr")!.cloneNode(true) as HTMLElement;
    row.querySelector("td")!.textContent = who;
    row.dataset.new = "";
    delete rows.querySelector<HTMLElement>("[data-new]")?.dataset.new;
    root.dataset.played = "";
    after(motion ? 450 : 0, () => rows.append(row));
    after(2600, () => (done.textContent = ""));
  };
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!left || root.dataset.playing !== undefined) return;
    reserve(name.value.trim() || "You");
    name.value = "";
  });
  if (!motion) return;

  // Take the first reservation back, then make it on the phone.
  const first = rows.querySelector<HTMLElement>("[data-new]")!;
  const who = first.querySelector("td")!.textContent!;
  first.remove();
  left++;
  count();
  arrive(form, 0.6, () => {
    // Already yours.
    if (rows.children.length > 2 || document.activeElement === name) return;
    root.dataset.playing = "";
    let ms = 700;
    for (let i = 1; i <= who.length; i++) after((ms += 130), () => (name.value = who.slice(0, i)));
    after((ms += 500), () => (root.dataset.playing = "press"));
    after(ms + 220, () => {
      name.value = "";
      reserve(who);
    });
  });
  // Clicking into the name ends the run and leaves the field to you.
  name.addEventListener("focus", () => {
    if (root.dataset.playing === undefined) return;
    name.value = "";
    reserve(who);
  });
}
