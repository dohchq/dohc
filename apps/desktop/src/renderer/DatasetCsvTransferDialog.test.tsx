// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DatasetRowOutcome } from "@dohc/cli/dataset";
import { deferred } from "../testing/deferred";
import { pastedRecords, type CsvInvoke, type CsvInvokeMany } from "./datasetCsv";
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
const saved = (count: number): DatasetRowOutcome[] =>
  Array.from({ length: count }, () => ({
    kind: "saved",
    result: {},
    revision: 1,
    replayed: false,
  }));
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
    invokeMany = vi.fn<CsvInvokeMany>(async ({ rows }) => saved(rows.length)),
    onDiscard = vi.fn(async () => undefined),
    onError = vi.fn();
  render(
    <DatasetCsvTransferDialog
      workspaceId="workspace-a"
      dataset={dataset}
      tableId={id(2)}
      invoke={invoke}
      invokeMany={invokeMany}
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
      onError={onError}
    />,
  );
  return { onSave, invokeMany, onError };
}
describe("DatasetCsvTransferDialog", () => {
  afterEach(cleanup);
  it("previews an import and does not submit until the owner starts it", async () => {
    const { onSave, invokeMany } = setup();
    fireEvent.change(screen.getByLabelText("CSV text"), {
      target: { value: "Name,Amount\nAlice,3" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Preview CSV" }));
    expect(screen.getByText("1 row")).toBeTruthy();
    expect(invokeMany).not.toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Save retry report and import" }));
    await waitFor(() => expect(invokeMany).toHaveBeenCalledOnce());
    expect(onSave).toHaveBeenCalledOnce();
  });
  it("refuses a file that isn't UTF-8, and reads one that starts with a byte order mark", async () => {
    const { onError } = setup();
    const choose = (bytes: Uint8Array<ArrayBuffer>) =>
      fireEvent.change(screen.getByLabelText("CSV file or saved import report"), {
        target: { files: [new File([bytes], "names.csv", { type: "text/csv" })] },
      });
    const text = "Name,Amount\nJosé,3";
    choose(Uint8Array.from(text, (char) => char.charCodeAt(0)));
    await waitFor(() => expect(onError).toHaveBeenCalledOnce());
    expect(String(onError.mock.calls[0]?.[1])).toContain("UTF-8");
    expect(screen.queryByText("1 row")).toBeNull();
    choose(new TextEncoder().encode(`\uFEFF${text}`));
    expect(await screen.findByText("1 row")).toBeTruthy();
  });
  it("stops an import after the rows in flight, keeps their real results, and can resume", async () => {
    const second = deferred<DatasetRowOutcome[]>();
    const invokeMany = vi
      .fn<CsvInvokeMany>()
      .mockResolvedValueOnce(saved(100))
      .mockImplementationOnce(() => second.promise)
      .mockImplementation(async ({ rows }) => saved(rows.length));
    const onImported = vi.fn();
    render(
      <DatasetCsvTransferDialog
        workspaceId="workspace-a"
        dataset={dataset}
        tableId={id(2)}
        invoke={vi.fn<CsvInvoke>()}
        invokeMany={invokeMany}
        onSave={async () => undefined}
        onDiscard={async () => undefined}
        onClose={vi.fn()}
        onImported={onImported}
        onError={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText("CSV text"), {
      target: { value: "Name,Amount" + "\nAlice,3".repeat(250) },
    });
    fireEvent.click(screen.getByRole("button", { name: "Preview CSV" }));
    fireEvent.click(screen.getByRole("button", { name: "Save retry report and import" }));
    await screen.findByText("100 saved, 150 not sent");
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect((screen.getByRole("button", { name: "Stopping…" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    await act(async () => second.resolve(saved(100)));
    await screen.findByText("200 saved, 50 not sent");
    expect(invokeMany).toHaveBeenCalledTimes(2);
    expect(invokeMany.mock.calls[1]![1].aborted).toBe(false);
    expect(onImported).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "Close" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Resume import" }));
    await screen.findByText("250 saved");
  });
});
