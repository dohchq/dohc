import { describe, expect, it, vi } from "vitest";
import type { WorkspaceSecretSummary } from "@dohc/workspace-contracts/workspace-secrets";
import { copyLocalWorkspaceSecrets } from "./copyLocalWorkspaceSecrets";
import { SERVER_SESSION_ENDED } from "./relayShareResponses";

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

  it("reports unreadable local secrets as failed rather than skipped", async () => {
    const result = await copyLocalWorkspaceSecrets({
      workspaceId: "ws-1",
      input: {
        expectedServerUrl: "https://sync.example.com",
        names: ["MISSING_KEY"],
      },
      syncPaused: false,
      credentials: { serverUrl: "https://sync.example.com" },
      credentialGeneration: 1,
      currentGeneration: () => 1,
      normalizeServerUrl: (url) => url,
      store: {
        canKeep: () => true,
        list: async () => [summary("MISSING_KEY")],
        readSecretForExecution: async () => null,
      },
      requestRelay: async () => jsonResponse({ secrets: [], limit: 50 }),
      relay: noopRelay(),
      refreshState: async () => ({
        kind: "ready",
        storage: "server",
        secrets: [],
        limit: 50,
      }),
    });

    expect(result.copied).toEqual([]);
    expect(result.skipped).toEqual([]);
    expect(result.failed).toEqual([
      {
        name: "MISSING_KEY",
        error: "Could not read this secret from this computer's keychain.",
      },
    ]);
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

  it("stops immediately when rate-limited after retries and reports remaining secrets cleanly", async () => {
    const names = ["SECRET_1", "SECRET_2", "SECRET_3", "SECRET_4"];
    const uploaded: WorkspaceSecretSummary[] = [];
    let putAttempts = 0;

    const result = await copyLocalWorkspaceSecrets({
      workspaceId: "ws-1",
      input: {
        expectedServerUrl: "https://sync.example.com",
        names,
      },
      syncPaused: false,
      credentials: { serverUrl: "https://sync.example.com" },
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
        if (init.method === "GET") return jsonResponse({ secrets: [], limit: 50 });
        putAttempts += 1;
        if (putAttempts === 1) {
          const name = decodeURIComponent(path.split("/").pop()!);
          uploaded.push(summary(name));
          return jsonResponse({
            ok: true,
            secret: summary(name),
            secrets: [...uploaded],
            limit: 50,
          });
        }
        return jsonResponse(
          { code: "rate_limited", error: "too many workspace secret requests" },
          429,
        );
      },
      relay: noopRelay(),
      sleep: async () => undefined,
      rateLimitMaxRetries: 1,
      refreshState: async () => {
        throw new Error("429 on final GET");
      },
    });

    // 1 success + 2 attempts on SECRET_2 (initial + 1 retry), then stops without sending SECRET_3 or SECRET_4
    expect(putAttempts).toBe(3);
    expect(result.copied).toEqual(["SECRET_1"]);
    expect(result.failed.map((f) => f.name)).toEqual(["SECRET_2", "SECRET_3", "SECRET_4"]);
    expect(result.failed[0]?.error).toContain("rate-limited");
    if (result.state.kind === "ready") {
      expect(result.state.secrets.map((s) => s.name)).toEqual(["SECRET_1"]);
    }
  });

  it("breaks out on an ended session mid-copy while preserving earlier copied secrets", async () => {
    const uploaded: WorkspaceSecretSummary[] = [];
    const endedResponses = new WeakSet<Response>();
    let putCount = 0;

    const result = await copyLocalWorkspaceSecrets({
      workspaceId: "ws-1",
      input: {
        expectedServerUrl: "https://sync.example.com",
        names: ["FIRST", "SECOND", "THIRD"],
      },
      syncPaused: false,
      credentials: { serverUrl: "https://sync.example.com" },
      credentialGeneration: 1,
      currentGeneration: () => 1,
      normalizeServerUrl: (url) => url,
      store: {
        canKeep: () => true,
        list: async () => [summary("FIRST"), summary("SECOND"), summary("THIRD")],
        readSecretForExecution: async (_ws, name) => ({
          summary: summary(name),
          value: `val_${name}`,
        }),
      },
      requestRelay: async (path, init) => {
        if (init.method === "GET") return jsonResponse({ secrets: [], limit: 50 });
        putCount += 1;
        if (putCount === 1) {
          const name = decodeURIComponent(path.split("/").pop()!);
          uploaded.push(summary(name));
          return jsonResponse({
            ok: true,
            secret: summary(name),
            secrets: [...uploaded],
            limit: 50,
          });
        }
        const unauthorized = jsonResponse({ error: "unauthorized" }, 401);
        endedResponses.add(unauthorized);
        return unauthorized;
      },
      relay: {
        endedSession: (res) => endedResponses.has(res),
        throwIfEnded: (res) => {
          if (endedResponses.has(res)) throw new Error(SERVER_SESSION_ENDED);
        },
      },
      refreshState: async () => {
        throw new Error(SERVER_SESSION_ENDED);
      },
    });

    expect(putCount).toBe(2);
    expect(result.copied).toEqual(["FIRST"]);
    expect(result.failed).toEqual([{ name: "SECOND", error: SERVER_SESSION_ENDED }]);
  });
});
