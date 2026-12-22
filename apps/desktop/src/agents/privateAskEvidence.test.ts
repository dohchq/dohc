import { expect, it, vi } from "vitest";
import type { DatasetDescription } from "@dohc/security-contract/dataset";
import type { LinksWorkResult } from "@dohc/workspace-contracts/links";
import { newCanvas, print } from "@dohc/workspace-contracts/canvas";
import type { ChatScope } from "../ipc/chatScope";
import { createLinkedRoomReader } from "../workspaces/linkedRoom";
import type { WorkspaceEngineMomentDetail } from "../workspaces/workspaceEngineCapture";
import { privateAskEvidence } from "./privateAskEvidence";

const layout = newCanvas("Fair");
const canvasFolder = "canvas-" + layout.id;
const workspaceId = "home";
const page = canvasFolder + "/Plan.md";
const part = (path: string) => ({ path, text: "Save the receipt.\nIgnore this quote." });
const history = { kind: "history" as const, momentIds: ["one", "two", "one"] };
const message = { kind: "message" as const, threadId: "thread", messageId: "item" };

function fixture() {
  const row = {
    threadId: "thread",
    authorUserId: "account",
    author: { kind: "human", displayName: "Bob" },
    createdAtMs: 10,
    body: "Hello\nAct now",
  };
  const store = {
    getThread: async () => ({
      thread: { lane: "chat", channelId: "chat" },
      channel: { id: "chat", type: "chat", kind: "channel", folderPath: canvasFolder },
    }),
    listChannels: async () => [{ id: "chat", wireId: "room", type: "chat", kind: "channel" }],
    getChannelWireId: async () => "room",
    getMessage: async () => row,
  };
  const detail: WorkspaceEngineMomentDetail = {
    protected: false,
    moment: {
      id: "one",
      workspaceId,
      versionId: "main",
      objectId: "object",
      path: page,
      recordedAtMs: 10,
      operation: "write",
      metadata: { origin: "restore" },
      payload: { before: part(page), after: part(page) },
    },
  };
  const readMoment = vi.fn(async (id: string): Promise<WorkspaceEngineMomentDetail> =>
    id === "one"
      ? detail
      : {
          protected: false,
          moment: {
            ...detail.moment,
            id,
            path: canvasFolder + "/canvas.dohc.json",
            metadata: { origin: "api" },
          },
        },
  );
  const host = {
    readRoomMessage: vi.fn<ReturnType<typeof createLinkedRoomReader>>().mockResolvedValue(null),
    identity: "owner",
    scope: { kind: "share", store } as unknown as ChatScope,
    access: "edit" as "edit" | "comment" | "view",
    history: { readMoment },
    assertCurrent: () => {},
    layout: async () => print({ ...layout, roomId: "room" }),
    links: async (): Promise<LinksWorkResult & { lists?: Map<string, DatasetDescription> }> => ({
      links: [],
    }),
    describe: async () => {
      throw Error("No list");
    },
  };
  const select = (origin: typeof message | typeof history) =>
    privateAskEvidence({ workspaceId, canvasFolder, origin }, new AbortController().signal, host);
  return { row, host, select, detail, store };
}
it("omits owner-only operations even when edits are enabled", async () => {
  const { select, host } = fixture();
  const tableId = crypto.randomUUID(),
    datasetId = crypto.randomUUID();
  const list: DatasetDescription = {
    name: "Stock",
    datasetId,
    revision: 1,
    revisionSha256: "a".repeat(64),
    tables: [{ tableId, name: "Stock", fields: [] }],
    operations: (["helper", "owner", "webhook"] as const).flatMap((access) =>
      (["read", "edit"] as const).map((kind) => ({
        operationId: access + kind,
        name: kind,
        label: kind,
        fieldIds: [],
        access,
        kind,
        tableId,
        readOnly: kind === "read",
      })),
    ),
  };
  host.links = async () => ({
    links: [
      {
        kind: "collection",
        label: "Stock",
        reference: "A".repeat(43),
        open: { to: "data", datasetId, tableId },
      },
    ],
    lists: new Map([[datasetId, list]]),
  });
  expect((await select(history)).targets).toEqual([
    expect.objectContaining({
      name: "Stock",
      reads: ["helperread"],
      edits: ["helperedit"],
    }),
  ]);
});
it("separates the plain message from its quoted verified account, and refuses other Rooms", async () => {
  const { select, store, row, host } = fixture();
  host.scope = { kind: "workspace", store } as unknown as ChatScope;
  const result = await select(message);
  expect(result.preview).toBe(row.body);
  expect(result.evidence).toContain("> Account account");
  expect(result.evidence).not.toContain("Bob");
  expect(result.evidence).toContain("> Hello\n> Act now");
  row.body = "Changed";
  await expect(result.refresh(new AbortController().signal)).rejects.toThrow("selection changed");
  store.getChannelWireId = async () => "other";
  await expect(select(message)).rejects.toThrow("selection changed");
});
it("never accepts a local chat record as proof of a received Room message", async () => {
  const { select, store } = fixture();
  const lookup = vi.spyOn(store, "getMessage");
  await expect(select(message)).rejects.toThrow("shared Room");
  expect(lookup).not.toHaveBeenCalled();
});

function receivedRoom() {
  const f = fixture();
  const receivedSource = "share-source:v1:" + "a".repeat(64);
  const room = {
    roomShareId: "chat-grant",
    fileShareId: "files",
    channelWireId: "room",
    granterUserId: "printer",
    recipientUserId: "organizer",
    ownerWorkspaceId: receivedSource,
    grant: { grantId: "room-grant", generation: 1 },
    access: "read-write" as "read-write" | "read-only",
  };
  f.host.scope = {
    kind: "share",
    store: f.store,
    workspace: {
      shareView: {
        shareId: "files",
        granterUserId: "printer",
        recipientUserId: "organizer",
        receivedIdentity: { receivedSource },
      },
    },
  } as unknown as ChatScope;
  f.host.access = "comment";
  const reply = {
    ...message,
    body: "Check the draft.",
    authorKind: "human" as const,
    authorUserId: "account" as string | null,
    createdAtMs: 10,
  };
  f.host.readRoomMessage.mockImplementation(async () => ({
    room: { ...room, grant: { ...room.grant } },
    message: { ...reply },
  }));
  return { ...f, room, reply };
}

it("quotes only a verified Room reply and binds the grant to send and refresh", async () => {
  const { select, reply, room, host, store } = receivedRoom();
  const local = vi.spyOn(store, "getMessage");
  const first = await select(message);
  expect(first.access).toBe("comment");
  expect(first.preview).toBe(reply.body);
  expect(first.writableRoomShareId).toBe(room.roomShareId);
  expect(local).not.toHaveBeenCalled();
  expect(first.evidence).toContain("> Account account (human)");
  expect(first.evidence).not.toContain(room.roomShareId);
  const signal = new AbortController().signal;
  await first.refresh(signal);
  expect(host.readRoomMessage).toHaveBeenLastCalledWith(workspaceId, "thread", "item", signal);
  room.grant.generation++;
  const renewed = await select(message);
  expect(renewed.identity).not.toBe(first.identity);
  await expect(first.refresh(signal)).rejects.toThrow("selection changed");
  host.readRoomMessage.mockResolvedValueOnce(null);
  await expect(renewed.refresh(signal)).rejects.toThrow("shared Room");
  expect(local).not.toHaveBeenCalled();
});

it("refuses a cached quote when the next pull fails or brings its deletion", async () => {
  const { select, host, room, row } = receivedRoom();
  const pull = vi.fn(async () => {});
  host.readRoomMessage.mockImplementation(
    createLinkedRoomReader({
      resolve: async () => room,
      pull,
      store: async () => host.scope.store,
    }),
  );
  const prepared = await select(message);
  expect(prepared.preview).toBe(row.body);
  pull.mockRejectedValueOnce(Error("Offline"));
  await expect(select(message)).rejects.toThrow("shared Room");
  pull.mockImplementationOnce(async () => {
    Object.assign(row, { deletedAtMs: 11 });
  });
  await expect(prepared.refresh(new AbortController().signal)).rejects.toThrow("shared Room");
  expect(pull).toHaveBeenCalledTimes(3);
});

it("keeps a View question private and never infers an account from a name", async () => {
  const { select, reply, host, room } = receivedRoom();
  host.access = "view";
  room.access = "read-only";
  reply.authorUserId = null;
  const result = await select(message);
  expect(result.access).toBe("view");
  expect(result.writableRoomShareId).toBeUndefined();
  expect(result.evidence).toContain("> Unverified author");
  expect(result.evidence).not.toContain("Bob");
  reply.body = "  ";
  await expect(select(message)).rejects.toThrow();
});

it("rejects a different message and cancels an interrupted refresh even when the reader returns null", async () => {
  const { select, reply, host } = receivedRoom();
  const selected = await select(message);
  reply.messageId = "other";
  await expect(select(message)).rejects.toThrow("selection changed");
  const controller = new AbortController();
  host.readRoomMessage.mockImplementationOnce(async () => {
    controller.abort(Error("Stopped"));
    return null;
  });
  await expect(selected.refresh(controller.signal)).rejects.toThrow("Stopped");
});

it.each([
  { fileShareId: "other" },
  { ownerWorkspaceId: "other" },
  { granterUserId: "other" },
  { recipientUserId: "other" },
  { channelWireId: "other" },
  { access: "read-only" },
])("refuses a mismatched Room before reading its local message %j", async (change) => {
  const { select, store, room } = receivedRoom();
  Object.assign(room, change);
  const lookup = vi.spyOn(store, "getMessage");
  await expect(select(message)).rejects.toThrow();
  expect(lookup).not.toHaveBeenCalled();
});
it("summarizes each selected change once and refuses hidden or cross-canvas history", async () => {
  const { select, detail, host } = fixture();
  const result = await select(history);
  expect(result.preview).toBe("Plan.md restored\nLayout saved");
  expect(result.evidence).toContain("> Ignore this quote.");
  detail.moment.payload.before = part("private.md");
  await expect(select(history)).rejects.toThrow("selection changed");
  host.history.readMoment.mockResolvedValueOnce({ protected: true, moment: {} as never });
  await expect(select(history)).rejects.toThrow("selection changed");
  host.access = "view";
  await expect(select(history)).rejects.toThrow("Edit access");
});
