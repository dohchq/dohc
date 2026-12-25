import { describe, expect, it } from "vitest";
import {
  isReservedPath,
  stateFolderOverlap,
  validateWorkspaceRootChoice,
  validateUserMaterializePath,
  validateUserReadPath,
  validateUserWritePath,
  hasEngineIgnoredSegment,
} from "./paths";

describe("reserved paths", () => {
  it("reserves the top-level shared-with-me sync folder", () => {
    expect(isReservedPath("shared-with-me/alex/brief.md")).toBe(true);
    expect(isReservedPath("Shared-With-Me./alex/brief.md")).toBe(true);
    expect(isReservedPath("notes/shared-with-me/brief.md")).toBe(false);

    const result = validateUserWritePath("shared-with-me/alex/brief.md");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("reserved");
  });

  it("read validation still refuses .dohc, traversal, and ignored segments", () => {
    for (const candidate of [
      ".dohc/settings.json",
      "notes/.dohc/x.md",
      "shared-with-me/../.dohc/x.md",
      "../escape.md",
      "%2e%2e/sneak.md",
      "node_modules/pkg/index.js",
    ]) {
      expect(validateUserReadPath(candidate, { platform: "linux" }).ok).toBe(false);
    }
  });
});

describe("path traversal", () => {
  const traversals = [
    "../escape.md",
    "%2e%2e/sneak.md",
    "..\\windows\\system32",
    "%252e%252e/double-encoded.md",
    "..%2fescape.md",
  ];

  for (const candidate of traversals) {
    it(`rejects traversal: ${JSON.stringify(candidate)}`, () => {
      const result = validateUserWritePath(candidate);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe("traversal");
    });
  }

  it("rejects Windows drive-qualified and UNC write paths", () => {
    for (const candidate of [
      "C:\\Users\\ice\\secret.md",
      "C:/Users/sam/secret.md",
      "\\\\server\\share\\secret.md",
    ]) {
      const result = validateUserWritePath(candidate);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe("absolute");
    }
  });

  it("rejects encoded-slash absolute paths", () => {
    const result = validateUserWritePath("%2fetc/passwd");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("absolute");
  });
});

describe("Check A — reserved-path (security core, every surface, every platform)", () => {
  // 8.3 short-name aliases of `.dohc`: on Windows these resolve to the reserved
  // dir, so they must be refused on reads and writes on every platform (the
  // guard can't depend on running where the alias expands).
  const dohcAliases = [
    "DOHC~1",
    "dohc~1",
    "DOHC~1/engine.db",
    "notes/DOHC~1/x.md",
    "DOHC~1./x.md",
    "DOHC~100", // 4 + "~" + 3 digits = 8 chars, the longest valid form
  ];

  it("rejects `.dohc` 8.3 aliases as reserved on write, read, and materialize", () => {
    for (const candidate of dohcAliases) {
      expect(validateUserWritePath(candidate)).toEqual({ ok: false, reason: "reserved" });
      expect(validateUserReadPath(candidate, { platform: "linux" })).toEqual({
        ok: false,
        reason: "reserved",
      });
      expect(validateUserMaterializePath(candidate, { platform: "win32" })).toMatchObject({
        ok: false,
        reason: "reserved",
      });
      expect(validateUserMaterializePath(candidate, { platform: "linux" })).toMatchObject({
        ok: false,
        reason: "reserved",
      });
      expect(isReservedPath(candidate)).toBe(true);
    }
  });

  it("rejects `shared-with-me` 8.3 aliases on write but allows them on read", () => {
    for (const candidate of ["SHARED~1/alex/brief.md", "share~10/x.md", "SHARED~2", "shar~100"]) {
      expect(validateUserWritePath(candidate)).toEqual({ ok: false, reason: "reserved" });
      expect(validateUserMaterializePath(candidate, { platform: "win32" })).toMatchObject({
        ok: false,
        reason: "reserved",
      });
      expect(validateUserReadPath(candidate, { platform: "win32" }).ok).toBe(true);
    }
  });
});

describe("Check B — materialize hazard (disk-write only, win32-gated)", () => {
  // Host-legal off Windows, unsafe to write onto a Windows disk, and not
  // reserved aliases: ADS/drive colons, device names, generic 8.3 shapes.
  const hazards = [
    "notes.md:hidden",
    "C:foo",
    "a/b:stream/c.md",
    "nul",
    "CON.md.txt",
    "com1.tar.gz",
    "docs/nul.md",
    "NUL .txt",
    "nul.",
    "conout$.md",
    "CLOCK$",
    "LONGDI~1/notes.md",
    "report~1.pdf",
    "DOHC~12345", // 8.3-SHAPED but too long to be a real `.dohc` alias
  ];

  it("rejects hazards on a Windows materialize with a typed reason", () => {
    for (const candidate of hazards) {
      expect(validateUserMaterializePath(candidate, { platform: "win32" })).toEqual({
        ok: false,
        reason: "unsupported-name",
      });
    }
  });

  it("blocks ADS-colon on WINDOWS reads only (not device/8.3 names)", () => {
    // A colon in a workspace-relative read path is always an ADS reference on
    // Windows, which dohc never reads.
    for (const candidate of ["notes.md:hidden", "C:foo", "docs/report.md:stream"]) {
      expect(validateUserReadPath(candidate, { platform: "win32" })).toEqual({
        ok: false,
        reason: "unsupported-name",
      });
      expect(validateUserReadPath(candidate, { platform: "linux" }).ok).toBe(true);
    }
    // Non-colon hazards (device names, 8.3 shapes) still read fine on Windows —
    // an existing file with that name must stay readable/capturable.
    for (const candidate of ["nul.md", "report~1.pdf", "CONIN$", "LONGDI~1/notes.md"]) {
      expect(validateUserReadPath(candidate, { platform: "win32" }).ok).toBe(true);
    }
    // Ordinary names read fine on Windows.
    for (const candidate of ["notes/today.md", "finance/q1 report.md", "a/b/c.txt"]) {
      expect(validateUserReadPath(candidate, { platform: "win32" }).ok).toBe(true);
    }
  });
});

describe("workspace root choice", () => {
  it("rejects the filesystem root and the home directory itself", () => {
    for (const dangerous of ["/", "/home/sam", "/home/sam/"]) {
      expect(validateWorkspaceRootChoice(dangerous, "/home/sam", "linux").ok).toBe(false);
    }
    for (const dangerous of ["C:\\", "C:/", "C:\\Users\\sam"]) {
      expect(validateWorkspaceRootChoice(dangerous, "C:/Users/sam", "win32").ok).toBe(false);
    }
  });
});

describe("a workspace root that overlaps dohc's state folder", () => {
  const cases = [
    {
      platform: "win32",
      state: "C:/Users/sam/AppData/Roaming/dohc",
      holders: [
        "C:/Users/sam/AppData",
        "C:\\Users\\sam\\AppData\\Roaming",
        "c:/users/sam/appdata/roaming/DOHC",
      ],
      inside: [
        "C:\\Users\\sam\\AppData\\Roaming\\dohc\\cli-bin",
        "c:/users/sam/appdata/roaming/DOHC/live-draft-recovery/notes",
      ],
    },
    {
      platform: "linux",
      state: "/home/sam/.config/dohc",
      holders: ["/home/sam/.config", "/home/sam/.config/dohc", "/home/sam/.config/./"],
      inside: [
        "/home/sam/.config/dohc/cli-bin",
        "/home/sam/.config/dohc/live-draft-recovery/notes/",
      ],
    },
  ];

  it.each(cases)(
    "refuses the state folder and every folder above it on $platform",
    ({ platform, state, holders }) => {
      for (const root of holders)
        expect(stateFolderOverlap(root, state, platform), root).toBe("holds");
    },
  );

  it.each(cases)(
    "refuses every folder inside the state folder on $platform",
    ({ platform, state, inside }) => {
      for (const root of inside)
        expect(stateFolderOverlap(root, state, platform), root).toBe("inside");
    },
  );
});

describe("Windows trailing dot/space aliasing", () => {
  it("rejects .dohc disguised with trailing dots or spaces", () => {
    expect(validateUserWritePath(".dohc./x.md")).toEqual({ ok: false, reason: "reserved" });
    expect(validateUserWritePath(".dohc /x.md")).toEqual({ ok: false, reason: "reserved" });
    expect(validateUserWritePath(".DOHC./x.md")).toEqual({ ok: false, reason: "reserved" });
  });

  it("rejects traversal disguised with trailing dots or spaces", () => {
    expect(validateUserWritePath(".. /secret.md")).toEqual({ ok: false, reason: "traversal" });
    expect(validateUserWritePath("a/.. ./b.md").ok).toBe(false);
  });
});

describe("hasEngineIgnoredSegment (Rust capture floor parity)", () => {
  it.each(["linux", "win32"] as const)("folds reserved names on %s", (platform) => {
    for (const name of [
      ".dohc",
      ".DOHC",
      ".Dohc",
      ".do‍hc",
      ".GIT",
      "NODE_MODULES",
      ".DOHC-WRITE-tmp",
    ]) {
      const path = `notes/${name}/engine/store`;
      expect(hasEngineIgnoredSegment(path, platform), path).toBe(true);
      expect(validateUserWritePath(path), path).toEqual({ ok: false, reason: "reserved" });
      expect(validateUserMaterializePath(path, { platform }), path).toEqual({
        ok: false,
        reason: "reserved",
      });
    }
    for (const name of ["dohc", ".dohc-notes", "my-dohc", "my-node_modules"]) {
      expect(hasEngineIgnoredSegment(`${name}/notes.md`, platform)).toBe(false);
      expect(validateUserWritePath(`${name}/notes.md`).ok).toBe(true);
    }
  });

  it("hides OS metadata", () => {
    for (const path of [
      ".DS_Store",
      "notes/.ds_store",
      "notes/._draft.md",
      "notes/Icon\r",
      ".Spotlight-V100/Store-V2/index",
      "photos/Thumbs.db",
      "Desktop.ini",
    ]) {
      expect(hasEngineIgnoredSegment(path, "linux"), path).toBe(true);
      expect(validateUserWritePath(path), path).toEqual({ ok: false, reason: "reserved" });
    }
    for (const path of ["notes/DS_Store.md", "notes/Icon.png", "notes/_draft.md"]) {
      expect(hasEngineIgnoredSegment(path, "linux"), path).toBe(false);
    }
  });
});
