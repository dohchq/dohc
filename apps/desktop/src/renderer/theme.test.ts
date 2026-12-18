// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_USER_SETTINGS,
  type DesktopUserSettings,
  type DesktopUserSettingsResult,
} from "../settings/userSettings";
import { deferred } from "../testing/deferred";
import { readableAccent } from "./accentColor";
import { applyLookSettings, initTheme } from "./theme";
import { chosenHue } from "./workbench/chosenColors";

function settings(change: {
  appearance?: Partial<DesktopUserSettings["appearance"]>;
  editor?: Partial<DesktopUserSettings["editor"]>;
  profile?: DesktopUserSettings["profile"];
}): DesktopUserSettings {
  return {
    ...DEFAULT_USER_SETTINGS,
    profile: change.profile ?? DEFAULT_USER_SETTINGS.profile,
    appearance: { ...DEFAULT_USER_SETTINGS.appearance, ...change.appearance },
    editor: { ...DEFAULT_USER_SETTINGS.editor, ...change.editor },
  };
}

const property = (name: string) => document.documentElement.style.getPropertyValue(name);

afterEach(() => applyLookSettings(DEFAULT_USER_SETTINGS));

describe("the startup read of the settings file", () => {
  const read = (value: DesktopUserSettings): DesktopUserSettingsResult => ({
    settings: value,
    source: "stored",
  });
  const accepted = settings({
    appearance: { themeMode: "dark", accentColor: "#ffd400", yourColor: "teal" },
    editor: { fontFamily: "serif", fontSize: 18 },
  });

  function start(systemDark: boolean) {
    const startup = deferred<DesktopUserSettingsResult>();
    const setTitlebarTheme = vi.fn(async (_request: { theme: "light" | "dark" }) => undefined);
    const changes = new Set<() => void>();
    const system = {
      matches: systemDark,
      addEventListener: (_type: "change", listener: () => void) => changes.add(listener),
    };
    vi.stubGlobal("matchMedia", () => system);
    vi.stubGlobal("dohcDesktop", { getUserSettings: () => startup.promise, setTitlebarTheme });
    initTheme();
    const prefer = (dark: boolean) => {
      system.matches = dark;
      for (const listener of changes) listener();
    };
    return { startup, setTitlebarTheme, prefer };
  }

  // The look initTheme's read lands is in place once the read's own promise
  // has settled for every earlier listener.
  async function answer(startup: ReturnType<typeof start>["startup"], value: DesktopUserSettings) {
    startup.resolve(read(value));
    await startup.promise;
  }

  function expectAcceptedLook(setTitlebarTheme: ReturnType<typeof start>["setTitlebarTheme"]) {
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(setTitlebarTheme).toHaveBeenLastCalledWith({ theme: "dark" });
    expect(property("--dohc-accent")).toBe(readableAccent("#ffd400", "dark"));
    expect(property("--dohc-editor-font")).toBe("var(--font-serif)");
    expect(property("--dohc-editor-font-size")).toBe("18px");
    expect(chosenHue("human")).toBe("teal");
  }

  afterEach(() => vi.unstubAllGlobals());

  it("keeps a newer accepted look when it answers late", async () => {
    const { startup, setTitlebarTheme } = start(false);
    applyLookSettings(accepted);

    await answer(startup, settings({ appearance: { themeMode: "light" } }));
    expectAcceptedLook(setTitlebarTheme);
  });
});
