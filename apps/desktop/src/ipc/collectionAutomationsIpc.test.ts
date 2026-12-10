import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { type Automation } from "@dohc/workspace-contracts/automations";
import type { CollectionAutomations } from "@dohc/automation-executor/collection-automations";
import { createServerRuns, type ServerAnswer, type ServerRequest } from "../automations/serverRuns";

type ServerReply = Omit<NonNullable<ServerAnswer>, "asker"> | null;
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
  const shareImpact = vi.fn(async () => [shareStop]);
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
    check,
    createFile,
    writeText,
    reindexed,
  };
}

describe("steps a share stops", () => {
  it("asks the executor what a share with Edit would stop, as a share of paths", async () => {
    const f = fixture();
    await expect(
      f.call(CHANNELS.automationShareImpact, {
        recipientEmail: "ana@dohc.test",
        paths: ["Trip"],
        access: "edit",
      }),
    ).resolves.toEqual({ stops: [f.shareStop] });
    expect(f.shareImpact).toHaveBeenCalledWith({
      paths: ["Trip"],
      versionId: null,
      access: "edit",
      recipientEmail: "ana@dohc.test",
    });
    await f.call(CHANNELS.automationShareImpact, {
      recipientEmail: null,
      paths: ["Trip"],
      access: "edit",
    });
    expect(f.shareImpact).toHaveBeenLastCalledWith({
      paths: ["Trip"],
      versionId: null,
      access: "edit",
      recipientEmail: null,
    });
  });

  it("stops nothing and lists nothing in a shared view", async () => {
    const f = fixture({ sharedView: true });
    await expect(f.call(CHANNELS.listAutomationHolds, {})).resolves.toEqual({
      holds: [],
      stops: [],
      unreadable: false,
      unprovenPaths: [],
    });
    await expect(
      f.call(CHANNELS.automationShareImpact, {
        recipientEmail: "ana@dohc.test",
        paths: ["Trip"],
        access: "edit",
      }),
    ).resolves.toEqual({ stops: [] });
    expect(f.shareImpact).not.toHaveBeenCalled();
  });
});

describe("writing automations.yaml from the panel", () => {
  it("reads a saved version without allowing a switch and never infers a file share's sibling", async () => {
    const version = fixture({
      sharedView: true,
      access: "edit",
      version: true,
      file: "version: 1\nautomations: []\n",
    });
    await expect(
      version.call(CHANNELS.listCollectionAutomations, { collectionPath: "Tasks" }),
    ).resolves.toMatchObject({
      status: "shared",
      definitions: { canSwitch: false, file: { status: "read" } },
    });
    const file = fixture({
      sharedView: true,
      access: "edit",
      fileOnly: true,
      file: "version: 1\nautomations: []\n",
    });
    await expect(
      file.call(CHANNELS.listCollectionAutomations, { collectionPath: "Tasks" }),
    ).resolves.toMatchObject({
      status: "shared",
      definitions: { canSwitch: false, file: { status: "missing" } },
    });
  });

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

  it("answers unavailable in a shared view, whose automations run on the owner's computer", async () => {
    await expect(
      fixture({ sharedView: true }).write({ expectedContentHash: null, automations: [stamp] }),
    ).resolves.toEqual({ status: "unavailable" });
  });
});

describe("reading a Collection's automation runs", () => {
  it("reads the page after the one before, and one run by its id however old", async () => {
    const f = fixture();
    await expect(
      f.call(CHANNELS.listCollectionAutomationRuns, {
        automationId: "collection:Tasks#stamp",
        before: "5:atc_five",
      }),
    ).resolves.toEqual({ status: "listed", runs: [], next: null });
    expect(f.runs).toHaveBeenCalledWith("collection:Tasks#stamp", "5:atc_five");
    await expect(
      f.call(CHANNELS.getCollectionAutomationRun, {
        automationId: "collection:Tasks#stamp",
        claimId: "atc_old",
        onServer: false,
      }),
    ).resolves.toEqual({ status: "found", run: f.oldRun });
    await expect(
      f.call(CHANNELS.getCollectionAutomationRun, {
        automationId: "collection:Tasks#stamp",
        claimId: "atc_gone",
        onServer: false,
      }),
    ).resolves.toEqual({ status: "missing" });
  });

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

describe("acting on a run where it ran", () => {
  const claim = { automationId: "collection:Tasks#stamp", claimId: "claim-1" };

  it("runs Try again, Undo, and Allow on this computer unless the run is the server's", async () => {
    const f = fixture({
      server: (request) => ({
        status: 200,
        body: {
          ok: true,
          ...(request.action === "allow"
            ? { status: "changed" }
            : { status: "refused", reason: "server" }),
        },
      }),
    });
    await expect(
      f.call(CHANNELS.retryCollectionAutomation, { ...claim, startOver: false, onServer: false }),
    ).resolves.toEqual({ status: "queued", press: false });
    await expect(
      f.call(CHANNELS.retryCollectionAutomation, { ...claim, startOver: true, onServer: true }),
    ).resolves.toEqual({ status: "refused", reason: "server" });
    await expect(
      f.call(CHANNELS.undoCollectionAutomationRun, { ...claim, deletes: null, onServer: false }),
    ).resolves.toEqual({ status: "refused", reason: "here" });
    await expect(
      f.call(CHANNELS.undoCollectionAutomationRun, { ...claim, deletes: null, onServer: true }),
    ).resolves.toEqual({ status: "refused", reason: "server" });
    const hold = {
      automationId: claim.automationId,
      definitionHash: "0123456789abcdef",
      step: "0",
      seq: 3,
    };
    await expect(
      f.call(CHANNELS.confirmCollectionAutomationStep, { ...hold, onServer: false }),
    ).resolves.toEqual({ status: "confirmed" });
    await expect(
      f.call(CHANNELS.confirmCollectionAutomationStep, { ...hold, onServer: true }),
    ).resolves.toEqual({ status: "changed" });
    expect(f.retry).toHaveBeenCalledTimes(1);
    expect(f.undo).toHaveBeenCalledTimes(1);
    expect(f.confirmReach).toHaveBeenCalledWith(hold);
    expect(f.asked.map(([, request]) => request)).toEqual([
      { method: "POST", action: "retry", body: { ...claim, startOver: true } },
      { method: "POST", action: "undo", body: { ...claim, deletes: null } },
      { method: "POST", action: "allow", body: hold },
    ]);
  });

  it("lists the steps the server holds, and none in a shared view", async () => {
    const held = {
      automationId: "collection:Tasks#stamp",
      automationName: "Stamp",
      definitionHash: "0123456789abcdef",
      step: "0",
      seq: 3,
      collectionPath: "Tasks",
      collection: "Tasks",
      target: "Invoices",
      action: "change",
      stoppedFor: null,
      fileUnread: false,
    };
    const server = () => ({ status: 200, body: { ok: true, holds: [held] } });
    await expect(fixture({ server }).call(CHANNELS.listServerAutomationHolds, {})).resolves.toEqual(
      { holds: [held] },
    );
    const shared = fixture({ server, sharedView: true });
    await expect(shared.call(CHANNELS.listServerAutomationHolds, {})).resolves.toEqual({
      holds: [],
    });
    expect(shared.asked).toEqual([]);
  });
});
