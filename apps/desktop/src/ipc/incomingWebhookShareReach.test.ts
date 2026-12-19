import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { listFolderOnDisk, webhooksAShareReaches } from "./incomingWebhookShareReach";

const CANVAS = "canvas-11111111-2222-4333-8444-555555555555";
const lists = new Set([`${CANVAS}/Stock`, "Leads"]);
const key = (path: string) => path.toLowerCase();
const holdsList = async (folder: string) => lists.has(folder);
const hook = (name: string, collectionPath: string, paused = false) => ({
  name,
  collectionPath,
  paused,
});
const reached = async (paths: string[], hooks = [hook("Stock", `${CANVAS}/Stock`)]) =>
  (await webhooksAShareReaches(hooks, paths, key, holdsList)).map((entry) => entry.name);

describe("which incoming webhooks a new share pauses", () => {
  it("leaves a webhook on a list inside a shared canvas running", async () => {
    expect(await reached([CANVAS])).toEqual([]);
    expect(await reached([CANVAS.toUpperCase()])).toEqual([]);
  });

  it("pauses it when the share names that list folder, a folder above the canvas, or a list outside", async () => {
    expect(await reached([`${CANVAS}/Stock`])).toEqual(["Stock"]);
    expect(await reached([""])).toEqual(["Stock"]);
    expect(await reached([CANVAS], [hook("Leads", "Leads")])).toEqual([]);
    expect(await reached([CANVAS, "Leads"], [hook("Leads", "Leads")])).toEqual(["Leads"]);
  });

  it("skips webhooks already paused", async () => {
    expect(await reached([`${CANVAS}/Stock`], [hook("Stock", `${CANVAS}/Stock`, true)])).toEqual(
      [],
    );
  });
});

describe("a list folder on disk", () => {
  it("is one holding dataset.json or collection.yaml", async () => {
    const root = await mkdtemp(join(tmpdir(), "dohc-list-folder-"));
    try {
      for (const [folder, marker] of [
        [`${CANVAS}/Stock`, "dataset.json"],
        [`${CANVAS}/Notes`, "collection.yaml"],
        [`${CANVAS}/Plain`, "readme.md"],
      ] as const) {
        await mkdir(join(root, folder), { recursive: true });
        await writeFile(join(root, folder, marker), "{}");
      }
      const holds = listFolderOnDisk(root);
      expect(await holds(`${CANVAS}/Stock`)).toBe(true);
      expect(await holds(`${CANVAS}/Notes`)).toBe(true);
      expect(await holds(`${CANVAS}/Plain`)).toBe(false);
      expect(await holds(CANVAS)).toBe(false);
      expect(await holds("../outside")).toBe(false);
      expect(await listFolderOnDisk(undefined)(`${CANVAS}/Stock`)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
