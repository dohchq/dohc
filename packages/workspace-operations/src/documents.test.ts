import { describe, expect, it, vi } from "vitest";
import { listFiles, readDocument, readText, type FilesHost, type WorkspaceFile } from "./documents";

describe("readDocument", () => {
  it("refuses a path under the platform's rules without reading", async () => {
    const host = { read: vi.fn<() => Promise<never>>() };
    expect(await readDocument(host, ".dohc/engine/state", "darwin")).toEqual({
      ok: false,
      reason: "path rejected (reserved): .dohc/engine/state",
    });
    expect(await readDocument(host, "a:b.md", "win32")).toEqual({
      ok: false,
      reason: "path rejected (unsupported-name): a:b.md",
    });
    expect(host.read).not.toHaveBeenCalled();
  });
});

function files(paths: string[] = []) {
  return {
    errorDetail: "operation-only",
    list: async () =>
      paths.map((path): WorkspaceFile => ({
        path,
        objectId: "object-" + path,
        contentKind: path.endsWith(".md") ? "text" : "binary",
        byteLength: null,
      })),
    readText: vi.fn<FilesHost["readText"]>(),
  } satisfies FilesHost;
}

describe("listFiles", () => {
  const host = files([
    "notes/b.md",
    "Notes/a.md",
    "notes/a.md",
    "notes/deep/c.md",
    "notes/.DS_Store",
    ".dohc/engine/state",
    "photo.png",
    "notes.md",
  ]);
  const paths = (result: Awaited<ReturnType<typeof listFiles>>) =>
    result.ok
      ? { files: result.files.map((entry) => entry.path), folders: result.folders }
      : result;

  it("matches the scope literally and case-sensitively, and only its direct entries when not recursive", async () => {
    expect(paths(await listFiles(host, { path: "notes" }, "darwin"))).toEqual({
      files: ["notes/a.md", "notes/b.md", "notes/deep/c.md"],
      folders: ["notes", "notes/deep"],
    });
    expect(paths(await listFiles(host, { path: "./notes/", recursive: false }, "darwin"))).toEqual({
      files: ["notes/a.md", "notes/b.md"],
      folders: ["notes", "notes/deep"],
    });
    expect(paths(await listFiles(host, { path: "notes/a.md" }, "darwin"))).toEqual({
      files: ["notes/a.md"],
      folders: [],
    });
    expect(paths(await listFiles(host, { path: "NOTES" }, "darwin"))).toEqual({
      files: [],
      folders: [],
    });
    expect(paths(await listFiles(host, { path: ".", recursive: false }, "darwin"))).toEqual({
      files: ["notes.md", "photo.png"],
      folders: ["Notes", "notes"],
    });
  });
});

describe("readText", () => {
  it("refuses a path by the read path rules without reading, and words a host failure by its detail", async () => {
    const host = files();
    expect(await readText(host, ".dohc/engine/state", "darwin")).toEqual({
      ok: false,
      reason: "path rejected (reserved): .dohc/engine/state",
    });
    expect(await readText(host, "notes/.DS_Store", "darwin")).toEqual({
      ok: false,
      reason: "path rejected (reserved): notes/.DS_Store",
    });
    expect(host.readText).not.toHaveBeenCalled();
    host.readText.mockRejectedValueOnce(new Error("/srv/engine.db is locked"));
    expect(await readText(host, "a.md", "darwin")).toEqual({
      ok: false,
      reason: "failed to read file: a.md",
    });
  });
});
