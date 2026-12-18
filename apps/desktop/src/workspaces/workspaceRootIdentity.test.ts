import { describe, expect, it, vi } from "vitest";

// These are Linux folders, so the module and the containment helper it uses
// run on node:path's posix rules on any host.
vi.mock("node:path", async () => {
  const actual = await vi.importActual<typeof import("node:path")>("node:path");
  return { ...actual.posix, default: actual.posix };
});
import { caseFoldDisk } from "../testing/caseFoldDisk";
import {
  deepestRootSync,
  folderIdentity,
  folderIdentityOf,
  folderIdentitySync,
  pathUnderRoot,
  sameFolder,
} from "./workspaceRootIdentity";

// Folders under /home ignore capitals, as ext4 casefold folders do. / and /srv do not.
const disk = caseFoldDisk(
  {
    "/home/sam/Notes/plans/q3.md": "file",
    "/home/sam/Notes/Trip/day-1.md": "file",
    "/home/sam/Notes-old/a.md": "file",
    "/srv/Notes/a.md": "file",
    "/srv/notes/a.md": "file",
  },
  { foldsCase: (folder) => folder === "/home" || folder.startsWith("/home/") },
);
const identify = (path: string) => folderIdentitySync(path, disk.stat);
const list = disk.names;
const roots = (...paths: string[]) => paths.map((path) => ({ entry: path, path }));

describe("a folder's identity", () => {
  it("is unknown for a file, a missing path, a stat error and a zero inode, and unknown matches nothing", async () => {
    expect(identify("/srv/Notes/a.md")).toBeNull();
    expect(identify("/home/sam/gone")).toBeNull();
    expect(folderIdentityOf({ dev: 1n, ino: 0n, isDirectory: () => true })).toBeNull();
    await expect(
      folderIdentity("/x", () => Promise.reject(new Error("EACCES"))),
    ).resolves.toBeNull();
    expect(sameFolder(null, null)).toBe(false);
    expect(sameFolder(null, { dev: 1n, ino: 1n })).toBe(false);
  });
});

describe("deepestRootSync", () => {
  it("finds a root through other capitals and keeps the path's own spelling as the anchor", () => {
    expect(
      deepestRootSync("/home/sam/NOTES/plans", roots("/home/sam/Notes"), identify, list),
    ).toEqual({ entry: "/home/sam/Notes", root: "/home/sam/Notes", anchor: "/home/sam/NOTES" });
    expect(deepestRootSync("/HOME/sam/notes", roots("/home/sam/Notes"), identify, list)).toBeNull();
    expect(
      deepestRootSync("/home/SAM/notes", roots("/home/sam/Notes"), identify, list),
    ).toMatchObject({ entry: "/home/sam/Notes", anchor: "/home/SAM/notes" });
  });

  it("refuses a sibling whose name starts like the root, and another folder spelled with other capitals", () => {
    expect(
      deepestRootSync("/home/sam/notes-old", roots("/home/sam/Notes"), identify, list),
    ).toBeNull();
    expect(deepestRootSync("/srv/notes", roots("/srv/Notes"), identify, list)).toBeNull();
  });

  it("does not match a root reached under another name, as through a bind mount", () => {
    // /view/notes is /data/Notes mounted again. A mount inside either one can
    // put another file at the same place below it.
    const mounted = caseFoldDisk(
      { "/data/Notes/docs/a.md": "file", "/view/notes/docs/a.md": "file" },
      {
        foldsCase: () => false,
        identities: { "/data/Notes": { dev: 5n, ino: 5n }, "/view/notes": { dev: 5n, ino: 5n } },
      },
    );
    const probe = vi.fn((path: string) => folderIdentitySync(path, mounted.stat));
    expect(deepestRootSync("/view/notes/docs/a.md", roots("/data/Notes"), probe)).toBeNull();
    expect(probe).not.toHaveBeenCalled();
  });
});

describe("pathUnderRoot", () => {
  const identifyAsync = async (path: string) => identify(path);
  const listAsync = async (path: string) => list(path);

  it("refuses a path outside the root, a sibling, and another folder on a disk that tells capitals apart", async () => {
    await expect(
      pathUnderRoot("/home/sam/Notes", "/home/sam", identifyAsync, listAsync),
    ).resolves.toBeNull();
    await expect(
      pathUnderRoot("/home/sam/Notes", "/home/sam/NOTES-old/a.md", identifyAsync, listAsync),
    ).resolves.toBeNull();
    await expect(
      pathUnderRoot("/srv/Notes", "/srv/notes/a.md", identifyAsync, listAsync),
    ).resolves.toBeNull();
    const mounted = caseFoldDisk(
      { "/data/Notes/docs/a.md": "file", "/view/notes/docs/a.md": "file" },
      {
        foldsCase: () => false,
        identities: { "/data/Notes": { dev: 5n, ino: 5n }, "/view/notes": { dev: 5n, ino: 5n } },
      },
    );
    await expect(
      pathUnderRoot("/data/Notes", "/view/notes/docs", async (path) =>
        folderIdentitySync(path, mounted.stat),
      ),
    ).resolves.toBeNull();
  });
});
