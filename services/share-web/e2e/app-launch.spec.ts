import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { serveApp } from "./appHttps";

async function serveBundle(bundle: string) {
  const publicationId = "a".repeat(64);
  let active = true;
  const bytes = Buffer.from(bundle);
  const file = {
    path: "bundle.js",
    sha256: createHash("sha256").update(bytes).digest("hex"),
    byteLength: bytes.length,
    contentType: "text/javascript; charset=utf-8",
  };
  const host = await serveApp(
    publicationId,
    async (request) => {
      if (!active) return new Response(null, { status: 404 });
      return new URL(request.url).pathname.includes("/blobs/")
        ? new Response(bytes, { headers: { "content-type": file.contentType } })
        : Response.json({ publicationId, authorityRevision: 1, files: [file] });
    },
    true,
  );
  return {
    ...host,
    end: () => {
      active = false;
    },
  };
}

test("real HTTPS top-level handoff keeps app authority outside its opaque child", async () => {
  const { viewer, events, browser, close, end } = await serveBundle(
    `document.getElementById('root').textContent='App loaded';document.body.insertAdjacentHTML('beforeend','<a id="out" href="https://external.example.org/page">Outside</a><button id="own">Own window</button>');document.getElementById('own').addEventListener('click',()=>{window.ownOpen=window.open('https://external.example.org/page')});fetch('https://external.example.org/allowed',{method:'POST',body:'permitted'}).then(r=>r.text()).then(t=>document.body.dataset.external=t);`,
  );
  try {
    const context = await browser.newContext(),
      page = await context.newPage();
    await page.goto(viewer);
    await page.getByRole("button", { name: "Open app" }).click();
    await expect(page).toHaveURL(/^https:\/\/[a-f0-9]{48}\.example\.net\/bootstrap$/);
    const child = page.frameLocator("iframe");
    await expect(child.locator("#root")).toHaveText("App loaded");
    await expect(child.locator("body")).toHaveAttribute("data-external", "received");
    expect(await page.evaluate(() => document.cookie)).toBe("");
    const frame = page.frames().find((f) => f.url() === "about:srcdoc")!;
    const checks = await frame.evaluate(async (origin) => {
      const blocked: Record<string, boolean> = {};
      for (const [name, fn] of Object.entries({
        parent: () => parent.document,
        cookie: () => document.cookie,
        storage: () => localStorage.length,
      })) {
        try {
          fn();
          blocked[name] = false;
        } catch {
          blocked[name] = true;
        }
      }
      try {
        await fetch(origin + "/document", { method: "POST", credentials: "include" });
      } catch {}
      return blocked;
    }, new URL(page.url()).origin);
    expect(checks).toEqual({ parent: true, cookie: true, storage: true });
    await expect
      .poll(() =>
        events.some((e) => e.path === "/document" && e.origin === "null" && e.status === 404),
      )
      .toBe(true);
    expect(events.some((e) => e.path === "/document" && e.status === 200 && e.cookie)).toBe(true);
    const [opened] = await Promise.all([
      context.waitForEvent("page"),
      child.locator("#out").click(),
    ]);
    await expect(opened).toHaveURL("https://external.example.org/page");
    await expect(opened).toHaveTitle("Outside");
    expect(await opened.evaluate(() => window.opener === null)).toBe(true);
    await opened.close();
    // The launch page's COOP cuts the opener even when the app's own code asks to keep it.
    const [own] = await Promise.all([context.waitForEvent("page"), child.locator("#own").click()]);
    await expect(own).toHaveURL("https://external.example.org/page");
    expect(await own.evaluate(() => window.opener === null)).toBe(true);
    expect(
      await frame.evaluate(() => (window as Window & { ownOpen?: Window | null }).ownOpen === null),
    ).toBe(true);
    await own.close();
    await expect(child.locator("#root")).toHaveText("App loaded");
    await page.reload();
    await expect(page.frameLocator("iframe").locator("#root")).toHaveText("App loaded");
    expect(events.filter((e) => e.path === "/bootstrap" && e.status === 200)).toHaveLength(2);
    // Only the app's own frame can report that it stopped working, so the session below still ends normally.
    await page.evaluate(() => postMessage({ kind: "dohc-app-error", message: "not the app" }, "*"));
    end();
    await expect(page.getByRole("status")).toHaveText(
      "This app session ended. Reopen the share link.",
      { timeout: 20000 },
    );
    await expect(page.locator("iframe")).toHaveCount(0);
  } finally {
    await close();
  }
});

test("an app whose error leaves it blank says it stopped working, without the error", async () => {
  const { viewer, browser, close } = await serveBundle(
    `throw new Error("Orders failed to load with key sk-private-detail");`,
  );
  try {
    const page = await (await browser.newContext()).newPage();
    await page.goto(viewer);
    await page.getByRole("button", { name: "Open app" }).click();
    await expect(page.getByRole("status")).toHaveText(
      "This app stopped working. Tell the person who shared it with you.",
    );
    await expect(page.locator("iframe")).toHaveCount(0);
    expect(await page.content()).not.toContain("sk-private-detail");
  } finally {
    await close();
  }
});
