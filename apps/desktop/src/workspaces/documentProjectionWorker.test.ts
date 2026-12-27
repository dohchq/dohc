import { afterEach, expect, it, vi } from "vitest";
import { createDocumentProjectionWorker } from "./documentProjection";

const sent: string[] = [];
vi.mock("node:worker_threads", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    Worker: class extends EventEmitter {
      unref() {}
      async terminate() {}
      postMessage({ id, request }: { id: number; request: { kind: string } }) {
        sent.push(request.kind);
        // Each read takes eight seconds. An admitted seed never answers.
        if (request.kind === "read-settled") {
          setTimeout(() => this.emit("message", { id, ok: true, result: "read" }), 8_000);
        }
      }
    },
  };
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  sent.length = 0;
});

it.each([1, 2])("counts time behind %i reads toward the note seed deadline", async (reads) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  vi.stubGlobal(Symbol.for("dohc.workspaceEngineClient.defaultRichdocSeedBuilder"), undefined);
  const projection = createDocumentProjectionWorker();
  const read = () => projection.run({ kind: "read-settled", markdown: "read" });
  const earlier = Array.from({ length: reads }, read);
  const seed = projection.run({ kind: "seed", markdown: "note", clients: { seedClientId: 1 } });
  const timedOut = seed.catch((error: Error) => ({
    message: error.message,
    at: performance.now(),
  }));
  const later = read();

  await vi.advanceTimersByTimeAsync(12_000);
  expect(await timedOut).toEqual({
    message: "dohc stopped preparing the note after 12 s. Try again.",
    at: 12_000,
  });
  await vi.advanceTimersByTimeAsync(12_000);
  expect(await Promise.all([...earlier, later])).toEqual(Array(reads + 1).fill("read"));
  // After two reads the seed expired in the queue and must never reach the worker.
  expect(sent).toEqual(["read-settled", reads === 1 ? "seed" : "read-settled", "read-settled"]);
});
