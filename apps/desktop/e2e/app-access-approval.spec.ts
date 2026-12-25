import { expect, test } from "@playwright/test";
import { cp, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { desktopRoot, launchDesktopApp } from "./helpers/desktopApp";
import { runDohcCli, type DohcCliFailure } from "./helpers/dohcCli";
import {
  cleanupDesktopWorkspace,
  createCanvas,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  placeCanvasApp,
  waitForWorkspaceFile,
  widgetMenu,
} from "./helpers/workspace";

const APP = "personal-control-tower";

test("@app-backend-local an agent can't widen an app, and App access shows what it may use now", async ({}, info) => {
  test.setTimeout(240_000);
  const workspace = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  const file = (path: string) => join(workspace.rootPath, APP, path);
  const saveManifest = async (operations: string[]) => {
    const manifest = JSON.parse(await readFile(file("app.publish.json"), "utf8"));
    manifest.datasets.expenses.operations = operations;
    await writeFile(file("app.publish.json"), JSON.stringify(manifest, null, 2));
  };
  try {
    await cp(resolve(desktopRoot, "../../examples", APP), join(workspace.rootPath, APP), {
      recursive: true,
    });
    await saveManifest(["listExpenses"]);
    desktop = await launchDesktopApp({ workspace });
    const { page } = desktop;
    const { workspaceId } = await openWorkspaceFromFirstRun(page, workspace);
    for (const path of ["app.publish.json", "index.tsx", "expenses/dataset.json"])
      await waitForWorkspaceFile(page, workspaceId, `${APP}/${path}`);
    await createCanvas(page);
    const widget = await placeCanvasApp(page, APP);
    const app = async (action: string, input: object = {}) =>
      JSON.parse(
        (
          await runDohcCli(workspace, [
            "app",
            action,
            JSON.stringify({ workspaceId, ...input }),
            "--as-agent",
            "--json",
          ])
        ).stdout,
      );
    const approveAsAgent = async () => {
      const { approvalId, candidateDigest } = await app("prepareLocal", { appRoot: APP });
      return app("approve", { approvalId, candidateDigest });
    };
    const dialog = page.getByTestId("app-publication-dialog");
    const active = dialog.getByTestId("app-access");
    const pending = dialog.getByTestId("app-access-pending");
    const openAccess = () => widgetMenu(widget, "App access");
    const closeAccess = async () => {
      await dialog.getByRole("button", { name: "Close" }).click();
      await expect(dialog).toBeHidden();
    };
    /** The widget reopens an approved app, which closes any menu, so each step waits for the version it approved. */
    /** What dohc keeps about apps that wait, which a restart reads again. */
    const appNotices = () =>
      page.evaluate(async () =>
        (await window.dohcDesktop!.listNotices({})).notices
          .filter((notice) => notice.kind === "app-waits")
          .map((notice) => notice.body),
      );
    const waitForVersion = (title: string) =>
      expect
        .poll(
          () =>
            desktop!.app.evaluate(async ({ webContents }) => {
              const texts = await Promise.all(
                webContents
                  .getAllWebContents()
                  .filter((contents) => contents.getType() === "webview")
                  .flatMap((contents) => contents.mainFrame.framesInSubtree)
                  .map((frame) =>
                    frame.executeJavaScript("document.body.innerText").catch(() => ""),
                  ),
              );
              return texts.join("\n");
            }),
          { timeout: 30_000 },
        )
        .toContain(title);
    const waits = page.getByTestId("workspace-shell-notice").filter({ hasText: "waits for you" });
    /** The whole window, for the notice in both themes. */
    const shots = async (name: string) => {
      for (const theme of ["dark", "light"]) {
        await page.evaluate((value) => {
          document.documentElement.dataset.theme = value;
        }, theme);
        await page.screenshot({
          path: info.outputPath(`${name}-${theme}.png`),
          animations: "disabled",
        });
      }
    };
    const shot = (name: string) => dialog.screenshot({ path: info.outputPath(`${name}.png`) });

    await test.step("The person approves the app", async () => {
      await app("stage", { appRoot: APP });
      await openAccess();
      await dialog.getByTestId("staged-app-approve").click();
      await expect(dialog).toBeHidden({ timeout: 30_000 });
      await waitForVersion("Control Tower");
    });

    await test.step("An agent's wider version waits, apart from what the app may use", async () => {
      await saveManifest(["listExpenses", "deleteExpense"]);
      const refusal = await approveAsAgent().then(
        () => "approved",
        (error: DohcCliFailure) => error.stdout + error.stderr,
      );
      expect(refusal).toContain("deleteExpense");
      expect(refusal).toContain("waiting for a person to approve it in dohc");
      // The person hears it too, once, and it opens the card.
      await expect(waits).toContainText(`${APP} waits for you`);
      await expect(waits).toContainText('It asks to run "deleteExpense" in Expenses.');
      await shots("0-notice");
      await waits.getByRole("button", { name: "Dismiss workspace notice" }).click();
      await approveAsAgent().catch(() => undefined);
      await page.getByTestId("notice-center-toggle").click();
      const center = page.getByTestId("notice-center");
      await expect(center.getByText("waits for you")).toHaveCount(1);
      await expect(waits).toHaveCount(0);
      await shots("0-notices");
      await center.getByRole("button", { name: "App access" }).click();
      await expect(dialog).toBeVisible();
      await expect(pending).toContainText("Delete expense", { timeout: 30_000 });
      await expect(active).not.toContainText("Delete expense");
      await expect(dialog.getByTestId("app-access-approver")).toContainText("You approved this");
      await shot("1-wider-waits");
      await closeAccess();
    });

    await test.step("An update within the access goes through, and the access stays the person's", async () => {
      await saveManifest(["listExpenses"]);
      const source = await readFile(file("index.tsx"), "utf8");
      await writeFile(file("index.tsx"), source.replace('"Control Tower"', '"Control Tower 2"'));
      expect(await approveAsAgent()).toMatchObject({ kind: "published" });
      await waitForVersion("Control Tower 2");
      await openAccess();
      await expect(active).not.toContainText("Delete expense");
      await expect(pending).toHaveCount(0);
      expect(await appNotices()).toEqual([]);
      await expect(dialog.getByTestId("app-access-approver")).toContainText("You approved this");
      await shot("2-within");
      await closeAccess();
    });

    await test.step("The access stays on screen when the source doesn't build, and a person can widen it", async () => {
      const source = await readFile(file("index.tsx"), "utf8");
      await writeFile(file("index.tsx"), `${source}\nconst broken = ;`);
      await openAccess();
      await expect(pending.getByRole("alert")).toBeVisible({ timeout: 30_000 });
      await expect(active).toContainText("Expenses");
      await shot("3-does-not-build");
      await closeAccess();
      await writeFile(file("index.tsx"), source.replace("Control Tower 2", "Control Tower 3"));
      await saveManifest(["listExpenses", "deleteExpense"]);
      await approveAsAgent().catch(() => undefined);
      await expect(waits).toBeVisible();
      await waits.getByRole("button", { name: "App access" }).click();
      await dialog.getByTestId("app-publication-approve").click();
      await expect(dialog).toBeHidden({ timeout: 30_000 });
      await waitForVersion("Control Tower 3");
      // Approving clears it.
      await expect(waits).toHaveCount(0);
      expect(await appNotices()).toEqual([]);
      await openAccess();
      await expect(active).toContainText("Delete expense", { timeout: 30_000 });
      await shot("4-person-widened");
      await closeAccess();
    });

    // The version an agent goes back to, which only lists expenses.
    const restoreAsAgent = async () => {
      const { history } = await app("checkLocal", { appRoot: APP });
      const { approvalId, candidateDigest } = await app("reviewReactivation", {
        publicationId: history[0].publicationId,
      });
      await app("approve", { approvalId, candidateDigest });
      await waitForVersion("Control Tower 2");
    };
    const retitle = async (title: string) => {
      const source = await readFile(file("index.tsx"), "utf8");
      await writeFile(file("index.tsx"), source.replace(/Control Tower \d/, title));
      // The widget shows an edit within the access on its own, and the approval stays as it was.
      await waitForVersion(title);
    };

    await test.step("An open review follows the approval when an agent moves it", async () => {
      await retitle("Control Tower 4");
      await openAccess();
      const state = dialog.getByTestId("app-review-state");
      await expect(state).toContainText("It asks for nothing new.", { timeout: 30_000 });
      await shot("5-nothing-new");
      await restoreAsAgent();
      await expect(pending.getByTestId("app-access-change")).toContainText("deleteExpense", {
        timeout: 30_000,
      });
      await expect(state).not.toContainText("nothing new");
      await expect(active).not.toContainText("Delete expense");
      await shot("6-moved-while-open");
      await dialog.getByTestId("app-publication-approve").click();
      await expect(dialog).toBeHidden({ timeout: 30_000 });
      await waitForVersion("Control Tower 4");
    });

    await test.step("Main refuses a review compared with an approval that moved", async () => {
      await retitle("Control Tower 5");
      const inWindow = <Answer>(input: object): Promise<Answer> =>
        page.evaluate(
          (request) =>
            window
              .dohcDesktop!.publishOwnerApp(request as never)
              .catch((error: unknown) => String(error)) as Promise<never>,
          { workspaceId, ...input },
        );
      const review = await inWindow<{
        change: object;
        approvalId: string;
        candidateDigest: string;
      }>({ action: "prepareLocal", appRoot: APP });
      expect(review.change).toEqual({ adds: [], drops: [] });
      await restoreAsAgent();
      const { approvalId, candidateDigest } = review;
      expect(await inWindow<string>({ action: "approve", approvalId, candidateDigest })).toContain(
        "approval changed since you opened this review",
      );
      await openAccess();
      await expect(active).toContainText("Expenses");
      await expect(active).not.toContainText("Delete expense");
      await closeAccess();
    });
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
