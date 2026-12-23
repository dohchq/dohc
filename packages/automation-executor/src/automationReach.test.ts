import { describe, expect, it } from "vitest";
import { datasetPrincipalKey } from "@dohc/security-contract/dataset-artifacts";
import {
  checkAutomationReach,
  shareImpactOf,
  type ReachCollection,
  type ReachDatasetOperation,
  type ReachRoster,
  type ReachStep,
  type RosterGrant,
} from "./automationReach";
import { canvasListsLeftOut } from "./canvasListsLeftOut";

const OWNER = "u-owner";
const trip = { path: "Trip", name: "Trip" };
const budget = { path: "Budget", name: "Budget" };

function grant(
  recipient: { userId?: string; email?: string },
  files: { paths: string[]; access: "view" | "comment" | "edit"; versionId?: string } | null,
  channel: { wireId: string; canPost: boolean } | null = null,
): RosterGrant {
  return {
    grantId: `g-${recipient.userId ?? recipient.email}-${files?.paths.join(",") ?? channel?.wireId}`,
    recipientUserId: recipient.userId ?? null,
    recipientEmail: recipient.email ?? null,
    files: files && {
      paths: files.paths,
      versionId: files.versionId ?? null,
      access: files.access,
    },
    chat: channel && { kind: "channel", ...channel },
  };
}

const ana = { userId: "u-ana", email: "ana@dohc.test" };
const ben = { userId: "u-ben", email: "ben@dohc.test" };

function owner(...grants: RosterGrant[]): ReachRoster {
  return { kind: "owner", ownerUserId: OWNER, grants };
}

function check(
  roster: ReachRoster,
  step: ReachStep,
  collection: ReachCollection = trip,
  codeFiles: string[] = [],
) {
  return checkAutomationReach(roster, { id: "a", collection, codeFiles, steps: [step] })[0];
}

const change = (collection: ReachCollection): ReachStep => ({ kind: "change-records", collection });
const find = (collection: ReachCollection): ReachStep => ({ kind: "find-records", collection });
const post = (channelWireId: string | null, name = "Family"): ReachStep => ({
  kind: "post",
  group: { channelWireId, name },
});
const readGroup = (channelWireId: string | null, name = "Family"): ReachStep => ({
  kind: "read-group",
  group: { channelWireId, name },
});
const notify = (userId: string, name = "Someone"): ReachStep => ({
  kind: "notify",
  person: { userId, name },
});
const personal = (userId: string, name = "Someone"): ReachStep => ({
  kind: "personal",
  person: { userId, name },
});
const allowed = { allowed: true };
const stopped = (reason: string) => expect.objectContaining({ allowed: false, reason });
const everyStep = [
  change(trip),
  change(budget),
  find(budget),
  post("wire-family"),
  notify(OWNER),
  personal(OWNER),
];

describe("reach check", () => {
  it("lets the only editor reach everything the owner can", () => {
    const roster = owner(grant(ana, { paths: ["Trip"], access: "view" }));
    expect(
      checkAutomationReach(roster, { id: "a", collection: trip, codeFiles: [], steps: everyStep }),
    ).toEqual(everyStep.map(() => allowed));
  });

  it("counts Edit on automations.yaml alone as an editor who still cannot change the Collection's records", () => {
    const roster = owner(grant(ana, { paths: ["Trip/automations.yaml"], access: "edit" }));
    expect(check(roster, change(trip))).toEqual(stopped("ana@dohc.test cannot edit Trip."));
    expect(check(roster, find(trip))).toEqual(stopped("ana@dohc.test cannot view Trip."));
    expect(
      check(
        owner(
          grant(ana, { paths: ["Trip/automations.yaml"], access: "edit" }),
          grant(ana, { paths: ["Trip"], access: "view" }),
        ),
        find(trip),
      ),
    ).toEqual(allowed);
    expect(check(roster, personal(OWNER))).toEqual(
      stopped("This step acts as you, and ana@dohc.test can also edit Trip."),
    );
    expect(
      check(
        owner(grant(ana, { paths: ["Trip/collection.yaml"], access: "edit" })),
        personal(OWNER),
      ),
    ).toEqual(allowed);
  });

  it("stops every step that would run when someone who can change the automation or its code cannot view the Collection", () => {
    const yamlOnly = owner(
      grant(ana, { paths: ["Trip/automations.yaml"], access: "edit" }),
      grant(ana, { paths: ["Budget"], access: "edit" }),
    );
    // The step itself reaches Budget, but its formulas read Trip's records.
    expect(check(yamlOnly, change(budget))).toEqual(stopped("ana@dohc.test cannot view Trip."));
    expect(check(yamlOnly, notify(OWNER))).toEqual(stopped("ana@dohc.test cannot view Trip."));
    const codeOnly = owner(
      grant(ana, { paths: ["Trip/scripts/copy.js"], access: "edit" }),
      grant(ana, { paths: ["Budget"], access: "edit" }),
    );
    expect(check(codeOnly, change(budget), trip, ["Trip/scripts/copy.js"])).toEqual(
      stopped("ana@dohc.test cannot view Trip."),
    );
    expect(check(codeOnly, change(budget), trip, [])).toEqual(allowed);
    const withView = owner(
      grant(ana, { paths: ["Trip/automations.yaml", "Budget"], access: "edit" }),
      grant(ana, { paths: ["Trip"], access: "view" }),
    );
    expect(check(withView, change(budget))).toEqual(allowed);
  });

  it("counts Edit on a code file the automation runs as an editor", () => {
    const roster = owner(grant(ana, { paths: ["Trip/scripts/stamp.js"], access: "edit" }));
    expect(check(roster, change(trip), trip, ["Trip/scripts/stamp.js"])).toEqual(
      stopped("ana@dohc.test cannot edit Trip."),
    );
    expect(check(roster, change(trip), trip, [])).toEqual(allowed);
  });

  it("changes records elsewhere only where every editor can edit", () => {
    const editor = grant(ana, { paths: ["Trip"], access: "edit" });
    expect(check(owner(editor), change(budget))).toEqual(
      stopped("ana@dohc.test cannot edit Budget."),
    );
    expect(
      check(owner(editor, grant(ana, { paths: ["Budget"], access: "view" })), change(budget)),
    ).toEqual(stopped("ana@dohc.test cannot edit Budget."));
    expect(
      check(owner(editor, grant(ana, { paths: ["Budget"], access: "edit" })), change(budget)),
    ).toEqual(allowed);
  });

  it("counts a grant in another case or with a Windows name ending as an editor, and never as reach", () => {
    for (const spelling of ["trip", "TRIP", "Trip.", "Trip "]) {
      const roster = owner(grant(ana, { paths: [spelling], access: "edit" }));
      expect(check(roster, personal(OWNER)), spelling).toEqual(
        stopped("This step acts as you, and ana@dohc.test can also edit Trip."),
      );
      expect(check(roster, change(trip)), spelling).toEqual(
        stopped("ana@dohc.test cannot edit Trip."),
      );
    }
    // Unicode composed and decomposed forms, and full case folding.
    const cafe = { path: "Café", name: "Café" };
    const cafeGrant = owner(grant(ana, { paths: ["Café/automations.yaml"], access: "edit" }));
    expect(check(cafeGrant, personal(OWNER), cafe)).toEqual(
      stopped("This step acts as you, and ana@dohc.test can also edit Café."),
    );
    expect(check(cafeGrant, change(cafe), cafe)).toEqual(
      stopped("ana@dohc.test cannot edit Café."),
    );
    const plans = { path: "Plans", name: "Plans" };
    expect(
      check(owner(grant(ana, { paths: ["Planſ"], access: "edit" })), personal(OWNER), plans),
    ).toEqual(stopped("This step acts as you, and ana@dohc.test can also edit Plans."));
    for (const [collection, granted] of [
      ["Straße", "STRAẞE"],
      ["Straße", "Straẞe"],
      ["Strasse", "STRAẞE"],
      ["STRAẞE", "straße"],
    ]) {
      expect(
        check(owner(grant(ana, { paths: [granted!], access: "edit" })), personal(OWNER), {
          path: collection!,
          name: "Street",
        }),
        `${collection} ${granted}`,
      ).toEqual(stopped("This step acts as you, and ana@dohc.test can also edit Street."));
    }
    // A step that spells its target differently reaches nothing through the spelling.
    const roster = owner(
      grant(ana, { paths: ["Trip"], access: "edit" }),
      grant(ana, { paths: ["Budget"], access: "edit" }),
    );
    expect(check(roster, change({ path: "budget", name: "budget" }))).toEqual(
      stopped("ana@dohc.test cannot edit budget."),
    );
  });

  it("never reaches into shared-with-me, whatever its spelling, and never runs a Collection that came through a share", () => {
    for (const path of [
      "shared-with-me/Ana/Budget",
      "Shared-With-Me/Ana/Budget",
      "SHARED~1/Ana/Budget",
      "shared-with-me./Budget",
    ]) {
      const received = { path, name: "Budget" };
      expect(check(owner(), change(received)), path).toEqual(
        stopped("Budget came to you through a share, so automations cannot use it."),
      );
      expect(check(owner(), notify(OWNER), received), path).toEqual(
        stopped("Budget came to you through a share, so its automations cannot run."),
      );
    }
    expect(
      check(owner(), change({ path: "Trip/../shared-with-me/Budget", name: "Budget" })).allowed,
    ).toBe(false);
    expect(
      check({ kind: "shared-view" }, change({ path: "shared-with-me/Trip", name: "Trip" }), {
        path: "shared-with-me",
        name: "All",
      }),
    ).toEqual(stopped("All came to you through a share, so its automations cannot run."));
  });

  it("notifies only people who can view the Collection", () => {
    const roster = owner(
      grant(ana, { paths: ["Trip"], access: "view" }),
      grant(ben, { paths: ["Trip"], access: "view", versionId: "v-1" }),
    );
    expect(check(roster, notify(OWNER))).toEqual(allowed);
    expect(check(roster, notify("u-ana"))).toEqual(allowed);
    expect(check(roster, notify("u-ben"))).toEqual(stopped("ben@dohc.test cannot view Trip."));
    expect(check(roster, notify("u-cai", "Cai"))).toEqual(stopped("Cai cannot view Trip."));
  });

  it("allows a personal step only when its person is the only editor", () => {
    expect(check(owner(), personal(OWNER))).toEqual(allowed);
    expect(check(owner(grant(ana, { paths: ["Trip"], access: "edit" })), personal(OWNER))).toEqual(
      stopped("This step acts as you, and ana@dohc.test can also edit Trip."),
    );
    expect(
      check(owner(grant(ana, { paths: ["Trip"], access: "edit" })), personal("u-ana")),
    ).toEqual(stopped("This step acts as ana@dohc.test, and you can also edit Trip."));
    expect(check(owner(), personal("u-cai", "Cai"))).toEqual(
      stopped("This step acts as Cai, and you can also edit Trip."),
    );
  });

  it("stops every step, even inside the Collection, when the owner's computer does not know the roster", () => {
    const cases: Array<[ReachRoster, string]> = [
      [
        {
          kind: "unknown",
          problem: {
            kind: "unchecked",
            next: "Sign in to the account that synced this workspace.",
          },
        },
        "dohc could not check who can edit Trip. Sign in to the account that synced this workspace.",
      ],
      [
        { kind: "unknown", problem: { kind: "damaged-share", recipientEmail: "ana@dohc.test" } },
        "dohc can't read what your share with ana@dohc.test grants. End it in Settings → Sync and sharing, then try again.",
      ],
      [
        { kind: "unknown", problem: { kind: "damaged-share", recipientEmail: null } },
        "dohc can't read what one of your shares grants. End it in Settings → Sync and sharing, then try again.",
      ],
      [
        { kind: "unknown", problem: { kind: "damaged-link" } },
        "dohc can't read what one of your share links grants. End it from Share… on any file, then try again.",
      ],
      [
        { kind: "unknown", problem: { kind: "unusable-listing" } },
        "dohc could not read this workspace's shares from your server. Try again later.",
      ],
      [
        { kind: "unknown", problem: { kind: "outdated-server" } },
        "dohc could not check who can edit Trip because your server is older than this version of dohc. Update your server, then try again.",
      ],
    ];
    for (const [roster, reason] of cases) {
      expect(
        checkAutomationReach(roster, {
          id: "a",
          collection: trip,
          codeFiles: [],
          steps: everyStep,
        }),
      ).toEqual(everyStep.map(() => stopped(reason)));
    }
  });
});

describe("Groups a workspace membership reaches", () => {
  // A membership covers every file on main and every Group. View reads a
  // Group; Comment and Edit also post.
  function member(
    who: { userId: string; email: string },
    access: "view" | "comment" | "edit",
    groups: [string, "view" | "comment" | "edit" | null][] = [],
  ): RosterGrant {
    return {
      grantId: `m-${who.userId}`,
      recipientUserId: who.userId,
      recipientEmail: who.email,
      files: {
        paths: [],
        versionId: null,
        memberReach: { role: "member", level: access, rules: [] },
        access,
      },
      chat: { kind: "groups", level: access, groups },
    };
  }

  it("stops a post in a Group whose rule is View only, and any step in one it hides", () => {
    // Ben edits Trip through a file grant, and is a member at Comment.
    const ben_ = (groups: [string, "view" | "comment" | "edit" | null][]) =>
      owner(grant(ben, { paths: ["Trip"], access: "edit" }), member(ben, "comment", groups));
    const announcements = ben_([["wire-news", "view"]]);
    expect(check(announcements, post("wire-news", "Announcements"))).toEqual(
      stopped("ben@dohc.test cannot post in Announcements."),
    );
    expect(check(announcements, readGroup("wire-news", "Announcements"))).toEqual(allowed);
    expect(check(announcements, post("wire-family"))).toEqual(allowed);
    const hidden = ben_([["wire-team", null]]);
    expect(check(hidden, readGroup("wire-team", "Team"))).toEqual(
      stopped("ben@dohc.test cannot read Team."),
    );
    expect(check(hidden, post("wire-team", "Team"))).toEqual(
      stopped("ben@dohc.test cannot post in Team."),
    );
    // A rule that lets members post opens a Group their level wouldn't.
    expect(
      check(
        owner(
          grant(ben, { paths: ["Trip"], access: "edit" }),
          member(ben, "view", [["wire-family", "comment"]]),
        ),
        post("wire-family"),
      ),
    ).toEqual(allowed);
  });
});

describe("share links as editors", () => {
  function linkGrant(
    grantId: string,
    paths: string[],
    access: "view" | "comment" | "edit" = "edit",
  ): RosterGrant {
    return {
      grantId,
      recipientUserId: null,
      recipientEmail: null,
      files: { paths, versionId: null, access },
      chat: null,
    };
  }

  it("counts an Edit link as an editor before anyone opens it, with only its own reach", () => {
    const roster = owner(linkGrant("g-link", ["Trip"]));
    expect(check(roster, change(trip))).toEqual(allowed);
    expect(check(roster, change(budget))).toEqual(
      stopped("Anyone with your share link to Trip cannot edit Budget."),
    );
    expect(check(roster, post("wire-family"))).toEqual(
      stopped("Anyone with your share link to Trip cannot post in Family."),
    );
    expect(check(roster, personal(OWNER))).toEqual(
      stopped("This step acts as you, and Anyone with your share link to Trip can also edit Trip."),
    );
    expect(check(owner(linkGrant("g-link", ["Trip"], "view")), change(budget))).toEqual(allowed);
  });

  it("never lets a link lend its reach to another link, its creator, or a person who opened it", () => {
    const two = owner(
      linkGrant("g-trip", ["Trip", "Notes"]),
      linkGrant("g-trip-budget", ["Trip", "Budget"]),
    );
    expect(check(two, change(budget))).toEqual(
      stopped("Anyone with your share link to Trip cannot edit Budget."),
    );
    expect(check(two, find({ path: "Notes", name: "Notes" }))).toEqual(
      stopped("Anyone with your share link to Trip cannot view Notes."),
    );
    const opened = owner(
      linkGrant("g-link", ["Trip"]),
      grant(ana, { paths: ["Trip", "Budget"], access: "edit" }),
    );
    expect(check(opened, change(budget))).toEqual(
      stopped("Anyone with your share link to Trip cannot edit Budget."),
    );
    expect(
      check(
        owner(
          linkGrant("g-link", ["Trip"]),
          grant({ userId: OWNER }, { paths: ["Budget"], access: "edit" }),
        ),
        change(budget),
      ),
    ).toEqual(stopped("Anyone with your share link to Trip cannot edit Budget."));
  });

  it("gives a link no data grant on a dataset", () => {
    const grants = {
      workspaceId: "w",
      grants: [
        { principalKey: datasetPrincipalKey("w", "g-link", "u-ana"), operationIds: ["op-add"] },
      ],
    };
    const operation: ReachDatasetOperation = {
      operationId: "op-add",
      name: "Add order",
      label: "Add order",
      access: "link",
    };
    expect(
      check(owner(linkGrant("g-link", ["Trip"])), {
        kind: "dataset-operation",
        collection: trip,
        datasetId: "trip",
        operation,
        operations: [operation],
        grants,
      }),
    ).toEqual(
      stopped("Anyone with your share link to Trip has no grant to use Add order in Trip."),
    );
  });
});

describe("reach on a dataset Collection", () => {
  const edit = {
    operationId: "op-edit",
    name: "invoices.edit",
    label: "Edit",
    access: "helper" as const,
  };
  const ownerOnly = {
    operationId: "op-delete",
    name: "invoices.delete",
    label: "Delete",
    access: "owner" as const,
  };
  const read = { operationId: "op-read", fieldIds: ["f-status", "f-amount"] };
  const narrow = { operationId: "op-narrow", fieldIds: ["f-status"] };
  const anaGrant = grant(ana, { paths: ["Budget"], access: "edit" });
  const anaKey = datasetPrincipalKey("workspace", anaGrant.grantId, ana.userId);
  const grants = (operationIds: string[]) => ({
    workspaceId: "workspace",
    grants: [{ principalKey: anaKey, operationIds }],
  });
  const asOperation = (read: { operationId: string }): ReachDatasetOperation => ({
    operationId: read.operationId,
    name: read.operationId,
    label: read.operationId,
    access: "helper",
  });
  const field = (
    fieldId: string,
    reads: Array<{ operationId: string }>,
    held = grants([]),
  ): Extract<ReachStep, { kind: "dataset-field" }> => ({
    kind: "dataset-field",
    collection: budget,
    datasetId: "budget",
    tableId: "invoices",
    field: { fieldId, name: fieldId === "f-amount" ? "Amount" : "Status" },
    reads: reads.map(asOperation),
    grants: held,
  });
  const step = (
    operation: ReachDatasetOperation,
    operationIds: string[] = [],
  ): Extract<ReachStep, { kind: "dataset-operation" }> => ({
    kind: "dataset-operation",
    collection: budget,
    datasetId: "budget",
    operation,
    operations: [operation],
    grants: grants(operationIds),
  });

  it("allows an operation only when every other editor holds a current data grant that lists it", () => {
    expect(check(owner(anaGrant), step(edit, ["op-edit"]), budget)).toEqual(allowed);
    expect(check(owner(anaGrant), step(edit, ["op-read"]), budget)).toEqual(
      stopped("ana@dohc.test has no grant to use Edit in Budget."),
    );
    // File Edit alone is not record access.
    expect(check(owner(anaGrant), step(edit), budget)).toEqual(
      stopped("ana@dohc.test has no grant to use Edit in Budget."),
    );
    // A grant for someone else's share, or a pending invite with no account, is not Ana's.
    expect(
      check(
        owner(grant({ email: "cai@dohc.test" }, { paths: ["Budget"], access: "edit" })),
        step(edit, ["op-edit"]),
        budget,
      ),
    ).toEqual(stopped("cai@dohc.test has no grant to use Edit in Budget."));
  });

  it("stops an owner-only operation whenever someone else edits the automations", () => {
    expect(check(owner(anaGrant), step(ownerOnly, ["op-delete"]), budget)).toEqual(
      stopped(
        "Only you can use Delete in Budget, and ana@dohc.test can also edit these automations.",
      ),
    );
  });

  it("lets formulas see only the fields every other editor can read through a granted read", () => {
    const ben = grant(
      { userId: "u-ben", email: "ben@dohc.test" },
      { paths: ["Budget"], access: "edit" },
    );
    const both = {
      workspaceId: "workspace",
      grants: [
        { principalKey: anaKey, operationIds: ["op-read"] },
        {
          principalKey: datasetPrincipalKey("workspace", ben.grantId, "u-ben"),
          operationIds: ["op-narrow"],
        },
      ],
    };
    const amount = field("f-amount", [read], both),
      status = field("f-status", [read, narrow], both);
    expect(check(owner(anaGrant), amount, budget)).toEqual(allowed);
    expect(check(owner(anaGrant, ben), status, budget)).toEqual(allowed);
    expect(check(owner(anaGrant, ben), amount, budget)).toEqual(
      stopped("ben@dohc.test cannot read Amount in Budget, so formulas do not see it."),
    );
    expect(check(owner(anaGrant), field("f-amount", [read]), budget)).toEqual(
      stopped("ana@dohc.test cannot read Amount in Budget, so formulas do not see it."),
    );
  });
});

it("sends a webhook while workspace members can only view or comment, and holds it for one who can edit", () => {
  const member = (level: "view" | "comment" | "edit"): RosterGrant => ({
    grantId: "membership",
    recipientUserId: ana.userId,
    recipientEmail: ana.email,
    files: {
      paths: [],
      versionId: null,
      access: level,
      memberReach: { role: "member", level, rules: [] },
    },
    chat: null,
  });
  const http: ReachStep = { kind: "http", target: "hooks.example.com", stepOrdinal: 0 };
  expect(check(owner(member("view")), http)).toEqual(allowed);
  expect(check(owner(member("comment")), http)).toEqual(allowed);
  expect(check(owner(member("edit")), http)).toMatchObject({ allowed: false });

  // Unclaimed pending Edit invite does not stop an HTTP step, while former named editors
  // still trigger formerStops and shareImpactOf still warns before inviting.
  const pendingEdit: RosterGrant = {
    ...member("edit"),
    grantId: "pending-invite",
    recipientUserId: null,
    recipientEmail: "pending@dohc.test",
  };
  expect(check(owner(pendingEdit), http)).toEqual(allowed);
  const withFormerEditor: ReachRoster = {
    kind: "owner",
    ownerUserId: OWNER,
    grants: [],
    formerEditors: [
      {
        grantId: "former-1",
        generation: 1,
        holder: "person",
        recipientEmail: "former@dohc.test",
        files: { paths: ["Trip"], versionId: null },
      },
    ],
  };
  expect(check(withFormerEditor, http)).toEqual({
    allowed: true,
    formerStops: [{ evidence: "former-1#1", name: "former@dohc.test" }],
  });
  expect(
    shareImpactOf(
      owner(),
      { paths: ["Trip"], versionId: null, access: "edit", recipientEmail: "new@dohc.test" },
      [{ id: "notify", collection: trip, codeFiles: [], steps: [http] }],
    ),
  ).toHaveLength(1);
});

// A share of a canvas leaves every list folder inside it out (ADR 0023), as
// the relay decides from its history of the canvas's list folders. Its
// recipient can't change those lists' automations, so they keep running.
describe("lists inside a shared canvas", () => {
  const CANVAS = "canvas-11111111-2222-4333-8444-555555555555";
  const stock = { path: `${CANVAS}/Stock`, name: "Stock" };
  const http: ReachStep = { kind: "http", target: "hooks.example.com", stepOrdinal: 0 };
  const steps = [http, personal(OWNER), change(stock)];
  const run = (roster: ReachRoster, collection = stock) =>
    checkAutomationReach(roster, { id: "a", collection, codeFiles: [], steps });
  const canvasShare = (paths: string[] = [CANVAS], access: "view" | "edit" = "edit") =>
    grant(ana, { paths, access });
  const withFolders = (
    folders: string[] | undefined,
    ...grants: RosterGrant[]
  ): Extract<ReachRoster, { kind: "owner" }> => ({
    kind: "owner",
    ownerUserId: OWNER,
    grants,
    ...(folders ? { canvasListFolders: folders } : {}),
  });

  it("keeps an outbound webhook and an automation on a left-out list running at Edit", () => {
    expect(run(withFolders([stock.path], canvasShare()))).toEqual(steps.map(() => allowed));
    // The server's folder spelling need not match the path's.
    expect(run(withFolders([`${CANVAS}/STOCK`], canvasShare()))).toEqual(steps.map(() => allowed));
  });

  it("counts whoever a share lets change an included list's records as an editor of code kept in one", () => {
    const tasks = { path: "Tasks", name: "Tasks" };
    const runs = [http, change(tasks), change(trip)];
    const includes = (access: "view" | "edit", collections = [tasks.path]) => {
      const shared = canvasShare([CANVAS], access);
      return withFolders([], { ...shared, files: { ...shared.files!, collections } });
    };
    const verdicts = (roster: ReachRoster, codeFile?: string) =>
      checkAutomationReach(roster, {
        id: "a",
        collection: tasks,
        codeFiles: codeFile ? [codeFile] : [],
        steps: runs,
      }).map((verdict) => verdict.allowed);
    const all = [true, true, true];
    // They can view and change the list, and nothing outside it.
    expect(verdicts(includes("edit"), "Tasks/code.md")).toEqual([false, true, false]);
    expect(verdicts(includes("edit"), "tasks/Code.MD")).toEqual([false, true, false]);
    expect(verdicts(includes("edit"))).toEqual(all);
    for (const kept of ["Tasks/code.js", "Tasks/lib/code.md", "Tasks/collection.yaml"])
      expect(verdicts(includes("edit"), kept), kept).toEqual(all);
    expect(verdicts(includes("view"), "Tasks/code.md")).toEqual(all);
    expect(verdicts(includes("edit", ["Contacts"]), "Tasks/code.md")).toEqual(all);
    expect(
      shareImpactOf(
        withFolders([]),
        {
          paths: [CANVAS],
          versionId: null,
          collections: [tasks.path],
          access: "edit",
          recipientEmail: ana.email,
        },
        [{ id: "a", collection: tasks, codeFiles: ["Tasks/code.md"], steps: runs }],
      ).map(({ step }) => step),
    ).toEqual([0, 2]);
  });

  it("keeps a folder that once held a list left out, from the server's history alone", () => {
    // Stock's automation runs code kept in a folder that held a list once and
    // holds none now. The server's history still names it, so the recipient
    // can't edit the code there.
    const code = [`${CANVAS}/Old stock/run.js`];
    const withCode = (folders: string[]) =>
      checkAutomationReach(withFolders(folders, canvasShare()), {
        id: "a",
        collection: stock,
        codeFiles: code,
        steps,
      });
    expect(withCode([stock.path, `${CANVAS}/Old stock`])).toEqual(steps.map(() => allowed));
    expect(withCode([stock.path])[0]).toMatchObject({ allowed: false });
  });

  it("still stops an ordinary shared folder, a canvas folder that never held a list, and a list the share names itself", () => {
    const orders = { path: "Shop/Orders", name: "Orders" };
    expect(
      run(withFolders([stock.path], grant(ana, { paths: ["Shop"], access: "edit" })), orders)[0],
    ).toEqual(
      stopped(
        "This step sends a webhook to hooks.example.com, and ana@dohc.test can also edit Orders.",
      ),
    );
    const notes = { path: `${CANVAS}/Notes`, name: "Notes" };
    expect(run(withFolders([stock.path], canvasShare()), notes)[0]).toMatchObject({
      allowed: false,
    });
    // A grant of the list folder itself still counts as reaching it.
    for (const paths of [[stock.path], [CANVAS, stock.path]])
      expect(run(withFolders([stock.path], canvasShare(paths)))[0]).toMatchObject({
        allowed: false,
      });
    // A list outside the canvas that the same share names.
    const outside = { path: "Stock", name: "Stock" };
    expect(
      run(withFolders([stock.path], canvasShare([CANVAS, "Stock"])), outside)[0],
    ).toMatchObject({
      allowed: false,
    });
  });

  it("keeps stopping when the server's list folders are unknown", () => {
    expect(run(withFolders(undefined, canvasShare()))[0]).toEqual(
      stopped(
        "This step sends a webhook to hooks.example.com, and ana@dohc.test can also edit Stock.",
      ),
    );
  });

  it("previews a canvas share at Edit as stopping nothing on its lists, and an ordinary one as before", () => {
    const automations = [{ id: "a", collection: stock, codeFiles: [], steps: [http] }];
    const share = (paths: string[]) => ({
      paths,
      versionId: null,
      access: "edit" as const,
      recipientEmail: "ana@dohc.test",
    });
    expect(shareImpactOf(withFolders([stock.path]), share([CANVAS]), automations)).toEqual([]);
    expect(shareImpactOf(withFolders(undefined), share([CANVAS]), automations)).toHaveLength(1);
    expect(shareImpactOf(withFolders([stock.path]), share([stock.path]), automations)).toHaveLength(
      1,
    );
  });

  it("never reaches a list inside a canvas through a file grant, whatever the server's folders say", () => {
    const secret = { path: `${CANVAS}/Secret`, name: "Secret" };
    const orders = { path: "Orders", name: "Orders" };
    const ordersShare = grant(ana, { paths: ["Orders"], access: "edit" });
    const uses = (roster: ReachRoster) =>
      checkAutomationReach(roster, {
        id: "a",
        collection: orders,
        codeFiles: [],
        steps: [find(secret), change(secret)],
      });
    // Unknown, out of date (Secret was made after the listing), and current.
    for (const folders of [undefined, [stock.path], [stock.path, secret.path]])
      expect(uses(withFolders(folders, ordersShare, canvasShare())), String(folders)).toEqual([
        stopped("ana@dohc.test cannot view Secret."),
        stopped("ana@dohc.test cannot edit Secret."),
      ]);
    // The server leaves a list out of a grant of its own folder too, in any spelling.
    for (const path of [secret.path, `${CANVAS}/secret`])
      expect(uses(withFolders(undefined, ordersShare, canvasShare([path]))), path).toEqual([
        stopped("ana@dohc.test cannot view Secret."),
        stopped("ana@dohc.test cannot edit Secret."),
      ]);
  });

  it("doesn't notify someone a canvas or one of its lists is shared with about that list", () => {
    const viewer = (paths: string[]) => grant(ben, { paths, access: "view" });
    const tell = (roster: ReachRoster) => check(roster, notify(ben.userId, "Ben"), stock);
    for (const folders of [undefined, [stock.path]])
      expect(tell(withFolders(folders, viewer([CANVAS]))), String(folders)).toEqual(
        stopped("ben@dohc.test cannot view Stock."),
      );
    expect(tell(withFolders(undefined, viewer([stock.path])))).toEqual(
      stopped("ben@dohc.test cannot view Stock."),
    );
  });

  it("reaches a Collection outside every canvas only by its exact path", () => {
    const orders = { path: "Shop/Orders", name: "Orders" };
    const uses = (paths: string[]) =>
      check(
        owner(
          grant(ana, { paths: ["Trip"], access: "edit" }),
          grant(ana, { paths, access: "edit" }),
        ),
        find(orders),
      );
    expect(uses(["Shop"])).toEqual(allowed);
    expect(uses(["shop"])).toEqual(stopped("ana@dohc.test cannot view Orders."));
  });

  it("leaves nothing out of a share outside every canvas, even below a folder the server names", () => {
    const orders = { path: "Shop/Orders", name: "Orders" };
    expect(
      run(withFolders([orders.path], grant(ana, { paths: ["Shop"], access: "edit" })), orders)[0],
    ).toMatchObject({ allowed: false });
    expect(canvasListsLeftOut(["Shop"], ["Shop/Orders"])).toBeNull();
  });

  it("leaves nothing out below a canvas folder that once held a list itself", () => {
    // The relay leaves nothing out below a granted path that is left out.
    expect(run(withFolders([CANVAS, stock.path], canvasShare()))[0]).toMatchObject({
      allowed: false,
    });
  });

  it("previews a proposed share by the path the server stores for it", () => {
    const orders = { path: "Shop/Orders", name: "Orders" };
    const automations = [{ id: "a", collection: orders, codeFiles: [], steps: [http] }];
    for (const path of ["Shop", "Shop/", "./Shop"])
      expect(
        shareImpactOf(
          withFolders([]),
          { paths: [path], versionId: null, access: "edit", recipientEmail: "ana@dohc.test" },
          automations,
        ),
        path,
      ).toHaveLength(1);
  });

  it("checks a former editor's writes against everything its paths covered", () => {
    const roster: ReachRoster = {
      ...withFolders([stock.path], canvasShare()),
      formerEditors: [
        {
          grantId: "g-canvas",
          generation: 1,
          holder: "person",
          recipientEmail: "ana@dohc.test",
          files: { paths: [CANVAS], versionId: null },
        },
      ],
    };
    expect(run(roster)[0]).toEqual({
      allowed: true,
      formerStops: [{ evidence: "g-canvas#1", name: "ana@dohc.test" }],
    });
  });
});
