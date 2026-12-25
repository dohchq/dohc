let recorded: Element[] = [];

/**
 * Collects what shakes, as jsdom has no animations. A shake runs on until the next call, so an element
 * can shake only once in each.
 */
export function recordShakes(): Element[] {
  const shaken: Element[] = [];
  recorded = shaken;
  Element.prototype.animate = function (this: Element, frames: Keyframe[]) {
    if (frames.some((frame) => frame.translate === "-3px")) shaken.push(this);
    return {
      get playState() {
        return recorded === shaken ? "running" : "finished";
      },
      cancel() {},
      finished: Promise.resolve(),
    } as never;
  } as never;
  return shaken;
}
