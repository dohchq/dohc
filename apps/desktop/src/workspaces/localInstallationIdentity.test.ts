import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readOrCreateLocalInstallationId } from "./localInstallationIdentity";
import { createTestScratch } from "./testTemp";

let dir: string;
beforeEach(async () => {
  dir = await createTestScratch("dohc-local-id-");
});
const idFile = () => join(dir, "dohc-local-id.json");

describe("local installation id", () => {
  it("persists one id across restarts and leaves no temporary file", async () => {
    const onError = vi.fn();
    const first = readOrCreateLocalInstallationId(idFile(), onError);
    expect(first).toMatch(/^local:/u);
    expect(readOrCreateLocalInstallationId(idFile(), onError)).toBe(first);
    expect(JSON.parse(await readFile(idFile(), "utf8"))).toEqual({ id: first });
    expect(await readdir(dir)).toEqual(["dohc-local-id.json"]);
    expect(onError).not.toHaveBeenCalled();
  });

  it("keeps an existing id, whatever else an earlier build wrote beside it", async () => {
    await writeFile(
      idFile(),
      JSON.stringify({ id: "local:preexisting", authorContextSecret: "a".repeat(64) }),
    );
    expect(readOrCreateLocalInstallationId(idFile(), vi.fn())).toBe("local:preexisting");
  });

  it("leaves an id it cannot read in place and answers an unsaved id", async () => {
    await mkdir(idFile());
    const onError = vi.fn();
    expect(readOrCreateLocalInstallationId(idFile(), onError)).toMatch(/^local:/u);
    expect(onError).toHaveBeenCalledOnce();
    expect(await readdir(dir)).toEqual(["dohc-local-id.json"]);
  });
});
