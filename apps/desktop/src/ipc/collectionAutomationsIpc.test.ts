import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { type Automation } from "@dohc/workspace-contracts/automations";
import type { CollectionAutomations } from "@dohc/automation-executor/collection-automations";
import type { ReachRoster } from "@dohc/automation-executor/automation-reach";
import { createServerRuns } from "../automations/serverRuns";
import { automationPlaceOperations } from "./bridgeContract";
import { CHANNELS } from "./channels";
import { registerCollectionAutomationsIpc } from "./collectionAutomationsIpc";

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
    offline?: boolean;
    /** The incoming webhooks main says a share would pause. */
    webhookStops?: (
      workspaceId: string,
      paths: readonly string[],
      collections?: readonly string[],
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
  const shareStop = {
    automationId: "collection:Trip#spend",
    automationName: "Spend",
    collectionPath: "Trip",
    target: "Budget",
    action: "change" as const,
  };
  const pushRecorded = vi.fn(async () => {});
  const executor = {
    pinOperations: async (_path: string, automations: readonly Automation[]) => [...automations],
    handleWatcherEvents: () => undefined,
    whereIs: async (automationId: string) =>
      automationId === "collection:Tasks#stamp" ? { collectionPath: "Tasks", dataset: null } : null,
    shareImpact: async (_share: unknown, roster: ReachRoster) =>
      roster.kind === "unknown" ? "unknown" : [shareStop],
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
    controls: () => {
      throw new Error("Unexpected automation controls request");
    },
    readText: async () =>
      options.file === undefined
        ? null
        : { text: options.file, truncated: false, contentHash: sha256(options.file) },
    createFile,
    writeText,
    showItemInFolder: () => undefined,
    deletePath: async () => undefined,
    watchPress: () => undefined,
    serverRuns: createServerRuns(async () => {
      if (options.offline) throw new TypeError("offline");
      return null;
    }),
    relayUnreachable: (error) => error instanceof TypeError,
    pushRecorded,
    rosterForShare: async () =>
      options.roster ?? { kind: "owner", ownerUserId: "u-owner", grants: [] },
    incomingWebhookShareStops: options.webhookStops ?? (async () => []),
  });
  const call = (channel: string, payload: Record<string, unknown>) =>
    handlers.get(channel)!({ sender: "window" }, { workspaceId: WORKSPACE_ID, ...payload });
  const write = (payload: Record<string, unknown>) =>
    call(CHANNELS.writeCollectionAutomations, {
      collectionPath: "Tasks",
      reformat: false,
      ...payload,
    });
  return { write, call, pushRecorded, createFile, writeText };
}

it("distinguishes an offline run list from a workspace without server history", async () => {
  const list = (options: Parameters<typeof fixture>[0]) =>
    fixture(options).call(CHANNELS.listServerAutomationRuns, {
      automationId: "collection:Tasks#stamp",
    });
  await expect(list({ offline: true })).resolves.toEqual({ runs: null, next: null, offline: true });
  await expect(list({})).resolves.toEqual({ runs: null, next: null });
  await expect(list({ sharedView: true, offline: true })).resolves.toEqual({
    runs: null,
    next: null,
    reason: expect.any(String),
  });
});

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

describe("finding an automation from the panel", () => {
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

  it("first sends what sync recorded, at View too: the share brings comments by where the server has its files", async () => {
    const f = fixture({});
    await f.call(CHANNELS.automationShareImpact, {
      paths: ["Trip"],
      access: "view",
      recipientEmail: "ana@dohc.test",
    });
    expect(f.pushRecorded).toHaveBeenCalledOnce();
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
});
