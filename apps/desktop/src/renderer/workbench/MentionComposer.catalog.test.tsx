// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MentionCandidate } from "@dohc/workspace-contracts/chat-mentions";
import { MentionComposer } from "./MentionComposer";
import {
  activeCatalogQuery,
  openPollChoices,
  type ComposerPollDraft,
  type PollDraft,
} from "./chatPoll";

const candidates: MentionCandidate[] = [
  {
    id: "agent:default",
    kind: "agent",
    handle: "agent",
    label: "Your agent",
    description: "your agent",
  },
  { id: "user:you", kind: "user", handle: "you", label: "You", description: "you" },
];

function Harness(props: {
  offersPoll?: boolean;
  initialValue?: string;
  initialPoll?: PollDraft | null;
  onSend?: () => void;
  onEscape?: () => void;
}) {
  const [value, setValue] = useState(props.initialValue ?? "");
  const [poll, setPoll] = useState<ComposerPollDraft | null>(
    props.initialPoll ? { choices: props.initialPoll, open: true } : null,
  );
  return (
    <>
      <MentionComposer
        testIdPrefix="chats"
        composerId="chats-composer"
        value={value}
        sending={false}
        placeholder="Write a message…"
        sendLabel="Send message"
        candidates={candidates}
        fileCandidates={[{ path: "docs/plan.md", label: "Plan" }]}
        onChange={setValue}
        onSend={props.onSend ?? (() => {})}
        {...(props.onEscape ? { onEscape: props.onEscape } : {})}
        {...(props.offersPoll === false ? {} : { poll, onPollChange: setPoll })}
      />
      <output data-testid="poll-state">{JSON.stringify(openPollChoices(poll))}</output>
    </>
  );
}

const composer = () => screen.getByTestId("chats-composer") as HTMLTextAreaElement;
const rows = () =>
  within(screen.getByTestId("chats-catalog"))
    .getAllByTestId("chats-catalog-option")
    .map((row) => row.getAttribute("data-row"));
const choices = () => screen.getAllByTestId("chats-poll-choice") as HTMLInputElement[];
const pollState = () =>
  JSON.parse(screen.getByTestId("poll-state").textContent ?? "null") as string[] | null;
const send = () => screen.getByTestId("chats-send") as HTMLButtonElement;

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("the / query", () => {
  it("starts only at the start of a word", () => {
    expect(activeCatalogQuery("/", 1)).toEqual({ start: 0, query: "" });
    expect(activeCatalogQuery("Lunch? /po", 10)).toEqual({ start: 7, query: "po" });
    expect(activeCatalogQuery("one\n/poll", 9)).toEqual({ start: 4, query: "poll" });
    expect(activeCatalogQuery("https://", 8)).toBeNull();
    expect(activeCatalogQuery("a/b", 3)).toBeNull();
    expect(activeCatalogQuery("a/", 2)).toBeNull();
    expect(activeCatalogQuery("@agent/", 7)).toBeNull();
    expect(activeCatalogQuery("@/", 2)).toBeNull();
    expect(activeCatalogQuery("/usr/bin", 8)).toBeNull();
    // The caret, not the end of the text, ends the query.
    expect(activeCatalogQuery("/po later", 3)).toEqual({ start: 0, query: "po" });
    expect(activeCatalogQuery("/po later", 9)).toBeNull();
  });
});

describe("the / catalog", () => {
  it("opens on / with Poll, Person or agent, and File or heading", async () => {
    render(<Harness />);
    await userEvent.type(composer(), "Lunch? /");
    expect(rows()).toEqual(["poll", "mention", "file"]);
    const catalog = screen.getByTestId("chats-catalog");
    expect(catalog.getAttribute("role")).toBe("listbox");
    expect(within(catalog).getByText("/poll").tagName).toBe("KBD");
    expect(within(catalog).getByText("@").tagName).toBe("KBD");
    // `[[` does not work in the composer, so File or heading shows no key.
    expect(within(catalog).queryByText("[[")).toBeNull();
    expect(composer().getAttribute("aria-activedescendant")).toBe(
      "chats-composer-mentions-catalog-poll",
    );
  });

  it("Poll removes the / word and opens a poll on the question", async () => {
    const onSend = vi.fn();
    render(<Harness onSend={onSend} />);
    await userEvent.type(composer(), "Lunch where? /po");
    await userEvent.keyboard("{Enter}");
    expect(onSend).not.toHaveBeenCalled();
    expect(composer().value).toBe("Lunch where? ");
    expect(pollState()).toEqual(["", ""]);
    expect(screen.queryByTestId("chats-catalog")).toBeNull();
    expect(document.activeElement).toBe(choices()[0]);
  });

  it("picks nothing and sends nothing on Enter while IME composing", async () => {
    const onSend = vi.fn();
    render(<Harness onSend={onSend} />);
    await userEvent.type(composer(), "/po");
    fireEvent.keyDown(composer(), { key: "Enter", isComposing: true });
    expect(composer().value).toBe("/po");
    expect(pollState()).toBeNull();
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByTestId("chats-catalog")).not.toBeNull();
  });
});

describe("the poll block", () => {
  it("adds up to twelve choices, removes one, and removes the poll", () => {
    render(
      <Harness
        initialValue="Lunch?"
        initialPoll={Array.from({ length: 11 }, (_, index) => `Dish ${index}`)}
      />,
    );
    fireEvent.click(screen.getByTestId("chats-poll-add"));
    expect(choices()).toHaveLength(12);
    expect(screen.queryByTestId("chats-poll-add")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Remove choice 1" }));
    expect(pollState()?.[0]).toBe("Dish 1");
    fireEvent.click(screen.getByRole("button", { name: "Remove poll" }));
    expect(pollState()).toBeNull();
    expect(screen.queryByTestId("chats-poll")).toBeNull();
    expect(document.activeElement).toBe(composer());
  });

  it.each([
    { name: "no question", value: "  ", poll: ["Soup", "Salad"], enabled: false },
    { name: "one choice", value: "Lunch?", poll: ["Soup", " "], enabled: false },
    { name: "two choices", value: "Lunch?", poll: ["Soup", "Salad", ""], enabled: true },
    { name: "a repeat once trimmed", value: "Lunch?", poll: ["Soup", "Soup "], enabled: false },
    {
      name: "a choice over 200 characters",
      value: "Lunch?",
      poll: ["Soup", "x".repeat(201)],
      enabled: false,
    },
    {
      name: "a choice of 200 characters",
      value: "Lunch?",
      poll: ["Soup", "x".repeat(200)],
      enabled: true,
    },
  ])("Send with $name is enabled: $enabled", ({ value, poll, enabled }) => {
    render(<Harness initialValue={value} initialPoll={poll} />);
    expect(send().disabled).toBe(!enabled);
  });
});
