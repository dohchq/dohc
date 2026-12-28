export type Extent = { readonly y: number; readonly height: number };
export type WaitingRoom = { readonly row: string; readonly inset: number };

export const STAGE_PAD = 24;
export const WIDGET_PAD = 16;
export const WIDGET_ICON = 24;

/** Whether enough of a row shows to have been looked at: half of it, or half the screen for a taller one. */
export const onScreen = (row: Extent, screen: Extent) =>
  screen.height > 0 &&
  row.height > 0 &&
  Math.min(row.y + row.height, screen.y + screen.height) - Math.max(row.y, screen.y) >=
    Math.min(row.height, screen.height) / 2;

/** Aim for the top of the Room, where its question shows, even beside a much taller card. */
export function roomJump(
  waiting: WaitingRoom | null,
  screen: Extent & { rows: ReadonlyMap<string, Extent> },
) {
  if (!waiting || screen.height <= 0) return null;
  const row = screen.rows.get(waiting.row);
  if (!row || row.height <= waiting.inset) return null;
  const y = row.y + waiting.inset;
  const heading = { y: y + WIDGET_PAD, height: WIDGET_ICON };
  if (onScreen(heading, screen)) return null;
  return {
    edge: heading.y < screen.y ? "up" : "down",
    y: Math.max(0, y - STAGE_PAD),
  } as const;
}
