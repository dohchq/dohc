import type { RelayShareReceivedRow } from "../ipc/bridgeContract";
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OpenSharedView } from "./OpenSharedView";
import { ShellErrorReporter } from "./shell/useShellError";
import { deferred } from "../testing/deferred";
import type { GetRelayReceivedShareResult, ShareAccess } from "../ipc/bridgeContract";

const bridgeMock = {
  cloudStatus: vi.fn(),
  openSharedView: vi.fn(),
  mountShare: vi.fn(),
  getRelayReceivedShare: vi.fn(),
  pickWorkspaceRoot: vi.fn(),
  getDefaultShareRoot: vi.fn(),
  createLocalWorkspace: vi.fn(),
  createWorkspaceFile: vi.fn(),
  createWorkspaceFolder: vi.fn(),
  writeWorkspaceText: vi.fn(),
  writeWorkspaceAsset: vi.fn(),
  cloudLoginStart: vi.fn(),
  cloudLoginPoll: vi.fn(),
  cloudLogout: vi.fn(),
  openExternalUrl: vi.fn(),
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

describe("OpenSharedView", () => {
  function expectMissingInput(reason: string | null) {
    const start = screen.getByTestId<HTMLButtonElement>("open-share-start");
    expect(start.getAttribute("aria-describedby")).toBe(reason ? "open-share-missing-input" : null);
    expect(document.getElementById("open-share-missing-input")?.textContent ?? null).toBe(reason);
    if (reason) expect(start.disabled).toBe(true);
  }

  it("keeps Back available while adding a share and reports the late result after leaving", async () => {
    const pending = deferred<{
      workspace: typeof SHARED_VIEW;
      mount: {
        shareId: string;
        label: string;
        status: string;
        changedPaths: number;
      };
    }>();
    bridgeMock.mountShare.mockReturnValue(pending.promise);
    const user = userEvent.setup();
    const onBack = vi.fn();
    const onOpened = vi.fn();
    const onWorkspaceReady = vi.fn();
    const onMounted = vi.fn();
    const { unmount } = render(
      <OpenSharedView
        onWorkspaceReady={onWorkspaceReady}
        onBack={onBack}
        onOpened={onOpened}
        resolvedShare={{
          shareId: "share-1",
          shareCode: "ordinary-received-share-code",
        }}
        mountInto={{ workspaceId: "ws-host", onMounted }}
      />,
    );

    await user.click(screen.getByTestId("open-share-start"));

    expect(screen.getByTestId("open-share-start").textContent).toBe("Adding share…");
    expectMissingInput(null);
    const back = screen.getByRole("button", { name: "Back" }) as HTMLButtonElement;
    expect(back.disabled).toBe(false);
    expect(
      screen.getByText("If you go back, dohc keeps adding the share to shared-with-me/."),
    ).toBeTruthy();

    await user.click(back);
    expect(onBack).toHaveBeenCalledOnce();

    unmount();
    await act(async () => {
      pending.resolve({
        workspace: SHARED_VIEW,
        mount: {
          shareId: "share-1",
          label: "granter",
          status: "updated",
          changedPaths: 3,
        },
      });
    });
    expect(onOpened).not.toHaveBeenCalled();
    expect(onWorkspaceReady).not.toHaveBeenCalled();
    expect(onMounted).toHaveBeenCalledExactlyOnceWith({
      shareId: "share-1",
      label: "granter",
      name: "granter",
      files: 3,
      access: null,
      alreadyAdded: false,
      left: true,
    });
  });

  it("reports a failure that lands after the dialog closed", async () => {
    const pending = deferred<never>();
    bridgeMock.mountShare.mockReturnValue(pending.promise);
    const user = userEvent.setup();
    const report = vi.fn();
    const onMounted = vi.fn();
    const { unmount } = render(
      <ShellErrorReporter.Provider value={report}>
        <OpenSharedView
          onWorkspaceReady={() => {}}
          onBack={() => {}}
          resolvedShare={{
            shareId: "share-1",
            shareCode: "dohc-share:share-1:http://localhost:1788",
          }}
          mountInto={{ workspaceId: "ws-host", onMounted }}
        />
      </ShellErrorReporter.Provider>,
    );

    await user.click(await screen.findByTestId("open-share-start"));
    unmount();
    await act(async () => {
      pending.reject(new Error("dohc could not reach the server."));
    });

    expect(onMounted).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: "dohc could not reach the server." }),
    );
    expect(report.mock.calls[0]![0].identity).toBe("share-add:share-1");

    bridgeMock.mountShare.mockResolvedValue({
      workspace: { ...SHARED_VIEW, shareView: undefined, shareMounts: [] },
      mount: { shareId: "share-1", label: "granter", status: "updated", changedPaths: 1 },
    });
    await act(async () => report.mock.calls[0]![0].retry());

    expect(bridgeMock.mountShare).toHaveBeenLastCalledWith({
      workspaceId: "ws-host",
      shareCode: "dohc-share:share-1:http://localhost:1788",
    });
    expect(onMounted).toHaveBeenCalledExactlyOnceWith({
      shareId: "share-1",
      label: "granter",
      name: "granter",
      files: 1,
      access: null,
      alreadyAdded: false,
      left: true,
    });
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

  it("asks for sign-in only when Open is pressed without a session", async () => {
    const user = userEvent.setup();
    bridgeMock.cloudStatus.mockResolvedValue({ connected: false });
    render(<OpenSharedView onWorkspaceReady={() => {}} onBack={() => {}} />);
    await user.type(
      await screen.findByTestId("open-share-code"),
      "dohc-share:share-1:http://localhost:1788",
    );
    await findFolder("/home/sam/dohc/shared/share-1");
    expect(screen.queryByTestId("cloud-sync-panel")).toBeNull();
    await user.click(screen.getByTestId("open-share-start"));
    const panel = await screen.findByTestId("cloud-sync-panel");
    expect(panel.parentElement).toBe(document.activeElement);
    expect(bridgeMock.openSharedView).not.toHaveBeenCalled();
  });
});

describe("OpenSharedView defaults for a pasted code", () => {
  const CODE = "dohc-share:share-1:http://localhost:1788";
  const OTHER_CODE = "dohc-share:share-2:http://localhost:1788";

  function received(
    access: ShareAccess,
    shareId = "share-1",
    versionId: string | null = null,
  ): GetRelayReceivedShareResult {
    return {
      found: true,
      share: {
        shareId,
        granterEmail: "granter@dohc.test",
        genericChatWritable: false,
        grantId: `grant-${shareId}`,
        generation: 1,
        createdAtMs: 1,
        shareCode: `dohc-share:${shareId}:http://localhost:1788`,
        selector: { paths: ["docs"], versionId },
        access,
      },
    };
  }

  function renderInWorkspace() {
    render(
      <OpenSharedView
        onWorkspaceReady={() => {}}
        onBack={() => {}}
        mountInto={{ workspaceId: "ws-host", onMounted: () => {} }}
      />,
    );
  }

  function modeChecked(mode: "mount" | "separate"): string | null {
    return screen.getByTestId(`open-share-mode-${mode}`).getAttribute("aria-checked");
  }

  it("does not let code A's late answer decide code B, and keeps it for A", async () => {
    const answers = new Map([
      ["share-1", deferred<GetRelayReceivedShareResult>()],
      ["share-2", deferred<GetRelayReceivedShareResult>()],
    ]);
    bridgeMock.getRelayReceivedShare.mockImplementation(
      ({ shareId }: { shareId: string }) => answers.get(shareId)!.promise,
    );
    renderInWorkspace();
    const input = await screen.findByTestId("open-share-code");
    const start = screen.getByTestId<HTMLButtonElement>("open-share-start");
    fireEvent.change(input, { target: { value: CODE } });
    await waitFor(() => expect(start.textContent).toBe("Checking share…"));
    fireEvent.change(input, { target: { value: OTHER_CODE } });
    await waitFor(() => expect(bridgeMock.getRelayReceivedShare).toHaveBeenCalledTimes(2));

    await act(async () => answers.get("share-1")!.resolve(received("edit", "share-1")));
    expect(start.textContent).toBe("Checking share…");
    expect(modeChecked("mount")).toBe("false");
    expect(modeChecked("separate")).toBe("false");

    await act(async () => answers.get("share-2")!.resolve(received("view", "share-2")));
    await waitFor(() => expect(start.textContent).toBe("Add share"));
    expect(modeChecked("mount")).toBe("true");

    fireEvent.change(input, { target: { value: CODE } });
    await waitFor(() => expect(modeChecked("separate")).toBe("true"));
    expect(bridgeMock.getRelayReceivedShare).toHaveBeenCalledTimes(2);
  });
});
describe("opening a membership", () => {
  const share = {
    shareId: "member-1",
    subjectName: "Community",
    sharerName: "Ana",
    granterEmail: "ana@example.test",
    access: "comment",
    selector: { kind: "workspace", role: "member" },
    shareCode: "dohc-share:member-1:http://localhost:1788",
  } as RelayShareReceivedRow;
  let progress: ((event: { workspaceId: string; shareId: string; files: number }) => void) | null =
    null;
  const unsubscribe = vi.fn();
  beforeEach(() => {
    progress = null;
    Object.assign(bridgeMock, {
      onSharedViewPullProgress: vi.fn((listener: typeof progress) => {
        progress = listener;
        return unsubscribe;
      }),
    });
    bridgeMock.getDefaultShareRoot.mockImplementation(
      async ({ name }: { name?: string }) => `/home/sam/dohc/${name}`,
    );
  });
  const renderMembership = (props: { onWorkspaceReady?: () => void } = {}) =>
    render(
      <OpenSharedView
        onWorkspaceReady={props.onWorkspaceReady ?? (() => {})}
        onBack={() => {}}
        resolvedShare={{ shareId: share.shareId, shareCode: share.shareCode, share }}
        mountInto={{ workspaceId: "host", onMounted: () => {} }}
      />,
    );

  it("shows the cause above Try again, which opens the same folder again", async () => {
    bridgeMock.openSharedView.mockRejectedValueOnce(
      new Error(
        "dohc could not finish reading Community: relay went away. What arrived stays in /home/sam/dohc/Community. Try again continues from there.",
      ),
    );
    renderMembership();
    await waitFor(() =>
      expect(screen.getByTestId<HTMLButtonElement>("open-share-start").disabled).toBe(false),
    );
    fireEvent.click(screen.getByTestId("open-share-start"));
    const error = await screen.findByTestId("open-share-error");
    expect(error.textContent).toContain("relay went away");
    const retry = screen.getByTestId("open-share-start");
    expect(retry.textContent).toBe("Try again");
    // The cause sits above the button that acts on it.
    expect(error.compareDocumentPosition(retry) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(retry);
    await waitFor(() => expect(bridgeMock.openSharedView).toHaveBeenCalledTimes(2));
    expect(bridgeMock.openSharedView.mock.calls[1]![0]).toEqual({
      shareCode: share.shareCode,
      rootPath: "/home/sam/dohc/Community",
    });
  });
});
