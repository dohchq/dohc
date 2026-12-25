import { chmod, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SECRET_KEY_RELATIVE_PATH, installWorkspaceDataKey } from "./workspaceDataKey";
import { createTestScratch } from "./testTemp";

const drive = vi.hoisted(() => ({
  link: null as null | {
    code: string;
    errno: number;
    before?: (source: string, destination: string) => Promise<void>;
  },
  events: [] as string[],
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    link: async (source: string, destination: string) => {
      if (!drive.link) return fs.link(source, destination);
      await drive.link.before?.(source, destination);
      throw Object.assign(new Error("link failed"), {
        code: drive.link.code,
        errno: drive.link.errno,
        syscall: "link",
      });
    },
    readFile: async (...args: Parameters<typeof fs.readFile>) => {
      drive.events.push("read");
      return fs.readFile(...args);
    },
    open: async (...args: Parameters<typeof fs.open>) => {
      const handle = await fs.open(...args);
      if (args[1] !== "r") return handle;
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        await sync();
        drive.events.push(`flush ${basename(String(args[0]))}`);
      };
      return handle;
    },
  };
});
afterEach(() => {
  drive.link = null;
  drive.events = [];
});

const unsupportedWords =
  "This drive can't store the workspace's secret key safely. Move the workspace to an NTFS, APFS or ext4 drive, then try again.";
const keyFile = (fill: number) =>
  `dohc-secret-key-v1:${Buffer.alloc(32, fill).toString("base64")}\n`;

async function keyFolder(): Promise<{ root: string; path: string }> {
  const root = await createTestScratch("dohc-key-install-");
  const path = join(root, SECRET_KEY_RELATIVE_PATH);
  await mkdir(dirname(path), { recursive: true });
  return { root, path };
}

async function onPlatform<T>(platform: NodeJS.Platform, run: () => Promise<T>): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  try {
    Object.defineProperty(process, "platform", { ...descriptor, value: platform });
    return await run();
  } finally {
    Object.defineProperty(process, "platform", descriptor);
  }
}

// Faking another Unix on Windows would still meet Windows file modes and folders.
const platforms: NodeJS.Platform[] =
  process.platform === "win32" ? ["win32"] : ["win32", process.platform];
describe.each(platforms)("key publication on %s", (platform) => {
  it("handles a failed hard link: ENOTSUP", async () => {
    const { root, path } = await keyFolder();
    drive.link = { code: "ENOTSUP", errno: -4049 };
    const installed = onPlatform(platform, () =>
      installWorkspaceDataKey(root, Buffer.alloc(32, 7)),
    );
    if (platform !== "win32") {
      await installed;
      expect(await readFile(path, "utf8")).toBe(keyFile(7));
      expect(await readdir(dirname(path))).toEqual(["secret.key"]);
      return;
    }
    await expect(installed).rejects.toMatchObject({
      name: "SecretFileStoreError",
      code: "key-install-unsupported",
      message: unsupportedWords,
    });
    expect(await readdir(dirname(path))).toEqual([]);
  });
});

describe.runIf(process.platform !== "win32")("on a drive without hard links", () => {
  it("publishes and flushes the key readable only by its owner", async () => {
    const { root, path } = await keyFolder();
    drive.link = { code: "ENOTSUP", errno: -4049 };
    await installWorkspaceDataKey(root, Buffer.alloc(32, 7));
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(drive.events.slice(-2)).toEqual(["flush secret.key", "flush engine"]);
  });

  it("keeps a different key that claims the name first", async () => {
    const { root, path } = await keyFolder();
    drive.link = {
      code: "ENOTSUP",
      errno: -4049,
      before: (_, destination) => writeFile(destination, keyFile(9)),
    };
    await expect(installWorkspaceDataKey(root, Buffer.alloc(32, 7))).rejects.toMatchObject({
      code: "key-corrupt",
      message:
        "A different workspace secret key already exists locally; refusing to overwrite protected state.",
    });
    expect(await readFile(path, "utf8")).toBe(keyFile(9));
    expect(await readdir(dirname(path))).toEqual(["secret.key"]);
  });

  it("refuses a drive that lets other users read the key", async () => {
    const { root, path } = await keyFolder();
    drive.link = { code: "ENOTSUP", errno: -4049, before: (source) => chmod(source, 0o644) };
    await expect(installWorkspaceDataKey(root, Buffer.alloc(32, 7))).rejects.toMatchObject({
      code: "key-install-unsupported",
      message: unsupportedWords,
    });
    expect(await readdir(dirname(path))).toEqual([]);
  });
});
