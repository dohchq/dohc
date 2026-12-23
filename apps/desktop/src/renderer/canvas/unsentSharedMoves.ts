// Moves on a shared canvas the server hasn't answered yet. Closing the window or opening another
// workspace ends the session they are sent in, so both wait for them.
const unsent = new Set<object>();
const waiting = new Set<() => void>();

/** `canvas` is any object that stands for one open canvas. */
export function markUnsentSharedMoves(canvas: object, pending: boolean): void {
  if (pending) unsent.add(canvas);
  else if (unsent.delete(canvas) && !unsent.size) {
    for (const done of waiting) done();
    waiting.clear();
  }
}

export const hasUnsentSharedMoves = () => unsent.size > 0;

/** Resolves once every move is answered, or after `stallMs`. */
export async function settleSharedMoves(stallMs: number): Promise<void> {
  if (!unsent.size) return;
  let stall: ReturnType<typeof setTimeout> | undefined;
  await new Promise<void>((done) => {
    waiting.add(done);
    stall = setTimeout(done, stallMs);
  });
  clearTimeout(stall);
}
