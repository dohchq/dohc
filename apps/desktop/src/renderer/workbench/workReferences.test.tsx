// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkReferenceView } from "@dohc/workspace-contracts/links";
import { bridge } from "../bridge";
import {
  clearTransactionalRecordFocus,
  consumeTransactionalRecordFocus,
} from "../collections/transactionalRecordFocus";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { ChatMarkdown } from "./ChatMarkdown";
import { deferred } from "../../testing/deferred";
import { createWorkReferenceLinks, WorkReferences, useWorkReferenceView } from "./workReferences";

vi.mock("../bridge", () => ({ bridge: vi.fn() }));

afterEach(() => {
  cleanup();
  clearTransactionalRecordFocus();
});

const ref = (letter: string) => letter.repeat(43);
const handlers = (open = vi.fn()) => ({ open, failed: vi.fn() });

describe("a work link in a chat message", () => {
  function renderLinks(body: string, views: WorkReferenceView[]) {
    const links = createWorkReferenceLinks("ws", handlers(), async (references) =>
      views.filter((view) => references.includes(view.reference)),
    );
    const view = render(
      <WorkReferences.Provider value={links}>
        <ChatMarkdown body={body} candidates={[]} testId="body" onOpenPath={vi.fn()} />
      </WorkReferences.Provider>,
    );
    return { view };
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

  it("checks access and opens a record link without redirecting an existing list", async () => {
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

    await act(async () => chip.click());
    expect(open).toHaveBeenCalledWith(recordView.open, undefined, recordView.reference);
    expect(
      consumeTransactionalRecordFocus({
        workspaceId: "ws",
        datasetPath: "Expenses/dataset.json",
        tableId: "tbl-1",
        datasetId: "ds-1",
      }),
    ).toBeNull();
  });
});

it("keeps a visible file link on its original when two paths trade places during a read", async () => {
  const reference = ref("A");
  const photo = (path: string): WorkReferenceView => ({
    reference,
    kind: "file",
    label: path,
    open: { to: "file", path },
  });
  const first = photo("Sun.png");
  const second = photo("Sea.png");
  const reading = deferred<WorkReferenceView[]>();
  const retry = deferred<WorkReferenceView[]>();
  const describe = vi
    .fn()
    .mockResolvedValueOnce([first])
    .mockReturnValueOnce(reading.promise)
    .mockReturnValue(retry.promise);
  const links = createWorkReferenceLinks("home", handlers(), describe);
  function Name() {
    return <span>{useWorkReferenceView(links, reference)?.label ?? "Checking"}</span>;
  }
  links.updateFiles(() => "1");
  const { findByText, getByText } = render(<Name />);
  await findByText("Sun.png");
  act(() => links.updateFiles((path) => (path === "Sun.png" ? "2" : "1")));
  expect(getByText("Checking")).toBeTruthy();
  await waitFor(() => expect(describe).toHaveBeenCalledTimes(2));
  act(() => links.updateFiles(() => "3"));
  reading.resolve([first]);
  await waitFor(() => expect(describe).toHaveBeenCalledTimes(3));
  // A second placement now asks for the same image while the retry is still pending.
  links.want(reference);
  await Promise.resolve();
  retry.resolve([second]);
  await findByText("Sea.png");
  expect(describe).toHaveBeenCalledTimes(3);
  expect(links.view(reference)?.fileRevision).toBe("3");
  links.dispose();
});
