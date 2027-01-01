// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  datasetColumnFields,
  describeApprovedDataset,
  type DatasetDescription,
} from "@dohc/security-contract/dataset";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import { generateDatasetFormSources } from "../workspaces/datasetFormGenerator";
import { generateDatasetSources } from "../workspaces/datasetGenerator";
import { datasetDefinitionFromDrafts } from "./collections/datasetDefinitionFromDrafts";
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
  it("keeps Room, unchecked fields and trial answers out of the guest form and its binding", async () => {
    const { definition, files } = generateDatasetSources(
      datasetDefinitionFromDrafts({
        name: "Orders",
        schemaPath: "Orders/schema.sql",
        operationsPath: "Orders/operations.js",
        fields: [
          { name: "Name", type: "text", required: false, unique: false },
          {
            name: "Item",
            type: "select",
            options: ["Pear", "Peach"],
            required: false,
            unique: false,
          },
          { name: "Cost", type: "number", required: false, unique: false, default: 873420719 },
        ],
      }),
    );
    const approvedRevision = describeDatasetRevision({
      definition,
      revision: 3,
      schemaSql: files[definition.schemaPath]!,
      operationSource: files[definition.operationsPath]!,
    });
    const list = describeApprovedDataset(approvedRevision, definition.operations, { owner: true });
    const table = list.tables[0]!;
    const [name, item, cost] = table.fields.slice(1).map((field) => field.fieldId);
    render(<aside aria-label="Room">Keep supplier notes here</aside>);
    const { onCreate } = setup({ dataset: list, tableId: table.tableId });
    const guest = screen.getByRole("region", { name: "Local guest preview" });
    const toggle = (name: string) => fireEvent.click(screen.getByRole("checkbox", { name }));
    expect(within(guest).queryByRole("textbox")).toBeNull();
    toggle("Item");
    toggle("Name");
    fireEvent.change(within(guest).getByLabelText("Preview Name"), { target: { value: "Lina" } });
    fireEvent.change(within(guest).getByLabelText("Preview Item"), { target: { value: "Peach" } });
    toggle("Cost");
    expect(within(guest).getByRole("spinbutton")).toHaveProperty("value", "873420719");
    fireEvent.click(within(guest).getByRole("button", { name: "Preview response" }));
    expect(within(guest).getByText("873420719")).toBeTruthy();
    toggle("Cost");
    fireEvent.click(within(guest).getByRole("button", { name: "Show guest only" }));
    expect(screen.queryByRole("button", { name: "Create form" })).toBeNull();
    fireEvent.click(within(guest).getByRole("button", { name: "Preview response" }));
    expect(within(guest).getByText("Sample response")).toBeTruthy();
    expect([...guest.querySelectorAll("dd")].map((answer) => answer.textContent)).toEqual([
      "Lina",
      "Peach",
    ]);
    expect(guest.innerHTML).not.toMatch(/Cost|873420719|Keep supplier notes/);
    expect(onCreate).not.toHaveBeenCalled();
    fireEvent.click(within(guest).getByRole("button", { name: "Back to setup" }));
    submit();
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    const [input] = onCreate.mock.calls[0]!;
    expect(input).toMatchObject({
      datasetId: list.datasetId,
      revision: 3,
      revisionSha256: list.revisionSha256,
      fieldIds: [name, item],
    });
    const app = generateDatasetFormSources({
      ...input,
      approvedRevision,
      datasetPath: "Orders/dataset.json",
    });
    const create = definition.operations.find((action) => action.kind === "create")!;
    expect(JSON.parse(app.files["app.publish.json"]!).dataset).toEqual({
      kind: "dataset",
      datasetPath: "Orders/dataset.json",
      operationIds: [create.operationId],
      createFields: [{ operationId: create.operationId, fieldIds: [name, item].sort() }],
    });
    const source = JSON.stringify(app.files);
    expect(source).not.toContain(cost);
    expect(source).not.toMatch(/Cost|873420719|Keep supplier notes|Lina/);
  });

  it("checks defaults against the actual form limit and returns focus when editing a trial", () => {
    const list = dataset();
    const field = datasetColumnFields(list.tables[0]!)[1]!;
    list.tables[0]!.fields[1] = { ...field, default: "x".repeat(2001) };
    const { onCreate } = setup({ dataset: list });
    fireEvent.click(screen.getByRole("checkbox", { name: "Name" }));
    const guest = within(screen.getByRole("region", { name: "Local guest preview" }));
    const input = guest.getByLabelText("Preview Name");
    const preview = () => fireEvent.click(guest.getByRole("button", { name: "Preview response" }));
    preview();
    expect(guest.getByRole("alert").textContent).toMatch(/2001.*2000/);
    expect(guest.queryByText("Sample response")).toBeNull();
    fireEvent.input(input, { target: { value: "x".repeat(2000) } });
    preview();
    fireEvent.click(guest.getByRole("button", { name: "Edit answers" }));
    expect(document.activeElement).toBe(input);
    preview();
    fireEvent.click(guest.getByRole("button", { name: "Start over" }));
    expect(document.activeElement).toBe(input);
    expect(onCreate).not.toHaveBeenCalled();
  });

  it("drops a sample when the action changes and refuses a retry of an older, wider form", async () => {
    const list = dataset();
    list.operations.push({
      ...list.operations[0]!,
      operationId: id(8),
      name: "register",
      label: "Register",
      fieldIds: [id(4)],
    });
    const { onCreate, onError } = setup({ dataset: list });
    fireEvent.click(screen.getByRole("checkbox", { name: "Note" }));
    fireEvent.change(screen.getByLabelText("Preview Name"), { target: { value: "Lina" } });
    onCreate.mockRejectedValueOnce(Error("Could not write"));
    submit();
    await waitFor(() => expect(onError).toHaveBeenCalledOnce());
    fireEvent.change(screen.getByLabelText("Create action"), { target: { value: id(8) } });
    expect(screen.queryByRole("checkbox", { name: "Note" })).toBeNull();
    expect(screen.getByLabelText("Preview Name")).toHaveProperty("value", "");
    await act(async () => onError.mock.calls[0]![2]!());
    expect(onCreate).toHaveBeenCalledOnce();
    submit();
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(2));
    expect(onCreate.mock.calls[1]![0]).toMatchObject({
      createOperationId: id(8),
      fieldIds: [id(4)],
    });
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
    expect(screen.getByText(/can read everything this action returns/)).toBeTruthy();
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
