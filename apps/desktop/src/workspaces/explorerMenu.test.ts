import { describe, expect, it } from "vitest";
import type { ShareAccess } from "@dohc/security-contract/share-selector";
import { explorerMenuEntries, type ExplorerMenuScope } from "./explorerMenu";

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

describe("a share view", () => {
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

  it("offers no create, rename, delete or import while another account is signed in", () => {
    for (const kind of ["root", "folder", "file"] as const) {
      const offered = commands({
        kind,
        shareView: { ...joined("edit"), writer: "other" },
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
