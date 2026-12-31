/**
 * Moves the camera so every widget on the open canvas is in view. On a phone
 * the canvas keeps its size and scrolls sideways instead.
 *
 * The build also inlines this function's source beside the demo so the first
 * canvas is in place before scripts load, so it must not use anything outside
 * its own body.
 */
export function fitCanvas(shell: HTMLElement): void {
  const plane = shell.querySelector<HTMLElement>(".cx-plane");
  if (!plane) return;
  let [x, y, zoom] = [16, 62, 1];
  // The phone layout needs no measuring, so the page can still be loading here.
  if (!matchMedia("(max-width: 720px)").matches) {
    let [left, top, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const card of plane.querySelectorAll<HTMLElement>(".cx-card")) {
      const [cx, cy, cw, ch] = ["--x", "--y", "--w", "--h"].map((name) =>
        Number(card.style.getPropertyValue(name)),
      ) as [number, number, number, number];
      left = Math.min(left, cx);
      top = Math.min(top, cy);
      right = Math.max(right, cx + cw);
      bottom = Math.max(bottom, cy + ch);
    }
    if (left === Infinity) [left, top, right, bottom] = [0, 0, 1, 1];
    const width = shell.clientWidth - 72;
    const height = shell.clientHeight - 152;
    zoom = Math.min(1.15, width / (right - left), height / (bottom - top));
    x = 36 + (width - (right - left) * zoom) / 2 - left * zoom;
    y = 70 + (height - (bottom - top) * zoom) / 2 - top * zoom;
  }
  plane.dataset.camera = [x, y, zoom].join(" ");
  plane.style.transform = `translate(${x}px, ${y}px) scale(${zoom})`;
  const stage = plane.parentElement!;
  stage.style.setProperty("--cx", x + "px");
  stage.style.setProperty("--cy", y + "px");
  stage.style.setProperty("--cz", String(zoom));
  const output = shell.querySelector(".cx-zoom output");
  if (output) output.textContent = Math.round(zoom * 100) + "%";
}
