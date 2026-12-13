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
    <span className="absolute inset-x-5.5 top-4.5 -bottom-2 flex flex-col gap-1.75 rounded-md border border-line bg-bg dark:border-ink/25 p-3">
      <span className="mb-0.75 h-2 w-[55%] rounded-full bg-ink/55" />
      <span className="h-1.25 rounded-full bg-line dark:bg-ink/25" />
      <span className="h-1.25 w-4/5 rounded-full bg-line dark:bg-ink/25" />
      <span className="h-1.25 rounded-full bg-line dark:bg-ink/25" />
      <span className="h-1.25 w-3/5 rounded-full bg-line dark:bg-ink/25" />
    </span>
  ),
  collection: (
    <span className="absolute inset-x-4 top-4.5 -bottom-1.5 grid auto-rows-[17px] grid-cols-[1.4fr_1fr_1fr] overflow-hidden rounded-md border border-line bg-bg dark:border-ink/25">
      {CELLS.map((cell, index) => (
        <span
          key={index}
          className={`relative border-b border-line dark:border-ink/20 ${index % 3 === 2 ? "" : "border-r"} ${cell === "head" ? "bg-hue-teal/15" : ""}`}
        >
          {cell === "text" ? (
            <span className="absolute top-1.5 left-1.5 h-1.25 w-3/5 rounded-full bg-line dark:bg-ink/25" />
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
    <span className="absolute inset-x-5 top-4.5 -bottom-1.5 overflow-hidden rounded-md border border-line bg-bg dark:border-ink/25">
      <span className="flex h-3.5 items-center gap-0.75 border-b border-line dark:border-ink/20 px-1.5">
        <span className="size-1.25 rounded-full bg-line dark:bg-ink/25" />
        <span className="size-1.25 rounded-full bg-line dark:bg-ink/25" />
        <span className="size-1.25 rounded-full bg-line dark:bg-ink/25" />
      </span>
      <span className="mx-auto mt-3 flex w-[70%] flex-col gap-1.5">
        <span className="h-2.5 rounded-sm border border-line dark:border-ink/25" />
        <span className="h-2.5 rounded-sm border border-line dark:border-ink/25" />
        <span className="h-3 w-1/2 rounded bg-hue-amber/85" />
      </span>
    </span>
  ),
};

export function PageLandscape() {
  return (
    <svg
      aria-hidden
      viewBox="0 0 520 176"
      preserveAspectRatio="xMaxYMax meet"
      className="pointer-events-none size-full"
    >
      {/* Daylight and moonlight share a horizon. */}
      <g className="dark:hidden">
        <circle cx="335" cy="66" r="36" className="fill-hue-rust/80" />
        <path className="fill-panel/85" d="M252 49h79l-50 3zm26 7h48l-29 2zm71 13h94l-47 3h-60z" />
        <path
          fill="none"
          className="stroke-muted"
          strokeLinecap="round"
          strokeWidth="1.8"
          d="M168 52q9-1 13 6 4-9 14-10m12-8q7 0 10 5 2-7 9-9m-25 29q5 0 8 4 2-6 8-6"
        />
      </g>
      <g className="hidden dark:block">
        <circle cx="335" cy="59" r="28" className="fill-accent" />
        <path
          className="fill-ink/70"
          d="m248 26 1 5 5 1-5 1-1 5-1-5-5-1 5-1zm153 7 1 4 4 1-4 1-1 4-1-4-4-1 4-1zm-236 20 1 3 3 1-3 1-1 3-1-3-3-1 3-1z"
        />
        <path
          className="stroke-hue-blue"
          strokeWidth="2"
          strokeLinecap="round"
          d="M194 37h.1m17 22h.1m83-32h.1m85 28h.1m73-39h.1m-178 34h.1m-140 17h.1m91-49h.1m150-7h.1"
        />
      </g>
      <path
        className="fill-hue-teal/15 dark:fill-hue-blue/30"
        d="m51 134 50-21 24-2 34-17 17 4 30-20 11 2 19-14 17 6 12 10 18 5 43 20 41-15 13 2 50-33 25-2 65-46v121Z"
      />
      <path
        className="fill-bg/90 dark:fill-hue-blue/65"
        d="m191 99 15-21 11 2 19-14 17 6 12 10 18 5 12 6-29-5-17-9 5 11-8-6-10-15-9 15-4-5-8 9-7-4Z"
      />
      <path
        className="fill-hue-teal/35 dark:fill-hue-indigo/30"
        d="M35 134q67-9 102-25l22-1 27-12 27 6 30-6 29 4 53 14 45-4 55-25 13 2 82-56v103Z"
      />
      <path
        className="fill-panel/75"
        d="m112 108 77 1-38 3h-51zm58 6h99l-29 2h-57zm131 1 70-3 24 2-81 4Z"
      />
      <path
        className="fill-hue-teal/75 dark:fill-bg/55"
        d="M70 134q65-5 94-13l67 4 40-6 16 3 58-7 38-14 19-1 39-20 24-18 55-22v94Z"
      />
      <path
        className="fill-hue-teal/20 dark:fill-hue-blue/25"
        d="M50 134h470v42H0l74-6 132-6-137-3 110-6-60-2 16-2 120-5-128-3-46-2 84-3z"
      />
      <path
        className="fill-panel"
        d="m142 137 84-1-14 2zm6 21 92-3-14 3zm59 8 62-4 15 2zm-153 7 163-4-43 4zm308-31 88-2-26 4Z"
      />
      <path
        className="fill-hue-rust/65 dark:fill-accent/85"
        d="M310 134h51l-13 2h-29zm-5 6 57-2-16 3zm15 5h31l-12 2h-32zm-26 8 81-3-15 3zm27 6 41-3-7 2-49 3zm-19 10 58-4-14 3z"
      />
      {/* A boat and its reflection. */}
      <path className="fill-accent" d="m249 142 36-2-6 6h-24zm21-35 1 34h-2z" />
      <path
        className="fill-bg dark:fill-hue-blue"
        d="m267 108-1 30-18 1q13-13 19-31m6 7 10 22h-10z"
      />
      <path className="fill-accent/50" d="m250 149 31-1-6 3zm11 5h16l-8 2zm-3 6h11l-6 2z" />
      <g className="fill-accent dark:fill-bg">
        <path d="m305 176 72-11-35-2 56-5-24-4 41-6-68-8 55-7 36-22 82-56v121Z" />
        {[
          [405, 136, 22],
          [419, 131, 31],
          [426, 128, 23],
          [437, 124, 48],
          [452, 118, 42],
          [462, 111, 66],
          [474, 105, 46],
          [485, 98, 80],
          [498, 98, 64],
          [515, 91, 86],
        ].map(([x, y, h]) => (
          <path
            key={x}
            transform={`translate(${x} ${y}) scale(${h / 100})`}
            d="M-2 3v-19l-19 4 10-15-7 2 10-18-7 4 10-22-6 4 8-26-3 4 6-21 7 25-4-4 9 24-6-4 10 22-8-5 10 20-8-5 13 18-21-7V3Z"
          />
        ))}
      </g>
    </svg>
  );
}
