import { describe, expect, it, vi } from "vitest";
import type { MenuItemConstructorOptions } from "electron";
import { buildMenuTemplate } from "./applicationMenu";

function build(isDev = false, platform: NodeJS.Platform = "linux", canInstallUpdate = false) {
  const sendCommand = vi.fn();
  const editHistory = vi.fn();
  const stepZoom = vi.fn();
  const openRecentWorkspace = vi.fn();
  const showAbout = vi.fn();
  const recentWorkspaces = [
    {
      workspaceId: "recent-1",
      rootPath: "/Users/sam/work/personal",
      kind: "personal" as const,
      mode: "local-first" as const,
    },
  ];
  const template = buildMenuTemplate({
    isDev,
    platform,
    recentWorkspaces,
    canInstallUpdate,
    sendCommand,
    editHistory,
    stepZoom,
    openRecentWorkspace,
    showAbout,
  });
  return {
    template,
    sendCommand,
    editHistory,
    stepZoom,
    openRecentWorkspace,
    recentWorkspaces,
    showAbout,
  };
}

function items(template: MenuItemConstructorOptions[], label: string) {
  const menu = template.find((entry) => entry.label === label);
  return (menu?.submenu ?? []) as MenuItemConstructorOptions[];
}

describe("application menu template", () => {
  it("clicking a custom item sends its MenuCommand to the clicked window", () => {
    const { template, sendCommand } = build();
    const openWorkspace = items(template, "File").find((i) => i.label === "Open workspace folder…");
    const fakeWindow = { id: 1 };
    (openWorkspace?.click as (a: unknown, b: unknown) => void)(undefined, fakeWindow);
    expect(sendCommand).toHaveBeenCalledWith(fakeWindow, "open-workspace");
  });

  it("devtools is present in dev and absent in packaged builds", () => {
    const roles = (isDev: boolean) => items(build(isDev).template, "View").map((i) => i.role);
    expect(roles(true)).toContain("toggleDevTools");
    expect(roles(false)).not.toContain("toggleDevTools");
  });

  it("disables Import files when the workspace does not offer writes", () => {
    const template = buildMenuTemplate({
      isDev: false,
      platform: "win32",
      sendCommand: vi.fn(),
      editHistory: vi.fn(),
      stepZoom: vi.fn(),
      showAbout: vi.fn(),
      createOffers: { write: false, folder: false, collection: false },
    });
    const file = items(template, "File");
    expect(file.find((entry) => entry.label === "Import files")?.enabled).toBe(false);
    expect(file.find((entry) => entry.label === "Open workspace folder…")?.enabled).toBe(true);
  });
});
