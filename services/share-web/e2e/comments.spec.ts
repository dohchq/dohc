import { randomBytes } from "node:crypto";
import { type BrowserContext, type Page } from "@playwright/test";
import {
  type SeededShare,
  expectHttpOk,
  createSeededLink,
  expect,
  ownerHeaders,
  seedShare,
  test,
} from "./harness";

// The viewer posts only from share-web's own https://<Host> origin, so the browser
// reaches it through the harness's HTTPS front and its self-signed certificate.
test.use({ httpsFront: true, ignoreHTTPSErrors: true });

function frontUrl(stack: { httpsUrl: string | null }): string {
  if (!stack.httpsUrl) throw new Error("the comments stack runs without its HTTPS front");
  return stack.httpsUrl;
}

async function appendNamedComment(
  relayUrl: string,
  seeded: SeededShare,
  comment: string,
): Promise<string> {
  const response = await expectHttpOk(
    await fetch(`${relayUrl}/sync/shares/${encodeURIComponent(seeded.shareId)}/discussion`, {
      method: "POST",
      headers: ownerHeaders(seeded.ownerUserId, true),
      body: JSON.stringify({
        workspaceId: seeded.workspaceId,
        body: comment,
        idempotencyKey: `named-${randomBytes(8).toString("hex")}`,
      }),
    }),
    "append named comment",
  );
  const body = (await response.json()) as { message?: { messageId?: unknown } };
  if (typeof body.message?.messageId !== "string") {
    throw new Error("append named comment returned no message id");
  }
  return body.message.messageId;
}

async function deleteComment(
  relayUrl: string,
  seeded: SeededShare,
  messageId: string,
): Promise<void> {
  await expectHttpOk(
    await fetch(
      `${relayUrl}/sync/shares/${encodeURIComponent(seeded.shareId)}/discussion/moderation`,
      {
        method: "POST",
        headers: ownerHeaders(seeded.ownerUserId, true),
        body: JSON.stringify({
          action: "delete",
          messageId,
          workspaceId: seeded.workspaceId,
        }),
      },
    ),
    "delete comment",
  );
}

async function openComments(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Comments", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Comments", exact: true })).toBeVisible();
}

async function openLink(
  context: BrowserContext,
  shareWebUrl: string,
  secret: string,
): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`${shareWebUrl}/s/#${secret}`);
  await openComments(page);
  return page;
}

test("keeps mixed View and Comment links isolated over one committed discussion", async ({
  browser,
  stack,
}) => {
  const seeded = await seedShare({
    access: "comment",
    relayUrl: stack.relayUrl,
    files: [{ path: "docs/shared.md", content: "# Shared file\n" }],
  });
  const viewLink = await createSeededLink(stack.relayUrl, seeded, "view");
  const namedBody = "Named comment before either link opens.";
  const namedMessageId = await appendNamedComment(stack.relayUrl, seeded, namedBody);
  const context = await browser.newContext();
  try {
    const commentPage = await openLink(context, frontUrl(stack), seeded.secret);
    await expect(commentPage.locator(".badge")).toHaveText("Can comment");
    await expect(commentPage.getByText(namedBody, { exact: true })).toBeVisible();
    await commentPage.getByLabel("Name (optional)").fill("Link Reader");
    await commentPage.getByLabel("Comment", { exact: true }).fill("Committed from Comment");
    await commentPage.getByRole("button", { name: "Post comment" }).click();
    await expect(commentPage.getByText("Committed from Comment", { exact: true })).toBeVisible();
    await expect(commentPage.getByText("Unverified", { exact: true })).toBeVisible();

    const viewPage = await openLink(context, frontUrl(stack), viewLink);
    await viewPage.reload();
    await openComments(viewPage);
    await expect(viewPage.locator(".badge")).toHaveText("View only");
    await expect(viewPage.getByText(namedBody, { exact: true })).toBeVisible();
    await expect(viewPage.getByText("Committed from Comment", { exact: true })).toBeVisible();
    await expect(viewPage.getByLabel("Comment", { exact: true })).toHaveCount(0);
    await expect(viewPage.getByRole("button", { name: "Post comment" })).toHaveCount(0);

    const commentSession = new URL(commentPage.url()).pathname.slice("/s/".length);
    const viewSession = new URL(viewPage.url()).pathname.slice("/s/".length);
    expect(commentSession).not.toBe(viewSession);
    const cookieNames = (await context.cookies()).map((cookie) => cookie.name);
    expect(cookieNames).toContain(`dohc_share_${commentSession}`);
    expect(cookieNames).toContain(`dohc_share_${viewSession}`);
    expect(cookieNames.filter((name) => name.startsWith("dohc_share_profile_")).sort()).toEqual(
      [`dohc_share_profile_${commentSession}`, `dohc_share_profile_${viewSession}`].sort(),
    );

    const afterProfilesBody = "Committed after both profiles exist.";
    await commentPage.bringToFront();
    await commentPage.getByLabel("Comment", { exact: true }).fill(afterProfilesBody);
    await commentPage.getByRole("button", { name: "Post comment" }).click();
    const afterProfilesRow = commentPage
      .locator(".comment-row")
      .filter({ hasText: afterProfilesBody });
    await expect(afterProfilesRow).toBeVisible();
    await expect(afterProfilesRow.locator(".comment-author")).toHaveText("Link ReaderUnverified");

    await viewPage.reload();
    await openComments(viewPage);
    await expect(viewPage.getByText(afterProfilesBody, { exact: true })).toBeVisible();
    await expect(viewPage.getByLabel("Comment", { exact: true })).toHaveCount(0);
    await expect(viewPage.getByRole("button", { name: "Post comment" })).toHaveCount(0);

    await deleteComment(stack.relayUrl, seeded, namedMessageId);
    await Promise.all([commentPage.reload(), viewPage.reload()]);
    await Promise.all([openComments(commentPage), openComments(viewPage)]);
    for (const page of [commentPage, viewPage]) {
      await expect(page.getByText("Comment deleted by the owner", { exact: true })).toBeVisible();
      await expect(page.getByText(namedBody, { exact: true })).toHaveCount(0);
      await expect(page.getByText("Committed from Comment", { exact: true })).toBeVisible();
      await expect(page.getByText(afterProfilesBody, { exact: true })).toBeVisible();
    }
  } finally {
    await context.close();
  }
});
