import { historyCursor, historyPageFields } from "../testing/historyPageFixture";
import { describe, expect, it, vi } from "vitest";
import { sharedViewHistory } from "./sharedViewHistory";

type Store = Parameters<typeof sharedViewHistory>[0];
type Page = Awaited<ReturnType<Store["listHistoryPage"]>>;

describe("sharedViewHistory", () => {
  it("lists and opens only the share store's text moments", async () => {
    const text = { id: "moment-1", path: "notes/plan.md", momentOrder: 1 };
    const page = {
      activeVersion: { id: "main" },
      ...historyPageFields,
      moments: [text],
      nextCursor: null,
      latestMomentOrder: 1,
      protectedMoments: [{ id: "secret-1", path: "private/key.md" }],
    } as unknown as Page;
    const store = { listHistoryPage: vi.fn(async () => page), getMoment: vi.fn(async () => null) };
    const history = sharedViewHistory(store, "shared-workspace");

    expect(await history.listMoments({ limit: 5 })).toEqual({
      moments: [{ ...text, protected: false }],
      nextCursor: null,
      latestMomentOrder: 1,
      activeVersionId: "main",
      ...historyPageFields,
    });
    expect(store.listHistoryPage).toHaveBeenCalledWith({
      workspaceId: "shared-workspace",
      limit: 5,
    });
    expect(await history.readMoment("secret-1")).toBeNull();
    expect(store.getMoment).toHaveBeenCalledWith({
      workspaceId: "shared-workspace",
      momentId: "secret-1",
    });
    await expect(
      history.listMoments({ objectId: "object-1", limit: 1, cursor: historyCursor(8) }),
    ).resolves.toMatchObject({ moments: [{ ...text, protected: false }] });
    expect(store.listHistoryPage).toHaveBeenLastCalledWith({
      workspaceId: "shared-workspace",
      versionId: "main",
      objectId: "object-1",
      limit: 1,
      cursor: historyCursor(8),
    });
  });
});
