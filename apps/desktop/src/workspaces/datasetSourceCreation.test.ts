import { expect, it, vi } from "vitest";
import { readFile, readdir, open, unlink } from "node:fs/promises";
import { join } from "node:path";
import { createDatasetSources } from "./datasetSourceCreation";
import { createTestScratch } from "./testTemp";
import { CreatedFileWriteError } from "./workspaceFiles";
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, open: vi.fn(actual.open) };
});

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

it("reports a file left by a failed write and completes remove-and-retry", async () => {
  const root = await createTestScratch("dohc-form-source-");
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  let injected = false;
  vi.mocked(open).mockImplementation(async (...args) => {
    const handle = await actual.open(...args);
    if (!injected && typeof args[1] === "string" && args[1].includes("w")) {
      injected = true;
      const write = handle.writeFile.bind(handle);
      vi.spyOn(handle, "writeFile").mockImplementationOnce(async () => {
        await write("TRUNCATED");
        throw Error("disk full");
      });
    }
    return handle;
  });
  const progress: string[][] = [];
  const finish = {
    register: vi.fn(async () => {}),
    capture: vi.fn(async () => {}),
    verify: vi.fn(async () => {}),
  };
  const files = { "form.js": "COMPLETE" };
  await expect(
    createDatasetSources(root, files, new AbortController().signal, finish, (_stage, paths) =>
      progress.push(paths),
    ),
  ).rejects.toBeInstanceOf(CreatedFileWriteError);
  expect(progress.at(-1)).toEqual(["form.js"]);
  expect(await readFile(join(root, "form.js"), "utf8")).toBe("TRUNCATED");
  await unlink(join(root, "form.js"));
  await createDatasetSources(root, files, new AbortController().signal, finish);
  expect(await readdir(root)).toEqual(["form.js"]);
  expect(await readFile(join(root, "form.js"), "utf8")).toBe("COMPLETE");
});
