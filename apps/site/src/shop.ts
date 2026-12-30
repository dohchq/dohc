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
  const first = rows.querySelector<HTMLElement>("[data-new]")!;
  const who = first.querySelector("td")!.textContent!;
  let left = parseInt(counts[0]!.textContent!, 10);

  const count = () => {
    for (const each of counts) each.textContent = left ? `${left} left` : "Sold out";
    button.disabled = name.disabled = !left;
  };
  const clear = () => {
    done.textContent = "";
    done.ariaHidden = null;
  };
  const reserve = (who: string, byYou = true) => {
    stop();
    delete root.dataset.playing;
    left--;
    // Screen readers hear about your own reservation, not the one that plays by itself.
    if (!byYou) done.ariaHidden = "true";
    done.textContent = done.dataset.says!;
    if (!left && form.contains(document.activeElement)) done.focus();
    count();
    const row = rows.querySelector("tr")!.cloneNode(true) as HTMLElement;
    row.querySelector("td")!.textContent = who;
    row.dataset.new = "";
    delete rows.querySelector<HTMLElement>("[data-new]")?.dataset.new;
    root.dataset.played = "";
    rows.append(row);
    if (left) after(2600, clear);
  };
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!left) return;
    reserve(root.dataset.playing === undefined ? name.value.trim() || "You" : who);
    name.value = "";
  });
  // Once you've used the form, nothing plays in it.
  let yours = form.contains(document.activeElement) || name.value !== "";
  for (const use of ["focusin", "input", "submit"])
    form.addEventListener(
      use,
      () => {
        yours = true;
        if (done.ariaHidden) clear();
      },
      { capture: use === "submit" },
    );

  if (!motion || yours) return;

  // Take the first reservation back, then make it on the phone.
  first.remove();
  left++;
  count();
  arrive(form, 0.6, () => {
    if (yours) return;
    root.dataset.playing = "";
    let ms = 700;
    for (let i = 1; i <= who.length; i++) after((ms += 130), () => (name.value = who.slice(0, i)));
    after((ms += 500), () => (root.dataset.playing = "press"));
    after(ms + 220, () => {
      name.value = "";
      reserve(who, false);
    });
  });
  // Clicking into the name ends the run and leaves the field to you.
  name.addEventListener("focus", () => {
    if (root.dataset.playing === undefined) return;
    name.value = "";
    reserve(who, false);
  });
}
