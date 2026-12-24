import { expect, test, type Page } from "@playwright/test";
import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import {
  cameraStill,
  cleanupDesktopWorkspace,
  createCanvas,
  createSiblingWorkspaceDir,
  createTempWorkspace,
  seedWorkspaceManifest,
  seedWorkspaceRegistry,
  waitForWorkspaceReady,
} from "./helpers/workspace";

const HOME = "browser-automation-home";
const SYNCED = "browser-automation-synced";
const UNAVAILABLE = "This web address is not available for browser automation.";
const NOT_OPEN = "No matching canvas browser is open.";
const basic = (user: string, password: string) =>
  `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;

async function listen(handler: RequestListener) {
  const hits: string[] = [];
  const server = createServer((request, response) => {
    hits.push(request.url ?? "");
    handler(request, response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { hits, server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const html =
  (body: string): RequestListener =>
  (_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end("<!doctype html>" + body);
  };

type Snapshot = {
  untrusted: true;
  nodes: { ref?: string; role: string; name?: string; value?: string }[];
  screenshot?: { mimeType: string; data: string };
  control: { owner: string; ownedByCaller: boolean; generation: number };
  diagnostics: { console: string[]; network: string[] };
};
type Status = {
  placementId: string;
  canvasId: string;
  url: string;
  authPromptPending: boolean;
  control: Snapshot["control"];
};

test("@canvas-browser-automation an agent drives a canvas browser the person can see, never a dohc server", async () => {
  test.setTimeout(240_000);
  // Stands for a dohc server this person syncs a workspace with.
  const dohc = await listen(html("<title>dohc</title><p>Your dohc files</p>"));
  const site = await listen((request, response) => {
    const path = new URL(request.url ?? "", "http://localhost").pathname;
    const vault = {
      "/private": ["Back office", basic("ada", "lovelace")],
      "/vault": ["Vault", ""],
    };
    const guarded = vault[path as keyof typeof vault];
    if (path === "/away") {
      response.writeHead(302, { location: `${dohc.base}/files` });
      return response.end();
    }
    if (guarded && request.headers.authorization !== guarded[1]) {
      response.writeHead(401, { "www-authenticate": `Basic realm="${guarded[0]}"` });
      return response.end("Sign in first");
    }
    const pages: Record<string, string> = {
      "/": `<title>Shop</title><h1 id="heading" style="padding:24px">Shop</h1>
        <button onclick="document.getElementById('out').textContent = 'Thanks for buying'">Buy</button>
        <p id="out"></p>
        <label>Secret <input type="password" value="hunter2"></label>
        <a id="beside" href="/next" target="_blank" style="display:block;padding:24px">Beside</a>`,
      "/next": "<title>Next</title><p>The next page</p>",
      "/private": "<title>Back office</title><p>Welcome, Ada</p>",
    };
    html(pages[path] ?? "<title>Missing</title>")(request, response);
  });
  const workspace = await createTempWorkspace();
  const synced = await createSiblingWorkspaceDir(workspace, "synced");
  let desktop: LaunchedDesktopApp | null = null;
  try {
    await seedWorkspaceManifest(workspace, HOME);
    await seedWorkspaceManifest(synced, SYNCED);
    await seedWorkspaceRegistry(workspace, [
      { workspaceId: HOME, rootPath: workspace.rootPath },
      {
        workspaceId: SYNCED,
        rootPath: synced.rootPath,
        remote: { serverUrl: dohc.base, ownerUserId: "someone" },
      },
    ]);
    desktop = await launchDesktopApp({ workspace });
    const { app, page } = desktop;
    await waitForWorkspaceReady(page);
    await createCanvas(page);
    const canvasId = (await page
      .locator("[data-current-canvas]")
      .getAttribute("data-current-canvas"))!;

    const { drive, ok, guests } = automation(app);
    const agent = { workspaceId: HOME, agentId: "agent-1" };
    const cards = page.locator('[data-cv-kind="browser"]');

    expect(await ok("status", agent)).toEqual([]);

    // Open places a browser on the canvas the person is looking at.
    const opened = await ok<Status>("open", { ...agent, canvasId, url: site.base + "/" });
    expect(opened).toMatchObject({
      canvasId,
      url: site.base + "/",
      authPromptPending: false,
      control: { owner: "agent", ownedByCaller: true },
    });
    const card = cards.first();
    await expect(cards).toHaveCount(1);
    await expect(card.getByLabel("Web address")).toHaveValue(site.base + "/");
    await expect(card.getByText("Agent in control")).toBeVisible();
    const page1 = { ...agent, placementId: opened.placementId };
    const owner = async () =>
      (await ok<Status[]>("status", agent)).find((s) => s.placementId === opened.placementId)
        ?.control.owner;
    const files = () => dohc.hits.filter((hit) => hit === "/files");
    expect(await ok<Status[]>("status", agent)).toEqual([
      expect.objectContaining({ placementId: opened.placementId, url: site.base + "/" }),
    ]);

    // Snapshot names what an agent can act on, never a password, and marks it all untrusted.
    const snapshot = await ok<Snapshot>("snapshot", { ...page1, screenshot: true });
    expect(snapshot.untrusted).toBe(true);
    expect(snapshot.screenshot?.mimeType).toBe("image/jpeg");
    expect(JSON.stringify(snapshot)).not.toContain("hunter2");
    const ref = (role: string, name: string) =>
      snapshot.nodes.find((node) => node.role === role && node.name === name)!.ref!;
    const generation = snapshot.control.generation;

    await ok("act", { ...page1, kind: "click", ref: ref("button", "Buy") });
    expect(
      (await drive("act", { ...page1, agentId: "agent-2", kind: "press", key: "Tab" })).error,
    ).toBe("Another agent is using this page.");
    await ok("wait", { ...page1, kind: "text", text: "Thanks for buying" });
    // An agent's click is no one's press: the link it clicks opens nothing beside the page.
    await ok("act", { ...page1, kind: "click", ref: ref("link", "Beside") });
    expect((await ok<Status[]>("status", agent))[0]!.control).toEqual({
      owner: "agent",
      ownedByCaller: true,
      generation,
    });
    await ok("wait", { ...page1, kind: "idle" });
    expect(await guests()).toEqual([site.base + "/"]);
    await expect(cards).toHaveCount(1);

    // A dohc server is out of reach, typed or by redirect, and the redirect never reaches it.
    expect((await drive("open", { ...agent, canvasId, url: dohc.base + "/files" })).error).toBe(
      UNAVAILABLE,
    );
    expect((await drive("navigate", { ...page1, url: dohc.base + "/files" })).error).toBe(
      UNAVAILABLE,
    );
    expect((await drive("navigate", { ...page1, url: site.base + "/away" })).error).toBe(
      UNAVAILABLE,
    );
    await expect(card.getByLabel("Web address")).toHaveValue(site.base + "/");
    expect((await drive("open", { ...agent, canvasId, url: site.base + "/away" })).error).toBe(
      UNAVAILABLE,
    );
    expect(files()).toEqual([]);
    expect(site.hits.filter((hit) => hit === "/away")).toHaveLength(2);
    // The page placed for that open stays on the canvas, turned away before its first redirect.
    await expect(cards).toHaveCount(2);

    // The person takes the page to that server themselves. To an agent it is no page at all.
    await card.getByLabel("Web address").fill(dohc.base + "/files");
    await card.getByLabel("Web address").press("Enter");
    await expect.poll(files).toEqual(["/files"]);
    await expect.poll(guests).toContain(dohc.base + "/files");
    await expect(card.getByText("Agent in control")).toHaveCount(0);
    expect(
      (await ok<Status[]>("status", agent)).filter((s) => s.placementId === opened.placementId),
    ).toEqual([]);
    for (const [verb, input] of [
      ["snapshot", page1],
      ["act", { ...page1, kind: "press", key: "Tab" }],
      ["wait", { ...page1, kind: "load" }],
      ["navigate", { ...page1, url: site.base + "/" }],
      ["open", { ...page1, canvasId, url: site.base + "/" }],
      ["close", page1],
    ] as const)
      expect((await drive(verb, input)).error, verb).toBe(NOT_OPEN);
    expect(files()).toEqual(["/files"]);

    // The person brings the page back to the site, and leaves it alone for a moment.
    await card.getByLabel("Web address").fill(site.base + "/");
    await card.getByLabel("Web address").press("Enter");
    await expect.poll(guests).toContain(site.base + "/");
    await expect.poll(owner, { timeout: 10_000 }).toBe("none");

    // A site's sign-in is the person's to answer. The agent sees only that it is waiting.
    const asked = await ok<Status>("navigate", { ...page1, url: site.base + "/private" });
    expect(asked.authPromptPending).toBe(true);
    const prompt = card.getByRole("form", { name: "Sign in to 127.0.0.1" });
    await expect(prompt).toContainText("Back office");
    await prompt.getByLabel("Username").fill("ada");
    await prompt.getByLabel("Password").fill("lovelace");
    await prompt.getByRole("button", { name: "Sign in" }).click();
    await expect(prompt).toHaveCount(0);
    await ok("wait", { ...page1, kind: "text", text: "Welcome, Ada" });

    // A person's press takes the page back: an agent may read but not act until they stop.
    await ok("navigate", { ...page1, url: site.base + "/" });
    const fresh = await ok<Snapshot>("snapshot", page1);
    const buy = { ...page1, kind: "click", ref: fresh.nodes.find((n) => n.name === "Buy")!.ref };
    await ok("act", buy);
    await press(page, app, site.base + "/", "beside");
    await expect.poll(owner).toBe("human");
    expect((await drive("act", buy)).error).toBe(
      "A person is using this page. Try again once they stop.",
    );
    await ok("snapshot", page1);
    await ok("wait", { ...page1, kind: "load" });
    // The person's press, unlike the agent's, opens the link beside the page.
    await expect(cards).toHaveCount(3);

    // Closing the page while a site waits for a sign-in cancels it, and the card stays on the canvas.
    await expect.poll(owner, { timeout: 10_000 }).toBe("none");
    expect(
      (await ok<Status>("navigate", { ...page1, url: site.base + "/vault" })).authPromptPending,
    ).toBe(true);
    await expect(card.getByRole("form", { name: "Sign in to 127.0.0.1" })).toContainText("Vault");
    expect(await ok("close", page1)).toEqual({ placementId: opened.placementId, closed: true });
    await expect(card.getByRole("form")).toHaveCount(0);
    await expect(card.getByTestId("browser-open")).toBeVisible();
    await expect(cards).toHaveCount(3);
    expect((await ok<Status[]>("status", agent)).map((s) => s.placementId)).not.toContain(
      opened.placementId,
    );
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
    site.server.close();
    dohc.server.close();
  }
});

// The driver main registers for test builds, called as an agent's tool call would be.
function automation(app: LaunchedDesktopApp["app"]) {
  const drive = <T>(verb: string, input: Record<string, unknown>) =>
    app.evaluate(
      async (_electron, { verb, input }) => {
        const driver = (
          globalThis as unknown as {
            dohcBrowserAutomation: Record<string, (input: unknown) => Promise<unknown>>;
          }
        ).dohcBrowserAutomation;
        try {
          return { ok: await driver[verb]!(input) };
        } catch (error) {
          return { error: error instanceof Error ? error.message : String(error) };
        }
      },
      { verb, input },
    ) as Promise<{ ok?: T; error?: string }>;
  const ok = async <T>(verb: string, input: Record<string, unknown>) => {
    const result = await drive<T>(verb, input);
    expect(result.error, `${verb} failed`).toBeUndefined();
    return result.ok!;
  };
  const guests = () =>
    app.evaluate(({ webContents }) =>
      webContents
        .getAllWebContents()
        .filter((contents) => contents.getType() === "webview")
        .map((contents) => contents.getURL()),
    );
  return { drive, ok, guests };
}

// A real click into the page, as the person makes it.
async function press(page: Page, app: LaunchedDesktopApp["app"], url: string, id: string) {
  await cameraStill(page);
  const view = await page
    .locator('[data-cv-kind="browser"]')
    .first()
    .getByTestId("browser-view-webview")
    .boundingBox();
  const at = (await app.evaluate(
    ({ webContents }, { url, id }) =>
      webContents
        .getAllWebContents()
        .find((contents) => contents.getType() === "webview" && contents.getURL() === url)
        ?.executeJavaScript(
          `(() => { const el = document.getElementById(${JSON.stringify(id)});
            el.scrollIntoView({ block: "nearest" });
            const r = el.getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2, width: innerWidth }; })()`,
        ),
    { url, id },
  )) as { x: number; y: number; width: number };
  const scale = view!.width / at.width;
  await page.mouse.click(view!.x + at.x * scale, view!.y + at.y * scale);
}
