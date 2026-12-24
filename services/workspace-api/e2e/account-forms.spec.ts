import { expect, test, type Page } from "@playwright/test";
import { startAccountServer } from "./harness";
import { mailLinks } from "./smtpCapture";

// The page's script submits every account form. Someone can press the button
// before that script loads, and then the browser submits the form by itself.

let server: Awaited<ReturnType<typeof startAccountServer>>;
test.beforeAll(async ({}, testInfo) => {
  server = await startAccountServer({ signal: AbortSignal.timeout(testInfo.timeout - 10_000) });
});
test.afterAll(async () => {
  await server?.close();
});

const SCRIPT = "**/account/assets/*.js";
const PASSWORD = "typed-before-the-script-123";

/** Every address the page asks for from now on, without URL encoding. */
function addresses(page: Page): string[] {
  const seen: string[] = [];
  page.on("request", (request) => seen.push(decodeURIComponent(request.url())));
  return seen;
}

async function usePassword(page: Page) {
  const fold = page.locator("details.password:not([open]) > summary");
  if (await fold.isVisible()) await fold.click();
}

/** Fills and submits a form with the script blocked, then expects the same page, ready to use again. */
async function submitWithoutScript(
  page: Page,
  address: string,
  values: Record<string, string>,
  button: string,
) {
  const seen = addresses(page);
  await page.route(SCRIPT, (route) => route.abort());
  await page.goto(address);
  const heading = await page.locator("h1").innerText();
  await usePassword(page);
  for (const [label, value] of Object.entries(values))
    await page.getByLabel(label, { exact: true }).fill(value);
  const answered = page.waitForResponse(
    (response) => response.request().isNavigationRequest() && response.status() === 200,
  );
  await page.getByRole("button", { name: button, exact: true }).click();
  await answered;
  await page.waitForLoadState();

  for (const value of Object.values(values))
    for (const url of [...seen, decodeURIComponent(page.url())])
      expect(url, "an address holds what the person typed").not.toContain(value);
  expect(page.url()).toBe(address);
  await expect(page.locator("h1")).toHaveText(heading);
  await usePassword(page);
  for (const label of Object.keys(values))
    await expect(page.getByLabel(label, { exact: true })).toHaveValue("");
  await expect(page.getByRole("button", { name: button, exact: true })).toBeEnabled();
  await page.unroute(SCRIPT);
}

test("opening the password form moves the cursor to its first field, but never out of another one", async ({
  page,
}) => {
  await page.goto(`${server.origin}/account/sign-up`);
  await usePassword(page);
  await expect(page.locator("#name")).toBeFocused();

  await page.reload();
  // The browser reports the opening a moment later. Someone quick is in another field by then.
  await page.locator("details.password").evaluate(
    (fold: HTMLDetailsElement) =>
      new Promise<void>((resolve) => {
        fold.addEventListener("toggle", () => resolve(), { once: true });
        fold.open = true;
        fold.querySelector<HTMLInputElement>("#password")!.focus();
      }),
  );
  await expect(page.locator("#password")).toBeFocused();
});

test("sign-in and link requests keep what was typed out of the address", async ({ page }) => {
  const email = `forms-${Date.now()}@example.test`;
  const next = encodeURIComponent("/device?user_code=ABCD-EFGH");
  const signIn = `${server.origin}/account/sign-in?next=${next}`;
  await submitWithoutScript(page, signIn, { Email: email, Password: PASSWORD }, "Sign in");
  await submitWithoutScript(
    page,
    signIn,
    { "Email for sign-in link": email },
    "Email me a sign-in link",
  );
  await submitWithoutScript(
    page,
    `${server.origin}/account/verify-email?next=${next}`,
    { Email: email },
    "Send a new link",
  );
  await submitWithoutScript(
    page,
    `${server.origin}/account/forgot-password`,
    { Email: email },
    "Send the reset link",
  );
  expect(server.mail.messages).toHaveLength(0);
});

test("an invited sign-up and a reset link still work after a submit without the script", async ({
  page,
}) => {
  const email = `forms-invite-${Date.now()}@example.test`;
  const invite = "invite-link-token-for-this-tab";
  const account = { Name: "Early press", Email: email, Password: PASSWORD };

  // The /join page keeps the invite in this tab while the person signs up.
  await page.goto(`${server.origin}/account/sign-in`);
  await page.evaluate((token) => sessionStorage.setItem("dohc.join.token", token), invite);
  const signUp = `${server.origin}/account/sign-up?next=%2Fjoin`;
  await submitWithoutScript(page, signUp, account, "Create account");
  await page.reload();
  for (const [label, value] of Object.entries(account))
    await page.getByLabel(label, { exact: true }).fill(value);
  const created = page.waitForRequest("**/api/auth/sign-up/email");
  await page.getByRole("button", { name: "Create account" }).click();
  expect((await created).headers()["x-dohc-invite-link"]).toBe(invite);
  await expect(page).toHaveURL(/\/account\/verify-email\?next=%2Fjoin/);
  await expect.poll(() => server.mail.messages.length).toBe(1);

  await page.goto(`${server.origin}/account/forgot-password`);
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByRole("button", { name: "Send the reset link" }).click();
  await expect.poll(() => server.mail.messages.length).toBe(2);
  const reset = mailLinks(server.mail.messages[1]!).find((link) => link.includes("reset-password"));
  expect(reset).toBeTruthy();
  const replacement = "typed-into-the-reset-form-456";
  const passwords = { "New password": replacement, "Confirm new password": replacement };
  await submitWithoutScript(page, reset!, passwords, "Save password");
  await page.reload();
  for (const [label, value] of Object.entries(passwords))
    await page.getByLabel(label, { exact: true }).fill(value);
  await page.getByRole("button", { name: "Save password" }).click();
  await expect(page.getByText("Your password is saved.")).toBeVisible();

  const logs = server.logs();
  for (const secret of [PASSWORD, replacement, email, "token="]) expect(logs).not.toContain(secret);
});
