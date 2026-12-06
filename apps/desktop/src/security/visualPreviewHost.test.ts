import { request } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BLOCK_WEBRTC_SCRIPT } from "./blockWebRtc";
import {
  createVisualPreviewHost,
  denyVisualPermissions,
  VISUAL_PREVIEW_HEADERS,
  VISUAL_PREVIEW_TOKEN_CAP,
  visualFramePage,
} from "./visualPreviewHost";

function get(
  url: string,
  options: { host?: string; method?: string } = {},
): Promise<{ status: number; headers: Record<string, unknown>; body: string }> {
  const { hostname, port, pathname } = new URL(url);
  return new Promise((resolve, reject) => {
    const call = request(
      {
        hostname,
        port,
        path: pathname,
        method: options.method ?? "GET",
        headers: options.host ? { host: options.host } : {},
      },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => (body += chunk));
        response.on("end", () =>
          resolve({ status: response.statusCode ?? 0, headers: response.headers, body }),
        );
      },
    );
    call.on("error", reject);
    call.end();
  });
}

const hosts: ReturnType<typeof createVisualPreviewHost>[] = [];
const newHost = () => {
  const host = createVisualPreviewHost();
  hosts.push(host);
  return host;
};
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.stop()));
});
const page = "<!doctype html><svg><circle r='4'/></svg><script>1</script>";
const opener = { senderId: 7, workspaceId: "ws-a", kind: "file" as const, html: page };

describe("visual preview host", () => {
  it("serves the snapshot on loopback with WebRTC blocked and the sandbox policy", async () => {
    const host = newHost();
    const { url, token } = await host.open(opener);
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v\/[0-9a-f]{64}$/);
    expect(url.endsWith(token)).toBe(true);
    const response = await get(url);
    expect(response.status).toBe(200);
    expect(response.body).toBe(visualFramePage(page));
    for (const [name, value] of Object.entries(VISUAL_PREVIEW_HEADERS))
      expect(response.headers[name]).toBe(value);
    expect(response.headers["content-security-policy"]).toMatch(/^sandbox allow-scripts; /);
    expect(response.headers["content-security-policy"]).toContain("connect-src 'none'");
  });

  it("refuses another Host, other methods, and unknown tokens", async () => {
    const host = newHost();
    const { url } = await host.open(opener);
    const { port } = new URL(url);
    expect((await get(url, { host: `localhost:${port}` })).status).toBe(403);
    expect((await get(url, { host: "127.0.0.1" })).status).toBe(403);
    expect((await get(url, { method: "POST" })).status).toBe(404);
    expect((await get(url.replace(/.$/, (c) => (c === "0" ? "1" : "0")))).status).toBe(404);
    expect((await get(new URL("/v/../", url).href)).status).toBe(404);
  });

  it("names the limit and the actual size when a snapshot is too large", async () => {
    const host = newHost();
    await expect(
      host.open({ ...opener, kind: "inline", html: "x".repeat(512 * 1024 + 1) }),
    ).rejects.toThrow("This preview is 513 KiB. dohc previews up to 512 KiB.");
    await expect(host.open({ ...opener, html: "x".repeat(2 * 1024 * 1024 + 1) })).rejects.toThrow(
      "dohc previews up to 2048 KiB.",
    );
    await expect(host.open({ ...opener, html: "x".repeat(2 * 1024 * 1024) })).resolves.toBeTruthy();
  });

  it("keeps the newest snapshots and drops the oldest past the cap", async () => {
    const host = newHost();
    const first = await host.open(opener);
    const rest = [];
    for (let index = 0; index < VISUAL_PREVIEW_TOKEN_CAP; index += 1)
      rest.push(await host.open(opener));
    expect((await get(first.url)).status).toBe(404);
    expect((await get(rest[0]!.url)).status).toBe(200);
    expect((await get(rest.at(-1)!.url)).status).toBe(200);
  });

  it("closes a token only for its own window and workspace, and revokes a window's tokens", async () => {
    const host = newHost();
    const mine = await host.open(opener);
    const other = await host.open({ ...opener, senderId: 8 });
    host.close(8, "ws-a", mine.token);
    host.close(7, "ws-b", mine.token);
    expect((await get(mine.url)).status).toBe(200);
    host.close(7, "ws-a", mine.token);
    expect((await get(mine.url)).status).toBe(404);

    const again = await host.open(opener);
    host.revokeSender(7);
    expect((await get(again.url)).status).toBe(404);
    expect((await get(other.url)).status).toBe(200);
  });

  it("stops serving when stopped", async () => {
    const host = newHost();
    const { url } = await host.open(opener);
    await host.stop();
    await expect(get(url)).rejects.toThrow();
    expect(host.isVisualUrl(url)).toBe(false);
  });

  describe("served page", () => {
    it.each([
      ["an abrupt comment", "<!--><script>go()</script><!-- -->"],
      ["head attributes", `<!DOCTYPE html><html lang="en"><head data-theme="dark"></head></html>`],
      ["a script end inside a string", `<script>"</script><script>go()</script>"</script>`],
      ["line separators", "<p>\u2028\u2029</p>\n<!-- x -->"],
    ])("blocks WebRTC first, then writes %s back untouched", (_name, html) => {
      const served = visualFramePage(html);
      expect(served.startsWith(`<!doctype html><script>${BLOCK_WEBRTC_SCRIPT}\n`)).toBe(true);
      // Nothing of the snapshot can close the script or open a tag.
      expect(served.match(/</g)).toHaveLength(3);
      expect(served.endsWith("</script>")).toBe(true);
      const written = /document\.write\((".*")\); document\.close/s.exec(served)![1]!;
      expect(JSON.parse(written)).toBe(html);
    });

    it("strips one leading UTF-8 BOM so document.write preserves the doctype and head attributes", () => {
      const doc = `<!DOCTYPE html><html lang="en"><head data-theme="dark"></head></html>`;
      const served = visualFramePage(`\uFEFF${doc}`);
      const written = /document\.write\((".*")\); document\.close/s.exec(served)![1]!;
      expect(JSON.parse(written)).toBe(doc);
    });
  });

  describe("frame navigation", () => {
    it("admits only a registered entry URL into a direct child frame of its own window", async () => {
      const host = newHost();
      const { url } = await host.open(opener);
      const origin = new URL(url).origin;
      const decide = (input: Partial<Parameters<typeof host.frameNavigation>[0]>) =>
        host.frameNavigation({
          senderId: 7,
          url,
          frameUrl: "about:blank",
          parentIsMainFrame: true,
          ...input,
        });
      expect(decide({})).toBe("admit");
      expect(decide({ frameUrl: "" })).toBe("admit");
      expect(decide({ senderId: 8 })).toBe("deny");
      expect(decide({ parentIsMainFrame: false })).toBe("deny");
      expect(decide({ url: `${origin}/v/${"0".repeat(64)}` })).toBe("deny");
      expect(decide({ url: `${origin}/` })).toBe("deny");
      expect(decide({ url: "https://example.com/" })).toBe("not-visual");
      expect(decide({ url: "http://127.0.0.1:1/" })).toBe("not-visual");
    });

    it("denies every navigation a loaded visual frame starts", async () => {
      const host = newHost();
      const { url } = await host.open(opener);
      const second = await host.open(opener);
      for (const target of [
        "https://example.com/",
        "http://127.0.0.1:4173/",
        "http://localhost:5173/",
        second.url,
        url,
        "about:blank",
        "data:text/html,hi",
      ])
        expect(
          host.frameNavigation({
            senderId: 7,
            url: target,
            frameUrl: url,
            parentIsMainFrame: true,
          }),
        ).toBe("deny");
    });
  });

  it("grants permissions to the window's top frame only", async () => {
    const host = newHost();
    const { url } = await host.open(opener);
    const session = { setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn() };
    denyVisualPermissions(session, host);
    const [requestHandler] = session.setPermissionRequestHandler.mock.calls[0]!;
    const [checkHandler] = session.setPermissionCheckHandler.mock.calls[0]!;
    const answered = vi.fn();
    requestHandler(null, "media", answered, { isMainFrame: true, requestingUrl: url });
    requestHandler(null, "media", answered, {
      isMainFrame: true,
      requestingUrl: "file:///app/index.html",
    });
    requestHandler(null, "media", answered, { isMainFrame: false, requestingUrl: "" });
    expect(answered.mock.calls).toEqual([[false], [true], [false]]);
    const check = (details: { isMainFrame: boolean; requestingUrl: string }) =>
      checkHandler(null, "clipboard-read", "", details);
    expect(check({ isMainFrame: true, requestingUrl: url })).toBe(false);
    expect(check({ isMainFrame: false, requestingUrl: "" })).toBe(false);
    expect(check({ isMainFrame: false, requestingUrl: "http://127.0.0.1:4173/" })).toBe(false);
    expect(check({ isMainFrame: true, requestingUrl: "file:///x" })).toBe(true);
  });
});
