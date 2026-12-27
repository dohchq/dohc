// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessageRecord } from "../../ipc/bridgeContract";
import { continuesRun, MentionText, MessageReactions } from "./chatMessages";

afterEach(cleanup);

function openPicker() {
  const view = render(
    <MessageReactions
      messageId="m"
      testIdPrefix="chat"
      records={[]}
      controls={{ reactions: [], viewerAuthorId: "me", onToggle: vi.fn() }}
    />,
  );
  const trigger = view.getByRole("button", { name: "Add reaction" });
  vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 10, 20, 20));
  fireEvent.click(trigger);
  return { view, trigger, input: view.getByLabelText("Search emoji or paste any emoji") };
}

it("keeps focus on the first new choice when More emoji disappears", async () => {
  const user = userEvent.setup();
  const { view, trigger, input } = openPicker();
  fireEvent.change(input, { target: { value: "face" } });
  const more = await view.findByText("More emoji");
  const previous = view.getAllByTestId("chat-reaction-choice").length;
  await user.click(more);
  expect(view.queryByText("More emoji")).toBeNull();
  const focused = document.activeElement;
  const firstNew = view.getAllByTestId("chat-reaction-choice")[previous];
  await user.keyboard("{Escape}");
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(trigger);
  expect(focused).toBe(firstNew);
});

it("lets Escape cancel composition before dismissing the reaction picker", () => {
  const { trigger, input } = openPicker();
  fireEvent.keyDown(input, { key: "Escape", isComposing: true });
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  fireEvent.keyDown(input, { key: "Escape" });
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(trigger);
  fireEvent.click(trigger);
  trigger.focus();
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  fireEvent.keyDown(trigger, { key: "Escape" });
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
});

it("keeps work, people and file headings in source order in plain chat text", () => {
  const open = vi.fn();
  const view = render(
    <MentionText
      body={`See @[work:${"A".repeat(43)}] with @sam in @[docs/plan.md#route] today`}
      candidates={[{ id: "sam", kind: "user", handle: "sam", label: "Sam" }]}
      testId="body"
      onOpenPath={open}
    />,
  );
  expect(view.getAllByTestId(/^body-/).map((node) => node.dataset.testid)).toEqual([
    "body-work-link",
    "body-mention",
    "body-file-mention",
  ]);
  expect(view.container.textContent).toContain(" with @sam in ");
  expect(view.container.textContent).toMatch(/#route today$/);
  fireEvent.click(view.getByTestId("body-file-mention"));
  expect(open).toHaveBeenCalledWith("docs/plan.md", "route");
});

describe("continuesRun", () => {
  const relayPerson = { group: "", hue: null, self: false };
  const record = (id: string, authorUserId: string, createdAtMs: number): ChatMessageRecord => ({
    id,
    threadId: "dm",
    presentation: relayPerson,
    authorKind: "human",
    authorDisplayName: authorUserId,
    authorUserId,
    body: id,
    createdAtMs,
  });

  it("joins one account's messages, never two accounts' that share a presentation group", () => {
    const at = new Date(2026, 10, 15, 9).getTime();
    expect(continuesRun(record("a", "ana", at), record("b", "ana", at + 1_000))).toBe(true);
    expect(continuesRun(record("a", "ana", at), record("b", "sam", at + 1_000))).toBe(false);
  });
});
