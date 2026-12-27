import { describe, expect, it, vi } from "vitest";
import { createWorkspaceFileProtocol } from "./workspaceFileProtocol";

const TRUSTED = "file:///app/renderer/index.html";

function harness() {
  const workspace = { workspaceId: "workspace-a" };
  const findWorkspace = vi.fn((id: string) => (id === workspace.workspaceId ? workspace : null));
  const readOwnedWorkspaceAsset = vi.fn(
    async (): Promise<{ bytes: Buffer; mediaType: string }> => ({
      bytes: Buffer.from("file"),
      mediaType: "text/plain",
    }),
  );
  const protocol = createWorkspaceFileProtocol({
    findWorkspace,
    readOwnedWorkspaceAsset,
    isTrustedFrame: (url) => url === TRUSTED,
  });
  const admit = (frame: Parameters<typeof protocol.admit>[0]["frame"]) => {
    let response: Parameters<Parameters<typeof protocol.admit>[1]>[0] | undefined;
    protocol.admit({ frame, requestHeaders: { accept: "*/*" } }, (value) => {
      response = value;
    });
    return response;
  };
  return { findWorkspace, readOwnedWorkspaceAsset, protocol, admit };
}

describe("workspace file protocol", () => {
  it("admits only a trusted top-level frame", () => {
    const h = harness();
    const destroyed = {
      get parent(): null {
        throw new Error("Render frame was disposed before WebFrameMain could be accessed");
      },
      url: TRUSTED,
    };
    expect(h.admit({ parent: null, url: TRUSTED })).toEqual({
      requestHeaders: { accept: "*/*", "x-dohc-admitted": expect.any(String) },
    });
    for (const frame of [
      { parent: {}, url: TRUSTED },
      { parent: null, url: "http://127.0.0.1:5000/" },
      { parent: null, url: "file:///tmp/dohc-export/document.html" },
      null,
      undefined,
      destroyed,
    ]) {
      expect(h.admit(frame)).toEqual({ cancel: true });
    }
  });

  it("refuses a request the admission hook never saw", async () => {
    const h = harness();
    for (const headers of [new Headers(), new Headers({ "x-dohc-admitted": "guess" })]) {
      const response = await h.protocol.handle(
        new Request("dohc-file://workspace-a/file.txt", { headers }),
      );
      expect(response.status).toBe(404);
    }
    expect(h.findWorkspace).not.toHaveBeenCalled();
    expect(h.readOwnedWorkspaceAsset).not.toHaveBeenCalled();
  });
});
