import { activityPin, settingsNavPin, settingsSectionPin } from "../src/testPins";
import { DOCUMENT_END } from "./helpers/keys";
import { BUDGET, ITINERARY_MONTH, uiAuditSeed } from "./fixtures/uiAuditSeed";
import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";
import { launchDesktopApp } from "./helpers/desktopApp";
import {
  currentUiAuditBundles,
  readUiAuditBuildProvenance,
} from "../scripts/ui-audit-build-provenance.mjs";
import { expectedUiAuditShots, uiAuditSurfaces } from "../scripts/validate-ui-audit.mjs";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  explorerRow,
  openExplorerHome,
  openWorkspaceFromFirstRun,
  revealExplorerPath,
  writeWorkspaceFiles,
} from "./helpers/workspace";

// UI-audit harness (@ui-audit): captures every surface in uiAuditSurfaces in
// light and dark, as <surface>-light.png and <surface>-dark.png, for design
// passes. Not a regression test. Run it with `pnpm --filter desktop
// capture:ui-audit` on a clean commit; capture-ui-audit.mjs says where the
// screenshots go. Skipped unless UI_AUDIT_SHOT_DIR is set (including in CI).

const SHOT_DIR = process.env.UI_AUDIT_SHOT_DIR ?? "";
test.skip(SHOT_DIR === "", "set UI_AUDIT_SHOT_DIR to capture UI audit screenshots");
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const DESKTOP_ROOT = resolve(REPO_ROOT, "apps/desktop");
const CAPTURE_MANIFEST = "ui-audit-capture.json";

type UiAuditBundles = {
  mainTreeSha256: string;
  preloadTreeSha256: string;
  rendererTreeSha256: string;
  engineSha256: string;
};

type CaptureManifest = {
  schemaVersion: 1;
  state: "in-progress" | "complete";
  commit: string;
  startedAt: string;
  completedAt: string | null;
  build: {
    schemaVersion: 1;
    commit: string;
    builtAt: string;
    bundles: UiAuditBundles;
  };
  bundles: UiAuditBundles;
  shots: Array<{ name: string; sha256: string }>;
};

let activeCapture: CaptureManifest | null = null;

function git(args: string[]): string {
  return execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8" }).trim();
}

async function writeCaptureManifest(): Promise<void> {
  if (!activeCapture) throw new Error("UI audit capture is not active");
  await writeFile(
    join(SHOT_DIR, CAPTURE_MANIFEST),
    `${JSON.stringify(activeCapture, null, 2)}\n`,
    "utf8",
  );
}

const RICH_DOC = `---
status: In progress
owner: Sam
release: September launch
---

# Q3 product plan

dohc turns messy work into an inspectable workspace. This quarter we focus on
polish, collaboration, and making the editor feel effortless.

## Goals

- Ship the hybrid chats feed to beta users
- Reduce time-to-first-document under 30 seconds
- Make agent activity legible at a glance

## Workstreams

| Workstream | Owner | Status |
| --- | --- | --- |
| Editor polish | Sam | In progress |
| Sync relay | Agent | Shipping |
| Apps preview | Sam | Planned |

### Launch checklist

- [x] Draft announcement post
- [ ] Record demo walkthrough
- [ ] Invite first 20 beta users

> The magic is not hidden state. The magic is a shared text substrate that
> humans and agents can both inspect, edit, and trust.

Here is the capture hook we ship with the SDK:

\`\`\`ts
export async function capture(moment: Moment): Promise<void> {
  await engine.record(moment, { settle: "debounced" });
}
\`\`\`

See [[research/competitors]] for the landscape review and
[[notes/meeting-2026-07-08]] for the latest decisions.
`;

const MEETING_DOC = `# Weekly sync — 2026-07-08

Attendees: Sam, flagship agent

## Decisions

1. Warm paper palette ships this month
2. Slash menu gets grouped sections
3. Versions timeline moves to the right rail

## Notes

Discussed how the feed should read like a briefing, not a log. The agent
drafts, the human decides.
`;

const RESEARCH_DOC = `# Competitor landscape

## Notion

Strong template ecosystem, weak provenance. Blocks are opaque to agents.

## Obsidian

Local-first like us, but no agent affordances and no review gates.

## Linear

The taste benchmark: fast, opinionated, quietly branded.
`;

const CSV_FILE = `stage,count,conversion
Visited,4820,1.00
Signed up,1290,0.27
Created doc,860,0.18
Invited agent,340,0.07
`;

const LONG_FOLDER = "Kyoto spring trip working notes and drafts from every planning call";
const DAY_TITLES = Array.from(
  { length: 40 },
  (_, day) =>
    `Day ${day + 1} Arashiyama bamboo grove, Tenryu-ji garden and the slow river walk back to the station`,
);
const LONG_NAMED_PAGES = [
  {
    path: `${LONG_FOLDER}/Every day of the Kyoto trip, with bookings, tickets and the open questions.md`,
    contents: `# Every day\n\n${DAY_TITLES.map((title) => `- [[${title}]]`).join("\n")}\n`,
  },
  ...DAY_TITLES.map((title, day) => ({
    path: `${LONG_FOLDER}/${title}.md`,
    contents: `# ${title}\n\n${day > 0 ? `After [[${DAY_TITLES[day - 1]}]].` : "The first day."}\n`,
  })),
];

async function shot(page: Page, fileName: string): Promise<void> {
  if (!activeCapture) throw new Error("UI audit capture is not active");
  if (activeCapture.shots.some((shot) => shot.name === fileName)) {
    throw new Error(`duplicate UI audit screenshot: ${fileName}`);
  }
  const bytes = await page.screenshot({
    path: join(SHOT_DIR, fileName),
    animations: "disabled",
  });
  activeCapture.shots.push({
    name: fileName,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
  await writeCaptureManifest();
}

async function setTheme(page: Page, theme: "light" | "dark"): Promise<void> {
  await page.evaluate(async (value) => {
    document.documentElement.setAttribute("data-theme", value);
    // Force a style flush and wait two frames so the screenshot can't capture
    // stale compositor tiles of the (heavy) document pane under xvfb.
    void getComputedStyle(document.body).backgroundColor;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }, theme);
}

async function shoot(page: Page, surface: string): Promise<void> {
  if (!uiAuditSurfaces.includes(surface)) throw new Error(`unlisted UI audit surface: ${surface}`);
  await setTheme(page, "light");
  await shot(page, `${surface}-light.png`);
  await setTheme(page, "dark");
  await shot(page, `${surface}-dark.png`);
}

test("@ui-audit capture baseline screenshots", async () => {
  test.setTimeout(480_000);
  const captureCommit = git(["rev-parse", "HEAD"]);
  if (git(["status", "--porcelain"]) !== "") {
    throw new Error("commit the worktree before capturing UI audit evidence");
  }
  await mkdir(SHOT_DIR, { recursive: true });
  const bundles = currentUiAuditBundles(DESKTOP_ROOT);
  const build = readUiAuditBuildProvenance(DESKTOP_ROOT, captureCommit, bundles);
  activeCapture = {
    schemaVersion: 1,
    state: "in-progress",
    commit: captureCommit,
    startedAt: new Date().toISOString(),
    completedAt: null,
    build,
    bundles,
    shots: [],
  };
  await writeCaptureManifest();
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;

  try {
    await writeWorkspaceFiles(temp, [
      { path: "README.md", contents: "# workspace\n\nWelcome to dohc.\n" },
      { path: "notes/product-plan.md", contents: RICH_DOC },
      { path: "notes/meeting-2026-07-08.md", contents: MEETING_DOC },
      { path: "research/competitors.md", contents: RESEARCH_DOC },
      { path: "data/funnel.csv", contents: CSV_FILE },
      ...uiAuditSeed,
    ]);

    desktop = await launchDesktopApp({ workspace: temp });
    const page = desktop.page;

    const openFolder = page
      .getByTestId("workspace-manager")
      .getByRole("button", { name: "Open folder", exact: true });
    await openFolder.waitFor({ state: "visible", timeout: 8_000 });
    await shoot(page, "01-first-run");
    await openWorkspaceFromFirstRun(page, temp);

    await expect(explorerRow(page, "notes")).toBeVisible();
    await shoot(page, "02-shell-explorer");

    await explorerRow(page, "notes").click();
    await explorerRow(page, "notes/product-plan.md").click();
    const editor = page.getByTestId("markdown-editor");
    await expect(editor.locator("table")).toBeVisible({ timeout: 20_000 });
    await expect(editor.getByText("export async function capture")).toBeVisible();
    await shoot(page, "03-editor-doc");

    const paragraph = editor.getByText("dohc turns messy work", { exact: false });
    await paragraph.click({ clickCount: 3 });
    await expect(page.locator(".dohc-bubble-menu")).toBeVisible();
    await shoot(page, "05-editor-bubble-menu");

    await editor.click();
    await page.keyboard.press(DOCUMENT_END);
    await page.keyboard.press("Enter");
    await page.keyboard.type("/");
    await expect(page.locator(".dohc-slash-menu")).toBeVisible();
    await shoot(page, "06-editor-slash-menu");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Backspace");

    await page.getByTestId(activityPin("search")).click();
    await page.getByTestId("search-input").fill("agent");
    await expect(page.getByTestId("search-result-row").first()).toBeVisible({ timeout: 10_000 });
    await shoot(page, "07-search");

    await page.getByTestId(activityPin("chats")).click();
    await expect(page.getByTestId("chats-view")).toBeVisible();
    await shoot(page, "08-chats");
    // Back to Search so later shots keep their earlier composition.
    await page.getByTestId(activityPin("search")).click();

    await page.getByTestId(activityPin("graph")).click();
    await expect(page.getByTestId("graph-file-row").first()).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("graph-canvas")).toHaveAttribute("data-settled", "true", {
      timeout: 10_000,
    });
    await shoot(page, "09-graph");

    await page.getByTestId(activityPin("history")).click();
    await expect(page.getByTestId("engine-moment-open").first()).toBeVisible({ timeout: 10_000 });
    await shoot(page, "10-history");

    // Slots 04, 11, 12 and 17 stay vacant so later names match earlier runs.

    await page.keyboard.press("ControlOrMeta+k");
    await expect(page.getByTestId("command-palette")).toBeVisible();
    await shoot(page, "13-command-palette");
    await page.keyboard.press("Escape");

    await page.keyboard.press("ControlOrMeta+p");
    await expect(page.getByTestId("quick-open")).toBeVisible();
    await shoot(page, "14-quick-open");
    await page.keyboard.press("Escape");

    const settings = page.getByTestId("settings-dialog");
    await page.getByTestId(activityPin("settings")).click();
    await expect(page.locator('[data-testid^="settings-section-"]').first()).toBeVisible();
    await shoot(page, "15-settings");
    await page.keyboard.press("Escape");
    await expect(settings).toHaveCount(0);

    await page.getByTestId(activityPin("explorer")).click();
    await explorerRow(page, "data").click();
    await explorerRow(page, "data/funnel.csv").click();
    await expect(page.getByTestId("csv-cell").first()).toBeVisible({ timeout: 10_000 });
    await shoot(page, "16-csv");

    await page.keyboard.press("ControlOrMeta+n");
    await expect(page.getByLabel("Page title")).toBeFocused();
    await shoot(page, "18-new-page");
    await page.keyboard.press("ControlOrMeta+w");

    await page.getByTestId(activityPin("settings")).click();
    await page.getByTestId(settingsNavPin("appearance")).click();
    await expect(page.getByTestId(settingsSectionPin("appearance"))).toBeVisible();
    await shoot(page, "19-settings-appearance");
    await page.keyboard.press("Escape");
    await expect(settings).toHaveCount(0);

    await revealExplorerPath(page, "notes/product-plan.md");
    await explorerRow(page, "notes/product-plan.md").click();
    await expect(editor).toBeVisible({ timeout: 20_000 });
    await page.getByTestId("properties-panel").waitFor({ state: "visible", timeout: 5_000 });
    const propertyKeys = page.getByTestId("property-key");
    await expect(propertyKeys).toHaveCount(3);
    const propertyNames = await propertyKeys.evaluateAll((inputs) =>
      inputs.map((input) => (input as HTMLInputElement).value),
    );
    const statusIndex = propertyNames.indexOf("status");
    expect(statusIndex).toBeGreaterThanOrEqual(0);
    await expect(page.getByTestId("property-value").nth(statusIndex)).toHaveValue("In progress");
    await shoot(page, "20-properties-panel");

    await revealExplorerPath(page, "Itinerary");
    await expect(explorerRow(page, "Itinerary")).toHaveAttribute("data-collection", "true");
    await explorerRow(page, "Itinerary").click();
    const view = (name: string) =>
      page.getByTestId("collection-view-switcher").getByRole("button", { name, exact: true });
    await expect(page.getByRole("button", { name: "Open Kaiseki dinner" })).toBeVisible({
      timeout: 20_000,
    });
    await shoot(page, "21-collection-table");
    await view("Board").click();
    await expect(page.locator('[role="listitem"][aria-label="Kaiseki dinner"]')).toBeVisible();
    await shoot(page, "22-collection-board");
    await view("Calendar").click();
    const calendar = page.locator(".dohc-collection-calendar");
    const month = calendar.getByText(ITINERARY_MONTH, { exact: true });
    const goToMonth = calendar.getByRole("button", { name: `Go to ${ITINERARY_MONTH}` });
    await expect(calendar.locator(".rbc-month-view")).toBeVisible();
    await expect(month.or(goToMonth)).toBeVisible();
    await shoot(page, "23-collection-calendar-opened");
    if (await goToMonth.isVisible()) await goToMonth.click();
    await expect(month).toBeVisible();
    await expect(calendar.locator(".rbc-event").filter({ hasText: "Tea ceremony" })).toBeVisible();
    await shoot(page, "24-collection-calendar-records");

    // The text menu (cut, copy, spelling) is a native menu that page
    // screenshots cannot show; the Explorer's own menu stands in for it.
    const explorerMenu = page.getByTestId("explorer-menu");
    await revealExplorerPath(page, "Trip to Kyoto.md");
    await explorerRow(page, "Trip to Kyoto.md").click({ button: "right" });
    await expect(explorerMenu.getByRole("menuitem").first()).toBeFocused();
    await shoot(page, "25-explorer-menu");
    await page.getByTestId("explorer-menu-item-share").click();
    const share = page.getByTestId("share-dialog");
    await expect(share.getByTitle("Trip to Kyoto.md")).toBeVisible();
    await shoot(page, "26-share-dialog");
    await page.keyboard.press("Escape");
    await expect(share).toHaveCount(0);

    await revealExplorerPath(page, "Packing list.md");
    await explorerRow(page, "Packing list.md").click({ button: "right" });
    await explorerMenu.getByRole("menuitem", { name: "Delete" }).click();
    const toast = page.getByTestId("workspace-shell-notice").filter({ hasText: "Packing list" });
    await expect(toast.getByRole("button", { name: "Undo" })).toBeVisible();
    // A pointer over a toast keeps it from fading while both themes are shot.
    await toast.hover();
    await shoot(page, "27-toast");
    await page.getByTestId("notice-center-toggle").click();
    const notices = page.getByRole("dialog", { name: "Notices", exact: true });
    const deleted = notices
      .locator("[data-notice-row]")
      .filter({ hasText: "Deleted Packing list" });
    await expect(deleted).toBeVisible();
    await shoot(page, "28-notices");
    await page.getByTestId("notice-center-toggle").click();
    await toast.getByRole("button", { name: "Dismiss workspace notice" }).click();
    await expect(toast).toHaveCount(0);
    await expect(notices).toHaveCount(0);

    await writeWorkspaceFiles(temp, [
      { path: "Budget.md", contents: BUDGET.replace("¥25,000 | ¥100,000", "¥30,000 | ¥120,000") },
    ]);
    await page.getByTestId(activityPin("history")).click();
    const budgetMoment = page
      .locator('[data-testid="engine-moment-open"][data-moment-path="Budget.md"]')
      .first();
    // Until History records the write, the newest Budget moment is the seed's.
    await expect(async () => {
      await budgetMoment.click();
      await expect(page.getByTestId("engine-diff-lines")).toContainText("¥120,000", {
        timeout: 1_000,
      });
    }).toPass({ timeout: 20_000 });
    await shoot(page, "29-history-diff");

    await page.keyboard.press("ControlOrMeta+k");
    await page.keyboard.type("all versions");
    await page
      .getByTestId("command-palette")
      .getByRole("option", { name: "Show all versions", exact: true })
      .click();
    const versions = page.getByTestId("versions-page");
    await expect(
      versions.getByTestId("versions-page-empty").or(versions.getByTestId("versions-page-list")),
    ).toBeVisible();
    await shoot(page, "30-versions");

    await page.getByTestId(activityPin("settings")).click();
    for (const [section, surface] of [
      ["agents", "32-settings-agents"],
      ["cloud", "33-settings-sync"],
    ]) {
      await page.getByTestId(settingsNavPin(section)).click();
      await expect(page.getByTestId(settingsSectionPin(section))).toBeVisible();
      await shoot(page, surface);
    }
    await page.keyboard.press("Escape");
    await expect(settings).toHaveCount(0);

    await openExplorerHome(page);
    await page.getByTestId("explorer-apps-add").click();
    await expect(page.locator('[data-testid="sites-row"][data-root="new-app"]')).toBeVisible({
      timeout: 20_000,
    });
    await page.getByTestId("app-view-review").click({ timeout: 20_000 });
    const review = page.getByTestId("app-publication-dialog");
    await expect(review.getByTestId("app-publication-approve")).toBeEnabled({ timeout: 20_000 });
    await shoot(page, "31-app-review");
    await page.keyboard.press("Escape");
    await expect(review).toHaveCount(0);

    await writeWorkspaceFiles(temp, [
      {
        path: "Broken app/app.publish.json",
        contents: `${JSON.stringify({ version: 1, entryPath: "src/App.tsx" })}\n`,
      },
      { path: "Broken app/src/App.tsx", contents: "export {};\n" },
    ]);
    const brokenApp = page.locator('[data-testid="sites-row"][data-root="Broken app"]');
    await expect(brokenApp).toBeVisible({ timeout: 20_000 });
    await brokenApp.click();
    await page.locator('[data-testid="app-view-review"]:visible').click({ timeout: 20_000 });
    await expect(review.getByTestId("app-access-retry")).toBeVisible({ timeout: 20_000 });
    await shoot(page, "34-app-review-failed");
    await page.keyboard.press("Escape");
    await expect(review).toHaveCount(0);

    await revealExplorerPath(page, "README.md");
    await explorerRow(page, "README.md").click();
    await page.getByTestId(activityPin("graph")).click();
    await expect(page.getByTestId("graph-file-row")).toHaveCount(1, { timeout: 10_000 });
    await expect(page.getByTestId("graph-canvas")).toHaveAttribute("data-settled", "true", {
      timeout: 10_000,
    });
    await shoot(page, "35-graph-one");

    await writeWorkspaceFiles(temp, LONG_NAMED_PAGES);
    await page.getByTestId("graph-open-tab").click();
    const graphPage = page.locator('[data-testid="graph-view"][data-variant="page"]');
    await expect(graphPage.getByTestId("graph-doc-count")).toContainText(/^[4-9]\d items/, {
      timeout: 20_000,
    });
    await expect(graphPage.getByTestId("graph-canvas")).toHaveAttribute("data-settled", "true", {
      timeout: 20_000,
    });
    await graphPage.getByTestId("graph-canvas").focus();
    await page.keyboard.press("ArrowRight");
    await expect(graphPage.getByTestId("graph-focused-node")).not.toHaveText("");
    await shoot(page, "36-graph-many");

    await page.keyboard.press("ControlOrMeta+p");
    await page.keyboard.type("arashiyama");
    await expect(page.getByTestId("quick-open").getByRole("option").first()).toBeVisible();
    await shoot(page, "37-quick-open-long");
    await page.keyboard.press("Escape");

    await page.keyboard.press("ControlOrMeta+k");
    const third = page.getByTestId("command-palette").getByRole("option").nth(2);
    const box = await third.boundingBox();
    if (!box) throw new Error("the third command has no box");
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 4 });
    await expect(third).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowUp");
    await expect(page.getByTestId("command-palette").getByRole("option").first()).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await shoot(page, "38-command-palette-pointer");
    await page.keyboard.press("Escape");
    if (git(["rev-parse", "HEAD"]) !== captureCommit || git(["status", "--porcelain"]) !== "") {
      throw new Error("the worktree changed during the UI audit capture");
    }
    const capturedShots = activeCapture.shots.map((entry) => entry.name).sort();
    const expectedShots = [...expectedUiAuditShots].sort();
    if (
      capturedShots.length !== expectedShots.length ||
      capturedShots.some((name, index) => name !== expectedShots[index])
    ) {
      throw new Error("the UI audit capture did not produce every required screenshot");
    }
    activeCapture.state = "complete";
    activeCapture.completedAt = new Date().toISOString();
    await writeCaptureManifest();
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
    activeCapture = null;
  }
});
