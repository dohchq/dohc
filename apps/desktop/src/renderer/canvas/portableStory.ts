// A reader gets plain content and local indices. A workspace path, placement
// identifier or work reference never needs to travel to follow an arrow.
export interface PortableStory {
  title: string;
  stops: StoryStop[];
  start: number;
}

export interface StoryStop {
  title: string;
  body: { kind: "note"; markdown: string } | { kind: "image"; url: string };
  exits: { to: number; label?: string }[];
}
