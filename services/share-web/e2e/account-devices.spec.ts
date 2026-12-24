import { expect, test } from "@playwright/test";
import { openWorkspaceFixture } from "./workspaceFixture";

// Someone who lost their phone removes it from a browser.
for (const [size, viewport] of [
  ["laptop", { width: 1280, height: 800 }],
  ["phone", { width: 390, height: 844 }],
] as const)
  test(`a signed-in browser removes a lost phone at ${size} width`, async ({
    browser,
  }, testInfo) => {
    const home = await openWorkspaceFixture(browser, "ana-home");
    const { viewer, relay, devices, failures, newPage, signIn } = home;
    devices.push(
      {
        sessionId: "ana-phone",
        createdAtMs: Date.UTC(2026, 10, 2, 9, 30),
        userAgent: "dohc-phone (Android)",
        clientKind: "phone",
      },
      {
        sessionId: "ana-laptop",
        createdAtMs: Date.UTC(2026, 9, 12, 14, 5),
        userAgent: "dohc-desktop (Windows)",
        clientKind: "desktop",
      },
    );
    const asPhone = async () =>
      (
        await relay(
          new Request("https://relay.example.org/sync/account/sessions", {
            headers: { authorization: "Bearer ana-phone" },
          }),
        )
      ).status;
    try {
      const page = await newPage({ viewport });
      // The account page's link. Ana has one workspace, which a sign-in here would otherwise open.
      await page.goto(`${viewer}/workspaces#devices`);
      await signIn(page, "ana@example.test");
      const section = page.getByRole("region", { name: "Signed-in devices" }),
        rows = section.getByRole("listitem");
      await expect(rows).toHaveCount(3);
      await expect(rows.first()).toContainText("This browser");
      await expect(rows.first().getByRole("button")).toHaveCount(0);
      expect(page.url()).toBe(`${viewer}/workspaces#devices`);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
      const shoot = async (name: string) => {
        for (const colorScheme of ["light", "dark"] as const) {
          await page.emulateMedia({ colorScheme });
          await page.screenshot({
            path: testInfo.outputPath(`${name}-${colorScheme}.png`),
            animations: "disabled",
          });
        }
        await page.emulateMedia({ colorScheme: "light" });
      };
      await shoot(`devices-${size}`);

      expect(await asPhone()).toBe(200);
      await section.getByRole("button", { name: /^Remove dohc on Android, signed in / }).click();
      const dialog = page.getByRole("dialog", { name: "Remove dohc on Android?" });
      await expect(dialog).toContainText("Its browser may still be signed in");
      await shoot(`remove-${size}`);
      expect(await asPhone()).toBe(200);
      await dialog.getByRole("button", { name: "Remove", exact: true }).click();
      await expect(rows).toHaveCount(2);
      await expect(section).not.toContainText("Android");
      expect(await asPhone()).toBe(401);

      // Another account signed in on this server sees only its own.
      const sam = await newPage({ viewport });
      await sam.goto(`${viewer}/workspaces`);
      await signIn(sam, "sam@example.test");
      const theirs = sam.getByRole("region", { name: "Signed-in devices" });
      await expect(theirs.getByRole("listitem")).toHaveCount(1);
      await expect(theirs).not.toContainText("dohc on Windows");
      expect(failures).toEqual([]);
    } finally {
      await home.close();
    }
  });
