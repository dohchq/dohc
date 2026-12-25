import { describe, expect, it } from "vitest";
import { parseAppLaunchConfig } from "./appLaunchConfig";

describe("app launch configuration", () => {
  const viewerOrigin = "https://share.example.com";

  it("refuses the viewer's registrable domain", () => {
    expect(() => parseAppLaunchConfig({ viewerOrigin, appDomain: "example.com" })).toThrow(
      TypeError,
    );
    expect(() =>
      parseAppLaunchConfig({
        viewerOrigin: "https://share.tenant.github.io",
        appDomain: "tenant.github.io",
      }),
    ).toThrow(TypeError);
  });

  it.each(["github.io"])("refuses a viewer under app suffix %s", (appDomain) => {
    for (const host of [
      appDomain,
      `share.${appDomain}`,
      `nested.share.${appDomain}`,
      `share.${appDomain}.`,
    ]) {
      expect(() => parseAppLaunchConfig({ viewerOrigin: `https://${host}`, appDomain })).toThrow(
        TypeError,
      );
    }
  });

  it.each(["com", "apps.example.com"])("refuses invalid app domain %s", (appDomain) => {
    expect(() => parseAppLaunchConfig({ viewerOrigin, appDomain })).toThrow(TypeError);
  });
});
