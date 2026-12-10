// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseAppExternalDeclaration } from "@dohc/security-contract/app-external";
import type { AppDatasetCapability } from "@dohc/security-contract/dataset";
import { AppAccessSummary, DatasetPermissionCard, ExternalCallsCard } from "./AppPermissionsCard";
import { WorkspaceSessionProvider } from "./workspace/workspaceSession";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

describe("AppAccessSummary multi-table wording", () => {
  afterEach(() => {
    cleanup();
  });

  it("preserves the table prefix when highlighting newly added fields against an approved capability", () => {
    const prior: AppDatasetCapability = {
      kind: "dataset",
      datasetId: id(1),
      name: "Bill Splitter",
      revision: 1,
      revisionSha256: "a".repeat(64),
      operationIds: [id(12)],
      operations: [
        {
          operationId: id(12),
          name: "createExpense",
          access: "owner",
          readOnly: false,
          display: { kind: "create", label: "Add expense", fields: ["Title"], table: "Expenses" },
        },
      ],
    };
    const next: AppDatasetCapability = {
      ...prior,
      revision: 2,
      revisionSha256: "b".repeat(64),
      operations: [
        {
          ...prior.operations[0]!,
          display: {
            kind: "create",
            label: "Add expense",
            fields: ["Title", "Currency"],
            table: "Expenses",
          },
        },
      ],
    };

    render(
      <AppAccessSummary
        capabilities={[next]}
        approved={[prior]}
        failed={false}
        onRetry={vi.fn()}
      />,
    );

    const text = screen.getByTestId("app-access").textContent ?? "";
    expect(text).toContain("Expenses: Adds recordsTitle, CurrencyNew");
  });
});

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

  it("names each website, request, secret, answer, who runs it, and where", () => {
    render(
      <AppAccessSummary
        capabilities={[]}
        approved={null}
        external={[events!, usage!]}
        failed={false}
        onRetry={vi.fn()}
      />,
    );
    const [post, get] = screen.getAllByTestId("app-access-external");
    expect(post!.textContent).toContain("us.posthog.com");
    expect(post!.textContent).toContain("POST /api/projects/{project}/query/");
    expect(post!.textContent).toContain("POSTHOG_KEY");
    expect(post!.textContent).toContain("up to 192 KB");
    expect(post!.textContent).toContain("Only you");
    expect(post!.textContent).toContain("This computer");
    expect(post!.textContent).toContain("It can change your data on us.posthog.com.");
    expect(post!.textContent).toContain('"kind": "EventsQuery"');
    expect(post!.textContent).toContain("{project}: whole number 1–999");
    expect(get!.textContent).toContain("GET /usage?period={period}");
    expect(get!.textContent).toContain('{period}: one of "month, week", "day"');
    expect(get!.textContent).toContain("X-Version: 2");
    expect(get!.textContent).not.toContain("change your data");
    expect(screen.getByText(/including what these services return/)).toBeTruthy();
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

  it("warns that any method but GET can change data, and shows form fields and optional inputs", () => {
    const [refund, remove] = parseAppExternalDeclaration({
      refund: {
        method: "POST",
        url: "https://api.stripe.com/v1/refunds",
        bodyFormat: "form",
        headers: { "Idempotency-Key": "refund-{{charge}}" },
        body: { charge: "{{charge}}", reason: "{{reason}}" },
        params: {
          charge: { type: "string", maxLength: 64 },
          reason: { type: "enum", values: ["duplicate", "requested_by_customer"], optional: true },
        },
        secret: { name: "STRIPE_KEY", header: "Authorization", prefix: "Bearer " },
      },
      remove: {
        method: "DELETE",
        url: "https://api.example.com/items/{{id}}",
        params: { id: { type: "integer", min: 1, max: 9 } },
        secret: { name: "EXAMPLE_KEY", header: "X-Api-Key" },
      },
    });
    render(<ExternalCallsCard operations={[refund!, remove!]} />);
    const [form, del] = screen.getAllByTestId("app-access-external");
    expect(form!.textContent).toContain("Idempotency-Key: refund-{charge}");
    expect(form!.textContent).toContain("charge={charge}");
    expect(form!.textContent).toContain(
      '{reason}: one of "duplicate", "requested_by_customer", optional',
    );
    expect(del!.textContent).toContain("DELETE /items/{id}");
    expect(del!.textContent).toContain("It can change your data on api.example.com.");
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
