import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { createDevSources } from "../../apps/desktop/src/dev/devSources.ts";
import { openStagedExample } from "../../apps/desktop/src/testing/stagedExample.ts";
import {
  createLocalAppLaunchHost,
  LocalAppUnavailableError,
} from "../../apps/desktop/src/workspaces/localAppLaunch.ts";

const render = it.runIf(process.env.WAYFARER_RENDER === "1");

async function planner() {
  const { chromium } = await import("@playwright/test");
  const { host, staged } = await openStagedExample({
    name: "wayfarer",
    personId: "host",
    capacityBytes: 8 * 1024 * 1024,
    lookupApproved: true,
  });
  const { signal } = new AbortController();
  const appRoot = "wayfarer/app";
  const { adapter } = createDevSources({ root: resolve(import.meta.dirname, ".."), appRoot });
  const { stageId, reviewDigest } = await staged.stage({
    appRoot,
    deferredWrites: [],
    adapter,
    signal,
  });
  const { publicationId } = await staged.approve({
    stageId,
    reviewDigest,
    signal,
    fromWindow: true,
  });
  const browser = await chromium.launch();
  onTestFinished(() => browser.close());
  const faults = { reads: false };
  const launcher = await createLocalAppLaunchHost({
    backend: {
      ...host.apps,
      request: async (...args) => {
        if (faults.reads && args[1] === "query") throw new LocalAppUnavailableError();
        return host.apps.request(...args);
      },
    },
    lifetime: signal,
    isolated: true,
  });
  onTestFinished(() => launcher.close());
  const out = resolve(import.meta.dirname, "../../.agent-artifacts/wayfarer");
  await mkdir(out, { recursive: true });
  async function open() {
    const page = await browser.newPage({ viewport: { width: 930, height: 730 } });
    page.setDefaultTimeout(5000);
    await page.goto(await launcher.launch(publicationId, signal));
    const frame = page.frameLocator("iframe").first();
    const click = (name: string) => frame.getByRole("button", { name, exact: true }).click();
    await frame.getByRole("button", { name: /Higashiyama/ }).click();
    return {
      frame,
      click,
      shot: (name: string) => page.screenshot({ path: join(out, name + ".png") }),
    };
  }
  return { open, faults };
}

render(
  "a failed refresh preserves the open form and the original save refusal",
  async () => {
    const { open, faults } = await planner();
    const { frame, click, shot } = await open();
    await click("Edit day");
    const title = frame.getByLabel("Day title");
    await title.fill("My unsaved morning");
    const other = await open();
    await other.click("Edit day");
    await other.frame.getByLabel("Day title").fill("Updated elsewhere");
    await other.click("Save day");
    await other.frame.getByRole("heading", { name: "Updated elsewhere" }).waitFor();
    await click("Save day");
    const alert = frame.getByRole("alert");
    expect(await alert.innerText()).toContain("changed elsewhere");
    faults.reads = true;
    await click("Reload");
    await frame.getByRole("button", { name: "Retry" }).waitFor();
    expect(await frame.getByRole("dialog").isVisible()).toBe(true);
    expect(await title.inputValue()).toBe("My unsaved morning");
    expect(await alert.innerText()).toContain("changed elsewhere");
    expect(await frame.getByRole("button", { name: "Save day" }).isDisabled()).toBe(true);
    await shot("refresh-failed");
    faults.reads = false;
    await click("Retry");
    await frame.getByRole("heading", { name: "Updated elsewhere" }).waitFor();
    expect(await alert.count()).toBe(0);
  },
  30000,
);

render(
  "Reload clears a refused save at the same version and leaves the stop editable",
  async () => {
    const { open, faults } = await planner();
    const { frame, click } = await open();
    await click("Camellia Flower at 12:00");
    const place = frame.getByLabel("Place", { exact: true });
    await place.fill(" ");
    await click("Save stop");
    const alert = frame.getByRole("alert");
    expect(await alert.innerText()).toContain("Check names");
    await click("Reload");
    await alert.waitFor({ state: "hidden" });
    await place.fill("Tea appointment");
    await click("Save stop");
    await frame.getByRole("button", { name: "Tea appointment at 12:00" }).waitFor();
    await click("Tea appointment at 12:00");
    await place.fill("Tea with Aya");
    faults.reads = true;
    await click("Save stop");
    await frame.getByRole("button", { name: "Retry" }).waitFor();
    expect(await alert.innerText()).toContain("Saved.");
    faults.reads = false;
    await click("Retry");
    await frame.getByRole("button", { name: "Tea with Aya at 12:00" }).waitFor();
    await click("Undo");
    await frame.getByRole("button", { name: "Tea appointment at 12:00" }).waitFor();
  },
  30000,
);

render(
  "a fixed booking moved back to its original day stays on the itinerary",
  async () => {
    const { open } = await planner();
    const { frame, click, shot } = await open();
    await click("Ideas");
    await frame.getByRole("button", { name: /Kyoto National Museum/ }).click();
    const day = frame.getByRole("combobox", { name: "Day", exact: true });
    await day.selectOption("1");
    await frame.getByLabel("Fixed booking").check();
    await day.selectOption("0");
    expect(await frame.getByLabel("Fixed booking").isChecked()).toBe(true);
    await frame.getByLabel("Booked for").fill("20:30");
    await click("Save stop");
    await frame.getByRole("button", { name: "Kyoto National Museum at 20:30" }).waitFor();
    await frame.locator(".timeline").getByText("Kyoto National Museum").scrollIntoViewIfNeeded();
    await shot("fixed-stop");
  },
  30000,
);
