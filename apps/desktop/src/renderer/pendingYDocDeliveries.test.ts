import { expect, it } from "vitest";
import {
  hasPendingYDocDeliveries,
  registerYDocDelivery,
  settleYDocDeliveries,
} from "./pendingYDocDeliveries";
it("holds exit when a checkpoint cannot land", async () => {
  const unregister = registerYDocDelivery({
    pending: () => true,
    flush: async () => {
      throw Error("disk full");
    },
  });
  try {
    expect(await settleYDocDeliveries()).toBe(false);
    expect(hasPendingYDocDeliveries()).toBe(true);
  } finally {
    unregister();
  }
});
