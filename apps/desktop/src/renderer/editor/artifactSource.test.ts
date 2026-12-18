import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
vi.mock("yjs", async (original) => {
  const actual = await original<typeof import("yjs")>();
  return { ...actual, encodeStateAsUpdate: vi.fn(actual.encodeStateAsUpdate) };
});
function witnessedDoc() {
  const doc = new Y.Doc();
  for (const key of [
    "dohcMarkdownSource",
    "dohcMarkdownSourceSha256",
    "dohcMarkdownSourceProjectionSha256",
  ])
    doc.getMap("meta").set(key, "plain");
  return doc;
}

class TestWorker {
  static instances: TestWorker[] = [];
  onerror: (() => void) | null = null;
  onmessage: ((message: { data: unknown }) => void) | null = null;
  postMessage = vi.fn();
  terminate = vi.fn();
  constructor() {
    TestWorker.instances.push(this);
  }
}
beforeEach(() => {
  vi.resetModules();
  TestWorker.instances = [];
  vi.stubGlobal("Worker", TestWorker);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("rejects pending requests on a worker failure and starts a fresh worker on retry", async () => {
  const { projectArtifactSource } = await import("./artifactSource");
  const doc = witnessedDoc();
  const pending = projectArtifactSource(doc);
  const refused = expect(pending).rejects.toThrow("Source projection worker failed");
  TestWorker.instances[0]!.onerror!();
  await refused;
  expect(TestWorker.instances[0]!.terminate).toHaveBeenCalledOnce();
  const retry = projectArtifactSource(doc);
  const worker = TestWorker.instances[1]!;
  const request = worker.postMessage.mock.calls[0]![0];
  worker.onmessage!({ data: { id: request.id, markdown: "Retried" } });
  expect(await retry).toBe("Retried");
  doc.destroy();
});

it("bounds a worker that never responds", async () => {
  vi.useFakeTimers();
  const { projectArtifactSource } = await import("./artifactSource");
  const doc = witnessedDoc();
  const pending = projectArtifactSource(doc);
  const refused = expect(pending).rejects.toThrow("Source projection timed out");
  await vi.advanceTimersByTimeAsync(15_000);
  await refused;
  expect(TestWorker.instances[0]!.terminate).toHaveBeenCalledOnce();
  doc.destroy();
});
