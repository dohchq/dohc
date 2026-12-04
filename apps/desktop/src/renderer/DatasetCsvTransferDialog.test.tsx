// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppBackendJson } from "@dohc/security-contract/app-backend";
import { deferred } from "../testing/deferred";
import type { CsvInvoke } from "./datasetCsv";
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
function setup() {
  const onSave = vi.fn<
      (
        file: { name: string; content: string; contentType: string },
        signal: AbortSignal,
      ) => Promise<void>
    >(async () => undefined),
    invoke = vi.fn(async () => ({ result: { rows: [], nextCursor: null } })),
    onDiscard = vi.fn(async () => undefined);
  render(
    <DatasetCsvTransferDialog
      workspaceId="workspace-a"
      dataset={dataset}
      tableId={id(2)}
      invoke={invoke}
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
  it.each([
    ["a title header", "Item,Amount\nHotel,3", [id(3), id(4)]],
    ["a first text column", "Where,Amount\nHotel,3", [id(3), id(4)]],
    ["a differently cased Name", "amount,name\n3,Hotel", [id(4), id(3)]],
    ["a real Name column", "Item,Name,Amount\nHotel,Tokyo,3", ["", id(3), id(4)]],
    ["a first number column", "Cost,Where\n3,Hotel", ["", ""]],
    ["a first exponent column", "Cost,Amount\n1e3,3", ["", id(4)]],
    ["a numbered title header", "Item,Amount\n123,3", ["", id(4)]],
    [
      "a title header with one number",
      "Description,Label,Amount\nYear-end,2026,3\nOpen orders,Backlog,4",
      ["", id(3), id(4)],
    ],
  ])("maps the Collection's first text field from %s", (_label, text, fields) => {
    setup();
    fireEvent.change(screen.getByLabelText("CSV text"), { target: { value: text } });
    fireEvent.click(screen.getByRole("button", { name: "Preview CSV" }));
    expect(
      fields.map(
        (_, index) =>
          (screen.getByLabelText(`Field for column ${index + 1}`) as HTMLSelectElement).value,
      ),
    ).toEqual(fields);
  });
  it("stops an import after the row in flight, keeps its real result, and can resume", async () => {
    const first = deferred<{ result: AppBackendJson }>();
    const invoke = vi
      .fn<CsvInvoke>()
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValue({ result: {} });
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
    fireEvent.click(await screen.findByRole("button", { name: "Stop" }));
    expect((screen.getByRole("button", { name: "Stopping…" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    await act(async () => first.resolve({ result: {} }));
    await screen.findByText("1 saved, 2 not sent");
    expect(invoke).toHaveBeenCalledOnce();
    expect(invoke.mock.calls[0]![1].aborted).toBe(false);
    expect(onImported).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "Close" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Resume import" }));
    await screen.findByText("3 saved");
  });
  it("lists rows with problems first and names each result in words", async () => {
    const refused = Object.assign(Error("Bob is already registered."), {
      code: "operation_refused",
    });
    const invoke = vi
      .fn<CsvInvoke>()
      .mockResolvedValueOnce({ result: {} })
      .mockRejectedValueOnce(refused)
      .mockResolvedValue({ result: {} });
    render(
      <DatasetCsvTransferDialog
        workspaceId="workspace-a"
        dataset={dataset}
        tableId={id(2)}
        invoke={invoke}
        onSave={async () => undefined}
        onDiscard={async () => undefined}
        onClose={vi.fn()}
        onError={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText("CSV text"), {
      target: { value: "Name,Amount\nAlice,3\nBob,4\n,5" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Preview CSV" }));
    expect(screen.getByText("3 rows, 1 with input errors")).toBeTruthy();
    expect(screen.getAllByRole("row")[1]!.textContent).not.toContain("Ready");
    fireEvent.click(screen.getByRole("button", { name: "Save retry report and import" }));
    await screen.findByText("1 saved, 1 refused, 1 with input errors");
    const results = screen
      .getAllByRole("row")
      .slice(1)
      .map((row) => row.lastElementChild!.textContent);
    expect(results.slice(2)).toEqual(["Saved"]);
    expect(results.slice(0, 2)).toContain("Refused: Bob is already registered.");
  });
  it("exports through the selected read action and saves the governed CSV", async () => {
    const { onSave, invoke } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
    fireEvent.click(screen.getAllByRole("button", { name: "Export CSV" })[1]!);
    await waitFor(() => expect(invoke).toHaveBeenCalledOnce());
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
    expect(onSave.mock.calls[0]![0]).toMatchObject({
      name: "Registrations.csv",
      contentType: "text/csv;charset=utf-8",
      content: "Name,Amount\r\n",
    });
  });
});
