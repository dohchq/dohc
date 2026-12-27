import { lstat, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  admitCollectionsStore,
  CollectionsRefusalError,
  createHoldingCheck,
  keepCollectionsHere,
  keepQuestionWords,
  type KeepSteps,
} from "./collectionsHolder";
import { recordJoined, recordSynced } from "./syncHistory";
import { createTestScratch } from "./testTemp";

const here = { installId: "install-here", label: "Studio" };
const laptop = { installId: "install-laptop", label: "Laptop" };
const workspaceId = "w-1";
const storeId = "5b2c6c1e-2f4a-4c1b-9d7e-0a1b2c3d4e5f";
const required = { here: () => here, required: () => true };

let root: string;
const recordPath = () => join(root, ".dohc", "collections.json");
const record = (fields: Record<string, unknown>) => writeFile(recordPath(), JSON.stringify(fields));
const named = (computer: { installId: string; label: string }, id: string | null = null) =>
  record({
    version: 1,
    workspaceId,
    installId: computer.installId,
    label: computer.label,
    storeId: id,
  });
const storeFolder = () => join(root, ".dohc", "local", "datasets");
const addStore = async (file = "state.sqlite") => {
  await mkdir(storeFolder(), { recursive: true });
  await writeFile(join(storeFolder(), file), "");
};
const refusal = async (work: Promise<unknown>) => {
  const error = await work.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(CollectionsRefusalError);
  return error as CollectionsRefusalError;
};
const exists = (path: string) =>
  lstat(path).then(
    () => true,
    () => false,
  );
const steps = (overrides: Partial<KeepSteps> = {}): KeepSteps => ({
  adoptStore: vi.fn(async () => {}),
  storeIdHere: vi.fn(async () => null),
  madeBy: vi.fn(async () => null),
  confirm: vi.fn(async () => true),
  ...overrides,
});
const recordNow = async () =>
  JSON.parse(await readFile(recordPath(), "utf8")) as Record<string, unknown>;

beforeEach(async () => {
  root = await createTestScratch("dohc-collections-holder-");
  await mkdir(join(root, ".dohc"));
});

describe("a workspace's Collections holder", () => {
  it("blocks Collections no record names, with or without a store, and creates nothing", async () => {
    for (const store of [false, true]) {
      if (store) await addStore("state.sqlite-wal");
      const refused = await refusal(admitCollectionsStore(root, workspaceId, required));
      expect(refused.refusal).toEqual({ kind: "unclaimed" });
      expect(refused.code).toBe("collections-unclaimed");
      expect(refused.message).toBe(
        "dohc does not know which computer keeps this workspace's Collections. To keep them on this computer, choose Use this computer in dohc.",
      );
      expect(refused.computerLabel).toBeNull();
    }
    expect(await readdir(join(root, ".dohc")), "nothing but the store this test made").toEqual([
      "local",
    ]);
    expect(await readdir(storeFolder())).toEqual(["state.sqlite-wal"]);
  });

  it("refuses Collections another computer keeps, in words that name it, whatever is here", async () => {
    await named(laptop, storeId);
    for (const store of [false, true]) {
      if (store) await addStore();
      const refused = await refusal(admitCollectionsStore(root, workspaceId, required));
      expect(refused.code).toBe("collections-elsewhere");
      expect(refused.computerLabel).toBe("Laptop");
      expect(refused.message).toBe(
        "These Collections are on Laptop. Open this workspace there to use them, or to move them to a server.",
      );
    }
    await named({ installId: "install-old", label: "Studio" });
    expect((await refusal(admitCollectionsStore(root, workspaceId, required))).message).toBe(
      "These Collections are on Studio, another installation of dohc with this computer's name. Open this workspace there to use them, or to move them to a server.",
    );
  });

  it("checks an open store and the holder record before each use", async () => {
    await named(here, storeId);
    let open: string | null = storeId;
    const check = createHoldingCheck(root, workspaceId, required, () => open);
    check();
    const stop = (expected: object) => {
      try {
        check();
      } catch (error) {
        expect((error as CollectionsRefusalError).refusal).toMatchObject(expected);
        return;
      }
      throw new Error("Expected a refusal.");
    };
    open = "0b2c6c1e-2f4a-4c1b-9d7e-0a1b2c3d4e5f";
    stop({ kind: "replaced" });
    await named(here, storeId);
    stop({ kind: "replaced" });
    open = storeId;
    await named(laptop, storeId);
    stop({ kind: "elsewhere" });
    await named(here);
    stop({ kind: "unclaimed" });
    await rm(recordPath());
    stop({ kind: "unclaimed" });
    await writeFile(recordPath(), "{");
    stop({ kind: "unreadable" });
    await named(here, storeId);
    check();
    // Rewriting identical bytes remains valid even when timestamps do not change.
    await writeFile(recordPath(), await readFile(recordPath()));
    check();
    expect(() =>
      createHoldingCheck(
        root,
        workspaceId,
        { here: () => here, required: () => false },
        () => null,
      )(),
    ).not.toThrow();
  });

  it("blocks a record dohc cannot read", async () => {
    await writeFile(recordPath(), "{");
    await addStore();
    const refused = await refusal(admitCollectionsStore(root, workspaceId, required));
    expect(refused.code).toBe("collections-unreadable");
    expect(refused.message).toBe(
      "dohc could not read which computer keeps this workspace's Collections. Restore .dohc/collections.json, or update dohc, then try again.",
    );
    const kept = steps();
    await refusal(keepCollectionsHere(root, workspaceId, here, kept));
    expect(kept.adoptStore).not.toHaveBeenCalled();
    expect(await readFile(recordPath(), "utf8")).toBe("{");
  });
});

describe("keeping the Collections on this computer", () => {
  it("adopts a store that no record names: the store takes a new id first, then the record names it", async () => {
    await addStore();
    const order: string[] = [];
    let adopted = "";
    expect(
      await keepCollectionsHere(
        root,
        workspaceId,
        here,
        steps({
          adoptStore: async (id) => {
            adopted = id;
            order.push((await exists(recordPath())) ? "record first" : "store first");
          },
        }),
      ),
    ).toBe(true);
    expect(order).toEqual(["store first"]);
    expect(await recordNow()).toEqual({
      version: 1,
      workspaceId,
      installId: "install-here",
      label: "Studio",
      storeId: adopted,
    });
    expect(await admitCollectionsStore(root, workspaceId, required)).toEqual({
      kind: "open",
      storeId: adopted,
    });
  });

  // A server's sync never carries .dohc, so a computer that joined through
  // it has no record and no store, and its Collections can never arrive. A
  // store made here would be a second, empty one for the same Collections.
  it("refuses, and records nothing, on a computer that joined a synced workspace and has no store", async () => {
    await recordJoined(root);
    await recordSynced(root);
    const kept = steps();
    const refused = await refusal(keepCollectionsHere(root, workspaceId, here, kept));
    expect(refused.refusal).toEqual({ kind: "joined" });
    expect(refused.code).toBe("collections-joined");
    expect(refused.message).toBe(
      "Turn sync back on in Settings › Sync and sharing to use this workspace's Collections, or open this workspace on the computer that keeps them.",
    );
    expect(kept.confirm).not.toHaveBeenCalled();
    expect(await exists(recordPath()), "nothing kept").toBe(false);
    expect((await refusal(admitCollectionsStore(root, workspaceId, required))).refusal).toEqual({
      kind: "joined",
    });
  });

  it("refuses to write a record it read before another step named a store, so no store id is lost", async () => {
    // Keep reads no record; a new store is named before Keep writes.
    const kept = steps({
      madeBy: async () => {
        await named(here, storeId);
        return null;
      },
    });
    expect((await refusal(keepCollectionsHere(root, workspaceId, here, kept))).refusal).toEqual({
      kind: "changed",
    });
    expect((await recordNow()).storeId).toBe(storeId);
    expect(kept.adoptStore).not.toHaveBeenCalled();
  });
});

describe("keeping the Collections of an earlier installation of dohc on this computer", () => {
  it("leaves the holder unchanged if the store is replaced during confirmation", async () => {
    await named(laptop, storeId);
    await addStore();
    const before = await recordNow();
    let current = storeId;
    const kept = steps({
      storeIdHere: async () => current,
      confirm: async () => {
        current = "3f532af5-453b-4fa5-993a-a23a39502d9f";
        return true;
      },
    });
    await expect(keepCollectionsHere(root, workspaceId, here, kept)).rejects.toThrow(
      "This computer does not have Laptop's copy of the Collections.",
    );
    expect(kept.adoptStore).not.toHaveBeenCalled();
    expect(await recordNow()).toEqual(before);
  });

  it("refuses a store that arrives during confirmation when the holder names none", async () => {
    await named(laptop);
    const before = await recordNow();
    const kept = steps({
      confirm: async () => {
        await addStore("state.sqlite-wal");
        return true;
      },
    });
    const error = await refusal(keepCollectionsHere(root, workspaceId, here, kept));
    expect(error.code).toBe("collections-elsewhere");
    expect(kept.adoptStore).not.toHaveBeenCalled();
    expect(await recordNow()).toEqual(before);
  });

  it("asks, then names this installation for the store the record names, keeping its id", async () => {
    await named({ installId: "install-old", label: "Studio" }, storeId);
    await addStore();
    const kept = steps({ storeIdHere: async () => storeId });
    expect(await keepCollectionsHere(root, workspaceId, here, kept)).toBe(true);
    expect(kept.confirm).toHaveBeenCalledWith({
      kind: "earlier-installation",
      computer: { installId: "install-old", label: "Studio" },
    });
    expect(kept.adoptStore).not.toHaveBeenCalled();
    expect(await recordNow()).toEqual({
      version: 1,
      workspaceId,
      installId: "install-here",
      label: "Studio",
      storeId,
    });
    expect(keepQuestionWords({ kind: "earlier-installation", computer: laptop })).toEqual({
      message: "Use this computer for these Collections?",
      detail:
        "Laptop keeps these Collections. If Laptop was this computer before dohc was set up again, keep them here. If Laptop is another computer that still uses them, cancel, or its changes can be lost.",
    });
  });

  it("refuses before asking to confirm when this computer does not have the recorded store copy", async () => {
    await named(laptop, storeId);
    const kept = steps({ storeIdHere: async () => null });
    await expect(keepCollectionsHere(root, workspaceId, here, kept)).rejects.toThrow(
      "This computer does not have Laptop's copy of the Collections.",
    );
    expect(kept.confirm).not.toHaveBeenCalled();
  });
});
