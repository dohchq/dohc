import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_WORKSPACE_SETTINGS, WorkspaceSettingsResult } from "./workspaceSettings";
import {
  MAX_WORKSPACE_SETTINGS_FILE_BYTES,
  readWorkspaceSettingsFile,
  resetWorkspaceSettingsFile,
  saveWorkspaceSettingsFile,
  WORKSPACE_SETTINGS_FILE,
  writeWorkspaceSettingsFile,
} from "./workspaceSettingsFile";

import { createTestScratch } from "./testTemp";
import { settingsFileNotice } from "../renderer/shell/useSettingsFileNotices";
import { fakeLocalStateOpens } from "../testing/preparedLocalState";
import { LocalStateUnavailableError } from "./workspaceLocalState";

const engine = fakeLocalStateOpens();
let workspaces = 0;
async function openedWorkspace(prefix = "dohc-workspace-settings-") {
  workspaces += 1;
  const workspace = {
    workspaceId: `settings-${workspaces}`,
    rootPath: await createTestScratch(prefix),
  };
  await engine.open(workspace);
  return workspace;
}
const settingsFile = (root: string) => join(root, ".dohc", "local", WORKSPACE_SETTINGS_FILE);

it("applies settings beside one unknown key and names it in one file notice", async () => {
  const workspace = await openedWorkspace("dohc-settings-unknown-key-");
  const root = workspace.rootPath;
  await writeWorkspaceSettingsFile(workspace, DEFAULT_WORKSPACE_SETTINGS);
  const path = settingsFile(root);
  const raw = {
    ...DEFAULT_WORKSPACE_SETTINGS,
    sites: { defaultPreviewMode: "static", futurePreview: true },
  };
  await writeFile(path, JSON.stringify(raw));
  const read = await readWorkspaceSettingsFile(workspace);
  expect(read.source).toBe("stored");
  expect(read.settings.sites.defaultPreviewMode).toBe("static");
  expect(read.ignored).toEqual([{ key: "sites.futurePreview", reason: "unknown" }]);
  expect(settingsFileNotice(".dohc/local/settings.local.json", read)).toBe(
    "dohc ignored sites.futurePreview in .dohc/local/settings.local.json because dohc does not recognize that setting. The other settings apply.",
  );
  await saveWorkspaceSettingsFile(workspace, { privacy: { confirmExternalLinks: false } });
  expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({
    sites: raw.sites,
    privacy: { confirmExternalLinks: false },
  });
});
// A seam on the one open each settings read makes: `stat` changes what that
// handle reports, and `afterOpen` runs between the open and the read. Pass-
// through until a test arms it.
const openSeam = vi.hoisted(() => ({
  stat: null as null | ((stats: import("node:fs").Stats) => import("node:fs").Stats),
  afterOpen: null as null | (() => Promise<void>),
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      const { stat, afterOpen } = openSeam;
      openSeam.stat = null;
      openSeam.afterOpen = null;
      await afterOpen?.();
      if (!stat) return handle;
      return new Proxy(handle, {
        get(target, key) {
          if (key === "stat") return async () => stat(await target.stat());
          const value: unknown = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
  };
});
const madeByAnotherUser = (stats: import("node:fs").Stats) =>
  Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { uid: stats.uid + 1 });

// A seam for the write-ordering test below: every settings read resolves the
// metadata directory first, so a gate here can hold one of them
// open while another write is fired. Pass-through until a test arms it.
const metadataGate = vi.hoisted(() => ({ pending: null as Promise<void> | null }));
vi.mock("./workspaceMetadata", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./workspaceMetadata")>();
  return {
    ...actual,
    resolveWorkspaceMetadataDir: async (rootPath: string, options?: { create: false }) => {
      const gate = metadataGate.pending;
      if (gate) {
        metadataGate.pending = null;
        await gate;
      }
      return options
        ? actual.resolveWorkspaceMetadataDir(rootPath, options)
        : actual.resolveWorkspaceMetadataDir(rootPath);
    },
  };
});

describe("workspace settings file store", () => {
  it("refuses a save or reset until the engine prepared .dohc/local, says why, and makes nothing", async () => {
    const workspace = {
      workspaceId: "settings-unopened",
      rootPath: await createTestScratch("dohc-workspace-settings-"),
    };
    const patch = { privacy: { confirmExternalLinks: false } };
    await expect(saveWorkspaceSettingsFile(workspace, patch)).rejects.toThrow(
      "dohc did not save this workspace's settings because the workspace has not finished opening. Try again when it opens.",
    );
    await expect(resetWorkspaceSettingsFile(workspace)).rejects.toThrow(
      "dohc did not reset this workspace's settings because the workspace has not finished opening. Try again when it opens.",
    );
    expect(await lstat(join(workspace.rootPath, ".dohc")).catch(() => null)).toBeNull();

    // The open could not keep the folder out of iCloud Drive.
    await engine.open(workspace, false);
    await expect(saveWorkspaceSettingsFile(workspace, patch)).rejects.toThrow(
      "dohc did not save this workspace's settings because it can't keep this computer's settings out of iCloud Drive. Restart dohc to try again.",
    );
    await expect(resetWorkspaceSettingsFile(workspace)).rejects.toThrow(
      "dohc did not reset this workspace's settings because it can't keep this computer's settings out of iCloud Drive. Restart dohc to try again.",
    );
    expect(await readdir(join(workspace.rootPath, ".dohc", "local"))).toEqual([]);
  });

  // These settings change what dohc does, such as whether a link opens
  // without asking, so only a file this user owns is used. Node reports no
  // owner on Windows.
  it.skipIf(process.platform === "win32")(
    "uses a settings file another user made in no case, and Reset replaces it",
    async () => {
      const workspace = await openedWorkspace();
      await saveWorkspaceSettingsFile(workspace, { privacy: { confirmExternalLinks: false } });
      const path = settingsFile(workspace.rootPath);
      engine.close(workspace);
      expect(
        (await readWorkspaceSettingsFile(workspace)).settings.privacy.confirmExternalLinks,
      ).toBe(false);
      await engine.open(workspace);
      openSeam.stat = madeByAnotherUser;
      const read = await readWorkspaceSettingsFile(workspace);
      expect(read.source).toBe("recovered");
      expect(read.settings.privacy.confirmExternalLinks).toBe(true);
      expect(read.warning).toBe(
        `Another user made the workspace settings file. dohc is using default settings. Fix ${path}. Or select Reset workspace in Advanced to replace it.`,
      );
      await resetWorkspaceSettingsFile(workspace);
      expect(await readWorkspaceSettingsFile(workspace)).toEqual({
        settings: DEFAULT_WORKSPACE_SETTINGS,
        source: "stored",
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not use a .dohc/local another user swapped in after the open",
    async () => {
      const workspace = await openedWorkspace();
      const folder = join(workspace.rootPath, ".dohc", "local");
      await rm(folder, { recursive: true });
      await mkdir(folder);
      await writeFile(
        settingsFile(workspace.rootPath),
        JSON.stringify({
          ...DEFAULT_WORKSPACE_SETTINGS,
          privacy: { confirmExternalLinks: false },
        }),
      );
      // Everything in the swapped folder is the other user's.
      const someoneElse = vi.spyOn(process, "getuid").mockReturnValue(process.getuid!() + 1);
      try {
        // With every uid but this user's, .dohc itself reads as theirs too.
        const read = await readWorkspaceSettingsFile(workspace);
        expect(read.settings.privacy.confirmExternalLinks).toBe(true);
        expect(read.warning).toMatch(
          /^This workspace's \.dohc(\/local)? belongs to another user, so dohc is using default settings\. Make it and everything in it yours again, then try again\.$/,
        );
      } finally {
        someoneElse.mockRestore();
      }
    },
  );

  // Another user could rewrite such a file in place without changing its
  // owner. On a Mac every local user is in staff. Node reports no mode on
  // Windows.
  it.skipIf(process.platform === "win32")(
    "refuses a settings file other users can write, and Reset writes one only this user can",
    async () => {
      const workspace = await openedWorkspace();
      await saveWorkspaceSettingsFile(workspace, { privacy: { confirmExternalLinks: false } });
      const path = settingsFile(workspace.rootPath);
      expect((await lstat(path)).mode & 0o777).toBe(0o600);
      await chmod(path, 0o664);
      const read = await readWorkspaceSettingsFile(workspace);
      expect(read.settings.privacy.confirmExternalLinks).toBe(true);
      expect(read.warning).toBe(
        `Other users can change the workspace settings file. dohc is using default settings. Fix ${path}. Or select Reset workspace in Advanced to replace it.`,
      );
      await resetWorkspaceSettingsFile(workspace);
      expect((await lstat(path)).mode & 0o777).toBe(0o600);
      expect(await readWorkspaceSettingsFile(workspace)).toEqual({
        settings: DEFAULT_WORKSPACE_SETTINGS,
        source: "stored",
      });
    },
  );

  it("corrupt, unsupported, and oversized files read as recovered and name the file", async () => {
    const corruptWorkspace = await openedWorkspace();
    const corrupt = corruptWorkspace.rootPath;
    await writeWorkspaceSettingsFile(corruptWorkspace, DEFAULT_WORKSPACE_SETTINGS);
    await writeFile(settingsFile(corrupt), "{not json");
    const corruptResult = await readWorkspaceSettingsFile(corruptWorkspace);
    expect(corruptResult.source).toBe("recovered");
    expect(corruptResult.settings).toEqual(DEFAULT_WORKSPACE_SETTINGS);
    expect(corruptResult.warning).toContain(settingsFile(corrupt));
    expect(corruptResult.warning).toContain("Reset workspace");

    for (const body of [JSON.stringify({ version: 2 }), JSON.stringify([]), JSON.stringify(null)]) {
      const invalidWorkspace = await openedWorkspace();
      const invalid = invalidWorkspace.rootPath;
      await writeWorkspaceSettingsFile(invalidWorkspace, DEFAULT_WORKSPACE_SETTINGS);
      await writeFile(settingsFile(invalid), body);
      const invalidResult = await readWorkspaceSettingsFile(invalidWorkspace);
      expect(invalidResult.source, body).toBe("recovered");
      expect(invalidResult.settings, body).toEqual(DEFAULT_WORKSPACE_SETTINGS);
      expect(invalidResult.warning, body).toContain("could not be read");
    }

    const hugeWorkspace = await openedWorkspace();
    const huge = hugeWorkspace.rootPath;
    await writeWorkspaceSettingsFile(hugeWorkspace, DEFAULT_WORKSPACE_SETTINGS);
    await writeFile(
      settingsFile(huge),
      JSON.stringify({ padding: "x".repeat(MAX_WORKSPACE_SETTINGS_FILE_BYTES) }),
    );
    const hugeResult = await readWorkspaceSettingsFile(hugeWorkspace);
    expect(hugeResult.source).toBe("recovered");
    expect(hugeResult.settings).toEqual(DEFAULT_WORKSPACE_SETTINGS);
    expect(hugeResult.warning).toContain("too large");

    // The warning crosses the IPC boundary; a path must not overflow its bound.
    expect(WorkspaceSettingsResult.parse(hugeResult)).toEqual(hugeResult);
  });

  it("keeps both patches when two saves overlap", async () => {
    // Two controls changed before the first save settles: without a queue both
    // read the same old file and the later merge drops the earlier patch —
    // while the dialog reports it saved.
    const workspace = await openedWorkspace();
    await writeWorkspaceSettingsFile(workspace, DEFAULT_WORKSPACE_SETTINGS);

    const [first, second] = await Promise.all([
      saveWorkspaceSettingsFile(workspace, { privacy: { confirmExternalLinks: false } }),
      saveWorkspaceSettingsFile(workspace, { files: { attachmentFolderName: "media" } }),
    ]);
    expect(first.refusal).toBeUndefined();
    expect(second.refusal).toBeUndefined();

    const onDisk = await readWorkspaceSettingsFile(workspace);
    expect(onDisk.settings.privacy.confirmExternalLinks).toBe(false);
    expect(onDisk.settings.files.attachmentFolderName).toBe("media");
  });

  it("refuses to write through a symlinked .dohc and never lands files outside", async () => {
    const workspace = await openedWorkspace();
    const root = workspace.rootPath;
    const outside = await createTestScratch("dohc-workspace-settings-");
    await rm(join(root, ".dohc"), { recursive: true });
    await symlink(outside, join(root, ".dohc"), "dir");

    await expect(
      writeWorkspaceSettingsFile(workspace, DEFAULT_WORKSPACE_SETTINGS),
    ).rejects.toBeInstanceOf(LocalStateUnavailableError);
    const read = await readWorkspaceSettingsFile(workspace);
    expect(read.source).toBe("recovered");
    expect(read.settings).toEqual(DEFAULT_WORKSPACE_SETTINGS);
    expect(read.warning).toBe(
      "This workspace's .dohc is a link, so dohc is using default settings. Put what it links to in its place, then try again.",
    );
    expect(await readdir(outside)).toEqual([]);
  });

  it("refuses to read a symlinked settings file", async () => {
    const workspace = await openedWorkspace();
    const root = workspace.rootPath;
    const outside = await createTestScratch("dohc-workspace-settings-");
    await writeWorkspaceSettingsFile(workspace, DEFAULT_WORKSPACE_SETTINGS);
    const outsideSettings = join(outside, "settings.local.json");
    await writeFile(
      outsideSettings,
      JSON.stringify({
        ...DEFAULT_WORKSPACE_SETTINGS,
        privacy: { confirmExternalLinks: false },
      }),
    );
    await unlink(settingsFile(root));
    await symlink(outsideSettings, settingsFile(root));

    const result = await readWorkspaceSettingsFile(workspace);
    expect(result.source).toBe("recovered");
    expect(result.settings.privacy.confirmExternalLinks).toBe(true);
    expect(result.warning).toContain("not a file dohc can read");

    const reset = await resetWorkspaceSettingsFile(workspace);
    expect(reset.warning).toBe(
      "dohc replaced workspace settings. The link that was in their place is now in this workspace's .dohc/local/trash.",
    );
    expect(await readWorkspaceSettingsFile(workspace)).toEqual({
      settings: DEFAULT_WORKSPACE_SETTINGS,
      source: "stored",
    });
    expect(JSON.parse(await readFile(outsideSettings, "utf8")).privacy.confirmExternalLinks).toBe(
      false,
    );
  });
});
