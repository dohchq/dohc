import React from "react";

/** Master viewBox aspect ratio (96 x 104). */
const MARK_RATIO = 104 / 96;

/** The drop-lobe path, shared so favicon/icon generators can reuse it. */
export const DOHC_LOBE_PATH =
  "M48 10C62.5 10 73 19.5 73 33C73 37.9 71.6 41.3 69.5 45Q68.8 46.3 70.1 47C80.1 52.3 86 61.6 86 73C86 88.6 74 99.5 57.5 99.5C46.4 99.5 37.7 95.6 26 87.4L16 80.4Q12.1 77.7 10.9 73.1C8 62.6 8.2 53.2 10.5 44C15.6 23.6 29.6 10 48 10Z";

/** The datum dot, shared with favicon/icon generators. */
export const DOHC_DOT = { cx: 38, cy: 57.5, r: 10 } as const;

/**
 * The bare drop-lobe mark. Inherits `color` for both stroke and dot.
 */
export function DohcMark({
  size = 32,
  className = "",
  title = "dohc",
}: {
  size?: number;
  className?: string;
  title?: string;
}) {
  return (
    <svg
      width={size}
      height={Math.round(size * MARK_RATIO)}
      viewBox="0 0 96 104"
      role="img"
      aria-label={title}
      className={className}
    >
      <path
        d={DOHC_LOBE_PATH}
        fill="none"
        stroke="currentColor"
        strokeLinejoin="round"
        strokeWidth="9"
      />
      <circle cx={DOHC_DOT.cx} cy={DOHC_DOT.cy} r={DOHC_DOT.r} fill="currentColor" />
    </svg>
  );
}
