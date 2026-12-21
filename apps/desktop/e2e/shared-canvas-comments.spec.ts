import { expect, test, type Page } from "@playwright/test";
import { join } from "node:path";
import type { DohcDesktopBridge } from "../src/ipc/bridgeContract";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import { claimRelayWorkspace } from "./helpers/relayPeer";
import { spawnSyncRelay, type SyncRelayHandle } from "./helpers/syncRelay";
import {
  cleanupDesktopWorkspace,
  createCanvas,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  seedCloudCredentials,
  seedWorkspaceManifest,
  seedWorkspaceRegistry,
  waitForWorkspaceFile,
  writeWorkspaceFiles,
} from "./helpers/workspace";

type ApiWindow = { dohcDesktop: DohcDesktopBridge };
type Access = "view" | "comment" | "edit";
const OWNER = "e2e-comments-owner";
const RECIPIENT = "e2e-comments-recipient";
const OWNER_WS = "shared-comments-owner";
const QUESTION = "Is one float enough for the fair?";

// Sam shares a canvas with Kai at one level and has already commented on its
// page. Kai opens the canvas in dohc's shared view and opens the page from
// Files, where Sam's comment sits beside it. `run` gets both windows and the
// owner's read of the page's comments.
async function withSharedComment(
  access: Access,
  run: (session: {
    owner: Page;
    page: Page;
    pagePath: string;
    threadId: string;
    ownerComments: () => Promise<
      Array<{ messages: string[]; authors: string[]; quote?: string; resolved: number; id: string }>
    >;
    // Kai comes back to the window, which pulls the share again.
    refocus: () => Promise<void>;
    shared: { shareId: string; grantId: string };
  }) => Promise<void>,
) {
  const ownerTemp = await createTempWorkspace();
  const recipientTemp = await createTempWorkspace();
  let relay: SyncRelayHandle | null = null;
  let owner: LaunchedDesktopApp | null = null;
  let recipient: LaunchedDesktopApp | null = null;
  try {
    relay = await spawnSyncRelay({ dbPath: join(ownerTemp.baseDir, "relay", "relay.sqlite") });
    await claimRelayWorkspace({
      baseUrl: relay.baseUrl,
      token: `test:${OWNER}`,
      workspaceId: OWNER_WS,
    });
    await seedWorkspaceManifest(ownerTemp, OWNER_WS);
    await seedWorkspaceRegistry(ownerTemp, [
      {
        workspaceId: OWNER_WS,
        rootPath: ownerTemp.rootPath,
        remote: { serverUrl: relay.baseUrl, ownerUserId: OWNER },
      },
    ]);
    await seedCloudCredentials(ownerTemp, {
      serverUrl: relay.baseUrl,
      relayUrl: relay.baseUrl,
      email: `${OWNER}@dohc.test`,
      userId: OWNER,
      token: `test:${OWNER}`,
    });
    owner = await launchDesktopApp({ workspace: ownerTemp });
    const ownerPage = owner.page;
    await openWorkspaceFromFirstRun(ownerPage, ownerTemp);
    await createCanvas(ownerPage);
    const id = await ownerPage.locator("[data-current-canvas]").getAttribute("data-current-canvas");
    const folder = `canvas-${id}`;
    const pagePath = `${folder}/Plan.md`;
    await writeWorkspaceFiles(ownerTemp, [
      { path: pagePath, contents: "# Plan\n\nBring the float to the fair.\n" },
    ]);
    await waitForWorkspaceFile(ownerPage, OWNER_WS, pagePath);
    const onPage = { workspaceId: OWNER_WS, path: pagePath };
    // The file list can show the page before the engine tracks it.
    let threadId = "";
    await expect
      .poll(
        async () => {
          threadId = await ownerPage.evaluate(
            (input) =>
              (window as unknown as ApiWindow).dohcDesktop
                .createFileChat(input)
                .then((created) => created.thread.id)
                .catch(() => ""),
            onPage,
          );
          return threadId;
        },
        { timeout: 30_000, intervals: [500] },
      )
      .not.toBe("");
    await ownerPage.evaluate(
      (input) => (window as unknown as ApiWindow).dohcDesktop.sendChatMessage(input),
      { workspaceId: OWNER_WS, threadId, body: QUESTION },
    );
    const ownerComments = () =>
      ownerPage.evaluate(async (input) => {
        const listed = await (window as unknown as ApiWindow).dohcDesktop.listFileComments(input);
        return "status" in listed
          ? []
          : listed.comments.map((each) => ({
              id: each.thread.id,
              messages: each.messages.map((message) => message.body),
              authors: each.messages.map((message) => message.authorDisplayName),
              ...(each.thread.quote ? { quote: each.thread.quote } : {}),
              resolved: each.resolvedMarks.length,
            }));
      }, onPage);

    const shared = await ownerPage.evaluate(
      async (input) => (window as unknown as ApiWindow).dohcDesktop.createRelayShare(input),
      {
        workspaceId: OWNER_WS,
        recipientEmail: `${RECIPIENT}@dohc.test`,
        paths: [folder],
        access,
      },
    );
    await seedCloudCredentials(recipientTemp, {
      serverUrl: relay.baseUrl,
      relayUrl: relay.baseUrl,
      email: `${RECIPIENT}@dohc.test`,
      userId: RECIPIENT,
      token: `test:${RECIPIENT}`,
    });
    recipient = await launchDesktopApp({ workspace: recipientTemp });
    const page = recipient.page;
    await page.getByTestId("first-run-open-share").click();
    await page.getByTestId("open-share-code").fill(shared.shareCode);
    await expect(page.getByTestId("open-share-start")).toBeEnabled({ timeout: 30_000 });
    await page.getByTestId("open-share-start").click();
    const view = page.getByTestId("shared-workspace-view");
    await expect(view).toHaveAttribute("data-ready", "true", { timeout: 60_000 });
    const refocus = () => page.evaluate(() => void window.dispatchEvent(new Event("focus")));

    await page.getByRole("tab", { name: "Files", exact: true }).click();
    const file = page
      .getByRole("navigation", { name: "Shared files" })
      .getByRole("button", { name: pagePath, exact: true });
    await expect(async () => {
      await refocus();
      await expect(file).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 90_000 });
    await file.click();
    // Sam's open comment opens the column by itself.
    const card = page.locator(`[data-testid="file-comment"][data-thread-id="${threadId}"]`);
    await expect(async () => {
      await refocus();
      await expect(card).toContainText(QUESTION, { timeout: 2_000 });
    }).toPass({ timeout: 90_000 });
    await expect(page.getByTestId("file-comments-toggle")).toHaveText("Comments1");
    // Sam has no profile name, so Sam's own computer calls Sam "You". Kai sees
    // the account instead.
    await expect(card.getByTestId("file-comment-message").first()).toContainText(OWNER);

    await run({ owner: ownerPage, page, pagePath, threadId, ownerComments, refocus, shared });
  } finally {
    await relay?.stop();
    await cleanupDesktopWorkspace(recipient, recipientTemp);
    await cleanupDesktopWorkspace(owner, ownerTemp);
  }
}

test("a View recipient reads a shared canvas page's comments and cannot write one", async () => {
  test.setTimeout(240_000);
  await withSharedComment("view", async ({ page, threadId }) => {
    await expect(page.getByText("read-only. Ask")).toBeVisible();
    const card = page.locator(`[data-testid="file-comment"][data-thread-id="${threadId}"]`);
    await card.click();
    await expect(page.getByTestId("file-comment-new")).toHaveCount(0);
    await expect(card.getByTestId("file-comment-reply-composer")).toHaveCount(0);
    await expect(card.getByTestId("file-comment-resolve")).toHaveCount(0);
  });
});

test("a Comment recipient replies, starts a comment and resolves, and the owner sees each", async () => {
  test.setTimeout(300_000);
  await withSharedComment("comment", async ({ owner, page, threadId, ownerComments, refocus }) => {
    await expect(page.getByText("You can comment. Ask")).toBeVisible();
    const card = page.locator(`[data-testid="file-comment"][data-thread-id="${threadId}"]`);
    await card.click();
    const reply = card.getByTestId("file-comment-reply-composer");
    await reply.fill("Two, in case one breaks.");
    await reply.press("Enter");
    await expect
      .poll(async () => (await ownerComments()).find((each) => each.id === threadId)?.messages, {
        timeout: 60_000,
      })
      .toEqual([QUESTION, "Two, in case one breaks."]);
    expect((await ownerComments()).find((each) => each.id === threadId)?.authors[1]).toBe(
      RECIPIENT,
    );

    // The page is read-only, so a new comment is on the whole file.
    await page.getByTestId("file-comment-new").click();
    const draft = page.getByTestId("file-comment-draft-composer");
    await expect(draft).toBeFocused();
    await draft.fill("Which fair?");
    await draft.press("Enter");
    await expect
      .poll(async () => (await ownerComments()).find((each) => each.id !== threadId)?.messages, {
        timeout: 60_000,
      })
      .toEqual(["Which fair?"]);

    await card.getByTestId("file-comment-resolve").click();
    await expect
      .poll(async () => (await ownerComments()).find((each) => each.id === threadId)?.resolved, {
        timeout: 60_000,
      })
      .toBe(1);

    // Sam's reply reaches Kai once Kai is back in the window.
    await owner.evaluate(
      (input) => (window as unknown as ApiWindow).dohcDesktop.sendChatMessage(input),
      { workspaceId: OWNER_WS, threadId, body: "Two it is." },
    );
    await expect(async () => {
      await refocus();
      await expect(card).toContainText("Two it is.", { timeout: 2_000 });
    }).toPass({ timeout: 90_000 });
  });
});

test("an Edit recipient starts a comment on a shared canvas page and the owner sees it", async () => {
  test.setTimeout(240_000);
  await withSharedComment("edit", async ({ page, threadId, ownerComments }) => {
    await page.getByTestId("file-comment-new").click();
    const draft = page.getByTestId("file-comment-draft-composer");
    await draft.fill("Let's add prices to the plan.");
    await draft.press("Enter");
    await expect
      .poll(async () => (await ownerComments()).find((each) => each.id !== threadId)?.messages, {
        timeout: 60_000,
      })
      .toEqual(["Let's add prices to the plan."]);
  });
});

test("a comment posted as the owner lowers the share to View stays with Kai, who learns it was not sent", async () => {
  test.setTimeout(300_000);
  await withSharedComment("comment", async ({ owner, page, ownerComments, refocus, shared }) => {
    const late = "Posted as the level dropped.";
    await page.getByTestId("file-comment-new").click();
    const draft = page.getByTestId("file-comment-draft-composer");
    await draft.fill(late);
    await owner.evaluate(
      (input) => (window as unknown as ApiWindow).dohcDesktop.retuneRelayShareGrant(input),
      {
        workspaceId: OWNER_WS,
        shareId: shared.shareId,
        grantId: shared.grantId,
        access: "view" as const,
      },
    );
    // Kai's window has not heard yet, so the comment goes to a relay that
    // no longer takes it.
    await draft.press("Enter");
    const notSent = async () => {
      await refocus();
      const { notices } = await page.evaluate(() =>
        (window as unknown as ApiWindow).dohcDesktop.listNotices({}),
      );
      return notices.filter((notice) => notice.title === "Your comment was not sent").length;
    };
    await expect.poll(notSent, { timeout: 120_000, intervals: [2_000] }).toBe(1);
    await expect(page.getByText("read-only. Ask")).toBeVisible();
    await expect(page.getByTestId("file-comment-new")).toHaveCount(0);
    // Kai keeps the words, and Sam never receives them.
    await expect(page.getByTestId("file-comment").filter({ hasText: late })).toBeVisible();
    expect((await ownerComments()).flatMap((each) => each.messages)).not.toContain(late);
  });
});

test("a signed-out Comment recipient is told to sign in to comment", async () => {
  test.setTimeout(240_000);
  await withSharedComment("comment", async ({ page }) => {
    await page.evaluate(() => (window as unknown as ApiWindow).dohcDesktop.cloudLogout());
    await expect(page.getByTestId("file-comments-blocked")).toHaveText(
      "Sign in to the account that received this share to comment.",
      { timeout: 30_000 },
    );
    await expect(page.getByTestId("file-comment-new")).toHaveCount(0);
  });
});
