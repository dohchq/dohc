import { describe, expect, it, vi } from "vitest";
import { readFolderAppSources } from "./folderAppSources";
import { detectFolderApp } from "./folderAppDetection";

describe("folder discovery sources", () => {
  it("requests only the affected folder and reads no neighboring metadata", async () => {
    const list = vi.fn(async () => ["app/index.html", "other/dohc.json", "app/dohc.json"]);
    const source = vi.fn(async (path: string) => path);
    const sources = await readFolderAppSources("app", { list, source });
    expect(list).toHaveBeenCalledExactlyOnceWith({ path: "app", recursive: true });
    expect(source.mock.calls).toEqual([["app/index.html"], ["app/dohc.json"]]);
    expect(detectFolderApp("one", "app", sources).isApp).toBe(true);
  });
});
