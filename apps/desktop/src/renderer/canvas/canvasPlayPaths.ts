import type { PlayEdge } from "./canvasPlayModel";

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
function combineSteps(steps: PlayEdge[]): PlayEdge[] {
  const groups = Map.groupBy(steps, ({ from, to }) => JSON.stringify([from, to]));
  return [...groups.values()].map((group) => {
    const first = group[0]!;
    if (group.length === 1) return first;
    const labels = new Set(group.map((step) => step.label).filter(Boolean));
    return labels.size ? { ...first, label: [...labels].join(" / ") } : first;
  });
}

export function comparePaths(a: PlayEdge[], b: PlayEdge[], start?: string) {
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
