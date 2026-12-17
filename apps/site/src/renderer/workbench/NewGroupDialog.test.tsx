// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../../../desktop/src/testing/deferred";
import { NewGroupDialog } from "./NewGroupDialog";

afterEach(cleanup);

const nameField = () => screen.getByTestId("chats-new-channel-name") as HTMLInputElement;

describe("NewGroupDialog", () => {
  it("starts in Name without a format picker and shows inline error if Create is clicked without a name", () => {
    const onCreate = vi.fn();
    render(<NewGroupDialog onCreate={onCreate} onClose={vi.fn()} />);
    expect(screen.getByRole("heading").textContent).toBe("New Group");
    expect(screen.getByTestId("chats-new-channel-submit").textContent).toBe("Create Group");
    expect(document.activeElement).toBe(nameField());
    // Optional follows the label; the field holds no placeholder.
    const purpose = screen.getByLabelText("What it's for Optional");
    expect(purpose).toBe(screen.getByTestId("chats-new-channel-purpose"));
    expect(purpose.hasAttribute("placeholder")).toBe(false);
    expect(screen.queryByRole("radiogroup", { name: "How people talk" })).toBeNull();
    expect(screen.queryByTestId("chats-new-channel-type-chat")).toBeNull();
    expect(screen.queryByTestId("chats-new-channel-type-posts")).toBeNull();
    expect(screen.queryByTestId("chats-new-channel-type-both")).toBeNull();
    const submit = screen.getByTestId("chats-new-channel-submit") as HTMLButtonElement;
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    expect(screen.getByTestId("chats-new-channel-name-error").textContent).toBe(
      "Give the Group a name.",
    );
    expect(nameField().getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(nameField());
    expect(onCreate).not.toHaveBeenCalled();
  });

  it("creates a Group with both posts and chat on Enter from purpose", async () => {
    const onCreate = vi.fn(async () => null);
    render(<NewGroupDialog onCreate={onCreate} onClose={vi.fn()} />);
    fireEvent.change(nameField(), { target: { value: " launch " } });
    fireEvent.change(screen.getByTestId("chats-new-channel-purpose"), {
      target: { value: " Ship it " },
    });
    fireEvent.keyDown(screen.getByTestId("chats-new-channel-purpose"), { key: "Enter" });
    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith({ name: "launch", type: "both", purpose: "Ship it" }),
    );
  });

  it("keeps what was typed and says why above Create when the group can't be made", async () => {
    const pending = deferred<string | null>();
    const onCreate = vi.fn(() => pending.promise);
    render(<NewGroupDialog onCreate={onCreate} onClose={vi.fn()} />);
    fireEvent.change(nameField(), { target: { value: "launch" } });
    fireEvent.keyDown(nameField(), { key: "Enter" });
    fireEvent.keyDown(nameField(), { key: "Enter" });
    expect(onCreate).toHaveBeenCalledOnce();
    const submit = screen.getByTestId("chats-new-channel-submit") as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    expect(submit.textContent).toBe("Creating…");
    pending.resolve("dohc couldn't create launch.");
    expect((await screen.findByTestId("chats-new-channel-error")).textContent).toBe(
      "dohc couldn't create launch.",
    );
    expect(nameField().value).toBe("launch");
    expect(submit.disabled).toBe(false);
    expect(submit.textContent).toBe("Create Group");
  });

  it("sends a picked Members level, and none while the Group follows the member level", async () => {
    const onCreate = vi.fn(async () => null);
    render(
      <NewGroupDialog
        onCreate={onCreate}
        access={async () => ({ memberLevel: "comment" })}
        onClose={vi.fn()}
      />,
    );
    const followed = await screen.findByRole("radio", { name: "Default" });
    expect(followed.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByTestId("chats-group-access-follows").textContent).toBe(
      "Follows the member level, Comment, so members can post.",
    );
    fireEvent.change(nameField(), { target: { value: "Announcements" } });
    fireEvent.click(screen.getByTestId("chats-new-channel-submit"));
    await waitFor(() =>
      expect(onCreate).toHaveBeenLastCalledWith({
        name: "Announcements",
        type: "both",
        purpose: "",
      }),
    );
    const viewOnly = screen.getByRole("radio", { name: "View only" });
    fireEvent.click(viewOnly);
    fireEvent.keyDown(viewOnly, { key: "Enter" });
    await waitFor(() =>
      expect(onCreate).toHaveBeenLastCalledWith({
        name: "Announcements",
        type: "both",
        purpose: "",
        level: "view",
      }),
    );
  });
});
