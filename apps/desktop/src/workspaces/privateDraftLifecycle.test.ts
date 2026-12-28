import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createPhysicalWorkspaceRemoval, createWorkspaceForget } from "./physicalWorkspaceRemoval";
import {
  createPrivateDraftChooser,
  createPrivateDraftRemovalGate,
  mayHoldPrivateDrafts,
  PrivateDraftsKeptError,
  type PrivateDraft,
  type PrivateDraftActionResult,
  type PrivateDraftChoice,
  type PrivateDraftInventory,
  type PrivateDraftPhase,
} from "./privateDraftLifecycle";
import type { RegistryEntry } from "./registryStore";
import { createTestScratch, writeTestFile } from "./testTemp";
import { createWorkspaceAuthorityOwner } from "./workspaceAuthorityOwner";

const draft = (id: string, overrides: Partial<PrivateDraft> = {}): PrivateDraft => ({
  id,
  path: `${id}.md`,
  keptAtMs: 1_000,
  bytes: 12,
  ...overrides,
});

// The real retirement and removal around a gate whose native half is scripted.
function harness(input: { drafts?: PrivateDraft[]; rootPath?: string; gated?: boolean } = {}) {
  const row: RegistryEntry = {
    workspaceId: "home",
    rootPath: input.rootPath ?? "root",
    kind: "personal",
    mode: "local-first",
  };
  const world = {
    registered: row as RegistryEntry | null,
    drafts: input.drafts ?? [],
    folderMissing: false,
    choices: [] as PrivateDraftChoice[],
    results: [] as PrivateDraftActionResult["status"][],
  };
  const calls: string[] = [];
  const owner = createWorkspaceAuthorityOwner<RegistryEntry, object>({
    findWorkspace: () => world.registered,
    canonicalizeRoot: (path) => {
      if (world.folderMissing) throw Object.assign(new Error("gone"), { code: "ENOENT" });
      return path;
    },
    createState: () => ({}),
    disposeState: () => {
      calls.push("close");
    },
  });
  const list = vi.fn(
    async (_target: unknown, phase: PrivateDraftPhase): Promise<PrivateDraftInventory> => {
      calls.push(`list ${phase}`);
      return { status: "verified", drafts: [...world.drafts] };
    },
  );
  const resume = vi.fn(() => {
    calls.push("resume");
  });
  const fencePulls = vi.fn(async () => {
    calls.push("fence");
    return resume;
  });
  const choose = vi.fn(async (_input: { draft: PrivateDraft; previous: string | null }) => {
    const choice = world.choices.shift();
    if (!choice) throw new Error("asked more than the test expected");
    return choice;
  });
  const act = vi.fn(async (_target: unknown, chosen: PrivateDraft) => {
    const status = world.results.shift()!;
    calls.push(`${status} ${chosen.id}`);
    if (status === "discarded") world.drafts = world.drafts.filter(({ id }) => id !== chosen.id);
    return { status };
  });
  const confirmRemoval = vi.fn(async () => true);
  const removeWorkspace = vi.fn(() => {
    calls.push("row");
    world.registered = null;
  });
  const onError = vi.fn();
  const remove = createPhysicalWorkspaceRemoval<RegistryEntry>({
    retireBinding: (binding, retirement) => owner.retireBinding(binding, retirement),
    findWorkspace: () => world.registered,
    removeWorkspace,
    removeDrafts: async () => {},
    confirmRemoval,
    ...(input.gated === false
      ? {}
      : {
          privateDrafts: createPrivateDraftRemovalGate({ fencePulls, list, choose, act, onError }),
        }),
    onError,
  });
  const forget = createWorkspaceForget({
    currentBinding: (id) => owner.currentBinding(id),
    findWorkspace: () => world.registered,
    removePhysicalWorkspace: remove,
    forgottenShareViews: { remember: async () => true },
    shareStanding: async () => "removed",
    removeSecrets: async () => {},
    clearNotices: () => {},
    notifyRenderer: () => {},
  });
  return {
    ...{ row, world, calls, owner, list, resume, fencePulls, choose, act, confirmRemoval },
    ...{ removeWorkspace, onError, remove, forget: () => forget("home") },
  };
}

const kept = (reason: string) => ({ name: "PrivateDraftsKeptError", reason });

describe("Forget with private drafts", () => {
  it("fences pulls, reviews, closes, reads again and only then removes the row", async () => {
    const h = harness({ drafts: [draft("a"), draft("b")] });
    h.world.choices = ["saveAs", "discard"];
    h.world.results = ["saved", "discarded"];
    await h.forget();
    expect(h.calls).toEqual([
      ...["fence", "list open", "saved a", "list open", "discarded b", "list open"],
      ...["close", "list closed", "row", "resume"],
    ]);
    // Save As keeps the original, and Forget leaves it there.
    expect(h.world.drafts).toEqual([draft("a")]);
    expect(h.world.registered).toBeNull();
  });

  it("accepts a save chosen from the Discard warning without asking twice", async () => {
    const h = harness({ drafts: [draft("a")] });
    h.world.choices = ["discard"];
    h.world.results = ["saved"];
    await h.forget();
    expect(h.choose).toHaveBeenCalledTimes(1);
    expect(h.world.registered).toBeNull();
    expect(h.world.drafts).toEqual([draft("a")]);
  });

  it("asks nothing extra for a workspace without private drafts", async () => {
    const h = harness();
    await h.forget();
    expect(h.choose).not.toHaveBeenCalled();
    expect(h.calls).toEqual(["fence", "list open", "close", "list closed", "row", "resume"]);
  });

  it("resumes sync and changes nothing when the person cancels the review", async () => {
    const h = harness({ drafts: [draft("a")] });
    h.world.choices = ["cancel"];
    await h.forget();
    expect(h.calls).toEqual(["fence", "list open", "resume"]);
    expect(h.confirmRemoval).not.toHaveBeenCalled();
    expect(h.world.registered).not.toBeNull();
    expect(h.owner.currentBinding("home").workspaceId).toBe("home");
  });

  it("resumes sync when the person cancels the typing question after the review", async () => {
    const h = harness();
    h.confirmRemoval.mockResolvedValueOnce(false);
    await h.forget();
    expect(h.calls).toEqual(["fence", "list open", "resume"]);
    expect(h.world.registered).not.toBeNull();
  });

  it("asks again after a picker is cancelled, a draft changed or an action was unavailable", async () => {
    const h = harness({ drafts: [draft("a")] });
    h.world.choices = ["saveAs", "discard", "saveAs", "cancel"];
    h.world.results = ["cancelled", "changed", "unavailable"];
    await h.forget();
    expect(h.choose.mock.calls.map(([{ previous }]) => previous)).toEqual([
      ...[null, null, "changed", "unavailable"],
    ]);
    expect(h.world.registered).not.toBeNull();
    expect(h.resume).toHaveBeenCalledOnce();
  });

  it("asks again about a saved draft whose row is no longer the one that was saved", async () => {
    const h = harness({ drafts: [draft("a")] });
    h.world.choices = ["saveAs", "cancel"];
    h.act.mockImplementationOnce(async () => {
      h.world.drafts = [draft("a", { bytes: 13 })];
      return { status: "saved" };
    });
    await h.forget();
    expect(h.choose).toHaveBeenCalledTimes(2);
    expect(h.world.registered).not.toBeNull();
  });

  it.each([
    ["an uncertain action", "discard", "uncertain"],
    ["a result that doesn't match the action", "saveAs", "discarded"],
  ] as const)("keeps the workspace after %s", async (_name, choice, status) => {
    const h = harness({ drafts: [draft("a")] });
    h.world.choices = [choice];
    h.world.results = [status];
    await expect(h.forget()).rejects.toMatchObject(kept("uncertain"));
    expect(h.calls).not.toContain("close");
    expect(h.world.registered).not.toBeNull();
    expect(h.resume).toHaveBeenCalledOnce();
  });

  it("keeps the workspace when an action throws or a discarded draft is still there", async () => {
    const h = harness({ drafts: [draft("a")] });
    h.world.choices = ["discard", "discard"];
    h.act.mockRejectedValueOnce(new Error("lost"));
    await expect(h.forget()).rejects.toMatchObject(kept("uncertain"));
    h.act.mockResolvedValueOnce({ status: "discarded" });
    await expect(h.forget()).rejects.toMatchObject(kept("uncertain"));
    expect(h.world.registered).not.toBeNull();
  });

  it.each<[string, () => Promise<PrivateDraftInventory>]>([
    ["is unverified", async () => ({ status: "unverified" })],
    ["can't be read", async () => Promise.reject(new Error("unreadable proof"))],
    ["repeats an id", async () => ({ status: "verified", drafts: [draft("a"), draft("a")] })],
    ["has no id", async () => ({ status: "verified", drafts: [draft("")] })],
    ["has a bad size", async () => ({ status: "verified", drafts: [draft("a", { bytes: -1 })] })],
  ])("keeps the workspace when the list %s, before or after it closes", async (_name, answer) => {
    const before = harness();
    before.list.mockImplementationOnce(answer);
    await expect(before.forget()).rejects.toMatchObject(kept("unverified"));
    expect(before.calls).toEqual(["fence", "resume"]);

    const after = harness();
    after.list.mockImplementationOnce(async () => ({ status: "verified", drafts: [] }));
    after.list.mockImplementationOnce(answer);
    await expect(after.forget()).rejects.toMatchObject(kept("unverified"));
    expect(after.removeWorkspace).not.toHaveBeenCalled();
    expect(after.world.registered).not.toBeNull();
    expect(after.resume).toHaveBeenCalledOnce();
  });

  it.each([
    ["a new draft", [draft("a"), draft("late")]],
    ["a saved draft gone", []],
    ["a saved draft replaced", [draft("a", { keptAtMs: 2_000 })]],
  ])("keeps the workspace when closing leaves %s", async (_name, atClose) => {
    const h = harness({ drafts: [draft("a")] });
    h.world.choices = ["saveAs"];
    h.world.results = ["saved"];
    h.confirmRemoval.mockImplementationOnce(async () => {
      h.world.drafts = atClose;
      return true;
    });
    await expect(h.forget()).rejects.toMatchObject(kept("changed"));
    expect(h.world.registered).not.toBeNull();
    // The workspace opens again, and the next Forget starts a fresh review.
    expect(h.owner.currentBinding("home").workspaceId).toBe("home");
  });

  it("reviews from the start after a Forget that was interrupted at the row", async () => {
    const h = harness({ drafts: [draft("a")] });
    const refused = new Error("registry refused");
    h.removeWorkspace.mockImplementationOnce(() => {
      throw refused;
    });
    h.world.choices = ["saveAs", "cancel"];
    h.world.results = ["saved"];
    await expect(h.forget()).rejects.toBe(refused);
    expect(h.world.drafts).toEqual([draft("a")]);
    await h.forget();
    expect(h.choose).toHaveBeenCalledTimes(2);
    expect(h.world.registered).not.toBeNull();
  });

  it("reads nothing when pulls can't be stopped, and reports a failed resume without failing", async () => {
    const h = harness();
    h.fencePulls.mockRejectedValueOnce(new Error("engine is stuck"));
    await expect(h.forget()).rejects.toMatchObject(kept("sync"));
    expect(h.list).not.toHaveBeenCalled();
    const failure = new Error("no resume");
    h.resume.mockImplementationOnce(() => {
      throw failure;
    });
    await h.forget();
    expect(h.world.registered).toBeNull();
    expect(h.onError).toHaveBeenCalledExactlyOnceWith("home", failure);
  });

  it("lets a missing folder go only when the desktop's records prove it has no drafts", async () => {
    const h = harness({ drafts: [draft("a")] });
    h.world.folderMissing = true;
    await expect(h.forget()).rejects.toMatchObject(kept("missing"));
    h.list.mockResolvedValueOnce({ status: "unverified" });
    await expect(h.forget()).rejects.toMatchObject(kept("missing"));
    expect(h.world.registered).not.toBeNull();
    expect(h.fencePulls).not.toHaveBeenCalled();
    expect(h.choose).not.toHaveBeenCalled();
    h.world.drafts = [];
    await h.forget();
    expect(h.world.registered).toBeNull();
  });
});

it("stops a removal that asks nobody before its cleanup can touch a private draft", async () => {
  const h = harness({ drafts: [draft("a")] });
  const cleanup = vi.fn();
  const quietly = () =>
    h.remove(h.owner.currentBinding("home"), cleanup, undefined, { keepLocalData: true });
  await expect(quietly()).rejects.toMatchObject(kept("present"));
  h.list.mockResolvedValueOnce({ status: "verified", drafts: [] });
  await expect(quietly()).rejects.toMatchObject(kept("changed"));
  expect(cleanup).not.toHaveBeenCalled();
  expect(h.choose).not.toHaveBeenCalled();
  h.world.drafts = [];
  await expect(quietly()).resolves.toBe(true);
  expect(cleanup).toHaveBeenCalledOnce();
});

describe("on disk", () => {
  async function contents(root: string): Promise<Record<string, string>> {
    const found: Record<string, string> = {};
    for (const name of (await readdir(root, { recursive: true })).sort()) {
      const path = join(root, name);
      const info = await stat(path);
      found[name] = info.isDirectory()
        ? "folder"
        : `${info.ino} ${info.mtimeMs} ${await readFile(path, "utf8")}`;
    }
    return found;
  }

  it("leaves the folder, drafts, proof and root binding as they were through Forget and re-add", async () => {
    const rootPath = await createTestScratch("private-draft-forget-");
    await writeTestFile(rootPath, "notes.md", "synced");
    await writeTestFile(rootPath, ".dohc/engine/ROOT_BINDING", "token");
    await writeTestFile(rootPath, ".dohc/engine/private-pull/pull-original_1", "mine");
    await writeTestFile(rootPath, ".dohc/engine/private-witness/1.json", "proof");
    const before = await contents(rootPath);
    const h = harness({ drafts: [draft("a")], rootPath });
    h.world.choices = ["saveAs"];
    h.world.results = ["saved"];
    await h.forget();
    expect(h.world.registered).toBeNull();
    expect(await contents(rootPath)).toEqual(before);
    h.owner.registerBinding(h.row, {
      persist: () => {
        h.world.registered = h.row;
      },
      rollback: () => {
        h.world.registered = null;
      },
    });
    expect(h.owner.currentBinding("home").canonicalRootPath).toBe(rootPath);
    expect(await contents(rootPath)).toEqual(before);
  });

  it("finds anything but an empty private folder, on Windows only", async () => {
    const root = await createTestScratch("private-draft-probe-");
    const folder = join(root, ".dohc", "engine", "private-pull");
    expect(await mayHoldPrivateDrafts(root, "win32")).toBe(false);
    await mkdir(folder, { recursive: true });
    expect(await mayHoldPrivateDrafts(root, "win32")).toBe(false);
    await writeFile(join(folder, "orphan"), "x");
    expect(await mayHoldPrivateDrafts(root, "win32")).toBe(true);
    expect(await mayHoldPrivateDrafts(root, "darwin")).toBe(false);
    await rm(folder, { recursive: true });
    await writeFile(folder, "not a folder");
    expect(await mayHoldPrivateDrafts(root, "win32")).toBe(true);
  });

  it.runIf(process.platform === "win32")(
    "keeps a workspace that may hold drafts while no gate is connected",
    async () => {
      const rootPath = await createTestScratch("private-draft-ungated-");
      await writeTestFile(rootPath, ".dohc/engine/private-pull/orphan", "mine");
      const h = harness({ rootPath, gated: false });
      await expect(h.forget()).rejects.toBeInstanceOf(PrivateDraftsKeptError);
      expect(h.world.registered).not.toBeNull();
      await rm(join(rootPath, ".dohc", "engine", "private-pull", "orphan"));
      await h.forget();
      expect(h.world.registered).toBeNull();
    },
  );
});

it("offers Cancel first and by default, and takes a closed dialog as Cancel", async () => {
  const showMessageBox = vi.fn(async (_options: object) => ({ response: 0 }));
  const choose = createPrivateDraftChooser({ showMessageBox });
  const ask = (previous: "changed" | null = null) =>
    choose({ draft: draft("a", { path: "Trip/plan.md" }), remaining: 2, previous });
  expect(await ask()).toBe("cancel");
  showMessageBox.mockResolvedValueOnce({ response: 1 });
  expect(await ask()).toBe("saveAs");
  showMessageBox.mockResolvedValueOnce({ response: 2 });
  expect(await ask("changed")).toBe("discard");
  showMessageBox.mockResolvedValueOnce({ response: -1 });
  expect(await ask()).toBe("cancel");
  expect(showMessageBox.mock.calls[0]?.[0]).toMatchObject({
    message: expect.stringContaining("Trip/plan.md"),
    detail: expect.stringContaining("2 drafts are left"),
    buttons: ["Cancel", "Save As…", "Discard…"],
    defaultId: 0,
    cancelId: 0,
  });
  expect(showMessageBox.mock.calls[2]?.[0]).toMatchObject({
    detail: expect.stringContaining("This draft changed"),
  });
});
