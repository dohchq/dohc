// The car tows the computers past the valley. Click it to stop, and again to drive on.

export function startRoad(root: HTMLElement) {
  if (!matchMedia("(prefers-reduced-motion: no-preference)").matches) return;
  const car = root.querySelector<HTMLButtonElement>(".car")!;
  let speed = 1;
  let target = 1;
  let frame = 0;
  let last = 0;
  const parts = () =>
    root
      .getAnimations({ subtree: true })
      .filter((each) => ["past", "wheels", "bump"].includes((each as CSSAnimation).animationName));
  /** Brakes or pulls away over about half a second. */
  const change = (now: number) => {
    const step = Math.max(0, now - last) / 500;
    last = now;
    speed = target ? Math.min(1, speed + step) : Math.max(0, speed - step);
    for (const part of parts()) part.playbackRate = speed;
    if (speed !== target) frame = requestAnimationFrame(change);
  };
  car.disabled = false;
  car.addEventListener("click", () => {
    target = 1 - target;
    car.ariaLabel = target ? "Stop the car" : "Start the car";
    cancelAnimationFrame(frame);
    last = performance.now();
    frame = requestAnimationFrame(change);
  });
}
