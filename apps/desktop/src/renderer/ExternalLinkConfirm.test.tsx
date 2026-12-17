// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bridge } from "./bridge";
import { ExternalLinkConfirm } from "./ExternalLinkConfirm";
import { openLinkExternally } from "./linkActivation";

vi.mock("./bridge", () => ({ bridge: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.mocked(bridge).mockReset();
});

function mockBridge(confirm: boolean | "unreadable" | "recovered"): {
  openExternalUrl: ReturnType<typeof vi.fn>;
  getWorkspaceSettings: ReturnType<typeof vi.fn>;
} {
  const openExternalUrl = vi.fn().mockResolvedValue(undefined);
  const getWorkspaceSettings =
    confirm === "unreadable"
      ? vi.fn().mockRejectedValue(new Error("settings file is corrupt"))
      : confirm === "recovered"
        ? vi.fn().mockResolvedValue({
            settings: { privacy: { confirmExternalLinks: false } },
            source: "recovered",
          })
        : vi.fn().mockResolvedValue({
            settings: { privacy: { confirmExternalLinks: confirm } },
            source: "default",
          });
  vi.mocked(bridge).mockReturnValue({
    openExternalUrl,
    getWorkspaceSettings,
  } as unknown as ReturnType<typeof bridge>);
  return { openExternalUrl, getWorkspaceSettings };
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("ExternalLinkConfirm", () => {
  it("setting off: opens directly without prompting", async () => {
    const { openExternalUrl } = mockBridge(false);
    render(<ExternalLinkConfirm workspaceId="w1" />);

    await act(async () => {
      await openLinkExternally("https://example.com/docs");
    });

    expect(screen.queryByTestId("external-link-confirm")).toBeNull();
    expect(openExternalUrl).toHaveBeenCalledWith({
      url: "https://example.com/docs",
    });
  });

  it("setting on: asks first, and opens only after the user confirms", async () => {
    const { openExternalUrl } = mockBridge(true);
    render(<ExternalLinkConfirm workspaceId="w1" />);

    const opening = openLinkExternally("https://example.com/docs");
    await flush();

    expect(openExternalUrl).not.toHaveBeenCalled();
    expect(screen.getByTestId("external-link-confirm")).toBeTruthy();
    expect(screen.getByTestId("external-link-confirm-url").textContent).toBe(
      "https://example.com/docs",
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId("external-link-confirm-open"));
      await opening;
    });

    expect(openExternalUrl).toHaveBeenCalledWith({
      url: "https://example.com/docs",
    });
    expect(screen.queryByTestId("external-link-confirm")).toBeNull();
  });

  it("setting on: cancel opens nothing", async () => {
    const { openExternalUrl } = mockBridge(true);
    render(<ExternalLinkConfirm workspaceId="w1" />);

    const opening = openLinkExternally("https://example.com/docs");
    await flush();
    expect(screen.getByTestId("external-link-confirm")).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByTestId("external-link-confirm-cancel"));
      await opening;
    });

    expect(openExternalUrl).not.toHaveBeenCalled();
    expect(screen.queryByTestId("external-link-confirm")).toBeNull();
  });

  it("a recovered settings file asks instead of opening silently", async () => {
    const { openExternalUrl } = mockBridge("recovered");
    render(<ExternalLinkConfirm workspaceId="w1" />);

    const opening = openLinkExternally("https://example.com/docs");
    await flush();

    expect(openExternalUrl).not.toHaveBeenCalled();
    expect(screen.getByTestId("external-link-confirm")).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByTestId("external-link-confirm-cancel"));
      await opening;
    });
  });

  it("alwaysConfirm asks without reading settings and omits the Settings hint", async () => {
    const { openExternalUrl, getWorkspaceSettings } = mockBridge(false);
    render(<ExternalLinkConfirm workspaceId="w1" alwaysConfirm />);

    const opening = openLinkExternally("https://example.com/shared");
    await flush();

    expect(getWorkspaceSettings).not.toHaveBeenCalled();
    expect(openExternalUrl).not.toHaveBeenCalled();
    const dialog = screen.getByTestId("external-link-confirm");
    expect(dialog.textContent).not.toContain("Settings");

    await act(async () => {
      fireEvent.click(screen.getByTestId("external-link-confirm-cancel"));
      await opening;
    });
  });

  it("an unreadable settings file asks instead of opening silently", async () => {
    const { openExternalUrl } = mockBridge("unreadable");
    render(<ExternalLinkConfirm workspaceId="w1" />);

    const opening = openLinkExternally("https://example.com/docs");
    await flush();

    expect(openExternalUrl).not.toHaveBeenCalled();
    expect(screen.getByTestId("external-link-confirm")).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByTestId("external-link-confirm-cancel"));
      await opening;
    });
  });

  it("unmounting the workspace shell cancels a waiting link", async () => {
    const { openExternalUrl } = mockBridge(true);
    const view = render(<ExternalLinkConfirm workspaceId="w1" />);

    const opening = openLinkExternally("https://example.com/docs");
    await flush();
    expect(screen.getByTestId("external-link-confirm")).toBeTruthy();

    await act(async () => {
      view.unmount();
      await opening;
    });

    expect(openExternalUrl).not.toHaveBeenCalled();
  });

  it("forceConfirm prompts even when workspace settings allow direct open and omits Settings hint", async () => {
    const { openExternalUrl, getWorkspaceSettings } = mockBridge(false);
    render(<ExternalLinkConfirm workspaceId="w1" />);

    const opening = openLinkExternally("https://example.com/from-share", { forceConfirm: true });
    await flush();

    expect(getWorkspaceSettings).not.toHaveBeenCalled();
    expect(openExternalUrl).not.toHaveBeenCalled();
    const dialog = screen.getByTestId("external-link-confirm");
    expect(dialog.textContent).not.toContain("Settings");

    await act(async () => {
      fireEvent.click(screen.getByTestId("external-link-confirm-cancel"));
      await opening;
    });
    expect(openExternalUrl).not.toHaveBeenCalled();
  });

  it("a late settings read resolving after unmount never opens the link or prompts", async () => {
    let resolveSettings!: (value: {
      source: "stored";
      settings: { privacy: { confirmExternalLinks: boolean } };
    }) => void;
    const openExternalUrl = vi.fn().mockResolvedValue(undefined);
    vi.mocked(bridge).mockReturnValue({
      getWorkspaceSettings: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveSettings = resolve;
          }),
      ),
      openExternalUrl,
    } as unknown as ReturnType<typeof bridge>);

    const view = render(<ExternalLinkConfirm workspaceId="w1" />);
    const opening = openLinkExternally("https://example.com/late");
    view.unmount();

    await act(async () => {
      resolveSettings({ source: "stored", settings: { privacy: { confirmExternalLinks: false } } });
      await opening;
    });

    expect(openExternalUrl).not.toHaveBeenCalled();
  });
});
