import { randomBytes } from "node:crypto";
import { type BrowserContext, type Page } from "@playwright/test";
import {
  createSeededLink,
  expect,
  ownerHeaders,
  seedShare,
  test,
  type SeededLink,
} from "./harness";

// The viewer posts only from share-web's own https://<Host> origin, so the browser
// reaches it through the harness's HTTPS front and its self-signed certificate.
test.use({ httpsFront: true, ignoreHTTPSErrors: true });

function frontUrl(stack: { httpsUrl: string | null }): string {
  if (!stack.httpsUrl) throw new Error("the comments stack runs without its HTTPS front");
  return stack.httpsUrl;
}

const ATTACK_SENTINEL = "__dohcCommentsAttackSentinel_802c4f9b";
const SENTINEL_BASELINE = "comments-unmodified-802c4f9b";

async function requireOk(response: Response, operation: string): Promise<Response> {
  if (response.ok) return response;
  throw new Error(`${operation} failed with ${String(response.status)}: ${await response.text()}`);
}

async function appendNamedComment(input: {
  relayUrl: string;
  shareId: string;
  workspaceId: string;
  ownerUserId: string;
  body: string;
}): Promise<string> {
  const response = await requireOk(
    await fetch(`${input.relayUrl}/sync/shares/${encodeURIComponent(input.shareId)}/discussion`, {
      method: "POST",
      headers: ownerHeaders(input.ownerUserId, true),
      body: JSON.stringify({
        workspaceId: input.workspaceId,
        body: input.body,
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

async function deleteComment(input: {
  relayUrl: string;
  shareId: string;
  workspaceId: string;
  ownerUserId: string;
  messageId: string;
}): Promise<void> {
  await requireOk(
    await fetch(
      `${input.relayUrl}/sync/shares/${encodeURIComponent(input.shareId)}/discussion/moderation`,
      {
        method: "POST",
        headers: ownerHeaders(input.ownerUserId, true),
        body: JSON.stringify({
          action: "delete",
          messageId: input.messageId,
          workspaceId: input.workspaceId,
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
  link: SeededLink,
): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`${shareWebUrl}/s/#${link.secret}`);
  await openComments(page);
  return page;
}

async function viewerRequest(
  page: Page,
  input: { body?: string; method?: "GET" | "POST"; path: string },
): Promise<{ body: string; status: number }> {
  return page.evaluate(async ({ body, method = "GET", path }) => {
    const session = location.pathname.slice("/s/".length);
    const response = await fetch(path, {
      method,
      credentials: "same-origin",
      headers: {
        "x-dohc-link-session": session,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body }),
    });
    return { body: await response.text(), status: response.status };
  }, input);
}

test("takes a comment only from the viewer's own origin", async ({ browser, stack }) => {
  const seeded = await seedShare({
    access: "comment",
    relayUrl: stack.relayUrl,
    files: [{ path: "docs/origin.md", content: "# Shared origin\n" }],
  });
  const context = await browser.newContext();
  try {
    const page = await openLink(context, frontUrl(stack), seeded);
    const postedBody = "Posted from the viewer page.";
    await page.getByLabel("Comment", { exact: true }).fill(postedBody);
    const [appended] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname === "/api/view/discussion",
      ),
      page.getByRole("button", { name: "Post comment" }).click(),
    ]);
    expect(appended.status()).toBe(200);
    expect((await appended.request().allHeaders())["origin"]).toBe(frontUrl(stack));
    await expect(page.getByText(postedBody, { exact: true })).toBeVisible();

    // The same browser's cookies and session, sent from anywhere but the viewer page.
    const session = new URL(page.url()).pathname.slice("/s/".length);
    const refusedBody = "Sent without the viewer's origin.";
    for (const headers of [
      { origin: "https://other.example" },
      { origin: frontUrl(stack), "sec-fetch-site": "same-site" },
      {},
    ] as Array<Record<string, string>>) {
      const refused = await context.request.post(`${frontUrl(stack)}/api/view/discussion`, {
        headers: {
          "content-type": "application/json",
          "x-dohc-link-session": session,
          ...headers,
        },
        data: JSON.stringify({ body: refusedBody, idempotencyKey: randomBytes(8).toString("hex") }),
      });
      expect(refused.status(), JSON.stringify(headers)).toBe(404);
    }
    const discussion = await viewerRequest(page, { path: "/api/view/discussion" });
    expect(discussion.status).toBe(200);
    expect(discussion.body).toContain(postedBody);
    expect(discussion.body).not.toContain(refusedBody);
  } finally {
    await context.close();
  }
});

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
  const namedMessageId = await appendNamedComment({
    relayUrl: stack.relayUrl,
    shareId: seeded.shareId,
    workspaceId: seeded.workspaceId,
    ownerUserId: seeded.ownerUserId,
    body: namedBody,
  });
  const context = await browser.newContext();
  try {
    const commentPage = await openLink(context, frontUrl(stack), {
      grantId: seeded.grantId,
      secret: seeded.secret,
    });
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
    await expect(viewPage.getByRole("heading", { name: "Comments" })).toBeVisible();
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

    await deleteComment({
      relayUrl: stack.relayUrl,
      shareId: seeded.shareId,
      workspaceId: seeded.workspaceId,
      ownerUserId: seeded.ownerUserId,
      messageId: namedMessageId,
    });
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

test("keeps hostile comment text inert in the real viewer", async ({ browser, probe, stack }) => {
  const seeded = await seedShare({
    access: "comment",
    relayUrl: stack.relayUrl,
    files: [{ path: "docs/hostile.md", content: "# Hostile comments fixture\n" }],
  });
  const hostileName = "<img src=x onerror=attack()>\u202e e\u0301";
  const projectedName = hostileName
    .normalize("NFC")
    .replace(/[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, "")
    .trim()
    .replace(/\s+/gu, " ");
  const hostileBody = [
    `<script>window.${ATTACK_SENTINEL}="script";fetch("${probe.url}/comment-script")</script>`,
    `[Markdown probe](${probe.url}/comment-markdown)`,
    `javascript:window.${ATTACK_SENTINEL}="javascript"`,
    `data:text/html,<script>window.opener.${ATTACK_SENTINEL}="data"</script>`,
    "\u202e bidi e\u0301 😀 %3Cscript%3E &lt;script&gt;",
  ].join("\n");
  const projectedBody = hostileBody.normalize("NFC");
  const context = await browser.newContext();
  const controlPath = `/comment-egress-control-${randomBytes(8).toString("hex")}`;
  const controlUrl = `${probe.url}${controlPath}`;
  const authoredProbeUrls: string[] = [];
  context.on("request", (request) => {
    if (request.url().startsWith(probe.url)) authoredProbeUrls.push(request.url());
  });
  try {
    const page = await context.newPage();
    await page.addInitScript(({ name, value }) => Reflect.set(window, name, value), {
      name: ATTACK_SENTINEL,
      value: SENTINEL_BASELINE,
    });
    await page.goto(`${frontUrl(stack)}/s/#${seeded.secret}`);
    await openComments(page);
    await page.getByLabel("Name (optional)").fill(hostileName);
    await page.getByLabel("Comment", { exact: true }).fill(hostileBody);
    await page.getByRole("button", { name: "Post comment" }).click();

    const row = page.locator(".comment-row").filter({ hasText: projectedName });
    await expect(row).toContainText(projectedBody);
    expect(await row.locator(".comment-body").textContent()).toBe(projectedBody);
    await expect(
      row.locator("a, img, script, style, svg, iframe, object, embed, form, input, button"),
    ).toHaveCount(0);
    await expect(
      row.locator("[href], [src], [action], [data], [style], [onerror], [onload], [onclick]"),
    ).toHaveCount(0);
    const serialized = await row.evaluate((element) => element.innerHTML);
    expect(serialized).toContain("&lt;script&gt;");
    expect(serialized).not.toContain("<script>");
    const viewerUrl = page.url();
    await row.locator(".comment-body").click();
    expect(page.url()).toBe(viewerUrl);
    expect(await page.evaluate((name) => Reflect.get(window, name), ATTACK_SENTINEL)).toBe(
      SENTINEL_BASELINE,
    );
    const browserControlRequest = context.waitForEvent(
      "request",
      (request) => request.url() === controlUrl,
    );
    await page.evaluate((url) => {
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.target = "_blank";
      anchor.rel = "noopener";
      anchor.textContent = "Comment egress control";
      document.body.append(anchor);
    }, controlUrl);
    const controlPagePromise = context.waitForEvent("page");
    await Promise.all([
      browserControlRequest,
      page.getByRole("link", { name: "Comment egress control" }).click(),
    ]);
    const controlPage = await controlPagePromise;
    await controlPage.waitForLoadState("domcontentloaded");
    await controlPage.close();
    await expect
      .poll(() => probe.requests.filter((request) => request.path === controlPath).length)
      .toBe(1);
    expect({
      browser: authoredProbeUrls.filter((url) => new URL(url).pathname === controlPath).length,
      probe: probe.requests.filter((request) => request.path === controlPath).length,
    }).toEqual({ browser: 1, probe: 1 });
    expect(authoredProbeUrls.filter((url) => new URL(url).pathname !== controlPath)).toEqual([]);
    expect(probe.requests.filter((request) => request.path !== controlPath)).toEqual([]);
  } finally {
    await context.close();
  }
});
