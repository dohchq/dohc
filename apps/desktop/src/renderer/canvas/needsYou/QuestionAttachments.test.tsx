// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ChatAttachmentRecord, ChatMessageRecord } from "../../../ipc/bridgeContract";
import { ChatMarkdown } from "../../workbench/ChatMarkdown";
import { WorkspaceSessionProvider } from "../../workspace/workspaceSession";
import { CompareOnCanvas, QuestionAttachments } from "./QuestionAttachments";

afterEach(cleanup);

function attachment(attachmentId: string, pathHint?: string): ChatAttachmentRecord {
  return {
    attachmentId,
    messageId: "question",
    threadId: "thread",
    targetKind: "file",
    pathHint,
    createdAtMs: 1,
  };
}

const question: ChatMessageRecord = {
  id: "question",
  threadId: "thread",
  authorKind: "agent",
  authorDisplayName: "Nova",
  presentation: { group: "fixture", hue: null, self: false },
  body: "Which layout works better?",
  createdAtMs: 1,
  attachments: [attachment("one", "Ideas/Full bleed.png"), attachment("two", "Ideas/Grid.jpg")],
};

function card(message = question, shown = "home", open = vi.fn()) {
  return (
    <WorkspaceSessionProvider workspaceId={shown}>
      <ChatMarkdown
        body={message.body}
        attachments={message.attachments}
        candidates={[]}
        onOpenPath={open}
      />
      <QuestionAttachments message={message} workspaceId="home" onOpenPath={open} />
    </WorkspaceSessionProvider>
  );
}

it("shows the two attached images by name and lets the reader compare them without leaving the question", async () => {
  const open = vi.fn();
  render(card(question, "home", open));
  expect(screen.queryAllByRole("img").map((image) => image.getAttribute("src"))).toEqual([
    "dohc-file://home/Ideas/Full%20bleed.png",
    "dohc-file://home/Ideas/Grid.jpg",
  ]);
  const first = screen.getByRole("button", { name: "Preview Full bleed.png" });
  expect(first.textContent).toContain("Full bleed.png");
  expect(screen.getByText("Grid.jpg")).toBeTruthy();
  fireEvent.click(first);
  const dialog = screen.getByRole("dialog");
  expect(document.activeElement).toBe(dialog);
  fireEvent.keyDown(dialog, { key: "ArrowRight" });
  expect(within(dialog).getByRole("img").getAttribute("src")).toBe(
    "dohc-file://home/Ideas/Grid.jpg",
  );
  fireEvent.keyDown(dialog, { key: "ArrowLeft" });
  expect(within(dialog).getByText("Ideas/Full bleed.png")).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "Next image" }));
  expect(within(dialog).getByText("Ideas/Grid.jpg")).toBeTruthy();
  fireEvent.keyDown(within(dialog).getByRole("radio", { name: "Checker" }), { key: "ArrowRight" });
  expect(within(dialog).getByRole("radio", { name: "Paper", checked: true })).toBeTruthy();
  expect(within(dialog).getByText("Ideas/Grid.jpg")).toBeTruthy();
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(first));
  fireEvent.click(first);
  fireEvent.click(screen.getByRole("button", { name: "Back to question" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(open).not.toHaveBeenCalled();
});

it("shows A before B even when the attachment IDs are reversed and keeps object IDs through preview retries", () => {
  render(
    card({
      ...question,
      attachments: [
        { ...attachment("01", "First/B.png"), objectId: "object-b" },
        { ...attachment("99", "Last/A.png"), objectId: "object&a" },
      ],
    }),
  );
  const first = "dohc-file://home/Last/A.png?objectId=object%26a";
  const second = "dohc-file://home/First/B.png?objectId=object-b";
  expect(screen.getAllByRole("img").map((img) => img.getAttribute("src"))).toEqual([first, second]);
  fireEvent.click(screen.getByRole("button", { name: "Preview A.png" }));
  const preview = within(screen.getByRole("dialog"));
  expect(preview.getByRole("img").getAttribute("src")).toBe(first);
  fireEvent.error(preview.getByRole("img"));
  fireEvent.click(preview.getByRole("button", { name: "Try again" }));
  expect(preview.getByRole("img").getAttribute("src")).toBe(first + "&r=1");
  fireEvent.click(preview.getByRole("button", { name: "Next image" }));
  expect(preview.getByRole("img").getAttribute("src")).toBe(second);
});

it("sorts numbers naturally before collapsing and preserves the input order for tied basenames", () => {
  render(
    card({
      ...question,
      attachments: [
        attachment("one", "Page 10.png"),
        attachment("two", "Z/Page 2.png"),
        attachment("three", "A/Page 2.png"),
      ],
    }),
  );
  expect(screen.getAllByRole("img").map((img) => img.getAttribute("src"))).toEqual([
    "dohc-file://home/Z/Page%202.png",
    "dohc-file://home/A/Page%202.png",
  ]);
});

it("starts with one pair, distinguishes identical names and opens other images on demand", () => {
  render(
    card({
      ...question,
      attachments: [
        attachment("one", "First/Page.png"),
        attachment("two", "Second/Page.png"),
        attachment("three", "Third/Page.png"),
      ],
    }),
  );
  expect(screen.getAllByRole("img")).toHaveLength(2);
  expect(screen.getByRole("button", { name: "Preview First/Page.png" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Show all 3 images" }));
  fireEvent.click(screen.getByRole("button", { name: "Preview Third/Page.png" }));
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByText("Third/Page.png")).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "Zoom in" }));
  expect(within(dialog).getByText("150%")).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "Next image" }));
  expect(within(dialog).getByText("First/Page.png")).toBeTruthy();
  expect(within(dialog).getByText("Fit")).toBeTruthy();
});

it("leaves inline files to ChatMarkdown, including trimmed targets, but keeps independent and code-only attachments", () => {
  const open = vi.fn();
  render(
    card(
      {
        ...question,
        body: "See @[ Grid.jpg ] and @[Notes.md]. Example: `@[Cover.png]`",
        attachments: [
          { ...attachment("one", "Grid.jpg"), objectId: "grid" },
          attachment("two", "Notes.md"),
          attachment("three", "Cover.png"),
          attachment("four", "Cover.png"),
          attachment("five", "Other/Grid.jpg"),
          attachment("six", "Files/Brief.pdf"),
        ],
      },
      "home",
      open,
    ),
  );
  expect(screen.getAllByRole("img").map((image) => image.getAttribute("src"))).toEqual([
    "dohc-file://home/Grid.jpg?objectId=grid",
    "dohc-file://home/Cover.png",
    "dohc-file://home/Other/Grid.jpg",
  ]);
  expect(screen.getAllByRole("button", { name: /Notes/ })).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: /Brief.pdf/ }));
  expect(open).toHaveBeenCalledWith("Files/Brief.pdf");
});

it("keeps an inline image bound to the attached object on open and after failure", () => {
  const open = vi.fn();
  render(
    card(
      {
        ...question,
        body: "See @[Grid.jpg]",
        attachments: [{ ...attachment("one", "Grid.jpg"), objectId: "grid" }],
      },
      "home",
      open,
    ),
  );
  const thumbnail = screen.getByRole("img");
  fireEvent.click(screen.getByRole("button", { name: "Open Grid.jpg" }));
  expect(open).not.toHaveBeenCalled();
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByRole("img").getAttribute("src")).toBe(
    "dohc-file://home/Grid.jpg?objectId=grid",
  );
  fireEvent.keyDown(dialog, { key: "Escape" });
  fireEvent.error(thumbnail);
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.getByText("Grid.jpg")).toBeTruthy();
});

it("does not invent targets for unavailable files or preview attachments from another question", () => {
  render(
    card({
      ...question,
      attachments: [
        attachment("hidden"),
        attachment("escape", "../elsewhere.png"),
        attachment("remote", "https://example.org/banner.jpg"),
        { ...attachment("different", "Other.png"), messageId: "reply" },
        { ...attachment("other", "Private.png"), threadId: "elsewhere" },
      ],
    }),
  );
  expect(screen.queryByRole("img")).toBeNull();
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.getAllByText("Attachment").length).toBeGreaterThan(0);
});

it("keeps the name on load failure and retires the preview on a workspace switch or deletion", () => {
  const view = render(card());
  fireEvent.error(screen.getAllByRole("img")[0]!);
  expect(screen.getByText("Preview unavailable")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Preview Full bleed.png" }).textContent).toContain(
    "Full bleed.png",
  );
  fireEvent.click(screen.getByRole("button", { name: "Preview Grid.jpg" }));
  expect(screen.getByRole("dialog")).toBeTruthy();
  view.rerender(card(question, "elsewhere"));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByRole("img")).toBeNull();
  view.rerender(card());
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryAllByRole("img")).toHaveLength(2);
  view.rerender(card({ ...question, deletedAtMs: 2, body: "" }));
  expect(screen.queryByRole("img")).toBeNull();
});

it("lets the reader pair two pictures once and revisit the saved comparison", () => {
  const compare = vi.fn();
  const poll = {
    threadId: question.threadId,
    messageId: question.id,
    atMs: 1,
    state: "open" as const,
    options: ["Tiles", "Poster"],
  };
  const tracked = {
    ...question,
    attachments: question.attachments!.map((file) => ({ ...file, objectId: file.attachmentId })),
  };
  const view = render(<CompareOnCanvas message={tracked} poll={poll} compare={compare} />);
  const button = () => screen.getByRole("button", { name: "Compare on canvas" });
  fireEvent.click(screen.getByRole("button", { name: "Pair pictures on canvas" }));
  expect(compare).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Grid.jpg" }));
  const binding = {
    threadId: "thread",
    messageId: "question",
    images: [
      { option: "Tiles", attachmentId: "two" },
      { option: "Poster", attachmentId: "one" },
    ],
  };
  expect(compare).toHaveBeenCalledWith(binding);
  view.rerender(
    <CompareOnCanvas
      message={question}
      poll={{ ...poll, state: "resolved" }}
      compare={compare}
      placed={binding}
    />,
  );
  fireEvent.click(button());
  expect(compare).toHaveBeenCalledTimes(2);
});
