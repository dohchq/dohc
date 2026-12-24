import { expect, it, vi } from "vitest";
import { readdir } from "node:fs/promises";
import { createDatasetSources } from "./datasetSourceCreation";
import { createTestScratch } from "./testTemp";

it("validates every destination before writing any source", async () => {
  const root = await createTestScratch("dohc-form-source-");
  const finish = { register: vi.fn(), capture: vi.fn(), verify: vi.fn() };
  await expect(
    createDatasetSources(
      root,
      { "form.js": "FORM", "../outside.js": "ESCAPE" },
      new AbortController().signal,
      finish,
    ),
  ).rejects.toThrow();
  expect(await readdir(root)).toEqual([]);
  expect(finish.register).not.toHaveBeenCalled();
});
