import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { isTemporaryMacAppPath, resolveDohcMcpLaunch } from "./dohcMcpCommand";

describe("resolveDohcMcpLaunch", () => {
  it("resolves a packaged Windows install to node.exe plus dohc-mcp.mjs so shell-free MCP clients avoid EINVAL", () => {
    const windowsResourcesPath = resolve("apps", "dohc", "resources");
    expect(
      resolveDohcMcpLaunch({
        isPackaged: true,
        resourcesPath: windowsResourcesPath,
        platform: "win32",
        env: {},
      }),
    ).toEqual({
      command: join(windowsResourcesPath, "app-compiler", "node.exe"),
      args: [join(windowsResourcesPath, "cli-bin", "dohc-mcp.mjs")],
    });
    expect(
      resolveDohcMcpLaunch({
        isPackaged: true,
        resourcesPath: "/opt/dohc/resources",
        platform: "linux",
        env: {},
      }),
    ).toEqual({
      command: join(resolve("/opt/dohc/resources"), "cli-bin", "dohc-mcp"),
      args: [],
    });
  });

  it("returns unavailable instead of exposing a packaged AppImage mount path", () => {
    expect(
      resolveDohcMcpLaunch({
        isPackaged: true,
        resourcesPath: "/tmp/.mount_dohcAbC123/resources",
        platform: "linux",
        env: { APPIMAGE: "/home/user/Downloads/dohc-1.2.3-linux-x86_64.AppImage" },
      }),
    ).toBeNull();
  });

  it("returns unavailable for a macOS app on a disk image or a translocated copy", () => {
    const temporary = [
      "/Volumes/dohc 1.2.3/dohc.app/Contents/Resources",
      "/private/var/folders/x1/abc/T/AppTranslocation/0F2C9A1E-1111-4222-8333-944455556666/d/dohc.app/Contents/Resources",
    ];
    for (const resourcesPath of temporary) {
      expect(isTemporaryMacAppPath(resourcesPath)).toBe(true);
      expect(
        resolveDohcMcpLaunch({ isPackaged: true, resourcesPath, platform: "darwin", env: {} }),
      ).toBeNull();
    }
    const installed = "/Applications/dohc.app/Contents/Resources";
    expect(isTemporaryMacAppPath(installed)).toBe(false);
    expect(
      isTemporaryMacAppPath("/Volumes/External/Applications/dohc.app/Contents/Resources"),
    ).toBe(false);
    expect(
      isTemporaryMacAppPath("/Volumes/dohc 1.2.3/Stuff/Applications/dohc.app/Contents/Resources"),
    ).toBe(true);
    expect(isTemporaryMacAppPath("/Users/sam/Applications/dohc.app/Contents/Resources")).toBe(
      false,
    );
    expect(
      resolveDohcMcpLaunch({
        isPackaged: true,
        resourcesPath: installed,
        platform: "darwin",
        env: {},
      }),
    ).toEqual({
      command: join(resolve(installed), "cli-bin", "dohc-mcp"),
      args: [],
    });
  });
});
