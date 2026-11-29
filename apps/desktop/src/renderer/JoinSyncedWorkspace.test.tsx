// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JoinSyncedWorkspace } from "./JoinSyncedWorkspace";

const bridgeMock = {
  cloudStatus: vi.fn(),
  cloudJoinWorkspace: vi.fn(),
  pickWorkspaceRoot: vi.fn(),
  cloudLoginStart: vi.fn(),
  cloudLoginPoll: vi.fn(),
  cloudLogout: vi.fn(),
  openExternalUrl: vi.fn(),
};

vi.mock("./bridge", () => ({
  bridge: () => bridgeMock,
}));

const JOINED = {
  workspaceId: "ws-joined",
  rootPath: "/home/sam/dohc/notes",
  kind: "personal" as const,
  mode: "local-first" as const,
};

beforeEach(() => {
  vi.resetAllMocks();
  bridgeMock.cloudStatus.mockResolvedValue({
    connected: true,
    email: "ice@dohc.dev",
  });
  bridgeMock.pickWorkspaceRoot.mockResolvedValue("/home/sam/dohc/notes");
  bridgeMock.cloudJoinWorkspace.mockResolvedValue({ workspace: JOINED });
});

afterEach(() => {
  cleanup();
});

function expectFieldError(field: HTMLElement, id: string, message: string) {
  const alert = document.getElementById(id);
  expect(alert?.getAttribute("role")).toBe("alert");
  expect(alert?.textContent).toBe(message);
  // A button takes no aria-invalid; the folder chip carries only the description.
  if (field.tagName !== "BUTTON") expect(field.getAttribute("aria-invalid")).toBe("true");
  expect(field.getAttribute("aria-describedby")).toBe(id);
}

async function fillJoinForm(user: ReturnType<typeof userEvent.setup>) {
  await user.type(
    await screen.findByTestId("join-sync-code"),
    "dohc-sync:ws-joined:http://localhost:1788",
  );
  await user.click(screen.getByTestId("join-choose-folder"));
  await waitFor(() =>
    expect(screen.getByTestId("join-choose-folder").getAttribute("title")).toBe(
      "/home/sam/dohc/notes",
    ),
  );
}

describe("JoinSyncedWorkspace", () => {
  it("prompts for the protected-file passphrase and retries the product join", async () => {
    const user = userEvent.setup();
    const onReady = vi.fn();
    bridgeMock.cloudJoinWorkspace
      .mockRejectedValueOnce(
        new Error(
          "Error invoking remote method 'desktop:cloud-join-workspace': Error: " +
            "Passphrase required to unlock synced secrets. Files stay in /home/sam/dohc/notes. Choose another empty folder to try again.",
        ),
      )
      .mockResolvedValueOnce({ workspace: JOINED });
    render(<JoinSyncedWorkspace onWorkspaceReady={onReady} onBack={() => {}} />);
    await fillJoinForm(user);

    await user.click(screen.getByTestId("join-workspace-start"));
    const passphrase = await screen.findByLabelText("Protected-file passphrase");
    expect(passphrase).toBe(screen.getByTestId("join-sync-passphrase"));
    await waitFor(() => expect(document.activeElement).toBe(passphrase));
    expectFieldError(
      passphrase,
      "join-sync-passphrase-error",
      "Enter the protected-file passphrase.",
    );
    expect(screen.queryByTestId("join-error")).toBeNull();
    expect(screen.getByTestId("join-used-folder").textContent).toBe(
      "Files from the last attempt stay in /home/sam/dohc/notes.",
    );
    expect(screen.getByTestId("join-choose-folder").textContent).toContain(
      "Choose another empty folder",
    );

    await user.type(passphrase, "shared protected-files passphrase");
    expect(passphrase.getAttribute("aria-invalid")).toBeNull();
    await user.type(passphrase, "{Enter}");
    expect(bridgeMock.cloudJoinWorkspace).toHaveBeenCalledTimes(1);
    expect(bridgeMock.pickWorkspaceRoot).toHaveBeenCalledTimes(1);
    const chip = screen.getByTestId("join-choose-folder");
    expectFieldError(chip, "join-choose-folder-error", "Choose an empty folder.");
    expect(document.activeElement).toBe(chip);
    bridgeMock.pickWorkspaceRoot.mockResolvedValue("/home/sam/dohc/retry");
    await user.click(screen.getByTestId("join-choose-folder"));
    await user.click(screen.getByTestId("join-workspace-start"));
    await waitFor(() =>
      expect(bridgeMock.cloudJoinWorkspace).toHaveBeenLastCalledWith({
        syncCode: "dohc-sync:ws-joined:http://localhost:1788",
        rootPath: "/home/sam/dohc/retry",
        passphrase: "shared protected-files passphrase",
      }),
    );
    await waitFor(() => expect(onReady).toHaveBeenCalledWith(JOINED));
  });

  it("drops the protected-file passphrase when the workspace code changes", async () => {
    const user = userEvent.setup();
    bridgeMock.cloudJoinWorkspace
      .mockRejectedValueOnce(new Error("Passphrase required to unlock synced secrets."))
      .mockResolvedValueOnce({ workspace: JOINED });
    render(<JoinSyncedWorkspace onWorkspaceReady={() => {}} onBack={() => {}} />);
    await fillJoinForm(user);

    await user.click(screen.getByTestId("join-workspace-start"));
    await user.type(await screen.findByTestId("join-sync-passphrase"), "workspace A passphrase");

    const code = screen.getByTestId("join-sync-code");
    await user.clear(code);
    await user.type(code, "dohc-sync:ws-other:http://localhost:1788");
    expect(screen.queryByTestId("join-sync-passphrase")).toBeNull();

    bridgeMock.pickWorkspaceRoot.mockResolvedValue("/home/sam/dohc/other");
    await user.click(screen.getByTestId("join-choose-folder"));
    await user.click(screen.getByTestId("join-workspace-start"));
    await waitFor(() =>
      expect(bridgeMock.cloudJoinWorkspace).toHaveBeenLastCalledWith({
        syncCode: "dohc-sync:ws-other:http://localhost:1788",
        rootPath: "/home/sam/dohc/other",
      }),
    );
  });

  it("keeps a failed connection check apart from signed out, with Try again", async () => {
    const user = userEvent.setup();
    const onConnectionError = vi.fn();
    bridgeMock.cloudStatus.mockRejectedValueOnce(new Error("engine down"));
    render(
      <JoinSyncedWorkspace
        onWorkspaceReady={() => {}}
        onBack={() => {}}
        onConnectionError={onConnectionError}
      />,
    );
    const failed = await screen.findByTestId("join-check-failed");
    expect(screen.queryByTestId("cloud-sync-panel")).toBeNull();
    expect(onConnectionError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "dohc could not check your server connection.",
        serverUrl: null,
      }),
    );

    await user.click(within(failed).getByRole("button", { name: "Try again" }));
    await screen.findByTestId("join-sync-code");
    expect(bridgeMock.cloudStatus).toHaveBeenCalledTimes(2);
  });

  it("holds Join until the folder dialog answers, so a fast click is not dropped", async () => {
    const user = userEvent.setup();
    const onReady = vi.fn();
    let resolvePick!: (path: string) => void;
    bridgeMock.pickWorkspaceRoot.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          resolvePick = resolve;
        }),
    );
    render(<JoinSyncedWorkspace onWorkspaceReady={onReady} onBack={() => {}} />);
    const code = await screen.findByTestId("join-sync-code");
    await user.type(code, "dohc-sync:ws-joined:http://localhost:1788");
    const chip = screen.getByTestId("join-choose-folder") as HTMLButtonElement;
    const start = screen.getByTestId("join-workspace-start") as HTMLButtonElement;
    await user.click(chip);

    expect(start.disabled).toBe(true);
    expect(chip.disabled).toBe(true);
    await user.type(code, "{Enter}");
    expect(document.getElementById("join-choose-folder-error")).toBeNull();

    resolvePick("/home/sam/dohc/notes");
    await waitFor(() => expect(start.disabled).toBe(false));
    expect(chip.disabled).toBe(false);
    expect(bridgeMock.pickWorkspaceRoot).toHaveBeenCalledTimes(1);
    await user.click(start);
    await waitFor(() =>
      expect(bridgeMock.cloudJoinWorkspace).toHaveBeenCalledWith({
        syncCode: "dohc-sync:ws-joined:http://localhost:1788",
        rootPath: "/home/sam/dohc/notes",
      }),
    );
    await waitFor(() => expect(onReady).toHaveBeenCalledWith(JOINED));
  });

  it("disables Back while a join is in flight and ignores a resolve after unmount", async () => {
    const user = userEvent.setup();
    const onReady = vi.fn();
    let resolveJoin!: (value: { workspace: typeof JOINED }) => void;
    bridgeMock.cloudJoinWorkspace.mockImplementationOnce(
      () =>
        new Promise<{ workspace: typeof JOINED }>((resolve) => {
          resolveJoin = resolve;
        }),
    );
    const { unmount } = render(
      <JoinSyncedWorkspace onWorkspaceReady={onReady} onBack={() => {}} />,
    );
    await fillJoinForm(user);
    const back = screen.getByRole("button", { name: "Back" }) as HTMLButtonElement;
    expect(back.disabled).toBe(false);
    await user.click(screen.getByTestId("join-workspace-start"));
    await waitFor(() => expect(bridgeMock.cloudJoinWorkspace).toHaveBeenCalled());
    expect(back.disabled).toBe(true);

    unmount();
    resolveJoin({ workspace: JOINED });
    await Promise.resolve();
    await Promise.resolve();
    expect(onReady).not.toHaveBeenCalled();
  });

  it("gates on the server connection and unlocks after the embedded login completes", async () => {
    const user = userEvent.setup();
    bridgeMock.cloudStatus
      .mockResolvedValueOnce({ connected: false }) // panel gate
      .mockResolvedValueOnce({ connected: false, serverUrl: "https://dohc.example.test" })
      .mockResolvedValue({
        connected: true,
        email: "ice@dohc.dev",
        serverUrl: "https://dohc.example.test",
      });
    bridgeMock.cloudLoginStart.mockResolvedValue({
      userCode: "ABCD",
      verificationUri: "https://cloud.dohc.dev/device",
    });
    bridgeMock.cloudLoginPoll.mockResolvedValue({
      status: "complete",
      email: "ice@dohc.dev",
    });

    render(<JoinSyncedWorkspace onWorkspaceReady={() => {}} onBack={() => {}} />);
    expect(await screen.findByText(/connect your server first, then enter the code/i)).toBeTruthy();

    await user.click(await screen.findByTestId("cloud-connect-start"));
    // CloudLogin polls every 3s; the completion callback re-checks the gate.
    await screen.findByTestId("join-sync-code");
  });
});
