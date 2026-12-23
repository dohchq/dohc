import { Layout, type WidgetBounds } from "@dohc/workspace-contracts/canvas";
import { expect, test } from "@playwright/test";
import { cp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  BOOKINGS,
  demoOperationId,
  GUESTS,
  type DemoCollection,
} from "../../site/src/demoCollection";
import { DEMO_PAGES, DEMO_WORKSPACE_NAME } from "../../site/src/demoWorkspace";
import { DEFAULT_USER_SETTINGS } from "../src/settings/userSettings";
import { USER_SETTINGS_FILE } from "../src/settings/userSettingsStore";
import { desktopRoot, launchDesktopApp } from "./helpers/desktopApp";
import { runDohcCli, waitForCliEndpoint } from "./helpers/dohcCli";
import {
  cameraStill,
  canvasWidget,
  cleanupDesktopWorkspace,
  createCanvas,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  waitForWorkspaceFile,
  widgetMenu,
  writeWorkspaceFiles,
} from "./helpers/workspace";

const SHOT_DIR = process.env.README_SHOT_DIR ?? "";
test.skip(SHOT_DIR === "", "set README_SHOT_DIR to capture the README screenshots");

type Desktop = Awaited<ReturnType<typeof launchDesktopApp>>;
type Theme = "light" | "dark";

const settledIn = (theme: Theme) =>
  `matchMedia("(prefers-color-scheme: dark)").matches === ${theme === "dark"} &&
  document.getAnimations().every((animation) => animation.playState !== "running" || animation.effect?.getTiming().iterations === Infinity)`;

async function setTheme(desktop: Desktop, theme: Theme): Promise<void> {
  // Playwright pins the window's color scheme. The app inside follows the system theme.
  await desktop.page.emulateMedia({ colorScheme: theme });
  await desktop.app.evaluate(({ nativeTheme }, value) => {
    nativeTheme.themeSource = value;
  }, theme);
  await desktop.page.evaluate(
    (value) => document.documentElement.setAttribute("data-theme", value),
    theme,
  );
  await expect.poll(() => desktop.page.evaluate(settledIn(theme))).toBe(true);
  await expect.poll(() => inApp(desktop, settledIn(theme))).toBe("true");
  await desktop.page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
}

async function inApp(desktop: Desktop, script: string): Promise<string | null> {
  return desktop.app.evaluate(async ({ webContents }, source) => {
    const guest = webContents
      .getAllWebContents()
      .find((contents) => contents.getType() === "webview");
    const frame = guest?.mainFrame.framesInSubtree.find((entry) => entry.url === "about:srcdoc");
    return frame ? String(await frame.executeJavaScript(source, true)) : null;
  }, script);
}

async function shoot(desktop: Desktop, theme: Theme): Promise<void> {
  await setTheme(desktop, theme);
  // Playwright's screenshot draws an app's frame at the wrong size.
  const png = await desktop.app.evaluate(async ({ BrowserWindow }) => {
    const image = await BrowserWindow.getAllWindows()[0]!.webContents.capturePage();
    return image.toPNG({ scaleFactor: Math.max(...image.getScaleFactors()) }).toString("base64");
  });
  await writeFile(join(SHOT_DIR, `desktop-${theme}.png`), Buffer.from(png, "base64"));
}

/** The website demo's Collection as a list this home can create, with the same field ids. */
function definitionOf({ path, description }: DemoCollection) {
  const folder = path.split("/")[0]!;
  return {
    formatVersion: 1,
    datasetId: description.datasetId,
    name: description.name,
    schemaPath: `${folder}/schema.sql`,
    operationsPath: `${folder}/operations.js`,
    tables: description.tables.map(({ tableId, name, fields }) => ({
      tableId,
      name,
      sqlName: "records",
      primaryKey: "id",
      fields: fields.map((field) => ({
        ...field,
        sqlColumn: field.generated ? "id" : `f_${field.fieldId.replaceAll("-", "")}`,
      })),
    })),
    operations: description.operations,
  };
}

// Leaves the garage and the sky of the Lakeside style in view.
const BOUNDS = {
  planner: { x: 0, y: 0, width: 360, height: 600 },
  guests: { x: 380, y: 0, width: 494, height: 264 },
  room: { x: 380, y: 288, width: 494, height: 312 },
  plan: { x: 894, y: 0, width: 306, height: 250 },
} satisfies Record<string, WidgetBounds>;

test("@readme-shots capture the README screenshots", async () => {
  test.setTimeout(300_000);
  await mkdir(SHOT_DIR, { recursive: true });
  const temp = await createTempWorkspace();
  const workspace = { ...temp, rootPath: join(temp.baseDir, DEMO_WORKSPACE_NAME) };
  let desktop: Desktop | null = null;
  try {
    await writeFile(
      join(workspace.homeDir, USER_SETTINGS_FILE),
      JSON.stringify({ ...DEFAULT_USER_SETTINGS, profile: { preferredName: "Sam" } }),
    );
    await cp(
      resolve(desktopRoot, "../site/src/demo-apps/trip-planner"),
      join(workspace.rootPath, "Trip planner"),
      { recursive: true },
    );
    await writeWorkspaceFiles(
      workspace,
      DEMO_PAGES.map(({ path, markdown }) => ({ path, contents: markdown })),
    );
    desktop = await launchDesktopApp({
      workspace,
      // Scrollbars show all the time on Windows and Linux.
      switches: ["--force-device-scale-factor=1.5", "--hide-scrollbars"],
    });
    const { page } = desktop;
    await desktop.app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      window.unmaximize();
      window.setContentSize(1280, 800);
    });
    const { workspaceId } = await openWorkspaceFromFirstRun(page, workspace);
    await waitForWorkspaceFile(page, workspaceId, "Trip planner/app.publish.json");
    await waitForCliEndpoint(workspace.homeDir);
    const cli = async (...args: string[]) =>
      JSON.parse((await runDohcCli(workspace, ["--json", ...args])).stdout);
    const dataset = (verb: string, input: object) =>
      cli("dataset", verb, JSON.stringify({ workspaceId, ...input }));

    // Each list keeps its rows in the order they are added.
    const seed = async (collection: DemoCollection) => {
      const definition = definitionOf(collection);
      expect(await dataset("create", { definition })).toMatchObject({ kind: "approved" });
      const { revision, revisionSha256 } = (
        await dataset("describe", { datasetPath: collection.path })
      ).dataset;
      const generated = collection.description.tables[0]!.primaryKeyFieldId;
      for (const { id, values } of collection.seed)
        await dataset("invoke", {
          datasetPath: collection.path,
          revision,
          revisionSha256,
          operationId: demoOperationId(collection, "create"),
          input: {
            values: Object.fromEntries(
              Object.entries(values).filter(
                ([field, value]) => field !== generated && value !== "",
              ),
            ),
          },
          idempotencyKey: `seed-${id}`,
        });
    };
    await Promise.all([seed(GUESTS), seed(BOOKINGS)]);

    await createCanvas(page);
    const folder = (await readdir(workspace.rootPath)).find((name) => name.startsWith("canvas-"))!;
    const layoutPath = join(workspace.rootPath, folder, "canvas.dohc.json");
    const place = async (path: string, bounds: WidgetBounds): Promise<{ link: string }> => {
      const { reference } = await cli("chat", "link", "--path", path);
      return cli("canvas", "place", "--bounds", JSON.stringify(bounds), "--", reference);
    };
    const planner = await place("Trip planner", BOUNDS.planner);
    const guests = await place("guests", BOUNDS.guests);
    await place("Trip plan.md", BOUNDS.plan);

    // The CLI cannot move the Room or name the canvas, so edit the file. Do it after the
    // placements, so none of them races this outside edit.
    await expect(page.locator(".cv-saving")).toBeEmpty();
    const layout = Layout.parse(JSON.parse(await readFile(layoutPath, "utf8")));
    for (const card of layout.cards) if (card.reference === "room") card.bounds = BOUNDS.room;
    await writeFile(
      layoutPath,
      JSON.stringify({ ...layout, title: DEMO_WORKSPACE_NAME, autoTitle: undefined }),
    );
    await expect(page.locator(".cv-tabs")).toContainText(DEMO_WORKSPACE_NAME);

    await runDohcCli(workspace, [
      "app",
      "stage",
      JSON.stringify({ workspaceId, appRoot: "Trip planner", agentLabel: "Nova" }),
      "--as-agent",
    ]);
    await widgetMenu(canvasWidget(page, "Trip planner"), "App access");
    const dialog = page.getByTestId("app-publication-dialog");
    await expect(dialog.getByTestId("staged-app-review-card")).toBeVisible();
    await dialog.getByTestId("staged-app-approve").click();
    await expect(dialog).toBeHidden();

    const asked = await cli(
      "chat",
      "post",
      layout.channelName,
      "--",
      "Can you make a planner from our guest list?",
    );
    await cli(
      "chat",
      "reply",
      asked.threadId,
      "--as-agent",
      "--agent",
      "Nova",
      "--",
      `Done. Tick Paid in ${planner.link} to update ${guests.link}.`,
    );

    await expect(canvasWidget(page, "Guests")).toContainText("Priya");
    await expect(canvasWidget(page, "Trip plan")).toContainText("Five of us in Lisbon");
    await expect(page.locator("[data-canvas-room]")).toContainText("Done. Tick Paid in");
    await expect
      .poll(() => inApp(desktop!, "document.body.innerText"))
      .toMatch(/3 of 5 deposits paid[^]*Sunset boat/);
    await page.getByRole("button", { name: "Canvas style", exact: true }).click();
    await page.getByRole("button", { name: "Lakeside", exact: true }).click();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    // The capture leaves out the window's own buttons, so drop the space Windows keeps for them.
    await page
      .locator(".cv-shell")
      .evaluate((shell) => shell.setAttribute("data-platform", "linux"));
    await page.getByRole("button", { name: "Fit to canvas" }).click();
    await cameraStill(page);
    // Opening the canvas again leaves no widget selected.
    await page.getByRole("button", { name: "All canvases", exact: true }).click();
    const list = page.getByRole("group", { name: "All canvases", exact: true });
    await list.getByRole("button", { name: DEMO_WORKSPACE_NAME }).click();
    await expect(list).toHaveCount(0);
    await expect(page.locator("[data-cv-active]")).toHaveCount(0);
    await page.mouse.move(640, 64);
    for (const theme of ["light", "dark"] as const) await shoot(desktop, theme);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
