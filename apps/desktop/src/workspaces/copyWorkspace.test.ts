import { lstat, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Layout, newCanvas } from "@dohc/workspace-contracts/canvas";
import type { WorkReferenceResolution } from "@dohc/workspace-engine-client/daemon";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copyWorkspace, type WorkspaceCopyHost } from "./copyWorkspace";
import type { CollectionStart, KeptCollection } from "./copyWorkspaceCollections";
import type { CreatedWorkspace } from "./createWorkspaceFolder";
import { collectionFiles } from "../testing/collectionFiles";
import { createTestScratch } from "./testTemp";

const reference = (letter: string) => letter.repeat(43);
const CANVAS = "0b0c2f0e-7f1e-4b39-9d5c-0f0a8a1f8a11";
const layoutPath = `canvas-${CANVAS}/canvas.dohc.json`;
let scratch: string;
let from: string;
let to: string;

async function put(root: string, path: string, text: string) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), text);
}
async function contents(root: string): Promise<Record<string, string>> {
  const files = (await readdir(root, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
  return Object.fromEntries(
    await Promise.all(files.map(async (file) => [file, await readFile(file, "utf8")] as const)),
  );
}
const card = (id: number, ref: string, extra: object = {}) => ({
  id: `00000000-0000-4000-8000-00000000000${id}`,
  reference: ref,
  z: id,
  bounds: { x: id, y: 0, width: 300, height: 200 },
  ...extra,
});

function host(answers: Record<string, WorkReferenceResolution> = {}) {
  const order: string[] = [];
  const step = <A extends unknown[], R>(name: string, work: (...args: A) => R) =>
    vi.fn((...args: A) => {
      order.push(name);
      return work(...args);
    });
  const engine = {
    index: step("index", async () => undefined),
    startCollection: step("start", async (_input: CollectionStart) => undefined),
    createRoom: step("room", async () => "new-room"),
    makeReference: step("make", async () => reference("z") as string | null),
    close: step("close", async () => undefined),
  };
  const release = step("release", () => undefined);
  const register = step("register", () => undefined);
  const value = {
    assertCopyable: step("check", async () => undefined),
    holdNotes: step("hold", async () => release),
    workspaceRoots: () => [from],
    createFolder: step("folder", async (rootPath: string) => {
      await mkdir(join(rootPath, ".dohc"), { recursive: true });
      const workspace: CreatedWorkspace = {
        workspaceId: "new-workspace",
        rootPath,
        kind: "personal",
        mode: "local-only" as CreatedWorkspace["mode"],
      };
      return { workspace, fresh: { folder: "id" } };
    }),
    collections: {
      notMoved: async () => new Set<string>(),
      kept: vi.fn(async (_id: string): Promise<KeptCollection | "signed-out" | null> => null),
    },
    resolveReference: vi.fn(
      async (ref: string): Promise<WorkReferenceResolution> =>
        answers[ref] ?? { status: "unknown" },
    ),
    folderIdentity: vi.fn(async (): Promise<string | null> => "id"),
    open: step("open", async () => engine),
    reserve: vi.fn(() => ({ register, release: vi.fn(async () => undefined) })),
  } satisfies WorkspaceCopyHost;
  return { value, engine, order, release, register };
}

const found = (path: string, over: object = {}): WorkReferenceResolution =>
  ({
    status: "found",
    reference: reference("a"),
    target: { kind: "file", versionId: "main", objectId: "o" },
    state: "live",
    path,
    createdAtMs: 1,
    registration: "registered",
    ...over,
  }) as WorkReferenceResolution;

beforeEach(async () => {
  scratch = await createTestScratch("dohc-copy-workspace-");
  from = join(scratch, "old");
  to = join(scratch, "new");
  await mkdir(from);
  await put(from, "notes/a.md", "# A\n");
});
afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

const copy = (value: WorkspaceCopyHost) =>
  copyWorkspace(value, { rootPath: from, destination: to });

describe("copyWorkspace", () => {
  it("keeps each widget whose work came along and counts the rest", async () => {
    const layout = {
      ...newCanvas("Plan", CANVAS),
      roomId: "old-room",
      cards: [
        card(1, "room"),
        card(2, reference("a"), { sticky: true }),
        card(3, reference("b")),
        card(4, reference("c")),
        card(5, "from-a-newer-dohc", { kept: { yes: 1 } }),
      ],
    };
    await put(from, layoutPath, JSON.stringify(Layout.parse(layout)));
    const { value, engine } = host({
      [reference("a")]: found("notes/a.md"),
      [reference("b")]: found("notes/gone.md", { state: "deleted" }),
      [reference("c")]: found("", {
        path: undefined,
        target: { kind: "transactionalCollection", datasetId: "d", tableId: "t" },
      }),
    });

    const report = await copy(value);

    const written = Layout.parse(JSON.parse(await readFile(join(to, layoutPath), "utf8")));
    expect(written).toEqual({
      ...layout,
      roomId: "new-room",
      cards: [layout.cards[0], { ...layout.cards[1], reference: reference("z") }, layout.cards[4]],
    });
    expect(engine.createRoom).toHaveBeenCalledWith({
      name: layout.channelName,
      folderPath: `canvas-${CANVAS}`,
    });
    expect(report).toMatchObject({ canvases: 1, widgetsLeft: 2 });
  });

  it("starts each Collection it can, keeps its widgets, and takes back the files of one that fails", async () => {
    const orders = collectionFiles("Orders", 1);
    const stock = collectionFiles("Stock", 2);
    for (const { files } of [orders, stock])
      for (const [path, text] of Object.entries(files)) await put(from, path, text);
    await put(from, "Stock/readme.md", "Counted on Mondays.\n");
    const layout = {
      ...newCanvas("Plan", CANVAS),
      cards: [card(1, reference("a")), card(2, reference("b"))],
    };
    await put(from, layoutPath, JSON.stringify(Layout.parse(layout)));
    const target = (datasetId: string) =>
      found("", {
        path: undefined,
        state: "unchecked",
        target: { kind: "transactionalCollection", datasetId, tableId: "t" },
      });
    const { value, engine, order } = host({
      [reference("a")]: target(orders.revision.datasetId),
      [reference("b")]: target(stock.revision.datasetId),
    });
    value.collections.kept.mockImplementation(async (datasetId) => ({
      revision: [orders, stock].find((one) => one.revision.datasetId === datasetId)!.revision,
      savedAtMs: 5,
      archived: false,
      unsent: 0,
      records: async () => ({ bytes: new Uint8Array([1]), savedAtMs: 6 }),
    }));
    engine.startCollection.mockImplementation(async ({ revision }) => {
      if (revision.datasetId === stock.revision.datasetId) throw new Error("Too large.");
      return undefined;
    });

    const report = await copy(value);

    expect(report.collections).toEqual([{ name: "Orders", savedAtMs: 6, unsent: 0 }]);
    expect(report.collectionsLeft).toEqual([{ name: "Stock", reason: "failed" }]);
    expect(report).toMatchObject({ files: 5, widgetsLeft: 1 });
    expect(await readFile(join(to, "Stock/readme.md"), "utf8")).toContain("Mondays");
    await expect(lstat(join(to, "Stock/dataset.json"))).rejects.toThrow();
    expect(await readFile(join(to, "Orders/dataset.json"), "utf8")).toContain("Orders");
    // Records are in place before anything reads the folder as a Collection.
    expect(order.indexOf("start")).toBeLessThan(order.indexOf("index"));
  });

  it("stops when a Collection's file changes after its records were matched to it", async () => {
    const { files, revision } = collectionFiles("Orders", 1);
    for (const [path, text] of Object.entries(files)) await put(from, path, text);
    const { value, engine, register } = host();
    value.collections.kept.mockImplementation(async () => {
      await put(from, "Orders/operations.js", "globalThis.operations={};");
      return {
        revision,
        savedAtMs: 5,
        archived: false,
        unsent: 0,
        records: async () => ({ bytes: new Uint8Array([1]), savedAtMs: 5 }),
      };
    });
    await expect(copy(value)).rejects.toThrow("Orders/operations.js changed");
    expect(engine.startCollection).not.toHaveBeenCalled();
    expect(register).not.toHaveBeenCalled();
  });

  it("keeps a file someone edited in the new folder", async () => {
    const { files, revision } = collectionFiles("Orders", 1);
    for (const [path, text] of Object.entries(files)) await put(from, path, text);
    const { value, engine, register } = host();
    value.collections.kept.mockImplementation(async () => ({
      revision,
      savedAtMs: 5,
      archived: false,
      unsent: 0,
      records: async () => ({ bytes: new Uint8Array([1]), savedAtMs: 5 }),
    }));
    engine.startCollection.mockImplementation(async () => {
      await put(to, "Orders/schema.sql", "someone's own");
      throw new Error("Too large.");
    });
    const error: Error = await copy(value).then(
      () => expect.unreachable(),
      (thrown) => thrown,
    );
    expect(error.message).toContain("Orders/schema.sql changed in the new folder");
    expect(error.message).toContain("Check that folder before you delete anything in it.");
    expect(await readFile(join(to, "Orders/schema.sql"), "utf8")).toBe("someone's own");
    expect(register).not.toHaveBeenCalled();
  });

  it("never follows a folder swapped for a link to the old workspace", async () => {
    const { files, revision } = collectionFiles("Orders", 1);
    for (const [path, text] of Object.entries(files)) await put(from, path, text);
    const before = await contents(from);
    const { value, engine, register } = host();
    value.collections.kept.mockImplementation(async () => ({
      revision,
      savedAtMs: 5,
      archived: false,
      unsent: 0,
      records: async () => ({ bytes: new Uint8Array([1]), savedAtMs: 5 }),
    }));
    engine.startCollection.mockImplementation(async () => {
      await rm(join(to, "Orders"), { recursive: true });
      await symlink(join(from, "Orders"), join(to, "Orders"), "junction");
      throw new Error("Too large.");
    });
    await expect(copy(value)).rejects.toThrow("changed in the new folder");
    expect(await contents(from)).toEqual(before);
    expect(register).not.toHaveBeenCalled();
  });

  it("never writes the files of a Collection that stays behind", async () => {
    const { files } = collectionFiles("Orders", 1);
    for (const [path, text] of Object.entries(files)) await put(from, path, text);
    const { value, engine } = host();
    const report = await copy(value);
    expect(report).toMatchObject({
      files: 1,
      collectionsLeft: [{ name: "Orders", reason: "no-copy" }],
    });
    await expect(lstat(join(to, "Orders"))).rejects.toThrow();
    expect(engine.startCollection).not.toHaveBeenCalled();
  });

  it("never writes an automation that is switched on", async () => {
    const entry = (id: string) =>
      `  - id: ${id}\n    name: ${id}\n    when: { schedule: day, at: '09:00', timezone: UTC }\n    do: [{ post: Hi, group: Team }]\n`;
    await put(from, "Tasks/automations.yaml", `version: 1\nautomations:\n${entry("a")}`);
    await put(
      from,
      "Mixed/Automations.yaml",
      `version: 1\nautomations:\n${entry("b")}  - id: broken\n`,
    );
    const { value } = host();
    const report = await copy(value);
    expect(report.automationsOff).toEqual(["Tasks/automations.yaml"]);
    expect(report.automationsLeft).toEqual(["Mixed/Automations.yaml"]);
    expect(await readFile(join(to, "Tasks/automations.yaml"), "utf8")).toContain("enabled: false");
    await expect(lstat(join(to, "Mixed/Automations.yaml"))).rejects.toThrow();
  });

  it("never lists a copy when work changed or the version switched meanwhile", async () => {
    const changed = host();
    changed.engine.close.mockImplementation(async () => {
      await put(from, "notes/a.md", "newer\n");
      return undefined;
    });
    await expect(copy(changed.value)).rejects.toThrow(/notes\/a\.md changed/u);
    expect(changed.register).not.toHaveBeenCalled();

    await rm(to, { recursive: true });
    const switched = host();
    switched.value.assertCopyable
      .mockImplementationOnce(async () => undefined)
      .mockImplementationOnce(async () => {
        throw new Error("Switch to Main first.");
      });
    await expect(copy(switched.value)).rejects.toThrow("Switch to Main first.");
    expect(switched.register).not.toHaveBeenCalled();
  });

  it.each(["start", "room"] as const)(
    "lists nothing and changes nothing when it stops at %s, and copies into another folder next",
    async (at) => {
      const orders = collectionFiles("Orders", 1);
      for (const [path, text] of Object.entries(orders.files)) await put(from, path, text);
      const layout = { ...newCanvas("Plan", CANVAS), cards: [card(1, reference("a"))] };
      await put(from, layoutPath, JSON.stringify(Layout.parse(layout)));
      const before = await contents(from);
      const setUp = () => {
        const made = host({ [reference("a")]: found("notes/a.md") });
        made.value.collections.kept.mockImplementation(async () => ({
          revision: orders.revision,
          savedAtMs: 5,
          archived: false,
          unsent: 0,
          records: async () => ({ bytes: new Uint8Array([1]), savedAtMs: 5 }),
        }));
        return made;
      };
      const stopped = setUp();
      const stop = new AbortController();
      const steps = {
        start: stopped.engine.startCollection,
        room: stopped.engine.createRoom,
      };
      // As a real step does when dohc cancels it.
      (steps[at] as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
        stop.abort(new Error("Stopped."));
        throw stop.signal.reason;
      });
      await expect(
        copyWorkspace(stopped.value, { rootPath: from, destination: to, signal: stop.signal }),
      ).rejects.toThrow("Stopped.");
      expect(stopped.register).not.toHaveBeenCalled();
      expect(stopped.release).toHaveBeenCalledTimes(stopped.order.includes("hold") ? 1 : 0);
      expect(await contents(from)).toEqual(before);

      const next = setUp();
      const report = await copyWorkspace(next.value, {
        rootPath: from,
        destination: join(scratch, "next"),
      });
      expect(report).toMatchObject({ canvases: 1, widgetsLeft: 0, collectionsLeft: [] });
      expect(next.register).toHaveBeenCalledTimes(1);
      expect(await contents(from)).toEqual(before);
    },
  );

  it("refuses a folder that already had something in it", async () => {
    const { value } = host();
    const make = value.createFolder.getMockImplementation()!;
    value.createFolder.mockImplementation(async (rootPath) => ({
      ...(await make(rootPath)),
      fresh: null as never,
    }));
    await expect(copy(value)).rejects.toThrow("Choose a new folder.");
    expect(value.open).not.toHaveBeenCalled();
  });
});
