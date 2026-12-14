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
  it("lets the owner decide whether the first row is a heading before importing", async () => {
    const { invoke, onSave } = setup("Amount\tName\n0\tZoë");
    const headers = screen.getByRole("checkbox", { name: /first row contains/ });
    expect(screen.getByText(/^2 rows/)).toBeTruthy();
    fireEvent.click(headers);
    expect(screen.getByText("1 row")).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: "Amount" })).toBeTruthy();
    expect(screen.getByRole("cell", { name: "0" })).toBeTruthy();
    expect(screen.getByRole("cell", { name: "Zoë" })).toBeTruthy();
    fireEvent.click(headers);
    expect(screen.getByText(/^2 rows/)).toBeTruthy();
    fireEvent.click(headers);
    expect(onSave).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Add 1 record" }));
    await screen.findByText("1 saved");
    expect(invoke.mock.calls.map(([request]) => request.input)).toEqual([
      { values: { [id(3)]: "Zoë", [id(4)]: 0 } },
    ]);
  });
  it("stops before saving mixed revisions and starts the next export from scratch", async () => {
    const { onSave, invoke } = setup();
    const page = (revision: number, last: boolean) => ({
      revision,
      result: {
        rows: [
          {
            id: last ? "b" : "a",
            version: 1,
            values: {
              [id(3)]: last ? "Bob" : "Ada",
              [id(4)]: (last ? revision : 1 - revision) * 100,
            },
          },
        ],
        nextCursor: last ? null : { id: "a", value: "a" },
      },
    });
    for (const [first, last] of [
      [0, 0],
      [0, 1],
      [1, 1],
    ] as const)
      invoke.mockResolvedValueOnce(page(first, false)).mockResolvedValueOnce(page(last, true));
    const start = () => fireEvent.click(screen.getAllByRole("button", { name: "Export CSV" })[1]!);
    fireEvent.click(screen.getByRole("button", { name: "Export CSV", pressed: false }));
    start();
    await screen.findByText("Exported 2 rows");
    expect(onSave.mock.calls[0]![0].content).toBe("Name,Amount\r\nAda,100\r\nBob,0\r\n");
    start();
    expect((await screen.findByRole("alert")).textContent).toContain("changed during export");
    expect(screen.queryByText("Exported 2 rows")).toBeNull();
    expect(screen.queryByText(/Exports\/test.csv/)).toBeNull();
    expect(onSave).toHaveBeenCalledOnce();
    start();
    await screen.findByText("Exported 2 rows");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(onSave.mock.calls[1]![0].content).toBe("Name,Amount\r\nAda,0\r\nBob,100\r\n");
  });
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
  it("previews an empty cell as Empty, not null", () => {
    setup();
    fireEvent.change(screen.getByLabelText("CSV text"), {
      target: { value: "Name,Amount\nÉmile 😀," },
    });
    fireEvent.click(screen.getByRole("button", { name: "Preview CSV" }));
    expect(screen.getByRole("cell", { name: "Émile 😀" })).toBeTruthy();
    expect(screen.getByRole("cell", { name: "Empty" })).toBeTruthy();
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
