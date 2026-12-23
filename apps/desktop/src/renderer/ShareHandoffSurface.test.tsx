// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ShareHandoffSurface } from "./ShareHandoffSurface";

const bridgeMock = {
  cloudStatus: vi.fn(),
  getRelayReceivedShare: vi.fn(),
  listRelayShares: vi.fn(),
  acceptShareHandoff: vi.fn(),
  retryShareHandoff: vi.fn(),
  dismissShareHandoff: vi.fn(),
  openSharedView: vi.fn(),
  mountShare: vi.fn(),
  pickWorkspaceRoot: vi.fn(),
  getDefaultShareRoot: vi.fn(),
  createLocalWorkspace: vi.fn(),
  attachWorkspaceFolder: vi.fn(),
  createWorkspaceFile: vi.fn(),
  createWorkspaceFolder: vi.fn(),
  importWorkspaceFiles: vi.fn(),
  writeWorkspaceText: vi.fn(),
  writeWorkspaceAsset: vi.fn(),
};

vi.mock("./bridge", () => ({
  bridge: () => bridgeMock,
}));

vi.mock("./CloudLogin", () => ({
  CloudLogin: (props: { onConnected?: () => void; initialServerUrl?: string }) => (
    <button
      type="button"
      data-testid="existing-cloud-login"
      data-server={props.initialServerUrl}
      onClick={props.onConnected}
    >
      Complete existing login
    </button>
  ),
}));

const SHARED_VIEW = {
  workspaceId: "ws-shared-view",
  rootPath: "/home/sam/dohc/shared",
  kind: "personal" as const,
  mode: "local-first" as const,
  shareView: { shareId: "share-exact", granterEmail: "granter@dohc.test" },
};

function receivedShare(shareId: string, shareCode: string, grantId = `grant-${shareId}`) {
  return {
    shareId,
    granterEmail: "granter@dohc.test",
    subjectName: "Trip plans",
    sharerName: "Ana",
    grantId,
    generation: 1,
    createdAtMs: 1,
    shareCode,
    selector: { paths: ["notes"], versionId: null },
    access: "view" as const,
  };
}

it("opens an Edit handoff as a standalone live view while mounts remain read-only", async () => {
  bridgeMock.getRelayReceivedShare.mockResolvedValue({
    found: true,
    share: { ...receivedShare("share-edit", "edit-code"), access: "edit" },
  });
  const onWorkspaceReady = vi.fn();
  render(
    <ShareHandoffSurface
      status={{ status: "done", statusId: "edit-status", shareId: "share-edit" }}
      onWorkspaceReady={onWorkspaceReady}
      onBack={() => {}}
      onOpened={() => {}}
      mountInto={{ workspaceId: "host", onMounted: vi.fn() }}
    />,
  );
  const user = userEvent.setup();
  expect(await screen.findByTestId("open-share-choose-folder")).toBeTruthy();
  expect(
    [...screen.getByTestId("open-share-summary").children].map((line) => line.textContent),
  ).toEqual(["Trip plans", "Can edit · From Ana (granter@dohc.test)"]);
  expect(screen.getByTestId("open-share-mode-separate").getAttribute("aria-checked")).toBe("true");
  await user.click(screen.getByTestId("open-share-choose-folder"));
  await user.click(screen.getByTestId("open-share-start"));
  await waitFor(() =>
    expect(bridgeMock.openSharedView).toHaveBeenCalledWith({
      shareCode: "edit-code",
      rootPath: "/home/sam/dohc/shared",
    }),
  );
  expect(bridgeMock.mountShare).not.toHaveBeenCalled();
  expect(onWorkspaceReady).toHaveBeenCalled();
});

function placementProps(placement: "first-run" | "workspace") {
  return placement === "workspace"
    ? {
        mountInto: {
          workspaceId: "ws-host",
          onMounted: vi.fn(),
        },
      }
    : {};
}

beforeEach(() => {
  vi.resetAllMocks();
  bridgeMock.cloudStatus.mockResolvedValue({
    connected: true,
    email: "recipient@dohc.test",
  });
  bridgeMock.acceptShareHandoff.mockResolvedValue(undefined);
  bridgeMock.retryShareHandoff.mockResolvedValue(undefined);
  bridgeMock.dismissShareHandoff.mockResolvedValue(undefined);
  bridgeMock.pickWorkspaceRoot.mockResolvedValue("/home/sam/dohc/shared");
  bridgeMock.getDefaultShareRoot.mockImplementation(
    async ({ shareId }: { shareId: string }) => `/home/sam/dohc/shared/${shareId}`,
  );
  bridgeMock.openSharedView.mockResolvedValue({ workspace: SHARED_VIEW });
  bridgeMock.mountShare.mockResolvedValue({
    workspace: { ...SHARED_VIEW, shareView: undefined },
    mount: {
      shareId: "share-exact",
      label: "granter",
      status: "updated",
      changedPaths: 3,
    },
  });
});

afterEach(() => {
  cleanup();
});

describe("ShareHandoffSurface", () => {
  it.each(["first-run", "workspace"] as const)(
    "requires acceptance with exact identity copy in the %s placement",
    async (placement) => {
      const user = userEvent.setup();
      const onBack = vi.fn();
      render(
        <ShareHandoffSurface
          status={{
            status: "waiting-for-acceptance",
            statusId: "accept-current",
            email: "current-account@dohc.test",
          }}
          onWorkspaceReady={() => {}}
          onBack={onBack}
          onOpened={() => {}}
          {...placementProps(placement)}
        />,
      );

      expect(screen.getByRole("heading", { name: "Open a share" })).toBeTruthy();
      expect(screen.getByText("Signed in as current-account@dohc.test.")).toBeTruthy();
      expect(
        screen.getByText("Opening this share shows that email to the person who shared it."),
      ).toBeTruthy();
      expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual([
        "Cancel",
        "Open share",
      ]);

      await user.click(screen.getByRole("button", { name: "Open share" }));
      expect(bridgeMock.acceptShareHandoff).toHaveBeenCalledOnce();
      expect(bridgeMock.acceptShareHandoff).toHaveBeenCalledWith({
        statusId: "accept-current",
      });

      await user.click(screen.getByRole("button", { name: "Cancel" }));
      expect(onBack).toHaveBeenCalledOnce();
    },
  );

  it("does not expose the received share code before an explicit open", async () => {
    const receivedShareCode = "received-row-share-code-secret";
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      bridgeMock.getRelayReceivedShare.mockResolvedValue({
        found: true,
        share: receivedShare("share-exact", receivedShareCode),
      });

      const { container } = render(
        <ShareHandoffSurface
          status={{
            status: "done",
            statusId: "status-test",
            shareId: "share-exact",
          }}
          onWorkspaceReady={() => {}}
          onBack={() => {}}
          onOpened={() => {}}
        />,
      );
      expect(await screen.findByTestId("open-shared-view")).toBeTruthy();
      expect(bridgeMock.openSharedView).not.toHaveBeenCalled();

      const rendered = container.textContent ?? "";
      const unrelatedBridgeCalls = JSON.stringify(
        Object.values(bridgeMock).flatMap((mock) => mock.mock.calls),
      );
      const consoleCalls = JSON.stringify([...consoleError.mock.calls, ...consoleLog.mock.calls]);
      expect(rendered).not.toContain(receivedShareCode);
      expect(unrelatedBridgeCalls).not.toContain(receivedShareCode);
      expect(consoleCalls).not.toContain(receivedShareCode);
    } finally {
      consoleError.mockRestore();
      consoleLog.mockRestore();
    }
  });
});

describe("a canvas invitation", () => {
  const SERVER = "https://drive.example";
  const invitation = { serverUrl: SERVER, email: "sam@dohc.test" };
  const done = { status: "done" as const, statusId: "s", shareId: "share-exact", invitation };
  const canvas = {
    ...receivedShare("share-exact", "the-code"),
    subjectName: "Launch plan",
    roomShareId: "room-share",
  };
  function show(status: Parameters<typeof ShareHandoffSurface>[0]["status"]) {
    const calls = { onWorkspaceReady: vi.fn(), onBack: vi.fn(), onOpened: vi.fn() };
    const view = render(<ShareHandoffSurface status={status} {...calls} />);
    return {
      ...calls,
      update: (next: typeof status) =>
        view.rerender(<ShareHandoffSurface status={next} {...calls} />),
    };
  }

  it("says who shared what, then opens it with one press and no folder", async () => {
    bridgeMock.getRelayReceivedShare.mockResolvedValue({ found: true, share: canvas });
    const h = show(done);
    expect((await screen.findByTestId("canvas-invitation")).textContent).toBe(
      "Ana (granter@dohc.test) shared Launch plan with you. You can view it.",
    );
    expect(screen.queryByText(/Share code|Folder|How to open/)).toBeNull();
    expect(bridgeMock.openSharedView).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Open canvas" }));
    await waitFor(() => expect(h.onWorkspaceReady).toHaveBeenCalledWith(SHARED_VIEW));
    expect(bridgeMock.openSharedView).toHaveBeenCalledExactlyOnceWith({
      shareCode: "the-code",
      rootPath: "/home/sam/dohc/shared/share-exact",
      reopen: true,
    });
    // An earlier copy's leftover files must not stop it.
    expect(bridgeMock.getDefaultShareRoot).toHaveBeenCalledWith({
      shareId: "share-exact",
      unused: true,
    });
    expect(h.onOpened).toHaveBeenCalledOnce();
  });

  it("keeps the invitation when opening fails, so the person can press again", async () => {
    bridgeMock.getRelayReceivedShare.mockResolvedValue({ found: true, share: canvas });
    bridgeMock.openSharedView.mockRejectedValueOnce(new Error("Check your connection."));
    const h = show(done);
    await userEvent.click(await screen.findByRole("button", { name: "Open canvas" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Check your connection.");
    expect(h.onOpened).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Open canvas" }));
    await waitFor(() => expect(h.onOpened).toHaveBeenCalledOnce());
  });

  it("signs in at the inviting server, and names it when signed in to another", () => {
    const h = show({ status: "waiting-for-sign-in", statusId: "s", invitation });
    expect(screen.getByText(/email address the invitation was sent to/)).toBeTruthy();
    expect(screen.getByTestId("existing-cloud-login").dataset.server).toBe(SERVER);
    h.update({
      status: "failed-wrong-server",
      statusId: "s",
      linkRelayUrl: SERVER,
      invitation,
    });
    expect(screen.getByRole("alert").textContent).toContain("This invitation is on drive.example.");
    expect(screen.getByTestId("existing-cloud-login").dataset.server).toBe(SERVER);
  });

  it("asks to sign in for a share link, and names dohc Drive when it is on another server", () => {
    const h = show({ status: "waiting-for-sign-in", statusId: "s" });
    expect(screen.getByText("Sign in to open the share from your browser.")).toBeTruthy();
    h.update({
      status: "failed-wrong-server",
      statusId: "s",
      linkRelayUrl: "https://drive.dohc.computer",
    });
    expect(screen.getByRole("alert").textContent).toContain(
      "This share link belongs to dohc Drive, not the server you are signed in to.",
    );
  });

  it("tells the wrong account, offers another, and looks again when it signs in", async () => {
    bridgeMock.getRelayReceivedShare.mockResolvedValueOnce({ found: false });
    const h = show(done);
    expect((await screen.findByRole("alert")).textContent).toBe(
      "This invitation isn’t for sam@dohc.test, or it has ended.",
    );
    expect(screen.getByTestId("existing-cloud-login")).toBeTruthy();
    bridgeMock.getRelayReceivedShare.mockResolvedValueOnce({ found: true, share: canvas });
    h.update({ ...done, invitation: { ...invitation, email: "samuel@dohc.test" } });
    expect(await screen.findByTestId("canvas-invitation")).toBeTruthy();
  });

  it("says when the owner removed access", async () => {
    bridgeMock.getRelayReceivedShare.mockResolvedValue({
      found: false,
      removed: { message: "The owner removed your access." },
    });
    show(done);
    expect((await screen.findByRole("alert")).textContent).toBe("The owner removed your access.");
    expect(screen.queryByTestId("existing-cloud-login")).toBeNull();
  });

  it("opens a share that isn't a canvas the way a share link does", async () => {
    const { roomShareId: _none, ...folder } = canvas;
    bridgeMock.getRelayReceivedShare.mockResolvedValue({ found: true, share: folder });
    show(done);
    expect(await screen.findByTestId("open-shared-view")).toBeTruthy();
  });
});
