import { EventEmitter } from "node:events";
import { BrowserWindow } from "electron";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deferred } from "../testing/deferred";
import {
  RendererWorkspaceOpenSupersededError,
  RendererWorkspaceSessionOwner,
  type RendererWorkspaceSender,
} from "./rendererWorkspaceSessionOwner";

vi.mock("node:fs", async (load) => ({
  ...(await load<typeof import("node:fs")>()),
  readFileSync: () => null,
  writeFileSync: vi.fn(),
}));
vi.mock("electron", () => ({
  app: { isPackaged: false, getGPUFeatureStatus: () => ({ gpu_compositing: "enabled" }) },
  BrowserWindow: Object.assign(vi.fn(), { getAllWindows: vi.fn() }),
  nativeTheme: { shouldUseDarkColors: false },
  screen: { getAllDisplays: () => [] },
}));
vi.mock("../workspaces/WorkspaceRegistry", () => ({ stateDir: () => "/state" }));

import { createMainWindow } from "./createMainWindow";

class TestWindow extends EventEmitter {
  webContents = Object.assign(new EventEmitter(), {
    id: 7,
    setWindowOpenHandler: vi.fn(),
    isDestroyed: () => false,
    reload: vi.fn(),
  });
  icon = "";
  setIcon(icon: string) {
    this.icon = icon;
  }
  show = vi.fn();
  loadFile = vi.fn();
}

function sessionWindow(sessions: RendererWorkspaceSessionOwner<RendererWorkspaceSender>) {
  return createMainWindow({
    beforeRendererReload: (sender) => sessions.retireAfterCrash(sender),
    currentRendererDocumentId: (sender) => sessions.currentDocumentId(sender),
    prepareForRendererReload: (sender, documentId) => sessions.retireForReload(sender, documentId),
  }) as unknown as TestWindow;
}

function startNavigation(window: TestWindow) {
  window.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("ELECTRON_RENDERER_URL", "");
  vi.mocked(BrowserWindow).mockImplementation(function () {
    return new TestWindow() as unknown as BrowserWindow;
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

it("drains the old document and lets a retry replace an interrupted open", async () => {
  const senderDrain = deferred();
  const workspaceDrain = deferred();
  const workspaceRetiring = deferred();
  const retireSender = vi.fn(() => ({
    requiredForAdmission: senderDrain.promise,
    detachedFromAdmission: Promise.resolve(),
  }));
  const retireWorkspace = vi.fn(() => {
    workspaceRetiring.resolve();
    return workspaceDrain.promise;
  });
  const sessions = new RendererWorkspaceSessionOwner<RendererWorkspaceSender>({
    retirement: { retireSender, retireWorkspace },
  });
  const window = sessionWindow(sessions);
  const sender = window.webContents;
  const workspace = { workspaceId: "workspace-a", attachmentId: Symbol("a") };
  const first = await sessions.open(sender, workspace, "document-1");

  startNavigation(window);
  sender.emit("did-navigate", {}, "file:///renderer/index.html");

  expect(first.isCurrent()).toBe(false);
  expect(first.signal.aborted).toBe(true);
  const interrupted = sessions
    .open(sender, workspace, "document-2")
    .catch((error: unknown) => error);
  const retry = sessions.open(sender, workspace, "document-2");
  expect(sessions.current(sender)).toBeUndefined();
  senderDrain.resolve();
  await workspaceRetiring.promise;
  expect(sessions.current(sender)).toBeUndefined();
  workspaceDrain.resolve();

  expect(await interrupted).toBeInstanceOf(RendererWorkspaceOpenSupersededError);
  const replacement = await retry;
  expect(replacement.rendererDocumentId).toBe("document-2");
  expect(replacement.generation).toBeGreaterThan(first.generation);
  expect(replacement.isCurrent()).toBe(true);
  expect(await sessions.open(sender, workspace, "document-2")).toBe(replacement);
  await expect(sessions.open(sender, workspace, "document-1")).rejects.toBeInstanceOf(
    RendererWorkspaceOpenSupersededError,
  );
  expect(retireSender).toHaveBeenCalledOnce();
  expect(retireWorkspace).toHaveBeenCalledOnce();
});
