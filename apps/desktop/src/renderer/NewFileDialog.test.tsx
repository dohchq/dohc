// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NewFileDialog } from "./NewFileDialog";
import { deferred } from "../testing/deferred";
import type { DohcDesktopBridge } from "../ipc/bridgeContract";

const bridgeMock = {
  createWorkspaceFile: vi.fn(),
};

vi.mock("./bridge", () => ({
  bridge: () => bridgeMock,
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  delete (window as Partial<Window>).dohcDesktop;
});

describe("NewFileDialog", () => {
  it.each([
    ["a?b", "A name cannot contain a question mark (?). Remove it."],
    ["CON", 'Windows keeps "CON" for itself. Choose another name.'],
    [
      "tail.",
      "Windows removes dots and spaces at the end of a name. Remove the ending dot or space.",
    ],
    [
      "tail ",
      "Windows removes dots and spaces at the end of a name. Remove the ending dot or space.",
    ],
  ])("keeps invalid Windows name %s for correction", async (name, message) => {
    window.dohcDesktop = { platform: "win32" } as DohcDesktopBridge;
    render(<NewFileDialog workspaceId="ws-1" onClose={vi.fn()} onCreated={vi.fn()} />);
    const input = screen.getByLabelText("File name");
    fireEvent.change(input, { target: { value: name } });
    fireEvent.submit(input.closest("form")!);
    expect(screen.getByRole("alert").textContent).toBe(message);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toBe(screen.getByRole("alert").id);
    expect(input.classList.contains("border-danger")).toBe(true);
    expect((input as HTMLInputElement).value).toBe(name);
    expect(bridgeMock.createWorkspaceFile).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "valid" } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(input.hasAttribute("aria-invalid")).toBe(false);
    expect(input.classList.contains("border-danger")).toBe(false);
  });

  it("exposes a labelled modal with visible create and cancel actions", async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(<NewFileDialog workspaceId="ws-1" onClose={onClose} onCreated={() => undefined} />);

    expect(screen.getByRole("dialog", { name: "New file" }).getAttribute("aria-modal")).toBe(
      "true",
    );
    expect(screen.getByText("File name").tagName).toBe("LABEL");
    const create = screen.getByRole("button", { name: "Create file" }) as HTMLButtonElement;
    expect(create.disabled).toBe(false);
    await user.click(create);
    expect(screen.getByRole("alert").textContent).toBe("Enter a file name.");
    expect(screen.getByLabelText("File name").getAttribute("aria-invalid")).toBe("true");
    expect(bridgeMock.createWorkspaceFile).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("creates from the visible action", async () => {
    bridgeMock.createWorkspaceFile.mockResolvedValueOnce({ path: "notes/today.md" });
    const onCreated = vi.fn();
    const user = userEvent.setup();
    render(<NewFileDialog workspaceId="ws-1" onClose={() => undefined} onCreated={onCreated} />);

    await user.type(screen.getByLabelText("File name"), "notes/today");
    await user.click(screen.getByRole("button", { name: "Create file" }));

    expect(bridgeMock.createWorkspaceFile).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      relativePath: "notes/today.md",
      initialText: "",
    });
    expect(onCreated).toHaveBeenCalledWith("notes/today.md");
  });

  it("announces a create failure", async () => {
    bridgeMock.createWorkspaceFile.mockRejectedValueOnce(
      new Error("dohc could not create this file."),
    );
    const user = userEvent.setup();
    render(
      <NewFileDialog workspaceId="ws-1" onClose={() => undefined} onCreated={() => undefined} />,
    );

    await user.type(screen.getByLabelText("File name"), "notes/today{Enter}");

    expect((await screen.findByRole("alert")).textContent).toBe("dohc could not create this file.");
  });

  it("ignores duplicate create submits while a create is pending", async () => {
    const create = deferred<{ path: string }>();
    bridgeMock.createWorkspaceFile.mockImplementationOnce(() => create.promise);
    const onCreated = vi.fn();
    const user = userEvent.setup();
    render(<NewFileDialog workspaceId="ws-1" onClose={() => undefined} onCreated={onCreated} />);

    const field = screen.getByLabelText("File name") as HTMLInputElement;
    await user.type(field, "notes/new.md{Enter}{Enter}");
    expect(field.readOnly).toBe(true);
    expect(document.activeElement).toBe(field);
    await act(async () => {
      create.resolve({ path: "notes/new.md" });
    });

    expect(bridgeMock.createWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(bridgeMock.createWorkspaceFile).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      relativePath: "notes/new.md",
      initialText: "",
    });
  });

  it.each(["Cancel", "Escape"] as const)(
    "stays open during a pending create after %s dismissal",
    async (dismissal) => {
      const create = deferred<{ path: string }>();
      bridgeMock.createWorkspaceFile.mockImplementationOnce(() => create.promise);
      const onClose = vi.fn();
      const onCreated = vi.fn();
      const user = userEvent.setup();
      render(<NewFileDialog workspaceId="ws-1" onClose={onClose} onCreated={onCreated} />);

      await user.type(screen.getByLabelText("File name"), "notes/new.md");
      await user.click(screen.getByRole("button", { name: "Create file" }));
      expect(document.activeElement).toBe(screen.getByLabelText("File name"));

      const cancel = screen.getByRole("button", { name: "Cancel" });
      if (dismissal === "Cancel") {
        await user.click(cancel);
      } else {
        await user.keyboard("{Escape}");
      }

      expect(onClose).not.toHaveBeenCalled();
      expect((cancel as HTMLButtonElement).disabled).toBe(true);

      await act(async () => {
        create.resolve({ path: "notes/new.md" });
      });
      expect(onCreated).toHaveBeenCalledWith("notes/new.md");
    },
  );

  it("defaults a name typed without an extension to markdown", async () => {
    bridgeMock.createWorkspaceFile.mockResolvedValueOnce({
      path: "plans/roadmap.md",
    });
    const onCreated = vi.fn();
    const user = userEvent.setup();
    render(<NewFileDialog workspaceId="ws-1" onClose={() => undefined} onCreated={onCreated} />);

    await user.type(screen.getByLabelText("File name"), "plans/roadmap{Enter}");
    await act(async () => {});

    expect(bridgeMock.createWorkspaceFile).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      relativePath: "plans/roadmap.md",
      initialText: "",
    });
    expect(onCreated).toHaveBeenCalledWith("plans/roadmap.md");
  });

  it("respects an explicit non-markdown extension", async () => {
    bridgeMock.createWorkspaceFile.mockResolvedValueOnce({ path: "data.csv" });
    const user = userEvent.setup();
    render(
      <NewFileDialog workspaceId="ws-1" onClose={() => undefined} onCreated={() => undefined} />,
    );

    await user.type(screen.getByLabelText("File name"), "data.csv{Enter}");
    await act(async () => {});

    expect(bridgeMock.createWorkspaceFile).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      relativePath: "data.csv",
      initialText: "",
    });
  });
});
