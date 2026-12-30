import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { createNamedDatasetCacheRegistry, savedPagesAuthority } from "./namedDatasetCache";
import { createNamedDatasetData } from "./namedDataset";
import { NamedDatasetOfflineError } from "./namedDatasetTransport";
import { ipcWireError, isDatasetRateLimited } from "../ipc/errorWords";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const owner = "a".repeat(64),
  fingerprint = "b".repeat(64),
  revisionSha256 = "c".repeat(64);
const description = {
  datasetId: id(1),
  name: "Registrations",
  revision: 1,
  revisionSha256,
  tables: [
    {
      tableId: id(2),
      name: "Registrations",
      fields: [{ fieldId: id(3), name: "Name", type: "text", required: true, unique: false }],
    },
  ],
  operations: [
    {
      operationId: id(4),
      name: "read",
      label: "Read",
      kind: "read",
      tableId: id(2),
      readOnly: true,
      access: "helper",
      fieldIds: [id(3)],
    },
    {
      operationId: id(5),
      name: "edit",
      label: "Edit",
      kind: "edit",
      tableId: id(2),
      readOnly: false,
      access: "helper",
      fieldIds: [id(3)],
    },
  ],
};
const invocation = {
  datasetId: id(1),
  revision: 1,
  revisionSha256,
  operationId: id(4),
  input: { limit: 50 },
  idempotencyKey: "read",
};
const result = {
  result: { rows: [{ id: "mine", values: { [id(3)]: "Sarah" } }], nextCursor: null },
  revision: 7,
  replayed: false,
};
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "named-dataset-pages-"));
  let registry = createNamedDatasetCacheRegistry({ directory: () => directory });
  await registry.credentialsChanged(owner);
  cleanups.push(async () => {
    await registry.close();
    await rm(directory, { recursive: true, force: true });
  });
  let offline = false,
    status = 200,
    token = fingerprint,
    generation = 1;
  const relayResponse = vi.fn(async (_credentials: unknown, path: string, _init: RequestInit) => {
    if (offline) throw new NamedDatasetOfflineError("fetch failed");
    return Response.json(
      status === 200
        ? path.endsWith("/invoke")
          ? result
          : path.endsWith("/datasets")
            ? { datasets: [description], nextCursor: null }
            : description
        : { message: "refused" },
      { status, headers: { "x-dohc-dataset-access": token } },
    );
  });
  const onAccessChanged = vi.fn();
  const cache = (binding: unknown = ["workspace", "share"]) =>
    registry.scope({ owner, binding, assertCurrent() {} });
  const data = (binding?: unknown) =>
    createNamedDatasetData({
      workspaceId: "local-share",
      credentials: {
        userId: "helper",
        token: "private-token",
        email: "helper@example",
        serverUrl: "https://account",
        relayUrl: "https://relay",
      },
      shareView: {
        shareId: "share",
        recipientUserId: "helper",
        relayUrl: "https://relay",
        grantedSelector: { paths: ["app"], versionId: null, access: "view" },
      },
      credentialGeneration: generation,
      currentCredentialGeneration: () => generation,
      assertCurrent() {},
      signal: new AbortController().signal,
      relayJson: async () => {
        throw Error("unexpected transport");
      },
      offline: { cache: cache(binding), relayResponse, onAccessChanged },
    });
  return {
    directory,
    data,
    cache,
    relayResponse,
    onAccessChanged,
    registry: () => registry,
    offline(value = true) {
      offline = value;
    },
    status(value: number) {
      status = value;
    },
    token(value: string) {
      token = value;
    },
    accountChanged() {
      generation++;
    },
    async restart() {
      await registry.close();
      registry = createNamedDatasetCacheRegistry({ directory: () => directory });
      await registry.credentialsChanged(owner);
    },
  };
}

it("saves only exact authorized result pages across restart, with honest stale scope and no offline writes", async () => {
  const f = await fixture();
  const list = await f.data().list({});
  expect(await f.data().inspect!(id(1))).toEqual({ dataset: description, copy: undefined });
  expect(await f.data().invoke(invocation)).toEqual({
    ...result,
    place: { kind: "server", host: "relay" },
  });
  await f.restart();
  f.offline();
  expect(await f.data().list({})).toEqual(list);
  expect(await f.data().invoke({ ...invocation, idempotencyKey: "another-read" })).toMatchObject({
    ...result,
    copy: { offline: true, coverage: "saved-pages" },
  });
  await expect(f.data().invoke({ ...invocation, input: { limit: 100 } })).rejects.toThrow(
    /not saved/,
  );
  await expect(f.data().invoke({ ...invocation, operationId: id(5) })).rejects.toThrow(/offline/);
  await expect(f.data().invoke({ ...invocation, undoOf: id(6) })).rejects.toThrow(/offline/);
  const bytes = await readFile(join(f.directory, "pages.json"), "utf8");
  expect(bytes).toContain("Sarah");
  for (const forbidden of ["private-token", "operationSource", "schemaSql", "history", "retry"])
    expect(bytes).not.toContain(forbidden);
});

it("recognizes only the old relay's strict rejection of a guest Undo without changing access or sending again", async () => {
  const f = await fixture();
  const data = f.data();
  await data.describe(id(1));
  const edit = {
    ...invocation,
    operationId: id(5),
    input: { id: "B19", expectedVersion: 2, values: { [id(3)]: "Mon AM" } },
    idempotencyKey: id(6),
  };
  const undo = { ...edit, undoOf: id(7) };
  const strict = { ok: false, code: "bad_request", error: "Invalid dataset request." };
  f.relayResponse.mockClear().mockResolvedValueOnce(Response.json(strict, { status: 400 }));
  await expect(data.invoke(undo)).rejects.toMatchObject({
    refusal: { code: "undo_unsupported", message: expect.stringMatching(/update.*server/i) },
  });
  expect(f.relayResponse).toHaveBeenCalledOnce();
  const [, path, init] = f.relayResponse.mock.calls[0]!;
  expect(path).toBe(`/sync/shares/share/datasets/${id(1)}/invoke`);
  expect(JSON.parse(String(init.body))).toMatchObject({ idempotencyKey: id(6), undoOf: id(7) });

  const unknown = "The sharing server returned 400. Try again.";
  f.relayResponse.mockResolvedValueOnce(Response.json(strict, { status: 400 }));
  await expect(data.invoke(edit)).rejects.toThrow(unknown);
  for (const response of [
    new Response("Bad gateway", { status: 400 }),
    new Response(" ".repeat(8192) + JSON.stringify(strict), { status: 400 }),
    Response.json({ code: "bad_request", error: "Bad input" }, { status: 400 }),
    Response.json({ error: strict.error }, { status: 400 }),
    Response.json({ ...strict, code: "proxy" }, { status: 400 }),
  ]) {
    f.relayResponse.mockResolvedValueOnce(response);
    await expect(data.invoke(undo)).rejects.toThrow(unknown);
  }
  expect(f.onAccessChanged).not.toHaveBeenCalled();
  await f.restart();
  f.offline();
  expect(await f.data().describe(id(1))).toEqual(description);
});

it("requires a connection to upload or open attachments", async () => {
  const f = await fixture();
  f.offline();
  const data = f.data();
  const pinned = { workspaceId: "local-share", datasetId: id(1), revision: 1, revisionSha256 };
  await expect(
    data.upload({
      ...pinned,
      action: "upload",
      fieldId: id(6),
      idempotencyKey: "upload",
      name: "note.txt",
      contentType: "text/plain",
      bytes: Buffer.from("note"),
    }),
  ).rejects.toThrow(/offline/);
  await expect(
    data.file({
      ...pinned,
      action: "file",
      fileId: "example-attachment",
      read: { operationId: id(4), fieldId: id(6), input: {} },
    }),
  ).rejects.toThrow(/offline/);
});

it("tells once when a read's answer came under other access or rules, or was refused for them", async () => {
  const f = await fixture();
  await f.data().inspect!(id(1));
  await f.data().invoke(invocation);
  expect(f.onAccessChanged).not.toHaveBeenCalled();
  f.token("d".repeat(64));
  await f.data().invoke(invocation);
  await f.data().invoke(invocation);
  expect(f.onAccessChanged).toHaveBeenCalledTimes(1);
  // The list of Collections itself carries what changed.
  f.token("e".repeat(64));
  await f.data().list({});
  expect(f.onAccessChanged).toHaveBeenCalledTimes(1);
  f.status(409);
  await expect(f.data().invoke(invocation)).rejects.toThrow(/rules changed/);
  expect(f.onAccessChanged).toHaveBeenCalledTimes(2);
  // A refused description already shows in the list that asked for it.
  await expect(f.data().describe(id(1))).rejects.toThrow(/rules changed/);
  expect(f.onAccessChanged).toHaveBeenCalledTimes(2);
  // A busy server says nothing about access.
  f.status(429);
  await expect(f.data().invoke(invocation)).rejects.toThrow(/429/);
  expect(f.onAccessChanged).toHaveBeenCalledTimes(2);
});

it.each([401, 403, 404, 409, 429, 500, 503])(
  "tells the window that too many requests refused a read only for a 429: %i",
  async (status) => {
    const f = await fixture();
    await f.data().inspect!(id(1));
    f.status(status);
    const refused: unknown = await f
      .data()
      .invoke(invocation)
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(Error);
    const wire = new Error(
      `Error invoking remote method 'desktop:dataset': ${String(ipcWireError(refused))}`,
    );
    expect(isDatasetRateLimited(wire)).toBe(status === 429);
  },
);

it("isolates share/workspace scopes and removes the previous account's disk pages", async () => {
  const f = await fixture();
  await f.data().describe(id(1));
  await f.restart();
  f.offline();
  await expect(f.data(["other-workspace", "share"]).describe(id(1))).rejects.toThrow(/not saved/);
  const old = f.data();
  f.accountChanged();
  await expect(old.describe(id(1))).rejects.toThrow(/session changed/);
  await f.registry().credentialsChanged("f".repeat(64));
  await expect(f.cache().read(["describe", id(1)])).rejects.toThrow(/account changed/);
  await expect(readFile(join(f.directory, "pages.json"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("cannot relabel an older in-flight response after a new grant or revocation was observed", async () => {
  const f = await fixture(),
    cache = f.cache();
  const start = await cache.begin();
  await cache.accept(fingerprint, start);
  const old = await cache.begin();
  await cache.accept("d".repeat(64), old);
  await expect(cache.accept(fingerprint, old)).rejects.toThrow(/access changed/);
  await expect(cache.put("old", result, fingerprint)).rejects.toThrow(/access changed/);
  const revoked = await cache.begin();
  await cache.clear();
  await expect(cache.accept("d".repeat(64), revoked)).rejects.toThrow(/access changed/);
});

it("drops pages an Admin saved once the desktop knows they're a Member, even offline", async () => {
  const f = await fixture(),
    marker = { shareId: "share", grantedSelector: "members", ended: false },
    scope = (role: string) =>
      f.registry().scope({
        owner,
        binding: ["workspace", "share"],
        localAuthority: savedPagesAuthority({ ...marker, role }),
        assertCurrent() {},
      }),
    admin = scope("admin");
  await admin.accept(fingerprint, await admin.begin());
  await admin.put("rows", result, fingerprint);
  expect(await scope("admin").read("rows")).toMatchObject({ value: result });
  const member = scope("member");
  expect(await member.peek("rows")).toBeNull();
  expect(await member.read("rows")).toBeNull();
  await f.restart();
  expect(await scope("admin").read("rows")).toBeNull();
});
