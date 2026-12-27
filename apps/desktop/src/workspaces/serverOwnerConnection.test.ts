import { expect, it, vi } from "vitest";
import { createServerOwnerConnection } from "./serverOwnerConnection";
import type { CloudCredentials } from "./cloudCredentialStore";
import type { RegistryEntry } from "./registryStore";
import { deferred } from "../testing/deferred";
import { ServerKeptEditsConflict, ServerRecoveryCopyRefusedError } from "./ownerLiveQuarantine";

function fixture() {
  let credentials: CloudCredentials | null = {
    serverUrl: "https://auth.test",
    relayUrl: "https://relay.test",
    userId: "owner",
    email: "owner@test",
    token: "secret",
  };
  const lifetime = new AbortController();
  let workspaces: RegistryEntry[] = [
    {
      workspaceId: "workspace",
      rootPath: "C:/workspace",
      mode: "local-first",
      kind: "personal",
      remote: { serverUrl: "https://auth.test", ownerUserId: "owner" },
    },
  ];
  const fetch = vi.fn(async () => new Response(JSON.stringify({ ok: true, documents: [] })));
  const changed = vi.fn();
  const connection = createServerOwnerConnection({
    stateDir: () => "C:/unused",
    workspaces: () => workspaces,
    credentials: () => credentials && { value: credentials, signal: lifetime.signal },
    fetch,
    onRefusalsChanged: changed,
  });
  return {
    connection,
    fetch,
    changed,
    lifetime,
    workspace: workspaces[0]!,
    setCredentials: (value: CloudCredentials | null) => {
      credentials = value;
    },
    setWorkspaces: (value: RegistryEntry[]) => {
      workspaces = value;
    },
  };
}

it("discovers only owned synced workspaces and sends credentials only to their pinned relay", async () => {
  const f = fixture();
  f.setWorkspaces([
    f.workspace,
    { ...f.workspace, workspaceId: "local", remote: undefined },
    {
      ...f.workspace,
      workspaceId: "other-owner",
      remote: { serverUrl: "https://auth.test", ownerUserId: "other" },
    },
    {
      ...f.workspace,
      workspaceId: "other-server",
      remote: { serverUrl: "https://another.test", ownerUserId: "owner" },
    },
    { ...f.workspace, workspaceId: "bootstrapping", joinBootstrapPending: true },
  ]);
  expect(f.connection.workspaceIds()).toEqual(["workspace"]);
  const session = await f.connection.connect(f.workspace, new AbortController().signal);
  expect(session).toMatchObject({ bearer: "secret", accountId: "owner" });
  expect(await session!.documents(new AbortController().signal)).toEqual({
    ok: true,
    documents: [],
  });
  expect(await session!.documents(new AbortController().signal)).toEqual({
    ok: true,
    documents: [],
  });
  expect(f.fetch).toHaveBeenCalledTimes(1);
  expect(f.fetch).toHaveBeenCalledWith(
    "https://relay.test/sync/workspace/live-host",
    expect.objectContaining({ headers: { authorization: "Bearer secret" }, redirect: "error" }),
  );
  f.setCredentials(null);
  expect(f.connection.workspaceIds()).toEqual([]);
  await expect(session!.documents(new AbortController().signal)).rejects.toThrow("changed");
});

it("sends the owner's kept-edits actions to the owner route, and reads the list fresh after one changes it", async () => {
  const f = fixture(),
    session = (await f.connection.connect(f.workspace, new AbortController().signal))!;
  const signal = new AbortController().signal;
  await session.documents(signal);
  f.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true })));
  const checkpointDigest = "c".repeat(64);
  expect(
    await session.keptEdits(
      { action: "copied", outboxId: "outbox", generation: 2, checkpointDigest },
      signal,
    ),
  ).toEqual({ ok: true });
  expect(f.fetch).toHaveBeenLastCalledWith(
    "https://relay.test/sync/workspace/live-host/kept-edits",
    expect.objectContaining({
      method: "POST",
      headers: { authorization: "Bearer secret", "content-type": "application/json" },
      body: JSON.stringify({
        action: "copied",
        outboxId: "outbox",
        generation: 2,
        checkpointDigest,
      }),
      redirect: "error",
    }),
  );
  await session.documents(signal);
  expect(f.fetch).toHaveBeenCalledTimes(3);
  for (const [code, earlier] of [
    ["kept-edits-changed", false],
    ["kept-edits-earlier", true],
  ] as const) {
    f.fetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: false, code, error: "x" }), { status: 409 }),
    );
    const refused = session.keptEdits(
      { action: "retry", outboxId: "outbox", generation: 2 },
      signal,
    );
    await expect(refused).rejects.toBeInstanceOf(ServerKeptEditsConflict);
    await expect(refused).rejects.toMatchObject({ earlier });
  }
  f.fetch.mockResolvedValueOnce(
    new Response(
      JSON.stringify({
        ok: false,
        code: "conflict",
        error: "Live editing is off for this document.",
      }),
      { status: 409 },
    ),
  );
  await expect(
    session.keptEdits({ action: "retry", outboxId: "outbox", generation: 2 }, signal),
  ).rejects.toThrow("Live editing is off for this document.");
  for (const [reason, code, words] of [
    [
      "disk-space",
      "disk-space",
      "Ask the server administrator to free disk space, then try again.",
    ],
    [
      "newer-schema",
      "newer-schema",
      "Ask the server administrator to update dohc, then try again.",
    ],
    ["busy", "busy", "The server is using the earlier workspace copy. Try again when it finishes."],
    ["later", "server", "Ask the server administrator to check the server, then try again."],
  ] as const) {
    f.fetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ ok: false, code: "kept-edits-unrecoverable", reason, error: "x" }),
        { status: 409 },
      ),
    );
    const refused = session.keptEdits(
      { action: "page", outboxId: "outbox", generation: 2 },
      signal,
    );
    await expect(refused).rejects.toBeInstanceOf(ServerRecoveryCopyRefusedError);
    await expect(refused).rejects.toMatchObject({
      code,
      message: words,
      name: "ServerRecoveryCopyRefusedError",
    });
  }
  // A page read names the previous page's cursor, and leaves the cached list alone.
  const cursor = { snapshot: "s", part: "base", sequence: 0, offset: 0 };
  f.fetch.mockResolvedValueOnce(
    new Response(JSON.stringify({ ok: true, page: { kind: "readChanged" } })),
  );
  expect(
    await session.keptEdits({ action: "page", outboxId: "outbox", generation: 2, cursor }, signal),
  ).toEqual({ ok: true, page: { kind: "readChanged" } });
  expect(f.fetch).toHaveBeenLastCalledWith(
    "https://relay.test/sync/workspace/live-host/kept-edits",
    expect.objectContaining({
      body: JSON.stringify({ action: "page", outboxId: "outbox", generation: 2, cursor }),
    }),
  );
  f.fetch.mockResolvedValueOnce(
    new Response(JSON.stringify({ ok: true, keptEdits: [], nextCursor: null })),
  );
  expect(await session.keptEditsPage(256, signal)).toEqual({
    ok: true,
    keptEdits: [],
    nextCursor: null,
  });
  expect(f.fetch).toHaveBeenLastCalledWith(
    "https://relay.test/sync/workspace/live-host?kept=1&after=256",
    expect.objectContaining({ headers: { authorization: "Bearer secret" }, redirect: "error" }),
  );
  f.fetch.mockResolvedValueOnce(new Response("{}", { status: 500 }));
  await expect(session.keptEditsPage(256, signal)).rejects.toThrow("discovery failed");
});

it("rejects a late discovery response after disconnect or workspace rebinding", async () => {
  for (const revoke of ["credentials", "workspace"] as const) {
    const f = fixture(),
      pending = deferred<Response>();
    f.fetch.mockImplementation(() => pending.promise);
    const session = await f.connection.connect(f.workspace, new AbortController().signal);
    const read = session!.documents(new AbortController().signal);
    if (revoke === "credentials") f.lifetime.abort();
    else f.setWorkspaces([{ ...f.workspace, rootPath: "C:/replacement" }]);
    pending.resolve(new Response(JSON.stringify({ ok: true, documents: [] })));
    await expect(read).rejects.toThrow();
  }
});

it("ends a told refusal when no share lets anyone edit, and still waits ten seconds to ask again", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const f = fixture(),
      signal = new AbortController().signal;
    const session = (await f.connection.connect(f.workspace, signal))!;
    const page = (paths: string[], nextCursor: string | null = null) =>
      new Response(
        JSON.stringify({
          ok: true,
          refusals: paths.length
            ? [{ shareId: "share", paths, code: "bad_request", message: "Too many files." }]
            : [],
          nextCursor,
        }),
      );
    // The first page of two refuses a share, so the next read would continue after it.
    f.fetch.mockResolvedValueOnce(page(["notes"], "share"));
    await session.refusals(signal);
    expect(f.connection.hasRefusals("workspace")).toBe(true);
    expect(f.changed).toHaveBeenCalledTimes(1);

    session.noRefusals();
    expect(f.connection.hasRefusals("workspace")).toBe(false);
    expect(f.changed).toHaveBeenCalledTimes(2);
    session.noRefusals();
    expect(f.changed).toHaveBeenCalledTimes(2);

    // Shared again at once: the last read was under ten seconds ago.
    await session.refusals(signal);
    expect(f.fetch).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 10_000);
    f.fetch.mockResolvedValueOnce(page([]));
    await session.refusals(signal);
    expect(f.fetch).toHaveBeenLastCalledWith(
      "https://relay.test/sync/workspace/live-host?refusals=1",
      expect.anything(),
    );
    expect(f.connection.hasRefusals("workspace")).toBe(false);
    expect(f.changed).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});
