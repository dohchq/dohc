import { EventEmitter } from "node:events";
import { cpus, totalmem } from "node:os";
import { BrowserWindow } from "electron";
import { beforeEach, expect, it, vi } from "vitest";

// Before the GPU process first reports, Chromium calls every GPU feature disabled,
// as Electron 43 does on macOS at launch.
const electronApp = vi.hoisted(() => {
  const { EventEmitter } = require("node:events") as typeof import("node:events");
  return Object.assign(new EventEmitter(), {
    isPackaged: false,
    gpuCompositing: "disabled_software",
    getGPUFeatureStatus() {
      return { gpu_compositing: this.gpuCompositing };
    },
  });
});
vi.mock("electron", () => ({
  app: electronApp,
  BrowserWindow: vi.fn(),
  nativeTheme: { shouldUseDarkColors: false },
  screen: { getAllDisplays: () => [] },
}));
vi.mock("node:os", async (actual) => ({
  ...(await actual<typeof import("node:os")>()),
  cpus: vi.fn(),
  totalmem: vi.fn(),
}));
vi.mock("../workspaces/WorkspaceRegistry", () => ({ stateDir: () => "/state" }));

import { createMainWindow, resetChromeThemeForTests, watchGpuReport } from "./createMainWindow";

const tierOf = (call: number) =>
  (vi.mocked(BrowserWindow).mock.calls[call]![0]!.webPreferences!.additionalArguments ?? []).find(
    (argument) => argument.startsWith("--dohc-render-tier="),
  );

beforeEach(() => {
  vi.stubEnv("ELECTRON_RENDERER_URL", "");
  vi.stubEnv("DOHC_RENDER_TIER", "");
  vi.mocked(cpus).mockReturnValue(Array(8).fill({}) as ReturnType<typeof cpus>);
  vi.mocked(totalmem).mockReturnValue(16 * 1024 ** 3);
  resetChromeThemeForTests({ read: () => null, write: () => undefined });
  vi.mocked(BrowserWindow).mockImplementation(function () {
    return Object.assign(new EventEmitter(), {
      webContents: Object.assign(new EventEmitter(), {
        setWindowOpenHandler: vi.fn(),
        isDestroyed: () => false,
        send: vi.fn(),
      }),
      isFullScreen: () => false,
      isFocused: () => false,
      show: vi.fn(),
      loadFile: vi.fn(),
    }) as unknown as BrowserWindow;
  });
});

it("counts the GPU only once Chromium has reported it", () => {
  watchGpuReport();
  // The first window opens before the GPU process answers: a capable computer renders full.
  createMainWindow();
  expect(tierOf(0)).toBe("--dohc-render-tier=full");
  // A computer that composites in software, once reported, renders lite.
  electronApp.emit("gpu-info-update");
  createMainWindow();
  expect(tierOf(1)).toBe("--dohc-render-tier=lite");
  electronApp.gpuCompositing = "enabled";
  createMainWindow();
  expect(tierOf(2)).toBe("--dohc-render-tier=full");
});
