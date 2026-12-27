// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CurrentTabReferenceContext,
  MentionComposer,
  type FileMentionCandidate,
} from "./MentionComposer";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { createWorkReferenceLinks, WorkReferences } from "./workReferences";
import type { MentionCandidate } from "@dohc/workspace-contracts/chat-mentions";
import type { WorkspaceHeadingRecord } from "../../ipc/bridgeContract";
import { useState } from "react";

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
  initial?: string;
  fileCandidates?: FileMentionCandidate[];
  onSend?: () => void;
  onRosterPick?: (pick: import("../offers/agentAddressed").AgentRosterPick | null) => void;
  loadFileHeadings?: (path: string) => Promise<readonly WorkspaceHeadingRecord[]>;
}) {
  const [value, setValue] = useState(props.initial ?? "");
  return (
    <MentionComposer
      testIdPrefix="chats"
      composerId="chats-composer"
      value={value}
      sending={false}
      placeholder="Write a message…"
      sendLabel="Send message"
      candidates={candidates}
      fileCandidates={props.fileCandidates ?? [{ path: "docs/plan.md", label: "Plan" }]}
      {...(props.loadFileHeadings ? { loadFileHeadings: props.loadFileHeadings } : {})}
      onRosterPick={props.onRosterPick}
      onChange={setValue}
      onSend={props.onSend ?? (() => {})}
    />
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it("offers a different record, but never offers the same draft link twice", async () => {
  const reference = "a".repeat(43);
  const table = { datasetPath: "Trip/dataset.json", tableId: "stays" };
  const links = createWorkReferenceLinks("ws", { open: vi.fn(), failed: vi.fn() }, async () => [
    {
      reference,
      kind: "data",
      label: "Trip",
      open: { to: "data", ...table, datasetId: "trip", recordId: "7" },
    },
  ]);
  const name = "Reference Record in Trip";
  const draft = (recordId: string | number) => (
    <WorkReferences.Provider value={links}>
      <CurrentTabReferenceContext.Provider
        value={{
          label: "Record in Trip",
          scope: JSON.stringify(recordId),
          target: { kind: "data", ...table, expectedDatasetId: "trip", recordId },
          make: async () => reference,
          failed: vi.fn(),
        }}
      >
        <Harness />
      </CurrentTabReferenceContext.Provider>
    </WorkReferences.Provider>
  );
  const view = render(draft("7"));
  await userEvent.click(screen.getByRole("button", { name }));
  await screen.findByRole("button", { name: "Open Record in Trip" });
  expect(screen.queryByRole("button", { name })).toBeNull();
  view.rerender(draft(7));
  expect(screen.getByRole("button", { name })).toBeTruthy();
  view.rerender(draft("7"));
  expect(screen.queryByRole("button", { name })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Remove link" }));
  expect(screen.getByRole("button", { name })).toBeTruthy();
});

describe("MentionComposer autocomplete", () => {
  it("stops after the first six label or path matches in candidate order", async () => {
    const files = [
      { path: "other.md", label: "Other" },
      { path: "NOTES/one.md", label: "One" },
      ...[5, 4, 3, 2, 1].map((n) => ({ path: `${n}.md`, label: `Notes ${n}` })),
      {
        path: "last.md",
        get label(): string {
          throw new Error("Read past the sixth match");
        },
      },
    ];
    render(<Harness fileCandidates={files} />);
    await userEvent.type(screen.getByTestId("chats-composer"), "@notes");
    expect(
      screen.getAllByTestId("chats-file-mention-option").map((row) => row.dataset.path),
    ).toEqual(["NOTES/one.md", "5.md", "4.md", "3.md", "2.md", "1.md"]);
  });

  it("uses the first matching attachment path when the candidate list changes", () => {
    const local = { path: "pic.png", label: "Pic" };
    const alias = { ...local, readPath: "shared/pic.png" };
    const composer = (files: FileMentionCandidate[]) => (
      <WorkspaceSessionProvider workspaceId="ws">
        <Harness initial="@[pic.png]" fileCandidates={files} />
      </WorkspaceSessionProvider>
    );
    const src = () => screen.getByAltText("pic.png").getAttribute("src");
    const view = render(composer([local]));
    expect(src()).toBe("dohc-file://ws/pic.png");
    view.rerender(composer([alias, local]));
    expect(src()).toBe("dohc-file://ws/shared/pic.png");
    view.rerender(composer([local, alias]));
    expect(src()).toBe("dohc-file://ws/pic.png");
  });

  it("keeps the chosen agent when a slash command opens the file list before it", async () => {
    const user = userEvent.setup();
    const onRosterPick = vi.fn();
    render(<Harness onRosterPick={onRosterPick} />);
    const composer = screen.getByTestId("chats-composer") as HTMLTextAreaElement;
    await user.type(composer, " @ag");
    await user.click(await screen.findByTestId("chats-mention-option"));
    await user.keyboard("{Home}/file{Enter}");
    await screen.findByTestId("chats-file-mention-option");
    expect(composer.value).toBe("@ @agent ");
    expect(onRosterPick).toHaveBeenLastCalledWith({ candidate: candidates[0], from: 2, to: 8 });
  });

  it("can link a file immediately before a selected agent", async () => {
    const user = userEvent.setup();
    const onRosterPick = vi.fn();
    render(<Harness onRosterPick={onRosterPick} />);
    const input = screen.getByTestId<HTMLTextAreaElement>("chats-composer");
    await user.type(input, "@ag{Enter}{Home}");
    expect(input.value).toBe("@agent ");
    await user.click(screen.getByTestId("chats-add"));
    await user.click(await screen.findByTestId("chats-attach-page"));
    expect(input.value).toBe("@ @agent ");
    expect(input.selectionStart).toBe(1);
    await user.click(await screen.findByTestId("chats-file-mention-option"));
    await user.click(await screen.findByTestId("chats-file-mention-whole"));
    expect(input.value).toBe("@[docs/plan.md] @agent ");
    const from = input.value.indexOf("@agent");
    expect(onRosterPick).toHaveBeenLastCalledWith({ candidate: candidates[0], from, to: from + 6 });
  });

  it("keeps the chosen agent when a file is inserted before it", async () => {
    const user = userEvent.setup();
    const onRosterPick = vi.fn();
    render(<Harness onRosterPick={onRosterPick} />);
    const composer = screen.getByTestId("chats-composer") as HTMLTextAreaElement;
    await user.type(composer, " @ag");
    await user.click(await screen.findByTestId("chats-mention-option"));
    expect(onRosterPick).toHaveBeenLastCalledWith(expect.objectContaining({ from: 1, to: 7 }));
    await user.keyboard("{Home}@plan");
    await user.click(await screen.findByTestId("chats-file-mention-option"));
    await user.click(await screen.findByTestId("chats-file-mention-whole"));
    const from = composer.value.indexOf("@agent");
    expect(composer.value.indexOf("@[docs/plan.md]")).toBe(0);
    expect(from).toBeGreaterThan(0);
    expect(onRosterPick).toHaveBeenLastCalledWith({ candidate: candidates[0], from, to: from + 6 });
  });

  it("does not accept a candidate or send on Enter while IME composing (menu open)", async () => {
    const onSend = vi.fn();
    render(<Harness onSend={onSend} />);
    const composer = screen.getByTestId("chats-composer") as HTMLTextAreaElement;
    await userEvent.type(composer, "hey @ag");
    await screen.findByTestId("chats-mention-menu");
    // Enter fired mid-composition (isComposing) must be a no-op: the composed
    // characters are being confirmed, not a mention accept or a send.
    fireEvent.keyDown(composer, { key: "Enter", isComposing: true });
    expect(composer.value).toBe("hey @ag");
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.queryByTestId("chats-mention-menu")).not.toBeNull();
  });

  it("links a joined Group's file by the Group's path and reads headings from this workspace's copy", async () => {
    const load = vi.fn(() =>
      Promise.resolve([{ text: "Scope", anchor: "scope", line: 3, level: 2, occurrence: 0 }]),
    );
    render(
      <Harness
        fileCandidates={[
          { path: "team/plan.md", label: "Plan", readPath: "shared-with-me/ana/team/plan.md" },
        ]}
        loadFileHeadings={load}
      />,
    );
    const composer = screen.getByTestId("chats-composer") as HTMLTextAreaElement;
    await userEvent.type(composer, "@plan");
    await userEvent.click(await screen.findByTestId("chats-file-mention-option"));
    await userEvent.click(await screen.findByTestId("chats-file-mention-heading"));
    expect(load.mock.calls).toEqual([["shared-with-me/ana/team/plan.md"]]);
    expect(composer.value).toContain("@[team/plan.md#scope]");
    expect(composer.value).not.toContain("shared-with-me");
  });
});
