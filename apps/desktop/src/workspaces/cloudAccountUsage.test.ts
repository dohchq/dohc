import { describe, expect, it, vi } from "vitest";
import { readCloudAccountUsage, type CloudAccountUsageSession } from "./cloudAccountUsage";

const USAGE = {
  planName: "Studio",
  storageBytes: 1_288_490_189,
  storageLimitBytes: 5_368_709_120,
  workspaces: 2,
  workspaceLimit: 3,
  publications: 1,
  publicationLimit: 3,
  billingUrl: "https://billing.example.test/manage",
};

function session(answer: () => Response): CloudAccountUsageSession & { requests: Request[] } {
  const requests: Request[] = [];
  return {
    requests,
    relay: {
      baseUrl: "https://relay.test/",
      token: "token-1",
      fetch: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        requests.push(new Request(input, init));
        return answer();
      }),
    },
    unauthorized: vi.fn(async () => undefined),
  };
}

describe("reading the account's usage", () => {
  it("reads usage with the session's bearer and drops the envelope", async () => {
    const current = session(() => Response.json({ ok: true, ...USAGE }));
    await expect(readCloudAccountUsage(async () => current)).resolves.toEqual({
      status: "available",
      usage: USAGE,
    });
    expect(current.requests.map((request) => request.url)).toEqual([
      "https://relay.test/sync/account/usage",
    ]);
    expect(current.requests[0]!.headers.get("authorization")).toBe("Bearer token-1");
  });

  it("is signed out without a session, and asks nothing", async () => {
    await expect(readCloudAccountUsage(async () => null)).resolves.toEqual({
      status: "signed-out",
    });
  });

  it("is unavailable when the server has no usage route or answers something else", async () => {
    for (const answer of [
      () => Response.json({ ok: false, error: "not found" }, { status: 404 }),
      () => Response.json({ ok: true, storageBytes: "lots" }),
      () => new Response("down", { status: 503 }),
    ]) {
      const current = session(answer);
      await expect(readCloudAccountUsage(async () => current)).resolves.toEqual({
        status: "unavailable",
      });
      expect(current.unauthorized).not.toHaveBeenCalled();
    }
  });

  it("ends a session the server no longer accepts", async () => {
    const current = session(() => new Response(null, { status: 401 }));
    await expect(readCloudAccountUsage(async () => current)).resolves.toEqual({
      status: "signed-out",
    });
    expect(current.unauthorized).toHaveBeenCalledTimes(1);
  });
});
