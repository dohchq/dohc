import { chmod, lstat, readdir, rm, symlink, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_WORKSPACE_SETTINGS } from "./workspaceSettings";
import {
  readWorkspaceSettingsFile,
  saveWorkspaceSettingsFile,
  WORKSPACE_SETTINGS_FILE,
} from "./workspaceSettingsFile";

import { createTestScratch } from "./testTemp";
import { fakeLocalStateOpens } from "../testing/preparedLocalState";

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
describe("workspace settings file store", () => {
  it("reads a UTF-8 BOM and leaves unreadable settings intact when saving", async () => {
    const workspace = await openedWorkspace();
    const path = settingsFile(workspace.rootPath);
    await writeFile(path, '\uFEFF{"privacy":{"confirmExternalLinks":true}}', { mode: 0o600 });
    expect((await readWorkspaceSettingsFile(workspace)).settings.privacy.confirmExternalLinks).toBe(
      true,
    );
    await writeFile(path, "{");
    const result = await saveWorkspaceSettingsFile(workspace, {
      privacy: { confirmExternalLinks: true },
    });
    expect(result.refusal).toContain(path);
    expect(result.warning).toContain(path);
    expect(await readFile(path, "utf8")).toBe("{");
  });

  // Another user could rewrite such a file in place without changing its
  // owner. On a Mac every local user is in staff. Node reports no mode on
  // Windows.
  it.skipIf(process.platform === "win32")(
    "saves private settings and refuses to use a file other users can write",
    async () => {
      const workspace = await openedWorkspace();
      await saveWorkspaceSettingsFile(workspace, { privacy: { confirmExternalLinks: true } });
      const path = settingsFile(workspace.rootPath);
      expect((await lstat(path)).mode & 0o777).toBe(0o600);
      await chmod(path, 0o664);
      const read = await readWorkspaceSettingsFile(workspace);
      expect(read.settings.privacy.confirmExternalLinks).toBe(false);
      expect(read.warning).toBe(
        `Other users can change the workspace settings file. dohc is using default settings. Fix ${path}.`,
      );
      expect((await saveWorkspaceSettingsFile(workspace, {})).refusal).toContain(path);
      expect((await lstat(path)).mode & 0o777).toBe(0o664);
    },
  );

  it("refuses to write through a symlinked .dohc and never lands files outside", async () => {
    const workspace = await openedWorkspace();
    const root = workspace.rootPath;
    const outside = await createTestScratch("dohc-workspace-settings-");
    await rm(join(root, ".dohc"), { recursive: true });
    await symlink(outside, join(root, ".dohc"), "dir");

    expect((await saveWorkspaceSettingsFile(workspace, {})).refusal).toContain(".dohc is a link");
    const read = await readWorkspaceSettingsFile(workspace);
    expect(read.source).toBe("recovered");
    expect(read.settings).toEqual(DEFAULT_WORKSPACE_SETTINGS);
    expect(read.warning).toBe(
      "This workspace's .dohc is a link, so dohc is using default settings. Put what it links to in its place, then try again.",
    );
    expect(await readdir(outside)).toEqual([]);
  });
});
