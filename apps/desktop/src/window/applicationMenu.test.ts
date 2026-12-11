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
  it("has the File/Edit/View/Go/Help structure", () => {
    const { template } = build();
    expect(template.map((entry) => entry.label)).toEqual(["File", "Edit", "View", "Go", "Help"]);
  });

  it("clicking a custom item sends its MenuCommand to the clicked window", () => {
    const { template, sendCommand } = build();
    const newFile = items(template, "File").find((i) => i.label === "New page");
    const fakeWindow = { id: 1 };
    (newFile?.click as (a: unknown, b: unknown) => void)(undefined, fakeWindow);
    expect(sendCommand).toHaveBeenCalledWith(fakeWindow, "new-file");
  });

  it("renderer-owned accelerators are displayed but not registered", () => {
    const { template } = build();
    for (const [menu, label, accelerator] of [
      ["File", "New page", "CommandOrControl+N"],
      ["File", "Close tab", "CommandOrControl+W"],
      ["File", "Reopen closed tab", "CommandOrControl+Shift+T"],
      ["View", "Command palette", "CommandOrControl+Shift+P"],
      ["View", "Go to", "CommandOrControl+P"],
      ["View", "Split right", "CommandOrControl+\\"],
      ["View", "Show or hide sidebar", "CommandOrControl+B"],
      ["View", "Show or hide About", "CommandOrControl+Alt+B"],
      ["Go", "Settings", "CommandOrControl+,"],
    ] as const) {
      const item = items(template, menu).find((i) => i.label === label);
      expect(item?.accelerator, label).toBe(accelerator);
      expect(item?.registerAccelerator, label).toBe(false);
    }
  });

  it.each(["darwin", "win32"] as const)(
    "%s: Edit's Undo and Redo go to edit history with their keys left to the renderer",
    (platform) => {
      const { template, editHistory } = build(false, platform);
      const edit = items(template, "Edit");
      expect(edit.some((item) => item.role === "undo" || item.role === "redo")).toBe(false);
      for (const [label, accelerator, command] of [
        ["Undo", "CommandOrControl+Z", "undo"],
        ["Redo", "CommandOrControl+Shift+Z", "redo"],
      ] as const) {
        const item = edit.find((entry) => entry.label === label);
        expect(item?.accelerator, label).toBe(accelerator);
        expect(item?.registerAccelerator, label).toBe(false);
        (item?.click as () => void)();
        expect(editHistory).toHaveBeenLastCalledWith(command);
      }
    },
  );

  it("devtools is present in dev and absent in packaged builds", () => {
    const roles = (isDev: boolean) => items(build(isDev).template, "View").map((i) => i.role);
    expect(roles(true)).toContain("toggleDevTools");
    expect(roles(false)).not.toContain("toggleDevTools");
  });

  it("darwin: the app menu leads and holds About, updates, Settings, and the system's items", () => {
    const { template } = build(false, "darwin", true);
    expect(template.map((entry) => entry.label ?? entry.role)).toEqual([
      "appMenu", // macOS titles it with the app name
      "File",
      "Edit",
      "View",
      "windowMenu",
      "Help",
    ]);
    const appMenu = template[0]!;
    expect(appMenu.role).toBe("appMenu");
    expect(
      (appMenu.submenu as MenuItemConstructorOptions[]).map(
        (entry) => entry.role ?? entry.label ?? entry.type,
      ),
    ).toEqual([
      "about",
      "Check for updates",
      "Restart to update",
      "separator",
      "Settings…",
      "separator",
      "services",
      "separator",
      "hide",
      "hideOthers",
      "unhide",
      "separator",
      "quit",
    ]);
    const settings = (appMenu.submenu as MenuItemConstructorOptions[]).find(
      (entry) => entry.label === "Settings…",
    );
    expect(settings?.accelerator).toBe("CommandOrControl+,");
  });

  it("disables each File create its workspace does not offer, with its shortcut still shown", () => {
    const template = buildMenuTemplate({
      isDev: false,
      platform: "win32",
      sendCommand: vi.fn(),
      editHistory: vi.fn(),
      stepZoom: vi.fn(),
      showAbout: vi.fn(),
      createOffers: { write: true, folder: false, collection: false },
    });
    const file = items(template, "File");
    const enabled = (label: string) => file.find((entry) => entry.label === label)?.enabled;
    expect(
      ["New page", "New folder", "New Collection", "Import files", "Export workspace as ZIP"].map(
        enabled,
      ),
    ).toEqual([true, false, false, true, true]);
    expect(file.find((entry) => entry.label === "New page")?.accelerator).toBeDefined();
  });

  it("without a workspace, enables only what a window without one answers", () => {
    for (const platform of ["darwin", "win32"] as const) {
      const template = buildMenuTemplate({
        isDev: false,
        platform,
        sendCommand: vi.fn(),
        editHistory: vi.fn(),
        stepZoom: vi.fn(),
        showAbout: vi.fn(),
        workspaceOpen: false,
      });
      const enabled: string[] = [];
      const visit = (entries: MenuItemConstructorOptions[]) => {
        for (const entry of entries) {
          if (Array.isArray(entry.submenu)) visit(entry.submenu);
          else if (entry.click && entry.enabled !== false && entry.visible !== false)
            enabled.push(entry.label!);
        }
      };
      visit(template);
      expect(enabled).toEqual(
        platform === "darwin"
          ? [
              "Check for updates",
              "Open workspace folder…",
              "Close tab",
              "Undo",
              "Redo",
              "Switch between light and dark",
              "Reset zoom",
              "Zoom in",
              "Zoom out",
            ]
          : [
              "Open workspace folder…",
              "Undo",
              "Redo",
              "Switch between light and dark",
              "Reset zoom",
              "Zoom in",
              "Zoom out",
              "Check for updates",
              "About dohc",
            ],
      );
    }
  });
});
