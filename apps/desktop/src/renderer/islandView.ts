// Workshop Island's world and its camera's start, the south landing, in world pixels.
export const WORLD = { width: 704, height: 528 };
const START = { x: 200, y: 440 };

/** The game's scale and top-left world corner for a canvas box, as examples/workshop-island picks them. */
export function islandView(width: number, height: number, dpr: number) {
  const scale = Math.max(1, Math.round(Math.max(2, Math.min(4, Math.floor(width / 300))) * dpr));
  const corner = (size: number, world: number, start: number) => {
    const shown = Math.round(size * dpr) / scale;
    return Math.round(Math.max(0, Math.min(world - shown, start - shown / 2)));
  };
  return {
    scale,
    left: corner(width, WORLD.width, START.x),
    top: corner(height, WORLD.height, START.y),
  };
}
