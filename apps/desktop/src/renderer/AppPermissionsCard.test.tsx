// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseAppExternalDeclaration } from "@dohc/security-contract/app-external";
import type { AppDatasetCapability } from "@dohc/security-contract/dataset";
import { AppAccessSummary, DatasetPermissionCard, ExternalCallsCard } from "./AppPermissionsCard";
import { WorkspaceSessionProvider } from "./workspace/workspaceSession";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

describe("AppAccessSummary work summary", () => {
  afterEach(cleanup);
  it("marks the work summary New against an approval without it, and switches it only where offered", async () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <AppAccessSummary
        capabilities={[]}
        approved={[]}
        workSummary
        approvedWorkSummary={false}
        failed={false}
        onRetry={vi.fn()}
      />,
    );
    const row = screen.getByTestId("app-access-work-summary");
    expect(row.textContent).toContain("Work summary");
    expect(row.textContent).toContain("New");
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.queryByText("No workspace data")).toBeNull();
    expect(screen.getByTestId("app-access-boundary").textContent).toBe(
      "No workspace files. It can see a daily work summary once you turn it on.",
    );
    rerender(
      <AppAccessSummary
        capabilities={[]}
        approved={null}
        workSummary
        workSummarySwitch={{ on: false, busy: false, onChange }}
        failed={false}
        onRetry={vi.fn()}
      />,
    );
    expect(screen.getByTestId("app-access-work-summary").textContent).not.toContain("New");
    const toggle = screen.getByRole("switch", { name: "Work summary" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await userEvent.click(toggle);
    expect(onChange).toHaveBeenCalledExactlyOnceWith(true);
    // Changed source that drops it: the approved version keeps it, and its switch.
    rerender(
      <AppAccessSummary
        capabilities={[]}
        approved={[]}
        approvedWorkSummary
        workSummarySwitch={{ on: true, busy: false, onChange }}
        failed={false}
        onRetry={vi.fn()}
      />,
    );
    expect(screen.getByTestId("app-access-work-summary").textContent).toContain(
      "Only the approved version asks for it. Approving the changes ends it.",
    );
    expect(screen.queryByText("No workspace data")).toBeNull();
    await userEvent.click(screen.getByRole("switch", { name: "Work summary" }));
    expect(onChange).toHaveBeenLastCalledWith(false);
    // A failed preparation still shows the approved app's switch beside the failure.
    rerender(
      <AppAccessSummary
        capabilities={null}
        approved={null}
        workSummarySwitch={{ on: true, busy: false, onChange }}
        failed
        failure="Syntax error in main.tsx"
        onRetry={vi.fn()}
      />,
    );
    expect(screen.getByRole("switch", { name: "Work summary" }).getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(screen.getByTestId("app-access-retry").textContent).toContain("Syntax error");
    rerender(
      <AppAccessSummary capabilities={[]} approved={null} failed={false} onRetry={vi.fn()} />,
    );
    expect(screen.queryByTestId("app-access-work-summary")).toBeNull();
    expect(screen.getByText("No workspace data")).toBeTruthy();
  });
});

describe("AppAccessSummary multi-table wording", () => {
  afterEach(() => {
    cleanup();
  });

  it("prefixes operations with table names and keeps Deletes records distinct per table", () => {
    const capability: AppDatasetCapability = {
      kind: "dataset",
      datasetId: id(1),
      name: "Bill Splitter",
      revision: 1,
      revisionSha256: "a".repeat(64),
      operationIds: [id(10), id(11), id(12), id(13)],
      operations: [
        {
          operationId: id(10),
          name: "createMember",
          access: "owner",
          readOnly: false,
          display: { kind: "create", label: "Add member", fields: ["Name"], table: "Members" },
        },
        {
          operationId: id(11),
          name: "deleteMember",
          access: "owner",
          readOnly: false,
          display: { kind: "delete", label: "Delete member", fields: [], table: "Members" },
        },
        {
          operationId: id(12),
          name: "createExpense",
          access: "owner",
          readOnly: false,
          display: {
            kind: "create",
            label: "Add expense",
            fields: ["Title", "Amount"],
            table: "Expenses",
          },
        },
        {
          operationId: id(13),
          name: "deleteExpense",
          access: "owner",
          readOnly: false,
          display: { kind: "delete", label: "Delete expense", fields: [], table: "Expenses" },
        },
      ],
    };

    render(
      <AppAccessSummary
        capabilities={[capability]}
        approved={null}
        failed={false}
        onRetry={vi.fn()}
      />,
    );

    const text = screen.getByTestId("app-access").textContent ?? "";
    expect(text).toContain("Members: Adds recordsName");
    expect(text).toContain("Members: Deletes records");
    expect(text).toContain("Expenses: Adds recordsTitle, Amount");
    expect(text).toContain("Expenses: Deletes records");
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

  it("keeps reads apart when a field name contains a comma", () => {
    const read = (n: number, fields: string[]) => ({
      operationId: id(n),
      name: `list${n}`,
      access: "owner" as const,
      readOnly: true,
      display: { kind: "read" as const, label: "List", fields },
    });
    const capability: AppDatasetCapability = {
      kind: "dataset",
      datasetId: id(1),
      name: "Guests",
      revision: 1,
      revisionSha256: "a".repeat(64),
      operationIds: [id(20), id(21)],
      operations: [read(20, ["Record ID", "Last,First"]), read(21, ["Record ID", "Last", "First"])],
    };

    render(
      <AppAccessSummary
        capabilities={[capability]}
        approved={null}
        failed={false}
        onRetry={vi.fn()}
      />,
    );

    const text = screen.getByTestId("app-access").textContent ?? "";
    expect(text).toContain("Reads recordsRecord ID, Last,First");
    expect(text).toContain("Reads recordsRecord ID, Last, First");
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

  it("says a synced workspace's calls run on the server", () => {
    render(
      <AppAccessSummary
        capabilities={[]}
        approved={null}
        external={[usage!]}
        onServer
        failed={false}
        onRetry={vi.fn()}
      />,
    );
    expect(screen.getByTestId("app-access-external").textContent).toContain("Your dohc server");
  });

  it("says a shared call runs on the server, and who can start it", () => {
    render(<ExternalCallsCard operations={[{ ...usage!, access: "viewers" }]} />);
    const row = screen.getByTestId("app-access-external");
    expect(row.textContent).toContain("Anyone who can open the app");
    expect(row.textContent).toContain("Your dohc server");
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

  it("re-verifies dataset identity at click time and opens the moved Collection path", async () => {
    const tableId = id(92);
    const dataset = vi
      .fn()
      .mockResolvedValueOnce({
        kind: "list",
        datasets: [
          {
            datasetId: capability.datasetId,
            datasetPath: "data/old-expenses/dataset.json",
            datasetAddressStatus: "available",
            tables: [{ tableId, name: "Expenses" }],
          },
        ],
        nextCursor: null,
      })
      .mockResolvedValueOnce({
        kind: "list",
        datasets: [
          {
            datasetId: capability.datasetId,
            datasetPath: "data/moved-expenses/dataset.json",
            datasetAddressStatus: "available",
            tables: [{ tableId, name: "Expenses" }],
          },
        ],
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
    expect(door.textContent).toBe("Trip Expenses");
    await user.click(door);

    await waitFor(() =>
      expect(onOpenCollection).toHaveBeenCalledExactlyOnceWith({
        datasetPath: "data/moved-expenses/dataset.json",
        tableId,
      }),
    );
    expect(dataset).toHaveBeenCalledTimes(2);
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

  it("renders plain text when the Collection address is ambiguous or no opener is passed", async () => {
    const dataset = vi.fn().mockResolvedValue({
      kind: "list",
      datasets: [
        {
          datasetId: capability.datasetId,
          datasetPath: null,
          datasetAddressStatus: "ambiguous",
        },
      ],
      nextCursor: null,
    });
    vi.stubGlobal("dohcDesktop", { dataset });

    render(
      <WorkspaceSessionProvider workspaceId="ws-trip">
        <DatasetPermissionCard
          capability={capability}
          workspaceId="ws-trip"
          reportError={vi.fn()}
          onOpenCollection={vi.fn()}
        />
      </WorkspaceSessionProvider>,
    );

    await screen.findByText(/Multiple dataset\.json files name this Collection/);
    expect(screen.queryByTestId("app-review-open-collection")).toBeNull();
  });

  it("opens the table matching the app's approved operations when a Collection has multiple tables", async () => {
    const contactsTableId = id(93);
    const invoicesTableId = id(94);
    const listContactsOpId = id(95);
    const listInvoicesOpId = id(96);
    const invoicesCapability: AppDatasetCapability = {
      ...capability,
      name: "Bookkeeping",
      operationIds: [listInvoicesOpId],
      operations: [
        {
          operationId: listInvoicesOpId,
          name: "listInvoices",
          access: "owner",
          readOnly: true,
          display: { kind: "read", label: "List", table: "Invoices", fields: ["Amount"] },
        },
      ],
    };
    const dataset = vi.fn().mockResolvedValue({
      kind: "list",
      datasets: [
        {
          datasetId: invoicesCapability.datasetId,
          datasetPath: "books/dataset.json",
          datasetAddressStatus: "available",
          tables: [
            { tableId: contactsTableId, name: "Contacts" },
            { tableId: invoicesTableId, name: "Invoices" },
          ],
          operations: [
            { operationId: listContactsOpId, tableId: contactsTableId, name: "listContacts" },
            { operationId: listInvoicesOpId, tableId: invoicesTableId, name: "listInvoices" },
          ],
        },
      ],
      nextCursor: null,
    });
    vi.stubGlobal("dohcDesktop", { dataset });
    const onOpenCollection = vi.fn();
    const user = userEvent.setup();

    render(
      <WorkspaceSessionProvider workspaceId="ws-trip">
        <DatasetPermissionCard
          capability={invoicesCapability}
          workspaceId="ws-trip"
          reportError={vi.fn()}
          onOpenCollection={onOpenCollection}
        />
      </WorkspaceSessionProvider>,
    );

    await user.click(await screen.findByTestId("app-review-open-collection"));
    await waitFor(() =>
      expect(onOpenCollection).toHaveBeenCalledExactlyOnceWith({
        datasetPath: "books/dataset.json",
        tableId: invoicesTableId,
      }),
    );
  });
});
