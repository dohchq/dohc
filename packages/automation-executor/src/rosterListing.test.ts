import { describe, expect, it, vi } from "vitest";
import { GENERAL_CHANNEL_WIRE_ID } from "@dohc/security-contract/chat-wire-ids";
import { checkAutomationReach, type ReachStep } from "./automationReach";
import {
  listRosterGrants,
  lookupHistoryAccounts,
  ownerRoster,
  readStoredRoster,
  rosterResponse,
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
  it("keeps reach requests and saved data identical to base despite ended-holder cursors", async () => {
    const get = relay({
      "/sync/shares?workspaceId=ws-trip": { status: 200, body: { granted: [row()] } },
      "/sync/ws-trip/shares/links": {
        status: 200,
        body: { links: [link()], endedLinks: [], nextEndedHolderCursor: "history-only" },
      },
      "/sync/ws-trip/shares/links?endedHolderCursor=history-only": {
        status: 200,
        body: { links: [], endedLinks: [] },
      },
    });
    const answer = await listRosterGrants(WORKSPACE, get);
    expect(get.mock.calls.map(([path]) => path)).toEqual([
      "/sync/shares?workspaceId=ws-trip",
      "/sync/ws-trip/shares/links",
      "/sync/ws-trip/webhooks",
    ]);
    expect(answer).toEqual({
      kind: "answered",
      listing: {
        grants: [
          {
            ...facts,
            grantId: "g-1",
            recipientUserId: "u-ana",
            recipientEmail: "ana@dohc.test",
            selector: { paths: ["Trip"], versionId: null },
            access: "edit",
          },
          {
            ...facts,
            grantId: "g-dep",
            recipientUserId: "u-ben",
            recipientEmail: "ben@dohc.test",
            selector: { paths: ["Trip"], versionId: null },
            access: "edit",
          },
        ],
        links: [
          {
            grant: {
              ...facts,
              grantId: "g-link",
              recipientUserId: null,
              recipientEmail: null,
              selector: { paths: ["Trip"], versionId: null },
              access: "edit",
            },
            ended: false,
            automationsGeneration: null,
          },
        ],
        formerGrants: [],
        endedGrants: [],
      },
    });
  });
  it("looks up only requested accounts and grants in one bounded request", async () => {
    const get = relay({
      "/sync/ws-trip/shares/links?historyGrantId=g-dep&historyUserId=u-ben": {
        status: 200,
        body: {
          holders: [
            {
              grantId: "g-dep",
              recipientUserId: "u-ben",
              recipientEmail: "ben@test.example",
              parentGrantId: "g-link",
            },
          ],
        },
      },
    });
    expect(
      await lookupHistoryAccounts(WORKSPACE, get, { grantIds: ["g-dep"], userIds: ["u-ben"] }),
    ).toHaveLength(1);
    expect(get).toHaveBeenCalledTimes(1);
  });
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
  it("keeps unavailable lookups out of the roster", async () => {
    expect(
      await lookupHistoryAccounts(WORKSPACE, async () => serverDown, {
        grantIds: ["g-dep"],
        userIds: [],
      }),
    ).toBeNull();
  });
  const noLinks = {
    "/sync/ws-trip/shares/links": { status: 200, body: { links: [], formerGrants: [] } },
  };

  it("keeps when each ended share ended, through the listing and its saved copy", async () => {
    const get = relay({
      "/sync/shares?workspaceId=ws-trip": {
        status: 200,
        body: {
          granted: [
            row({ grantId: "g-ended", revokedAtMs: 10 }),
            row({ grantId: "g-former", revokedAtMs: 20, automationsGeneration: 1 }),
          ],
        },
      },
      "/sync/ws-trip/shares/links": {
        status: 200,
        body: {
          links: [
            link({
              grantId: "l-wrote",
              status: "revoked",
              revokedAtMs: 30,
              automationsGeneration: 1,
              dependents: [],
            }),
            link({ grantId: "l-quiet", status: "revoked", revokedAtMs: 40, dependents: [] }),
            link({
              grantId: "l-odd",
              status: "revoked",
              revokedAtMs: 50,
              selector: { paths: 7 },
              dependents: [],
            }),
          ],
        },
      },
    });
    const answer = await listRosterGrants(WORKSPACE, get);
    if (answer.kind !== "answered" || answer.listing.grants === null) throw new Error("no listing");
    const saved = readStoredRoster(JSON.parse(JSON.stringify(answer.listing)));
    if (!saved || saved.grants === null) throw new Error("no saved copy");
    for (const listing of [answer.listing, saved]) {
      expect(listing.endedGrants.map(({ grantId, revokedAtMs }) => [grantId, revokedAtMs])).toEqual(
        [["g-ended", 10]],
      );
      expect(listing.formerGrants.map(({ grant }) => [grant.grantId, grant.revokedAtMs])).toEqual([
        ["g-former", 20],
      ]);
      expect(
        listing.links.map(({ grant, ended }) => [grant.grantId, ended, grant.revokedAtMs]),
      ).toEqual([["l-wrote", true, 30]]);
      // An ended link that wrote nothing stays only for a Room, whatever its selector says.
      expect(listing.endedLinks).toEqual([
        { grantId: "l-odd", generation: 1, revokedAtMs: 50, selector: undefined },
        {
          grantId: "l-quiet",
          generation: 1,
          revokedAtMs: 40,
          selector: { paths: ["Trip"], versionId: null },
        },
      ]);
    }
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

  it("reads every granted page before links and encodes workspace and cursor", async () => {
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
      "/sync/shares?workspaceId=ws%20trip&cursor=c%201",
      "/sync/ws%20trip/shares/links",
      // Then the canvas list folders, which this server doesn't list.
      "/sync/ws%20trip/webhooks",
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
    expect(get).toHaveBeenCalledTimes(50);
  });

  it("refuses granted pages with rows outside the requested workspace", async () => {
    const get = relay({
      "/sync/shares?workspaceId=ws-trip": {
        status: 200,
        body: { granted: [row()], nextCursor: "c-1" },
      },
      "/sync/shares?workspaceId=ws-trip&cursor=c-1": {
        status: 200,
        body: { granted: [row({ workspaceId: "ws-other" })] },
      },
    });
    expect(await listRosterGrants(WORKSPACE, get)).toEqual(unusable);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("reports no answer, and names what to do", async () => {
    const cases: Array<[Page, string]> = [
      [new TypeError("fetch failed"), "Check your connection, then try again."],
      [{ status: 401, body: { ok: false } }, "Sign in again, then try again."],
      [serverDown, "Your server is not answering. Try again later."],
      [{ status: 429, body: null }, "Your server is not answering. Try again later."],
    ];
    for (const [shares, next] of cases) {
      expect(
        await listRosterGrants(
          WORKSPACE,
          relay({ "/sync/shares?workspaceId=ws-trip": shares, ...noLinks }),
        ),
      ).toEqual({ kind: "unanswered", next, partial: false });
    }
  });

  it("says when the relay answered part of a listing and then stopped", async () => {
    expect(
      await listRosterGrants(
        WORKSPACE,
        relay({
          "/sync/shares?workspaceId=ws-trip": { status: 200, body: { granted: [row()] } },
          "/sync/ws-trip/shares/links": serverDown,
        }),
      ),
    ).toEqual({
      kind: "unanswered",
      next: "Your server is not answering. Try again later.",
      partial: true,
    });
  });

  it("decides on damage or a refusal as soon as it arrives, whatever the later requests do", async () => {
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
    expect(damagedShare).toHaveBeenCalledTimes(1);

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
    expect(damagedLink).toHaveBeenCalledTimes(2);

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

  it("calls a refused, malformed, looping, or over-long answer unusable", async () => {
    const shares = { "/sync/shares?workspaceId=ws-trip": { status: 200, body: { granted: [] } } };
    expect(
      await listRosterGrants(
        WORKSPACE,
        relay({ "/sync/shares?workspaceId=ws-trip": { status: 404, body: { ok: false } } }),
      ),
    ).toEqual(unusable);
    expect(
      await listRosterGrants(
        WORKSPACE,
        relay({ ...shares, "/sync/ws-trip/shares/links": { status: 200, body: { links: "all" } } }),
      ),
    ).toEqual(unusable);
    const looping = vi.fn(async (path: string) => ({
      status: 200,
      body:
        path === "/sync/shares?workspaceId=ws-trip"
          ? { granterUserId, granterEmail, granted: [] }
          : { links: [], nextCursor: "same" },
    }));
    expect(await listRosterGrants(WORKSPACE, looping)).toEqual(unusable);
    let page = 0;
    const endless = vi.fn(async (path: string) => ({
      status: 200,
      body:
        path === "/sync/shares?workspaceId=ws-trip"
          ? { granterUserId, granterEmail, granted: [] }
          : { links: [], nextCursor: `c-${(page += 1)}` },
    }));
    expect(await listRosterGrants(WORKSPACE, endless)).toEqual(unusable);
    expect(endless).toHaveBeenCalledTimes(51);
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

  it("keeps an owner automation's Group step working once the workspace has an Edit member", async () => {
    const steps: ReachStep[] = [
      { kind: "read-group", group: { channelWireId: "wire-team", name: "Team" } },
      { kind: "post", group: { channelWireId: "wire-team", name: "Team" } },
      {
        kind: "post",
        group: { channelWireId: GENERAL_CHANNEL_WIRE_ID, name: "General" },
      },
    ];
    // An admin's grant is Edit even when the workspace's member level is View.
    // An Edit member who wrote automations still edits every file, so they are
    // no former editor.
    for (const automationsGeneration of [null, 2]) {
      const roster = await rosterOf([
        membership("edit", { automationsGeneration }),
        membership("view"),
      ]);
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
    }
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

describe("Group scope on the saved roster", () => {
  it.each([null, 2])(
    "keeps an unserved Group usable with automation generation %s",
    async (automationsGeneration) => {
      const answer = await listRosterGrants(
        WORKSPACE,
        relay({
          "/sync/shares?workspaceId=ws-trip": {
            status: 200,
            body: {
              granted: [
                row({
                  selector: {
                    kind: "group",
                    channelWireId: "wire-trip",
                    paths: ["Trip"],
                    versionId: null,
                  },
                  access: "read-write",
                  fileScope: "not-served",
                  automationsGeneration,
                }),
              ],
            },
          },
          "/sync/ws-trip/shares/links": { status: 200, body: { links: [] } },
        }),
      );
      if (answer.kind !== "answered") throw new Error("expected an answer");
      expect(readStoredRoster(answer.listing)).toEqual(answer.listing);
      const roster = ownerRoster("owner", answer.listing, "");
      expect(roster.kind).toBe("owner");
      if (roster.kind !== "owner") throw new Error("expected an owner roster");
      expect(roster.grants[0]?.files).toBeNull();
      expect(roster.grants[0]?.chat).toBeNull();
      expect(roster.formerEditors).toEqual(
        automationsGeneration === null
          ? []
          : [
              {
                grantId: "g-1",
                generation: 2,
                holder: "person",
                recipientEmail: "ana@dohc.test",
                files: { paths: ["Trip"], versionId: null },
              },
            ],
      );
      expect(
        checkAutomationReach(roster, {
          id: "a",
          collection: { path: "Trip", name: "Trip" },
          codeFiles: [],
          steps: [{ kind: "change-records", collection: { path: "Budget", name: "Budget" } }],
        }),
      ).toEqual([
        automationsGeneration === null
          ? { allowed: true }
          : {
              allowed: true,
              formerStops: [{ evidence: "g-1#2", name: "ana@dohc.test" }],
            },
      ]);
      if (answer.listing.grants === null) throw new Error("expected grants");
      expect(answer.listing.grants[0]?.selector).toEqual({
        kind: "group",
        channelWireId: "wire-trip",
        paths: ["Trip"],
        versionId: null,
      });
    },
  );

  it("lists a Group's share link with the file scope the relay names", async () => {
    const group = {
      kind: "group",
      channelWireId: "wire-trip",
      paths: ["Trip"],
      versionId: null,
    };
    const answer = await listRosterGrants(
      WORKSPACE,
      relay({
        "/sync/shares?workspaceId=ws-trip": { status: 200, body: { granted: [] } },
        "/sync/ws-trip/shares/links": {
          status: 200,
          body: {
            links: [
              link({ selector: group, access: "read-only", fileScope: "served", dependents: [] }),
            ],
          },
        },
      }),
    );
    if (answer.kind !== "answered" || answer.listing.grants === null)
      throw new Error("expected a listing");
    expect(answer.listing.links).toMatchObject([
      { ended: false, grant: { selector: group, fileScope: "served" } },
    ]);
  });

  it("rejects stored Group observations without an explicit file-scope answer", () => {
    expect(
      readStoredRoster({
        grants: [
          row({
            selector: {
              kind: "group",
              channelWireId: "wire-trip",
              paths: ["Trip"],
              versionId: null,
            },
            access: "read-write",
          }),
        ],
        links: [],
        formerGrants: [],
        endedGrants: [],
      }),
    ).toBeNull();
  });
});

it("keeps reach verdicts unchanged with View and Comment links in the stored roster", () => {
  const listing = { grants: [row()], links: [], formerGrants: [], endedGrants: [] };
  const trip = { path: "Trip", name: "Trip" };
  const steps: ReachStep[] = [
    { kind: "change-records", collection: trip },
    { kind: "find-records", collection: { path: "Budget", name: "Budget" } },
    { kind: "post", group: { channelWireId: "wire-trip", name: "Trip" } },
    { kind: "notify", person: { userId: "owner", name: "Owner" } },
    { kind: "personal", person: { userId: "owner", name: "Owner" } },
  ];
  const automation = { id: "a", collection: trip, codeFiles: [], steps };
  const additions = ["view", "comment"].map((access) => ({
    grant: {
      ...facts,
      grantId: `g-${access}`,
      recipientUserId: null,
      recipientEmail: null,
      selector: { paths: ["Trip"], versionId: null },
      access,
    },
    ended: false,
    automationsGeneration: null,
  }));
  expect(
    checkAutomationReach(ownerRoster("owner", { ...listing, links: additions }, ""), automation),
  ).toEqual(checkAutomationReach(ownerRoster("owner", listing, ""), automation));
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

  it("gives no answer, so the roster is unknown, when the folders get none", async () => {
    for (const webhooks of [
      new Error("offline"),
      { status: 401, body: {} },
      { status: 408, body: {} },
      { status: 429, body: { ok: false, error: "too many webhook management requests" } },
      { status: 500, body: {} },
      { status: 502, body: "Bad gateway" },
      { status: 503, body: null },
      // The relay's standard errors carry a code, and a busy server tries again.
      { status: 503, body: { ok: false, error: "Try again.", code: "server_busy" } },
      { status: 503, body: { ok: false, error: "Try again.", code: "storage_unavailable" } },
    ] satisfies Page[])
      expect(
        await listRosterGrants(WORKSPACE, listing(webhooks)),
        JSON.stringify(webhooks),
      ).toMatchObject({ kind: "unanswered", partial: true });
  });

  it("counts a body cut off after the headers as no answer, and a whole body that isn't JSON as none", async () => {
    const cutOff = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"canvasListFolders": ['));
            controller.error(new Error("connection reset"));
          },
        }),
        { status: 200 },
      );
    await expect(rosterResponse(cutOff())).rejects.toThrow("connection reset");
    expect(await rosterResponse(new Response("<html>", { status: 200 }))).toEqual({
      status: 200,
      body: undefined,
    });
    const shares = listing({ status: 200, body: {} });
    const answer = await listRosterGrants(WORKSPACE, async (path) =>
      path.endsWith("/webhooks") ? rosterResponse(cutOff()) : shares(path),
    );
    expect(answer).toMatchObject({ kind: "unanswered", partial: true });
  });

  it("leaves a canvas's lists out of a Group's folder there too, and holds what the Group wrote", async () => {
    const groupRow = (overrides: Record<string, unknown> = {}) =>
      row({
        selector: { kind: "group", channelWireId: "wire-shop", paths: [CANVAS], versionId: null },
        access: "read-write",
        fileScope: "served",
        ...overrides,
      });
    const folders = { status: 200, body: { canvasListFolders: [STOCK] } };
    expect(await runs(listing(folders, [groupRow()]))).toEqual({ allowed: true });
    expect(await runs(listing({ status: 200, body: {} }, [groupRow()]))).toMatchObject({
      allowed: false,
    });
    expect(await runs(listing(folders, [groupRow({ automationsGeneration: 4 })]))).toEqual({
      allowed: true,
      formerStops: [{ evidence: "g-1#4", name: "ana@dohc.test" }],
    });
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
