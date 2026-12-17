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
  listCloudSyncedHomes: vi.fn(),
  onCloudSessionChanged: vi.fn(),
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
  bridgeMock.listCloudSyncedHomes.mockResolvedValue({ homes: [] });
  bridgeMock.onCloudSessionChanged.mockReturnValue(() => undefined);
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
  it("keeps the chosen folder when passphrase is required or wrong before files are written", async () => {
    const user = userEvent.setup();
    const onReady = vi.fn();
    bridgeMock.cloudJoinWorkspace
      .mockRejectedValueOnce(
        new Error(
          "Error invoking remote method 'desktop:cloud-join-workspace': Error: " +
            "Passphrase required to unlock synced secrets.",
        ),
      )
      .mockRejectedValueOnce(
        new Error(
          "Error invoking remote method 'desktop:cloud-join-workspace': Error: " +
            "Passphrase could not unlock synced secrets.",
        ),
      )
      .mockResolvedValueOnce({ workspace: JOINED });
    render(<JoinSyncedWorkspace onWorkspaceReady={onReady} onBack={() => {}} />);
    await fillJoinForm(user);

    await user.click(screen.getByTestId("join-workspace-start"));
    const passphrase = await screen.findByLabelText("Protected-file passphrase");
    await waitFor(() => expect(document.activeElement).toBe(passphrase));
    expect(screen.queryByTestId("join-used-folder")).toBeNull();
    expect(screen.getByTestId("join-choose-folder").getAttribute("title")).toBe(
      "/home/sam/dohc/notes",
    );

    await user.type(passphrase, "wrong passphrase{Enter}");
    await waitFor(() =>
      expectFieldError(
        passphrase,
        "join-sync-passphrase-error",
        "That passphrase did not unlock the protected files.",
      ),
    );
    expect(screen.queryByTestId("join-used-folder")).toBeNull();
    expect(screen.getByTestId("join-choose-folder").getAttribute("title")).toBe(
      "/home/sam/dohc/notes",
    );
    expect(bridgeMock.pickWorkspaceRoot).toHaveBeenCalledTimes(1);

    await user.clear(passphrase);
    await user.type(passphrase, "right passphrase{Enter}");
    await waitFor(() =>
      expect(bridgeMock.cloudJoinWorkspace).toHaveBeenLastCalledWith({
        syncCode: "dohc-sync:ws-joined:http://localhost:1788",
        rootPath: "/home/sam/dohc/notes",
        passphrase: "right passphrase",
      }),
    );
    await waitFor(() => expect(onReady).toHaveBeenCalledWith(JOINED));
  });

  it("prompts for the protected-file passphrase and requires a new folder only if files were already written", async () => {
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

  it("starts over when a synced home is picked after a passphrase prompt", async () => {
    const user = userEvent.setup();
    bridgeMock.listCloudSyncedHomes.mockResolvedValue({
      homes: [{ workspaceId: "ws-home", name: "Studio", relayUrl: "https://relay.example.test" }],
    });
    bridgeMock.cloudJoinWorkspace
      .mockRejectedValueOnce(new Error("Passphrase could not unlock synced secrets."))
      .mockResolvedValueOnce({ workspace: JOINED });
    render(<JoinSyncedWorkspace onWorkspaceReady={() => {}} onBack={() => {}} />);
    await fillJoinForm(user);
    await user.click(screen.getByTestId("join-workspace-start"));
    await user.type(await screen.findByTestId("join-sync-passphrase"), "workspace A passphrase");

    await user.click(await screen.findByRole("button", { name: "Studio" }));
    expect(screen.queryByTestId("join-sync-passphrase")).toBeNull();
    expect(screen.queryByTestId("join-sync-passphrase-error")).toBeNull();
    const picked = (screen.getByTestId("join-sync-code") as HTMLInputElement).value;
    expect(picked).toContain("ws-home");
    await user.click(screen.getByTestId("join-workspace-start"));
    await waitFor(() =>
      expect(bridgeMock.cloudJoinWorkspace).toHaveBeenLastCalledWith({
        syncCode: picked,
        rootPath: "/home/sam/dohc/notes",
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
});
