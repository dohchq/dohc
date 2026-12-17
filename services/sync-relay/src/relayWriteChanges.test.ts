import { expect, it, vi } from "vitest";
import { notifyRelayWrite, observeRelayWrites } from "./relayWriteChanges";

it("names the documents coalesced writes were limited to, and none once any write was not", async () => {
  const storage = {},
    observed = vi.fn();
  const a = {
      workspaceId: "workspace",
      mainVersionId: "main",
      objectId: "a",
      lineageClaimId: "lineage",
    },
    b = { ...a, objectId: "b" };
  const stop = observeRelayWrites(storage, observed);
  notifyRelayWrite(storage, a);
  notifyRelayWrite(storage, b);
  notifyRelayWrite(storage, { ...a });
  await new Promise<void>(queueMicrotask);
  expect(observed).toHaveBeenLastCalledWith([a, b]);
  notifyRelayWrite(storage, a);
  notifyRelayWrite(storage);
  notifyRelayWrite(storage, b);
  await new Promise<void>(queueMicrotask);
  expect(observed).toHaveBeenLastCalledWith(undefined);
  expect(observed).toHaveBeenCalledTimes(2);
  stop();
});
