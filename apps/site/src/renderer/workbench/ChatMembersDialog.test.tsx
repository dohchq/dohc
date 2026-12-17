// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ChatChannelShareGrantRow } from "../../../../desktop/src/ipc/bridgeContract";
import { ChatMembersDialog } from "./ChatMembersDialog";
import { splitAddresses } from "../../../../desktop/src/renderer/workbench/memberPicker";

const member = (
  email: string,
  access: "read-write" | "read-only" = "read-write",
): ChatChannelShareGrantRow => ({
  shareId: `share-${email}`,
  channelWireId: "wire-team",
  access,
  recipientEmail: email,
  revokedAtMs: null,
});

function dialog(
  options: {
    members?: ChatChannelShareGrantRow[];
    known?: string[];
    onAdd?: (input: { email: string; viewOnly: boolean }) => Promise<boolean>;
    onClose?: () => void;
  } = {},
) {
  const onAdd = vi.fn(options.onAdd ?? (async () => true));
  const onClose = vi.fn(options.onClose ?? (() => {}));
  render(
    <ChatMembersDialog
      groupName="team"
      members={options.members ?? []}
      knownPeople={options.known ?? ["ana@example.com", "ben@example.com", "cy@example.org"]}
      readFailure={null}
      blocked={false}
      onAdd={onAdd}
      onRemove={vi.fn()}
      onRetryRead={vi.fn()}
      onClose={onClose}
    />,
  );
  return { onAdd, onClose };
}

const field = () => screen.getByTestId("chats-share-email") as HTMLInputElement;
const chips = () => screen.queryAllByTestId("chats-share-chip").map((chip) => chip.textContent);

describe("ChatMembersDialog", () => {
  afterEach(cleanup);

  it("suggests people this account knows, marks members, and picks with the keyboard", async () => {
    dialog({ members: [member("ana@example.com")] });
    await userEvent.click(screen.getByTestId("chats-share-add-people"));
    await userEvent.type(field(), "example");
    const options = screen.getAllByTestId("chats-share-suggestion");
    expect(options.map((option) => option.textContent)).toEqual([
      "Bben@example.com",
      "Ccy@example.org",
      "Aana@example.comAlready a member",
    ]);
    expect(options[2]!.getAttribute("aria-disabled")).toBe("true");
    expect(field().getAttribute("aria-activedescendant")).toBe(options[0]!.id);

    await userEvent.keyboard("{ArrowDown}{Enter}");
    expect(chips()).toEqual(["Ccy@example.org"]);
    expect(field().value).toBe("");
    expect(screen.queryByTestId("chats-share-suggestions")).toBeNull();

    await userEvent.type(field(), "b");
    expect(
      screen.getAllByTestId("chats-share-suggestion").map((option) => option.textContent),
    ).toEqual(["Bben@example.com"]);
    fireEvent.mouseDown(screen.getByTestId("chats-share-suggestion"));
    expect(chips()).toEqual(["Ccy@example.org", "Bben@example.com"]);

    await userEvent.keyboard("{Backspace}");
    expect(chips()).toEqual(["Ccy@example.org"]);
  });

  it("turns a typed or pasted address into a chip, and says why when it cannot", async () => {
    dialog({ members: [member("ana@example.com")] });
    await userEvent.click(screen.getByTestId("chats-share-add-people"));
    await userEvent.type(field(), "dee@example.net,");
    expect(chips()).toEqual(["Ddee@example.net"]);

    await userEvent.click(field());
    await userEvent.paste("Eve Stone <eve@example.net>; fay@example.net");
    expect(chips()).toEqual(["Ddee@example.net", "Eeve@example.net", "Ffay@example.net"]);

    await userEvent.type(field(), "ANA@example.com{Enter}");
    expect(screen.getByTestId("chats-share-error").textContent).toBe(
      "Already a member: ana@example.com.",
    );
    expect(field().getAttribute("aria-invalid")).toBe("true");
    await userEvent.clear(field());
    expect(screen.queryByTestId("chats-share-error")).toBeNull();

    await userEvent.type(field(), "gus{Enter}");
    expect(screen.getByTestId("chats-share-error").textContent).toBe(
      "Enter a full email address, like name@example.com.",
    );
  });

  it("adds everyone picked with the chosen access, then shows them on the list", async () => {
    const { onAdd } = dialog({ members: [member("ana@example.com")] });
    await userEvent.click(screen.getByTestId("chats-share-add-people"));
    await userEvent.type(field(), "ben{Enter}");
    await userEvent.type(field(), "new@example.net");
    await userEvent.click(screen.getByTestId("chats-share-readonly"));
    await userEvent.click(screen.getByTestId("chats-share-submit"));
    expect(onAdd.mock.calls.map(([input]) => input)).toEqual([
      { email: "ben@example.com", viewOnly: true },
      { email: "new@example.net", viewOnly: true },
    ]);
    await waitFor(() =>
      expect(screen.getByTestId("chats-share-panel").dataset.view).toBe("members"),
    );
    expect(screen.getAllByTestId("chats-share-member").map((row) => row.textContent)).toEqual([
      "Aana@example.comRemove",
      "Bben@example.comView only",
      "Nnew@example.netView only",
    ]);
  });

  it("treats someone just added as a member before the list reloads", async () => {
    dialog({ members: [member("ana@example.com")] });
    await userEvent.click(screen.getByTestId("chats-share-add-people"));
    await userEvent.type(field(), "ben{Enter}{Enter}");
    await waitFor(() =>
      expect(screen.getByTestId("chats-share-panel").dataset.view).toBe("members"),
    );
    await userEvent.click(screen.getByTestId("chats-share-add-people"));
    await userEvent.type(field(), "ben");
    expect(
      screen.getAllByTestId("chats-share-suggestion").map((option) => option.textContent),
    ).toEqual(["Bben@example.comAlready a member"]);
  });

  it("keeps whoever was not added picked when one add fails", async () => {
    const { onAdd } = dialog({ onAdd: async ({ email }) => email !== "ben@example.com" });
    await userEvent.type(field(), "ana{Enter}ben{Enter}cy{Enter}");
    expect(chips()).toEqual(["Aana@example.com", "Bben@example.com", "Ccy@example.org"]);
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(chips()).toEqual(["Bben@example.com", "Ccy@example.org"]));
    expect(onAdd.mock.calls.map(([input]) => input.email)).toEqual([
      "ana@example.com",
      "ben@example.com",
    ]);
    expect(screen.getByTestId("chats-share-panel").dataset.view).toBe("add");
    expect(document.activeElement).toBe(field());
    await userEvent.click(screen.getByTestId("chats-share-back"));
    expect(screen.getAllByTestId("chats-share-member").map((row) => row.textContent)).toEqual([
      "Aana@example.com",
    ]);
  });
});

describe("memberPicker", () => {
  it("splits pasted addresses and keeps what is not one", () => {
    expect(splitAddresses("a@x.co, b@y.co\nAna Silva <ana@z.co>; nope")).toEqual({
      emails: ["a@x.co", "b@y.co", "ana@z.co"],
      rest: "nope",
    });
    expect(splitAddresses("a@x")).toEqual({ emails: [], rest: "a@x" });
    // The share call refuses a one-letter top-level domain, so the field keeps it.
    expect(splitAddresses("a@b.c")).toEqual({ emails: [], rest: "a@b.c" });
    expect(splitAddresses("Ana <ana@x.co> Ben <ben@y.co>")).toEqual({
      emails: ["ana@x.co", "ben@y.co"],
      rest: "",
    });
    expect(splitAddresses("a@x.co Ben <ben@y.co>").emails.sort()).toEqual(["a@x.co", "ben@y.co"]);
    expect(splitAddresses('"Doe, Jane" <jane@x.co>, bob@y.co')).toEqual({
      emails: ["jane@x.co", "bob@y.co"],
      rest: "",
    });
  });
});
