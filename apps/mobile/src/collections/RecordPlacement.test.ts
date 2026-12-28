// @vitest-environment jsdom
import { act, createElement as h, type ReactNode, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import {
  ArrangeCanvas,
  arrangeCanvas,
  canvasFolder,
  insertedWidget,
  marker,
  type Layout,
} from "@dohc/workspace-contracts/canvas";
import { canvasWords } from "@dohc/interface-words/workspace";
import type { Choices } from "../confirm";
import { connectedCanvases } from "../canvas/connected/model";
import { createScopedEnds } from "../pages/pageLive";
import { signedIn } from "../server/testApps";
import { deferred, testServer, type Answer } from "../server/testServer";
import { createReadCache, createWorkspaceData } from "../server/workspaceData";
import { createWorkspaceCollections } from "./collectionStore";
import { RecordPlacement } from "./RecordPlacement";

const choose = vi.fn<(choices: Choices) => Promise<number | null>>();
const dismiss = vi.fn();
vi.mock("../confirm", () => ({
  choose: (choices: Choices) => choose(choices),
  dismissChoices: () => dismiss(),
}));
vi.mock("expo-crypto", () => ({ randomUUID: () => crypto.randomUUID() }));
vi.mock("expo-router", () => ({ useIsFocused: () => true }));
vi.mock("react-native", () => ({
  ActivityIndicator: () => h("progress"),
  View: "div",
  Text: ({ children }: { children: ReactNode }) => h("span", null, children),
  StyleSheet: { create: (styles: unknown) => styles },
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
}));
vi.mock("../touch", () => ({ TOUCH: 44 }));
vi.mock("../theme", () => ({ useTheme: () => ({}) }));
vi.mock("../haptics", () => ({ haptics: { tick() {} } }));
vi.mock("../notices/ActionPill", () => ({
  ActionPill: ({ label, onPress }: { label: string; onPress(): void }) =>
    h("button", { onClick: onPress }, label),
}));
vi.mock("../account/AccountProvider", () => ({ useAccount: () => phone.account }));
vi.mock("../canvas/CanvasSession", () => ({
  useCanvasSession: () => ({
    home: useSyncExternalStore(phone.model.subscribe, phone.model.snapshot),
  }),
}));

const id = crypto.randomUUID();
const path = marker(id);
const datasetId = crypto.randomUUID();
const title = "Keep the search bar above the keyboard";
const screenshot = {
  id: crypto.randomUUID(),
  reference: "p".repeat(43),
  z: 1,
  bounds: { x: 0, y: 0, width: 360, height: 520 },
};
const prefix = "/sync/home/ops/";
const ok = (result: unknown): Answer => ({
  status: 200,
  body: { ok: true, cursor: "0.1.0", result },
});

function fixture(recordId: string | number) {
  const server = testServer();
  const signIn = signedIn(server);
  const data = createWorkspaceData({ signIn, workspaceId: "home", cache: createReadCache() });
  const model = connectedCanvases(data, signIn);
  const collections = createWorkspaceCollections(signIn, "home", createScopedEnds());
  const owner = {
    workspaceId: "home",
    canOpen: true,
    showOnPhone: true,
    fileWritesAvailable: true,
  };
  const account = {
    signIn,
    data,
    collections,
    currentWorkspaceId: "home",
    workspaces: { status: "ready", workspaces: [owner] },
  };
  const table = {
    tableId: "decisions",
    name: "Design decisions",
    canRead: true,
    canPlaceRecords: true,
    canCreate: false,
    canDelete: false,
    createFields: [],
    primaryFieldId: "key" as string | null,
    fields: [
      { fieldId: "title", name: "Decision", type: "text", editable: true, reversible: true },
      {
        fieldId: "key",
        name: "Round",
        type: typeof recordId === "number" ? "number" : "text",
        editable: false,
        reversible: false,
      },
    ],
  };
  const description = {
    datasetId,
    name: "Project",
    revision: 1,
    revisionSha256: "a".repeat(64),
    history: "1".repeat(64),
    tables: [table],
  };
  const row = { id: recordId, version: 1, values: { title, key: recordId } };
  const rows = [row];
  server.on("POST", prefix + "collection", () => ok(description));
  server.on("POST", prefix + "collectionRecords", () =>
    ok({
      status: "ready",
      rows,
      history: description.history,
      nextCursor: null,
      files: {},
      relations: {},
    }),
  );
  const file = { path, objectId: "canvas-file" };
  const group = {
    id: "local",
    channelWireId: "room",
    name: "Mobile",
    type: "chat",
    kind: "group",
    fileFolder: canvasFolder(id),
    threads: [],
  };
  const disk: { layout: Layout } = {
    layout: {
      id,
      version: 1,
      title: "Mobile review",
      channelName: "Mobile",
      roomId: "room",
      cards: [screenshot],
    },
  };
  const others = ["Sketches", "Locked"].map((title) => {
    const id = crypto.randomUUID();
    return {
      file: { path: marker(id), objectId: id },
      group: {
        ...group,
        id,
        channelWireId: id,
        fileFolder: title === "Locked" ? undefined : canvasFolder(id),
      },
      layout: { ...disk.layout, id, title, roomId: id, cards: [] },
    };
  });
  server.on("POST", prefix + "listFiles", () =>
    ok({ ok: true, files: [...others.map((c) => c.file), file] }),
  );
  server.on("POST", prefix + "groupsFull", () =>
    ok({ ok: true, groups: [...others.map((c) => c.group), group] }),
  );
  server.on("POST", prefix + "readText", ({ body }) => {
    const { path } = body as { path: string };
    const layout = others.find((c) => c.file.path === path)?.layout ?? disk.layout;
    return ok({ ok: true, path, text: JSON.stringify(layout) });
  });
  const edits: ArrangeCanvas[] = [];
  server.on("POST", prefix + "arrangeCanvas", ({ body }) => {
    const edit = ArrangeCanvas.parse(body);
    edits.push(edit);
    const before = disk.layout;
    const refs = new Map(edit.additions?.map((a) => [a.id, "r".repeat(43)]));
    disk.layout = arrangeCanvas(before, edit, refs);
    return ok({ ok: true, ...file, insertedCard: insertedWidget(before, disk.layout, edit) });
  });
  return { account, owner, table, description, rows, file, disk, model, edits, server };
}

let phone: ReturnType<typeof fixture>;
let root: ReturnType<typeof createRoot>;
let screen: HTMLDivElement;
function OpenRecord() {
  const { collections } = phone.account;
  const view = useSyncExternalStore(collections.subscribe, collections.view);
  return view?.opened ? h(RecordPlacement, { view, title }) : null;
}
async function open(recordId: string | number = 0) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  phone = fixture(recordId);
  const { collections } = phone.account;
  await collections.open(datasetId);
  expect(collections.openRecord(collections.view()!.rows[0]!)).toBe(true);
  screen = document.createElement("div");
  root = createRoot(screen);
  choose.mockResolvedValue(1);
  await act(async () => root.render(h(OpenRecord)));
}
afterEach(async () => {
  await act(async () => root.unmount());
  phone.account.collections.stop();
  phone.account.data.stop();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
const press = (label: string = canvasWords.addToCanvas) =>
  act(async () => {
    const button = Array.from(screen.querySelectorAll("button")).find(
      (b) => b.textContent === label,
    );
    expect(button).toBeDefined();
    button!.click();
  });

it.each([0, 1, "1"])(
  "adds just the decision (%j) by the screenshot and undoes only that placement",
  async (id) => {
    await open(id);
    await press();
    const { edits, disk } = phone;
    expect(edits[0]?.id).toBe(disk.layout.id);
    expect(edits[0]?.additions?.[0]?.source).toEqual({
      kind: "table",
      datasetId,
      tableId: "decisions",
      recordId: id,
    });
    const added = disk.layout.cards[1]!;
    expect(added.reference).toBe("r".repeat(43));
    expect(added.bounds.y).toBeGreaterThan(screenshot.bounds.height);
    expect(added).not.toHaveProperty("view");
    expect(JSON.stringify(disk.layout)).not.toContain(title);
    expect(screen.textContent).toContain("Mobile review");
    await press("Undo");
    expect(edits[1]?.changes).toEqual([{ before: added, to: null }]);
    expect(disk.layout.cards).toEqual([screenshot]);
    expect(phone.account.collections.view()?.opened?.record.id).toBe(id);
    expect(screen.textContent).not.toContain("Undo");
  },
);

it.each([undefined, false, "true"])(
  "hides Add without confirmed record support (%j)",
  async (value) => {
    await open();
    Object.assign(phone.table, { canPlaceRecords: value });
    await act(async () => {
      expect(await phone.account.collections.reloadRecord()).toBe(true);
    });
    expect(screen.textContent).not.toContain(canvasWords.addToCanvas);
    expect(phone.account.collections.view()?.opened?.record.id).toBe(0);
  },
);

it("keeps generated keys hidden but requires an exposed key to match the typed row ID", async () => {
  await open(1);
  phone.rows[0]!.values.key = "1";
  await act(async () => {
    await phone.account.collections.reloadRecord();
  });
  expect(screen.textContent).not.toContain(canvasWords.addToCanvas);
  phone.table.primaryFieldId = null;
  phone.table.fields.pop();
  await act(async () => {
    await phone.account.collections.reloadRecord();
  });
  expect(screen.textContent).toContain(canvasWords.addToCanvas);
});

it.each(["new version", "deleted", "hidden", "restored", "unsupported"])(
  "never adds a stale decision (%s)",
  async (change) => {
    await open();
    if (change === "new version") phone.rows[0]!.version++;
    if (change === "deleted") phone.rows.pop();
    if (change === "hidden") phone.table.canRead = false;
    if (change === "unsupported") phone.table.canPlaceRecords = false;
    if (change === "restored") phone.description.history = "2".repeat(64);
    await press();
    expect(phone.edits).toHaveLength(0);
    expect(screen.textContent).not.toContain("Undo");
  },
);

it("closes an outstanding picker when the home loses write access", async () => {
  await open();
  const sheet = deferred<number>();
  choose.mockReturnValue(sheet.promise);
  await press();
  phone.owner.fileWritesAvailable = false;
  await act(async () => root.render(h(OpenRecord)));
  expect(dismiss).toHaveBeenCalledOnce();
  expect(screen.querySelector("button")).toBeNull();
  await act(async () => sheet.resolve(1));
  expect(phone.edits).toHaveLength(0);
});

it("drops a late record check after leaving the home", async () => {
  await open();
  const check = deferred<Answer>();
  phone.server.on("POST", prefix + "collectionRecords", () => check.promise);
  await press();
  expect(screen.querySelector("progress")).not.toBeNull();
  await act(async () => {
    phone.account.data.stop();
    check.resolve(
      ok({
        status: "ready",
        rows: phone.rows,
        history: phone.description.history,
        nextCursor: null,
        files: {},
        relations: {},
      }),
    );
  });
  expect(phone.edits).toHaveLength(0);
  expect(screen.textContent).not.toContain("Undo");
});

it("opens one native menu for a double tap and never acts on a replacement canvas", async () => {
  await open();
  const sheet = deferred<number>();
  choose.mockReturnValue(sheet.promise);
  await press();
  await press();
  expect(choose).toHaveBeenCalledExactlyOnceWith({
    title: "Add to canvas",
    message: canvasWords.recordPlacement,
    menu: true,
    options: [{ label: "Sketches" }, { label: "Mobile review" }],
  });
  phone.file.objectId = "replacement";
  await act(async () => phone.model.refresh());
  await act(async () => sheet.resolve(1));
  expect(phone.edits).toHaveLength(0);
  expect(screen.textContent).toContain(canvasWords.changed);
});

it.each([1, "1"])(
  "checks the identity of an existing widget (%j) and never offers Undo for it",
  async (existing) => {
    await open(1);
    const reference = "r".repeat(43);
    const { disk, model, server } = phone;
    disk.layout.cards.push({ ...screenshot, id: crypto.randomUUID(), reference, z: 2 });
    server.on(
      "POST",
      prefix + "workReferences",
      ok({
        ok: true,
        references: {
          [reference]: {
            kind: "record",
            datasetId,
            tableId: "decisions",
            recordId: existing,
            name: title,
          },
        },
      }),
    );
    await act(async () => model.refresh());
    await press();
    expect(screen.textContent).toContain(
      existing === 1 ? "Mobile review" : canvasWords.checkPlacement,
    );
    expect(screen.textContent).not.toContain("Undo");
    expect(disk.layout.cards).toHaveLength(2);
  },
);

it("withdraws Undo after desktop moves the decision", async () => {
  await open();
  await press();
  expect(screen.textContent).toContain("Undo");
  const placed = phone.disk.layout.cards[1]!;
  placed.bounds.x += 50;
  await act(async () => phone.model.refresh());
  expect(screen.textContent).not.toContain("Undo");
});
