import { describe, expect, it, vi } from "vitest";
import { discoverServer } from "./serverDiscovery";

const descriptor = {
  version: 1,
  authUrl: "https://server.test",
  relayUrl: "https://server.test",
  shareUrl: "https://server.test",
};

describe("server discovery", () => {
  it("discovers endpoints without sending credentials or following redirects", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json(descriptor));
    await expect(discoverServer(" https://SERVER.test/ ", fetcher)).resolves.toEqual(descriptor);
    expect(fetcher).toHaveBeenCalledOnce();
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe("https://server.test/.well-known/dohc-server");
    expect(init).toMatchObject({ redirect: "error", credentials: "omit", cache: "no-store" });
    expect(init?.headers).toBeUndefined();
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it.each([
    { ...descriptor, authUrl: "https://other.test" },
    { ...descriptor, relayUrl: "https://user:password@relay.test" },
    { ...descriptor, shareUrl: "https://share.test?secret=yes" },
    { ...descriptor, unknown: true },
  ])("rejects invalid or cross-origin auth descriptions", async (value) => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json(value));
    await expect(discoverServer("https://server.test", fetcher)).rejects.toThrow(
      "connection description",
    );
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("rejects a remote deployment advertising loopback plaintext endpoints", async () => {
    await expect(
      discoverServer("https://server.test", async () =>
        Response.json({ ...descriptor, relayUrl: "http://localhost:1788" }),
      ),
    ).rejects.toThrow("unsupported connection description");
  });

  it("refuses a plain http server on this machine before contacting it", async () => {
    const fetcher = vi.fn<typeof fetch>();
    await expect(discoverServer("http://localhost:1786", fetcher)).rejects.toThrow(
      "Enter the server's https address",
    );
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("reports a missing endpoint separately from network failure", async () => {
    await expect(
      discoverServer("https://server.test", async () => new Response(null, { status: 404 })),
    ).rejects.toThrow("does not provide a dohc server connection");
    await expect(
      discoverServer("https://server.test", async () => {
        throw new Error("TLS");
      }),
    ).rejects.toThrow("could not reach this server");
  });
});
