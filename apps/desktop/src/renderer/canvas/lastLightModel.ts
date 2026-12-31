import type { PortableStory } from "./portableStory";
import type { StoryFile } from "./storyFiles";
import type { Point } from "./types";

type Card = Pick<DOMRect, "left" | "top" | "right" | "bottom">;

// Pointer events can skip whole cards. Clip the segment to each card and
// use the entry times, so a fast right-to-left sweep reads right to left.
export function crossedCards(cards: readonly Card[], from: Point, to: Point) {
  const hits: { index: number; at: number }[] = [];
  for (const [index, { left, top, right, bottom }] of cards.entries()) {
    if (left >= right || top >= bottom) continue;
    let enter = 0;
    let exit = 1;
    function crosses(start: number, end: number, low: number, high: number) {
      if (start === end) return low <= start && start <= high;
      const a = (low - start) / (end - start);
      const b = (high - start) / (end - start);
      enter = Math.max(enter, Math.min(a, b));
      exit = Math.min(exit, Math.max(a, b));
      return enter <= exit;
    }
    if (crosses(from.x, to.x, left, right) && crosses(from.y, to.y, top, bottom))
      hits.push({ index, at: enter });
  }
  return hits.sort((a, b) => a.at - b.at).map((hit) => hit.index);
}

// Positions refer to one prepared snapshot, never titles or live placements.
// In the existing reader, no exits means walk the stops in file order.
export function lastLightCopy(source: PortableStory, files: StoryFile[], order: readonly number[]) {
  const story: PortableStory = {
    title: source.title,
    start: 0,
    stops: order.map((index) => {
      const { title, body } = source.stops[index]!;
      return { title, body, exits: [] };
    }),
  };
  return { story, files: order.map((index) => files[index]!) };
}
