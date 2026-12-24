import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import type { FilesRequest } from "./workspaceFilesWorker";
import { createWorkspaceFilesWorker } from "./workspaceFilesWorker";

const threads = vi.hoisted(() => [] as unknown[]);
vi.mock("node:worker_threads", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    Worker: class extends EventEmitter {
      posted: { id: number; request: FilesRequest }[] = [];
      held = false;
      constructor() {
        super();
        threads.push(this);
      }
      ref() {
        this.held = true;
      }
      unref() {
        this.held = false;
      }
      postMessage(message: { id: number; request: FilesRequest }) {
        this.posted.push(message);
      }
      terminate = async () => 0;
    },
  };
});

it("answers a lookup of named files while a walk of the whole home runs", async () => {
  const reader = createWorkspaceFilesWorker();
  const walk = reader.list("home");
  const next = reader.list("home", { path: "Notes" });
  const lookup = reader.list("home", { paths: ["Notes/a.md"] });
  await vi.waitFor(() => expect(threads).toHaveLength(1));
  const thread = threads[0] as EventEmitter & {
    posted: { id: number; request: FilesRequest }[];
    held: boolean;
  };
  // The second walk waits for the first. The lookup waits for neither.
  await vi.waitFor(() => expect(thread.posted).toHaveLength(2));
  const [first, named] = thread.posted;
  expect(named!.request).toMatchObject({ scope: { paths: ["Notes/a.md"] } });

  const file = { path: "Notes/a.md", kind: "file" as const };
  thread.emit("message", { id: named!.id, result: { files: [file], folders: [] } });
  expect(await lookup).toEqual({ files: [file], folders: [] });
  // The walk still keeps the thread alive.
  expect(thread.held).toBe(true);

  thread.emit("message", { id: first!.id, result: { files: [], folders: [] } });
  await walk;
  await vi.waitFor(() => expect(thread.posted).toHaveLength(3));
  thread.emit("message", { id: thread.posted[2]!.id, result: { files: [], folders: [] } });
  await next;
  expect(thread.held).toBe(false);
  await reader.dispose();
});
