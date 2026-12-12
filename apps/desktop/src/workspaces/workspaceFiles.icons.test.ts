import { open, stat } from "node:fs/promises";
import { basename } from "node:path";
import { expect, it, vi } from "vitest";
import { listFiles } from "./workspaceFiles";

const pages = new Map<string, string>(
  Array.from({ length: 5000 }, (_, i) => [`Page-${i}.md`, "---\nicon: 🌱\n---\n"] as const),
);

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
  readdir: async () =>
    [...pages.keys()].map((name) => ({
      name,
      isFile: () => true,
      isDirectory: () => false,
      isSymbolicLink: () => false,
    })),
  stat: vi.fn(async (path: string) => ({
    mtimeMs: 1,
    size: Buffer.byteLength(pages.get(basename(path))!),
  })),
  open: vi.fn(async (path: string) => ({
    read: async (buffer: Buffer) => ({ bytesRead: buffer.write(pages.get(basename(path))!) }),
    close: async () => {},
  })),
}));

it("reuses the bounded icon cache across complete scans of a larger folder", async () => {
  const list = () => listFiles("workspace", { includeContentIdentity: true });
  const cold = await list();
  expect(cold.files).toHaveLength(5000);
  expect(cold.files.every((file) => file.icon === "🌱")).toBe(true);
  expect(open).toHaveBeenCalledTimes(5000);

  vi.clearAllMocks();
  expect(await list()).toEqual(cold);
  expect(stat).toHaveBeenCalledTimes(5000);
  expect(open).toHaveBeenCalledTimes(1000);

  pages.set("Page-0.md", "---\nicon: 🌻\n---\nGrowing");
  pages.set("Page-1.md", "# No icon");
  const updated = await list();
  expect(updated.files[0]).toMatchObject({ path: "Page-0.md", icon: "🌻" });
  expect(updated.files[1]).toEqual({
    path: "Page-1.md",
    kind: "file",
    contentIdentity: "disk:1:9",
  });
});
