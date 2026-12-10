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

it("joins an idle proof, reuses its answer, and invalidates on every document update", async () => {
  const { projectArtifactSource } = await import("./artifactSource");
  const doc = witnessedDoc();
  const idle = projectArtifactSource(doc);
  const opening = projectArtifactSource(doc);
  const worker = TestWorker.instances[0]!;
  expect(worker.postMessage).toHaveBeenCalledTimes(1);
  const request = worker.postMessage.mock.calls[0]![0];
  worker.onmessage!({ data: { id: request.id, markdown: "Verified" } });
  expect(await idle).toBe("Verified");
  expect(await opening).toBe("Verified");
  expect(await projectArtifactSource(doc)).toBe("Verified");
  expect(worker.postMessage).toHaveBeenCalledTimes(1);
  doc.getMap("meta").set("dohcMarkdownSource", "forged");
  const changed = projectArtifactSource(doc);
  expect(worker.postMessage).toHaveBeenCalledTimes(2);
  const next = worker.postMessage.mock.calls[1]![0];
  worker.onmessage!({ data: { id: next.id, markdown: "Canonical" } });
  expect(await changed).toBe("Canonical");
  doc.destroy();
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

it.each(["plain < text", "plain & text", "[x]: hidden"])(
  "never snapshots or starts a worker for guarded source %s",
  async (source) => {
    vi.useFakeTimers();
    const { prepareArtifactSource, projectArtifactSource } = await import("./artifactSource");
    const doc = witnessedDoc();
    doc.getMap("meta").set("dohcMarkdownSource", source);
    vi.mocked(Y.encodeStateAsUpdate).mockClear();
    expect(prepareArtifactSource(doc)).toBeUndefined();
    await projectArtifactSource(doc);
    expect(Y.encodeStateAsUpdate).not.toHaveBeenCalled();
    expect(TestWorker.instances).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    doc.destroy();
  },
);

it("drops a closed note's proof, so the next note does not wait behind it", async () => {
  const { projectArtifactSource } = await import("./artifactSource");
  const a = witnessedDoc(),
    b = witnessedDoc();
  const left = projectArtifactSource(a);
  const refused = expect(left).rejects.toThrow("The document closed");
  const opened = projectArtifactSource(b);
  const old = TestWorker.instances[0]!;
  const sent = old.postMessage.mock.calls[1]![0];
  a.destroy();
  await refused;
  expect(old.terminate).toHaveBeenCalledOnce();
  const replacement = TestWorker.instances[1]!;
  expect(replacement.postMessage).toHaveBeenCalledOnce();
  const resent = replacement.postMessage.mock.calls[0]![0];
  expect(resent.id).toBe(sent.id);
  expect(resent.snapshot).toEqual(sent.snapshot);
  replacement.onmessage!({ data: { id: resent.id, markdown: "Opened" } });
  expect(await opened).toBe("Opened");
  await expect(projectArtifactSource(a)).rejects.toThrow("The document closed");
  expect(TestWorker.instances).toHaveLength(2);
  b.destroy();
});
