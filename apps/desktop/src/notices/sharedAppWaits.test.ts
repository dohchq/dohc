import { expect, it, vi } from "vitest";
import type { ListedGrant, RosterListing } from "@dohc/automation-executor/roster-listing";
import type { AppPublicationCandidate } from "@dohc/security-contract/app-publication";
import { createTestScratch } from "../workspaces/testTemp";
import { AppWaitsError } from "../workspaces/appApproval";
import { createNoticeStore } from "./noticeStore";
import { createSharedAppWaits } from "./sharedAppWaits";

const canvas = "11111111-2222-4333-8444-555555555555";
const grant = (grantId: string, recipientEmail: string | null) =>
  ({
    grantId,
    recipientEmail,
    recipientUserId: "u",
    status: "active",
    selector: { paths: [`canvas-${canvas}`], versionId: null },
  }) as unknown as ListedGrant;

const opened = async (directory?: string) => {
  const kept = directory ?? (await createTestScratch("shared-app-waits-"));
  const store = createNoticeStore({
    directory: kept,
    session: async () => null,
    installId: () => "install-laptop",
    onChanged: vi.fn(),
  });
  let listing: RosterListing | null = {
    grants: [grant("ana", "ana@example.test"), grant("ben", null)],
    links: [],
    formerGrants: [],
    endedGrants: [],
  };
  const waits = createSharedAppWaits({
    store: () => store,
    shares: () => listing,
    canvasTitle: async () => "Team plan",
  });
  const app = { appRoot: "apps/board", capabilities: [] } as unknown as AppPublicationCandidate;
  const refused = new AppWaitsError("Only a person can.", app, ["use Stock"]);
  return {
    kept,
    store,
    ask: (grantId: string | null, live: string | null = null, reference?: string) =>
      waits.ask("w", refused, { grantId, live, reference }),
    list: async (next: RosterListing | null) => {
      listing = next;
      await waits.sharesListed("w");
    },
    settle: waits.settle,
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

it("drops the row of a person who left, and none while it can't read the shares", async () => {
  const h = await opened();
  await h.ask(null);
  await h.ask("ana", null, "ref");
  await h.list(null);
  expect(await h.bodies()).toEqual([ANA, LINK]);
  await h.list({ grants: [grant("ben", null)], links: [], formerGrants: [], endedGrants: [] });
  expect(await h.bodies()).toEqual([LINK]);
  // Without the person's canvas there is no place to open.
  await h.ask("ana", null, "ref");
  expect(await h.bodies()).toEqual([LINK]);
});
