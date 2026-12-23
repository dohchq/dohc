import { expect, it, vi } from "vitest";
import { deferred } from "../testing/deferred";
import {
  createReceivedShareAcquisition,
  createReceivedShareStore,
  listReceivedInventory,
} from "./receivedShareStore";
import { createTestScratch } from "./testTemp";

const row = (shareId: string) => ({
  shareId,
  grantId: `grant-${shareId}`,
  granterUserId: "owner",
  granterEmail: "owner@test.dev",
  generation: 1,
  createdAtMs: 1,
  genericChatWritable: false,
  selector: { paths: ["Notes"], versionId: null },
  access: "view" as const,
});
const empty = { ok: true, received: [], removed: [] };

it("assembles over 1,000 shares and removals, schema-parsing away secrets on every page", async () => {
  const get = vi.fn(async (path: string) =>
    path.includes("cursor=")
      ? {
          ok: true,
          received: [{ ...row("s-1000"), bearerUrl: "secret" }],
          removed: [
            {
              shareId: "s-1001",
              grantId: "ended",
              removedAtMs: 2,
              message: "Removed",
              credentials: "secret",
            },
          ],
        }
      : {
          ok: true,
          received: Array.from({ length: 1000 }, (_, i) => ({
            ...row(`s-${String(i).padStart(4, "0")}`),
            token: "secret",
          })),
          removed: [],
          nextCursor: "c 1",
        },
  );
  const current = vi.fn();
  const result = await listReceivedInventory(get, current);
  expect(result.received).toHaveLength(1001);
  expect(result.removed).toHaveLength(1);
  expect(JSON.stringify(result)).not.toContain("secret");
  expect(get.mock.calls.map(([path]) => path)).toEqual([
    "/sync/shares?received=true",
    "/sync/shares?received=true&cursor=c%201",
  ]);
  expect(current).toHaveBeenCalledTimes(4);
});

it("keeps which included lists ended, so access answers leave them out", async () => {
  const selector = { paths: ["canvas-1"], versionId: null, collections: ["Contacts", "Tasks"] };
  const { received } = await listReceivedInventory(
    async () => ({
      ...empty,
      received: [{ ...row("s"), selector, endedCollections: ["Tasks"] }],
    }),
    () => undefined,
  );
  expect(received).toEqual([expect.objectContaining({ selector, endedCollections: ["Tasks"] })]);
});

it("stops paging when the credential generation or account changes while a response is pending", async () => {
  for (const change of ["generation", "account"]) {
    const pending = deferred<unknown>();
    const entered = deferred<void>();
    let current = true;
    const get = vi.fn(async () => {
      entered.resolve();
      return pending.promise;
    });
    const directory = await createTestScratch("received-account-paging-");
    const store = createReceivedShareStore(directory);
    const previous = { userId: "recipient", relayUrl: "https://relay.test", generation: 1 };
    let scope = previous;
    const onLive = vi.fn();
    const acquisition = createReceivedShareAcquisition({
      store,
      scope: () => scope,
      onLive,
      logError: vi.fn(),
      list: () =>
        listReceivedInventory(get, () => {
          if (!current) throw new Error("Session changed");
        }),
    });
    const refresh = acquisition.refresh();
    await entered.promise;
    current = false;
    scope = { ...previous, generation: 2, ...(change === "account" ? { userId: "other" } : {}) };
    acquisition.credentialsChanged(scope);
    pending.resolve({ ...empty, received: [row("s")], nextCursor: "next" });
    await refresh;
    expect(get).toHaveBeenCalledOnce();
    expect(onLive).not.toHaveBeenCalled();
    expect(store.read(previous)).toBeNull();
    expect(acquisition.observation().freshness).toBe("unknown");
  }
});
