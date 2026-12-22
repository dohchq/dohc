import { lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Layout, newCanvas } from "@dohc/workspace-contracts/canvas";
import type { WorkReferenceResolution } from "@dohc/workspace-engine-client/daemon";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copyWorkspace, type WorkspaceCopyHost } from "./copyWorkspace";
import type { CreatedWorkspace } from "./createWorkspaceFolder";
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
    createRoom: step("room", async () => "new-room"),
    makeReference: step("make", async () => reference("z") as string | null),
    close: step("close", async () => undefined),
  };
  const release = step("release", () => undefined);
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
    resolveReference: vi.fn(
      async (ref: string): Promise<WorkReferenceResolution> =>
        answers[ref] ?? { status: "unknown" },
    ),
    open: step("open", async () => engine),
    register: step("register", () => undefined),
  } satisfies WorkspaceCopyHost;
  return { value, engine, order, release };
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
      const { value, engine, release } = host();
      const failed = async () => {
        throw new Error("The disk is full.");
      };
      if (failing === "open") value.open.mockImplementation(failed);
      if (failing === "index") engine.index.mockImplementation(failed);
      if (failing === "room") engine.createRoom.mockImplementation(failed);
      if (failing === "close") engine.close.mockImplementation(failed);
      await expect(copy(value)).rejects.toThrow(
        `The disk is full. The unfinished copy is in ${to}`,
      );
      expect(value.register).not.toHaveBeenCalled();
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
    expect(changed.value.register).not.toHaveBeenCalled();

    await rm(to, { recursive: true });
    const switched = host();
    switched.value.assertCopyable
      .mockImplementationOnce(async () => undefined)
      .mockImplementationOnce(async () => {
        throw new Error("Switch to Main first.");
      });
    await expect(copy(switched.value)).rejects.toThrow("Switch to Main first.");
    expect(switched.value.register).not.toHaveBeenCalled();
  });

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
