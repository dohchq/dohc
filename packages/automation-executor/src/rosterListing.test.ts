import { describe, expect, it, vi } from "vitest";
import { GENERAL_CHANNEL_WIRE_ID } from "@dohc/security-contract/chat-wire-ids";
import { checkAutomationReach, type ReachStep } from "./automationReach";
import {
  listRosterGrants,
  lookupHistoryAccounts,
  ownerRoster,
  readStoredRoster,
} from "./rosterListing";

const WORKSPACE = "ws-trip";

const facts = {
  shareId: "s-1",
  generation: 1,
  status: "active" as const,
  granterUserId: "u-owner",
  granterEmail: null,
  subjectName: null,
  sharerName: null,
};
const { granterUserId, granterEmail, ...linkFacts } = facts;

function row(overrides: Record<string, unknown> = {}) {
  return {
    ...facts,
    status: overrides.revokedAtMs ? "revoked" : "active",
    shareId: "s-1",
    workspaceId: WORKSPACE,
    grantId: "g-1",
    principalKind: "user",
    generation: 1,
    recipientUserId: "u-ana",
    recipientEmail: "ana@dohc.test",
    createdAtMs: 1,
    revokedAtMs: null,
    selector: { paths: ["Trip"], versionId: null },
    access: "edit",
    automationsGeneration: null,
    ...overrides,
  };
}

function link(overrides: Record<string, unknown> = {}) {
  return {
    ...linkFacts,
    grantId: "g-link",
    access: "edit",
    automationsGeneration: null,
    status: "active",
    selector: { paths: ["Trip"], versionId: null },
    dependents: [
      {
        grantId: "g-dep",
        recipientUserId: "u-ben",
        recipientEmail: "ben@dohc.test",
        access: "edit",
        generation: 1,
        createdAtMs: 1,
      },
    ],
    ...overrides,
  };
}

type Page = { status: number; body: unknown } | Error;

function relay(pages: Record<string, Page>) {
  return vi.fn(async (path: string) => {
    // A server that doesn't list canvas list folders, as an older one.
    const page =
      pages[path] ?? (path.endsWith("/webhooks") ? { status: 404, body: {} } : undefined);
    if (page === undefined) throw new Error(`unexpected ${path}`);
    if (page instanceof Error) throw page;
    return page.body !== null && typeof page.body === "object" && "granted" in page.body
      ? { ...page, body: { granterUserId, granterEmail, ...page.body } }
      : page;
  });
}

const unusable = {
  kind: "answered",
  listing: { grants: null, problem: { kind: "unusable-listing" } },
};
const serverDown = { status: 503, body: null };

describe("listing from the relay", () => {
  it("rejects oversized lookups and unsolicited identities", async () => {
    const get = vi.fn(async () => ({
      status: 200,
      body: {
        holders: [
          {
            grantId: "other",
            recipientUserId: "other",
            recipientEmail: "other@test.example",
            parentGrantId: "g-link",
          },
        ],
      },
    }));
    expect(
      await lookupHistoryAccounts(WORKSPACE, get, { grantIds: Array(201).fill("g"), userIds: [] }),
    ).toBeNull();
    expect(get).not.toHaveBeenCalled();
    expect(
      await lookupHistoryAccounts(WORKSPACE, get, { grantIds: ["g-dep"], userIds: [] }),
    ).toBeNull();
  });

  it("pages through share links", async () => {
    const get = relay({
      "/sync/shares?workspaceId=ws-trip": { status: 200, body: { ok: true, granted: [row()] } },
      "/sync/ws-trip/shares/links": {
        status: 200,
        body: { ok: true, links: [], nextCursor: "c 1" },
      },
      "/sync/ws-trip/shares/links?cursor=c%201": {
        status: 200,
        body: { ok: true, links: [link()] },
      },
    });
    const answer = await listRosterGrants(WORKSPACE, get);
    expect(
      answer.kind === "answered" && answer.listing.grants?.map((grant) => grant.grantId),
    ).toEqual(["g-1", "g-dep"]);
    expect(
      answer.kind === "answered" &&
        answer.listing.grants !== null &&
        answer.listing.links.map((own) => own.grant.grantId),
    ).toEqual(["g-link"]);
  });

  it("asks for the first pages together, then each later page, and encodes workspace and cursor", async () => {
    const get = relay({
      "/sync/shares?workspaceId=ws%20trip": {
        status: 200,
        body: { granted: [row({ workspaceId: "ws trip" })], nextCursor: "c 1" },
      },
      "/sync/shares?workspaceId=ws%20trip&cursor=c%201": {
        status: 200,
        body: { granted: [row({ workspaceId: "ws trip", grantId: "g-2" })] },
      },
      "/sync/ws%20trip/shares/links": { status: 200, body: { links: [] } },
    });
    const answer = await listRosterGrants("ws trip", get);
    expect(
      answer.kind === "answered" && answer.listing.grants?.map((grant) => grant.grantId),
    ).toEqual(["g-1", "g-2"]);
    expect(get.mock.calls.map(([path]) => path)).toEqual([
      "/sync/shares?workspaceId=ws%20trip",
      "/sync/ws%20trip/shares/links",
      // The canvas list folders, which this server doesn't list.
      "/sync/ws%20trip/webhooks",
      "/sync/shares?workspaceId=ws%20trip&cursor=c%201",
    ]);
  });

  it("cannot use partial, looping, malformed, or over-long granted pages", async () => {
    const first = {
      "/sync/shares?workspaceId=ws-trip": {
        status: 200,
        body: { granted: [row()], nextCursor: "c-1" },
      },
    };
    expect(
      await listRosterGrants(
        WORKSPACE,
        relay({ ...first, "/sync/shares?workspaceId=ws-trip&cursor=c-1": serverDown }),
      ),
    ).toEqual({
      kind: "unanswered",
      next: "Your server is not answering. Try again later.",
      partial: true,
    });
    expect(
      await listRosterGrants(
        WORKSPACE,
        relay({
          ...first,
          "/sync/shares?workspaceId=ws-trip&cursor=c-1": {
            status: 200,
            body: { granted: [], nextCursor: "c-1" },
          },
        }),
      ),
    ).toEqual(unusable);
    expect(
      await listRosterGrants(
        WORKSPACE,
        relay({
          "/sync/shares?workspaceId=ws-trip": {
            status: 200,
            body: { granted: [], nextCursor: null },
          },
        }),
      ),
    ).toEqual(unusable);
    let page = 0;
    const get = vi.fn(async () => ({
      status: 200,
      body: { granterUserId, granterEmail, granted: [], nextCursor: `c-${++page}` },
    }));
    expect(await listRosterGrants(WORKSPACE, get)).toEqual(unusable);
    // 50 pages of shares, and the links and folders asked for with the first.
    expect(get).toHaveBeenCalledTimes(52);
  });

  it("cannot use looping or over-long link pages", async () => {
    const pages = (next: (page: number) => string) => {
      let page = 0;
      return vi.fn(async (path: string) => ({
        status: 200,
        body: path.startsWith("/sync/shares?")
          ? { granterUserId, granterEmail, granted: [] }
          : { links: [], nextCursor: next(++page) },
      }));
    };
    const looping = pages(() => "c-1");
    expect(await listRosterGrants(WORKSPACE, looping)).toEqual(unusable);
    expect(looping).toHaveBeenCalledTimes(4);
    const long = pages((page) => `c-${page}`);
    expect(await listRosterGrants(WORKSPACE, long)).toEqual(unusable);
    expect(long).toHaveBeenCalledTimes(52);
  });

  it("decides on refused or damaged shares while the links and folders hang, and drops their late failures", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      for (const [shares, problem] of [
        [{ status: 403, body: null }, "unusable-listing"],
        [{ status: 200, body: { granted: [row({ selector: null })] } }, "damaged-share"],
      ] satisfies [Page, string][]) {
        const first = relay({ "/sync/shares?workspaceId=ws-trip": shares });
        const late = Promise.withResolvers<never>();
        const answer = await listRosterGrants(WORKSPACE, (path) =>
          path.startsWith("/sync/shares?") ? first(path) : late.promise,
        );
        expect(answer).toMatchObject({ kind: "answered", listing: { problem: { kind: problem } } });
        late.reject(new Error("offline"));
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("gives the first failure in reading order, and is partial only once an earlier answer was read", async () => {
    // The links and folders arrive before the shares fail.
    const shares = Promise.withResolvers<{ status: number; body: unknown }>();
    const early = relay({
      "/sync/ws-trip/shares/links": { status: 200, body: { links: [] } },
      "/sync/ws-trip/webhooks": { status: 401, body: null },
    });
    const listing = listRosterGrants(WORKSPACE, (path) =>
      path.startsWith("/sync/shares?") ? shares.promise : early(path),
    );
    await new Promise((resolve) => setImmediate(resolve));
    shares.resolve(serverDown);
    expect(await listing).toEqual({
      kind: "unanswered",
      next: "Your server is not answering. Try again later.",
      partial: false,
    });
    expect(
      await listRosterGrants(
        WORKSPACE,
        relay({
          "/sync/shares?workspaceId=ws-trip": { status: 200, body: { granted: [] } },
          "/sync/ws-trip/shares/links": new Error("offline"),
          "/sync/ws-trip/webhooks": { status: 401, body: null },
        }),
      ),
    ).toEqual({
      kind: "unanswered",
      next: "Check your connection, then try again.",
      partial: true,
    });
  });

  it("lists a person once when they move from a link to a named share between the two answers", async () => {
    const grantIds = async (shares: Record<string, unknown>) => {
      const answer = await listRosterGrants(
        WORKSPACE,
        relay({
          "/sync/shares?workspaceId=ws-trip": {
            status: 200,
            body: { granted: [row({ grantId: "g-dep", generation: 2, ...shares })] },
          },
          // From before the move, so it still gives g-dep under the link.
          "/sync/ws-trip/shares/links": { status: 200, body: { links: [link()] } },
        }),
      );
      if (answer.kind !== "answered" || answer.listing.grants === null) throw new Error("answered");
      expect(answer.listing.links.map((own) => own.grant.grantId)).toEqual(["g-link"]);
      return answer.listing.grants.map((grant) => [grant.grantId, grant.generation]);
    };
    expect(await grantIds({})).toEqual([["g-dep", 2]]);
    // Named, then ended: the older link answer doesn't bring them back.
    expect(await grantIds({ revokedAtMs: 5 })).toEqual([]);
    expect(await grantIds({ revokedAtMs: 5, automationsGeneration: 1 })).toEqual([]);
  });

  it("decides on damage or a refusal as soon as it is read, whatever the later requests do", async () => {
    const damagedShare = relay({
      "/sync/shares?workspaceId=ws-trip": {
        status: 200,
        body: { granted: [row({ selector: null, damaged: true, access: "unknown" })] },
      },
      "/sync/ws-trip/shares/links": serverDown,
    });
    expect(await listRosterGrants(WORKSPACE, damagedShare)).toEqual({
      kind: "answered",
      listing: {
        grants: null,
        problem: { kind: "damaged-share", recipientEmail: "ana@dohc.test" },
      },
    });
    expect(damagedShare).toHaveBeenCalledTimes(3);

    const damagedLink = relay({
      "/sync/shares?workspaceId=ws-trip": { status: 200, body: { granted: [] } },
      "/sync/ws-trip/shares/links": {
        status: 200,
        body: { links: [link({ selector: null })], nextCursor: "c-2" },
      },
      "/sync/ws-trip/shares/links?cursor=c-2": serverDown,
    });
    expect(await listRosterGrants(WORKSPACE, damagedLink)).toEqual({
      kind: "answered",
      listing: { grants: null, problem: { kind: "damaged-link" } },
    });
    expect(damagedLink).toHaveBeenCalledTimes(3);

    expect(
      await listRosterGrants(
        WORKSPACE,
        relay({
          "/sync/shares?workspaceId=ws-trip": { status: 200, body: { granted: [] } },
          "/sync/ws-trip/shares/links": { status: 403, body: null },
        }),
      ),
    ).toEqual(unusable);
  });
});

describe("the owner's roster from a listing", () => {
  it("maps each grant to what the reach check reads, and calls a listing it cannot read unchecked", async () => {
    const answer = await listRosterGrants(
      WORKSPACE,
      relay({
        "/sync/shares?workspaceId=ws-trip": { status: 200, body: { granted: [row()] } },
        "/sync/ws-trip/shares/links": { status: 200, body: { links: [] } },
      }),
    );
    if (answer.kind !== "answered") throw new Error("the relay answered every request");
    expect(ownerRoster("u-owner", answer.listing, "")).toEqual({
      kind: "owner",
      ownerUserId: "u-owner",
      grants: [
        {
          grantId: "g-1",
          recipientUserId: "u-ana",
          recipientEmail: "ana@dohc.test",
          files: { paths: ["Trip"], versionId: null, access: "edit" },
          chat: null,
        },
      ],
      formerEditors: [],
    });
    expect(ownerRoster("u-owner", { grants: null, problem: { kind: "damaged-link" } }, "")).toEqual(
      { kind: "unknown", problem: { kind: "damaged-link" } },
    );
    expect(ownerRoster("u-owner", { grants: "all" }, "Sign in again.")).toEqual({
      kind: "unknown",
      problem: { kind: "unchecked", next: "Sign in again." },
    });
  });
});

describe("workspace members on the roster", () => {
  const membership = (access: string, overrides: Record<string, unknown> = {}) =>
    row({
      grantId: `g-${access}`,
      recipientUserId: `u-${access}`,
      recipientEmail: `${access}@dohc.test`,
      selector: { kind: "workspace" },
      access,
      memberReach: { role: "member", level: access, rules: [], groups: [] },
      ...overrides,
    });
  const trip = { path: "Trip", name: "Trip" };
  const actsAsOwner: ReachStep = { kind: "personal", person: { userId: "u-owner", name: "Owner" } };

  async function rosterOf(granted: unknown[]) {
    const answer = await listRosterGrants(
      WORKSPACE,
      relay({
        "/sync/shares?workspaceId=ws-trip": { status: 200, body: { granted } },
        "/sync/ws-trip/shares/links": { status: 200, body: { links: [] } },
      }),
    );
    if (answer.kind !== "answered" || answer.listing.grants === null)
      throw new Error(`expected grants: ${JSON.stringify(answer)}`);
    expect(readStoredRoster(answer.listing)).toEqual(answer.listing);
    return ownerRoster("u-owner", answer.listing, "");
  }

  it("counts an Edit member as an editor of every file, and a View member as none", async () => {
    const edit = await rosterOf([membership("edit"), membership("view")]);
    if (edit.kind !== "owner") throw new Error("expected an owner roster");
    expect(edit.grants.map((grant) => grant.files)).toEqual([
      {
        paths: [],
        versionId: null,
        access: "edit",
        memberReach: { role: "member", level: "edit", rules: [], groups: [] },
      },
      {
        paths: [],
        versionId: null,
        access: "view",
        memberReach: { role: "member", level: "view", rules: [], groups: [] },
      },
    ]);
    expect(
      checkAutomationReach(edit, {
        id: "a",
        collection: trip,
        codeFiles: [],
        steps: [
          { kind: "change-records", collection: { path: "Budget", name: "Budget" } },
          actsAsOwner,
        ],
      }),
    ).toEqual([
      { allowed: true },
      { allowed: false, reason: "This step acts as you, and edit@dohc.test can also edit Trip." },
    ]);
    const view = await rosterOf([membership("view")]);
    expect(
      checkAutomationReach(view, {
        id: "a",
        collection: trip,
        codeFiles: [],
        steps: [actsAsOwner],
      }),
    ).toEqual([{ allowed: true }]);
  });

  it("reaches every Group from a membership at its level, or at each Group's rule", async () => {
    const roster = await rosterOf([
      membership("edit"),
      membership("comment", {
        memberReach: {
          role: "member",
          level: "comment",
          rules: [],
          groups: [
            ["wire-news", "view"],
            ["wire-team", null],
          ],
        },
      }),
      membership("view", {
        memberReach: { role: "admin", level: "view", rules: [], groups: [] },
      }),
    ]);
    if (roster.kind !== "owner") throw new Error("expected an owner roster");
    expect(roster.grants.map((grant) => [grant.grantId, grant.chat])).toEqual([
      [
        "g-comment",
        {
          kind: "groups",
          level: "comment",
          groups: [
            ["wire-news", "view"],
            ["wire-team", null],
          ],
        },
      ],
      ["g-edit", { kind: "groups", level: "edit", groups: [] }],
      // An admin posts in every Group at Edit.
      ["g-view", { kind: "groups", level: "edit", groups: [] }],
    ]);
  });

  it("lets an owner automation post in a Group but not in General once the workspace has an Edit member", async () => {
    const steps: ReachStep[] = [
      { kind: "read-group", group: { channelWireId: "wire-team", name: "Team" } },
      { kind: "post", group: { channelWireId: "wire-team", name: "Team" } },
      {
        kind: "post",
        group: { channelWireId: GENERAL_CHANNEL_WIRE_ID, name: "General" },
      },
    ];
    const roster = await rosterOf([membership("edit"), membership("view")]);
    expect(
      checkAutomationReach(roster, { id: "a", collection: trip, codeFiles: [], steps }),
    ).toEqual([
      { allowed: true },
      { allowed: true },
      {
        allowed: false,
        reason: "edit@dohc.test cannot post in General.",
        person: "edit@dohc.test",
      },
    ]);
  });

  it("keeps a member who wrote automations and dropped to View as a former editor of every file", async () => {
    const roster = await rosterOf([membership("view", { automationsGeneration: 2 })]);
    expect(
      checkAutomationReach(roster, {
        id: "a",
        collection: trip,
        codeFiles: [],
        steps: [actsAsOwner],
      }),
    ).toEqual([{ allowed: true, formerStops: [{ evidence: "g-view#2", name: "view@dohc.test" }] }]);
  });

  it("keeps a member who wrote automations and lost Edit on a folder through its rule as a former editor", async () => {
    const budget = { path: "Budget", name: "Budget" };
    const roster = await rosterOf([
      membership("edit", {
        automationsGeneration: 2,
        memberReach: { role: "member", level: "edit", rules: [["Budget", "view"]], groups: [] },
      }),
    ]);
    expect(
      checkAutomationReach(roster, {
        id: "a",
        collection: budget,
        codeFiles: [],
        steps: [actsAsOwner],
      }),
    ).toEqual([{ allowed: true, formerStops: [{ evidence: "g-edit#2", name: "edit@dohc.test" }] }]);
  });
});

// The relay leaves every list folder inside a shared canvas out of the share
// (ADR 0023). The owner's webhook listing names those folders.
describe("lists a canvas share leaves out", () => {
  const CANVAS = "canvas-11111111-2222-4333-8444-555555555555";
  const STOCK = `${CANVAS}/Stock`;
  const stock = { path: STOCK, name: "Stock" };
  const http: ReachStep = { kind: "http", target: "hooks.example.com", stepOrdinal: 0 };
  const canvasRow = (overrides: Record<string, unknown> = {}) =>
    row({ selector: { paths: [CANVAS], versionId: null }, ...overrides });
  const listing = (webhooks: Page, granted = [canvasRow()], links: unknown[] = []) =>
    relay({
      "/sync/shares?workspaceId=ws-trip": { status: 200, body: { granted } },
      "/sync/ws-trip/shares/links": { status: 200, body: { links } },
      "/sync/ws-trip/webhooks": webhooks,
    });
  const runs = async (get: ReturnType<typeof relay>) => {
    const answer = await listRosterGrants(WORKSPACE, get);
    if (answer.kind !== "answered") throw new Error("the relay answered");
    // Saved and read back, as the registry keeps it.
    const roster = ownerRoster(
      "u-owner",
      readStoredRoster(JSON.parse(JSON.stringify(answer.listing))),
      "",
    );
    return checkAutomationReach(roster, {
      id: "a",
      collection: stock,
      codeFiles: [],
      steps: [http],
    })[0];
  };

  it("reads the server's canvas list folders, so a canvas share at Edit leaves their webhooks running", async () => {
    const get = listing({ status: 200, body: { webhooks: [], canvasListFolders: [STOCK] } });
    expect(await runs(get)).toEqual({ allowed: true });
    expect(get).toHaveBeenCalledWith("/sync/ws-trip/webhooks");
    // A server without incoming webhooks gives them with its 503.
    const without = { ok: false, error: "not enabled", canvasListFolders: [STOCK] };
    expect(await runs(listing({ status: 503, body: { ...without, webhooks: [] } }))).toEqual({
      allowed: true,
    });
    expect(await runs(listing({ status: 503, body: without }))).toEqual({ allowed: true });
  });

  it("leaves nothing out when the server's folders are missing, bounded, refused, or unreadable", async () => {
    for (const webhooks of [
      { status: 200, body: { webhooks: [] } },
      { status: 200, body: { canvasListFolders: "all" } },
      { status: 200, body: { canvasListFolders: [STOCK, 7] } },
      {
        status: 200,
        body: {
          canvasListFolders: [STOCK, ...Array.from({ length: 2_000 }, (_, i) => `${CANVAS}/L${i}`)],
        },
      },
      { status: 200, body: { canvasListFolders: [STOCK, "Shop/Orders"] } },
      { status: 403, body: { canvasListFolders: [STOCK] } },
      { status: 404, body: {} },
      { status: 503, body: { ok: false, error: "not enabled", webhooks: [] } },
    ] satisfies Page[])
      expect(await runs(listing(webhooks)), JSON.stringify(webhooks).slice(0, 80)).toMatchObject({
        allowed: false,
      });
    // A copy saved before the folders were listed has none.
    const saved = { grants: [], links: [], formerGrants: [], endedGrants: [] };
    expect(readStoredRoster(saved)).not.toHaveProperty("canvasListFolders");
    // A damaged copy can't leave out a folder outside every canvas.
    expect(readStoredRoster({ ...saved, canvasListFolders: ["Shop/Orders"] })).toBeNull();
  });

  it("holds automations written by someone the canvas is shared with, once, for the owner", async () => {
    // They wrote automations.yaml in a plain canvas folder that the owner later made a list.
    const named = listing({ status: 200, body: { canvasListFolders: [STOCK] } }, [
      canvasRow({ automationsGeneration: 3 }),
    ]);
    expect(await runs(named)).toEqual({
      allowed: true,
      formerStops: [{ evidence: "g-1#3", name: "ana@dohc.test" }],
    });
    const byLink = listing(
      { status: 200, body: { canvasListFolders: [STOCK] } },
      [],
      [
        link({
          selector: { paths: [CANVAS], versionId: null },
          automationsGeneration: 2,
          dependents: [],
        }),
      ],
    );
    expect(await runs(byLink)).toEqual({
      allowed: true,
      formerStops: [{ evidence: "g-link#2", name: `Anyone who had your share link to ${CANVAS}` }],
    });
    // A share outside any canvas that wrote automations is a current editor, as before.
    const plain = listing({ status: 200, body: { canvasListFolders: [STOCK] } }, [
      row({ automationsGeneration: 3 }),
    ]);
    const answer = await listRosterGrants(WORKSPACE, plain);
    if (answer.kind !== "answered" || answer.listing.grants === null) throw new Error("answered");
    expect(answer.listing.formerGrants).toEqual([]);
  });
});
