import { splitName } from "./MiddleCutName";

// A name cut in its middle as Files cuts it, so its end stays. The two parts
// read as two words, so the caller names its row or heading with the whole
// name in `aria-label`.
export function NameLine(props: { name: string; title?: string; className?: string }) {
  const { start, end } = splitName(props.name);
  return (
    <span className={`flex min-w-0 overflow-hidden ${props.className ?? ""}`} title={props.title}>
      <span className="truncate">{start || props.name}</span>
      {start && <span className="shrink-0 whitespace-pre">{end}</span>}
    </span>
  );
}
