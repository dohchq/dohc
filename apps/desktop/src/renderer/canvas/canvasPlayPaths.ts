import type { PlayEdge } from "./canvasPlayModel";

// The label also names the source note. Only the advice belongs in a new page.
export type PlayStep = PlayEdge & { reason?: string };
export type PlayPath = {
  sources: [string, string];
  from: string;
  destination: string;
  edges: PlayStep[];
};

// Breadth first, once per source and once together. Layout order in Play
// isn't evidence of a connection, even when neither note has usable links.
function distances(edges: readonly PlayEdge[], start: string, blocked?: ReadonlySet<string>) {
  const exits = new Map<string, string[]>();
  for (const edge of edges) {
    // For the next choice, work backwards from the destination without
    // crossing the trail. A detour may work even if it isn't the shortest.
    const from = blocked ? edge.to : edge.from;
    const to = blocked ? edge.from : edge.to;
    if (blocked?.has(to)) continue;
    const next = exits.get(from);
    if (next) next.push(to);
    else exits.set(from, [to]);
  }
  const hops = new Map([[start, 0]]);
  for (const [id, distance] of hops) {
    for (const next of exits.get(id) ?? []) {
      if (!hops.has(next)) hops.set(next, distance + 1);
    }
  }
  return hops;
}

// Ordinary Play presents one choice per destination. Keep the advice
// from both notes when they describe the same step.
function combineSteps(steps: PlayStep[]): PlayStep[] {
  const groups = Map.groupBy(steps, ({ from, to }) => JSON.stringify([from, to]));
  return [...groups.values()].map((group) => {
    const first = group[0]!;
    if (group.length === 1) return first;
    const labels = new Set(group.map((step) => step.label).filter(Boolean));
    const reasons = new Set(group.map((step) => step.reason).filter(Boolean));
    return {
      ...first,
      ...(labels.size > 0 && { label: [...labels].join(" / ") }),
      ...(reasons.size > 0 && { reason: [...reasons].join(" / ") }),
    };
  });
}

export function comparePaths(a: PlayStep[], b: PlayStep[], start?: string) {
  const edges = combineSteps([...a, ...b]);
  const incoming = new Set(edges.map((edge) => edge.to));
  const from = start ?? edges.find((edge) => !incoming.has(edge.from))?.from ?? edges[0]?.from;
  if (!from) return;
  const first = distances(a, from);
  const second = distances(b, from);
  const together = distances(edges, from);
  const needsBoth = (id: string) => together.has(id) && !first.has(id) && !second.has(id);
  const destinations = [...together.keys()].slice(1);
  const suggested = destinations.find(needsBoth) ?? destinations.at(-1);
  return { from, edges, first, second, together, needsBoth, suggested };
}

// Keep the exact walk after Back or Try another path. A missing step must
// never splice its neighbours together or fall back to the shortest path.
export function takenSteps(path: PlayPath, trail: readonly string[]) {
  if (
    trail.length < 2 ||
    trail[0] !== path.from ||
    trail.at(-1) !== path.destination ||
    new Set(trail).size !== trail.length
  )
    return;
  const next = new Map(trail.slice(1).map((to, i) => [trail[i]!, to]));
  const taken = new Map<string, PlayStep>();
  for (const step of path.edges) {
    if (next.get(step.from) === step.to) taken.set(step.from, step);
  }
  if (taken.size !== next.size) return;
  return [...next.keys()].map((id) => taken.get(id)!);
}

export function pathChoices(
  edges: readonly PlayEdge[],
  choices: PlayEdge[],
  destination: string,
  visited: ReadonlySet<string>,
) {
  if (visited.has(destination)) return [];
  const remaining = distances(edges, destination, visited);
  return choices
    .filter(({ to }) => remaining.has(to))
    .sort((a, b) => remaining.get(a.to)! - remaining.get(b.to)!);
}
