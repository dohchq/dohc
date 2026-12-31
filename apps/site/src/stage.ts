// What every scene needs, on the home page and the Drive page.

export function scene(root: HTMLElement) {
  let timers: ReturnType<typeof setTimeout>[] = [];
  return {
    motion: matchMedia("(prefers-reduced-motion: no-preference)").matches,
    get: <T extends Element = HTMLElement>(selector: string) => root.querySelector<T>(selector)!,
    after: (ms: number, run: () => void) => void timers.push(setTimeout(run, ms)),
    stop() {
      timers.forEach(clearTimeout);
      timers = [];
    },
  };
}

export function arrive(target: Element, threshold: number, run: () => void) {
  const arrival = new IntersectionObserver(
    ([entry]) => {
      if (!entry!.isIntersecting) return;
      arrival.disconnect();
      run();
    },
    { threshold },
  );
  arrival.observe(target);
}

/** A browser works on every frame of an animation, even one far off screen. These wait
    until their part of the page is near. */
export function restWhenAway(selector: string) {
  const nearby = new IntersectionObserver(
    (entries) => {
      for (const { target, isIntersecting } of entries)
        target.toggleAttribute("data-away", !isIntersecting);
    },
    { rootMargin: "100px" },
  );
  for (const part of document.querySelectorAll(selector)) nearby.observe(part);
}
