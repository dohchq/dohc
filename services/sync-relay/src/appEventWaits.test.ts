import { afterEach, expect, it, vi } from "vitest";
import { createAppEventWaits } from "./appEventWaits";
import { hasRelayWriteObservers } from "./relayWriteChanges";

afterEach(() => {
  vi.useRealTimers();
});

const watching = (...datasetIds: string[]) => ({
  workspaceId: "w",
  since: datasetIds.map((datasetId) => ({ datasetId, revision: 1 })),
  holdMs: 20_000,
});

it("caps parked polls per link grant and per signed-in person, and hears writes only while one waits", async () => {
  const storage = {};
  const waits = createAppEventWaits(storage, () => 1, {
    maxTotal: 8,
    maxPerGroup: 8,
    maxPerActor: 2,
  });
  const stop = new AbortController();
  const wait = (actor: string, ...datasetIds: string[]) =>
    waits.wait({ ...watching(...datasetIds), actor, signal: stop.signal });
  const held = [wait("link:g", "d"), wait("link:g", "d", "e")];
  expect(hasRelayWriteObservers(storage)).toBe(true);
  await expect(wait("link:g", "e")).rejects.toMatchObject({ code: "link_read_rate_limited" });
  const others = [wait("named:w:ana", "d", "e"), wait("named:w:ana", "e")];
  await expect(wait("named:w:ana", "d")).rejects.toMatchObject({
    code: "link_read_rate_limited",
  });
  stop.abort();
  await Promise.all([...held, ...others]);
  expect(hasRelayWriteObservers(storage)).toBe(false);
});
