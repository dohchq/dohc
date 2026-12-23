// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DohcDesktopBridge } from "../ipc/bridgeContract";
import type { DatasetCsvTransferDialogProps } from "./DatasetCsvTransferDialog";
import { DatasetTransferDialog } from "./DatasetTransferDialog";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const baseProps: DatasetCsvTransferDialogProps = {
  workspaceId: "workspace-a",
  tableId: id(2),
  invokeMany: vi.fn(async ({ rows }) =>
    rows.map(() => ({ kind: "saved" as const, result: {}, revision: 1, replayed: false })),
  ),
  dataset: {
    datasetId: id(1),
    name: "People",
    revision: 1,
    revisionSha256: "a".repeat(64),
    tables: [
      {
        tableId: id(2),
        name: "People",
        fields: [{ fieldId: id(3), name: "Name", type: "text", required: true, unique: false }],
      },
    ],
    operations: [
      {
        operationId: id(4),
        name: "create",
        label: "Create person",
        tableId: id(2),
        kind: "create",
        access: "owner",
        readOnly: false,
        fieldIds: [id(3)],
      },
    ],
  },
  invoke: vi.fn(async () => ({ result: null, revision: 0 })),
  onSave: vi.fn(async () => undefined),
  onDiscard: vi.fn(async () => undefined),
  onClose: vi.fn(),
  onError: vi.fn(),
};

describe("DatasetTransferDialog", () => {
  afterEach(() => {
    cleanup();
    delete window.dohcDesktop;
    vi.clearAllMocks();
  });

  it("copies a selected SQLite table only after preview and approved create", async () => {
    window.dohcDesktop = {
      listCollections: vi.fn(async () => ({ collections: [] })),
      listWorkspaceFiles: vi.fn(async () => ({
        files: [{ kind: "database", path: "contacts.sqlite" }],
      })),
      readWorkspaceDatabase: vi.fn(async () => ({
        path: "contacts.sqlite",
        tables: [
          {
            name: "people",
            columns: [{ name: "Name", type: "text" }],
            rows: [{ Name: "Ada" }],
            nextOffset: 1,
          },
        ],
      })),
      readWorkspaceDatabasePage: vi.fn(async () => ({
        path: "contacts.sqlite",
        table: "people",
        offset: 1,
        rows: [{ Name: "Grace" }],
        nextOffset: null,
      })),
    } as unknown as DohcDesktopBridge;
    render(<DatasetTransferDialog {...baseProps} />);
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "CSV or saved import report" }).hasAttribute("disabled"),
      ).toBe(false),
    );
    fireEvent.change(screen.getByLabelText("Copy from this workspace"), { target: { value: "0" } });
    fireEvent.click(screen.getByRole("button", { name: "Choose table" }));
    await screen.findByLabelText("SQLite table");
    fireEvent.click(screen.getByRole("button", { name: "Preview table" }));
    await screen.findByText("2 rows");
    expect(baseProps.invoke).not.toHaveBeenCalled();
    expect(window.dohcDesktop.readWorkspaceDatabasePage).toHaveBeenCalledWith({
      workspaceId: "workspace-a",
      relativePath: "contacts.sqlite",
      table: "people",
      offset: 1,
    });
    fireEvent.click(screen.getByRole("button", { name: "Save retry report and import" }));
    await waitFor(() => expect(baseProps.invokeMany).toHaveBeenCalledOnce());
    expect(baseProps.onSave).toHaveBeenCalledOnce();
    expect(baseProps.invokeMany).toHaveBeenCalledWith(
      expect.objectContaining({
        operationId: id(4),
        rows: ["Ada", "Grace"].map((name) => ({
          input: { values: { [id(3)]: name } },
          idempotencyKey: expect.any(String),
        })),
      }),
      expect.any(AbortSignal),
    );
  });
});
