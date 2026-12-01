// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseCollectionSchema } from "@dohc/workspace-contracts";
import type { CollectionRef } from "@dohc/workspace-contracts/collection-data";
import { parseDatasetDefinition, type DatasetDefinition } from "@dohc/security-contract/dataset";
import { NewCollectionDialog } from "./NewCollectionDialog";
import { deferred } from "../../testing/deferred";

const bridgeMock = vi.hoisted(() => ({
  createWorkspaceFile: vi.fn(),
  listCollections: vi.fn(async () => ({ collections: [] })),
  dataset: vi.fn(),
}));
vi.mock("../bridge", () => ({ bridge: () => bridgeMock }));

afterEach(() => {
  cleanup();
  bridgeMock.createWorkspaceFile.mockReset();
  bridgeMock.listCollections.mockClear();
  bridgeMock.dataset.mockReset();
});

function renderDialog(onCreated: (ref: CollectionRef) => void = () => undefined, documents = true) {
  const result = render(
    <NewCollectionDialog
      workspaceId="ws-1"
      onClose={() => undefined}
      onCreated={onCreated}
      onError={() => undefined}
    />,
  );
  if (documents) fireEvent.click(screen.getByLabelText("Documents"));
  return result;
}

describe("NewCollectionDialog", () => {
  it("previews the collection name and fields without inventing records", () => {
    renderDialog(() => undefined, false);
    const nameInput = screen.getByLabelText("Collection name");
    expect(nameInput.className).not.toContain("font-mono");
    expect(
      screen.getByRole("radio", { name: "Data" }).getAttribute("aria-describedby"),
    ).toBeTruthy();
    expect(screen.getByText("Structured records for forms and apps")).toBeTruthy();
    expect(screen.getByText("Pages with typed fields")).toBeTruthy();
    fireEvent.change(nameInput, {
      target: { value: "events/registrations" },
    });
    fireEvent.change(screen.getByLabelText("Field name"), { target: { value: "Player" } });
    const preview = within(screen.getByRole("region", { name: "Collection preview" }));
    expect(preview.getByText("registrations")).toBeTruthy();
    expect(preview.getByRole("columnheader", { name: "Player" })).toBeTruthy();
    expect(preview.getByText("0 records")).toBeTruthy();
    expect(preview.queryByRole("textbox")).toBeNull();
    fireEvent.click(screen.getByLabelText("Documents"));
    expect(preview.queryByRole("columnheader", { name: "Player" })).toBeNull();
    expect(preview.getByRole("columnheader", { name: "Name" })).toBeTruthy();
  });

  it("tucks data field rules behind per-field disclosure with a summary and creates a typed backend", async () => {
    bridgeMock.dataset.mockImplementation(async (request: { definition: DatasetDefinition }) => ({
      kind: "approved",
      revision: { datasetId: request.definition.datasetId, definition: request.definition },
    }));
    const onCreated = vi.fn();
    renderDialog(onCreated, false);
    expect((screen.getByLabelText("Data") as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByLabelText("Require Name")).toBeNull();
    expect(screen.queryByLabelText("Unique Name")).toBeNull();
    expect(screen.queryByLabelText("Default for Name")).toBeNull();

    fireEvent.change(screen.getByLabelText("Collection name"), {
      target: { value: "events/registrations" },
    });
    const nameRules = screen.getByRole("button", { name: "Rules for Name" });
    expect(nameRules.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(nameRules);
    expect(nameRules.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(screen.getByLabelText("Require Name"));
    fireEvent.click(screen.getByLabelText("Unique Name"));
    fireEvent.click(nameRules);
    expect(screen.queryByLabelText("Require Name")).toBeNull();
    expect(nameRules.textContent).toContain("Required, Unique");
    const summaryId = nameRules.getAttribute("aria-describedby");
    expect(summaryId).toBeTruthy();
    expect(document.getElementById(summaryId!)?.textContent).toBe("Required, Unique");

    fireEvent.click(screen.getByText("Add field"));
    fireEvent.change(screen.getAllByLabelText("Field name")[1]!, { target: { value: "Status" } });
    fireEvent.change(screen.getAllByLabelText("Field type")[1]!, { target: { value: "select" } });
    fireEvent.change(screen.getByLabelText("Options"), { target: { value: "New, Reviewed" } });
    fireEvent.click(screen.getByRole("button", { name: "Rules for Status" }));
    fireEvent.click(screen.getByLabelText("Default for Status"));
    fireEvent.change(screen.getByLabelText("Default Status"), { target: { value: "New" } });
    fireEvent.click(screen.getByTestId("new-collection-create"));
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    const request = bridgeMock.dataset.mock.calls[0]![0];
    const definition = parseDatasetDefinition(request.definition);
    expect(request.action).toBe("create");
    expect(request.workspaceId).toBe("ws-1");
    expect(definition.schemaPath).toBe("events/registrations/schema.sql");
    expect(definition.tables[0]!.fields[1]).toMatchObject({
      name: "Name",
      required: true,
      unique: true,
    });
    expect(definition.tables[0]!.fields[2]).toMatchObject({ name: "Status", default: "New" });
    expect(onCreated).toHaveBeenCalledWith({
      kind: "transactional",
      datasetPath: "events/registrations/dataset.json",
      tableId: definition.tables[0]!.tableId,
    });
    expect(bridgeMock.createWorkspaceFile).not.toHaveBeenCalled();
  });

  it("offers file fields and auto-expands collapsed rules to point default errors at the invalid input", async () => {
    renderDialog(() => undefined, false);
    fireEvent.change(screen.getByLabelText("Collection name"), {
      target: { value: "registrations" },
    });
    fireEvent.change(screen.getByLabelText("Field type"), { target: { value: "attachment" } });
    fireEvent.click(screen.getByRole("button", { name: "Rules for Name" }));
    expect(screen.getByLabelText("Require Name")).toBeTruthy();
    expect(screen.queryByLabelText("Default for Name")).toBeNull();
    fireEvent.change(screen.getByLabelText("Field type"), { target: { value: "number" } });
    fireEvent.click(screen.getByLabelText("Default for Name"));
    // Collapse rules before submitting so validation must re-open and focus the invalid default.
    fireEvent.click(screen.getByRole("button", { name: "Rules for Name" }));
    expect(screen.queryByLabelText("Default Name")).toBeNull();
    fireEvent.click(screen.getByTestId("new-collection-create"));
    const defaultInput = (await screen.findByLabelText("Default Name")) as HTMLInputElement;
    expect(defaultInput.getAttribute("aria-invalid")).toBe("true");
    const alert = screen.getByRole("alert");
    expect(defaultInput.getAttribute("aria-describedby")).toBe(alert.id);
    expect(alert.textContent).toContain("Enter a number");
    expect(document.activeElement).toBe(defaultInput);
    expect(bridgeMock.dataset).not.toHaveBeenCalled();
  });

  it("points invalid paths, removed select defaults, and fixed date defaults directly to each field", async () => {
    bridgeMock.dataset.mockImplementation(async (request: { definition: DatasetDefinition }) => ({
      kind: "approved",
      revision: { datasetId: request.definition.datasetId, definition: request.definition },
    }));
    const onCreated = vi.fn();
    renderDialog(onCreated, false);

    // Invalid Collection path routes straight to Collection name, never a generic fallback.
    const nameInput = screen.getByLabelText("Collection name") as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "Trips//December" } });
    fireEvent.click(screen.getByTestId("new-collection-create"));
    expect(nameInput.getAttribute("aria-invalid")).toBe("true");
    const pathAlert = screen.getByRole("alert");
    expect(nameInput.getAttribute("aria-describedby")).toBe(pathAlert.id);
    expect(pathAlert.textContent).not.toContain("Check the Collection path");

    fireEvent.change(nameInput, { target: { value: "Trips" } });
    expect(nameInput.hasAttribute("aria-invalid")).toBe(false);

    // Select default becomes visibly unset when its option is removed from Options.
    fireEvent.click(screen.getByText("Add field"));
    fireEvent.change(screen.getAllByLabelText("Field name")[1]!, { target: { value: "Status" } });
    fireEvent.change(screen.getAllByLabelText("Field type")[1]!, { target: { value: "select" } });
    fireEvent.change(screen.getByLabelText("Options"), { target: { value: "New, Done" } });
    fireEvent.click(screen.getByRole("button", { name: "Rules for Status" }));
    fireEvent.click(screen.getByLabelText("Default for Status"));
    const statusDefault = screen.getByLabelText("Default Status") as HTMLSelectElement;
    fireEvent.change(statusDefault, { target: { value: "New" } });
    // Temporarily disturbing Options shows unset, and restoring the option restores the selection.
    fireEvent.change(screen.getByLabelText("Options"), {
      target: { value: "In progress New, Done" },
    });
    expect(statusDefault.value).toBe("");
    fireEvent.change(screen.getByLabelText("Options"), {
      target: { value: "In progress, New, Done" },
    });
    expect(statusDefault.value).toBe("New");
    // Removing the option leaves it visibly unset and flags Default Status on submit.
    fireEvent.change(screen.getByLabelText("Options"), { target: { value: "Done" } });
    expect(statusDefault.value).toBe("");
    fireEvent.click(screen.getByTestId("new-collection-create"));
    expect(statusDefault.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("alert").id).toBe(statusDefault.getAttribute("aria-describedby"));
    fireEvent.change(statusDefault, { target: { value: "Done" } });

    // Date default rejects relative words like "today" (without showing "Default: today" in summary)
    // and resolves natural calendar dates to YYYY-MM-DD.
    fireEvent.click(screen.getByText("Add field"));
    fireEvent.change(screen.getAllByLabelText("Field name")[2]!, { target: { value: "Due" } });
    fireEvent.change(screen.getAllByLabelText("Field type")[2]!, { target: { value: "date" } });
    fireEvent.click(screen.getByRole("button", { name: "Rules for Due" }));
    fireEvent.click(screen.getByLabelText("Default for Due"));
    const dueDefault = screen.getByLabelText("Default Due") as HTMLInputElement;
    fireEvent.change(dueDefault, { target: { value: "today" } });
    expect(screen.getByRole("button", { name: "Rules for Due" }).textContent).not.toContain(
      "today",
    );
    fireEvent.click(screen.getByTestId("new-collection-create"));
    expect(dueDefault.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("alert").textContent).toContain("fixed");

    fireEvent.change(dueDefault, { target: { value: "Dec 5 2026" } });
    expect(screen.getByText("New records start on Sat, Dec 5, 2026")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Rules for Due" }));
    expect(screen.getByRole("button", { name: "Rules for Due" }).textContent).toContain(
      "Default: Dec 5, 2026",
    );
    fireEvent.click(screen.getByTestId("new-collection-create"));
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    const definition = parseDatasetDefinition(bridgeMock.dataset.mock.calls[0]![0].definition);
    expect(definition.tables[0]!.fields[3]).toMatchObject({ name: "Due", default: "2026-12-05" });
  });

  it("keeps per-field errors attached to the right row when an earlier row is removed", async () => {
    renderDialog(() => undefined, false);
    fireEvent.change(screen.getByLabelText("Collection name"), { target: { value: "Tasks" } });
    fireEvent.click(screen.getByText("Add field"));
    fireEvent.change(screen.getAllByLabelText("Field name")[1]!, { target: { value: "Status" } });
    fireEvent.change(screen.getAllByLabelText("Field type")[1]!, { target: { value: "select" } });
    fireEvent.click(screen.getByTestId("new-collection-create"));
    const optionsInput = screen.getByLabelText("Options") as HTMLInputElement;
    expect(optionsInput.getAttribute("aria-invalid")).toBe("true");

    fireEvent.click(screen.getAllByRole("button", { name: "Remove field" })[0]!);
    expect(
      (screen.getByLabelText("Options") as HTMLInputElement).getAttribute("aria-invalid"),
    ).toBe("true");
    expect(screen.getByRole("alert").textContent).toContain("at least one option");
  });

  it("sends creation failures to Notices and ignores completion in another workspace", async () => {
    const pending = deferred<unknown>();
    bridgeMock.dataset.mockReturnValue(pending.promise);
    const onCreated = vi.fn(),
      onError = vi.fn();
    const props = { workspaceId: "ws-1", onCreated, onError, onClose: () => undefined };
    const { rerender } = render(<NewCollectionDialog {...props} />);
    fireEvent.change(screen.getByLabelText("Collection name"), {
      target: { value: "registrations" },
    });
    fireEvent.click(screen.getByTestId("new-collection-create"));
    rerender(<NewCollectionDialog {...props} workspaceId="ws-2" />);
    await act(async () => {
      pending.resolve({
        kind: "approved",
        revision: {
          datasetId: bridgeMock.dataset.mock.calls[0]![0].definition.datasetId,
          definition: bridgeMock.dataset.mock.calls[0]![0].definition,
        },
      });
    });
    expect(onCreated).not.toHaveBeenCalled();
    bridgeMock.dataset.mockRejectedValue(new Error("Storage unavailable"));
    fireEvent.change(screen.getByLabelText("Collection name"), { target: { value: "new-data" } });
    fireEvent.click(screen.getByTestId("new-collection-create"));
    await waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(onError.mock.calls[0]![2]).toBeTypeOf("function");
    expect(screen.queryByText("Storage unavailable")).toBeNull();
  });

  it("makes only a document Collection from a share view", async () => {
    bridgeMock.createWorkspaceFile.mockResolvedValue({ path: "trip/ideas/collection.yaml" });
    const onCreated = vi.fn();
    render(
      <NewCollectionDialog
        workspaceId="ws-1"
        documentsOnly
        onClose={() => undefined}
        onCreated={onCreated}
        onError={() => undefined}
      />,
    );
    expect(screen.queryByLabelText("Data")).toBeNull();
    expect(screen.queryByLabelText("Documents")).toBeNull();
    fireEvent.change(screen.getByLabelText("Collection name"), { target: { value: "trip/ideas" } });
    fireEvent.click(screen.getByTestId("new-collection-create"));
    await waitFor(() =>
      expect(onCreated).toHaveBeenCalledWith({ kind: "document", path: "trip/ideas" }),
    );
    expect(bridgeMock.dataset).not.toHaveBeenCalled();
  });

  it("creates the schema through createWorkspaceFile from the chosen fields", async () => {
    bridgeMock.createWorkspaceFile.mockResolvedValue({
      path: "projects/tasks/collection.yaml",
    });
    const onCreated = vi.fn();
    renderDialog(onCreated);

    fireEvent.change(screen.getByLabelText("Collection name"), {
      target: { value: "projects/tasks" },
    });
    fireEvent.click(screen.getByText("Add field"));
    const names = screen.getAllByLabelText("Field name");
    fireEvent.change(names[1] as Element, { target: { value: "Status" } });
    const types = screen.getAllByLabelText("Field type");
    fireEvent.change(types[1] as Element, { target: { value: "select" } });
    fireEvent.change(screen.getByLabelText("Options"), {
      target: { value: "Todo, Doing, Done" },
    });
    fireEvent.click(screen.getByTestId("new-collection-create"));

    await waitFor(() => expect(bridgeMock.createWorkspaceFile).toHaveBeenCalledOnce());
    const payload = bridgeMock.createWorkspaceFile.mock.calls[0]?.[0] as {
      workspaceId: string;
      relativePath: string;
      initialText: string;
    };
    expect(payload.workspaceId).toBe("ws-1");
    expect(payload.relativePath).toBe("projects/tasks/collection.yaml");
    const parsed = parseCollectionSchema(payload.initialText);
    expect(parsed.status).toBe("valid");
    expect(parsed.schema).toEqual({
      name: "tasks",
      description: null,
      fields: [
        { name: "Name", type: "text" },
        { name: "Status", type: "select", options: ["Todo", "Doing", "Done"] },
      ],
      views: [],
    });
    expect(onCreated).toHaveBeenCalledExactlyOnceWith({ kind: "document", path: "projects/tasks" });
  });

  it("refuses a duplicate or reserved field name without an IPC call", async () => {
    renderDialog();
    fireEvent.change(screen.getByLabelText("Collection name"), {
      target: { value: "tasks" },
    });
    fireEvent.click(screen.getByText("Add field"));
    const names = screen.getAllByLabelText("Field name");
    fireEvent.change(names[1] as Element, { target: { value: "Name" } });
    fireEvent.click(screen.getByTestId("new-collection-create"));
    const duplicateAlert = await screen.findByText(
      'A field named "Name" already exists. Choose another name.',
    );
    expect((names[1] as HTMLInputElement).getAttribute("aria-invalid")).toBe("true");
    expect((names[1] as HTMLInputElement).getAttribute("aria-describedby")).toBe(duplicateAlert.id);

    fireEvent.change(names[1] as Element, { target: { value: "id" } });
    fireEvent.click(screen.getByTestId("new-collection-create"));
    const reservedAlert = await screen.findByText(
      'The name "id" is reserved. Choose another name.',
    );
    expect((names[1] as HTMLInputElement).getAttribute("aria-invalid")).toBe("true");
    expect((names[1] as HTMLInputElement).getAttribute("aria-describedby")).toBe(reservedAlert.id);
    expect(bridgeMock.createWorkspaceFile).not.toHaveBeenCalled();
  });

  it("refuses a relation without a target and a select without options", async () => {
    renderDialog();
    fireEvent.change(screen.getByLabelText("Collection name"), {
      target: { value: "tasks" },
    });
    fireEvent.click(screen.getByText("Add field"));
    const names = screen.getAllByLabelText("Field name");
    fireEvent.change(names[1] as Element, { target: { value: "Owner" } });
    const types = screen.getAllByLabelText("Field type");
    fireEvent.change(types[1] as Element, { target: { value: "relation" } });
    fireEvent.click(screen.getByTestId("new-collection-create"));
    const relationAlert = await screen.findByText("Choose a Collection to relate to.");
    const relationSelect = screen.getByLabelText("Related Collection") as HTMLSelectElement;
    expect(relationSelect.getAttribute("aria-invalid")).toBe("true");
    expect(relationSelect.getAttribute("aria-describedby")).toBe(relationAlert.id);

    fireEvent.change(types[1] as Element, { target: { value: "select" } });
    fireEvent.click(screen.getByTestId("new-collection-create"));
    const optionsAlert = await screen.findByText("Give the field at least one option.");
    const optionsInput = screen.getByLabelText("Options") as HTMLInputElement;
    expect(optionsInput.getAttribute("aria-invalid")).toBe("true");
    expect(optionsInput.getAttribute("aria-describedby")).toBe(optionsAlert.id);
    expect(bridgeMock.createWorkspaceFile).not.toHaveBeenCalled();
  });
});
