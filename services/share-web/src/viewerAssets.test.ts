import { precompressStaticAsset } from "@dohc/service-http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import { createShareWebApplication } from "./server";

vi.mock("@dohc/service-http", { spy: true });

it("shares a cold asset load, retries failures and negotiates each response independently", async () => {
  const root = await mkdtemp(join(tmpdir(), "viewer-assets-"));
  try {
    const host = "share.test";
    const app = createShareWebApplication({
      relayUrl: "https://relay.test",
      publicRelayUrl: "https://relay.test",
      publicHosts: new Set([host]),
      viewerAssetsDir: root,
    });
    const get = (encoding: string, etag?: string) =>
      app.handle(
        new Request("https://share.test/s/assets/test.js", {
          headers: {
            host,
            "accept-encoding": encoding,
            ...(etag ? { "if-none-match": etag } : {}),
          },
        }),
      );
    const raw = "const value = 42;\n".repeat(500);
    await mkdir(join(root, "assets"));
    await writeFile(join(root, "assets/test.js"), raw);
    vi.mocked(precompressStaticAsset).mockRejectedValueOnce(new Error("unavailable"));
    const failed = await Promise.all([get("gzip"), get("identity")]);
    expect(failed.map((r) => r.status)).toEqual([404, 404]);
    const [plain, encoded] = await Promise.all([get("identity"), get("gzip")]);
    expect(await plain.text()).toBe(raw);
    expect(encoded.headers.get("content-encoding")).toBe("gzip");
    expect(gunzipSync(await encoded.arrayBuffer()).toString()).toBe(raw);
    expect(encoded.headers.get("etag")).toBe("W/" + plain.headers.get("etag"));
    expect((await get("gzip", plain.headers.get("etag")!)).status).toBe(304);
    expect(precompressStaticAsset).toHaveBeenCalledTimes(2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
