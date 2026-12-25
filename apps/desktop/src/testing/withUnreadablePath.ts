import * as fs from "node:fs/promises";
import { sep } from "node:path";
import { vi } from "vitest";

// chmod cannot deny reads on Windows. The calling suite mocks node:fs/promises.
export async function withUnreadablePath(path: string, check: () => Promise<void>) {
  const denied = (file: unknown) => file === path || String(file).startsWith(path + sep);
  const error = Object.assign(new Error("Permission denied"), { code: "EACCES" });
  const { readdir, readFile } = fs;
  const listing = vi.spyOn(fs, "readdir").mockImplementation(async (file, options) => {
    if (denied(file)) throw error;
    return readdir(file, options);
  });
  const reading = vi.spyOn(fs, "readFile").mockImplementation(async (file, options) => {
    if (denied(file)) throw error;
    return readFile(file, options);
  });
  try {
    await check();
  } finally {
    reading.mockRestore();
    listing.mockRestore();
  }
}
