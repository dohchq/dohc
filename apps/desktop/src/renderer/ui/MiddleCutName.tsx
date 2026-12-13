import type { ReactNode } from "react";

// A name on one line, cut in the middle when it is too long: its start gives
// way behind an "…", and its end never shrinks. CSS does the cut, so a row
// measures nothing on render or scroll.
//
// The two parts are two boxes, and Chromium reads two boxes as two words. The
// caller names its row with the whole name in `aria-label`.

// The end keeps the name's last five characters before its extension. Five
// hold a copy number such as " (2)", a version such as "-v12", or a short
// last word.
const KEPT_END = 5;

// An extension is a last dot that does not start the name or a path's last
// part, then 1 to 15 characters with no dot, slash, or space.
// "code-workspace" has 14. A longer suffix would make an end too wide to fit
// and too rigid to shrink.
const EXTENSION = /(?<=[^/])\.[^./\s]{1,15}$/;

const SPACE = /\s/;
const LETTERS = new Intl.Segmenter();

export function splitName(name: string, keepFrom?: number): { start: string; end: string } {
  const extension = EXTENSION.exec(name);
  const extensionStart = extension ? extension.index : name.length;
  const base = name.slice(0, extensionStart);
  // Keep accented letters and joined emoji whole, including beside a space.
  const stem = /[^\x00-\x7f]/.test(base)
    ? Array.from(LETTERS.segment(base), ({ segment }) => segment)
    : Array.from(base);
  let cut = Math.max(0, stem.length - KEPT_END);
  // A short match near the version should stay visible with it in Quick Open.
  if (keepFrom !== undefined && name.length - keepFrom <= 20) {
    let offset = extensionStart;
    for (let i = stem.length; i > 0 && offset > keepFrom;) {
      offset -= stem[--i]!.length;
      cut = Math.min(cut, i);
    }
  }
  // Each part drops a space at its own edge, so the cut moves left until no
  // space touches it. The end then keeps its spaces inside, where they show
  // as they do in one line.
  while (cut > 0 && (SPACE.test(stem[cut - 1]!) || SPACE.test(stem[cut]!))) cut -= 1;
  return {
    start: stem.slice(0, cut).join(""),
    end: stem.slice(cut).join("") + name.slice(extensionStart),
  };
}

export function MiddleCutName(props: {
  name: string;
  keepFrom?: number | undefined;
  renderPart?: (part: string, offset: number) => ReactNode;
}) {
  const { start, end } = splitName(props.name, props.keepFrom);
  const part = props.renderPart ?? ((text: string) => text);
  if (!start) return <span className="min-w-0 flex-1 truncate">{part(end, 0)}</span>;
  return (
    <span className="flex min-w-0 flex-1 overflow-hidden whitespace-nowrap">
      <span data-name-start="" className="min-w-0 truncate">
        {part(start, 0)}
      </span>
      <span data-name-end="" className="shrink-0">
        {part(end, start.length)}
      </span>
    </span>
  );
}
