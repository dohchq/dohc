import { expect, it, vi } from "vitest";
import { editorHoldsDraft } from "./pendingEditorDrafts";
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

it("sends a live page's own edits before main moves it, and no other page's", async () => {
  const page = (path: string, refused = false) => {
    let pending = true;
    const flush = vi.fn(async () => void (pending = false));
    const unregister = registerYDocDelivery({
      target: { workspaceId: "home", path },
      pending: () => pending,
      refused: () => refused,
      flush,
    });
    return { flush, unregister };
  };
  const [plan, other, lost] = [
    page("Trips/Plan.md"),
    page("Trips/Other.md"),
    page("Lost.md", true),
  ];
  try {
    const holds = (path: string, save: boolean) =>
      editorHoldsDraft({ workspaceId: "home", path, save });
    expect(await holds("Trips/Plan.md", false)).toBe(true);
    expect(plan.flush).not.toHaveBeenCalled();
    expect(await holds("trips/plan.md", true)).toBe(false);
    expect(plan.flush).toHaveBeenCalledOnce();
    expect(other.flush).not.toHaveBeenCalled();
    // Main refused these edits, so they are only in Recovery.
    expect(await holds("Lost.md", true)).toBe(true);
    expect(await holds("Lost.md", false)).toBe(true);
  } finally {
    for (const { unregister } of [plan, other, lost]) unregister();
  }
});
