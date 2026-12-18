// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppBackendJson } from "@dohc/security-contract/app-backend";
import { deferred } from "../testing/deferred";
import { pastedRecords, type CsvInvoke } from "./datasetCsv";
import type { TransactionalDatasetDescription } from "./transactionalCollectionModel";
import { DatasetCsvTransferDialog } from "./DatasetCsvTransferDialog";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const dataset: TransactionalDatasetDescription = {
  datasetId: id(1),
  name: "Fundraiser",
  revision: 2,
  revisionSha256: "a".repeat(64),
  tables: [
    {
      tableId: id(2),
      name: "Registrations",
      fields: [
        { fieldId: id(3), name: "Name", type: "text", required: true, unique: false },
        { fieldId: id(4), name: "Amount", type: "number", required: false, unique: false },
      ],
    },
  ],
  operations: [
    {
      operationId: id(5),
      name: "create",
      label: "Create registration",
      tableId: id(2),
      kind: "create",
      access: "owner",
      readOnly: false,
      fieldIds: [id(3), id(4)],
    },
    {
      operationId: id(6),
      name: "read",
      label: "Read registrations",
      tableId: id(2),
      kind: "read",
      access: "owner",
      readOnly: true,
      fieldIds: [id(3), id(4)],
    },
  ],
};
function setup(clipboard?: string) {
  const onSave = vi.fn<
      (
        file: { name: string; content: string; contentType: string },
        signal: AbortSignal,
      ) => Promise<{ path: string }>
    >(async () => ({ path: "Exports/test.csv" })),
    invoke = vi
      .fn<CsvInvoke>()
      .mockResolvedValue({ revision: 0, result: { rows: [], nextCursor: null } }),
    onDiscard = vi.fn(async () => undefined);
  render(
    <DatasetCsvTransferDialog
      workspaceId="workspace-a"
      dataset={dataset}
      tableId={id(2)}
      invoke={invoke}
      initialSource={
        clipboard
          ? {
              clipboard: true,
              name: "Clipboard",
              table: pastedRecords(clipboard, ["Name", "Amount"]),
              notice: "New records",
            }
          : undefined
      }
      onSave={onSave}
      onDiscard={onDiscard}
      onClose={vi.fn()}
      onError={vi.fn()}
    />,
  );
  return { onSave, invoke };
}
describe("DatasetCsvTransferDialog", () => {
  afterEach(cleanup);
  it("previews an import and does not submit until the owner starts it", async () => {
    const { onSave, invoke } = setup();
    fireEvent.change(screen.getByLabelText("CSV text"), {
      target: { value: "Name,Amount\nAlice,3" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Preview CSV" }));
    expect(screen.getByText("1 row")).toBeTruthy();
    expect(invoke).not.toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Save retry report and import" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledOnce());
    expect(onSave).toHaveBeenCalledOnce();
  });
  it("stops an import after the row in flight, keeps its real result, and can resume", async () => {
    const second = deferred<{ result: AppBackendJson; revision: number }>();
    const invoke = vi
      .fn<CsvInvoke>()
      .mockResolvedValueOnce({ revision: 1, result: {} })
      .mockImplementationOnce(() => second.promise)
      .mockResolvedValue({ revision: 2, result: {} });
    const onImported = vi.fn();
    render(
      <DatasetCsvTransferDialog
        workspaceId="workspace-a"
        dataset={dataset}
        tableId={id(2)}
        invoke={invoke}
        onSave={async () => undefined}
        onDiscard={async () => undefined}
        onClose={vi.fn()}
        onImported={onImported}
        onError={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText("CSV text"), {
      target: { value: "Name,Amount\nAlice,3\nBob,4\nCara,5" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Preview CSV" }));
    fireEvent.click(screen.getByRole("button", { name: "Save retry report and import" }));
    await screen.findByText("1 saved, 2 not sent");
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect((screen.getByRole("button", { name: "Stopping…" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    await act(async () => second.resolve({ revision: 2, result: {} }));
    await screen.findByText("2 saved, 1 not sent");
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke.mock.calls[1]![1].aborted).toBe(false);
    expect(onImported).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "Close" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Resume import" }));
    await screen.findByText("3 saved");
  });
});
