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
const STALE = "Snapshot is out of date; take a fresh snapshot.";
const WAITING = "This page is waiting for the person to sign in.";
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

test("@canvas-browser-automation an agent's keys, clicks and reads stay on a page the person can see", async () => {
  test.setTimeout(240_000);
  const dohc = await listen(
    html(`<title>dohc</title><script>console.error("dohc secret")</script><p>Your dohc files</p>`),
  );
  let releaseSlowOpen = () => {};
  let hoverEntered = () => {};
  let releaseHover = () => {};
  let keyEntered = () => {};
  let releaseKey = () => {};
  const hoverStarted = new Promise<void>((resolve) => {
    hoverEntered = resolve;
  });
  const keyStarted = new Promise<void>((resolve) => {
    keyEntered = resolve;
  });
  const site = await listen((request, response) => {
    const path = new URL(request.url ?? "", "http://localhost").pathname;
    if (path === "/vault" && request.headers.authorization !== basic("ada", "lovelace")) {
      response.writeHead(401, { "www-authenticate": 'Basic realm="Vault"' });
      return response.end("Sign in first");
    }
    if (path === "/slow-open") {
      releaseSlowOpen = () => {
        if (!response.writableEnded) html("<title>Late</title><p>Late</p>")(request, response);
      };
      return;
    }
    if (path === "/hover-hold") {
      hoverEntered();
      releaseHover = () => {
        if (!response.writableEnded) {
          response.writeHead(200, { "content-type": "text/plain" });
          response.end("ok");
        }
      };
      return;
    }
    if (path === "/key-hold") {
      keyEntered();
      releaseKey = () => {
        if (!response.writableEnded) {
          response.writeHead(200, { "content-type": "text/plain" });
          response.end("ok");
        }
      };
      return;
    }
    // Answers after an agent's earlier write would have handed the page back.
    if (path === "/slow-away")
      return void setTimeout(() => {
        response.writeHead(302, { location: `${dohc.base}/files` });
        response.end();
      }, 5_000);
    const pages: Record<string, string> = {
      "/": `<title>Form</title><h1 id="heading" style="padding:24px">Form</h1>
        <form onsubmit="event.preventDefault(); out.textContent = 'Sent ' + who.value">
          <input id="who" aria-label="Name"><button>Send</button></form>
        <p id="out"></p>
        <select id="size" aria-label="Size">
          <option>Small</option><option>Medium</option><option disabled>Large</option></select>
        <button id="count" data-n="0" onclick="this.textContent = 'Count ' + ++this.dataset.n">Count 0</button>
        <button id="gone">Gone soon</button>
        <a id="beside" href="/next" target="_blank" style="display:block;padding:24px">Beside</a>`,
      "/hover": `<title>Hover</title>
        <button id="hover-click" style="padding:24px" onmouseenter="const x = new XMLHttpRequest(); x.open('GET', '/hover-hold', false); x.send();" onclick="this.textContent = 'Clicked'">HoverClick</button>
        <button id="key-hold" style="padding:24px" onkeydown="if (event.key === 'Enter') { const x = new XMLHttpRequest(); x.open('GET', '/key-hold', false); x.send(); }">KeyHold</button>`,
      "/busy-open": "<title>Busy</title><p>Should never load</p>",
      "/next": "<title>Next</title><p>The next page</p>",
      "/refused": "<title>Refused</title><p>Should not load</p>",
      "/framed": `<title>Framed</title><iframe src="${dohc.base}/embed"></iframe>`,
      "/vault": "<title>Vault</title><p>Inside the vault</p>",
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
    const current = page.locator("[data-current-canvas]");
    const canvasId = (await current.getAttribute("data-current-canvas"))!;
    const { drive, ok, guests } = automation(app);
    const agent = { workspaceId: HOME, agentId: "agent-1" };
    const cards = page.locator('[data-cv-kind="browser"]');
    const composer = page
      .locator("[data-current-canvas] [data-canvas-room]")
      .getByTestId("chats-lane-composer");
    const inPage = (script: string) =>
      app.evaluate(
        ({ webContents }, { prefix, script }) =>
          webContents
            .getAllWebContents()
            .find((c) => c.getType() === "webview" && c.getURL().startsWith(prefix))
            ?.executeJavaScript(script),
        { prefix: site.base + "/", script },
      );
    const ref = (snapshot: Snapshot, role: string, name: string) =>
      snapshot.nodes.find((node) => node.role === role && node.name?.startsWith(name))!.ref!;
    const address = cards.first().getByLabel("Web address");
    const visit = async (url: string) => {
      await address.fill(url);
      await address.press("Enter");
      await expect.poll(guests).toContain(url);
    };

    const opened = await ok<Status>("open", { ...agent, canvasId, url: site.base + "/" });
    const page1 = { ...agent, placementId: opened.placementId };
    const owner = async () =>
      (await ok<Status[]>("status", agent)).find((s) => s.placementId === opened.placementId)
        ?.control.owner;

    // The person was writing in the Room. An agent's keys reach the page and never that draft.
    await composer.focus();
    await expect(composer).toBeFocused();
    let snapshot = await ok<Snapshot>("snapshot", page1);
    await ok("act", { ...page1, kind: "type", ref: ref(snapshot, "textbox", "Name"), text: "Ada" });
    await ok("act", { ...page1, kind: "press", key: "Enter" });
    await ok("wait", { ...page1, kind: "text", text: "Sent Ada" });
    expect(
      await composer.evaluate((element) =>
        element instanceof HTMLTextAreaElement ? element.value : element.textContent,
      ),
    ).toBe("");

    // While the site asks the person to sign in, the agent's keys wait for them.
    const asked = await ok<Status>("navigate", { ...page1, url: site.base + "/vault" });
    expect(asked.authPromptPending).toBe(true);
    const prompt = cards.first().getByRole("form", { name: "Sign in to 127.0.0.1" });
    await expect(prompt).toContainText("Vault");
    const typing = { ...page1, kind: "type", ref: ref(snapshot, "textbox", "Name"), text: "x" };
    expect((await drive("act", typing)).error).toBe(WAITING);
    await prompt.getByLabel("Username").press("Escape");
    await expect(prompt).toHaveCount(0);
    await ok("navigate", { ...page1, url: site.base + "/" });

    // A list takes only an option a person could choose.
    snapshot = await ok<Snapshot>("snapshot", page1);
    const size = { ...page1, kind: "select", ref: ref(snapshot, "combobox", "Size") };
    expect((await drive("act", { ...size, values: ["Large"] })).error).toBe(
      "That option is disabled.",
    );
    expect((await drive("act", { ...size, values: ["XL"] })).error).toBe(
      "This list has no such option; take a fresh snapshot.",
    );
    expect(await inPage("size.value")).toBe("Small");
    await ok("act", { ...size, values: ["Medium"] });
    expect(await inPage("size.value")).toBe("Medium");

    // A click that runs out of time while the page is busy never lands afterward.
    const count = { ...page1, kind: "click", ref: ref(snapshot, "button", "Count") };
    await inPage(
      "setTimeout(() => { for (const end = Date.now() + 3000; Date.now() < end; ); }, 0)",
    );
    expect((await drive("act", { ...count, timeoutMs: 1_000 })).error).toMatch(/timeout/iu);
    await ok("act", count);
    expect(await inPage("count.dataset.n")).toBe("1");

    // A ref names one element of one snapshot, so it fails once a later snapshot is taken.
    const gone = ref(snapshot, "button", "Gone soon");
    await inPage("gone.remove()");
    const later = await ok<Snapshot>("snapshot", page1);
    expect(later.nodes.map((node) => node.ref)).not.toContain(gone);
    expect((await drive("act", { ...page1, kind: "click", ref: gone })).error).toBe(STALE);

    // A stale ref rejects without pulling keyboard focus away from the Room composer.
    await composer.focus();
    await expect(composer).toBeFocused();
    expect((await drive("act", { ...page1, kind: "type", ref: gone, text: "nope" })).error).toBe(
      STALE,
    );
    await expect(composer).toBeFocused();
    // Bring the browser card back above the Room card before clicking into the page.
    await cards.first().locator(".cv-grip").focus();

    // A jump within the page finishes at once.
    await ok("navigate", { ...page1, url: site.base + "/#size", timeoutMs: 10_000 });

    // The person's press still counts for 5 s, but not for an agent that takes the page after 4 s.
    await press(page, app, site.base + "/#size", "heading");
    await expect.poll(owner).toBe("human");
    snapshot = await ok<Snapshot>("snapshot", page1);
    await expect.poll(owner, { timeout: 10_000, intervals: [50] }).toBe("none");
    await ok("act", { ...page1, kind: "click", ref: ref(snapshot, "link", "Beside") });
    await ok("wait", { ...page1, kind: "idle" });
    await expect(cards).toHaveCount(1);
    expect(await guests()).toEqual([site.base + "/#size"]);

    // A slow load keeps the page the agent's, so a late redirect still can't reach a dohc server.
    await ok("act", { ...count, ref: ref(snapshot, "button", "Count") });
    expect((await drive("navigate", { ...page1, url: site.base + "/slow-away" })).error).toBe(
      UNAVAILABLE,
    );
    expect(dohc.hits).toEqual([]);

    // A person's visit to a dohc server leaves nothing of it for the agent to read afterward.
    await ok("snapshot", page1);
    await visit(dohc.base + "/files");
    await visit(site.base + "/");
    expect((await ok<Snapshot>("snapshot", page1)).diagnostics.console.join()).not.toContain(
      "dohc",
    );
    // Nor does a dohc server the person's page shows in a frame.
    await visit(site.base + "/framed");
    await expect.poll(() => dohc.hits).toContain("/embed");
    await expect.poll(owner, { timeout: 10_000 }).toBe("none");
    for (const [verb, input] of [
      ["snapshot", page1],
      ["wait", { ...page1, kind: "idle" }],
      ["act", { ...page1, kind: "press", key: "Tab" }],
    ] as const)
      expect((await drive(verb, input)).error, verb).toBe(UNAVAILABLE);
    await visit(site.base + "/");
    expect((await ok<Snapshot>("snapshot", page1)).diagnostics.console.join()).not.toContain(
      "dohc",
    );

    // An agent's page on another canvas comes into view, and stays out of reach once the person leaves.
    const other = await createCanvas(page);
    const otherId = (await current.getAttribute("data-current-canvas"))!;
    await expect.poll(owner, { timeout: 10_000 }).toBe("none");
    await ok("open", { ...page1, canvasId, url: site.base + "/" });
    await expect(current).toHaveAttribute("data-current-canvas", canvasId);
    await page
      .getByRole("navigation", { name: "Open canvases" })
      .getByRole("button", { name: other, exact: true })
      .click();
    await expect(current).toHaveAttribute("data-current-canvas", otherId);
    for (const [verb, input] of [
      ["act", { ...page1, kind: "press", key: "Tab" }],
      ["navigate", { ...page1, url: site.base + "/#size" }],
    ] as const)
      expect((await drive(verb, input)).error, verb).toBe(
        "Switch to this canvas before automating its browser.",
      );
    await ok("snapshot", page1);

    // Switching canvases mid-action aborts the pending click before it reaches the hidden page.
    await ok("open", { ...page1, canvasId, url: site.base + "/hover" });
    const hoverSnap = await ok<Snapshot>("snapshot", page1);
    const pendingClick = drive("act", {
      ...page1,
      kind: "click",
      ref: ref(hoverSnap, "button", "HoverClick"),
    });
    await hoverStarted;
    await page
      .getByRole("navigation", { name: "Open canvases" })
      .getByRole("button", { name: other, exact: true })
      .click();
    await expect(current).toHaveAttribute("data-current-canvas", otherId);
    releaseHover();
    expect((await pendingClick).error).toBe("Switch to this canvas before automating its browser.");
    expect(await inPage("document.getElementById('hover-click').textContent")).toBe("HoverClick");

    // Switching canvases and focusing Room during keydown aborts before dispatching keyup to Room.
    await ok("open", { ...page1, canvasId, url: site.base + "/hover" });
    const keySnap = await ok<Snapshot>("snapshot", page1);
    await page.evaluate(() => {
      const host = window as unknown as { __roomKeyUps: number };
      host.__roomKeyUps = 0;
      document.addEventListener(
        "keyup",
        (event) => {
          const target = event.target as HTMLElement | null;
          if (target?.dataset.testid === "chats-lane-composer") host.__roomKeyUps++;
        },
        true,
      );
    });
    const pendingPress = drive("act", {
      ...page1,
      kind: "press",
      key: "Enter",
      ref: ref(keySnap, "button", "KeyHold"),
    });
    await keyStarted;
    await page
      .getByRole("navigation", { name: "Open canvases" })
      .getByRole("button", { name: other, exact: true })
      .click();
    await expect(current).toHaveAttribute("data-current-canvas", otherId);
    await composer.focus();
    await expect(composer).toBeFocused();
    releaseKey();
    expect((await pendingPress).error).toBe("Switch to this canvas before automating its browser.");
    expect(
      await page.evaluate(() => (window as unknown as { __roomKeyUps: number }).__roomKeyUps),
    ).toBe(0);

    // A rejected existing-page open neither switches canvases nor hijacks a later manual reopen.
    expect(
      (
        await drive("open", {
          ...page1,
          agentId: "agent-2",
          canvasId,
          url: site.base + "/refused",
        })
      ).error,
    ).toBe("Another agent is using this page.");
    await expect(current).toHaveAttribute("data-current-canvas", otherId);
    await ok("open", { ...page1, canvasId, url: site.base + "/next" });
    await ok("close", page1);
    await cards.first().getByTestId("browser-open").click();
    await expect.poll(guests).toContain(site.base + "/");
    expect(site.hits).not.toContain("/refused");

    // A timed-out initial open stops loading so a late response never commits or appears in status.
    expect(
      (
        await drive("open", {
          ...agent,
          canvasId: otherId,
          url: site.base + "/slow-open",
          timeoutMs: 1_500,
        })
      ).error,
    ).toMatch(/timeout/iu);
    releaseSlowOpen();
    await expect(current).toHaveAttribute("data-current-canvas", otherId);
    expect((await ok<Status[]>("status", agent)).map((s) => s.url)).not.toContain(
      site.base + "/slow-open",
    );
    expect(await guests()).not.toContain(site.base + "/slow-open");

    // An open that times out before hostAck never starts a guest once the busy renderer resumes.
    await page.evaluate(() => {
      setTimeout(() => {
        for (const end = Date.now() + 400; Date.now() < end;);
      }, 0);
    });
    expect(
      (
        await drive("open", {
          ...agent,
          canvasId: otherId,
          url: site.base + "/busy-open",
          timeoutMs: 120,
        })
      ).error,
    ).toMatch(/timeout/iu);
    await page.evaluate(() => true);
    expect(site.hits).not.toContain("/busy-open");
    expect((await ok<Status[]>("status", agent)).map((s) => s.url)).not.toContain(
      site.base + "/busy-open",
    );
    expect(await guests()).not.toContain(site.base + "/busy-open");

    // A page that opens on a sign-in shows it to the person and to the agent until they answer.
    const vault = await ok<Status>("open", {
      ...agent,
      canvasId: otherId,
      url: site.base + "/vault",
    });
    expect(vault).toMatchObject({ url: site.base + "/vault", authPromptPending: true });
    expect(await ok<Status[]>("status", agent)).toContainEqual(
      expect.objectContaining({ placementId: vault.placementId, authPromptPending: true }),
    );
    const page2 = { ...agent, placementId: vault.placementId };
    expect((await drive("navigate", { ...page2, url: site.base + "/" })).error).toBe(WAITING);
    const signIn = current.getByRole("form", { name: "Sign in to 127.0.0.1" });
    await signIn.getByLabel("Username").fill("ada");
    await signIn.getByLabel("Password").fill("lovelace");
    await signIn.getByRole("button", { name: "Sign in" }).click();
    await ok("wait", { ...page2, kind: "text", text: "Inside the vault" });
  } finally {
    releaseSlowOpen();
    releaseHover();
    releaseKey();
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
