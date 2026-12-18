// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseAppExternalDeclaration } from "@dohc/security-contract/app-external";
import type { AppDatasetCapability } from "@dohc/security-contract/dataset";
import { AppAccessSummary, DatasetPermissionCard } from "./AppPermissionsCard";
import { WorkspaceSessionProvider } from "./workspace/workspaceSession";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

describe("AppAccessSummary outside calls", () => {
  afterEach(() => {
    cleanup();
  });
  const [events, usage] = parseAppExternalDeclaration({
    events: {
      method: "POST",
      url: "https://us.posthog.com/api/projects/{{project}}/query/",
      body: { kind: "EventsQuery" },
      params: { project: { type: "integer", min: 1, max: 999 } },
      secret: { name: "POSTHOG_KEY", header: "Authorization", prefix: "Bearer " },
    },
    usage: {
      method: "GET",
      url: "https://api.example.com/usage",
      query: { period: "{{period}}" },
      params: { period: { type: "enum", values: ["month, week", "day"] } },
      headers: { "X-Version": "2" },
      secret: { name: "EXAMPLE_KEY", header: "X-Api-Key" },
    },
  });

  it("marks a call the approval does not have, or has in another form", () => {
    render(
      <AppAccessSummary
        capabilities={[]}
        approved={[]}
        external={[events!, usage!]}
        approvedExternal={[{ ...events!, path: "/api/projects/{{project}}/other/" }]}
        failed={false}
        onRetry={vi.fn()}
      />,
    );
    const [post, get] = screen.getAllByTestId("app-access-external");
    expect(post!.textContent).toContain("Changed");
    expect(get!.textContent).toContain("New");
  });
});

describe("DatasetPermissionCard direct Collection door", () => {
  const capability: AppDatasetCapability = {
    kind: "dataset",
    datasetId: id(9),
    name: "Trip Expenses",
    revision: 1,
    revisionSha256: "a".repeat(64),
    operationIds: [id(91)],
    operations: [
      {
        operationId: id(91),
        name: "listExpenses",
        access: "owner",
        readOnly: true,
        display: { kind: "read", label: "List", fields: ["Title"] },
      },
    ],
  };

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("refuses to open a stale path when click-time recheck finds the Collection missing", async () => {
    const dataset = vi
      .fn()
      .mockResolvedValueOnce({
        kind: "list",
        datasets: [
          {
            datasetId: capability.datasetId,
            datasetPath: "data/expenses/dataset.json",
            datasetAddressStatus: "available",
            tables: [{ tableId: id(92), name: "Expenses" }],
          },
        ],
        nextCursor: null,
      })
      .mockResolvedValueOnce({
        kind: "list",
        datasets: [],
        nextCursor: null,
      });
    vi.stubGlobal("dohcDesktop", { dataset });
    const onOpenCollection = vi.fn();
    const user = userEvent.setup();

    render(
      <WorkspaceSessionProvider workspaceId="ws-trip">
        <DatasetPermissionCard
          capability={capability}
          workspaceId="ws-trip"
          reportError={vi.fn()}
          onOpenCollection={onOpenCollection}
        />
      </WorkspaceSessionProvider>,
    );

    const door = await screen.findByTestId("app-review-open-collection");
    await user.click(door);

    await waitFor(() =>
      expect(
        screen.getByText("Collection source missing. Restore its dataset.json file."),
      ).toBeTruthy(),
    );
    expect(onOpenCollection).not.toHaveBeenCalled();
    expect(screen.queryByTestId("app-review-open-collection")).toBeNull();
  });
});
