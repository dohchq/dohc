import {
  chmod,
  link,
  lstat,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { openedLocalState } from "../testing/preparedLocalState";
import {
  createOwnerDatasetCopyRegistry,
  datasetCopyOwnerKey,
  NoCollectionCopyError,
} from "./ownerDatasetCopyRegistry";
const mocks = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("./ownerDatasetCopy", () => ({ createOwnerDatasetCopy: mocks.open }));
const files = vi.hoisted(() => ({
  removed: [] as string[],
  busy: new Set<string>(),
  unreadable: new Set<string>(),
  unlistable: new Set<string>(),
  // Holds the next read of a file whose name ends so, until the test lets it go.
  hold: null as { name: string; reached(): void; until: Promise<void> } | null,
  // Holds the next folder made inside this one, until the test lets it go.
  holdFolderIn: null as { parent: string; reached(): void; until: Promise<void> } | null,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: (async (...args: Parameters<typeof actual.readFile>) => {
      if (files.unreadable.has(String(args[0])))
        throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      const text = await actual.readFile(...args);
      const hold = files.hold;
      if (hold && String(args[0]).endsWith(hold.name)) {
        files.hold = null;
        hold.reached();
        await hold.until;
      }
      return text;
    }) as typeof actual.readFile,
    mkdir: (async (...args: Parameters<typeof actual.mkdir>) => {
      const hold = files.holdFolderIn;
      if (hold && basename(dirname(String(args[0]))) === hold.parent) {
        files.holdFolderIn = null;
        hold.reached();
        await hold.until;
      }
      return actual.mkdir(...args);
    }) as typeof actual.mkdir,
    readdir: (async (...args: Parameters<typeof actual.readdir>) => {
      if (files.unlistable.has(String(args[0])))
        throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
      return actual.readdir(...args);
    }) as typeof actual.readdir,
    rm: async (...args: Parameters<typeof actual.rm>) => {
      if (files.busy.has(String(args[0]))) {
        throw Object.assign(
          new Error(`EBUSY: resource busy or locked, rmdir '${String(args[0])}'`),
          { code: "EBUSY" },
        );
      }
      await actual.rm(...args);
      files.removed.push(String(args[0]));
    },
  };
});
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  files.busy.clear();
  files.unreadable.clear();
  files.unlistable.clear();
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.clearAllMocks();
});
function restart(record: string, workspaces: string[] = [], onLeftover = vi.fn()) {
  const registry = createOwnerDatasetCopyRegistry({
    record,
    workspaces: () => workspaces,
    onLeftover,
  });
  cleanups.push(() => registry.closeAll());
  return registry;
}
async function fixture({ opened = true, workspaces = (rootPath: string) => [rootPath] } = {}) {
  const rootPath = await mkdtemp(join(tmpdir(), "dohc-copy-registry-")),
    lifetime = new AbortController();
  if (opened) await openedLocalState({ workspaceId: "w", rootPath });
  const state = await mkdtemp(join(tmpdir(), "dohc-copy-registry-state-")),
    record = join(state, "dataset-copy-removals.json"),
    onLeftover = vi.fn();
  const ownerKey = datasetCopyOwnerKey({ serverUrl: "https://account", userId: "owner" });
  const registry = createOwnerDatasetCopyRegistry({
    record,
    workspaces: () => workspaces(rootPath),
    onLeftover,
  });
  cleanups.push(async () => {
    await registry.closeAll();
    await rm(rootPath, { recursive: true, force: true });
    await rm(state, { recursive: true, force: true });
  });
  await registry.credentialsChanged(ownerKey, "https://relay");
  mocks.open.mockImplementation(async (options) => {
    await writeFile(join(options.directory, "owned.sqlite"), "copy");
    return {
      close: vi.fn(async () => {}),
      assertOwner: options.assertOwner,
      data: vi.fn((_remote, _source, signal) => ({ signal })),
    };
  });
  const input = {
    rootPath,
    lifetime: lifetime.signal,
    workspaceId: "w",
    datasetId: "00000000-0000-4000-8000-000000000001",
    origin: "https://relay",
    ownerKey,
    assertOwner() {},
  };
  return { registry, input, lifetime, record, onLeftover };
}
const other = datasetCopyOwnerKey({ serverUrl: "https://account", userId: "other" });
it("finds only a queued list bound to this home, server and current or signed-out owner", async () => {
  const { registry, input } = await fixture();
  await registry.get(input);
  const { directory, scope, ownerKey, origin } = mocks.open.mock.calls[0]![0];
  const path = "Stock/dataset.json";
  const paths = new Map([[input.datasetId, path]]);
  const check = () => registry.firstWaitingList(input, ownerKey, origin, paths);
  const save = (binding: string, writes: unknown[]) =>
    writeFile(
      join(directory, "offline-writes.json"),
      JSON.stringify({
        version: 1,
        binding,
        tables: { stock: { hostEpoch: null, writes } },
      }),
      { mode: 0o600 },
    );
  const binding = createHash("sha256")
    .update(JSON.stringify([scope, ownerKey, origin]))
    .digest("hex");
  const edit = {
    key: "11111111-1111-4111-8111-111111111111",
    kind: "create",
    record: null,
    operationId: "add",
    values: {},
    baseVersion: 0,
    label: "Add",
    undo: false,
  };
  await save("wrong", [edit]);
  expect(await check()).toBeUndefined();
  await save(binding, [edit]);
  const found = { path, datasetId: input.datasetId, tableId: "stock", uncertain: false };
  expect(await check()).toEqual(found);
  // One the person has to settle comes first, so its list is the one that opens.
  await save(binding, [
    edit,
    { ...edit, key: "22222222-2222-4222-8222-222222222222", uncertain: true },
  ]);
  expect(await check()).toEqual({ ...found, uncertain: true });
  await save(binding, [edit]);
  const next = { ...input, datasetId: "00000000-0000-4000-8000-000000000002" };
  await registry.get(next);
  const second = mocks.open.mock.calls[1]![0];
  const secondBinding = createHash("sha256")
    .update(JSON.stringify([second.scope, ownerKey, origin]))
    .digest("hex");
  await writeFile(
    join(second.directory, "offline-writes.json"),
    JSON.stringify({
      version: 1,
      binding: secondBinding,
      tables: { orders: { hostEpoch: null, writes: [edit] } },
    }),
    { mode: 0o600 },
  );
  const both = new Map(paths).set(next.datasetId, "Orders/dataset.json");
  expect(await registry.firstWaitingList(input, ownerKey, origin, both, (p) => p !== path)).toEqual(
    {
      path: "Orders/dataset.json",
      datasetId: next.datasetId,
      tableId: "orders",
      uncertain: false,
    },
  );
  expect(
    await registry.firstWaitingList(input, ownerKey, origin, both, () => false),
  ).toBeUndefined();
  expect(
    await registry.firstWaitingList({ ...input, workspaceId: "another" }, ownerKey, origin, paths),
  ).toBeUndefined();
  expect(await registry.firstWaitingList(input, ownerKey, "https://other", paths)).toBeUndefined();
  expect(await registry.firstWaitingList(input, other, origin, paths)).toBeUndefined();
  expect(
    await registry.firstWaitingList(input, ownerKey, origin, new Map([[input.datasetId, null]])),
  ).toBeUndefined();
  await registry.credentialsChanged(null);
  expect(await check()).toEqual(found);
  await save(binding, []);
  expect(await check()).toBeUndefined();
  await save(binding, [edit]);
  await registry.credentialsChanged(other, origin);
  expect(await check()).toBeUndefined();
});
it("keeps an account's copies through a sign-out, and opens them signed out for that account alone", async () => {
  const f = await fixture();
  await f.registry.get(f.input);
  const { directory, signedOut } = mocks.open.mock.calls[0]![0];
  expect(signedOut).toBe(false);
  // A sign-out by Disconnect and one after a 401 both clear the session, which says this.
  await f.registry.credentialsChanged(null);
  expect(await readdir(directory)).toEqual(["owned.sqlite"]);
  expect(await f.registry.signedOutOrigin(f.input.ownerKey)).toBe("https://relay");
  await f.registry.get({ ...f.input, lifetime: new AbortController().signal });
  expect(mocks.open.mock.calls[1]![0]).toMatchObject({ directory, signedOut: true });
  // Another account never reads them.
  expect(await f.registry.signedOutOrigin(other)).toBeNull();
  await expect(
    f.registry.get({ ...f.input, ownerKey: other, lifetime: new AbortController().signal }),
  ).rejects.toThrow(/owner changed/);
  // A Collection this computer never kept stays closed, and nothing is made for it.
  await expect(
    f.registry.get({
      ...f.input,
      datasetId: "00000000-0000-4000-8000-000000000002",
      lifetime: new AbortController().signal,
    }),
  ).rejects.toThrow("Sign in to your server first.");
  expect(await readdir(dirname(directory))).toEqual([basename(directory)]);
  expect(mocks.open).toHaveBeenCalledTimes(2);
});
it("makes nothing when asked only for a copy this computer already keeps", async () => {
  const f = await fixture();
  await expect(f.registry.get({ ...f.input, existing: true })).rejects.toBeInstanceOf(
    NoCollectionCopyError,
  );
  expect(mocks.open).not.toHaveBeenCalled();
  expect(await readdir(join(f.input.rootPath, ".dohc/local"))).not.toContain("dataset-copies");
  // An ordinary open at the same moment doesn't get that answer.
  const asked = f.registry.get({ ...f.input, existing: true }).catch(() => undefined);
  await f.registry.get(f.input);
  await asked;
  await f.registry.get({
    ...f.input,
    existing: true,
    lifetime: new AbortController().signal,
  });
  expect(mocks.open).toHaveBeenCalledTimes(2);
});
it("removes the copies when a different account signs in, so no one reads them signed out again", async () => {
  const f = await fixture();
  const copy = await f.registry.get(f.input);
  const options = mocks.open.mock.calls[0]![0];
  f.lifetime.abort();
  await copy.close();
  await f.registry.credentialsChanged(null);
  const removal = f.registry.credentialsChanged(other, "https://relay");
  expect(() => options.assertOwner()).toThrow();
  await removal;
  expect(await readdir(join(f.input.rootPath, ".dohc", "local", "dataset-copies"))).toEqual([]);
  await expect(
    f.registry.get({ ...f.input, lifetime: new AbortController().signal }),
  ).rejects.toThrow(/owner changed/);
  await f.registry.credentialsChanged(null);
  expect(await f.registry.signedOutOrigin(f.input.ownerKey)).toBeNull();
  expect(await f.registry.signedOutOrigin(other)).toBe("https://relay");
  await expect(
    f.registry.get({ ...f.input, lifetime: new AbortController().signal }),
  ).rejects.toThrow(/owner changed/);
});
const third = datasetCopyOwnerKey({ serverUrl: "https://account", userId: "third" });
const nothingToAsk = { workspaces: [], unchecked: false };
async function withRecords(f: Awaited<ReturnType<typeof fixture>>) {
  await f.registry.get(f.input);
  const { directory } = mocks.open.mock.calls[0]![0] as { directory: string };
  await writeFile(join(directory, "replica.sqlite"), "records");
  return { directory, kept: () => readdir(dirname(directory)) };
}
it("names the workspaces whose copies a sign-in removes, and no others", async () => {
  const f = await fixture(),
    named = { workspaces: [f.input.rootPath], unchecked: false };
  await f.registry.get(f.input);
  // A folder with no records in it, such as the saved list's, is nothing to lose.
  expect(await f.registry.copiesSignInRemoves(other)).toEqual(nothingToAsk);
  const { directory, kept } = await withRecords(f);
  expect(await f.registry.copiesSignInRemoves(f.input.ownerKey)).toEqual(nothingToAsk);
  expect(await f.registry.copiesSignInRemoves(other)).toEqual(named);
  await f.registry.credentialsChanged(null);
  expect(await f.registry.copiesSignInRemoves(other)).toEqual(named);
  // The same answer after a restart, from the record.
  const next = restart(f.record, [f.input.rootPath]);
  expect(await next.copiesSignInRemoves(other)).toEqual(named);
  // Asking removed nothing. Signing in removes what it named.
  expect(await kept()).toEqual([basename(directory)]);
  await next.credentialsChanged(other, "https://relay");
  expect(await kept()).toEqual([]);
  expect(await next.copiesSignInRemoves(f.input.ownerKey)).toEqual(nothingToAsk);
});
it("names no copies a sign-in keeps, and every other account's when the record can't be read", async () => {
  const f = await fixture();
  const { directory, kept } = await withRecords(f);
  await f.registry.credentialsChanged(null);
  // This record names another account as the last one here, so a sign-in keeps this copy.
  await writeFile(f.record, JSON.stringify({ folders: [], account: "0123456789abcdef" }));
  const keeping = restart(f.record, [f.input.rootPath]);
  expect(await keeping.copiesSignInRemoves(third)).toEqual(nothingToAsk);
  await keeping.credentialsChanged(third, "https://relay");
  expect(await kept()).toEqual([basename(directory)]);
  files.unreadable.add(f.record);
  const unread = restart(f.record, [f.input.rootPath]);
  expect(await unread.copiesSignInRemoves(other)).toEqual({
    workspaces: [f.input.rootPath],
    unchecked: false,
  });
  await unread.credentialsChanged(other, "https://relay").catch(() => undefined);
  expect(await kept()).toEqual([]);
});
it("says it couldn't check when the workspaces can't be listed, and only if an account would leave", async () => {
  let listed = false;
  const f = await fixture({
    workspaces: (rootPath) => {
      if (!listed) throw Error("The workspace list can't be read.");
      return [rootPath];
    },
  });
  const { kept } = await withRecords(f);
  await f.registry.credentialsChanged(null);
  expect(await f.registry.copiesSignInRemoves(other)).toEqual({ workspaces: [], unchecked: true });
  expect(await f.registry.copiesSignInRemoves(f.input.ownerKey)).toEqual(nothingToAsk);
  // The copies it couldn't see go once the list reads again.
  listed = true;
  await f.registry.credentialsChanged(other, "https://relay");
  expect(await kept()).toEqual([]);
});
it("names the copies of an account that left while their workspace wasn't listed", async () => {
  const roots: string[] = [];
  const f = await fixture({ workspaces: () => roots });
  const { directory, kept } = await withRecords(f);
  await f.registry.credentialsChanged(null);
  await f.registry.credentialsChanged(other, "https://relay");
  expect(await kept()).toEqual([basename(directory)]);
  roots.push(f.input.rootPath);
  expect(await f.registry.copiesSignInRemoves(third)).toEqual({
    workspaces: [f.input.rootPath],
    unchecked: false,
  });
  // Cancelling can't keep a copy whose removal is owed already, so it isn't named.
  files.busy.add(directory);
  await f.registry.credentialsChanged(third, "https://relay").catch(() => undefined);
  expect(await kept()).toEqual([basename(directory)]);
  expect(await f.registry.copiesSignInRemoves(other)).toEqual(nothingToAsk);
});
it("names a workspace that was away at the sign-out and is no longer listed", async () => {
  const f = await fixture({ workspaces: () => [] });
  const { kept } = await withRecords(f);
  const away = `${f.input.rootPath}-away`;
  await rename(f.input.rootPath, away);
  await f.registry.credentialsChanged(null);
  expect(await f.registry.copiesSignInRemoves(other)).toEqual(nothingToAsk);
  await rename(away, f.input.rootPath);
  expect(await f.registry.copiesSignInRemoves(other)).toEqual({
    workspaces: [f.input.rootPath],
    unchecked: false,
  });
  await f.registry.credentialsChanged(other, "https://relay");
  expect(await kept()).toEqual([]);
});
it("names an earlier account's copy that ending this session removes, even as that account returns", async () => {
  const roots: string[] = [];
  const f = await fixture({ workspaces: () => roots });
  const { directory, kept } = await withRecords(f);
  await f.registry.credentialsChanged(null);
  await f.registry.credentialsChanged(other, "https://relay");
  roots.push(f.input.rootPath);
  // The account signed in now looks at its own list there, which keeps no records.
  await f.registry
    .savedList({ ...f.input, ownerKey: other })
    .read()
    .catch(() => undefined);
  expect(await kept()).toContain(basename(directory));
  expect(await f.registry.copiesSignInRemoves(f.input.ownerKey)).toEqual({
    workspaces: [f.input.rootPath],
    unchecked: false,
  });
  // The account signed in now, signing in again, removes it too, so a failed look still asks.
  files.unlistable.add(dirname(await realpath(directory)));
  expect(await f.registry.copiesSignInRemoves(other)).toEqual({ workspaces: [], unchecked: true });
  files.unlistable.clear();
  await f.registry.credentialsChanged(null);
  await f.registry.credentialsChanged(f.input.ownerKey, "https://relay");
  expect(await kept()).not.toContain(basename(directory));
});
it("doesn't name a returning account's own copy that didn't close, which it takes back", async () => {
  const f = await fixture();
  mocks.open.mockImplementationOnce(async () => ({
    close: vi.fn(async () => {
      throw Error("The copy didn't close.");
    }),
  }));
  const { directory, kept } = await withRecords(f);
  await f.registry.credentialsChanged(null).catch(() => undefined);
  expect(JSON.parse(await readFile(f.record, "utf8")).folders).toEqual([directory]);
  expect(await f.registry.copiesSignInRemoves(f.input.ownerKey)).toEqual(nothingToAsk);
  await f.registry.credentialsChanged(f.input.ownerKey, "https://relay").catch(() => undefined);
  expect(await kept()).toEqual([basename(directory)]);
  // Quitting raises the failed close once.
  await expect(f.registry.closeAll()).rejects.toThrow("The copy didn't close.");
});
it("doesn't name a workspace forgotten while signed in, whose copy a sign-in keeps", async () => {
  const f = await fixture({ workspaces: () => [] });
  const { directory, kept } = await withRecords(f);
  expect(await f.registry.copiesSignInRemoves(other)).toEqual(nothingToAsk);
  await f.registry.credentialsChanged(null);
  await f.registry.credentialsChanged(other, "https://relay");
  expect(await kept()).toEqual([basename(directory)]);
});
it("doesn't name a copy swapped for a link, which a sign-in leaves alone", async () => {
  const f = await fixture();
  const { directory } = await withRecords(f);
  await f.registry.credentialsChanged(null);
  const elsewhere = await mkdtemp(join(tmpdir(), "dohc-copy-registry-link-"));
  cleanups.push(() => rm(elsewhere, { recursive: true, force: true }));
  await writeFile(join(elsewhere, "replica.sqlite"), "someone else's");
  await rm(directory, { recursive: true });
  await symlink(elsewhere, directory, "junction");
  expect(await f.registry.copiesSignInRemoves(other)).toEqual(nothingToAsk);
});
it.skipIf(process.platform === "win32").each(["writable by others", "hard-linked"])(
  "does not open a replica database that is %s",
  async (kind) => {
    const f = await fixture(),
      first = new AbortController();
    const copy = await f.registry.get({ ...f.input, lifetime: first.signal });
    const { directory } = mocks.open.mock.calls[0]![0];
    first.abort();
    await copy.close();
    const planted = join(directory, "replica.sqlite");
    await writeFile(planted, "planted");
    if (kind === "writable by others") await chmod(planted, 0o666);
    else await link(planted, join(f.input.rootPath, "elsewhere.sqlite"));
    await expect(f.registry.get(f.input)).rejects.toThrow(
      `dohc did not open this Collection's offline copy because it can't trust a file in .dohc/local/dataset-copies/${basename(directory)}. Remove that folder, then try again.`,
    );
    expect(mocks.open).toHaveBeenCalledOnce();
    expect(await readFile(planted, "utf8")).toBe("planted");
    await rm(directory, { recursive: true });
    await f.registry.get(f.input);
    expect(mocks.open).toHaveBeenCalledTimes(2);
  },
);

async function failedAccountChange() {
  const f = await fixture();
  await f.registry.get(f.input);
  const { directory } = mocks.open.mock.calls[0]![0] as { directory: string };
  files.busy.add(directory);
  await expect(f.registry.credentialsChanged(other)).rejects.toThrow("EBUSY");
  return { ...f, directory, root: await realpath(f.input.rootPath) };
}
const nothing = { workspaces: [], recordUnreadable: false, sweepPending: false };
it.skipIf(process.platform === "win32")(
  "follows no link swapped in for a recorded folder, and removes nothing a record names outside a workspace's copies",
  async () => {
    const f = await failedAccountChange();
    files.busy.clear();
    const outside = await mkdtemp(join(tmpdir(), "dohc-copy-registry-outside-")),
      stray = await mkdtemp(join(tmpdir(), "dohc-copy-registry-stray-"));
    cleanups.push(
      () => rm(outside, { recursive: true, force: true }),
      () => rm(stray, { recursive: true, force: true }),
    );
    await writeFile(join(outside, "keep.txt"), "not dohc's");
    await writeFile(join(stray, "keep.txt"), "not dohc's");
    await rm(f.directory, { recursive: true });
    await symlink(outside, f.directory, "dir");
    await writeFile(f.record, JSON.stringify({ folders: [f.directory, stray] }));
    const next = restart(f.record);
    await expect(next.credentialsChanged(null)).rejects.toThrow(
      "Collection copy storage changed. Its files were not removed.",
    );
    expect(await readFile(join(outside, "keep.txt"), "utf8")).toBe("not dohc's");
    expect((await lstat(f.directory)).isSymbolicLink()).toBe(true);
    expect(await readFile(join(stray, "keep.txt"), "utf8")).toBe("not dohc's");
    expect(next.leftover()).toEqual({ ...nothing, workspaces: [f.root] });
    expect(JSON.parse(await readFile(f.record, "utf8"))).toEqual({ folders: [f.directory] });
  },
);
