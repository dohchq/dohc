import ferry from "./ferry.jpg";
import lemons from "./lemons.jpg";
import night from "./night.jpg";
import "./paper.css";

export type Print = { id: string; name: string; priceCents: number; remaining: number };

export const artwork: Record<string, { src: string; alt: string; story: string }> = {
  ferry: {
    src: ferry,
    alt: "A white ferry cutting through indigo waves beneath a vermilion sun",
    story: "At six the ferry turns for home. For a minute the wake is the same colour as the sky.",
  },
  lemons: {
    src: lemons,
    alt: "Three lemons with sweeping green leaves on a blue and white plate",
    story:
      "From the tree behind the bakery. I drew the leaves first, before the kitchen filled with the smell of peel.",
  },
  night: {
    src: night,
    alt: "A black cat on a rooftop, silhouetted against the full moon",
    story:
      "The rooftops belong to her as soon as the lamps come on. She lets me stay until the moon clears the chimneys.",
  },
};

export function price(cents: number) {
  return "$" + (cents / 100).toFixed(cents % 100 ? 2 : 0);
}

export function Mark() {
  return (
    <svg viewBox="0 0 48 40" width="42" height="35" aria-hidden="true">
      <path fill="#e34121" d="M6 21a18 18 0 0 1 36 0Z" />
      {[22, 29, 36].map((y) => (
        <path
          key={y}
          transform={`translate(0 ${y})`}
          stroke="currentColor"
          strokeWidth="3.5"
          fill="none"
          d="M1 0q6-5 12 0t11 0t11 0t12 0"
        />
      ))}
    </svg>
  );
}

export function Refresh({ reload, loading }: { reload(): void; loading: boolean }) {
  return (
    <button
      className="refresh"
      aria-label="Refresh stock"
      title="Refresh stock"
      disabled={loading}
      onClick={reload}
    >
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M20 10a8 8 0 1 0-.7 6M20 4v6h-6" />
      </svg>
    </button>
  );
}

export function Stock({ left }: { left: number }) {
  return (
    <span className={left < 2 ? "stock low" : "stock"}>
      {left === 0 ? "Sold out" : left === 1 ? "Last one" : left + " left"}
    </span>
  );
}
