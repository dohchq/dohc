// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { datasetColumnFields, type DatasetDescription } from "@dohc/security-contract/dataset";
import {
  CreateDatasetFormDialog,
  type CreateDatasetFormDialogProps,
} from "./CreateDatasetFormDialog";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
function dataset(): DatasetDescription {
  return {
    datasetId: id(1),
    name: "Fundraiser",
    revision: 3,
    revisionSha256: "a".repeat(64),
    tables: [
      {
        tableId: id(2),
        name: "Registrations",
        fields: [
          { fieldId: id(3), name: "Record ID", type: "text", required: true, unique: true },
          { fieldId: id(4), name: "Name", type: "text", required: true, unique: false },
          { fieldId: id(5), name: "Note", type: "text", required: false, unique: false },
          { fieldId: id(6), name: "Receipt", type: "attachment", required: false, unique: false },
        ],
      },
    ],
    operations: [
      {
        operationId: id(7),
        name: "records.create",
        label: "Create",
        tableId: id(2),
        kind: "create",
        access: "link",
        readOnly: false,
        fieldIds: [id(4), id(5), id(6)],
      },
    ],
  };
}
function setup(overrides: Partial<CreateDatasetFormDialogProps> = {}) {
  const onCreate = vi.fn<CreateDatasetFormDialogProps["onCreate"]>(async () => undefined),
    onError = vi.fn<CreateDatasetFormDialogProps["onError"]>();
  const props = {
    workspaceId: "workspace-a",
    dataset: dataset(),
    tableId: id(2),
    onClose: vi.fn(),
    onCreate,
    onError,
    ...overrides,
  };
  return { onCreate, onError, props, ...render(<CreateDatasetFormDialog {...props} />) };
}
const submit = () => fireEvent.click(screen.getByRole("button", { name: "Create form" }));
afterEach(cleanup);
describe("CreateDatasetFormDialog", () => {
  it("refuses to retry a failed form after its fields change", async () => {
    const { onCreate, onError } = setup();
    onCreate.mockRejectedValueOnce(Error("Could not write"));
    submit();
    await waitFor(() => expect(onError).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("checkbox", { name: "Note" }));
    await act(async () => onError.mock.calls[0]![2]!());
    expect(onCreate).toHaveBeenCalledOnce();
    expect(screen.getByRole("alert").textContent).toContain("The form changed");
    submit();
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(2));
    expect(onCreate.mock.calls[1]![0].fieldIds).toEqual([id(4), id(6)]);
  });
  it("does not ask guests for a record ID that dohc can make", async () => {
    const list = dataset();
    list.tables[0]!.primaryKeyFieldId = id(3);
    list.operations[0]!.fieldIds.unshift(id(3));
    const { onCreate } = setup({ dataset: list });
    expect(screen.getByRole("checkbox", { name: "Record ID" })).toMatchObject({
      checked: false,
      disabled: false,
    });
    submit();
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    expect(onCreate.mock.calls[0]![0].fieldIds).toEqual([id(4), id(5), id(6)]);
  });
  it.each(["../outside", ".dohc/form"])("refuses unsafe destination %s", async (root) => {
    const { onCreate } = setup();
    fireEvent.change(screen.getByLabelText("App folder"), { target: { value: root } });
    submit();
    expect(screen.getByRole("alert").textContent).toContain("workspace folder");
    expect(onCreate).not.toHaveBeenCalled();
  });
  it("requires explicit public choice selection, discloses the complete action, and exposes source review", async () => {
    const description = dataset();
    description.tables[0]!.fields[2] = {
      ...datasetColumnFields(description.tables[0]!)[2]!,
      type: "relation",
      relation: { datasetId: id(1), tableId: id(2), fieldId: id(3), many: false },
    };
    description.operations.push({
      operationId: id(8),
      name: "choices",
      label: "Read choices",
      tableId: id(2),
      kind: "read",
      access: "link",
      readOnly: true,
      fieldIds: [id(3), id(4)],
    });
    description.operations.push({
      operationId: id(9),
      name: "private",
      label: "Private read",
      tableId: id(2),
      kind: "read",
      access: "owner",
      readOnly: true,
      fieldIds: [id(3), id(4)],
    });
    const onLoadSource = vi.fn(async () => ({
      path: "approved/actions.js",
      source: "globalThis.operations = {};",
      sha256: "b".repeat(64),
    }));
    const { onCreate } = setup({ dataset: description, onLoadSource });
    fireEvent.click(screen.getByLabelText("Note"));
    submit();
    expect(onCreate).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toContain("public read");
    expect(screen.queryByRole("option", { name: /Private read/ })).toBeNull();
    expect(screen.getByText(/can run this action and read everything it returns/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Review action source" }));
    await waitFor(() => expect(screen.getByText("globalThis.operations = {};")).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Public choices for Note"), {
      target: { value: `${id(8)}:${id(4)}` },
    });
    submit();
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    expect(onCreate.mock.calls[0]![0].relationChoices).toEqual([
      { fieldId: id(5), operationId: id(8), labelFieldId: id(4) },
    ]);
  });
});
