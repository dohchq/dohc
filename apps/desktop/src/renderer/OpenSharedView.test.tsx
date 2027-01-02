// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OpenSharedView } from "./OpenSharedView";
import { deferred } from "../testing/deferred";

const bridgeMock = {
  cloudStatus: vi.fn(),
  openSharedView: vi.fn(),
  mountShare: vi.fn(),
  getRelayReceivedShare: vi.fn(),
  pickWorkspaceRoot: vi.fn(),
  getDefaultShareRoot: vi.fn(),
};

vi.mock("./bridge", () => ({
  bridge: () => bridgeMock,
}));

const SHARED_VIEW = {
  workspaceId: "ws-shared-view",
  rootPath: "/home/sam/dohc/shared",
  kind: "personal" as const,
  mode: "local-first" as const,
  shareView: { shareId: "share-1", granterEmail: "granter@dohc.test" },
};

beforeEach(() => {
  vi.resetAllMocks();
  bridgeMock.cloudStatus.mockResolvedValue({
    connected: true,
    email: "recipient@dohc.test",
  });
  bridgeMock.pickWorkspaceRoot.mockResolvedValue("/home/sam/dohc/shared");
  bridgeMock.getDefaultShareRoot.mockImplementation(
    async ({ shareId }: { shareId: string }) => `/home/sam/dohc/shared/${shareId}`,
  );
  bridgeMock.openSharedView.mockResolvedValue({ workspace: SHARED_VIEW });
  bridgeMock.getRelayReceivedShare.mockResolvedValue({ found: false });
  bridgeMock.mountShare.mockResolvedValue({
    workspace: {
      ...SHARED_VIEW,
      shareView: undefined,
      shareMounts: [
        { shareId: "share-1", label: "granter", granterEmail: "granter@dohc.test", access: "edit" },
      ],
    },
    mount: { shareId: "share-1", label: "granter", status: "updated", changedPaths: 3 },
  });
});

afterEach(() => {
  cleanup();
});

// The folder chip shows its path with PathLine, so the whole path is its title.
const shownFolder = () =>
  screen.queryByTestId("open-share-choose-folder")?.getAttribute("title") ?? null;
const findFolder = (path: string) => waitFor(() => expect(shownFolder()).toBe(path));

async function separateShare(inWorkspace = false) {
  const user = userEvent.setup();
  const onBack = vi.fn();
  render(
    <OpenSharedView
      onWorkspaceReady={vi.fn()}
      onBack={onBack}
      mountInto={inWorkspace ? { workspaceId: "ws-host", onMounted: vi.fn() } : undefined}
      level="edit"
      resolvedShare={{ shareId: "share-1", shareCode: "code" }}
    />,
  );
  const original = "/home/sam/dohc/shared/share-1";
  await findFolder(original);
  const choose = () => user.click(screen.getByTestId("open-share-choose-folder"));
  return { choose, original, onBack, user };
}

describe("OpenSharedView", () => {
  it("reports a failed folder picker and keeps the suggested location until a successful retry", async () => {
    bridgeMock.pickWorkspaceRoot.mockRejectedValueOnce(new Error("Folder picker unavailable"));
    const { choose, original } = await separateShare();
    await choose();
    expect((await screen.findByRole("alert")).textContent).toContain("Folder picker unavailable");
    expect(shownFolder()).toBe(original);
    await choose();
    await findFolder("/home/sam/dohc/shared");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the current folder on cancel and ignores a late picker failure", async () => {
    const late = deferred<never>();
    bridgeMock.pickWorkspaceRoot.mockResolvedValueOnce(null).mockReturnValueOnce(late.promise);
    const { choose, original } = await separateShare();
    await choose();
    expect(shownFolder()).toBe(original);
    expect(screen.queryByRole("alert")).toBeNull();
    await choose();
    await choose();
    await findFolder("/home/sam/dohc/shared");
    await act(async () => late.reject(new Error("Earlier picker failed")));
    expect(shownFolder()).toBe("/home/sam/dohc/shared");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("retires folder errors and pending picks when switching to Add read-only copy", async () => {
    const late = deferred<string>();
    bridgeMock.pickWorkspaceRoot
      .mockRejectedValueOnce(new Error("Picker failed"))
      .mockReturnValueOnce(late.promise);
    const { choose, user, original } = await separateShare(true);
    const mount = () => user.click(screen.getByTestId("open-share-mode-mount"));
    const separate = () => user.click(screen.getByTestId("open-share-mode-separate"));
    await choose();
    expect((await screen.findByRole("alert")).textContent).toContain("Picker failed");
    await mount();
    expect(screen.queryByRole("alert")).toBeNull();
    await separate();
    await choose();
    await mount();
    await act(async () => late.resolve("/old-choice"));
    await separate();
    await findFolder(original);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the opening error when a previous folder picker fails later", async () => {
    const late = deferred<never>();
    bridgeMock.pickWorkspaceRoot.mockReturnValueOnce(late.promise);
    bridgeMock.openSharedView.mockRejectedValueOnce(new Error("Opening failed"));
    const { choose, user } = await separateShare();
    await choose();
    await user.click(screen.getByTestId("open-share-start"));
    expect((await screen.findByRole("alert")).textContent).toContain("Opening failed");
    await act(async () => late.reject(new Error("Picker failed")));
    expect(screen.getByRole("alert").textContent).toContain("Opening failed");
  });

  it("leaves Escape to the input method and open menus before going back", async () => {
    const { onBack } = await separateShare();
    fireEvent.keyDown(window, { key: "Escape", isComposing: true });
    document.documentElement.dataset.menuOpen = "";
    try {
      fireEvent.keyDown(window, { key: "Escape" });
    } finally {
      delete document.documentElement.dataset.menuOpen;
    }
    expect(onBack).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onBack).toHaveBeenCalledOnce();
  });

  it("defaults a pre-resolved received share to mount in an active workspace", async () => {
    const user = userEvent.setup();
    const onMounted = vi.fn();
    const onOpened = vi.fn();
    render(
      <OpenSharedView
        onWorkspaceReady={() => {}}
        onBack={() => {}}
        onOpened={onOpened}
        resolvedShare={{
          shareId: "share-1",
          shareCode: "ordinary-received-share-code",
        }}
        mountInto={{ workspaceId: "ws-host", onMounted }}
      />,
    );

    expect((await screen.findByTestId("open-share-mode-mount")).getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(screen.queryByTestId("open-share-code")).toBeNull();
    expect(screen.queryByTestId("open-share-choose-folder")).toBeNull();
    expect(screen.getByTestId("open-share-mode-separate")).toBeTruthy();
    expect(bridgeMock.mountShare).not.toHaveBeenCalled();
    expect(bridgeMock.openSharedView).not.toHaveBeenCalled();

    await user.click(screen.getByTestId("open-share-start"));

    await waitFor(() =>
      expect(bridgeMock.mountShare).toHaveBeenCalledWith({
        workspaceId: "ws-host",
        shareCode: "ordinary-received-share-code",
      }),
    );
    expect(bridgeMock.openSharedView).not.toHaveBeenCalled();
    expect(onOpened).toHaveBeenCalledOnce();
    expect(onMounted).toHaveBeenCalledWith({
      shareId: "share-1",
      label: "granter",
      name: "granter",
      files: 3,
      access: "edit",
      alreadyAdded: false,
      left: false,
    });
  });

  it("says a pasted text is not a share code and asks the server for nothing", async () => {
    const user = userEvent.setup();
    render(<OpenSharedView onWorkspaceReady={vi.fn()} onBack={vi.fn()} />);
    const input = await screen.findByTestId("open-share-code");
    await user.type(input, "https://drive.example/s/abc{Enter}");
    expect(screen.getByRole("alert").textContent).toBe("This isn’t a share code.");
    expect(bridgeMock.getRelayReceivedShare).not.toHaveBeenCalled();
    expect(bridgeMock.openSharedView).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "dohc-share:share-a:http://r.test" } });
    expect(screen.queryByRole("alert")).toBeNull();
    await findFolder("/home/sam/dohc/shared/share-a");
  });

  it("never opens share B into the folder suggested for share A", async () => {
    const rootA = deferred<string>();
    const rootB = deferred<string>();
    bridgeMock.getDefaultShareRoot.mockImplementation(({ shareId }: { shareId: string }) =>
      shareId === "share-a" ? rootA.promise : rootB.promise,
    );
    const user = userEvent.setup();
    render(<OpenSharedView onWorkspaceReady={() => {}} onBack={() => {}} />);
    const input = await screen.findByTestId("open-share-code");
    const button = screen.getByTestId("open-share-start") as HTMLButtonElement;

    fireEvent.change(input, { target: { value: "dohc-share:share-a:http://r.test" } });
    await waitFor(() =>
      expect(bridgeMock.getDefaultShareRoot).toHaveBeenCalledWith({ shareId: "share-a" }),
    );
    fireEvent.change(input, { target: { value: "dohc-share:share-b:http://r.test" } });
    await waitFor(() =>
      expect(bridgeMock.getDefaultShareRoot).toHaveBeenCalledWith({ shareId: "share-b" }),
    );

    await act(async () => rootA.resolve("/home/sam/dohc/shared/share-a"));
    expect(shownFolder()).not.toBe("/home/sam/dohc/shared/share-a");
    expect(button.disabled).toBe(true);

    await act(async () => rootB.resolve("/home/sam/dohc/shared/share-b"));
    await findFolder("/home/sam/dohc/shared/share-b");
    await user.click(button);
    await waitFor(() =>
      expect(bridgeMock.openSharedView).toHaveBeenCalledWith({
        shareCode: "dohc-share:share-b:http://r.test",
        rootPath: "/home/sam/dohc/shared/share-b",
      }),
    );
  });
});
