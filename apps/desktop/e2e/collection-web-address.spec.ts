import { expect, test } from "@playwright/test";
import { launchDesktopApp } from "./helpers/desktopApp";
import {
  cleanupDesktopWorkspace,
  createCanvas,
  createCanvasList,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  widgetMenu,
} from "./helpers/workspace";

// A person adds a URL field to a list with a default web address. The fields
// dialog checks it by the rule the list's save uses, so "https:dohc.dev",
// which the save would refuse, is caught before the change is prepared.

test("a list's URL field default is checked by the rule its save uses", async ({}, info) => {
  test.setTimeout(140_000);
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    await createCanvas(page);
    const links = await createCanvasList(page, "Links");

    await widgetMenu(links, "Fields and names");
    const fields = page.getByRole("dialog", { name: "Fields and names" });
    await fields.getByLabel("Name", { exact: true }).fill("Site");
    await fields.getByLabel("Type", { exact: true }).selectOption({ label: "URL" });
    await fields.getByRole("button", { name: "Rules", exact: true }).click();
    await fields.getByLabel("Default value", { exact: true }).check();
    const fallback = fields.getByLabel("Default", { exact: true });
    await fallback.fill("https:dohc.dev");
    await fields.getByRole("button", { name: "Add field", exact: true }).click();
    await expect(fields.getByText("Enter an http:// or https:// URL.")).toBeVisible();
    await expect(fallback).toHaveAttribute("aria-invalid", "true");
    await fields.screenshot({ path: info.outputPath("web-address-default-refused.png") });

    await fallback.fill("https://dohc.dev");
    await fields.getByRole("button", { name: "Add field", exact: true }).click();
    await expect(fields).toBeHidden({ timeout: 60_000 });
    await expect(links.getByRole("columnheader").filter({ hasText: "Site" })).toBeVisible();
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
