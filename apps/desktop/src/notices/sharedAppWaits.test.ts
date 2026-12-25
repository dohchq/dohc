import { expect, it, vi } from "vitest";
import type { ListedGrant, RosterListing } from "@dohc/automation-executor/roster-listing";
import type { AppPublicationCandidate } from "@dohc/security-contract/app-publication";
import type { SyncRelayConnection } from "@dohc/workspace-contracts/relay";
import { createTestScratch } from "../workspaces/testTemp";
import { AppWaitsError } from "../workspaces/appApproval";
import type { WorkspaceSummary } from "../ipc/bridgeContract";
import { agentNotices } from "./agentNotices";
import { createNoticeStore, type SettledApps } from "./noticeStore";
import { createSharedAppWaits } from "./sharedAppWaits";

const canvas = "11111111-2222-4333-8444-555555555555";
const grant = (grantId: string, recipientEmail: string | null) =>
  ({
    grantId,
    shareId: `share-${grantId}`,
    recipientEmail,
    recipientUserId: "u",
    status: "active",
    selector: { paths: [`canvas-${canvas}`], versionId: null },
  }) as unknown as ListedGrant;

const shares = (grants: string[], links: string[] = []): RosterListing => ({
  grants: grants.map((id) => grant(id, id === "ben" ? null : `${id}@example.test`)),
  links: links.map((id) => ({ grant: grant(id, null), ended: false, automationsGeneration: null })),
  formerGrants: [],
  endedGrants: [],
});

const opened = async (directory?: string) => {
  let account: string | null = "owner";
  const kept = directory ?? (await createTestScratch("shared-app-waits-"));
  const store = createNoticeStore({
    directory: kept,
    session: async () =>
      account
        ? {
            account: { key: account, userId: account, relay: {} as SyncRelayConnection },
            reachFor: () => null,
            isCurrent: () => true,
          }
        : null,
    installId: () => "install-laptop",
    onChanged: vi.fn(),
  });
  let listing: RosterListing | null = shares(["ana", "ben"]);
  const refresh = vi.fn(async (): Promise<unknown> => null);
  const canvasTitle = vi.fn(async () => "Team plan");
  const waits = createSharedAppWaits({
    store: () => store,
    shares: () => listing,
    refresh,
    canvasTitle,
  });
  const app = { appRoot: "apps/board", capabilities: [] } as unknown as AppPublicationCandidate;
  return {
    kept,
    store,
    ask: (
      grantId: string | null,
      live: string | null = null,
      reference?: string,
      wants = "use Stock",
    ) =>
      waits.ask("w", new AppWaitsError("Only a person can.", app, [wants]), {
        account: "owner",
        grantId,
        live,
        reference,
      }),
    refresh,
    canvasTitle,
    mark: waits.mark,
    list: async (next: RosterListing | null, during?: () => Promise<void>) => {
      waits.listingShares("w");
      await during?.();
      listing = next;
      await waits.sharesListed("w");
    },
    settle: (workspaceId: string, settled: SettledApps, since = waits.mark()) =>
      waits.settle(workspaceId, since, settled),
    signIn: (next: string | null) => (account = next),
    rows: async () => (await store.list()).notices,
    bodies: async () => (await store.list()).notices.map(({ body }) => body).sort(),
  };
};
const ANA = "For ana@example.test, it asks to use Stock.";
const BEN = "For someone on Team plan, it asks to use Stock.";
const LINK = "For people with the link, it asks to use Stock.";

it("keeps one row for an app's links and one for each person, beside its own approval", async () => {
  const h = await opened();
  await h.store.setAppWaits("w", "apps/board", { words: "It asks to use Stock.", request: "r" });
  for (let i = 0; i < 3; i++) {
    await h.ask(null);
    await h.ask("ana", null, "ref");
    await h.ask("ben", null, "ref");
  }
  expect(await h.bodies()).toEqual([ANA, LINK, BEN, "It asks to use Stock."]);
  const rows = await h.rows();
  expect(rows.find(({ body }) => body === ANA)).toMatchObject({
    title: "board waits for you",
    target: { path: "apps/board" },
    sharedApp: { grantId: "ana", canvas },
  });
  // Settling its approval leaves what its people wait for.
  await h.store.setAppWaits("w", "apps/board", null);
  expect(await h.bodies()).toEqual([ANA, LINK, BEN]);
  expect((await (await opened(h.kept)).rows()).map(({ body }) => body).sort()).toEqual([
    ANA,
    LINK,
    BEN,
  ]);
});

it("stays dismissed for the same request, and tells again once people have another version", async () => {
  const h = await opened();
  await h.ask("g", "p1");
  await h.store.mark(await h.rows(), "dismissed", null);
  await h.ask("g", "p1");
  expect(await h.rows()).toEqual([]);
  await h.ask("g", "p2");
  expect((await h.rows()).map(({ sharedApp }) => sharedApp?.live)).toEqual(["p2"]);
});

it("settles only this workspace's shared apps that wait no more", async () => {
  const h = await opened();
  await h.store.setAppWaits("w", "apps/board", { words: "It asks.", request: "r" });
  await h.ask(null);
  await h.ask("ana", null, "ref");
  await h.settle("v", () => true);
  expect(await h.rows()).toHaveLength(3);
  await h.settle("w", (appRoot, { grantId }) => appRoot === "apps/board" && grantId === "ana");
  expect(await h.bodies()).toEqual([LINK, "It asks."]);
});

it("drops the row of a person who left or of a link that ended, and none while it can't read the shares", async () => {
  const h = await opened();
  await h.list(shares(["ana", "ben"], ["link"]));
  await h.ask("ana", null, "ref");
  await h.ask("link");
  await h.list(null);
  await h.list(shares(["ana"], ["link"]));
  expect(await h.bodies()).toEqual([ANA, LINK]);
  await h.list(shares(["ben"], ["link"]));
  expect(await h.bodies()).toEqual([LINK]);
  await h.list(shares(["ben"], ["other"]));
  expect(await h.bodies()).toEqual([]);
  // A first publication has no link that could end.
  await h.ask(null);
  await h.list(shares([]));
  expect(await h.bodies()).toEqual([LINK]);
});

it("keeps what was asked after a listing or an answer started", async () => {
  const h = await opened();
  await h.ask("ana", null, "ref");
  const before = h.mark();
  // The same request again, so its row stays as it is.
  await h.ask("ana", null, "ref");
  await h.settle("w", () => true, before);
  expect(await h.bodies()).toEqual([ANA]);
  await h.settle("w", () => true);
  expect(await h.bodies()).toEqual([]);
  await h.ask("ana", null, "ref");
  // It comes while the answer is weighed.
  await h.settle("w", async () => {
    await h.ask("ana", null, "ref");
    return true;
  });
  expect(await h.bodies()).toEqual([ANA]);
  // The link is newer than the listing under way.
  await h.list(shares(["ana"]), () => h.ask("link"));
  expect(await h.bodies()).toEqual([ANA, LINK]);
  await h.list(shares(["ana"]));
  expect(await h.bodies()).toEqual([ANA]);
  // Rows from before a restart have no order, and settle.
  const again = await opened(h.kept);
  await again.settle("w", () => true);
  expect(await again.bodies()).toEqual([]);
});

it("leaves no row for what was settled or replaced while it read the canvas's title", async () => {
  const h = await opened();
  const titles = [1, 2, 3].map(() => Promise.withResolvers<string>());
  for (const { promise } of titles) h.canvasTitle.mockReturnValueOnce(promise);
  const settled = h.ask("ben", null, "ref");
  await h.settle("w", () => true);
  titles[0]!.resolve("Team plan");
  await settled;
  expect(await h.rows()).toEqual([]);

  const older = h.ask("ben", null, "ref");
  const newer = h.ask("ben", null, "ref", "use Orders");
  titles[2]!.resolve("Team plan");
  await newer;
  titles[1]!.resolve("Team plan");
  await older;
  expect(await h.bodies()).toEqual(["For someone on Team plan, it asks to use Orders."]);
});

it("asks once for a share made elsewhere, without holding up the agent", async () => {
  const h = await opened();
  const asked = async (listing: RosterListing | null) => {
    const answer = Promise.withResolvers<unknown>();
    h.refresh.mockReturnValueOnce(answer.promise);
    await h.ask("cai", null, "ref");
    expect(await h.rows()).toEqual([]);
    return async () => {
      if (listing) await h.list(listing);
      answer.resolve(null);
      await new Promise((done) => setImmediate(done));
    };
  };
  // The listing fails, so there is no canvas to open.
  await (
    await asked(null)
  )();
  expect(await h.rows()).toEqual([]);
  // The person got the app before the listing answered.
  const late = await asked(shares(["cai"]));
  await h.settle("w", (_app, { grantId }) => grantId === "cai");
  await late();
  expect(await h.rows()).toEqual([]);
  await h.list(shares(["ana"]));
  await (
    await asked(shares(["cai"]))
  )();
  await vi.waitFor(async () =>
    expect(await h.bodies()).toEqual(["For cai@example.test, it asks to use Stock."]),
  );
  expect(h.refresh).toHaveBeenCalledTimes(3);
});

it("leaves no row for a person who came by the canvas's link, whom Manage apps doesn't have", async () => {
  const h = await opened();
  const listing = shares(["ana", "cai"], ["link"]);
  const [ana, cai] = listing.grants!;
  await h.list({ ...listing, grants: [ana!, { ...cai!, shareId: "share-link" }] } as RosterListing);
  await h.ask("cai", null, "ref");
  await h.ask("ana", null, "ref");
  expect(await h.bodies()).toEqual([ANA]);
});

it("shows a person's address only to the account that shares with them, never to agents", async () => {
  const h = await opened();
  await h.ask("ana", null, "ref");
  const rows = await h.rows();
  expect(rows).toHaveLength(1);
  const home = { workspaceId: "w", rootPath: "/w", kind: "personal", mode: "local-first" };
  expect(agentNotices(rows, [home as WorkspaceSummary], "w")).toEqual([]);
  for (const other of ["someone-else", null]) {
    h.signIn(other);
    expect(await h.rows()).toEqual([]);
  }
  h.signIn("owner");
  expect(await h.rows()).toEqual(rows);
});

it("keeps names and addresses out of the log when a row can't be saved", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const h = await opened();
  vi.spyOn(h.store, "setAppWaits").mockRejectedValue(new Error("ana@example.test, apps/board"));
  await h.ask("ana", null, "ref");
  expect(warn.mock.calls).toEqual([["[desktop] shared app waits notice:", "Error"]]);
  warn.mockRestore();
});
