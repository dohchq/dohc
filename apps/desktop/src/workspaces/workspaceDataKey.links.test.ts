import { lstat, mkdir, readFile, readlink, readdir, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  SECRET_KEY_RELATIVE_PATH,
  installWorkspaceDataKey,
  loadSecretDataKey,
} from "./workspaceDataKey";
import { createTestScratch } from "./testTemp";

const key = Buffer.alloc(32, 7);
const payload = `dohc-secret-key-v1:${key.toString("base64")}\n`;
const operations = [
  {
    name: "load and create",
    run: (root: string) => loadSecretDataKey(root, { createIfMissing: true }),
  },
  { name: "install", run: (root: string) => installWorkspaceDataKey(root, key) },
];

describe.each(operations)("$name key custody", ({ run }) => {
  it("refuses a key link without changing its target", async () => {
    const base = await createTestScratch("dohc-data-key-link-");
    const root = join(base, "workspace"),
      path = join(root, SECRET_KEY_RELATIVE_PATH);
    const target = join(base, "outside.key");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(target, payload);
    await symlink(target, path, "file");
    const link = await readlink(path);
    const before = await lstat(target);
    const error = await run(root).then(
      () => null,
      (error: unknown) => error,
    );
    expect((await lstat(path)).isSymbolicLink()).toBe(true);
    expect(await readlink(path)).toBe(link);
    expect(await readFile(target, "utf8")).toBe(payload);
    const after = await lstat(target);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.mode).toBe(before.mode);
    expect(error).toMatchObject({
      name: "SecretFileStoreError",
      code: "key-corrupt",
      message:
        "dohc didn't use .dohc/engine/secret.key because it isn't a regular file. Replace it with this workspace's key file.",
    });
  });

  it("refuses a linked .dohc/engine without reading or writing a foreign key", async () => {
    const base = await createTestScratch("dohc-data-key-ancestor-");
    const root = join(base, "workspace");
    const target = join(base, "foreign");
    const targetKey = join(target, "secret.key");
    const linkPath = join(root, ".dohc/engine");
    await mkdir(dirname(linkPath), { recursive: true });
    await mkdir(target);
    const foreignPayload = `dohc-secret-key-v1:${Buffer.alloc(32, 9).toString("base64")}\n`;
    await writeFile(targetKey, foreignPayload);
    await symlink(target, linkPath, process.platform === "win32" ? "junction" : "dir");
    const before = await lstat(targetKey);
    const entries = await readdir(target);

    await expect(run(root)).rejects.toMatchObject({
      name: "SecretFileStoreError",
      code: "key-corrupt",
      message:
        "dohc did not use .dohc/engine/secret.key because its folder resolves through a link. Move the folder the link points to into this workspace in place of the link.",
    });

    expect((await lstat(linkPath)).isSymbolicLink()).toBe(true);
    expect(await readdir(target)).toEqual(entries);
    expect(await readFile(targetKey, "utf8")).toBe(foreignPayload);
    const after = await lstat(targetKey);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.mode).toBe(before.mode);
  });
});
