import { describe, expect, it } from "vitest";
import type { ShareAccess } from "@dohc/security-contract/share-selector";
import { explorerMenuEntries, pathInShareMount, type ExplorerMenuScope } from "./explorerMenu";

// WHAT THE MENU OFFERS, driven rather than read.
//
// This menu is a security surface: main owns it so a renderer cannot add an
// item back, and it has to mirror the write gates behind it. Until this suite
// it could only be pinned by reading main's source, and a source pin proves
// position, never behaviour — it cannot tell a menu that offers the right
// items from one that offers all of them.

const WRITES = [
  "new-file",
  "new-folder",
  "new-collection",
  "import-files",
  "rename",
  "set-icon",
  "delete",
];

function scope(overrides: Partial<ExplorerMenuScope> = {}): ExplorerMenuScope {
  return {
    kind: "file",
    surface: "files",
    pinned: false,
    isMountPath: false,
    hasMountRecord: false,
    canShare: false,
    shareView: null,
    ...overrides,
  };
}

function commands(overrides: Partial<ExplorerMenuScope> = {}): string[] {
  return explorerMenuEntries(scope(overrides), "linux").flatMap((entry) =>
    entry.kind === "item" ? [entry.id] : [],
  );
}

const shareView = (access: ShareAccess | null, ended = false) => ({ access, ended });

describe("an ordinary workspace", () => {
  it("offers every file operation", () => {
    expect(commands({ kind: "root" })).toEqual([
      "new-file",
      "new-folder",
      "new-collection",
      "import-files",
      "export-zip",
    ]);
    expect(commands({ kind: "folder" })).toEqual([
      "new-file",
      "new-folder",
      "new-collection",
      "import-files",
      "rename",
      "pin",
      "show-history",
      "copy-path",
      "export-zip",
      "open-externally",
      "delete",
    ]);
    expect(commands({ kind: "file" })).toEqual([
      "rename",
      "pin",
      "copy-path",
      "export-zip",
      "open-externally",
      "delete",
    ]);
  });

  it("offers Share… only where the workspace can grant one", () => {
    expect(commands({ kind: "file", canShare: true })).toContain("share");
    expect(commands({ kind: "file", canShare: false })).not.toContain("share");
  });

  it("offers Set icon… only for a row that keeps an icon", () => {
    expect(commands({ kind: "file", iconable: true })).toEqual([
      "rename",
      "set-icon",
      "pin",
      "copy-path",
      "export-zip",
      "open-externally",
      "delete",
    ]);
    expect(commands({ kind: "folder", iconable: true })).toContain("set-icon");
    expect(commands({ kind: "file" })).not.toContain("set-icon");
    expect(commands({ kind: "root", iconable: true })).not.toContain("set-icon");
    expect(commands({ kind: "file", iconable: true, count: 2 })).not.toContain("set-icon");
  });

  it("offers Unpin for a pinned path", () => {
    expect(commands({ pinned: true })).toContain("unpin");
    expect(commands({ pinned: true })).not.toContain("pin");
  });

  it("omits folder creation items and Show history for a data Collection folder in Files", () => {
    expect(commands({ kind: "folder", object: "data-collection", iconable: true })).toEqual([
      "rename",
      "set-icon",
      "pin",
      "copy-path",
      "export-zip",
      "open-externally",
      "delete",
    ]);
    // Document Collection folders still allow creating pages inside them and viewing folder history.
    expect(commands({ kind: "folder", object: "collection", iconable: true })).toContain(
      "new-file",
    );
    expect(commands({ kind: "folder", object: "collection", iconable: true })).toContain(
      "show-history",
    );
    expect(commands({ kind: "folder", object: "app", iconable: true })).toContain("show-history");
    expect(commands({ kind: "file" })).not.toContain("show-history");
    expect(commands({ kind: "root" })).not.toContain("show-history");
    expect(commands({ kind: "folder", count: 2 })).not.toContain("show-history");
  });
});

describe("a share view", () => {
  it("offers the four routed operations and New collection at edit, and never New folder", () => {
    expect(commands({ kind: "folder", shareView: shareView("edit") })).toEqual([
      "new-file",
      "new-collection",
      "import-files",
      "rename",
      "pin",
      "show-history",
      "copy-path",
      "export-zip",
      "open-externally",
      "delete",
    ]);
    expect(commands({ kind: "root", shareView: shareView("edit") })).toEqual([
      "new-file",
      "new-collection",
      "import-files",
      "export-zip",
    ]);
    expect(
      commands({ kind: "folder", shareView: shareView("edit") }),
      "a share view offering New folder promises a change no moment can state",
    ).not.toContain("new-folder");
  });

  for (const [label, view] of [
    ["view", shareView("view")],
    ["comment", shareView("comment")],
    ["a grant this process cannot read", shareView(null)],
    ["an ended edit share", shareView("edit", true)],
  ] as const) {
    it(`offers no file operation at ${label}`, () => {
      for (const kind of ["root", "folder", "file"] as const) {
        const offered = commands({ kind, shareView: view, iconable: true });
        for (const write of WRITES) {
          expect(
            offered,
            `a menu that ignores the level offers ${write} at ${label}, which the handler behind it refuses`,
          ).not.toContain(write);
        }
      }
      expect(commands({ kind: "file", shareView: view })).toEqual([
        "pin",
        "copy-path",
        "export-zip",
        "open-externally",
      ]);
      expect(commands({ kind: "root", shareView: view })).toEqual(["export-zip"]);
    });
  }

  it("never offers Share…, even when told it could", () => {
    // Someone else's files are not this account's to grant. main computes
    // `canShare` from the same fact, but a defense that only exists in main is
    // not one the menu performs — so this asks with canShare true, which is
    // the only way the assertion can fail when the guard is absent.
    for (const access of ["edit", "comment", "view"] as const) {
      expect(
        commands({ kind: "file", shareView: shareView(access), canShare: true }),
        "a share view offers Share… for files this account cannot grant",
      ).not.toContain("share");
    }
    expect(commands({ kind: "file", shareView: null, canShare: true })).toContain("share");
  });
});

// A joined workspace: main passes the role the relay last named.
describe("a joined workspace", () => {
  const joined = (access: ShareAccess) => ({ access, ended: false, membership: true });

  it("offers New folder at Edit to an admin only", () => {
    for (const kind of ["root", "folder"] as const) {
      expect(commands({ kind, shareView: joined("edit"), memberRole: "admin" })).toContain(
        "new-folder",
      );
      expect(commands({ kind, shareView: joined("edit"), memberRole: "member" })).not.toContain(
        "new-folder",
      );
      expect(
        commands({ kind, shareView: joined("edit") }),
        "a role the relay has not named is no role",
      ).not.toContain("new-folder");
    }
    expect(commands({ kind: "root", shareView: joined("comment"), memberRole: "admin" })).toEqual([
      "export-zip",
    ]);
  });

  it("names a new page as the rest of dohc does", () => {
    const labels = explorerMenuEntries(
      scope({ kind: "root", shareView: joined("edit"), memberRole: "admin" }),
      "linux",
    ).flatMap((entry) => (entry.kind === "item" ? [entry.label] : []));
    expect(labels.slice(0, 2)).toEqual(["New page", "New folder"]);
  });

  it("offers no create, rename, delete or import while another account is signed in", () => {
    for (const kind of ["root", "folder", "file"] as const) {
      const offered = commands({
        kind,
        shareView: { ...joined("edit"), writer: "other" },
        memberRole: "admin",
        iconable: true,
      });
      for (const id of [
        "new-file",
        "new-folder",
        "new-collection",
        "import-files",
        "rename",
        "set-icon",
        "delete",
      ])
        expect(offered).not.toContain(id);
    }
  });
});

describe("a share mount inside an ordinary workspace", () => {
  it("stays read-only, and offers mount controls at its root", () => {
    const atRoot = commands({
      kind: "folder",
      isMountPath: true,
      hasMountRecord: true,
    });
    expect(atRoot).toEqual([
      "refresh-share-mount",
      "pin",
      "export-zip",
      "open-externally",
      "unmount-share",
    ]);
    for (const write of WRITES) {
      expect(
        atRoot,
        `a mount offering ${write} writes a projection of someone else's files`,
      ).not.toContain(write);
    }
    expect(commands({ kind: "file", isMountPath: true, hasMountRecord: false })).toEqual([
      "refresh-share-mount",
      "pin",
      "export-zip",
      "open-externally",
    ]);
  });
});

describe("a path inside a share added to the workspace", () => {
  it("counts the share's folder and everything in it, and nothing beside it", () => {
    const labels = ["ice", "ana"];
    expect(pathInShareMount("shared-with-me/ice", labels)).toBe(true);
    expect(pathInShareMount("shared-with-me/ice/p1 idle.md", labels)).toBe(true);
    expect(pathInShareMount("shared-with-me/ana/notes/plan.md", labels)).toBe(true);
    expect(pathInShareMount("shared-with-me", labels)).toBe(false);
    expect(pathInShareMount("shared-with-me/iceberg/a.md", labels)).toBe(false);
    expect(pathInShareMount("shared-with-me/gone/a.md", labels)).toBe(false);
  });
});

describe("Show in the file manager", () => {
  it.each([
    ["darwin", "Show in Finder"],
    ["win32", "Show in File Explorer"],
    ["linux", "Show in file manager"],
  ] as const)("names the %s file manager wherever the menu reveals a path", (platform, label) => {
    for (const overrides of [
      { kind: "file" },
      { kind: "folder" },
      { kind: "folder", isMountPath: true, hasMountRecord: true },
    ] as const) {
      const reveal = explorerMenuEntries(scope(overrides), platform).filter(
        (entry) => entry.kind === "item" && entry.id === "open-externally",
      );
      expect(reveal, JSON.stringify(overrides)).toEqual([
        { kind: "item", label, id: "open-externally" },
      ]);
    }
  });
});

describe("a selection of several rows", () => {
  const labels = (overrides: Partial<ExplorerMenuScope>) =>
    explorerMenuEntries(scope(overrides), "linux").map((entry) =>
      entry.kind === "item" ? entry.label : "-",
    );

  it("offers only what acts on every row, and says how many", () => {
    expect(labels({ kind: "file", count: 3 })).toEqual(["Pin 3 items", "-", "Delete 3 items"]);
    expect(labels({ kind: "folder", count: 2, canShare: true })).toEqual([
      "Pin 2 items",
      "-",
      "Delete 2 items",
    ]);
  });

  it("unpins when every row is pinned", () => {
    expect(labels({ kind: "file", count: 4, pinned: true })).toEqual([
      "Unpin 4 items",
      "-",
      "Delete 4 items",
    ]);
  });

  it.each([
    ["a read-only share view", { shareView: shareView("view") }],
    ["a share mount", { isMountPath: true, hasMountRecord: true }],
  ] as const)("offers no delete in %s", (_label, overrides) => {
    expect(labels({ kind: "file", count: 2, ...overrides })).toEqual(["Pin 2 items"]);
  });

  it("leaves the root menu as it is", () => {
    expect(commands({ kind: "root", count: 2 })).toEqual(commands({ kind: "root" }));
  });
});

describe("Home sidebar menus", () => {
  const labels = (overrides: Partial<ExplorerMenuScope>) =>
    explorerMenuEntries(scope(overrides), "linux").map((entry) =>
      entry.kind === "item" ? entry.label : "-",
    );

  it("omits New folder and Import files from Home root, keeps New page on Pages folders, and omits create/import on Home objects", () => {
    expect(labels({ kind: "root", surface: "home" })).toEqual([
      "New page",
      "New Collection…",
      "-",
      "Export workspace as zip…",
    ]);
    expect(labels({ kind: "folder", surface: "home", canShare: true })).toEqual([
      "Share…",
      "-",
      "New page",
      "-",
      "Rename",
      "Pin",
      "Show history",
      "-",
      "Copy path",
      "Export as zip…",
      "Show in file manager",
      "-",
      "Delete",
    ]);
    expect(labels({ kind: "folder", surface: "home-object", canShare: true })).toEqual([
      "Share…",
      "-",
      "Rename",
      "Pin",
      "Show history",
      "-",
      "Copy path",
      "Export as zip…",
      "Show in file manager",
      "-",
      "Delete",
    ]);
  });

  it("strictly narrows Files across every share, role, mount, and selection combination without stray separators", () => {
    const views: Array<Pick<ExplorerMenuScope, "shareView" | "memberRole">> = [
      { shareView: null },
      { shareView: shareView("edit") },
      { shareView: shareView("comment") },
      { shareView: shareView("view") },
      { shareView: shareView(null) },
      { shareView: shareView("edit", true) },
      { shareView: { access: "edit", ended: false, membership: true }, memberRole: "admin" },
      { shareView: { access: "edit", ended: false, membership: true }, memberRole: "member" },
      { shareView: { access: "edit", ended: false, membership: true } },
      { shareView: { access: "comment", ended: false, membership: true }, memberRole: "admin" },
      {
        shareView: { access: "edit", ended: false, membership: true, writer: "other" },
        memberRole: "admin",
      },
    ];
    for (const view of views) {
      for (const kind of ["root", "folder", "file"] as const) {
        for (const isMountPath of [false, true]) {
          for (const canShare of [false, true]) {
            for (const count of [undefined, 2] as const) {
              const base: Partial<ExplorerMenuScope> = {
                ...view,
                kind,
                isMountPath,
                hasMountRecord: isMountPath,
                canShare,
                ...(count ? { count } : {}),
              };
              const filesCommands = new Set(commands({ ...base, surface: "files" }));
              for (const surface of ["home", "home-object"] as const) {
                const entries = explorerMenuEntries(scope({ ...base, surface }), "linux");
                const offered = entries.flatMap((entry) =>
                  entry.kind === "item" ? [entry.id] : [],
                );
                for (const id of offered) {
                  expect(filesCommands.has(id), `${surface}:${kind}:${id}`).toBe(true);
                }
                expect(offered).not.toContain("new-folder");
                expect(offered).not.toContain("import-files");
                if (surface === "home-object" && kind === "folder") {
                  for (const create of ["new-file", "new-folder", "new-collection", "import-files"])
                    expect(offered).not.toContain(create);
                }
                expect(entries[0]?.kind).not.toBe("separator");
                expect(entries[entries.length - 1]?.kind).not.toBe("separator");
                const removal = entries.findIndex(
                  (entry) =>
                    entry.kind === "item" &&
                    (entry.id === "delete" || entry.id === "unmount-share"),
                );
                if (removal !== -1) {
                  expect(removal, `${surface}:${kind}: removal last`).toBe(entries.length - 1);
                  if (removal > 0) expect(entries[removal - 1]?.kind).toBe("separator");
                }
                for (let i = 1; i < entries.length; i++) {
                  expect(
                    entries[i - 1]?.kind === "separator" && entries[i]?.kind === "separator",
                  ).toBe(false);
                }
              }
            }
          }
        }
      }
    }
  });
});
