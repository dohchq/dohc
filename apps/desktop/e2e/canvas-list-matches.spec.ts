import { expect, test, type Locator } from "@playwright/test";
import { APP_PUBLISH_VERSION } from "@dohc/workspace-contracts/file-version";
import { datasetDefinitionFromDrafts } from "../src/renderer/collections/datasetDefinitionFromDrafts";
import { appFrame } from "./helpers/appFrame";
import { createRecord } from "./helpers/dataCollection";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import {
  cameraStill,
  canvasWidget,
  cleanupDesktopWorkspace,
  createCanvas,
  createCanvasList,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  placeCanvasApp,
  writeWorkspaceFiles,
} from "./helpers/workspace";

test("an approved app finds other lists it can use without taking access to them", async () => {
  test.setTimeout(120_000);
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    await writeWorkspaceFiles(workspace, [
      {
        path: "roll-call/dohc.json",
        contents: JSON.stringify({ version: 1, type: "app", title: "Roll call" }),
      },
      {
        path: "roll-call/app.publish.json",
        contents: JSON.stringify({
          version: APP_PUBLISH_VERSION,
          entryPath: "app.tsx",
          inputs: ["app.tsx"],
          dataset: {
            kind: "dataset",
            datasetPath: "Choir/dataset.json",
            fieldNames: true,
            operations: ["records.list"],
          },
        }),
      },
      {
        path: "roll-call/app.tsx",
        contents: `
import { createRoot } from "react-dom/client";
import { AppProvider, useDatasetQuery } from "dohc/app";
function Guests() {
  const { data } = useDatasetQuery<{rows: {values:{Name:string}}[]}>("records.list");
  return <main>{data?.rows.map(row => row.values.Name).join(", ")}</main>;
}
createRoot(document.getElementById("root")!).render(<AppProvider><Guests /></AppProvider>);
`,
      },
    ]);
    desktop = await launchDesktopApp({ workspace });
    const { page, app } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    for (const [name, person] of [
      ["Choir", "Amira"],
      ["Orchestra", "David"],
    ] as const) {
      await createCanvas(page);
      const table = await createCanvasList(page, name);
      await createRecord(table, person);
      await page.keyboard.press("Escape");
      await expect(table.getByText(person, { exact: true })).toBeVisible();
    }
    await createCanvasList(page, "Tour", "Calendar");
    await createCanvas(page);
    const original = await placeCanvasApp(page, "roll-call");
    const allow = (widget: Locator) =>
      widget.getByRole("button", { name: "Allow and open", exact: true });
    const guests = (widget: Locator) =>
      appFrame(widget.getByTestId("app-view-webview"), app).text("main");
    await expect(allow(original)).toBeVisible();
    await allow(original).click();
    await expect.poll(() => guests(original)).toBe("Amira");
    await cameraStill(page);
    await expect(
      original.getByRole("button", { name: "1 matching list", exact: true }),
    ).toBeVisible();
    // A tool creates another compatible list without taking focus from the running app.
    const quartet = datasetDefinitionFromDrafts({
      name: "Quartet",
      schemaPath: "Quartet/schema.sql",
      operationsPath: "Quartet/operations.js",
      fields: [{ name: "Name", type: "text", required: false, unique: false }],
    });
    await page.evaluate(async (request) => {
      const api = window.dohcDesktop!;
      const { workspaceId } = (await api.getWorkspaceRegistry()).workspaces[0]!;
      const result = await api.dataset({
        workspaceId,
        action: "create",
        definition: JSON.parse(request),
      });
      if (result.kind !== "approved") throw Error(result.kind);
    }, JSON.stringify(quartet));
    const matches = original.getByRole("button", { name: "2 matching lists" });
    await expect(matches).toBeVisible();
    await page.screenshot({ path: test.info().outputPath("matches.png"), scale: "css" });
    await matches.click();
    const dialog = page.getByRole("dialog", { name: "Use with another list" });
    await expect(dialog.getByRole("radio")).toHaveCount(2);
    await expect(dialog).not.toContainText("Tour");
    await dialog.getByRole("radio", { name: /Orchestra/ }).check();
    await dialog.getByRole("button", { name: "Copy and review access" }).click();
    const copy = canvasWidget(page, "Roll call · Orchestra");
    await expect(copy.getByTestId("app-access")).toContainText("Orchestra");
    await expect(copy.getByTestId("app-view-webview")).toHaveCount(0);
    await allow(copy).click();
    await expect.poll(() => guests(copy)).toBe("David");
    await expect.poll(() => guests(original)).toBe("Amira");
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
