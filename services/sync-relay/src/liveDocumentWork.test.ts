import { expect, it, vi } from "vitest";
import { LiveDocumentWork } from "./liveDocumentWork.js";

it("serializes one document while allowing unrelated documents to progress", async () => {
  const work = new LiveDocumentWork(),
    signal = new AbortController().signal,
    release = Promise.withResolvers<void>(),
    next = vi.fn(async () => "fresh");
  const first = work.run("a", signal, () => release.promise);
  const second = work.run("a", signal, next);
  expect(next).not.toHaveBeenCalled();
  expect(await work.run("b", signal, async () => "other")).toBe("other");
  release.resolve();
  await first;
  expect(await second).toBe("fresh");
  expect(work.busy("a")).toBe(false);
});
