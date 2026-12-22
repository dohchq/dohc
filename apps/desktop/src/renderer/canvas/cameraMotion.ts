import { EASE, MOTION, prefersReducedMotion } from "../reducedMotion";
import type { Camera, Point } from "./types";

export interface CameraMotion {
  from: Camera;
  to: Camera;
  duration: number;
  // A flick coasts on its own, so any input stops it. A glide is going where the person asked.
  flick: boolean;
  ease(progress: number): number;
}

export type PanSample = Point & { at: number };

const FRAME_MS = 1000 / 60;

// Speeds are in pixels per millisecond.
const FLICK = {
  // Release speed comes from the pan's last moments, not its average.
  windowMs: 80,
  // Holding still this long before release means stop here.
  pauseMs: 50,
  minElapsedMs: 8,
  minSpeed: 0.15,
  maxSpeed: 4,
  decayMs: 260,
  restSpeed: 0.02,
};

const [x1, y1, x2, y2] = EASE.settle.match(/[\d.]+/g)!.map(Number) as [
  number,
  number,
  number,
  number,
];
const bezier = (a: number, b: number, u: number) =>
  3 * (1 - u) ** 2 * u * a + 3 * (1 - u) * u ** 2 * b + u ** 3;

// EASE.settle, for a camera that also paints the dots, the ink and the zoom label.
export function settle(progress: number): number {
  if (progress <= 0) return 0;
  if (progress >= 1) return 1;
  let low = 0;
  let high = 1;
  for (let i = 0; i < 20; i++) {
    const u = (low + high) / 2;
    if (bezier(x1, x2, u) < progress) low = u;
    else high = u;
  }
  return bezier(y1, y2, (low + high) / 2);
}

export function glide(from: Camera, to: Camera): CameraMotion | null {
  if (prefersReducedMotion() || (from.x === to.x && from.y === to.y && from.zoom === to.zoom))
    return null;
  return { from, to, duration: MOTION.move, flick: false, ease: settle };
}

export function addSample(samples: PanSample[], sample: PanSample) {
  samples.push(sample);
  while (sample.at - samples[0]!.at > FLICK.windowMs) samples.shift();
}

export function flick(
  from: Camera,
  samples: readonly PanSample[],
  releasedAt: number,
): CameraMotion | null {
  const recent = samples.filter((s) => releasedAt - s.at <= FLICK.windowMs);
  const first = recent[0];
  const last = recent.at(-1);
  if (!first || !last || releasedAt - last.at > FLICK.pauseMs || prefersReducedMotion())
    return null;
  const elapsed = last.at - first.at;
  if (elapsed < FLICK.minElapsedMs) return null;
  const measured = Math.hypot(last.x - first.x, last.y - first.y) / elapsed;
  if (measured < FLICK.minSpeed) return null;
  const { decayMs, restSpeed } = FLICK;
  const speed = Math.min(measured, FLICK.maxSpeed);
  const distance = decayMs * (speed - restSpeed);
  const duration = decayMs * Math.log(speed / restSpeed);
  const scale = distance / (measured * elapsed);
  return {
    from,
    to: {
      ...from,
      x: from.x + (last.x - first.x) * scale,
      y: from.y + (last.y - first.y) * scale,
    },
    duration,
    flick: true,
    ease: (progress) => (1 - Math.exp((-progress * duration) / decayMs)) / (1 - restSpeed / speed),
  };
}

// The first frame counts as one frame in, so it already moves.
export const motionStart = (firstFrame: number) => firstFrame - FRAME_MS;

export function cameraAt(motion: CameraMotion, elapsed: number): Camera {
  const { from, to } = motion;
  if (elapsed >= motion.duration) return to;
  const eased = motion.ease(Math.max(0, elapsed) / motion.duration);
  const ratio = to.zoom / from.zoom;
  // Zoom by equal ratios, and tie the pan to it so the point being zoomed at stays put.
  const zoom = from.zoom * ratio ** eased;
  const along = Math.abs(ratio - 1) < 1e-6 ? eased : (zoom - from.zoom) / (to.zoom - from.zoom);
  return {
    x: from.x + (to.x - from.x) * along,
    y: from.y + (to.y - from.y) * along,
    zoom,
  };
}
