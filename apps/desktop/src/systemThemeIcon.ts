import { join } from "node:path";

type SystemThemeIcon = "light" | "dark";

/** Resolve the icon asset directory consistently in development and packages. */
export function resolveDesktopIconDirectory(options: {
  isPackaged: boolean;
  resourcesPath?: string;
  moduleDirectory: string;
}): string {
  if (options.isPackaged && options.resourcesPath) return options.resourcesPath;
  return join(options.moduleDirectory, "../../build");
}

/** Return the themed asset variant for Electron's resolved system appearance. */
export function systemThemeIcon(shouldUseDarkColors: boolean): SystemThemeIcon {
  return shouldUseDarkColors ? "dark" : "light";
}

/** Return the packaged PNG filename for the resolved system appearance. */
export function systemThemeIconFileName(shouldUseDarkColors: boolean): string {
  return `icon-${systemThemeIcon(shouldUseDarkColors)}.png`;
}

/** The OS-theme-specific icon. Both variants ship in build/ and in packaged resources. */
export function resolveSystemThemeIconPath(
  directory: string,
  shouldUseDarkColors: boolean,
): string {
  return join(directory, systemThemeIconFileName(shouldUseDarkColors));
}

// Windows can use the installed shortcut's icon for every window with its ID.
export function windowsAppUserModelId(argv: readonly string[]): string {
  return argv.includes("--dohc-isolated-test") ? "app.dohc.desktop.preview" : "app.dohc.desktop";
}
