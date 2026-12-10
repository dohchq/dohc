// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { makeBridge, renderShell, STORED_STATE } from "./DesktopWorkspaceShell.testHarness";
import { SHORTCUTS, shortcutAccelerators, type ShortcutId } from "../shortcuts/shortcutRegistry";

async function ready(platform: NodeJS.Platform = "win32") {
  const bridge = makeBridge(Promise.resolve(STORED_STATE), platform);
  renderShell(bridge);
  await waitFor(() => expect(screen.getByTestId("workspace-shell").dataset.ready).toBe("true"));
  return bridge;
}
// An accelerator as the platform's keyboard sends it: CommandOrControl is
// Command on macOS and Control elsewhere, and Ctrl is Control everywhere.
function keyEvent(accelerator: string, platform: NodeJS.Platform, extra: KeyboardEventInit = {}) {
  const parts = accelerator.split("+");
  const primary = parts.includes("CommandOrControl");
  return new KeyboardEvent("keydown", {
    key: parts.at(-1)!,
    ctrlKey: parts.includes("Ctrl") || (primary && platform !== "darwin"),
    metaKey: primary && platform === "darwin",
    shiftKey: parts.includes("Shift"),
    altKey: parts.includes("Alt"),
    bubbles: true,
    cancelable: true,
    ...extra,
  });
}
// Each platform's own chords: a row's macOS keys replace its others there.
const shellBindings = (platform: NodeJS.Platform) =>
  Object.entries(SHORTCUTS)
    .filter(([, row]) => row.owner === "shell")
    .flatMap(([id]) =>
      shortcutAccelerators(id as ShortcutId, platform).map(
        (accelerator) => [id as ShortcutId, accelerator] as const,
      ),
    );

describe.each(["win32", "darwin"] as const)("%s shell shortcuts", (platform) => {
  it("leaves every shell binding with a focused editor that claimed it", async () => {
    await ready(platform);
    const editor = document.createElement("textarea");
    screen.getByTestId("workspace-shell").append(editor);
    editor.addEventListener("keydown", (event) => event.preventDefault());
    for (const [, accelerator] of shellBindings(platform)) {
      const event = keyEvent(accelerator, platform);
      fireEvent(editor, event);
      expect(screen.getByTestId("side-panel")).toBeTruthy();
      expect(screen.queryByTestId("command-palette")).toBeNull();
      expect(screen.queryByTestId("quick-open")).toBeNull();
      expect(screen.getByTestId("tab-b.md")).toBeTruthy();
      expect(screen.queryByTestId("new-page")).toBeNull();
      expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull();
    }
  });
});
