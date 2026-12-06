import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createVisualPreviewHost, visualFramePage } from "../security/visualPreviewHost";
import { createOwnedWorkspaceFileReader } from "../workspaces/ownedWorkspaceFileReader";
import type { ShareMountRecord } from "../workspaces/registryStore";
import type { ShareViewFiles } from "../workspaces/shareViewFiles";
import { createTestScratch } from "../workspaces/testTemp";
import { VisualPreviewRequest } from "./bridgeContract";
import { createVisualPreviewHandlers } from "./visualPreviewIpc";

type Workspace = { workspaceId: string; rootPath: string; shareMounts?: ShareMountRecord[] };

const MOUNT: ShareMountRecord = {
  shareId: "share-alice",
  label: "alice",
  granterEmail: "alice@example.com",
  relayUrl: "https://relay.example.com",
  grantedSelector: { access: "view", paths: [], versionId: null },
};
const CHART = "<!doctype html><p id=x>chart</p><script>x.textContent='ran'</script>";

const host = createVisualPreviewHost();
afterEach(() => host.stop());

function setup(workspace: Workspace, ownerRead?: ShareViewFiles["read"]) {
  const read = vi.fn<ShareViewFiles["read"]>(
    ownerRead ??
      (async () => {
        throw new Error("A local file must not read a share owner.");
      }),
  );
  const handlers = createVisualPreviewHandlers<Workspace>({
    host,
    readText: (current, path) =>
      createOwnedWorkspaceFileReader({ workspace: current, files: { read } }).readText(path),
  });
  let current = true;
  const operation = {
    workspace,
    isCurrent: () => current,
    assertCurrent: () => {
      if (!current) throw new Error("This window changed workspaces.");
    },
  };
  const openFile = (path: string) =>
    handlers.visualPreview(
      { action: "openFile", workspaceId: workspace.workspaceId, path },
      { event: { sender: { id: 7 } }, operation },
    );
  return { openFile, read, switchAway: () => (current = false) };
}

async function served(url: string) {
  const response = await fetch(url);
  return { status: response.status, body: await response.text() };
}

describe("visual preview openFile", () => {
  it("serves a workspace .html file as it is on disk, and flags web assets", async () => {
    const rootPath = await createTestScratch("dohc-visual-open-file-");
    await mkdir(join(rootPath, "charts"), { recursive: true });
    await writeFile(join(rootPath, "charts", "sales.html"), CHART);
    await writeFile(
      join(rootPath, "charts", "cdn.htm"),
      '<script src="https://cdn.example.com/d3.js"></script>',
    );
    const { openFile, read } = setup({ workspaceId: "ws-local", rootPath });

    const opened = await openFile("charts/sales.html");
    expect(opened).toMatchObject({ kind: "opened", offline: false });
    if (opened.kind !== "opened") throw new Error("not opened");
    expect(await served(opened.url)).toEqual({ status: 200, body: visualFramePage(CHART) });
    await expect(openFile("charts/cdn.htm")).resolves.toMatchObject({ offline: true });
    expect(read).not.toHaveBeenCalled();
  });

  it("reads a received share's .html from its owner, not the local copy", async () => {
    const rootPath = await createTestScratch("dohc-visual-open-share-");
    const mountRoot = join(rootPath, "shared-with-me", MOUNT.label);
    await mkdir(mountRoot, { recursive: true });
    await writeFile(join(mountRoot, "chart.html"), "stale projection");
    const { openFile, read } = setup(
      { workspaceId: "ws-host", rootPath, shareMounts: [MOUNT] },
      async () => ({ kind: "text", text: CHART, truncated: false, contentHash: "a".repeat(64) }),
    );

    const opened = await openFile("shared-with-me/alice/chart.html");
    if (opened.kind !== "opened") throw new Error("not opened");
    expect(await served(opened.url)).toEqual({ status: 200, body: visualFramePage(CHART) });
    expect(read).toHaveBeenCalledWith(
      { kind: "mount", workspaceId: "ws-host", shareId: MOUNT.shareId },
      { kind: "text", path: "chart.html" },
    );
  });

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

  it("refuses a file over 2 MiB, naming the limit", async () => {
    const rootPath = await createTestScratch("dohc-visual-open-large-");
    await writeFile(join(rootPath, "big.html"), "x".repeat(2 * 1024 * 1024 + 1));
    const { openFile } = setup({ workspaceId: "ws-local", rootPath });

    await expect(openFile("big.html")).rejects.toThrow(
      "This file is over 2048 KiB. dohc previews up to 2048 KiB.",
    );
  });

  it("serves nothing once the window switched workspaces mid-read or mid-open", async () => {
    const rootPath = await createTestScratch("dohc-visual-open-switch-");
    await writeFile(join(rootPath, "chart.html"), CHART);
    const realOpen = host.open;
    const open = vi.spyOn(host, "open");

    // Switched while main reads the file: nothing is registered.
    const midRead = setup({ workspaceId: "ws-local", rootPath });
    const reading = midRead.openFile("chart.html");
    midRead.switchAway();
    await expect(reading).rejects.toThrow("This window changed workspaces.");
    expect(open).not.toHaveBeenCalled();

    // Switched while the host registers it: the token is dropped before the reply.
    const midOpen = setup({ workspaceId: "ws-local", rootPath });
    let url = "";
    open.mockImplementationOnce(async (input) => {
      const opened = await realOpen(input);
      midOpen.switchAway();
      url = opened.url;
      return opened;
    });
    await expect(midOpen.openFile("chart.html")).rejects.toThrow("This window changed workspaces.");
    expect(url).not.toBe("");
    expect((await served(url)).status).toBe(404);
  });
});
