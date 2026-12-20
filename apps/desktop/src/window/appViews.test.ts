import { describe, expect, it, vi } from "vitest";
vi.mock("electron", () => ({}));
import { AppViewId, AppViewRequest } from "../ipc/bridgeContract";
import { appViewExternalUrl, appViewLaunchUrl, appViewGuestPreferences } from "./appViews";

describe("app view boundaries", () => {
  it("opens a received app only by opaque reference and selected publication", () => {
    const input = {
      action: "openReceived",
      workspaceId: "w",
      viewId: "v",
      canvasPlacementId: "p",
      colorScheme: "light",
      reference: "a".repeat(43),
      publicationId: "b".repeat(64),
    };
    expect(AppViewRequest.safeParse(input).success).toBe(true);
    for (const patch of [
      { appRoot: "private" },
      { agentId: "agent" },
      { visitor: "signedOut" },
      { reference: "../../app" },
      { publicationId: undefined },
      { shareId: "mine" },
    ])
      expect(AppViewRequest.safeParse({ ...input, ...patch }).success).toBe(false);
  });
  it("accepts HTTP, HTTPS, and mailto links, and never exports loopback links", () => {
    for (const url of [
      "https://example.com/path",
      "http://example.com/path",
      "mailto:a@example.com",
      "https://127.example.com/",
      "http://[::ffff:808:808]/",
      "http://[::ffff:7f0:1]/",
    ])
      expect(appViewExternalUrl(url)).toBe(url);
    for (const url of [
      "file:///tmp/app",
      "javascript:alert(1)",
      "data:text/html,x",
      "dohc:open",
      "//example.com",
      "bad",
      "http://127.0.0.1:43210/other",
      "http://localhost/",
      "http://localhost./",
      "http://127.1/",
      "http://[::1]/",
      "http://0.0.0.0:8080/",
      "http://127.0.0.2/",
      "http://app.localhost/",
      "http://[::ffff:127.0.0.1]/",
      "http://[::]/",
      "http://[::127.0.0.1]/",
      "http://[::127.255.255.255]/",
      "http://[::ffff:0.0.0.0]/",
    ])
      expect(appViewExternalUrl(url)).toBeNull();
  });
  it("loads only the launcher's loopback bootstrap handoff", () => {
    const valid = `http://127.0.0.1:43210/bootstrap#${"a".repeat(43)}`;
    expect(appViewLaunchUrl(valid)).toBe(valid);
    for (const url of [
      valid.replace("127.0.0.1", "localhost"),
      valid.replace("http:", "https:"),
      valid.replace("/bootstrap", "/other"),
      valid.replace("/bootstrap", "/bootstrap?redirect=https://example.com"),
      valid.replace("127.0.0.1", "user@127.0.0.1"),
      "http://127.0.0.1:43210/bootstrap",
      "file:///bootstrap",
    ])
      expect(appViewLaunchUrl(url)).toBeNull();
  });
  it("validates view IDs and rejects renderer-supplied launch addresses", () => {
    for (const value of ["a", "A_z-012", "a".repeat(64)])
      expect(AppViewId.safeParse(value).success).toBe(true);
    for (const value of ["", "a".repeat(65), "../app", "app id", "é", "a\n"])
      expect(AppViewId.safeParse(value).success).toBe(false);
    expect(
      AppViewRequest.safeParse({
        action: "open",
        workspaceId: "w",
        viewId: "app",
        appRoot: "app",
        colorScheme: "light",
        url: "https://example.com",
      }).success,
    ).toBe(false);
    expect(
      AppViewRequest.safeParse({ action: "colorScheme", workspaceId: "w", colorScheme: "dark" })
        .success,
    ).toBe(true);
    expect(
      AppViewRequest.safeParse({ action: "capture", workspaceId: "w", viewId: "app" }).success,
    ).toBe(false);
  });
  it("provides only main-owned guest preferences, without a preload", () => {
    const prefs = appViewGuestPreferences("dohc-app:test", true);
    expect(prefs).toMatchObject({
      partition: "dohc-app:test",
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      webviewTag: false,
      devTools: false,
      spellcheck: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
    });
    expect(prefs).not.toHaveProperty("preload");
    expect(prefs).not.toHaveProperty("preloadURL");
    expect(prefs).toMatchObject({ transparent: true, disablePopups: false });
    expect(appViewGuestPreferences("p", false).devTools).toBe(true);
  });
});
