import { chromium } from "@playwright/test";
import { createServer } from "node:https";
import { createAppLaunchHandler } from "../src/appLaunch";
import { listen, stopServer } from "./harness";
import { testCertificate } from "./testCertificate";

type Handler = (request: Request) => Promise<Response>;

export async function serveAppHttps(
  handle: Handler,
  {
    external = false,
    ignoreDefaultArgs,
  }: { external?: boolean; ignoreDefaultArgs?: string[] } = {},
) {
  const hosts = ["viewer.example.com", "*.example.net"];
  if (external) hosts.push("external.example.org");
  const { tls, spki } = await testCertificate("dohc-app-test", hosts);
  const server = createServer(tls, async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers))
      if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(",") : value);
    const response = await handle(
      new Request(`https://${req.headers.host}${req.url}`, {
        method: req.method,
        headers,
        ...(req.method === "POST" ? { body: Buffer.concat(chunks) } : {}),
      }),
    );
    res.writeHead(response.status, {
      ...Object.fromEntries(response.headers),
      ...(response.headers.has("set-cookie")
        ? { "set-cookie": response.headers.getSetCookie() }
        : {}),
    });
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  const port = await listen(server, "127.0.0.1");
  const rules = hosts.map((host) => `MAP ${host} 127.0.0.1:${port}`).join(",");
  try {
    const browser = await chromium.launch({
      headless: true,
      ignoreDefaultArgs,
      args: [
        `--ignore-certificate-errors-spki-list=${spki}`,
        `--host-resolver-rules=${rules}`,
        "--no-proxy-server",
      ],
    });
    return {
      browser,
      async close() {
        try {
          await browser.close();
        } finally {
          await stopServer(server);
        }
      },
    };
  } catch (error) {
    await stopServer(server);
    throw error;
  }
}

export async function serveApp(publicationId: string, fetchRelay: Handler, external = false) {
  const viewer = "https://viewer.example.com";
  const events: Array<{ path: string; status: number; origin: string | null; cookie: boolean }> =
    [];
  const app = createAppLaunchHandler({
    config: { viewerOrigin: viewer, appDomain: "example.net" },
    relayUrl: "https://relay.example.org",
    resolveMaterial: async (_d, cookie) =>
      cookie?.includes("viewer=session")
        ? {
            ok: true,
            capabilityToken: "private-server-capability",
            profileSecret: "private-profile",
            setCookie: null,
            currentCapability: async () => "private-server-capability",
          }
        : { ok: false, status: 404 },
    fetchRelay,
  });
  const host = await serveAppHttps(
    async (request) => {
      const url = new URL(request.url);
      const path = url.pathname + url.search;
      if (external && url.hostname === "external.example.org")
        return new Response(path === "/page" ? "<title>Outside</title>" : "received", {
          headers: { "access-control-allow-origin": "*", "content-type": "text/html" },
        });
      if (url.origin === viewer && path === "/")
        return new Response(
          `<!doctype html><button id="open">Open app</button><script>document.getElementById('open').onclick=async()=>{const r=await fetch('/api/apps/launch',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({discriminator:'abcdefghijkl',publicationId:'${publicationId}'})});const launch=await r.json();const f=document.createElement('form');f.method='POST';f.action=launch.action;const i=document.createElement('input');i.type='hidden';i.name='handoff';i.value=launch.handoff;f.append(i);document.body.append(f);f.submit();};</script>`,
          {
            headers: {
              "content-type": "text/html",
              "set-cookie": "viewer=session; Secure; HttpOnly; SameSite=Strict; Path=/",
            },
          },
        );
      const response = await app.handle(request);
      events.push({
        path,
        status: response.status,
        origin: request.headers.get("origin"),
        cookie: request.headers.has("cookie"),
      });
      return response;
    },
    { external, ignoreDefaultArgs: ["--disable-features=ThirdPartyStoragePartitioning"] },
  );
  return { ...host, viewer, events };
}
