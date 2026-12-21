// @vitest-environment jsdom
import type { ReactElement } from "react";
import { cleanup, fireEvent, render as show, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { DatasetDescription } from "@dohc/security-contract/dataset";
import { CollectionPermissionsDialog } from "./CollectionPermissionsDialog";
import { WorkspaceSessionProvider } from "./workspace/workspaceSession";
const api = vi.hoisted(() => ({ dataset: vi.fn(), listRelayShares: vi.fn() }));
vi.mock("./bridge", () => ({ bridge: () => api }));
const render = (ui: ReactElement) =>
  show(<WorkspaceSessionProvider workspaceId="w">{ui}</WorkspaceSessionProvider>);
const id = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
const dataset: DatasetDescription = {
  datasetId: id(1),
  name: "Orders",
  revision: 2,
  revisionSha256: "a".repeat(64),
  tables: [],
  operations: [
    {
      operationId: id(2),
      name: "read",
      label: "Read orders",
      kind: "read",
      access: "helper",
      readOnly: true,
      tableId: id(4),
      fieldIds: [],
    },
    {
      operationId: id(3),
      name: "admin",
      label: "Owner action",
      kind: "action",
      access: "owner",
      readOnly: false,
      tableId: id(4),
      fieldIds: [],
    },
  ],
};
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
it("grants only selected shareable actions from the displayed revision to a workspace recipient", async () => {
  api.dataset.mockImplementation(async (input) =>
    input.action === "permissions"
      ? { kind: "permissions", permissions: [], nextCursor: null }
      : { kind: "grant-updated" },
  );
  api.listRelayShares.mockResolvedValue({
    granted: [
      {
        workspaceId: "w",
        grantId: "grant",
        recipientUserId: "person",
        recipientEmail: "friend@example.test",
        revokedAtMs: null,
      },
      {
        workspaceId: "elsewhere",
        grantId: "other",
        recipientUserId: "other",
        recipientEmail: "other@example.test",
        revokedAtMs: null,
      },
    ],
  });
  render(
    <CollectionPermissionsDialog
      datasetPath="data/dataset.json"
      workspaceId="w"
      dataset={dataset}
      onClose={vi.fn()}
      onError={vi.fn()}
    />,
  );
  await screen.findByRole("option", { name: /friend@example.test/ });
  expect(screen.queryByText("Owner action")).toBeNull();
  expect(screen.queryByRole("option", { name: /other@example.test/ })).toBeNull();
  fireEvent.change(screen.getByLabelText("Collection access person"), {
    target: { value: "grant" },
  });
  fireEvent.click(screen.getByRole("checkbox", { name: /Read orders/ }));
  fireEvent.click(screen.getByRole("button", { name: "Save access" }));
  await waitFor(() =>
    expect(api.dataset).toHaveBeenCalledWith({
      workspaceId: "w",
      datasetPath: "data/dataset.json",
      expectedDatasetId: id(1),
      action: "setGrant",
      grantId: "grant",
      grant: { revision: 2, revisionSha256: "a".repeat(64), operationIds: [id(2)], discover: true },
    }),
  );
});

function permissionsWithDefaults(
  edit: string,
  revision: number,
  revisionSha256: string,
  view: string[] = [],
) {
  api.dataset.mockImplementation(async (input) =>
    input.action === "permissions"
      ? {
          kind: "permissions",
          permissions: [],
          nextCursor: null,
          defaults: {
            view,
            comment: [],
            edit: [id(2), "removed"],
            revision,
            revisionSha256,
            generation: 3,
          },
          rules: {
            revision: 2,
            revisionSha256: "a".repeat(64),
            actions: [
              { operationId: id(2), name: "read", readOnly: true },
              { operationId: edit, name: "edit", readOnly: false },
            ],
          },
        }
      : { kind: "grant-updated" },
  );
  api.listRelayShares.mockResolvedValue({ granted: [] });
  render(
    <CollectionPermissionsDialog
      datasetPath="data/dataset.json"
      workspaceId="w"
      dataset={dataset}
      onClose={vi.fn()}
      onError={vi.fn()}
    />,
  );
}
const box = (name: string) => screen.getByRole("checkbox", { name }) as HTMLInputElement;

it("sets what each workspace level gets by default, and only reads below Edit", async () => {
  const edit = id(5);
  permissionsWithDefaults(edit, 2, "a".repeat(64));
  const save = await screen.findByRole("button", { name: "Save for members" });
  expect((save as HTMLButtonElement).disabled).toBe(true);
  expect(screen.queryByText(/earlier rules/)).toBeNull();
  expect(screen.getByText("No person or app has its own access.")).toBeTruthy();
  expect(box("Read orders for members with Edit").checked).toBe(true);
  expect(box("edit for members with View").disabled).toBe(true);
  expect(box("edit for members with Comment").disabled).toBe(true);
  fireEvent.click(box("Read orders for members with View"));
  for (const level of ["Comment", "Edit"]) {
    expect(box(`Read orders for members with ${level}`).checked).toBe(true);
    expect(box(`Read orders for members with ${level}`).disabled).toBe(true);
  }
  fireEvent.click(box("edit for members with Edit"));
  fireEvent.click(save);
  await waitFor(() =>
    expect(api.dataset).toHaveBeenCalledWith({
      workspaceId: "w",
      datasetPath: "data/dataset.json",
      expectedDatasetId: id(1),
      action: "setDefaults",
      defaults: {
        view: [id(2)],
        comment: [],
        edit: [id(2), edit].sort(),
        revision: 2,
        revisionSha256: "a".repeat(64),
      },
    }),
  );
});

it("names each connected app on a later page of access", async () => {
  const app = (principal: string) => ({
    kind: "app",
    principal,
    current: true,
    metadata: { operationIds: [id(2)] },
  });
  const bound = (publicationId: string, appRoot: string) => ({
    scope: "link",
    publicationId,
    appRoot,
    status: "compatible",
  });
  api.dataset.mockImplementation(async (input) =>
    input.action !== "permissions"
      ? { kind: "grant-updated" }
      : input.after === undefined
        ? {
            kind: "permissions",
            permissions: [app("first-app")],
            nextCursor: "page-2",
            boundApps: [bound("first-app", "apps/first")],
          }
        : {
            kind: "permissions",
            permissions: [app("second-app")],
            nextCursor: null,
            boundApps: [bound("second-app", "apps/second")],
          },
  );
  api.listRelayShares.mockResolvedValue({ granted: [] });
  render(
    <CollectionPermissionsDialog
      datasetPath="data/dataset.json"
      workspaceId="w"
      dataset={dataset}
      onClose={vi.fn()}
      onError={vi.fn()}
    />,
  );
  await screen.findByText("apps/first");
  fireEvent.click(screen.getByRole("button", { name: "Next" }));
  await screen.findByText("apps/second");
  expect(screen.getByText(/App · Share link/)).toBeTruthy();
  expect(screen.queryByText("second-app")).toBeNull();
});
