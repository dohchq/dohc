import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { type Automation } from "@dohc/workspace-contracts/automations";
import type { CollectionAutomations } from "@dohc/automation-executor/collection-automations";
import type { ReachRoster } from "@dohc/automation-executor/automation-reach";
import { createServerRuns, type ServerAnswer, type ServerRequest } from "../automations/serverRuns";

type ServerReply = Omit<NonNullable<ServerAnswer>, "asker"> | null;
import { automationPlaceOperations } from "./bridgeContract";
import { CHANNELS } from "./channels";
import { registerCollectionAutomationsIpc } from "./collectionAutomationsIpc";
import { createAutomationControls } from "../workspaces/automationControls";

const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const stamp = {
  id: "stamp",
  name: "Stamp",
  enabled: true,
  when: {
    kind: "field-changed",
    field: "Status",
    to: { kind: "literal", value: "Done" },
    table: null,
  },
  if: null,
  do: [
    {
      kind: "set",
      values: [{ field: "Finished on", value: { kind: "formula", expression: "today()" } }],
      records: null,
      operation: null,
    },
  ],
};

function fixture(
  options: {
    file?: string;
    sharedView?: boolean;
    access?: "view" | "comment" | "edit";
    version?: boolean;
    fileOnly?: boolean;
    /** The relay's answers to the owner's server routes; null: this computer cannot ask as the owner. */
    server?: (request: ServerRequest) => ServerReply | Promise<ServerReply>;
    /** The incoming webhooks main says a share would pause. */
    webhookStops?: (
      workspaceId: string,
      paths: readonly string[],
      options: { pushed: true; collections?: readonly string[] },
    ) => Promise<Array<{ webhookId: string; name: string; collectionPath: string }> | "unknown">;
    /** Who main lists as able to edit, for a share's automation check. */
    roster?: ReachRoster;
  } = {},
) {
  const handlers = new Map<string, (event: { sender: string }, payload: unknown) => unknown>();
  const createFile = vi.fn(async () => ({ path: "Tasks/automations.yaml" }));
  const writeText = vi.fn(async (_event: unknown, payload: { text: string }) => ({
    status: "written" as const,
    contentHash: sha256(payload.text),
  }));
  const reindexed: unknown[] = [];
  const fieldMarks = vi.fn(async (collectionPath: string) => [
    { field: "Finished on", automations: [`Stamp in ${collectionPath}`] },
  ]);
  const datasetFieldMarks = vi.fn(async (datasetId: string, table: string) => [
    { field: "Status", automations: [`Close in ${datasetId} ${table}`] },
  ]);
  const datasetCollection = vi.fn(async () => ({
    status: "found" as const,
    collectionPath: "Budget",
  }));
  const pinOperations = vi.fn(
    async (_path: string, automations: readonly Automation[], _saved: readonly Automation[]) => [
      ...automations,
    ],
  );
  const draftCannotRun = vi.fn(
    async (_path: string, _automation: Automation): Promise<string | null> =>
      "Budget has no approved operation named gone.",
  );
  const missingCodeFiles = vi.fn(
    async (_path: string, _automation: Automation): Promise<string[]> => [],
  );
  const draftFindProblems = vi.fn(
    async (
      _path: string,
      _automation: Automation,
    ): Promise<Array<{ path: string; problem: string }>> => [],
  );
  const groupsFor = vi.fn(async (_path: string) => [
    {
      name: "Trip",
      slug: "trip",
      ref: "Trip",
      readStopped: null,
      postStopped: "ana@dohc.test cannot post in Trip.",
    },
  ]);
  const peopleFor = vi.fn(async (_path: string) => ({
    status: "listed" as const,
    people: [
      {
        userId: "user-ana",
        name: "ana@dohc.test",
        you: false,
        noticeStopped: "ana@dohc.test cannot view Tasks.",
      },
    ],
  }));
  const stop = {
    automationId: "collection:Trip#spend",
    automationName: "Spend",
    definitionHash: "0123456789abcdef",
    step: "0",
    seq: 3,
    collection: "Trip",
    target: "Budget",
    action: "change" as const,
    stoppedFor: "ana@dohc.test",
  };
  const dismissStops = vi.fn(async () => undefined);
  const shareStop = {
    automationId: "collection:Trip#spend",
    automationName: "Spend",
    collectionPath: "Trip",
    target: "Budget",
    action: "change" as const,
  };
  const pushRecorded = vi.fn(async () => {});
  const shareImpact = vi.fn(async (_share: unknown, roster: ReachRoster) =>
    roster.kind === "unknown" ? ("unknown" as const) : [shareStop],
  );
  const oldRun = { claimId: "atc_old", state: "done" as const, writes: [] };
  const runs = vi.fn(async () => ({ runs: [], next: null }));
  const listedRun = vi.fn(async (_automationId: string, claimId: string) =>
    claimId === oldRun.claimId ? oldRun : null,
  );
  const retry = vi.fn(async () => ({ status: "queued" as const, press: false }));
  const undo = vi.fn(async () => ({ status: "refused" as const, reason: "here" }));
  const confirmReach = vi.fn(async () => "confirmed" as const);
  const asked: Array<[string, ServerRequest]> = [];
  const serverRuns = createServerRuns(async (workspaceId, request) => {
    asked.push([workspaceId, request]);
    const reply = options.server ? await options.server(request) : null;
    return reply && { ...reply, asker: { account: "owner", current: () => true } };
  });
  const executor = {
    runs,
    listedRun,
    retry,
    undo,
    confirmReach,
    pinOperations,
    draftCannotRun,
    missingCodeFiles,
    draftFindProblems,
    groupsFor,
    peopleFor,
    handleWatcherEvents: (events: unknown) => {
      reindexed.push(events);
    },
    fieldMarks,
    datasetFieldMarks,
    datasetCollection,
    whereIs: async (automationId: string) =>
      automationId === "collection:Tasks#stamp" ? { collectionPath: "Tasks", dataset: null } : null,
    holdState: () => ({ holds: [], stops: [stop], unreadable: false, unprovenPaths: [] }),
    dismissStops,
    shareImpact,
  } as unknown as CollectionAutomations;
  registerCollectionAutomationsIpc<
    string,
    { sender: string },
    {
      workspace: { workspaceId: string; rootPath: string };
      state: { collectionAutomations: CollectionAutomations };
    }
  >({
    registerHandler: (channel, handler) => handlers.set(channel, handler),
    assertTrustedSender: () => undefined,
    withRendererWorkspaceOperation: async (_sender, _workspaceId, _message, work) =>
      await work({
        workspace: { workspaceId: WORKSPACE_ID, rootPath: "/workspace" },
        state: { collectionAutomations: executor },
      }),
    sharedViewOf: () => (options.sharedView ? {} : null),
    controls: () =>
      createAutomationControls({
        resolve: async () => ({
          content:
            options.file === undefined || options.fileOnly
              ? null
              : { text: options.file, truncated: false, contentHash: sha256(options.file) },
          canSwitch: options.access === "edit" && !options.version && !options.fileOnly,
          delivery: null,
        }),
        write: async () => ({ status: "written", sync: "pending" }),
      }),
    readText: async () =>
      options.file === undefined
        ? null
        : { text: options.file, truncated: false, contentHash: sha256(options.file) },
    createFile,
    writeText,
    showItemInFolder: () => undefined,
    deletePath: async () => undefined,
    watchPress: () => undefined,
    serverRuns,
    relayUnreachable: (error) => error instanceof TypeError,
    pushRecorded,
    rosterForShare: async () =>
      options.roster ?? { kind: "owner", ownerUserId: "u-owner", grants: [] },
    ...(options.webhookStops ? { incomingWebhookShareStops: options.webhookStops } : {}),
  });
  const write = (payload: Record<string, unknown>) =>
    handlers.get(CHANNELS.writeCollectionAutomations)!(
      { sender: "window" },
      {
        workspaceId: WORKSPACE_ID,
        collectionPath: "Tasks",
        reformat: false,
        ...payload,
      },
    );
  const call = (channel: string, payload: Record<string, unknown>) =>
    handlers.get(channel)!({ sender: "window" }, { workspaceId: WORKSPACE_ID, ...payload });
  const marks = (collectionPath: string) =>
    handlers.get(CHANNELS.listCollectionFieldMarks)!(
      { sender: "window" },
      { workspaceId: WORKSPACE_ID, collectionPath },
    );
  const check = (payload: Record<string, unknown>) =>
    call(CHANNELS.checkCollectionAutomation, payload);
  return {
    asked,
    retry,
    undo,
    confirmReach,
    write,
    call,
    marks,
    runs,
    oldRun,
    stop,
    shareStop,
    fieldMarks,
    datasetFieldMarks,
    datasetCollection,
    pinOperations,
    draftCannotRun,
    missingCodeFiles,
    draftFindProblems,
    groupsFor,
    peopleFor,
    dismissStops,
    shareImpact,
    pushRecorded,
    check,
    createFile,
    writeText,
    reindexed,
  };
}

describe("writing automations.yaml from the panel", () => {
  it("replaces the file only over the content the panel read", async () => {
    const file = "version: 1\nautomations: []\n";
    const f = fixture({ file });
    await expect(
      f.write({ expectedContentHash: sha256("other"), automations: [stamp] }),
    ).resolves.toEqual({ status: "conflict" });
    expect(f.writeText).not.toHaveBeenCalled();
    await expect(
      f.write({ expectedContentHash: sha256(file), automations: [stamp] }),
    ).resolves.toMatchObject({ status: "written" });
    expect(f.writeText).toHaveBeenCalledWith(
      { sender: "window" },
      expect.objectContaining({
        relativePath: "Tasks/automations.yaml",
        expectedContentHash: sha256(file),
      }),
    );
  });

  it("refuses to write over entries dohc cannot read, and anything the file contract would turn off", async () => {
    const broken =
      "version: 1\nautomations:\n  - id: Not A Slug\n    name: Broken\n    when: record-added\n    do: [{set: {X: 1}}]\n";
    await expect(
      fixture({ file: broken }).write({
        expectedContentHash: sha256(broken),
        automations: [stamp],
      }),
    ).resolves.toEqual({ status: "unreadable" });
    const f = fixture();
    await expect(
      f.write({ expectedContentHash: null, automations: [{ ...stamp, id: "Not A Slug" }] }),
    ).resolves.toMatchObject({ status: "refused", diagnostics: [{ code: "invalid-id" }] });
    await expect(
      f.write({ expectedContentHash: null, automations: [{ ...stamp, do: "set everything" }] }),
    ).resolves.toMatchObject({ status: "refused" });
    expect(f.createFile).not.toHaveBeenCalled();
  });
});

describe("finding an automation's Collection for a Notice", () => {
  it("names where it is now, says when nothing here runs it, and refuses in a shared view", async () => {
    const find = (automationId: string, sharedView = false) =>
      fixture({ sharedView }).call(automationPlaceOperations.findAutomationCollection.channel, {
        automationId,
      });
    await expect(find("collection:Tasks#stamp")).resolves.toEqual({
      status: "found",
      collectionPath: "Tasks",
      dataset: null,
    });
    await expect(find("collection:Gone#stamp")).resolves.toEqual({ status: "missing" });
    await expect(find("collection:Tasks#stamp", true)).resolves.toEqual({
      status: "unavailable",
    });
  });
});

describe("checking what a share would pause", () => {
  const ask = (fixtureOptions: Parameters<typeof fixture>[0]) =>
    fixture(fixtureOptions).call(CHANNELS.automationShareImpact, {
      paths: ["Trip"],
      access: "view",
      recipientEmail: "ana@dohc.test",
    });

  it("names the incoming webhooks it pauses, and says when they couldn't be checked", async () => {
    const paused = { webhookId: "wh-1", name: "Orders", collectionPath: "Trip" };
    await expect(ask({ webhookStops: async () => [paused] })).resolves.toEqual({
      stops: [],
      pausedWebhooks: [paused],
    });
    await expect(ask({ webhookStops: async () => [] })).resolves.toEqual({ stops: [] });
    await expect(ask({ webhookStops: async () => "unknown" })).resolves.toEqual({
      stops: [],
      webhooksUnchecked: true,
    });
  });

  it("checks an Edit share's automations against a listing made for it, and says when there is none", async () => {
    const edit = (roster?: ReachRoster) =>
      fixture({ roster }).call(CHANNELS.automationShareImpact, {
        paths: ["Trip"],
        access: "edit",
        recipientEmail: "ana@dohc.test",
      });
    await expect(edit()).resolves.toMatchObject({ stops: [{ automationName: "Spend" }] });
    await expect(
      edit({ kind: "unknown", problem: { kind: "unchecked", next: "Try again in a moment." } }),
    ).resolves.toEqual({ stops: [], automationsUnchecked: true });
  });

  it("sends what sync recorded once for both checks", async () => {
    const webhookStops = vi.fn(
      async (_workspaceId: string, _paths: readonly string[], _options: { pushed: true }) => [],
    );
    const f = fixture({ webhookStops });
    await f.call(CHANNELS.automationShareImpact, {
      paths: ["Trip"],
      access: "edit",
      recipientEmail: "ana@dohc.test",
    });
    expect(f.pushRecorded).toHaveBeenCalledTimes(1);
    expect(webhookStops).toHaveBeenCalledWith(WORKSPACE_ID, ["Trip"], { pushed: true });
  });

  it("asks about the automations and webhooks on the lists of files a canvas includes", async () => {
    const webhookStops = vi.fn(async () => []);
    const f = fixture({ webhookStops });
    const share = {
      paths: ["canvas-11111111-2222-4333-8444-555555555555"],
      collections: ["Trip"],
      recipientEmail: "ana@dohc.test",
    };
    await expect(
      f.call(CHANNELS.automationShareImpact, { ...share, access: "view" }),
    ).resolves.toEqual({ stops: [] });
    await f.call(CHANNELS.automationShareImpact, { ...share, access: "edit" });
    expect(f.shareImpact).toHaveBeenCalledWith(
      { ...share, versionId: null, access: "edit" },
      expect.anything(),
    );
    expect(webhookStops).toHaveBeenCalledWith(
      WORKSPACE_ID,
      ["canvas-11111111-2222-4333-8444-555555555555"],
      { pushed: true, collections: ["Trip"] },
    );
  });
});

describe("reading a Collection's automation runs", () => {
  it("refuses an answer from the server that is not a run, or not a success", async () => {
    const automation = { automationId: "collection:Tasks#stamp" };
    await expect(
      fixture({
        server: () => ({ status: 200, body: { ok: true, runs: [{ claimId: "server" }] } }),
      }).call(CHANNELS.listServerAutomationRuns, automation),
    ).rejects.toThrow();
    await expect(
      fixture({ server: () => ({ status: 500, body: { code: "internal_error" } }) }).call(
        CHANNELS.listServerAutomationRuns,
        automation,
      ),
    ).rejects.toThrow("Your server answered with 500.");
  });
});
