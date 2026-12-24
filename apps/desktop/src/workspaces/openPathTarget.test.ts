import { describe, expect, it, vi } from "vitest";
import { caseFoldDisk } from "../testing/caseFoldDisk";
import {
  confirmOpenPathWorkspace,
  resolveOpenPathTarget,
  type OpenPathFileSystem,
} from "./openPathTarget";
import { folderIdentitySync } from "./workspaceRootIdentity";

const home = "/Users/sam";
const notes = { workspaceId: "ws-notes", rootPath: "/Users/sam/dohc/notes" };
const nested = { workspaceId: "ws-trip", rootPath: "/Users/sam/dohc/notes/trip" };

// A case-insensitive disk, as macOS formats by default: realPath answers in
// the on-disk case, and `aliases` are links to another path.
function disk(
  entries: Record<string, "file" | "folder">,
  manifests: string[] = [],
  aliases: Record<string, string> = {},
): OpenPathFileSystem {
  const canonical = new Map(Object.keys(entries).map((path) => [path.toLowerCase(), path]));
  const inodes = new Map(Object.keys(entries).map((path, index) => [path, BigInt(index + 1)]));
  return {
    realPath: (path) => canonical.get((aliases[path] ?? path).toLowerCase()) ?? null,
    kindOf: (path) => entries[path] ?? null,
    hasManifest: (folder) => manifests.includes(folder),
    folderIdentity: (path) =>
      entries[path] === "folder" ? { dev: 1n, ino: inodes.get(path) ?? 0n } : null,
    // realPath answers with stored names, so routing never lists a folder.
    folderNames: () => null,
  };
}

const linuxHome = "/home/sam";

const base = {
  [home]: "folder",
  "/Users/sam/dohc/notes": "folder",
  "/Users/sam/dohc/notes/trip": "folder",
} as const;

function resolve(
  path: string,
  entries: Record<string, "file" | "folder">,
  manifests: string[] = [],
  aliases: Record<string, string> = {},
) {
  return resolveOpenPathTarget(path, {
    workspaces: [notes, nested],
    home,
    platform: "darwin",
    fs: disk({ ...base, ...entries }, manifests, aliases),
  });
}

describe("resolveOpenPathTarget", () => {
  it("opens a file inside a registered workspace in that workspace, deepest first", () => {
    expect(
      resolve("/Users/sam/dohc/notes/plans/q3.md", { "/Users/sam/dohc/notes/plans/q3.md": "file" }),
    ).toEqual({ kind: "workspace", workspace: notes, file: "plans/q3.md" });
    expect(
      resolve("/Users/sam/dohc/notes/trip/day-1.md", {
        "/Users/sam/dohc/notes/trip/day-1.md": "file",
      }),
    ).toEqual({ kind: "workspace", workspace: nested, file: "day-1.md" });
    expect(
      resolve("/Users/sam/dohc/notes-old/a.md", { "/Users/sam/dohc/notes-old/a.md": "file" }),
    ).toEqual({
      kind: "folder",
      rootPath: "/Users/sam/dohc/notes-old",
      hasManifest: false,
      file: "a.md",
    });
  });

  it("refuses the home folder and the top folder of a disk, as the folder picker does", () => {
    expect(() => resolve("/Users/sam/todo.txt", { "/Users/sam/todo.txt": "file" })).toThrow(
      "Your home folder cannot be a workspace. Move the file into a folder, then open it again.",
    );
    expect(() => resolve("/users/SAM", {})).toThrow(
      "Your home folder cannot be a workspace. Open a folder inside it.",
    );
    expect(() => resolve("/todo.txt", { "/todo.txt": "file" })).toThrow(
      "The top folder of a disk cannot be a workspace. Move the file into a folder, then open it again.",
    );
  });
});

describe("resolveOpenPathTarget on a Linux folder that ignores capitals", () => {
  it("does not route through a workspace folder reached under another name, as through a bind mount", () => {
    // /view/notes is /data/Notes mounted again, and a mount inside either one
    // could put another a.md at docs/a.md.
    const mounted = caseFoldDisk(
      { "/data/Notes/docs/a.md": "file", "/view/notes/docs/a.md": "file" },
      {
        foldsCase: () => false,
        identities: { "/data/Notes": { dev: 5n, ino: 5n }, "/view/notes": { dev: 5n, ino: 5n } },
      },
    );
    const data = { workspaceId: "ws-data", rootPath: "/data/Notes" };
    expect(
      resolveOpenPathTarget("/view/notes/docs/a.md", {
        workspaces: [data],
        home: linuxHome,
        platform: "linux",
        fs: {
          realPath: mounted.realPath,
          kindOf: mounted.kindOf,
          hasManifest: () => false,
          folderIdentity: (path) => folderIdentitySync(path, mounted.stat),
          folderNames: mounted.names,
        },
      }),
    ).toEqual({ kind: "folder", rootPath: "/view/notes/docs", hasManifest: false, file: "a.md" });
  });
});

describe("confirmOpenPathWorkspace", () => {
  it("names what the person opened and says dohc opens its whole folder", async () => {
    const showMessageBox = vi.fn(async () => ({ response: 0 }));
    const rootPath = "/Users/sam/Recipes";
    await confirmOpenPathWorkspace(
      { showMessageBox },
      { rootPath, hasManifest: false, file: "ramen.md" },
    );
    await confirmOpenPathWorkspace({ showMessageBox }, { rootPath, hasManifest: true, file: null });
    expect(showMessageBox).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        message: 'Open "ramen.md" in dohc?',
        detail:
          "dohc will open this whole folder, not just the file:\n/Users/sam/Recipes\n\n" +
          "dohc adds a .dohc folder there to keep history. Your files stay where they are.",
        buttons: ["Open", "Cancel"],
      }),
    );
    expect(showMessageBox).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        message: 'Open the folder "Recipes" in dohc?',
        detail:
          "/Users/sam/Recipes\n\n" +
          "dohc already keeps history in its .dohc folder. Your files stay where they are.",
      }),
    );
  });

  it("warns with Cancel as the default when the folder is inside a cloud-synced folder", async () => {
    const showMessageBox = vi.fn(async () => ({ response: 1 }));
    await expect(
      confirmOpenPathWorkspace(
        { showMessageBox },
        {
          rootPath: "/Users/sam/OneDrive/Notes",
          hasManifest: false,
          file: "plan.md",
        },
        { service: "OneDrive" },
      ),
    ).resolves.toBe(false);
    expect(showMessageBox).toHaveBeenCalledWith({
      type: "warning",
      message: 'Open "plan.md" in dohc?',
      detail:
        "dohc will open this whole folder, not just the file:\n/Users/sam/OneDrive/Notes\n\n" +
        "OneDrive can corrupt your workspace data when syncing across computers. " +
        "Move this folder outside OneDrive first, or open it here.",
      buttons: ["Open anyway", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    showMessageBox.mockResolvedValueOnce({ response: 0 });
    await expect(
      confirmOpenPathWorkspace(
        { showMessageBox },
        {
          rootPath: "/Users/sam/CloudVault/Notes",
          hasManifest: false,
          file: null,
        },
        { service: null },
      ),
    ).resolves.toBe(true);
  });
});
