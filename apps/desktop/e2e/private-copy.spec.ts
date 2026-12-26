import { expect, test } from "@playwright/test";
import { access, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { datasetDefinitionFromDrafts } from "../src/renderer/collections/datasetDefinitionFromDrafts";
import { launchDesktopApp } from "./helpers/desktopApp";
import { LINE_END } from "./helpers/keys";
import { runDohcCli, waitForCliEndpoint, type DohcCliFailure } from "./helpers/dohcCli";
import {
  cleanupDesktopWorkspace,
  createCanvas,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  placeCanvasFile,
  writeWorkspaceFiles,
} from "./helpers/workspace";

// An agent works in a private copy with its own tools while a person types in
// the same workspace. Only the person's answer in dohc merges it.
test("@canvas-cutover-home an agent's private copy merges once a person approves it in dohc", async ({}, info) => {
  test.setTimeout(150_000);
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await writeWorkspaceFiles(temp, [
      { path: "Plan.md", contents: "Dinner at eight\n\nTwo coats\n\nTrain at nine\n" },
      { path: "Old route.md", contents: "By bus\n" },
    ]);
    desktop = await launchDesktopApp({ workspace: temp });
    const { app, page } = desktop;
    const { workspaceId } = await openWorkspaceFromFirstRun(page, temp);
    await waitForCliEndpoint(temp.homeDir);
    await createCanvas(page);
    const plan = await placeCanvasFile(page, "Plan.md");
    await expect(plan).toContainText("Dinner at eight");
    const trash = join(temp.baseDir, "trash");
    await app.evaluate(({ shell }, trashFolder) => {
      shell.trashItem = async (path) => {
        const { basename, join } = process.getBuiltinModule("node:path");
        const { mkdir, rename } = process.getBuiltinModule("node:fs/promises");
        await mkdir(trashFolder, { recursive: true });
        await rename(path, join(trashFolder, basename(path)));
      };
    }, trash);

    const dataset = async (verb: string, input: object) =>
      JSON.parse(
        (
          await runDohcCli(temp, [
            "dataset",
            verb,
            JSON.stringify({ workspaceId, ...input }),
            "--json",
          ])
        ).stdout,
      );
    const guests = await dataset("create", {
      definition: datasetDefinitionFromDrafts({
        name: "Guests",
        schemaPath: "Guests/schema.sql",
        operationsPath: "Guests/operations.js",
        fields: [{ name: "Name", type: "text", required: false, unique: false }],
      }),
    });
    expect(guests).toMatchObject({ kind: "approved" });
    const named = (items: Record<string, string>[], name: string) =>
      items.find((item) => item.name === name)!;
    const invite = async (name: string) => {
      const datasetPath = "Guests/dataset.json";
      const { dataset: rules } = await dataset("describe", { datasetPath });
      await dataset("invoke", {
        datasetPath,
        revision: rules.revision,
        revisionSha256: rules.revisionSha256,
        operationId: named(rules.operations, "records.create").operationId,
        input: { values: { [named(rules.tables[0].fields, "Name").fieldId]: name } },
        idempotencyKey: name,
      });
    };
    await invite("Mina");

    const created = await runDohcCli(temp, ["copy", "create", "Night train", "--json"]);
    const { folder, records } = JSON.parse(created.stdout) as {
      folder: string;
      records: { name: string; file: string }[];
    };
    // The copy holds today's guests. Later ones, and what happens to these, stay apart.
    expect(records).toMatchObject([{ name: "Guests" }]);
    await invite("Sam");
    const copied = new DatabaseSync(records[0]!.file);
    const [table] = copied
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE '\\_%' ESCAPE '\\'",
      )
      .all();
    const rows = JSON.stringify(copied.prepare(`SELECT * FROM "${table!.name}"`).all());
    copied.close();
    expect(rows).toContain("Mina");
    expect(rows).not.toContain("Sam");
    const empty = await runDohcCli(temp, ["copy", "create", "Empty", "--empty", "--json"]);
    expect(JSON.parse(empty.stdout)).toMatchObject({ records: [], recordsLeftOut: [] });
    await runDohcCli(temp, ["copy", "finish", "Empty", "--discard"]);
    const inCopy = (...args: string[]) => runDohcCli({ ...temp, rootPath: folder }, args);
    const text = await readFile(join(folder, "Plan.md"), "utf8");
    await writeFile(join(folder, "Plan.md"), text.replace("Train at nine", "Night train at ten"));
    await rename(join(folder, "Old route.md"), join(folder, "Route.md"));
    await writeFile(join(folder, "Tickets.md"), "Two beds\n");

    // The person keeps typing in the workspace, which shows none of this.
    await plan.getByText("Dinner at eight", { exact: true }).click();
    await page.keyboard.press(LINE_END);
    await page.keyboard.type(", picnic");
    await expect(plan).toContainText("Train at nine");

    // dohc shows each change, and the command waits for the answer.
    const declined = inCopy("copy", "merge").catch((error: DohcCliFailure) => error);
    const toast = page.getByTestId("private-copy-toast");
    await toast.getByRole("button", { name: "Review" }).click();
    const review = page.getByTestId("private-copy-review");
    await expect(review.getByRole("heading")).toContainText("Merge “Night train” into");
    await expect(review.getByTestId("private-copy-review-file")).toHaveText([
      "Plan.mdEdited",
      "Old route.md to Route.mdMoved",
      "Tickets.mdAdded",
    ]);
    await review.getByRole("button", { name: /^Plan\.md/ }).click();
    await expect(review.getByTestId("private-copy-review-diff")).toContainText(
      "Night train at ten",
    );
    await page.screenshot({ path: info.outputPath("review.png") });
    await review.getByRole("button", { name: "Don’t merge" }).click();
    await expect(review).toBeHidden();
    expect((await declined).stderr).toContain("The merge wasn't approved, so nothing was merged.");
    const onDisk = (path: string) => readFile(join(temp.rootPath, path), "utf8");
    await expect.poll(() => onDisk("Plan.md")).toContain("Dinner at eight, picnic");
    expect(await onDisk("Plan.md")).toContain("Train at nine");
    await expect(access(join(temp.rootPath, "Tickets.md"))).rejects.toThrow();

    // Put off, the question waits in Notices.
    const merged = inCopy("copy", "merge");
    await toast.getByRole("button", { name: "Close" }).click();
    await expect(toast).toBeHidden();
    await page.getByRole("button", { name: /Notices/ }).click();
    await page.getByRole("button", { name: "Review", exact: true }).click();
    await review.getByRole("button", { name: "Merge 3 files" }).click();
    expect((await merged).stdout).toContain("Merged 3 files into");
    await expect(page.getByText(/^Merged 3 files from “Night train” into/)).toBeVisible();
    await expect(plan).toContainText("Night train at ten");
    await expect(plan).toContainText("Dinner at eight, picnic");
    expect(await onDisk("Plan.md")).toContain("Night train at ten");
    expect(await onDisk("Route.md")).toBe("By bus\n");
    expect(await onDisk("Tickets.md")).toBe("Two beds\n");
    await expect(access(join(temp.rootPath, "Old route.md"))).rejects.toThrow();
    await page.screenshot({ path: info.outputPath("merged.png") });

    // The copy never opens as a workspace, where it would sync.
    await app.evaluate(({ app: dohc }, path) => {
      dohc.emit("open-file", { preventDefault: () => {} }, path);
    }, folder);
    await expect(
      page.getByText(/This folder belongs to Night train, a private copy of/),
    ).toBeVisible();

    await runDohcCli(temp, ["copy", "finish", "Night train"]);
    await expect(access(folder)).rejects.toThrow();
    expect(await readFile(join(trash, basename(folder), "Tickets.md"), "utf8")).toBe("Two beds\n");
    expect((await runDohcCli(temp, ["copy", "list"])).stdout).toContain("No private copies.");
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
    await rm(join(temp.baseDir, "trash"), { recursive: true, force: true });
  }
});
