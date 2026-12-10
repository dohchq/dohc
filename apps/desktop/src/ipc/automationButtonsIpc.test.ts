import { describe, expect, it, vi } from "vitest";
import type { DatasetDescription } from "@dohc/security-contract/dataset";
import type { CollectionRecord } from "@dohc/workspace-contracts/collection";
import type { CollectionAutomations } from "@dohc/automation-executor/collection-automations";
import { SHARED_BUTTON_DENIED } from "@dohc/automation-executor/button-presser";
import type { RelayButtonInspection, RelayButtonTarget } from "@dohc/workspace-contracts/relay";
import {
  createPressWindows,
  refreshSharedButtonInspections,
  registerAutomationButtonsIpc,
  type NamedPress,
  type PressCaller,
} from "./automationButtonsIpc";
import { JOINED_BY_ANOTHER_ACCOUNT } from "./joinedAccountWords";
import { windowEvents } from "./bridgeContract";
import { CHANNELS } from "./channels";
import { createRemoteDatasetData } from "../workspaces/remoteDataset";

const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";
const PRESS_ID = "4f2d3c1a-9b8e-4c7d-a6f5-0e1d2c3b4a59";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const SERVER_SESSION = {
  serverUrl: "https://account.example",
  relayUrl: "https://relay.example",
  userId: "user-main",
  token: "test-only",
  email: "main@example.test",
};
const ownerButtonId = (target: RelayButtonTarget) =>
  `collection:${target.collectionPath.replaceAll("/", "-")}#${target.automationId}`;

class FakeWindow {
  readonly sent: Array<{ channel: string; payload: unknown }> = [];
  destroyed = false;
  workspaceId: string | null = WORKSPACE_ID;
  isDestroyed() {
    return this.destroyed;
  }
  send(channel: string, payload: unknown) {
    this.sent.push({ channel, payload });
  }
}

const dataset = JSON.stringify({
  formatVersion: 1,
  datasetId: id(1),
  name: "Billing",
  schemaPath: "Billing/schema.sql",
  operationsPath: "Billing/operations.js",
  tables: [
    {
      tableId: id(2),
      name: "Invoices",
      sqlName: "invoices",
      primaryKey: "id",
      fields: [
        { fieldId: id(3), name: "ID", sqlColumn: "id", type: "text", required: true, unique: true },
      ],
    },
  ],
  operations: [
    {
      operationId: id(4),
      name: "list",
      label: "List",
      tableId: id(2),
      kind: "read",
      access: "helper",
      readOnly: true,
      fieldIds: [id(3)],
    },
    {
      operationId: id(5),
      name: "add",
      label: "Add",
      tableId: id(2),
      kind: "create",
      access: "helper",
      readOnly: false,
      fieldIds: [],
    },
  ],
});

function fixture(
  options: {
    shareView?: unknown;
    files?: Record<string, string>;
    pressed?: Awaited<ReturnType<CollectionAutomations["press"]>>;
    waiting?: "roster" | "held" | "busy";
    described?: string[];
    buttons?: Record<string, string[]>;
    datasetIn?: string;
    irreversible?: Array<{ name: string; label: string }>;
    datasetState?: { kind: "disabled"; reason: string };
    remembered?: boolean;
    inspection?: RelayButtonInspection;
    inspect?: (targets: readonly RelayButtonTarget[]) => Promise<RelayButtonInspection[]>;
    fields?: string[];
    /** The dataset is on the workspace's server: this fake relay answers its presses. */
    server?: (path: string, body: unknown) => unknown;
  } = {},
) {
  const handlers = new Map<string, (event: { sender: FakeWindow }, payload: unknown) => unknown>();
  const window = new FakeWindow();
  const pressWindows = createPressWindows<FakeWindow>((sender) => sender.workspaceId);
  const executor = {
    buttons: vi.fn(
      async (
        _path: string,
        fields: readonly string[],
        _describe: Parameters<CollectionAutomations["buttons"]>[2],
      ) =>
        fields.map((field) => ({
          field,
          state: {
            kind: "ready",
            automationId: `collection:Invoices#${field}`,
            ...(options.irreversible ? { irreversible: options.irreversible } : {}),
          },
        })),
    ),
    documentPressed: vi.fn(async () => options.remembered ?? false),
    press: vi.fn(
      async (
        _input: unknown,
        watch: (claimId: string, waiting: "roster" | "held" | "busy" | null) => void,
        checkNew: () => Promise<void>,
        _describe: Parameters<CollectionAutomations["press"]>[3],
      ) => {
        await checkNew();
        const pressed = options.pressed ?? {
          busy: false as const,
          claimId: "atc_press",
          settled: null,
        };
        if (!pressed.busy && pressed.settled === null)
          watch(pressed.claimId, options.waiting ?? null);
        return pressed;
      },
    ),
    datasetButtons: vi.fn(
      async (
        _datasetId: string,
        buttons: ReadonlyArray<{ field: string }>,
        _describe: Parameters<CollectionAutomations["datasetButtons"]>[2],
      ) =>
        buttons.map(
          ({ field }) =>
            options.datasetState ?? {
              kind: "ready",
              automationId: `collection:Billing#${field}`,
              ...(options.irreversible ? { irreversible: options.irreversible } : {}),
            },
        ),
    ),
    datasetPressed: vi.fn(async (_pressId: string) => options.remembered ?? false),
    datasetIn: vi.fn(async (_collectionPath: string) => options.datasetIn ?? null),
    pressDataset: vi.fn(
      async (
        _input: unknown,
        _describe: Parameters<CollectionAutomations["pressDataset"]>[1],
        watch: (claimId: string, waiting: "roster" | "held" | "busy" | null) => void,
      ) => {
        const pressed = options.pressed ?? {
          busy: false as const,
          claimId: "a".repeat(64),
          settled: null,
        };
        if (!pressed.busy && pressed.settled === null)
          watch(pressed.claimId, options.waiting ?? null);
        return pressed;
      },
    ),
  };
  const serverRelay =
    options.server === undefined
      ? null
      : vi.fn(async (_credentials: unknown, path: string, init: RequestInit) =>
          options.server!(path, JSON.parse(String(init.body))),
        );
  const buttonFields = vi.fn(async () => options.fields ?? ["Mark paid"]);
  const relayPress = vi.fn(
    async (
      _operation: unknown,
      _input: { pressId: string; automationId: string; recordId: string },
    ) => undefined,
  );
  const relayInspect = vi.fn(
    async (
      _operation: unknown,
      targets: readonly RelayButtonTarget[],
    ): Promise<RelayButtonInspection[]> =>
      options.inspect
        ? options.inspect(targets)
        : targets.map(
            (target) =>
              options.inspection ?? {
                kind: "ready",
                ...target,
                automationId: ownerButtonId(target),
                irreversible: [],
              },
          ),
  );
  const invoice: CollectionRecord = {
    id: "rec_invoice12",
    path: "Invoices/12.md",
    conflicted: false,
    values: [],
  };
  const recordAt = vi.fn(async (_operation: unknown, path: string) =>
    path === "Invoices/12.md" ? { collectionPath: "Invoices", record: invoice } : null,
  );
  const describeDataset = vi.fn(
    async (
      _sender: FakeWindow,
      _workspaceId: string,
      datasetId: string,
    ): Promise<DatasetDescription> => {
      const definition = JSON.parse(dataset) as { operations: DatasetDescription["operations"] };
      return {
        datasetId,
        name: "Billing",
        revision: 1,
        revisionSha256: "a".repeat(64),
        tables: Object.entries(options.buttons ?? { Invoices: [] }).map(
          ([name, buttons], table) => ({
            tableId: table === 0 ? id(2) : id(20 + table),
            name,
            fields: [
              {
                fieldId: id(3 + table * 100),
                name: "ID",
                type: "text",
                required: true,
                unique: true,
              },
              ...buttons.map((button, index) => ({
                fieldId: id(9 + table * 100 + index),
                name: button,
                type: "button" as const,
              })),
            ],
          }),
        ),
        operations: definition.operations.filter((operation) =>
          (options.described ?? []).includes(operation.name),
        ),
      };
    },
  );
  type Operation = {
    workspace: { workspaceId: string; rootPath: string; shareView?: unknown; attachmentId: symbol };
    state: { collectionAutomations: CollectionAutomations };
  };
  const attachmentId = Symbol("workspace");
  let account: string | null = "user-main";
  let otherAccount = false;
  const operation = (): Operation => ({
    workspace: {
      workspaceId: WORKSPACE_ID,
      rootPath: "/workspace",
      attachmentId,
      ...(options.shareView === undefined ? {} : { shareView: options.shareView }),
    },
    state: { collectionAutomations: executor as unknown as CollectionAutomations },
  });
  const readText = vi.fn(async (_root: string, path: string) => {
    const text =
      options.files?.[path] ??
      (["Invoices/collection.yaml", "Billing/Invoices/collection.yaml"].includes(path)
        ? "fields:\n  Mark paid:\n    type: button\n"
        : undefined);
    return text === undefined ? null : { text, truncated: false, contentHash: "hash" };
  });
  const presses = registerAutomationButtonsIpc<FakeWindow, { sender: FakeWindow }, Operation>({
    registerHandler: (channel, handler) => handlers.set(channel, handler),
    assertTrustedSender: () => undefined,
    withRendererWorkspaceOperation: async (_sender, _workspaceId, _message, work) => {
      const held = operation();
      let released = false;
      const scoped = {
        state: held.state,
        get workspace() {
          if (released) throw new Error("This workspace authority lease was released.");
          return held.workspace;
        },
      };
      try {
        return await work(scoped);
      } finally {
        released = true;
      }
    },
    readText,
    buttonFields,
    relayPress,
    relayInspect,
    inspectionAccount: async () => account,
    joinedByAnotherAccount: () => otherAccount,
    inspectionChanged: () =>
      window.send(windowEvents.collectionAutomationsChanged.channel, { workspaceId: WORKSPACE_ID }),
    serverCollection: async () =>
      serverRelay === null
        ? null
        : {
            data: createRemoteDatasetData({
              workspaceId: WORKSPACE_ID,
              credentials: SERVER_SESSION,
              credentialGeneration: 1,
              signal: new AbortController().signal,
              currentCredentialGeneration: () => 1,
              assertCurrent() {},
              relayJson: (credentials, path, init) =>
                serverRelay(credentials, path, { ...init, redirect: "error" }),
            }),
          },
    recordAt,
    describeDataset,
    pressedBy: async () => "user-main",
    pressWindows,
  });
  const call = (channel: string, payload: Record<string, unknown>) =>
    handlers.get(channel)!(
      { sender: window },
      { workspaceId: WORKSPACE_ID, collectionPath: "Invoices", ...payload },
    );
  const press = (payload: Record<string, unknown> = {}) =>
    call(CHANNELS.pressAutomationButton, {
      field: "Mark paid",
      recordId: "Invoices/12.md",
      pressId: PRESS_ID,
      ...payload,
    });
  const callDataset = (channel: string, payload: Record<string, unknown>) =>
    handlers.get(channel)!(
      { sender: window },
      { workspaceId: WORKSPACE_ID, datasetId: id(1), ...payload },
    );
  const pressDataset = (payload: Record<string, unknown> = {}) =>
    callDataset(CHANNELS.pressAutomationButton, {
      table: "Invoices",
      field: "Mark paid",
      recordId: "12",
      pressId: PRESS_ID,
      ...payload,
    });
  const waits: Array<string | null> = [];
  const named = (
    input: Partial<NamedPress> = {},
    by: PressCaller<Operation>["by"] = { kind: "human" },
  ) =>
    presses.pressNamed(
      {
        workspaceId: WORKSPACE_ID,
        collectionPath: "Invoices",
        field: "Mark paid",
        recordId: "12",
        confirm: [],
        pressKey: "key-1",
        ...input,
      },
      {
        by,
        withOperation: async (work) => await work(operation()),
        describeDataset: async (datasetId) =>
          await describeDataset(window, WORKSPACE_ID, datasetId),
        watch: (_claimId, waiting) => {
          waits.push(waiting);
        },
      },
    );
  const changeAccount = (next: string | null, clear = true) => {
    account = next;
    if (clear) presses.clearInspections();
  };
  const signInElsewhere = (other: boolean) => {
    otherAccount = other;
    presses.clearInspections();
  };
  const credentialsChanged = (next: string | null) => {
    account = next;
    refreshSharedButtonInspections(presses.clearInspections, [WORKSPACE_ID], (workspaceId) =>
      window.send(windowEvents.collectionAutomationsChanged.channel, { workspaceId }),
    );
  };
  return {
    call,
    press,
    callDataset,
    pressDataset,
    named,
    waits,
    executor,
    buttonFields,
    readText,
    relayPress,
    relayInspect,
    describeDataset,
    window,
    pressWindows,
    invoice,
    changeAccount,
    signInElsewhere,
    credentialsChanged,
    serverRelay,
  };
}

async function expectCallerDescriptions(
  f: ReturnType<typeof fixture>,
  describe: Parameters<CollectionAutomations["pressDataset"]>[1],
) {
  const calls = f.describeDataset.mock.calls.length;
  const sourceCall = f.describeDataset.mock.calls.findLastIndex(
    ([, , datasetId]) => datasetId === id(1),
  );
  const source = await f.describeDataset.mock.results[sourceCall]!.value;
  await expect(describe(id(1))).resolves.toBe(source);
  expect(f.describeDataset).toHaveBeenCalledTimes(calls);
  const destination = { ...source, datasetId: id(50), operations: [] };
  f.describeDataset.mockResolvedValueOnce(destination);
  await expect(describe(id(50))).resolves.toBe(destination);
  expect(f.describeDataset).toHaveBeenLastCalledWith(f.window, WORKSPACE_ID, id(50));
}

const PAID_FILE =
  "version: 1\nautomations:\n  - id: paid\n    name: Paid\n    when: {button: Mark paid}\n    do: [{set: {Paid: true}}]\n";
const editShare = (paths: string[], access = "edit") => ({
  shareId: "share-1",
  recipientUserId: "recipient-1",
  granterEmail: "owner@example.com",
  genericChatWritable: false,
  grantedSelector: { paths, versionId: null, access },
});

describe("dataset operations from shared document buttons", () => {
  it.each([false, true])("isolates answers by account with explicit clearing %s", async (clear) => {
    const inspect = vi.fn(
      async (targets: readonly RelayButtonTarget[]): Promise<RelayButtonInspection[]> =>
        targets.map((target) => ({
          kind: "ready",
          ...target,
          automationId: ownerButtonId(target),
          irreversible: [],
        })),
    );
    const f = fixture({
      shareView: editShare(["Invoices"]),
      files: { "Invoices/automations.yaml": PAID_FILE },
      inspect,
    });
    await f.call(CHANNELS.listAutomationButtons, {});
    await vi.waitFor(() => expect(f.window.sent).toHaveLength(1));
    inspect.mockImplementation(() => new Promise(() => undefined));
    f.changeAccount("user-other", clear);
    await expect(f.call(CHANNELS.listAutomationButtons, {})).resolves.toMatchObject({
      buttons: [{ state: { kind: "checking" } }],
    });
    expect(inspect).toHaveBeenCalledTimes(2);
    if (clear) {
      f.changeAccount(null);
      await expect(f.call(CHANNELS.listAutomationButtons, {})).resolves.toMatchObject({
        buttons: [
          { state: { kind: "disabled", reason: "Sign in with Edit access to use this button." } },
        ],
      });
      f.changeAccount("user-main");
      await expect(f.call(CHANNELS.listAutomationButtons, {})).resolves.toMatchObject({
        buttons: [{ state: { kind: "checking" } }],
      });
      expect(inspect).toHaveBeenCalledTimes(3);
    } else {
      f.changeAccount("user-main", false);
      await expect(f.call(CHANNELS.listAutomationButtons, {})).resolves.toMatchObject({
        buttons: [{ state: { kind: "ready" } }],
      });
      expect(inspect).toHaveBeenCalledTimes(2);
    }
  });
  it("disables a joined workspace's shared buttons and refuses a press while another account is signed in", async () => {
    const f = fixture({
      shareView: editShare(["Invoices"]),
      files: { "Invoices/automations.yaml": PAID_FILE },
    });
    await vi.waitFor(async () => {
      await expect(f.call(CHANNELS.listAutomationButtons, {})).resolves.toMatchObject({
        buttons: [{ state: { kind: "ready" } }],
      });
    });
    f.signInElsewhere(true);
    await expect(f.call(CHANNELS.listAutomationButtons, {})).resolves.toMatchObject({
      buttons: [{ state: { kind: "disabled", reason: JOINED_BY_ANOTHER_ACCOUNT } }],
    });
    await expect(f.named()).rejects.toThrow(JOINED_BY_ANOTHER_ACCOUNT);
    expect(f.relayPress).not.toHaveBeenCalled();
    f.signInElsewhere(false);
    await expect(f.named()).resolves.toEqual({ busy: false, relayed: true });
    expect(f.relayPress).toHaveBeenCalledTimes(1);
  });
  it.each([
    [
      "Find",
      "      - find: 'true'\n        collection: Billing\n        operation: list\n        as: matches",
      { "Billing/dataset.json": dataset },
    ],
    [
      "Find without a pinned operation",
      "      - find: 'true'\n        collection: Billing\n        as: matches",
      { "Billing/dataset.json": dataset },
    ],
    [
      "invoke",
      "      - invoke: sendInvoice\n        collection: Billing\n        input: {id: 12}",
      { "Billing/dataset.json": dataset },
    ],
    [
      "nested step",
      "      - if: 'false'\n        do: [{set: {Paid: true}}]\n        otherwise:\n          - find: 'true'\n            collection: Billing\n            operation: list\n            as: matches",
      { "Billing/dataset.json": dataset },
    ],
    [
      "implicit read",
      "      - add-record: {Paid: false}\n        collection: Billing\n        operation: add\n        as: added\n      - set: {Paid: true}\n        records: added\n        operation: edit",
      { "Billing/dataset.json": dataset },
    ],
    [
      "missing destination",
      "      - find: 'true'\n        collection: Missing\n        as: matches",
      {},
    ],
    [
      "invalid destination",
      "      - find: 'true'\n        collection: Broken\n        as: matches",
      { "Broken/collection.yaml": "[" },
    ],
  ])(
    "disables the listing and refuses window and named presses for %s",
    async (_name, steps, files) => {
      const automations = `version: 1\nautomations:\n  - id: paid\n    name: Paid\n    when: {button: Mark paid}\n    do:\n${steps}\n`;
      const f = fixture({
        shareView: editShare(["Invoices"]),
        files: { ...files, "Invoices/automations.yaml": automations },
        inspection: { kind: "denied", reason: SHARED_BUTTON_DENIED },
      });
      const state = { kind: "disabled", reason: SHARED_BUTTON_DENIED };
      await vi.waitFor(async () => {
        await expect(f.call(CHANNELS.listAutomationButtons, {})).resolves.toMatchObject({
          buttons: [{ state }],
        });
      });
      await expect(f.press()).rejects.toThrow(SHARED_BUTTON_DENIED);
      await expect(f.named()).rejects.toThrow(SHARED_BUTTON_DENIED);
      await expect(f.press({ confirmed: ["sendInvoice"] })).rejects.toThrow(SHARED_BUTTON_DENIED);
      expect(f.relayPress).not.toHaveBeenCalled();
      expect(f.executor.press).not.toHaveBeenCalled();
      expect(f.describeDataset).not.toHaveBeenCalled();
    },
  );
});

describe("listing a Collection's buttons", () => {
  it("reads a shared view's buttons from its automations file, or shows them as needing Edit, without asking the executor", async () => {
    const owner = fixture({
      shareView: editShare(["Invoices"]),
      files: { "Invoices/automations.yaml": PAID_FILE },
    });
    await vi.waitFor(async () => {
      await expect(owner.call(CHANNELS.listAutomationButtons, {})).resolves.toEqual({
        buttons: [
          {
            field: "Mark paid",
            table: null,
            state: { kind: "ready", automationId: "collection:Invoices#paid" },
          },
        ],
      });
    });
    const none = fixture({ shareView: editShare(["Invoices"]) });
    await expect(none.call(CHANNELS.listAutomationButtons, {})).resolves.toEqual({
      buttons: [
        {
          field: "Mark paid",
          table: null,
          state: { kind: "no-automation", reason: "No automation uses this button." },
        },
      ],
    });
    const viewer = fixture({ shareView: editShare(["Invoices"], "view") });
    await expect(viewer.call(CHANNELS.listAutomationButtons, {})).resolves.toEqual({
      buttons: [
        {
          field: "Mark paid",
          table: null,
          state: {
            kind: "disabled",
            reason: "Only people who can edit Invoices can use this button.",
          },
        },
      ],
    });
    expect(owner.executor.buttons).not.toHaveBeenCalled();
    expect(viewer.executor.buttons).not.toHaveBeenCalled();
  });
});

describe("pressing a button", () => {
  it("presses for main's own person, refuses a press that names one, and watches the run for the window", async () => {
    const f = fixture();
    await expect(f.press({ pressedBy: "user-someone-else" })).rejects.toThrow();
    await expect(f.press()).resolves.toEqual({ busy: false, claimId: "atc_press", settled: null });
    expect(f.executor.press).toHaveBeenCalledWith(
      {
        collectionPath: "Invoices",
        field: "Mark paid",
        recordId: "Invoices/12.md",
        pressId: PRESS_ID,
        pressedBy: "user-main",
        by: { kind: "human" },
        confirmed: [],
      },
      expect.any(Function),
      expect.any(Function),
      expect.any(Function),
    );
    f.pressWindows.waiting(WORKSPACE_ID, { claimId: "atc_press", reason: "roster" });
    f.pressWindows.settled(WORKSPACE_ID, { claimId: "atc_press", outcome: "done", error: null });
    f.pressWindows.settled(WORKSPACE_ID, { claimId: "atc_press", outcome: "done", error: null });
    expect(f.window.sent).toEqual([
      {
        channel: CHANNELS.automationRunWaiting,
        payload: { workspaceId: WORKSPACE_ID, claimId: "atc_press", reason: "roster" },
      },
      {
        channel: CHANNELS.automationRunSettled,
        payload: { workspaceId: WORKSPACE_ID, claimId: "atc_press", outcome: "done", error: null },
      },
    ]);
  });

  it("refuses a field that is not a button, and a press id that is not a UUID", async () => {
    const f = fixture();
    await expect(f.press({ field: "Status" })).rejects.toThrow(
      "Status is not a button in Invoices.",
    );
    await expect(f.press({ pressId: "press-1" })).rejects.toThrow();
    expect(f.executor.press).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      "Edit on one record",
      editShare(["Invoices/12.md"]),
      "Only people who can edit Invoices can use this button.",
    ],
    [
      "a View grant",
      editShare(["Invoices"], "view"),
      "Only people who can edit Invoices can use this button.",
    ],
  ])(
    "refuses a press in a shared view with %s, before reading anything else",
    async (_name, shareView, reason) => {
      const f = fixture({ shareView });
      await expect(
        f.press({
          collectionPath:
            shareView.grantedSelector.paths[0] === "Billing" ? "Billing/Invoices" : "Invoices",
        }),
      ).rejects.toThrow(reason);
      expect(f.buttonFields).not.toHaveBeenCalled();
      expect(f.executor.press).not.toHaveBeenCalled();
      expect(f.relayPress).not.toHaveBeenCalled();
    },
  );

  it("refuses a press that names both a folder and a dataset, a dataset press with no table, and one that names a person", async () => {
    const f = fixture({ described: ["list", "add"] });
    await expect(f.pressDataset({ collectionPath: "Invoices" })).rejects.toThrow();
    await expect(f.pressDataset({ table: undefined })).rejects.toThrow();
    await expect(f.pressDataset({ pressedBy: "user-someone-else" })).rejects.toThrow();
    expect(f.executor.pressDataset).not.toHaveBeenCalled();
  });

  it("refuses a shared view's dataset buttons, past access, without asking this computer's executor", async () => {
    const shareView = editShare(["Invoices"]);
    const reader = fixture({
      described: ["list"],
      shareView,
      buttons: { Invoices: ["Mark paid"] },
    });
    await expect(reader.pressDataset()).rejects.toThrow(
      "Only people who can edit Invoices can use this button.",
    );
    await expect(reader.callDataset(CHANNELS.listAutomationButtons, {})).resolves.toEqual({
      buttons: [
        {
          field: "Mark paid",
          table: "Invoices",
          state: {
            kind: "disabled",
            reason: "Only people who can edit Invoices can use this button.",
          },
        },
      ],
    });
    const editor = fixture({
      described: ["list", "add"],
      shareView,
      buttons: { Invoices: ["Mark paid"] },
    });
    await expect(editor.pressDataset()).rejects.toThrow(
      "dohc can't run buttons on shared dataset Collections yet.",
    );
    await expect(editor.callDataset(CHANNELS.listAutomationButtons, {})).resolves.toEqual({
      buttons: [
        {
          field: "Mark paid",
          table: "Invoices",
          state: {
            kind: "disabled",
            reason: "dohc can't run buttons on shared dataset Collections yet.",
          },
        },
      ],
    });
    for (const f of [reader, editor]) {
      expect(f.executor.pressDataset).not.toHaveBeenCalled();
      expect(f.executor.datasetButtons).not.toHaveBeenCalled();
      expect(f.buttonFields).not.toHaveBeenCalled();
    }
  });
});

describe("pressing a button by its Collection's folder, as the CLI does", () => {
  it("asks before a dataset press runs an action dohc cannot undo, and runs only the actions confirmed by name", async () => {
    const irreversible = [
      { name: "sendInvoice", label: "Send invoice" },
      { name: "charge", label: "Charge card" },
    ];
    const f = fixture({
      datasetIn: id(1),
      described: ["list", "add"],
      buttons: { Invoices: ["Mark paid"] },
      irreversible,
    });
    await expect(f.named()).resolves.toEqual({ confirm: irreversible });
    await expect(f.named({ confirm: ["sendInvoice"] })).resolves.toEqual({
      confirm: [irreversible[1]],
    });
    expect(f.executor.pressDataset).not.toHaveBeenCalled();
    await expect(f.named({ confirm: ["sendInvoice", "charge"] })).resolves.toEqual({
      busy: false,
      claimId: "a".repeat(64),
      settled: null,
    });
    expect(f.executor.pressDataset).toHaveBeenCalledWith(
      {
        datasetId: id(1),
        table: "Invoices",
        field: "Mark paid",
        recordId: "12",
        pressId: expect.stringMatching(
          /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
        ),
        pressedBy: "user-main",
        by: { kind: "human" },
        confirmed: ["sendInvoice", "charge"],
      },
      expect.any(Function),
      expect.any(Function),
    );
    await expectCallerDescriptions(f, f.executor.datasetButtons.mock.calls.at(-1)![2]);
    await expectCallerDescriptions(f, f.executor.pressDataset.mock.calls[0]![1]);
    expect(f.executor.press).not.toHaveBeenCalled();
  });
});
