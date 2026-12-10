import { describe, expect, it, vi } from "vitest";
import { deferred, type Deferred } from "../testing/deferred";
import { caseFoldDisk } from "../testing/caseFoldDisk";
import {
  confirmOpenPathWorkspace,
  createOpenPathOpener,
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

// /home ignores capitals, as an ext4 casefold folder does, and Linux realpath
// keeps the capitals it was given. /srv tells capitals apart.
function linuxDisk(
  entries: Record<string, "file" | "folder">,
  manifests: string[] = [],
  knowsInodes = true,
): OpenPathFileSystem {
  const disk = caseFoldDisk(entries, {
    foldsCase: (folder) => folder === "/home" || folder.startsWith("/home/"),
  });
  return {
    realPath: disk.realPath,
    kindOf: disk.kindOf,
    hasManifest: (folder) =>
      manifests.some((manifest) => disk.stored(manifest) === disk.stored(folder)),
    folderIdentity: (path) => (knowsInodes ? folderIdentitySync(path, disk.stat) : null),
    folderNames: disk.names,
  };
}

const linuxHome = "/home/sam";
const linuxNotes = { workspaceId: "ws-notes", rootPath: "/home/sam/Notes" };
const linuxTrip = { workspaceId: "ws-trip", rootPath: "/home/sam/Notes/Trip" };
const linuxEntries = {
  "/home/sam/Notes/plans/q3.md": "file",
  "/home/sam/Notes/Trip/day-1.md": "file",
  "/home/sam/Notes-old/a.md": "file",
  "/srv/Notes/a.md": "file",
  "/srv/notes/a.md": "file",
} as const;

function resolveOnLinux(
  path: string,
  options: {
    workspaces?: { workspaceId: string; rootPath: string }[];
    manifests?: string[];
    knowsInodes?: boolean;
  } = {},
) {
  return resolveOpenPathTarget(path, {
    workspaces: options.workspaces ?? [linuxNotes, linuxTrip],
    home: linuxHome,
    platform: "linux",
    fs: linuxDisk(linuxEntries, options.manifests, options.knowsInodes),
  });
}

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

  it("opens the workspace but no tab for a file in its .dohc folder", () => {
    expect(
      resolve("/Users/sam/dohc/notes/.dohc/manifest.json", {
        "/Users/sam/dohc/notes/.dohc/manifest.json": "file",
      }),
    ).toEqual({ kind: "workspace", workspace: notes, file: null });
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
  it("opens a file through other capitals of a registered folder in that workspace", () => {
    const opened = { kind: "workspace", workspace: linuxNotes, file: "plans/q3.md" };
    expect(resolveOnLinux("/home/sam/NOTES/plans/q3.md")).toEqual(opened);
    expect(resolveOnLinux("/home/SAM/notes/plans/q3.md")).toEqual(opened);
    expect(resolveOnLinux("/home/sam/notes")).toEqual({
      kind: "workspace",
      workspace: linuxNotes,
      file: null,
    });
  });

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

function opener(entries: Record<string, "file" | "folder">, manifests: string[] = []) {
  const workspaces: { workspaceId: string; rootPath: string }[] = [notes];
  const answers: Deferred<boolean>[] = [];
  const deps = {
    confirm: vi.fn(() => {
      const answer = deferred<boolean>();
      answers.push(answer);
      return answer.promise;
    }),
    register: vi.fn(async (rootPath: string) => {
      const workspace = { workspaceId: `ws-${workspaces.length}`, rootPath };
      workspaces.push(workspace);
      return workspace;
    }),
    activate: vi.fn(async () => undefined),
  };
  const open = createOpenPathOpener<{ workspaceId: string; rootPath: string }, string>({
    workspaces: () => workspaces,
    home: () => home,
    platform: "darwin",
    fs: disk({ ...base, ...entries }, manifests),
    ...deps,
  });
  return { open, answers, ...deps };
}

describe("createOpenPathOpener", () => {
  it("asks once and registers once for files opened together from one new folder", async () => {
    const h = opener({
      "/Users/sam/Downloads": "folder",
      "/Users/sam/Downloads/a.md": "file",
      "/Users/sam/Downloads/b.md": "file",
    });
    const first = h.open("/Users/sam/Downloads/a.md", "window");
    const second = h.open("/Users/sam/Downloads/b.md", "window");
    await vi.waitFor(() => expect(h.confirm).toHaveBeenCalledTimes(1));
    h.answers[0]!.resolve(true);
    const downloads = { workspaceId: "ws-1", rootPath: "/Users/sam/Downloads" };
    await expect(first).resolves.toEqual(downloads);
    await expect(second).resolves.toEqual(downloads);
    expect(h.confirm).toHaveBeenCalledTimes(1);
    expect(h.register).toHaveBeenCalledTimes(1);
    expect(h.activate.mock.calls).toEqual([
      [downloads, "a.md", "window"],
      [downloads, "b.md", "window"],
    ]);
  });

  it("asks before a folder that already has a manifest, and Cancel opens nothing", async () => {
    const h = opener({ "/Users/sam/unzipped": "folder", "/Users/sam/unzipped/a.md": "file" }, [
      "/Users/sam/unzipped",
    ]);
    const opened = h.open("/Users/sam/unzipped/a.md");
    await vi.waitFor(() =>
      expect(h.confirm).toHaveBeenCalledWith(
        { kind: "folder", rootPath: "/Users/sam/unzipped", hasManifest: true, file: "a.md" },
        undefined,
      ),
    );
    h.answers[0]!.resolve(false);
    await expect(opened).resolves.toBeNull();
    expect(h.register).not.toHaveBeenCalled();
    expect(h.activate).not.toHaveBeenCalled();
  });
});

describe("confirmOpenPathWorkspace", () => {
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
      message: 'Open "Notes" as a workspace?',
      detail:
        "OneDrive can corrupt your workspace data when syncing across computers. " +
        "Move this folder outside OneDrive first, or open it here. Then dohc opens plan.md.",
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
