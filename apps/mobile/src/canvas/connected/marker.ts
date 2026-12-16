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
const queues = new WeakMap<ServerClient, Promise<void>[]>();
function limited<T>(client: ServerClient, signal: AbortSignal, read: () => Promise<T>) {
  const queue = queues.get(client) ?? [Promise.resolve(), Promise.resolve()];
  queues.set(client, queue);
  const result = queue.shift()!.then(() => {
    if (signal.aborted) throw new ServerError("cancelled");
    return read();
  });
  queue.push(
    result.then(
      () => undefined,
      () => undefined,
    ),
  );
  return result;
}

export function canvasView(id: string, objectId: string): View<Marker> {
  const path = marker(id);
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
        operation<Marker>(
          client,
          workspaceId,
          "readText",
          { path },
          (result) => {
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
          },
          signal,
        ),
      ),
  };
}
