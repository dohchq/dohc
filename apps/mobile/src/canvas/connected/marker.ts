import { Layout, marker } from "@dohc/workspace-contracts/canvas";
import { PHONE_READS } from "@dohc/workspace-contracts/phone-reads";
import { z } from "zod";
import { parse, type Model } from "../../server/api";
import { ServerError, type ServerClient } from "../../server/client";
import { asked, type Turn } from "../../server/readLane";
import type { View } from "../../server/workspaceData";
import { operation } from "../../server/workspaceReads";

const Marker = z.union([
  z.object({ status: z.literal("ready"), layout: Layout }),
  z.object({ status: z.enum(["invalid", "missing"]) }),
]);
export type Marker = Model<typeof Marker>;

// The relay admits four visits per caller (COPY_READS_AT_ONCE). Leave two for the listings and Room,
// including when a feed reset refreshes every observed marker together.
interface Queue {
  active: number;
  readonly holds: Set<object>;
  waiting: { readonly path: string; start(): void }[];
}
const queues = new WeakMap<ServerClient, Queue>();
function queueOf(client: ServerClient): Queue {
  const queue = queues.get(client) ?? { active: 0, holds: new Set(), waiting: [] };
  queues.set(client, queue);
  return queue;
}
function drain(queue: Queue) {
  while (queue.holds.size === 0 && queue.active < 2) {
    const next = queue.waiting.shift();
    if (!next) return;
    queue.active++;
    next.start();
  }
}
async function limited<T>(
  client: ServerClient,
  path: string,
  signal: AbortSignal,
  read: () => Promise<T>,
) {
  const queue = queueOf(client);
  await new Promise<void>((start) => {
    queue.waiting.push({ path, start });
    drain(queue);
  });
  try {
    if (signal.aborted) throw new ServerError("cancelled");
    return await read();
  } finally {
    queue.active--;
    drain(queue);
  }
}

/** While saved listings are being confirmed, layouts wait, so a tap on the drawing still finds a free visit. */
export function holdMarkers(client: ServerClient, by: object, held: boolean) {
  const queue = queueOf(client);
  if (held) queue.holds.add(by);
  else queue.holds.delete(by);
  drain(queue);
}

/** Reads this canvas's layout next: someone is waiting for it. */
export function readMarkerFirst(client: ServerClient, id: string) {
  const first = (path: string) => Number(path === marker(id));
  queueOf(client).waiting.sort((a, b) => first(b.path) - first(a.path));
}

/** Reads one layout. The canvas's own reads also wait among the other layouts, through `canvasView`. */
export function readLayout(
  client: ServerClient,
  workspaceId: string,
  id: string,
  signal: AbortSignal,
  turn: Turn,
) {
  const path = marker(id);
  function decode(result: unknown): Marker | null {
    const answer = parse(PHONE_READS.readText, result);
    if (!answer) return null;
    // The relay deliberately gives absent and hidden paths the same answer.
    if (!answer.ok) return { status: answer.refusal ? "invalid" : "missing" };
    if (answer.path !== path) return { status: "invalid" };
    try {
      const layout = parse(Layout, JSON.parse(answer.text));
      if (layout?.id === id) return { status: "ready", layout };
    } catch {}
    return { status: "invalid" };
  }
  return operation(client, workspaceId, "readText", { path }, decode, signal, turn);
}

export function canvasView(id: string, objectId: string): View<Marker> {
  return {
    id: `canvas:${id}:${objectId}`,
    mustConfirm: true,
    codec: Marker.refine((value) => value.status !== "ready" || value.layout.id === id),
    affectedBy: ({ files }) =>
      files !== undefined && (files.length === 0 || files.includes(objectId)),
    carry: (before, next) =>
      before && JSON.stringify(before) === JSON.stringify(next) ? before : next,
    read: (client, workspaceId, signal, turn = asked()) =>
      limited(client, marker(id), signal, () => readLayout(client, workspaceId, id, signal, turn)),
  };
}
