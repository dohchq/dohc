// Checks a disposable server from outside: pages, the sign-up limit, mail and one confirmed account.
import { readFileSync } from "node:fs";
import { chromium } from "@playwright/test";
const note = JSON.parse(readFileSync(process.argv[2], "utf8"));
const hide = (text) => String(text).replaceAll(note.mail, "[mail]").replaceAll(note.origin, "[server]").replaceAll(new URL(note.origin).host, "[server]");
for (const path of ["/.well-known/dohc-server", "/account/sign-up", "/workspaces"]) {
  const began = Date.now(), r = await fetch(note.origin + path, { redirect: "manual" });
  console.log(path, r.status, `${Date.now() - began} ms`, hide((await r.text()).slice(0, path.endsWith("server") ? 300 : 0)));
}
const inbox = async () => (await (await fetch(`${note.mail}/api/v1/messages?limit=50`)).json()).messages;
const browser = await chromium.launch({ channel: "chrome" });
try {
  for (const email of ["stranger@rc.test", process.argv[3] ?? "ben.lane@rc.test"]) {
    const page = await (await browser.newContext()).newPage();
    page.setDefaultTimeout(20_000);
    await page.goto(`${note.origin}/account/sign-up`);
    const unfold = async () => { const fold = page.locator("details.password:not([open]) > summary"); if (await fold.isVisible()) await fold.click(); };
    await unfold();
    await page.getByLabel("Email", { exact: true }).fill(email);
    await page.getByRole("button", { name: "Create account", exact: true }).click();
    await page.waitForTimeout(5000);
    const mails = (await inbox()).filter((m) => m.To.some((to) => to.Address === email));
    const words = async () => hide((await page.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 260));
    console.log(email, "->", new URL(page.url()).pathname, `mails ${mails.length}`, await words());
    if (!mails.length) continue;
    const text = (await (await fetch(`${note.mail}/api/v1/message/${mails[0].ID}`)).json()).Text;
    console.log("email:", hide(text).replace(/token=[^&\s]+/g, "token=…").replace(/\s+/g, " ").slice(0, 400));
    await page.goto(/https:\/\/\S*\/account\/reset-password\S*/u.exec(text)[0]);
    await page.getByLabel("Name", { exact: true }).fill("Lane");
    await page.getByLabel("Password", { exact: true }).fill(note.password);
    await page.getByLabel("Confirm password", { exact: true }).fill(note.password);
    await page.getByRole("button", { name: "Finish setup", exact: true }).click();
    await page.getByRole("link", { name: "Sign in with your new password" }).click();
    await unfold();
    await page.getByLabel("Email", { exact: true }).fill(email);
    await page.getByLabel("Password", { exact: true }).fill(note.password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.waitForURL(/\/account(\?|$)/);
    console.log("signed in ->", await words());
  }
} catch (error) { console.log("FAILED", hide(error.message).slice(0, 400)); } finally { await browser.close(); }
