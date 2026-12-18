// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
  it.each(["../outside", "apps/../outside", "apps//form", ".dohc/form", "apps\\form", "/form"])(
    "refuses unsafe destination %s",
    async (root) => {
      const { onCreate } = setup();
      fireEvent.change(screen.getByLabelText("App folder"), { target: { value: root } });
      submit();
      expect(screen.getByRole("alert").textContent).toContain("workspace folder");
      expect(onCreate).not.toHaveBeenCalled();
    },
  );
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
    expect(screen.getByText(/complete output/)).toBeTruthy();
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
