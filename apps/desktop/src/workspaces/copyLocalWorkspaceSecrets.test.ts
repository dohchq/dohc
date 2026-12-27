import { describe, expect, it, vi } from "vitest";
import type { WorkspaceSecretSummary } from "@dohc/workspace-contracts/workspace-secrets";
import { copyLocalWorkspaceSecrets } from "./copyLocalWorkspaceSecrets";

function summary(
  name: string,
  overrides: Partial<WorkspaceSecretSummary> = {},
): WorkspaceSecretSummary {
  return {
    name,
    usage: "http-header",
    allowedHosts: ["api.example.com"],
    generation: 1,
    createdAtMs: 1_000,
    updatedAtMs: 1_000,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function noopRelay() {
  return {
    endedSession: () => false,
    throwIfEnded: () => undefined,
  };
}

describe("copyLocalWorkspaceSecrets", () => {
  it("copies only explicitly requested names and never uploads unconfirmed local secrets", async () => {
    const putPaths: string[] = [];
    const serverSecrets: WorkspaceSecretSummary[] = [];

    const result = await copyLocalWorkspaceSecrets({
      workspaceId: "ws-1",
      input: {
        expectedServerUrl: "https://sync.example.com",
        expectedAccountEmail: "owner@example.com",
        names: ["CONFIRMED_KEY"],
      },
      syncPaused: false,
      credentials: { serverUrl: "https://sync.example.com/", email: "owner@example.com" },
      credentialGeneration: 3,
      currentGeneration: () => 3,
      normalizeServerUrl: (url) => url.replace(/\/+$/, "").toLowerCase(),
      store: {
        canKeep: () => true,
        list: async () => [summary("CONFIRMED_KEY"), summary("UNCONFIRMED_KEY")],
        readSecretForExecution: async (_ws, name) => ({
          summary: summary(name),
          value: `val_${name}`,
        }),
      },
      requestRelay: async (path, init) => {
        if (init.method === "GET") return jsonResponse({ secrets: serverSecrets, limit: 50 });
        putPaths.push(path);
        const name = decodeURIComponent(path.split("/").pop()!);
        serverSecrets.push(summary(name));
        return jsonResponse({
          ok: true,
          secret: summary(name),
          secrets: [...serverSecrets],
          limit: 50,
        });
      },
      relay: noopRelay(),
      refreshState: async () => ({
        kind: "ready",
        storage: "server",
        secrets: [...serverSecrets],
        limit: 50,
        serverUrl: "https://sync.example.com",
        accountEmail: "owner@example.com",
        localCopies: true,
        localCopyNames: ["CONFIRMED_KEY", "UNCONFIRMED_KEY"],
      }),
    });

    expect(putPaths).toEqual(["/sync/ws-1/secrets/CONFIRMED_KEY"]);
    expect(result.copied).toEqual(["CONFIRMED_KEY"]);
    expect(result.skipped).toEqual([]);
    expect(result.failed).toEqual([]);
  });

  it("refuses when expectedAccountEmail is set and credentials.email is missing", async () => {
    await expect(
      copyLocalWorkspaceSecrets({
        workspaceId: "ws-1",
        input: {
          expectedServerUrl: "https://sync.example.com",
          expectedAccountEmail: "owner@example.com",
          names: ["API_KEY"],
        },
        syncPaused: false,
        credentials: { serverUrl: "https://sync.example.com" },
        credentialGeneration: 1,
        currentGeneration: () => 1,
        normalizeServerUrl: (url) => url,
        store: {
          canKeep: () => true,
          list: async () => [summary("API_KEY")],
          readSecretForExecution: async () => null,
        },
        requestRelay: async () => jsonResponse({ secrets: [], limit: 50 }),
        relay: noopRelay(),
        refreshState: async () => ({ kind: "none" }),
      }),
    ).rejects.toThrow("signed-in account changed");
  });

  it("stops before uploading if the account generation changes during local keychain read", async () => {
    let generation = 5;
    const putSpy = vi.fn();

    const result = await copyLocalWorkspaceSecrets({
      workspaceId: "ws-1",
      input: {
        expectedServerUrl: "https://sync.example.com",
        names: ["API_KEY"],
      },
      syncPaused: false,
      credentials: { serverUrl: "https://sync.example.com" },
      credentialGeneration: 5,
      currentGeneration: () => generation,
      normalizeServerUrl: (url) => url,
      store: {
        canKeep: () => true,
        list: async () => [summary("API_KEY")],
        readSecretForExecution: async () => {
          generation = 6;
          return { summary: summary("API_KEY"), value: "sk_secret" };
        },
      },
      requestRelay: async (_path, init) => {
        if (init.method === "GET") return jsonResponse({ secrets: [], limit: 50 });
        putSpy();
        return jsonResponse({ ok: true, secrets: [], limit: 50 });
      },
      relay: noopRelay(),
      refreshState: async () => ({ kind: "ready", storage: "server", secrets: [], limit: 50 }),
    });

    expect(putSpy).not.toHaveBeenCalled();
    expect(result.copied).toEqual([]);
    expect(result.failed).toEqual([
      { name: "API_KEY", error: "Your account changed while copying secrets." },
    ]);
  });

  it("stops without retrying if the account changes during backoff", async () => {
    const names = ["EXISTING", "COPIED", "LIMITED", "LATER"];
    const serverUrl = "https://sync.example.com";
    const calls: string[] = [];
    let generation = 1;
    const result = await copyLocalWorkspaceSecrets({
      workspaceId: "ws-1",
      input: { expectedServerUrl: serverUrl, names },
      syncPaused: false,
      credentials: { serverUrl },
      credentialGeneration: generation,
      currentGeneration: () => generation,
      normalizeServerUrl: (url) => url,
      store: {
        canKeep: () => true,
        list: async () => names.map((name) => summary(name)),
        readSecretForExecution: async (_ws, name) => {
          calls.push(`read ${name}`);
          return { summary: summary(name), value: "fixture" };
        },
      },
      requestRelay: async (path, init) => {
        if (init.method === "GET") return jsonResponse({ secrets: [summary("EXISTING")] });
        calls.push(`${init.method} ${path}`);
        return path.endsWith("/LIMITED") ? jsonResponse({}, 429) : jsonResponse({ ok: true });
      },
      relay: noopRelay(),
      sleep: async (ms) => {
        calls.push(`sleep ${ms}`);
        generation++;
      },
      onComplete: () => calls.push("complete"),
      refreshState: async () => {
        calls.push("refresh");
        return { kind: "none" };
      },
    });

    expect(calls).toEqual([
      "read COPIED",
      "PUT /sync/ws-1/secrets/COPIED",
      "read LIMITED",
      "PUT /sync/ws-1/secrets/LIMITED",
      "sleep 2100",
      "complete",
      "refresh",
    ]);
    expect(result).toEqual({
      copied: ["COPIED"],
      skipped: ["EXISTING"],
      failed: [{ name: "LIMITED", error: "Your account changed while copying secrets." }],
      state: { kind: "none" },
    });
  });

  it("retries 429 with backoff on bulk copy and preserves partial results if final refresh fails", async () => {
    const names = Array.from({ length: 25 }, (_, i) => `SECRET_${String(i + 1).padStart(2, "0")}`);
    const uploaded: WorkspaceSecretSummary[] = [];
    let tokens = 19; // initial GET consumes 1 -> 18 left before refill
    const sleepCalls: number[] = [];

    const result = await copyLocalWorkspaceSecrets({
      workspaceId: "ws-1",
      input: {
        expectedServerUrl: "https://sync.example.com",
        names,
      },
      syncPaused: true,
      credentials: { serverUrl: "https://sync.example.com", email: "owner@example.com" },
      credentialGeneration: 1,
      currentGeneration: () => 1,
      normalizeServerUrl: (url) => url,
      store: {
        canKeep: () => true,
        list: async () => names.map((name) => summary(name)),
        readSecretForExecution: async (_ws, name) => ({
          summary: summary(name),
          value: `val_${name}`,
        }),
      },
      requestRelay: async (path, init) => {
        if (tokens <= 0) {
          return jsonResponse(
            { code: "rate_limited", error: "too many workspace secret requests" },
            429,
            {
              "retry-after": "2",
            },
          );
        }
        tokens -= 1;
        if (init.method === "GET") return jsonResponse({ secrets: [], limit: 50 });
        const name = decodeURIComponent(path.split("/").pop()!);
        uploaded.push(summary(name));
        return jsonResponse({ ok: true, secret: summary(name), secrets: [...uploaded], limit: 50 });
      },
      relay: noopRelay(),
      sleep: async (ms) => {
        sleepCalls.push(ms);
        tokens += 1;
      },
      refreshState: async () => {
        throw new Error("429 on final GET");
      },
    });

    expect(sleepCalls.length).toBe(7);
    expect(sleepCalls.every((ms) => ms === 2000)).toBe(true);
    expect(result.copied).toEqual(names);
    expect(result.failed).toEqual([]);
    expect(result.state).toMatchObject({
      kind: "ready",
      storage: "server",
      limit: 50,
      syncPaused: true,
      serverUrl: "https://sync.example.com",
      accountEmail: "owner@example.com",
      localCopies: true,
      localCopyNames: names,
    });
    if (result.state.kind === "ready") {
      expect(result.state.secrets).toHaveLength(25);
    }
  });
});
