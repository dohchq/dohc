import type { ReactNode } from "react";

// The kinds a person can make from the start surface. Files go by their kind
// registry id.
export type StartKind = "app" | "markdown" | "collection" | "drawing";

const CELLS = [
  "head",
  "head",
  "head",
  "text",
  "tag",
  "text",
  "text",
  "tag",
  "text",
  "text",
  "text",
  "text",
  "text",
  "tag",
  "text",
] as const;

// The picture on each start tile: a sketch of what the kind holds once made.
// Decorative; the tile's label names it.
export const START_TILE_ART: Record<StartKind, ReactNode> = {
  markdown: (
    <span className="absolute inset-x-5.5 top-4.5 -bottom-2 flex flex-col gap-1.75 rounded-md border border-line bg-bg p-3">
      <span className="mb-0.75 h-2 w-[55%] rounded-full bg-ink/55" />
      <span className="h-1.25 rounded-full bg-line" />
      <span className="h-1.25 w-4/5 rounded-full bg-line" />
      <span className="h-1.25 rounded-full bg-line" />
      <span className="h-1.25 w-3/5 rounded-full bg-line" />
    </span>
  ),
  collection: (
    <span className="absolute inset-x-4 top-4.5 -bottom-1.5 grid auto-rows-[17px] grid-cols-[1.4fr_1fr_1fr] overflow-hidden rounded-md border border-line bg-bg">
      {CELLS.map((cell, index) => (
        <span
          key={index}
          className={`relative border-b border-line ${index % 3 === 2 ? "" : "border-r"} ${cell === "head" ? "bg-hue-teal/15" : ""}`}
        >
          {cell === "text" ? (
            <span className="absolute top-1.5 left-1.5 h-1.25 w-3/5 rounded-full bg-line" />
          ) : null}
          {cell === "tag" ? (
            <span className="absolute inset-x-1.5 top-1.25 h-1.75 rounded-full bg-hue-teal/35" />
          ) : null}
        </span>
      ))}
    </span>
  ),
  drawing: (
    <svg
      viewBox="0 0 160 112"
      fill="none"
      strokeWidth={2.2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className="absolute inset-0 size-full"
    >
      <circle cx={54} cy={52} r={20} className="stroke-hue-plum" />
      <g className="stroke-ink opacity-55">
        <rect x={92} y={34} width={38} height={30} rx={4} />
        <path d="M74 54 L90 50" />
        <path d="M84 46 L90 50 L85 56" />
      </g>
      <path d="M40 86 C 60 76, 80 96, 112 82" className="stroke-hue-plum" />
    </svg>
  ),
  app: (
    <span className="absolute inset-x-5 top-4.5 -bottom-1.5 overflow-hidden rounded-md border border-line bg-bg">
      <span className="flex h-3.5 items-center gap-0.75 border-b border-line px-1.5">
        <span className="size-1.25 rounded-full bg-line" />
        <span className="size-1.25 rounded-full bg-line" />
        <span className="size-1.25 rounded-full bg-line" />
      </span>
      <span className="mx-auto mt-3 flex w-[70%] flex-col gap-1.5">
        <span className="h-2.5 rounded-sm border border-line" />
        <span className="h-2.5 rounded-sm border border-line" />
        <span className="h-3 w-1/2 rounded bg-hue-amber/85" />
      </span>
    </span>
  ),
};

export function PageLandscape() {
  return (
    <svg
      aria-hidden
      viewBox="0 0 480 160"
      preserveAspectRatio="xMaxYMax meet"
      className="pointer-events-none absolute inset-y-0 right-0 hidden h-full w-[70%] @xs:block"
    >
      <circle cx="297" cy="57" r="29" className="fill-hue-rust/75" />
      <path
        className="fill-panel/80"
        d="M240 50h55l-28 2h-41zm28 6h45l-15 1h-45zM324 38h72l-45 2h-35z"
      />
      <path
        className="fill-hue-teal/10"
        d="M20 119 90 91l14 2 38-18 16 5 28-11 27 9 10-2 37 14 20-10 10 2 56-30 18 5 56-36 60 0v102Z"
      />
      <path
        className="fill-hue-teal/20"
        d="M10 126 65 111l22-3 44-17 12 3 20-4 60-31 13 5 6 8 36 13 21 13 47-17 25-3 29-16 80-22v87Z"
      />
      <path className="fill-bg/60" d="m184 79 39-20 13 5 6 8 13 5-16-2-8-5-1 4-9-10-12 11 2-5z" />
      <path
        className="fill-hue-teal/35"
        d="M70 120q50-9 83-20l26 1 28-10 26-3 23 6 18 1 32 12 22-7 60-6 92-19v50Z"
      />
      <path
        className="fill-hue-teal/65"
        d="m180 121 50-8 25-1 16-4 33-2 37-16 18-3 34-22 22-6 65-42v106Z"
      />
      <path className="fill-panel" d="M0 121h480v39H0z" />
      <path
        className="fill-hue-teal/20"
        d="M95 121h385v39H0l55-6 119-4-61-2 52-5 76-4-175-3 86-3 62-5-117-3z"
      />
      <path
        className="fill-panel"
        d="M147 125h102l-22 2zm56 9h126l-69 3zm-75 10h150l-123 3zm48 10h149l-71 2z"
      />
      <path
        className="fill-hue-rust/45"
        d="M263 122h62l-38 2zm15 5h50l-17 2h-27zm-10 5h43l-23 1zm18 7h38l-33 2zm-5 7h22l-17 1z"
      />
      <g className="fill-accent dark:fill-hue-teal dark:opacity-75">
        <path d="M255 160c32-5 53-7 79-14l-29-4 52-7-20-3 26-9-57-3 48-7 45-14 38-21 43-12v94Z" />
        {[
          [357, 115, 19],
          [371, 112, 28],
          [380, 110, 20],
          [395, 107, 40],
          [407, 104, 26],
          [419, 95, 53],
          [433, 94, 44],
          [446, 90, 68],
          [461, 88, 53],
          [476, 84, 92],
        ].map(([x, y, h]) => (
          <path
            key={x}
            transform={`translate(${x} ${y}) scale(${h / 100})`}
            d="M-2 3v-19l-19 4 10-15-7 2 10-18-7 4 10-22-6 4 8-26-3 4 6-21 7 25-4-4 9 24-6-4 10 22-8-5 10 20-8-5 13 18-21-7V3Z"
          />
        ))}
      </g>
      <path
        fill="none"
        className="stroke-muted"
        strokeLinecap="round"
        strokeWidth="1.6"
        d="M123 51q8 0 11 6 3-7 11-9m5-10q6 1 8 5 3-5 8-6m-4 21q4 0 6 3 2-4 7-5"
      />
    </svg>
  );
}
