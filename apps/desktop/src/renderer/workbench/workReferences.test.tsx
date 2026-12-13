// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkReferenceView } from "@dohc/workspace-contracts/links";
import { peekVersionMismatchError } from "../../ipc/errorWords";
import { bridge } from "../bridge";
import {
  clearTransactionalRecordFocus,
  consumeTransactionalRecordFocus,
} from "../collections/transactionalRecordFocus";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { ChatMarkdown } from "./ChatMarkdown";
import { createWorkReferenceLinks, WorkReferences } from "./workReferences";

vi.mock("../bridge", () => ({ bridge: vi.fn() }));

afterEach(() => {
  cleanup();
  clearTransactionalRecordFocus();
  vi.useRealTimers();
});

const ref = (letter: string) => letter.repeat(43);
const chat = (reference: string): WorkReferenceView => ({
  reference,
  kind: "chat",
  label: "Trip",
  open: { to: "chat-channel", channel: "c-1" },
});
const handlers = (open = vi.fn(), failed = vi.fn()) => ({ open, failed });

describe("the work link store", () => {
  it("drops an answer and an open after the workspace changes", async () => {
    let answer!: (views: WorkReferenceView[]) => void;
    const open = vi.fn();
    const links = createWorkReferenceLinks(
      "ws",
      handlers(open),
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    links.want(ref("A"));
    await vi.waitFor(() => expect(answer).toBeDefined());
    links.dispose();
    answer([chat(ref("A"))]);
    await Promise.resolve();
    expect(links.view(ref("A"))).toBeUndefined();
    await links.open(ref("A"));
    expect(open).not.toHaveBeenCalled();
  });

  it("opens only the newest click when an older one is answered last", async () => {
    const answers = new Map<string, (views: WorkReferenceView[]) => void>();
    const open = vi.fn();
    const links = createWorkReferenceLinks(
      "ws",
      handlers(open),
      ([reference]) => new Promise((resolve) => answers.set(reference!, resolve)),
    );
    const first = links.open(ref("A"));
    const second = links.open(ref("B"), "tab");
    answers.get(ref("B"))!([{ ...chat(ref("B")), open: { to: "chat-channel", channel: "c-2" } }]);
    await second;
    answers.get(ref("A"))!([chat(ref("A"))]);
    await first;
    expect(open.mock.calls).toEqual([[{ to: "chat-channel", channel: "c-2" }, "tab"]]);
  });

  it("says when a click cannot be read, and Try again opens it", async () => {
    const error = new Error("engine stopped");
    const describe = vi
      .fn()
      .mockRejectedValueOnce(error)
      .mockImplementation(async (references: string[]) => references.map(chat));
    const open = vi.fn();
    const failed = vi.fn();
    const links = createWorkReferenceLinks("ws", handlers(open, failed), describe);
    await links.open(ref("A"), "tab");
    expect(open).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledWith(error, expect.any(Function));
    failed.mock.calls[0]![1]();
    await vi.waitFor(() =>
      expect(open).toHaveBeenCalledWith({ to: "chat-channel", channel: "c-1" }, "tab"),
    );
  });
});

describe("a work link in a chat message", () => {
  function renderLinks(body: string, views: WorkReferenceView[]) {
    const open = vi.fn();
    const links = createWorkReferenceLinks("ws", handlers(open), async (references) =>
      views.filter((view) => references.includes(view.reference)),
    );
    const view = render(
      <WorkReferences.Provider value={links}>
        <ChatMarkdown body={body} candidates={[]} testId="body" onOpenPath={vi.fn()} />
      </WorkReferences.Provider>,
    );
    return { view, open };
  }

  it("shows work this workspace cannot see as unavailable, with nothing to open", async () => {
    const { view } = renderLinks(`@[work:${ref("A")}]`, [
      { reference: ref("A"), kind: null, label: "", open: null },
    ]);
    await waitFor(() =>
      expect(view.getByTestId("body-work-link").textContent).toContain("Unavailable"),
    );
    expect(view.getByTestId("body-work-link").dataset.missing).toBe("true");
    expect(view.queryByRole("button")).toBeNull();
  });

  it("peeks transactional Collection and record WorkRefs, enforces permissions, and arms focus only when open succeeds", async () => {
    const dataset = vi.fn(async (payload: { action: string; input?: unknown }) => {
      if (payload.action === "describe") {
        return {
          kind: "description",
          dataset: {
            datasetId: "ds-1",
            name: "Expenses",
            revision: 3,
            revisionSha256: "a".repeat(64),
            archived: false,
            tables: [
              {
                tableId: "tbl-1",
                name: "Receipts",
                primaryKeyFieldId: "f-id",
                fields: [
                  { fieldId: "f-id", name: "ID", type: "number", required: true },
                  { fieldId: "f-title", name: "Merchant", type: "text", required: true },
                  { fieldId: "f-amount", name: "Amount", type: "number", required: false },
                  { fieldId: "f-secret", name: "Internal", type: "text", required: false },
                ],
              },
            ],
            operations: [
              {
                operationId: "op-read",
                name: "list",
                label: "List",
                tableId: "tbl-1",
                kind: "read",
                readOnly: true,
                fieldIds: ["f-id", "f-title", "f-amount"],
              },
            ],
          },
        };
      }
      return {
        kind: "invoked",
        result: {
          rows: [
            {
              id: 42,
              version: 1,
              values: {
                "f-id": 42,
                "f-title": "Kyoto Rail",
                "f-amount": 180,
                "f-secret": "HIDDEN_SECRET",
              },
            },
          ],
          nextCursor: null,
        },
      };
    });
    vi.mocked(bridge).mockReturnValue({
      dataset,
    } as unknown as ReturnType<typeof bridge>);

    const recordView: WorkReferenceView = {
      reference: ref("T"),
      kind: "data",
      label: "Expenses",
      open: {
        to: "data",
        datasetPath: "Expenses/dataset.json",
        tableId: "tbl-1",
        datasetId: "ds-1",
        recordId: 42,
      },
    };
    const open = vi.fn(() => true);
    const links = createWorkReferenceLinks("ws", handlers(open), async () => [recordView]);
    const view = render(
      <WorkspaceSessionProvider workspaceId="ws">
        <WorkReferences.Provider value={links}>
          <ChatMarkdown
            body={`Receipt @[work:${ref("T")}]`}
            candidates={[]}
            testId="body"
            onOpenPath={vi.fn()}
          />
        </WorkReferences.Provider>
      </WorkspaceSessionProvider>,
    );
    const chip = await waitFor(() => view.getByRole("button", { name: "Open Record in Expenses" }));
    fireEvent.focus(chip);
    const card = await waitFor(() => view.getByTestId("work-ref-peek-card"));
    await waitFor(() => expect(card.textContent).toContain("Kyoto Rail"));
    expect(card.textContent).toContain("Receipts");
    expect(card.textContent).toContain("180");
    expect(card.textContent).not.toContain("HIDDEN_SECRET");
    expect(dataset).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "describe",
        datasetPath: "Expenses/dataset.json",
        expectedDatasetId: "ds-1",
      }),
    );

    // Click arms transactionalRecordFocus when open succeeds.
    await act(async () => chip.click());
    expect(open).toHaveBeenCalledWith(recordView.open);
    expect(
      consumeTransactionalRecordFocus({
        workspaceId: "ws",
        datasetPath: "Expenses/dataset.json",
        tableId: "tbl-1",
        datasetId: "ds-1",
      }),
    ).toMatchObject({ lookup: { kind: "key", recordKey: "42" } });

    // When open returns false (e.g. MAX_OPEN_TABS), focus is NOT armed.
    open.mockReturnValueOnce(false);
    await act(async () => chip.click());
    expect(
      consumeTransactionalRecordFocus({
        workspaceId: "ws",
        datasetPath: "Expenses/dataset.json",
        tableId: "tbl-1",
        datasetId: "ds-1",
      }),
    ).toBeNull();
  });

  it("shows Try again for transient WorkRef peek failures and Unavailable for version mismatch or refusal", async () => {
    const readWorkspaceText = vi
      .fn()
      .mockRejectedValueOnce(new Error("The workspace engine is not running."))
      .mockResolvedValueOnce({ text: "# Recovered\n\nFresh text.", truncated: false })
      .mockRejectedValueOnce(peekVersionMismatchError());
    vi.mocked(bridge).mockReturnValue({
      readWorkspaceText,
    } as unknown as ReturnType<typeof bridge>);

    const pageView: WorkReferenceView = {
      reference: ref("E"),
      kind: "file",
      label: "notes.md",
      open: { to: "file", path: "notes.md" },
      versionId: "ver-1",
    };
    const links = createWorkReferenceLinks("ws", handlers(), async () => [pageView]);
    const view = render(
      <WorkspaceSessionProvider workspaceId="ws">
        <WorkReferences.Provider value={links}>
          <ChatMarkdown
            body={`Read @[work:${ref("E")}]`}
            candidates={[]}
            testId="body"
            onOpenPath={vi.fn()}
          />
        </WorkReferences.Provider>
      </WorkspaceSessionProvider>,
    );
    const chip = await waitFor(() => view.getByRole("button", { name: "Open notes.md" }));
    fireEvent.focus(chip);
    const card = await waitFor(() => view.getByTestId("work-ref-peek-card"));
    await waitFor(() => expect(view.getByTestId("peek-read-error")).toBeTruthy());
    expect(card.getAttribute("role")).toBe("region");

    const retry = view.getByRole("button", { name: "Try again", hidden: true });
    retry.focus();
    fireEvent.click(retry);
    await waitFor(() => expect(card.textContent).toContain("Fresh text."));
    expect(card.getAttribute("role")).toBe("tooltip");
    expect(document.activeElement).toBe(chip);

    // Version mismatch collapses cleanly to Unavailable with no Try again button.
    fireEvent.blur(chip);
    fireEvent.focus(chip);
    const mismatchCard = await waitFor(() => view.getByTestId("work-ref-peek-card"));
    await waitFor(() => expect(mismatchCard.textContent).toContain("Unavailable"));
    expect(view.queryByRole("button", { name: "Try again", hidden: true })).toBeNull();
  });
});
