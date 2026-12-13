// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseCollectionSchema } from "@dohc/workspace-contracts";
import type { CollectionRef } from "@dohc/workspace-contracts/collection-data";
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
  it("starts a form with an ordinary Data Collection and keeps its identity for the next step", async () => {
    const onCreated = vi.fn();
    bridgeMock.dataset.mockImplementation(async ({ definition }) => ({
      kind: "approved",
      revision: { datasetId: definition.datasetId, definition },
    }));
    render(
      <NewCollectionDialog
        workspaceId="ws-1"
        forForm
        onClose={() => undefined}
        onCreated={onCreated}
        onError={() => undefined}
      />,
    );
    expect(screen.queryByLabelText("Documents")).toBeNull();
    expect(
      screen.getByRole("button", { name: "Rules for Name", description: "Required" }),
    ).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Collection name"), { target: { value: "Choir" } });
    fireEvent.click(screen.getByRole("button", { name: "Create list and continue" }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    const { definition } = bridgeMock.dataset.mock.calls[0]![0];
    expect(definition.tables[0].fields).toContainEqual(
      expect.objectContaining({ name: "Name", required: true }),
    );
    expect(definition.operations).toContainEqual(
      expect.objectContaining({ kind: "create", access: "link" }),
    );
    expect(onCreated).toHaveBeenCalledWith(
      {
        kind: "transactional",
        datasetPath: "Choir/dataset.json",
        tableId: definition.tables[0].tableId,
      },
      definition.datasetId,
    );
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
});
