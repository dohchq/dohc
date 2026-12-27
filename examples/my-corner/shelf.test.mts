import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { openStagedExample } from "../../apps/desktop/src/testing/stagedExample.ts";
import { sourceCaptureAdapter } from "../../apps/desktop/src/testing/sourceCaptureAdapter.ts";
import { createLocalAppLaunchHost } from "../../apps/desktop/src/workspaces/localAppLaunch.ts";
import type { LocalDatasetInvocation } from "../../apps/desktop/src/workspaces/localDatasetHost.ts";
import { datasetId } from "./books/dataset.json";

async function install() {
  const { host, staged } = await openStagedExample({
    name: "my-corner",
    personId: "reader",
    capacityBytes: 8 * 1024 * 1024,
    lookupApproved: false,
  });
  const files = new Map<string, string>();
  for (const folder of ["books", "shelf"]) {
    const root = join(import.meta.dirname, folder);
    for (const name of await readdir(root))
      files.set(`my-corner/${folder}/${name}`, await readFile(join(root, name), "utf8"));
  }
  const { signal } = new AbortController();
  const stage = await staged.stage({
    appRoot: "my-corner/shelf",
    deferredWrites: [],
    adapter: sourceCaptureAdapter(files),
    signal,
  });
  const app = await staged.approve({
    stageId: stage.stageId,
    reviewDigest: stage.reviewDigest,
    fromWindow: true,
    signal,
  });
  const {
    revision: { definition, revision, revisionSha256 },
  } = host.approvedArtifacts(datasetId);
  const pageId = definition.tables[0].fields.find((field) => field.name === "Page")!.fieldId;
  const call = (name: string, input: LocalDatasetInvocation["input"] = {}) =>
    host.invoke({
      datasetId,
      revision,
      revisionSha256,
      operationId: definition.operations.find((op) => op.name === name)!.operationId,
      input,
      idempotencyKey: randomUUID(),
    });
  async function ferry() {
    const { result } = await call("listBooks");
    const { rows } = result as {
      rows: { id: string; version: number; values: Record<string, number> }[];
    };
    const row = rows.find((row) => row.id === "03")!;
    return { id: row.id, expectedVersion: row.version, page: row.values[pageId] };
  }
  return { app, host, signal, call, ferry, pageId };
}

it("limits the shelf to reading and moving a bookmark, returns prior values and refuses stale edits", async () => {
  const { app, host, call, ferry, pageId } = await install();
  const invoke = (operation: string, input: object, key = randomUUID()) =>
    host.apps.request(app.publicationId, "invoke", {
      operation,
      authorityRevision: app.authorityRevision,
      input,
      idempotencyKey: key,
    });
  expect(await ferry()).toEqual({ id: "03", page: 84, expectedVersion: 1 });
  const mark = { id: "03", expectedVersion: 1, values: { Page: 96 } };
  await expect(invoke("editBook", mark)).rejects.toThrow();
  await expect(invoke("moveBookmark", { ...mark, values: { Title: "Changed" } })).rejects.toThrow();
  const key = randomUUID();
  await expect(invoke("moveBookmark", mark, key)).resolves.toMatchObject({
    result: { priorValues: { Page: 84 }, version: 2 },
  });
  await expect(invoke("moveBookmark", mark, key)).resolves.toMatchObject({ replayed: true });
  await expect(invoke("moveBookmark", mark)).rejects.toMatchObject({
    refusal: { code: "stale_record" },
  });
  for (const page of [-1, 217, 84.5]) {
    await expect(
      call("editBook", { id: "03", expectedVersion: 2, values: { [pageId]: page } }),
    ).rejects.toThrow();
  }
  expect(await ferry()).toMatchObject({ page: 96, expectedVersion: 2 });
  await call("editBook", { id: "03", expectedVersion: 2, values: { [pageId]: 112 } });
  await expect(invoke("listBooks", {})).resolves.toMatchObject({
    result: {
      rows: expect.arrayContaining([
        expect.objectContaining({
          id: "03",
          version: 3,
          values: expect.objectContaining({ Page: 112, Title: "Blue Hour Ferry" }),
        }),
      ]),
    },
  });
}, 30000);

it.runIf(process.env.CORNER_SHOTS)(
  "keeps a draft through resize, updates two placements and preserves a competing list edit",
  async () => {
    const { chromium } = await import("@playwright/test");
    const { host, app, signal, ferry, call, pageId } = await install();
    const launcher = await createLocalAppLaunchHost({ backend: host.apps, lifetime: signal });
    onTestFinished(() => launcher.close());
    const browser = await chromium.launch();
    onTestFinished(() => browser.close());
    const errors: string[] = [];
    async function open(width: number, height: number) {
      const session = await launcher.launchSession(app.publicationId, signal, { keepAlive: true });
      const page = await browser.newPage({
        viewport: { width, height },
        reducedMotion: "reduce",
        deviceScaleFactor: 1.5,
      });
      page.setDefaultTimeout(5000);
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(session.url);
      const frame = page.frameLocator("iframe");
      await frame.getByRole("heading", { name: "Blue Hour Ferry" }).waitFor();
      return { page, frame };
    }
    const { page, frame } = await open(1000, 560);
    const { frame: small, page: second } = await open(380, 216);
    const capture = async (name: string, target = page) => {
      const dir = process.env.CORNER_SHOTS;
      if (dir) await target.screenshot({ path: join(dir, name + ".png") });
    };
    const covers = frame.getByRole("group", { name: "Choose a book" });
    expect(await covers.getByRole("button").count()).toBe(5);
    expect(await small.getByRole("group").count()).toBe(0);
    await capture("shelf");
    await capture("nightstand", second);
    await frame.getByRole("button", { name: "Page 84 of 216" }).click();
    await frame.getByRole("spinbutton").fill("217");
    await frame.getByRole("button", { name: "Save" }).click();
    expect(await frame.getByRole("spinbutton").evaluate((input) => input.matches(":invalid"))).toBe(
      true,
    );
    await frame.getByRole("spinbutton").fill("96");
    await page.setViewportSize({ width: 400, height: 230 });
    expect(await covers.isVisible()).toBe(false);
    expect(await frame.getByRole("spinbutton").inputValue()).toBe("96");
    await capture("edit");
    await frame.getByRole("button", { name: "Save" }).click();
    await small.getByRole("button", { name: "Page 96 of 216" }).waitFor();
    expect(await ferry()).toMatchObject({ page: 96, expectedVersion: 2 });
    await page.setViewportSize({ width: 760, height: 450 });
    await frame.getByRole("button", { name: "Page 96 of 216" }).click();
    await frame.getByRole("spinbutton").fill("101");
    await call("editBook", { id: "03", expectedVersion: 2, values: { [pageId]: 112 } });
    await small.getByRole("button", { name: "Page 112 of 216" }).waitFor();
    await frame
      .getByRole("alert")
      .filter({ hasText: /Your entry was 101/ })
      .waitFor();
    await capture("conflict");
    await frame.getByRole("button", { name: "Close" }).click();
    await frame.getByRole("button", { name: "Page 112 of 216" }).waitFor();
    await capture("updated");
    await covers.getByRole("button", { name: "Bitter Peel" }).click();
    await frame.getByText("Finished").waitFor();
    await covers.getByRole("button", { name: "Soft Corners" }).click();
    await frame.getByText("To read").waitFor();
    const { frame: reopened } = await open(350, 210);
    await reopened.getByRole("button", { name: "Page 112 of 216" }).waitFor();
    for (const [width, height] of [
      [320, 180],
      [500, 320],
      [680, 300],
      [990, 460],
      [1200, 660],
    ]) {
      await page.setViewportSize({ width, height });
      expect(await covers.isVisible()).toBe(width >= 500 && height >= 320);
      expect(
        await frame
          .locator("#root")
          .evaluate(
            (node) =>
              node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight,
          ),
        `${width} × ${height}`,
      ).toBe(true);
    }
    expect(errors).toEqual([]);
  },
  45000,
);
