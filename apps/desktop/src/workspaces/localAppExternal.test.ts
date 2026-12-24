import { parseAppExternalDeclaration } from "@dohc/security-contract/app-external";
import { type DeclaredHttpsTransport, type SafeOutboundRequest } from "@dohc/service-http";
import { describe, expect, it, vi } from "vitest";
import { createLocalAppExternal } from "./localAppExternal";
import type { LocalWorkspaceSecretStore } from "./localWorkspaceSecretStore";

const KEY = "phx_live_secret";
const [operation] = parseAppExternalDeclaration({
  insights: {
    method: "GET",
    url: "https://us.posthog.com/api/projects/{{project}}/insights/",
    params: { project: { type: "integer", min: 1, max: 999 } },
    secret: { name: "POSTHOG_KEY", header: "Authorization", prefix: "Bearer " },
  },
});

function secrets(usage: "http-header" | "http-url" = "http-header") {
  const read = vi.fn(async () => ({
    summary: {
      name: "POSTHOG_KEY",
      usage,
      allowedHosts: ["us.posthog.com"],
      generation: 1,
      createdAtMs: 0,
      updatedAtMs: 0,
    },
    value: KEY,
  }));
  return {
    store: {
      canKeep: () => true,
      readSecretForExecution: read,
    } as unknown as LocalWorkspaceSecretStore,
    read,
  };
}

function transport() {
  const sent: SafeOutboundRequest[] = [];
  const value: DeclaredHttpsTransport = {
    resolve: async (url) => ({
      href: url,
      url: new URL(url),
      canonicalHost: "us.posthog.com",
      address: "1.1.1.1",
      family: 4,
    }),
    read: async (request) => {
      sent.push(request);
      return {
        status: 200,
        contentType: "application/json",
        contentEncoding: null,
        body: Buffer.from('{"results":[1]}'),
      };
    },
  };
  return { value, sent };
}

const call = (
  options: Partial<Parameters<typeof createLocalAppExternal>[0]>,
  input: unknown = { project: 7 },
) =>
  createLocalAppExternal({
    workspaceId: "ws",
    secrets: secrets().store,
    unavailable: () => null,
    transport: transport().value,
    ...options,
  }).call(operation!, input, new AbortController().signal, () => {});

describe("local app outside calls", () => {
  it("sends the declared request with the secret in its header", async () => {
    const t = transport();
    const s = secrets();
    await expect(call({ transport: t.value, secrets: s.store })).resolves.toEqual({
      status: 200,
      data: { results: [1] },
    });
    expect(s.read).toHaveBeenCalledWith("ws", "POSTHOG_KEY");
    expect(t.sent[0]!.destination.href).toBe("https://us.posthog.com/api/projects/7/insights/");
    expect(t.sent[0]!.headers.Authorization).toBe(`Bearer ${KEY}`);
  });

  it("refuses before sending when the secret can't be used", async () => {
    const t = transport();
    await expect(
      call({ secrets: secrets("http-url").store, transport: t.value }),
    ).rejects.toMatchObject({
      name: "AppBackendRuntimeError",
      message: expect.stringContaining("is a webhook address"),
    });
    expect(t.sent).toHaveLength(0);
  });

  it("refuses before sending when the approval ends while the secret is read", async () => {
    const t = transport();
    const run = createLocalAppExternal({
      workspaceId: "ws",
      secrets: secrets().store,
      unavailable: () => null,
      transport: t.value,
    });
    const ended = () => {
      throw new Error("This app's approval changed.");
    };
    await expect(
      run.call(operation!, { project: 7 }, new AbortController().signal, ended),
    ).rejects.toThrow("approval changed");
    expect(t.sent).toHaveLength(0);
  });
});
