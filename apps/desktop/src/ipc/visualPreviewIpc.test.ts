import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createVisualPreviewHost } from "../security/visualPreviewHost";
import { createOwnedWorkspaceFileReader } from "../workspaces/ownedWorkspaceFileReader";
import type { ShareMountRecord } from "../workspaces/registryStore";
import type { ShareViewFiles } from "../workspaces/shareViewFiles";
import { createTestScratch } from "../workspaces/testTemp";
import { VisualPreviewRequest } from "./bridgeContract";
import { createVisualPreviewHandlers } from "./visualPreviewIpc";

type Workspace = { workspaceId: string; rootPath: string; shareMounts?: ShareMountRecord[] };

const CHART = "<!doctype html><p id=x>chart</p><script>x.textContent='ran'</script>";

const host = createVisualPreviewHost();
afterEach(() => host.stop());

function setup(workspace: Workspace) {
  const read: ShareViewFiles["read"] = async () => {
    throw new Error("A local file must not read a share owner.");
  };
  const handlers = createVisualPreviewHandlers<Workspace>({
    host,
    readText: (current, path) =>
      createOwnedWorkspaceFileReader({ workspace: current, files: { read } }).readText(path),
  });
  const operation = {
    workspace,
    isCurrent: () => true,
    assertCurrent: () => undefined,
  };
  const openFile = (path: string) =>
    handlers.visualPreview(
      { action: "openFile", workspaceId: workspace.workspaceId, path },
      { event: { sender: { id: 7 } }, operation },
    );
  return { openFile };
}

describe("visual preview openFile", () => {
  it("refuses a path outside the workspace and anything but an .html file", async () => {
    const scratch = await createTestScratch("dohc-visual-open-escape-");
    const rootPath = join(scratch, "workspace");
    await mkdir(rootPath, { recursive: true });
    await writeFile(join(scratch, "outside.html"), CHART);
    const { openFile } = setup({ workspaceId: "ws-local", rootPath });

    await expect(openFile("../outside.html")).rejects.toThrow();
    for (const path of ["../outside.html", "notes.md", "/etc/page.html"]) {
      expect(
        VisualPreviewRequest.safeParse({ action: "openFile", workspaceId: "ws-local", path })
          .success,
      ).toBe(false);
    }
  });
});
