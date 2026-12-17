import { expect, test, type ElectronApplication, type Locator } from "@playwright/test";
import { sendCliRequest } from "@dohc/cli/client";
import { CLI_PROTOCOL_VERSION } from "@dohc/cli/protocol";
import { parseDatasetDefinition } from "@dohc/security-contract/dataset";
import { generateDatasetOperations } from "@dohc/security-contract/dataset-operations";
import { APP_PUBLISH_VERSION } from "@dohc/workspace-contracts/file-version";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { launchDesktopApp } from "./helpers/desktopApp";
import {
  cleanupDesktopWorkspace,
  createCanvas,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  placeCanvasApp,
  waitForWorkspaceFile,
  writeWorkspaceFiles,
} from "./helpers/workspace";

const appRoot = "orders";
const datasetPath = `${appRoot}/data/dataset.json`;
// Each visitor's orders are theirs alone: the create stamps the caller, and the read keeps only theirs.
const descriptor = {
  formatVersion: 2,
  datasetId: "c0020000-0000-4000-8000-000000000001",
  name: "Orders",
  tables: [
    {
      name: "Orders",
      sqlName: "orders",
      primaryKey: "id",
      fields: [
        { name: "ID", sqlColumn: "id", type: "text", required: true, unique: true },
        { name: "Item", sqlColumn: "item", type: "text", required: true },
        { name: "Placed by", sqlColumn: "placed_by", type: "text" },
      ],
    },
  ],
  operations: [
    {
      name: "place",
      label: "Place",
      table: "orders",
      kind: "create",
      access: "link",
      readOnly: false,
      fields: ["item"],
      rowStamp: { field: "placed_by", value: "caller.id" },
    },
    {
      name: "mine",
      label: "Mine",
      table: "orders",
      kind: "read",
      access: "link",
      readOnly: true,
      fields: ["id", "item"],
      rowFilter: { field: "placed_by", equals: "caller.id" },
    },
  ],
};
const definition = parseDatasetDefinition(descriptor, { descriptorPath: datasetPath });
const ITEM = definition.tables[0]!.fields.find(
  (field) => "sqlColumn" in field && field.sqlColumn === "item",
)!.fieldId;
// An ordinary app on dohc/app: it says who signed in, lists their orders, and orders from a click.
const appSource = `
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { AppBackendError, AppProvider, useApp, useAppUser } from "dohc/app";
const code = (error: unknown) =>
  error instanceof AppBackendError ? (error.refusal?.code ?? String(error.status)) : "failed";
function Orders() {
  const app = useApp();
  const { user, canSignIn, signIn, signOut } = useAppUser();
  const [note, setNote] = useState("");
  const [items, setItems] = useState("");
  const refresh = async () => {
    try {
      const mine = await app.read<{ rows: { values: Record<string, string> }[] }>("mine", {});
      setItems(mine.rows.map((row) => row.values["${ITEM}"]).sort().join(",") || "none");
    } catch (error) {
      setItems(code(error));
    }
  };
  useEffect(() => {
    if (user !== undefined) void refresh();
  }, [user]);
  const order = async () => {
    try {
      const item = (document.getElementById("item") as HTMLInputElement).value;
      await app.invoke("place", { values: { "${ITEM}": item } });
      setNote("Ordered");
      await refresh();
    } catch (error) {
      setNote(code(error));
    }
  };
  if (user === undefined) return <p id="who">Loading</p>;
  return (
    <main>
      <h1>Orders</h1>
      <p id="who">{user ? "Signed in as " + user.email : canSignIn ? "Signed out" : "No sign-in"}</p>
      <input id="item" defaultValue="Tea" />
      <button id="order" onClick={() => void order()}>Order</button>
      {user ? (
        <button id="sign-out" onClick={() => void signOut()}>Sign out</button>
      ) : (
        <button id="sign-in" onClick={() => void signIn()}>Sign in</button>
      )}
      <p id="note">{note}</p>
      <p id="items">{items}</p>
    </main>
  );
}
createRoot(document.getElementById("root")!).render(<AppProvider><Orders /></AppProvider>);
`;

test("@apps previews a sign-in app as each share link visitor, offline, from the owner's tab", async () => {
  test.setTimeout(300_000);
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const shotDir = process.env.DOHC_PROOF_SCREENSHOT_DIR;
  try {
    await writeWorkspaceFiles(workspace, [
      {
        path: `${appRoot}/app.publish.json`,
        contents: JSON.stringify({
          version: APP_PUBLISH_VERSION,
          signIn: true,
          entryPath: "app.tsx",
          datasets: {
            orders: { kind: "dataset", datasetPath, operations: ["place", "mine"] },
          },
        }),
      },
      { path: `${appRoot}/app.tsx`, contents: appSource },
      { path: datasetPath, contents: JSON.stringify(descriptor, null, 2) },
      {
        path: `${appRoot}/data/schema.sql`,
        contents:
          "CREATE TABLE orders(id TEXT PRIMARY KEY NOT NULL,item TEXT NOT NULL,placed_by TEXT,_record_version INTEGER NOT NULL DEFAULT 1);\n",
      },
      { path: `${appRoot}/data/operations.js`, contents: generateDatasetOperations(definition) },
    ]);
    if (shotDir) await mkdir(shotDir, { recursive: true });
    desktop = await launchDesktopApp({ workspace });
    const { page, app: electronApp } = desktop;
    const { workspaceId } = await openWorkspaceFromFirstRun(page, workspace);
    for (const path of [`${appRoot}/app.publish.json`, `${appRoot}/app.tsx`, datasetPath])
      await waitForWorkspaceFile(page, workspaceId, path);

    // An agent stages the app, and the owner's Review says its link's visitors can sign in.
    const staged = (await sendCliRequest(
      {
        protocolVersion: CLI_PROTOCOL_VERSION,
        verb: "appPublication",
        args: {
          cwd: workspace.rootPath,
          actor: "agent",
          request: { action: "stage", workspaceId, appRoot },
        },
      } as Parameters<typeof sendCliRequest>[0],
      { stateDir: workspace.homeDir },
    )) as { kind: string };
    expect(staged.kind).toBe("staged");
    // On a canvas, the staged app waits for App access and offers no way to open it directly.
    await createCanvas(page);
    const widget = await placeCanvasApp(page, appRoot);
    await expect(widget.getByTestId("app-view-unapproved")).toContainText(
      "Choose what this app can use before it opens.",
    );
    for (const name of ["Allow and open", "Open app"])
      await expect(widget.getByRole("button", { name, exact: true })).toHaveCount(0);
    await widget.getByTestId("app-view-review").click();
    const dialog = page.getByTestId("app-publication-dialog");
    const signInRow = dialog.getByTestId("app-access-sign-in");
    await expect(signInRow).toContainText(
      "People who open a share link can sign in with their email address.",
    );
    if (shotDir) {
      await signInRow.scrollIntoViewIfNeeded();
      await dialog.screenshot({ path: join(shotDir, "review-sign-in.png") });
    }
    await dialog.getByTestId("staged-app-approve").click();
    await expect(dialog).toBeHidden({ timeout: 30_000 });

    const app = appFrame(widget, electronApp);
    // The owner runs the app as themself: no sign-in, and every order.
    await expect.poll(() => app.text("#who"), { timeout: 30_000 }).toBe("No sign-in");
    await expect.poll(() => app.text("#items")).toBe("none");

    // View as lives in the widget's … menu, and a bar names the visitor while one is chosen.
    const modeBar = widget.getByTestId("canvas-app-mode-bar");
    const viewAs = async () => {
      await widget.getByRole("button", { name: "Widget settings", exact: true }).click();
      return (label: string) => page.getByRole("menuitemradio", { name: label, exact: true });
    };
    const choose = async (label: "You" | "Signed-out visitor" | "Visitor A" | "Visitor B") => {
      await (await viewAs())(label).click();
      if (label === "You") await expect(modeBar).toBeHidden();
      else await expect(modeBar).toContainText(`Viewing as ${label}`);
    };
    const entry = await viewAs();
    await expect(entry("You")).toHaveAttribute("aria-checked", "true");
    for (const label of ["Signed-out visitor", "Visitor A", "Visitor B"])
      await expect(entry(label)).toHaveAttribute("aria-checked", "false");
    if (shotDir) await page.screenshot({ path: join(shotDir, "view-as-menu.png") });
    await page.keyboard.press("Escape");
    await expect(modeBar).toBeHidden();

    // Visitor A orders tea and sees only their own order.
    await choose("Visitor A");
    await expect
      .poll(() => app.text("#who"), { timeout: 30_000 })
      .toBe("Signed in as visitor-a@example.com");
    await expect.poll(() => app.text("#items")).toBe("none");
    await app.fill("#item", "Tea");
    await app.click("#order");
    await expect.poll(() => app.text("#items")).toBe("Tea");

    // Visitor B doesn't see Visitor A's order, and orders cake.
    await choose("Visitor B");
    await expect
      .poll(() => app.text("#who"), { timeout: 30_000 })
      .toBe("Signed in as visitor-b@example.com");
    await expect.poll(() => app.text("#items")).toBe("none");
    await app.fill("#item", "Cake");
    await app.click("#order");
    await expect.poll(() => app.text("#items")).toBe("Cake");
    if (shotDir) await page.screenshot({ path: join(shotDir, "visitor-b.png") });

    // The app's own Sign out opens the tab again signed out, where ordering needs a sign-in.
    await app.click("#sign-out");
    await expect(modeBar).toContainText("Viewing as Signed-out visitor", { timeout: 30_000 });
    await expect.poll(() => app.text("#who"), { timeout: 30_000 }).toBe("Signed out");
    await expect.poll(() => app.text("#items")).toBe("sign_in_required");
    await app.click("#order");
    await expect.poll(() => app.text("#note")).toBe("sign_in_required");

    // Its Sign in switches to Visitor A, with no code.
    await app.click("#sign-in");
    await expect(modeBar).toContainText("Viewing as Visitor A", { timeout: 30_000 });
    await expect
      .poll(() => app.text("#who"), { timeout: 30_000 })
      .toBe("Signed in as visitor-a@example.com");
    await expect.poll(() => app.text("#items")).toBe("Tea");

    // Back as the owner, the Collection holds both visitors' orders.
    await choose("You");
    await expect.poll(() => app.text("#who"), { timeout: 30_000 }).toBe("No sign-in");
    await expect.poll(() => app.text("#items")).toBe("Cake,Tea");
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

/** Reads and drives the app inside the widget's sandboxed frame, which Playwright can't reach. */
function appFrame(widget: Locator, electronApp: ElectronApplication) {
  const run = async (script: string) => {
    const view = widget.getByTestId("app-view-webview");
    const guestId = await view.evaluate((element) =>
      (element as HTMLElement & { getWebContentsId(): number }).getWebContentsId(),
    );
    return electronApp.evaluate(
      async ({ webContents }, input) => {
        const frame = webContents
          .fromId(input.guestId)
          ?.mainFrame.framesInSubtree.find((child) => child.url === "about:srcdoc");
        // A click counts as the person's own, as the app's sign-in and sign-out need.
        return frame ? frame.executeJavaScript(input.script, true) : null;
      },
      { guestId, script },
    ) as Promise<string | null>;
  };
  return {
    text: (selector: string) =>
      run(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? null`).catch(
        () => null,
      ),
    fill: (selector: string, value: string) =>
      run(`document.querySelector(${JSON.stringify(selector)}).value = ${JSON.stringify(value)}`),
    click: (selector: string) => run(`document.querySelector(${JSON.stringify(selector)}).click()`),
  };
}
