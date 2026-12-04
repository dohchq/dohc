import { expect, test, type Page } from "@playwright/test";
import { openEditLinkOnServer } from "./helpers/editLinkServer";
import { relayJson } from "./helpers/relayPeer";
import { sharedDatasetViewerOrigin } from "./helpers/sharedDatasetBrowser";

const FIRST = "first.md";
const SECOND = "second.md";
const edit = (page: Page) => page.getByRole("button", { name: "Edit file", exact: true });
const done = (page: Page) => page.getByRole("button", { name: "Done", exact: true });
const editor = (page: Page) => page.getByRole("textbox", { name: "Shared file editor" });
const select = (page: Page, path: string) =>
  page.getByRole("treeitem", { name: path, exact: true }).click();

async function holdEditorChunk(page: Page) {
  const requested = Promise.withResolvers<string>();
  const release = Promise.withResolvers<"serve" | "fail">();
  const finished = Promise.withResolvers<void>();
  await page.route("**/assets/LinkDocumentEditor-*.js", async (route) => {
    requested.resolve(route.request().url());
    if ((await release.promise) === "serve") await route.continue();
    else await route.abort();
    finished.resolve();
  });
  return {
    requested: requested.promise,
    finish: async (outcome: "serve" | "fail" = "serve") => {
      release.resolve(outcome);
      await finished.promise;
    },
  };
}

test("loads the shared Markdown editor on Edit and discards a superseded open", async () => {
  test.setTimeout(300_000);
  const workspaceId = "edit-link-editor-load";
  const owner = "edit-link-editor-load-owner";
  const server = await openEditLinkOnServer({
    workspaceId,
    owner,
    path: FIRST,
    alsoLinked: [SECOND],
    files: [
      { path: FIRST, contents: "# First\n\nFirst note text.\n" },
      { path: SECOND, contents: "# Second\n\nSecond note text.\n" },
    ],
  });
  const browser = server.linkPage.context().browser()!;
  let page: Page | undefined;
  try {
    const share = await relayJson(
      server.relay().baseUrl,
      `test:${owner}`,
      `/sync/${workspaceId}/shares/links`,
      {
        method: "POST",
        body: JSON.stringify({ paths: [FIRST, SECOND], access: "edit" }),
      },
    );
    expect(share.status).toBe(200);
    const link = JSON.parse(share.body) as { url: string; shareId: string; grantId: string };
    const open = async (clock = false) => {
      page = await browser.newPage();
      if (clock) await page.clock.install();
      await page.goto(`${sharedDatasetViewerOrigin}/s${new URL(link.url).hash}`);
      await select(page, FIRST);
      await expect(page.locator("article.markdown")).toContainText("First note text.");
      return page;
    };

    await test.step("the normal open sends metadata before the Suspense retry timer and focuses the editor", async () => {
      const page = await open(true);
      const chunk = await holdEditorChunk(page);
      const metadata = page.waitForRequest("**/api/live/link-document", { timeout: 10_000 });
      await page.clock.pauseAt(new Date(Date.now() + 1_000));
      await edit(page).press("Enter");
      await chunk.requested;
      await expect(page.locator("article.markdown")).toContainText("First note text.");
      await chunk.finish();
      expect((await metadata).postDataJSON()).toMatchObject({ path: FIRST });
      await page.clock.resume();
      await expect(editor(page)).toBeFocused();
      await page.keyboard.press("ControlOrMeta+End");
      await page.keyboard.type(" Keyboard edit.");
      await expect(editor(page)).toContainText("Keyboard edit.");
      await expect
        .poll(() => server.ownerPage.getByTestId("markdown-editor").textContent(), {
          timeout: 30_000,
        })
        .toContain("Keyboard edit.");
      await page.context().close();
    });

    await test.step("Done while loading lets another note open without starting the first one", async () => {
      const page = await open();
      const chunk = await holdEditorChunk(page);
      const opened: string[] = [];
      page.on("request", (request) => {
        if (new URL(request.url()).pathname === "/api/live/link-document")
          opened.push((request.postDataJSON() as { path: string }).path);
      });
      await edit(page).click();
      const chunkUrl = await chunk.requested;
      await done(page).click();
      await select(page, SECOND);
      await chunk.finish();
      await page.evaluate(async (url) => {
        await import(url);
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        );
      }, chunkUrl);
      await expect(edit(page)).toBeVisible();
      expect(opened).toEqual([]);
      await edit(page).click();
      await expect(editor(page)).toContainText("Second note text.");
      expect(opened).toEqual([SECOND]);
      await page.context().close();
    });

    await test.step("a failed chunk leaves the note readable and shows the existing recovery controls", async () => {
      const page = await open();
      const chunk = await holdEditorChunk(page);
      await edit(page).click();
      await chunk.requested;
      await chunk.finish("fail");
      await expect(page.getByText("dohc could not open the editor.")).toBeVisible();
      await expect(page.getByRole("button", { name: "Reload" })).toBeVisible();
      await expect(page.locator("article.markdown")).toContainText("First note text.");
      await done(page).click();
      await expect(edit(page)).toBeVisible();
      await page.context().close();
    });

    await test.step("losing the link while loading prevents an open when the chunk arrives", async () => {
      const page = await open();
      const chunk = await holdEditorChunk(page);
      const opened: string[] = [];
      page.on("request", (request) => {
        if (new URL(request.url()).pathname === "/api/live/link-document")
          opened.push(request.url());
      });
      await edit(page).click();
      await chunk.requested;
      const revoked = await relayJson(
        server.relay().baseUrl,
        `test:${owner}`,
        `/sync/shares/${link.shareId}/revoke`,
        {
          method: "POST",
          body: JSON.stringify({
            workspaceId,
            grantId: link.grantId,
            expectedDependentGrantIds: [],
          }),
        },
      );
      expect(revoked.status).toBe(200);
      await expect(page.locator("article.markdown")).toHaveCount(0);
      await chunk.finish();
      await expect(page.getByText(/Editing is no longer available/)).toBeVisible();
      await expect(editor(page)).toHaveCount(0);
      expect(opened).toEqual([]);
      await done(page).click();
      await expect(page.getByRole("heading", { name: "This link isn't available." })).toBeVisible();
    });
  } finally {
    await page?.context().close();
    await server.close();
  }
});
