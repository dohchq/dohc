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
  const letGo = vi.fn(async () => undefined);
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
    reserve: vi.fn(() => ({ register, release: letGo })),
  } satisfies WorkspaceCopyHost;
  return { value, engine, order, release, register, letGo };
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
  it("lists the copy only after its engine closed and the old folder was checked again", async () => {
    const { value, order } = host();
    const report = await copy(value);
    expect(report.files).toBe(1);
    expect(order).toEqual([
      "check",
      "hold",
      "folder",
      "open",
      "index",
      "index",
      "close",
      "check",
      "register",
      "release",
    ]);
  });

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

  it("leaves a deleted canvas out, and names one it can't read", async () => {
    await put(from, layoutPath, JSON.stringify({ ...newCanvas("Old", CANVAS), deleted: true }));
    const broken = "canvas-1b0c2f0e-7f1e-4b39-9d5c-0f0a8a1f8a11/canvas.dohc.json";
    await put(from, broken, "{");
    const { value, engine } = host();
    const report = await copy(value);
    expect(report).toMatchObject({ canvases: 0, canvasesLeft: [broken] });
    expect(engine.createRoom).not.toHaveBeenCalled();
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

  it("stops when a dataset.json becomes a Collection's after it was sorted as a file", async () => {
    const orders = collectionFiles("Orders", 1);
    const stock = collectionFiles("Stock", 2);
    for (const [path, text] of Object.entries({ ...orders.files, ...stock.files }))
      await put(from, path, text);
    await put(from, "Orders/dataset.json", '{"rows": 3}');
    const { value, register } = host();
    value.collections.kept.mockImplementation(async () => {
      await put(from, "Orders/dataset.json", orders.files["Orders/dataset.json"]!);
      return null;
    });
    await expect(copy(value)).rejects.toThrow("Orders/dataset.json changed");
    expect(value.open).not.toHaveBeenCalled();
    expect(register).not.toHaveBeenCalled();
  });

  it("removes nothing from a folder that took the new one's place", async () => {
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
      value.folderIdentity.mockResolvedValue(null);
      await put(to, "Orders/dataset.json", "someone's own");
      throw new Error("Too large.");
    });
    const error: Error = await copy(value).then(
      () => expect.unreachable(),
      (thrown) => thrown,
    );
    expect(error.message).toContain("moved or replaced");
    expect(error.message).toContain("Check that folder before you delete anything in it.");
    expect(await readFile(join(to, "Orders/dataset.json"), "utf8")).toBe("someone's own");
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

  it("holds the new folder until it is listed or let go", async () => {
    const done = host();
    await copy(done.value);
    expect(done.value.reserve.mock.invocationCallOrder[0]).toBeLessThan(
      done.value.open.mock.invocationCallOrder[0]!,
    );
    expect(done.letGo).not.toHaveBeenCalled();

    await rm(to, { recursive: true });
    const stopped = host();
    stopped.engine.index.mockRejectedValue(new Error("The disk is full."));
    await expect(copy(stopped.value)).rejects.toThrow("The disk is full.");
    expect(stopped.letGo).toHaveBeenCalledOnce();

    await rm(to, { recursive: true });
    const listed = host();
    listed.value.reserve.mockImplementation(() => {
      throw new Error("Already registered.");
    });
    await expect(copy(listed.value)).rejects.toThrow("Already registered.");
    expect(listed.value.open).not.toHaveBeenCalled();
  });

  it("copies nothing to a drive where it can't tell one folder from another", async () => {
    const { value, register } = host();
    const make = value.createFolder.getMockImplementation()!;
    value.createFolder.mockImplementation(async (rootPath) => ({
      ...(await make(rootPath)),
      fresh: { folder: null as never },
    }));
    value.folderIdentity.mockResolvedValue(null);
    await expect(copy(value)).rejects.toThrow("Choose a folder on another drive.");
    expect(value.open).not.toHaveBeenCalled();
    expect(register).not.toHaveBeenCalled();
  });

  it("gives a canvas its own Room name when another canvas has it, and names a folder copied by hand", async () => {
    const twin = CANVAS.replace("0b", "1b");
    const byHand = `canvas-${CANVAS.replace("0b", "2b")}/canvas.dohc.json`;
    const layout = newCanvas("Plan", CANVAS);
    await put(from, layoutPath, JSON.stringify(layout));
    await put(from, byHand, JSON.stringify(layout));
    const twinPath = `canvas-${twin}/canvas.dohc.json`;
    await put(from, twinPath, JSON.stringify({ ...layout, id: twin }));
    const { value, engine } = host();
    const names = new Set<string>();
    engine.createRoom.mockImplementation(async (...args: unknown[]) => {
      const { name } = args[0] as { name: string };
      if (names.has(name)) throw new Error("channel-exists");
      names.add(name);
      return `room of ${name}`;
    });
    expect(await copy(value)).toMatchObject({ canvases: 2, canvasesLeft: [byHand] });
    expect(names).toEqual(new Set([layout.channelName, `Canvas ${twin}`]));
    for (const path of [layoutPath, twinPath]) {
      const { roomId, channelName } = Layout.parse(
        JSON.parse(await readFile(join(to, path), "utf8")),
      );
      expect(roomId).toBe(`room of ${channelName}`);
    }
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

  it.each(["open", "index", "room", "close"])(
    "never lists a copy when %s fails, lets notes open again and says where it is",
    async (failing) => {
      await put(from, layoutPath, JSON.stringify(newCanvas("Plan", CANVAS)));
      const { value, engine, release, register } = host();
      const failed = async () => {
        throw new Error("The disk is full.");
      };
      if (failing === "open") value.open.mockImplementation(failed);
      if (failing === "index") engine.index.mockImplementation(failed);
      if (failing === "room") engine.createRoom.mockImplementation(failed);
      if (failing === "close") engine.close.mockImplementation(failed);
      await expect(copy(value)).rejects.toThrow(
        `The disk is full. dohc was copying into ${to}. Check that folder`,
      );
      expect(register).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledOnce();
      if (failing !== "open") expect(engine.close).toHaveBeenCalledOnce();
      expect(await readFile(join(from, "notes/a.md"), "utf8")).toBe("# A\n");
    },
  );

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

  it("never lists a copy whose folder was replaced or is inside another workspace by then", async () => {
    const replaced = host();
    replaced.value.folderIdentity.mockResolvedValue("another");
    await expect(copy(replaced.value)).rejects.toThrow("moved or replaced");
    expect(replaced.register).not.toHaveBeenCalled();

    await rm(to, { recursive: true });
    const inside = host();
    const roots = [from];
    inside.engine.close.mockImplementation(async () => {
      roots.push(scratch);
      return undefined;
    });
    await expect(copy({ ...inside.value, workspaceRoots: () => roots })).rejects.toThrow(
      "outside your other workspaces",
    );
    expect(inside.register).not.toHaveBeenCalled();
  });

  it.each(["folder", "open", "start", "index", "make", "room", "close"] as const)(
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
        folder: stopped.value.createFolder,
        open: stopped.value.open,
        start: stopped.engine.startCollection,
        index: stopped.engine.index,
        make: stopped.engine.makeReference,
        room: stopped.engine.createRoom,
        close: stopped.engine.close,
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

  it("closes no note and makes no folder when it can't start", async () => {
    await put(from, ".dohc/files.toml", "[[[");
    const { value } = host();
    await expect(copy(value)).rejects.toThrow(/files\.toml/u);
    expect(value.holdNotes).not.toHaveBeenCalled();
    expect(value.createFolder).not.toHaveBeenCalled();
  });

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
