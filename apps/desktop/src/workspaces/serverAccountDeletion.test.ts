import { describe, expect, it, vi } from "vitest";
import { serverAccountOperations } from "../ipc/bridgeContract";
import { registerServerAccountIpc } from "../ipc/serverAccountIpc";
import type { CloudCredentials } from "./cloudCredentialStore";
import { createServerAccountDeletion } from "./serverAccountDeletion";

const credentials: CloudCredentials = {
  serverUrl: "https://account.example.test",
  relayUrl: "https://relay.example.test",
  token: "session-token",
  userId: "member",
  email: "member@example.test",
};
const scope = {
  email: credentials.email,
  serverOrigin: credentials.serverUrl,
  workspaceIds: ["ws-elsewhere", "ws-notes", "ws-trip"],
  workspaceCount: 3,
  ownedShareCount: 2,
  heldGrantCount: 1,
  storedBytes: 5 * 1024 * 1024,
  passwordRequired: true,
  previewToken: "expiry.digest.signature",
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function harness(
  answer: (path: string, body: Record<string, unknown>) => Response | Promise<Response>,
) {
  const calls: { url: string; init: RequestInit; body: Record<string, unknown> }[] = [];
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ url: String(url), init: init!, body });
    return await answer(new URL(String(url)).pathname, body);
  });
  const disconnect = vi.fn(async (_deleted: CloudCredentials) => undefined);
  let current: CloudCredentials | null = credentials;
  const deletion = createServerAccountDeletion({
    credentials: async () => current,
    workspaces: () => [
      { workspaceId: "ws-trip", rootPath: "C:\\Users\\me\\Trip to Lisbon\\" },
      { workspaceId: "ws-notes", rootPath: "/home/me/Notes" },
      { workspaceId: "ws-local-only", rootPath: "/home/me/Drafts" },
    ],
    disconnect,
    fetch: fetch as typeof globalThis.fetch,
  });
  return {
    deletion,
    calls,
    fetch,
    disconnect,
    switchTo: (next: CloudCredentials | null) => {
      current = next;
    },
  };
}

const deleteInput = {
  server: credentials.serverUrl,
  previewToken: scope.previewToken,
  password: "correct horse",
};

async function reviewed(answer: () => Response | Promise<Response>) {
  const h = harness((path) => (path.endsWith("/deletion-preview") ? json(200, scope) : answer()));
  await h.deletion.preview();
  h.calls.length = 0;
  h.fetch.mockClear();
  return h;
}

describe("server account deletion", () => {
  it("previews with the stored session and names the owned workspaces this computer has", async () => {
    const h = harness(() => json(200, scope));
    await expect(h.deletion.preview()).resolves.toEqual({
      email: credentials.email,
      server: credentials.serverUrl,
      workspaces: [
        { workspaceId: "ws-notes", name: "Notes" },
        { workspaceId: "ws-trip", name: "Trip to Lisbon" },
      ],
      workspacesElsewhere: 1,
      storedBytes: scope.storedBytes,
      ownedShareCount: 2,
      heldGrantCount: 1,
      previewToken: scope.previewToken,
    });
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]!.url).toBe("https://account.example.test/api/auth/account/deletion-preview");
    expect(h.calls[0]!.init).toMatchObject({
      method: "POST",
      redirect: "error",
      credentials: "omit",
    });
    expect((h.calls[0]!.init.headers as Record<string, string>).authorization).toBe(
      "Bearer session-token",
    );
  });

  it("sends the token and password only to the reviewed server, then disconnects that account", async () => {
    const h = await reviewed(() => json(200, { finished: true }));
    await expect(h.deletion.delete(deleteInput)).resolves.toEqual({
      ok: true,
      finished: true,
      email: credentials.email,
      server: credentials.serverUrl,
      disconnectError: null,
    });
    expect(h.calls.map((call) => [call.url, call.body])).toEqual([
      [
        "https://account.example.test/api/auth/account/delete",
        { previewToken: scope.previewToken, password: "correct horse" },
      ],
    ]);
    expect(h.disconnect).toHaveBeenCalledWith(credentials);
  });

  it("keeps a completed deletion and reports a disconnect that failed, until a retry disconnects", async () => {
    const h = await reviewed(() => json(200, { finished: true }));
    h.disconnect.mockRejectedValueOnce(new Error("store failed"));
    await expect(h.deletion.delete(deleteInput)).resolves.toEqual({
      ok: true,
      finished: true,
      email: credentials.email,
      server: credentials.serverUrl,
      disconnectError: "store failed",
    });
    h.disconnect.mockRejectedValueOnce(new Error("store still failed"));
    await expect(h.deletion.retryDisconnect()).rejects.toThrow("store still failed");
    await expect(h.deletion.retryDisconnect()).resolves.toBeUndefined();
    expect(h.disconnect.mock.calls).toEqual([[credentials], [credentials], [credentials]]);
    await h.deletion.retryDisconnect();
    expect(h.disconnect).toHaveBeenCalledTimes(3);
  });

  it("says a deletion the server could not confirm may still happen", async () => {
    const message = "The server could not confirm the deletion. Your account may still be deleted.";
    const h = await reviewed(() => json(503, { code: "DELETION_UNCONFIRMED", message }));
    await expect(h.deletion.delete(deleteInput)).rejects.toThrow(message);
    expect(h.disconnect).not.toHaveBeenCalled();
  });

  it("passes on the server's words when the account has no password yet", async () => {
    const h = await reviewed(() =>
      json(400, {
        code: "PASSWORD_NOT_SET",
        message: "Set a password first to confirm account deletion.",
      }),
    );
    await expect(h.deletion.delete(deleteInput)).rejects.toThrow(
      /^Set a password first to confirm account deletion\.$/u,
    );
    expect(h.disconnect).not.toHaveBeenCalled();
  });

  it("never sends the password after the session moved to another server", async () => {
    const h = await reviewed(() => json(200, { finished: true }));
    h.switchTo({ ...credentials, serverUrl: "https://other.example.test" });
    await expect(h.deletion.delete(deleteInput)).resolves.toMatchObject({
      ok: false,
      code: "preview-changed",
    });
    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.disconnect).not.toHaveBeenCalled();
  });

  it("never sends the password after the session moved to another account on the same server", async () => {
    const h = await reviewed(() => json(200, { finished: true }));
    h.switchTo({
      ...credentials,
      userId: "someone-else",
      email: "someone@example.test",
      token: "other-token",
    });
    await expect(h.deletion.delete(deleteInput)).resolves.toEqual({
      ok: false,
      code: "preview-changed",
      reason: "This computer is now connected to another account. Review deletion again.",
    });
    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.disconnect).not.toHaveBeenCalled();
  });

  it("refuses a token this app did not review, or one past its five minutes", async () => {
    const h = await reviewed(() => json(200, { finished: true }));
    await expect(
      h.deletion.delete({ ...deleteInput, previewToken: "someone.else.s" }),
    ).resolves.toMatchObject({ ok: false, code: "preview-changed" });
    vi.useFakeTimers({ now: Date.now() + 5 * 60_000 });
    try {
      await expect(h.deletion.delete(deleteInput)).resolves.toMatchObject({
        ok: false,
        code: "preview-changed",
      });
    } finally {
      vi.useRealTimers();
    }
    expect(h.fetch).not.toHaveBeenCalled();
  });
});

describe("server account IPC", () => {
  it("checks the sender and the payload before main calls the server", async () => {
    const handlers = new Map<string, (trusted: boolean, payload: unknown) => Promise<unknown>>();
    const deletion = {
      preview: vi.fn(async () => {
        throw new Error("unused");
      }),
      delete: vi.fn(async () => ({
        ok: false as const,
        code: "rate-limited" as const,
        reason: "Wait.",
      })),
      retryDisconnect: vi.fn(async () => undefined),
    };
    const readUsage = vi.fn(async () => ({ status: "unavailable" as const }));
    const devices = {
      list: vi.fn(async () => ({ status: "unavailable" as const })),
      remove: vi.fn(async () => ({ status: "removed" as const })),
    };
    const syncedHomes = vi.fn(async () => [
      { workspaceId: "home-a", name: "Studio", relayUrl: "https://relay.example.test" },
    ]);
    registerServerAccountIpc<boolean, never>(
      {
        handle: (channel, handler) => {
          handlers.set(channel, handler);
        },
        assertTrustedSender: (trusted) => {
          if (!trusted) throw new Error("Untrusted sender");
        },
        withActiveWorkspace: () => {
          throw new Error("device scope");
        },
      },
      deletion,
      readUsage,
      devices,
      syncedHomes,
    );
    expect([...handlers.keys()]).toEqual([
      serverAccountOperations.previewServerAccountDeletion.channel,
      serverAccountOperations.deleteServerAccount.channel,
      serverAccountOperations.readServerAccountUsage.channel,
      serverAccountOperations.listAccountDevices.channel,
      serverAccountOperations.removeAccountDevice.channel,
      serverAccountOperations.listCloudSyncedHomes.channel,
      serverAccountOperations.retryServerAccountDisconnect.channel,
    ]);
    const homes = handlers.get(serverAccountOperations.listCloudSyncedHomes.channel)!;
    await expect(homes(false, {})).rejects.toThrow("Untrusted sender");
    expect(syncedHomes).not.toHaveBeenCalled();
    await expect(homes(true, {})).resolves.toEqual({
      homes: [{ workspaceId: "home-a", name: "Studio", relayUrl: "https://relay.example.test" }],
    });
    const preview = handlers.get(serverAccountOperations.previewServerAccountDeletion.channel)!;
    await expect(preview(false, {})).rejects.toThrow("Untrusted sender");
    await expect(preview(true, { server: "https://other.example.test" })).rejects.toThrow();
    expect(deletion.preview).not.toHaveBeenCalled();
    const remove = handlers.get(serverAccountOperations.deleteServerAccount.channel)!;
    await expect(remove(false, deleteInput)).rejects.toThrow("Untrusted sender");
    await expect(remove(true, { ...deleteInput, password: "" })).rejects.toThrow();
    await expect(remove(true, { ...deleteInput, userId: "someone-else" })).rejects.toThrow();
    expect(deletion.delete).not.toHaveBeenCalled();
    await expect(remove(true, deleteInput)).resolves.toEqual({
      ok: false,
      code: "rate-limited",
      reason: "Wait.",
    });
    expect(deletion.delete).toHaveBeenCalledWith(deleteInput);
    const retry = handlers.get(serverAccountOperations.retryServerAccountDisconnect.channel)!;
    await expect(retry(false, {})).rejects.toThrow("Untrusted sender");
    await expect(retry(true, { userId: "someone-else" })).rejects.toThrow();
    expect(deletion.retryDisconnect).not.toHaveBeenCalled();
    await expect(retry(true, {})).resolves.toBeNull();
    expect(deletion.retryDisconnect).toHaveBeenCalledOnce();
    const usage = handlers.get(serverAccountOperations.readServerAccountUsage.channel)!;
    await expect(usage(false, {})).rejects.toThrow("Untrusted sender");
    await expect(usage(true, { userId: "someone-else" })).rejects.toThrow();
    expect(readUsage).not.toHaveBeenCalled();
    await expect(usage(true, {})).resolves.toEqual({ status: "unavailable" });
    const removeDevice = handlers.get(serverAccountOperations.removeAccountDevice.channel)!;
    const lostPhone = { sessionKey: "server|sam", sessionId: "lost-phone" };
    await expect(removeDevice(false, lostPhone)).rejects.toThrow("Untrusted sender");
    await expect(removeDevice(true, { sessionId: "lost-phone" })).rejects.toThrow();
    await expect(removeDevice(true, { ...lostPhone, sessionId: "../usage" })).rejects.toThrow();
    expect(devices.remove).not.toHaveBeenCalled();
    await expect(removeDevice(true, lostPhone)).resolves.toEqual({ status: "removed" });
    expect(devices.remove).toHaveBeenCalledWith(lostPhone);
  });
});
