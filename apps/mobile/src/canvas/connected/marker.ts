import { Layout, marker } from "@dohc/workspace-contracts/canvas";
import { PHONE_READS } from "@dohc/workspace-contracts/phone-reads";
import { z } from "zod";
import { parse, type Model } from "../../server/api";
import { ServerError, type ServerClient } from "../../server/client";
import type { View } from "../../server/workspaceData";
import { operation } from "../../server/workspaceReads";

const Marker = z.union([
  z.object({ status: z.literal("ready"), layout: Layout }),
  z.object({ status: z.enum(["invalid", "missing"]) }),
]);
type Marker = Model<typeof Marker>;

// The relay admits four visits per caller. Leave two for the listings and Room,
// including when a feed reset refreshes every observed marker together.
const queues = new WeakMap<ServerClient, { active: number; waiting: (() => void)[] }>();
async function limited<T>(client: ServerClient, signal: AbortSignal, read: () => Promise<T>) {
  const queue = queues.get(client) ?? { active: 0, waiting: new Array<() => void>() };
  queues.set(client, queue);
  if (queue.active < 2) queue.active++;
  else await new Promise<void>((resume) => queue.waiting.push(resume));
  try {
    if (signal.aborted) throw new ServerError("cancelled");
    return await read();
  } finally {
    const next = queue.waiting.shift();
    if (next) next();
    else queue.active--;
  }
}

export function canvasView(id: string, objectId: string): View<Marker> {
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
  return {
    id: `canvas:${id}:${objectId}`,
    ownerOnly: true,
    liveOnly: true,
    codec: Marker,
    affectedBy: ({ files }) =>
      files !== undefined && (files.length === 0 || files.includes(objectId)),
    carry: (before, next) =>
      before && JSON.stringify(before) === JSON.stringify(next) ? before : next,
    read: (client, workspaceId, signal) =>
      limited(client, signal, () =>
        operation(client, workspaceId, "readText", { path }, decode, signal),
      ),
  };
}
